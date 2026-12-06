// Version-pinned Task-DAG Epics above goalLoop (Move-37 insight #4).
// Splits a large initiative into a validated DAG of small PR-sized tasks, pins human approval to the sha256 hash of
// the exact plan version (editing invalidates approval), dispatches independent tasks in parallel up to maxParallel,
// and unlocks dependent child tasks automatically as parent PRs merge.
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import path from "node:path"
import { Data, Effect, Exit } from "effect"
import {
  decodeEpicState,
  type EpicState,
  type EpicStatus,
  type TaskNode,
  type TaskNodeStatus,
} from "../../shared/epic.ts"
import { factoryConfig } from "./config.ts"

export type TaskNodeInput = {
  readonly id: string
  readonly title: string
  readonly prompt: string
  readonly dependsOn?: readonly string[]
  readonly baseBranch?: string
}

export const normalizeTaskNodes = (nodes: readonly TaskNodeInput[]): TaskNodeInput[] =>
  nodes.map((n) => ({
    ...n,
    id: n.id.trim(),
    ...(n.dependsOn ? { dependsOn: n.dependsOn.map((id) => id.trim()) } : {}),
    ...(n.baseBranch !== undefined ? { baseBranch: n.baseBranch.trim() } : {}),
  }))

export class EpicValidationError extends Data.TaggedError("EpicValidationError")<{
  readonly reason: string
}> {}

export class StalePlanApprovalError extends Data.TaggedError("StalePlanApprovalError")<{
  readonly epicId: string
  readonly expectedHash: string
  readonly providedHash: string
}> {}

/**
 * Validate a task DAG: non-empty, unique valid IDs, every dependency refers to a declared node, and strictly acyclic.
 * Returns topological order on success or EpicValidationError on invalid graph / cycle.
 */
export const validateDagEffect = (
  nodes: readonly TaskNodeInput[],
): Effect.Effect<readonly string[], EpicValidationError> =>
  Effect.gen(function* () {
    if (!nodes.length) return yield* new EpicValidationError({ reason: "epic must contain at least one task node" })

    const normalized = normalizeTaskNodes(nodes)
    const byId = new Map<string, TaskNodeInput>()
    for (const n of normalized) {
      const id = n.id
      if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id))
        return yield* new EpicValidationError({
          reason: `invalid task node id ${JSON.stringify(n.id)}`,
        })
      if (byId.has(id)) return yield* new EpicValidationError({ reason: `duplicate task node id "${id}"` })
      if (!n.title.trim()) return yield* new EpicValidationError({ reason: `task "${id}" is missing a title` })
      if (!n.prompt.trim()) return yield* new EpicValidationError({ reason: `task "${id}" is missing a prompt` })
      byId.set(id, n)
    }

    for (const n of normalized) {
      for (const dep of n.dependsOn ?? []) {
        if (dep === n.id)
          return yield* new EpicValidationError({
            reason: `task "${n.id}" cannot depend on itself`,
          })
        if (!byId.has(dep))
          return yield* new EpicValidationError({
            reason: `task "${n.id}" depends on unknown task "${dep}"`,
          })
      }
    }

    // Kahn's topological sort + cycle detection.
    const inDegree = new Map<string, number>()
    const dependents = new Map<string, string[]>()
    for (const n of normalized) {
      const deps = [...new Set(n.dependsOn ?? [])]
      inDegree.set(n.id, deps.length)
      for (const dep of deps) {
        const list = dependents.get(dep) ?? []
        list.push(n.id)
        dependents.set(dep, list)
      }
    }

    const queue = normalized.filter((n) => (inDegree.get(n.id) ?? 0) === 0).map((n) => n.id)
    const order: string[] = []
    while (queue.length) {
      const id = queue.shift()!
      order.push(id)
      for (const child of dependents.get(id) ?? []) {
        const next = (inDegree.get(child) ?? 0) - 1
        inDegree.set(child, next)
        if (next === 0) queue.push(child)
      }
    }

    if (order.length !== normalized.length) {
      const cycleNodes = normalized.filter((n) => (inDegree.get(n.id) ?? 0) > 0).map((n) => n.id)
      return yield* new EpicValidationError({
        reason: `cycle detected in task DAG involving: ${cycleNodes.join(", ")}`,
      })
    }

    return order
  })

export const validateDag = (nodes: readonly TaskNodeInput[]): string[] => {
  const exit = Effect.runSyncExit(validateDagEffect(nodes))
  if (Exit.isFailure(exit)) {
    const err = exit.cause.reasons.find((r) => "error" in r)
    const reason = err && "error" in err ? (err.error as EpicValidationError).reason : String(exit.cause)
    throw new Error(reason)
  }
  return [...exit.value]
}

/** Deterministic sha256 over the plan structure (title, folderId, ordered canonical task specs). */
export const hashEpicPlan = (plan: {
  readonly title: string
  readonly folderId: string
  readonly nodes: readonly Pick<TaskNodeInput, "id" | "title" | "prompt" | "dependsOn" | "baseBranch">[]
}): string => {
  const canonical = {
    title: plan.title.trim(),
    folderId: plan.folderId.trim(),
    nodes: normalizeTaskNodes(plan.nodes)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((n) => ({
        id: n.id,
        title: n.title.trim(),
        prompt: n.prompt.trim(),
        dependsOn: [...new Set(n.dependsOn ?? [])].sort(),
        baseBranch: n.baseBranch?.trim() ?? null,
      })),
  }
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex")
}

/** Pure scheduler: return pending nodes whose parents are all merged, bounded by available parallel slots. */
export const nextReadyNodes = (epic: EpicState): TaskNode[] => {
  if (epic.status !== "running") return []
  if (!epic.approvedHash || epic.approvedHash !== epic.planHash) return []

  const active = epic.nodes.filter((n) => n.status === "running" || n.status === "pr_open").length
  const slots = Math.max(0, epic.maxParallel - active)
  if (slots === 0) return []

  const byId = new Map(epic.nodes.map((n) => [n.id, n]))
  const ready = epic.nodes.filter(
    (n) => n.status === "pending" && n.dependsOn.every((dep) => byId.get(dep)?.status === "merged"),
  )
  return ready.slice(0, slots)
}

/** Format an epic plan as concise Markdown for human approval cards and CLI display. */
export const formatEpicSummary = (epic: EpicState): string => {
  const lines = [
    `Epic \`${epic.id}\` · v${epic.planVersion} · hash \`${epic.planHash.slice(0, 12)}\` · status: **${epic.status}** · max parallel: ${epic.maxParallel}`,
    "",
    ...epic.nodes.map((n) => {
      const deps = n.dependsOn.length ? ` (after: ${n.dependsOn.join(", ")})` : " (root)"
      const extra = n.prUrl ? ` · ${n.prUrl}` : n.threadId ? ` · thread ${n.threadId}` : ""
      return `- [${n.status === "merged" ? "x" : " "}] **${n.id}** [${n.status}] ${n.title}${deps}${extra}`
    }),
  ]
  return lines.join("\n")
}

const toNodes = (inputs: readonly TaskNodeInput[]): TaskNode[] =>
  normalizeTaskNodes(inputs).map((n) => ({
    id: n.id,
    title: n.title.trim(),
    prompt: n.prompt.trim(),
    dependsOn: [...new Set(n.dependsOn ?? [])],
    ...(n.baseBranch ? { baseBranch: n.baseBranch } : {}),
    status: "pending" as const,
  }))

const sameTaskDefinition = (a: TaskNode, b: TaskNodeInput): boolean =>
  a.title === b.title.trim() &&
  a.prompt === b.prompt.trim() &&
  JSON.stringify([...a.dependsOn].sort()) === JSON.stringify([...new Set(b.dependsOn ?? [])].sort()) &&
  (a.baseBranch ?? "") === (b.baseBranch?.trim() ?? "")

/** Persistent SQLite store for Epics (`epics.db`). */
export class EpicStore {
  private readonly db: Database
  private readonly items = new Map<string, EpicState>()

  constructor(root: string) {
    this.db = new Database(path.join(root, "epics.db"), { create: true })
    this.db.run("PRAGMA journal_mode = WAL")
    this.db.run(
      "CREATE TABLE IF NOT EXISTS epics (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL, data TEXT NOT NULL)",
    )
    const rows = this.db.query("SELECT data FROM epics ORDER BY updated_at DESC").all() as {
      data: string
    }[]
    for (const row of rows) {
      try {
        const exit = decodeEpicState(JSON.parse(row.data))
        if (Exit.isSuccess(exit)) this.items.set(exit.value.id, exit.value)
      } catch {
        // Ignore corrupted row.
      }
    }
  }

  private save(epic: EpicState): EpicState {
    const next: EpicState = { ...epic, updatedAt: Date.now() }
    this.items.set(next.id, next)
    this.db.run("INSERT OR REPLACE INTO epics (id, updated_at, data) VALUES (?, ?, ?)", [
      next.id,
      next.updatedAt,
      JSON.stringify(next),
    ])
    return next
  }

  list(): EpicState[] {
    return [...this.items.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  get(id: string): EpicState | undefined {
    return this.items.get(id)
  }

  byApproval(approvalId: string): EpicState | undefined {
    return [...this.items.values()].find((e) => e.approvalId === approvalId)
  }

  byThread(threadId: string): { epic: EpicState; node: TaskNode } | undefined {
    for (const epic of this.items.values()) {
      const node = epic.nodes.find((n) => n.threadId === threadId)
      if (node) return { epic, node }
    }
    return undefined
  }

  /** Create a new draft epic after validating its DAG. */
  create(input: {
    readonly id?: string
    readonly title: string
    readonly folderId: string
    readonly nodes: readonly TaskNodeInput[]
    readonly maxParallel?: number
  }): EpicState {
    const normalizedNodes = normalizeTaskNodes(input.nodes)
    validateDag(normalizedNodes)
    const id = input.id?.trim() || `epic-${crypto.randomUUID().slice(0, 8)}`
    if (this.items.has(id)) throw new Error(`epic "${id}" already exists`)
    const nodes = toNodes(normalizedNodes)
    const nowMs = Date.now()
    const epic: EpicState = {
      id,
      title: input.title.trim(),
      folderId: input.folderId.trim(),
      maxParallel:
        input.maxParallel && input.maxParallel > 0 ? Math.floor(input.maxParallel) : factoryConfig().epics.max_parallel,
      planVersion: 1,
      planHash: hashEpicPlan({ title: input.title, folderId: input.folderId, nodes }),
      approvedHash: null,
      approvalId: null,
      status: "draft",
      nodes,
      createdAt: nowMs,
      updatedAt: nowMs,
    }
    return this.save(epic)
  }

  /**
   * Revise an epic's plan. Always validates the new DAG, bumps planVersion, recomputes planHash, and clears
   * approvedHash/approvalId so any in-flight approval card for the previous version is invalidated.
   */
  revise(
    id: string,
    patch: {
      readonly title?: string
      readonly nodes?: readonly TaskNodeInput[]
      readonly maxParallel?: number
    },
    liveThreadIds?: ReadonlySet<string>,
  ): EpicState {
    const existing = this.items.get(id)
    if (!existing) throw new Error(`unknown epic "${id}"`)
    if (existing.status === "done") throw new Error(`epic "${id}" is already done`)
    const active = existing.nodes.filter(
      (n) =>
        (n.status === "running" || n.status === "pr_open") &&
        (liveThreadIds === undefined || !n.threadId || liveThreadIds.has(n.threadId)),
    )
    if (active.length)
      throw new Error(
        `cannot revise epic "${id}" while task workers are active: ${active.map((n) => n.id).join(", ")}; wait for them to finish or fail first`,
      )

    const title = patch.title?.trim() || existing.title
    const maxParallel =
      patch.maxParallel && patch.maxParallel > 0 ? Math.floor(patch.maxParallel) : existing.maxParallel

    let nodes: TaskNode[]
    if (patch.nodes) {
      const normalizedNodes = normalizeTaskNodes(patch.nodes)
      validateDag(normalizedNodes)
      // Preserve runtime state for nodes already merged/running if their id and prompt are unchanged.
      const prevById = new Map(existing.nodes.map((n) => [n.id, n]))
      nodes = normalizedNodes.map((n) => {
        const prev = prevById.get(n.id)
        if (prev?.status === "merged") {
          if (!sameTaskDefinition(prev, n))
            throw new Error(`cannot change task "${n.id}" after it has merged; add a new task instead`)
          return prev
        }
        return {
          id: n.id,
          title: n.title.trim(),
          prompt: n.prompt.trim(),
          dependsOn: [...new Set(n.dependsOn ?? [])],
          ...(n.baseBranch ? { baseBranch: n.baseBranch } : {}),
          status: "pending" as const,
        }
      })
    } else {
      nodes = existing.nodes.map((n) =>
        liveThreadIds &&
        (n.status === "running" || n.status === "pr_open") &&
        (!n.threadId || !liveThreadIds.has(n.threadId))
          ? {
              id: n.id,
              title: n.title,
              prompt: n.prompt,
              dependsOn: n.dependsOn,
              ...(n.baseBranch ? { baseBranch: n.baseBranch } : {}),
              status: "pending" as const,
            }
          : n,
      )
    }

    const planHash = hashEpicPlan({ title, folderId: existing.folderId, nodes })
    const changed = planHash !== existing.planHash
    return this.save({
      ...existing,
      title,
      maxParallel,
      nodes,
      planVersion: changed ? existing.planVersion + 1 : existing.planVersion,
      planHash,
      approvedHash: changed ? null : existing.approvedHash,
      approvalId: changed ? null : existing.approvalId,
      status: changed ? "draft" : existing.status,
    })
  }

  /** Bind a pending approval card to the current planHash. */
  bindApproval(id: string, approvalId: string): EpicState {
    const existing = this.items.get(id)
    if (!existing) throw new Error(`unknown epic "${id}"`)
    return this.save({ ...existing, approvalId, status: "awaiting_approval" })
  }

  /**
   * Approve an epic ONLY if `providedHash` exactly matches the current `epic.planHash`.
   * Rejects stale approvals with StalePlanApprovalError.
   */
  approveEffect(
    id: string,
    providedHash: string,
  ): Effect.Effect<EpicState, EpicValidationError | StalePlanApprovalError> {
    return Effect.suspend((): Effect.Effect<EpicState, EpicValidationError | StalePlanApprovalError> => {
      const existing = this.items.get(id)
      if (!existing) return Effect.fail(new EpicValidationError({ reason: `unknown epic "${id}"` }))
      if (existing.planHash !== providedHash) {
        return Effect.fail(
          new StalePlanApprovalError({
            epicId: id,
            expectedHash: existing.planHash,
            providedHash,
          }),
        )
      }
      return Effect.succeed(
        this.save({
          ...existing,
          approvedHash: existing.planHash,
          status: existing.nodes.every((n) => n.status === "merged") ? "done" : "running",
        }),
      )
    })
  }

  approve(
    id: string,
    providedHash: string,
  ): { ok: true; epic: EpicState } | { ok: false; error: string; stale: boolean } {
    const exit = Effect.runSyncExit(this.approveEffect(id, providedHash))
    if (Exit.isSuccess(exit)) return { ok: true, epic: exit.value }
    const fail = exit.cause.reasons.find((r) => "error" in r)
    const err = fail && "error" in fail ? fail.error : null
    if (err instanceof StalePlanApprovalError) {
      return {
        ok: false,
        stale: true,
        error: `Stale approval for epic ${err.epicId}: card pinned hash ${err.providedHash.slice(0, 12)}, but current plan hash is ${err.expectedHash.slice(0, 12)}. Request a fresh approval for the updated plan.`,
      }
    }
    return {
      ok: false,
      stale: false,
      error: err instanceof EpicValidationError ? err.reason : String(exit.cause),
    }
  }

  setStatus(id: string, status: EpicStatus): EpicState {
    const existing = this.items.get(id)
    if (!existing) throw new Error(`unknown epic "${id}"`)
    return this.save({ ...existing, status })
  }

  /** Update a single node's execution status and recompute epic completion (`done` when all nodes merged). */
  markNode(
    epicId: string,
    nodeId: string,
    status: TaskNodeStatus,
    extra?: { readonly threadId?: string; readonly prUrl?: string; readonly error?: string },
  ): EpicState {
    const existing = this.items.get(epicId)
    if (!existing) throw new Error(`unknown epic "${epicId}"`)
    const current = existing.nodes.find((n) => n.id === nodeId)
    if (!current) throw new Error(`unknown node "${nodeId}" in epic "${epicId}"`)
    const valid =
      (status === "running" && current.status === "pending") ||
      (status === "pr_open" && current.status === "running") ||
      (status === "merged" && (current.status === "running" || current.status === "pr_open")) ||
      (status === "failed" && ["pending", "running", "pr_open"].includes(current.status)) ||
      (status === "blocked" && current.status === "pending")
    if (!valid) throw new Error(`invalid epic node transition ${current.status} -> ${status} for "${nodeId}"`)

    const nowMs = Date.now()
    const nodes = existing.nodes.map((n) => {
      if (n.id !== nodeId) return n
      return {
        ...n,
        status,
        ...(extra?.threadId ? { threadId: extra.threadId } : {}),
        ...(extra?.prUrl ? { prUrl: extra.prUrl } : {}),
        ...(extra?.error ? { error: extra.error } : {}),
        ...(status === "running" && !n.startedAt ? { startedAt: nowMs } : {}),
        ...(status === "merged" || status === "failed" ? { finishedAt: nowMs } : {}),
      }
    })
    const allMerged = nodes.every((n) => n.status === "merged")
    const nextStatus: EpicStatus = allMerged ? "done" : existing.status
    return this.save({ ...existing, nodes, status: nextStatus })
  }

  /** Retry a failed node under the same approved plan. The caller must dispatch it after this reset. */
  retryNode(epicId: string, nodeId: string): EpicState {
    const existing = this.items.get(epicId)
    if (!existing) throw new Error(`unknown epic "${epicId}"`)
    if (existing.status !== "running" || existing.approvedHash !== existing.planHash)
      throw new Error(`epic "${epicId}" is not running under its approved plan`)
    const node = existing.nodes.find((n) => n.id === nodeId)
    if (!node) throw new Error(`unknown node "${nodeId}" in epic "${epicId}"`)
    if (node.status !== "failed" && node.status !== "blocked")
      throw new Error(`node "${nodeId}" is not failed or blocked`)
    const nodes = existing.nodes.map((n) =>
      n.id === nodeId
        ? {
            id: n.id,
            title: n.title,
            prompt: n.prompt,
            dependsOn: n.dependsOn,
            ...(n.baseBranch ? { baseBranch: n.baseBranch } : {}),
            status: "pending" as const,
          }
        : n,
    )
    return this.save({ ...existing, nodes })
  }
}

/** Recover nodes whose coordinator-owned worker was lost during process restart. */
export const recoverInterruptedEpicNodes = (store: EpicStore): EpicState[] => {
  const recovered: EpicState[] = []
  for (const epic of store.list()) {
    for (const node of epic.nodes) {
      if (node.status !== "running") continue
      recovered.push(
        store.markNode(epic.id, node.id, "failed", {
          error: "coordinator restarted while this task was running; retry after reviewing its work",
        }),
      )
    }
  }
  return recovered
}

/** Mark an active epic task failed when its conversation is deleted; merged history is never changed. */
export const failEpicNodeForDeletedThread = (store: EpicStore, threadId: string): EpicState | null => {
  const hit = store.byThread(threadId)
  if (!hit || (hit.node.status !== "running" && hit.node.status !== "pr_open")) return null
  return store.markNode(hit.epic.id, hit.node.id, "failed", {
    error: "conversation deleted; retry this task after reviewing its work",
  })
}
