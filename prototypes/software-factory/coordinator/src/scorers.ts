// Outcome-normalized cost metrics and non-static waste scorers.
// Deterministic waste signals come from events.db at zero LLM cost for every completed worker.
// Single-axis Jev scorers (prompts/jev/scorers/*.md) sample completed workers at scorers.sample_rate.
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import path from "node:path"
import { noul } from "@typesafe-ai/sdk"
import { Effect } from "effect"
import { factoryConfig, type FactoryConfig } from "./config.ts"
import type { AgentCost } from "./costs.ts"
import { decisionsAvailable, systemOne } from "./decide.ts"
import type { EventStore } from "./events.ts"
import type { FeedEvent } from "./factory.ts"
import { catalogNames, loadPrompt, promptFile } from "./prompt.ts"
import { recordCase } from "./promptEval.ts"
import { isTestPath, type DiffFile } from "./sdlc.ts"
import type { Thread } from "./threads.ts"

export const WASTE_SCORERS = ["redundant-tests", "tool-efficiency", "silent-workaround"] as const
export type WasteScorerId = string
export type ScorerScope = "worker" | "thread"

export type ScorerSpec = {
  id: string
  scope: ScorerScope
  sampleRate: number | null
  passThreshold: number | null
  selfImprovement: boolean
  skipWhenNoDiff: boolean
  appliesToSteps: string[]
  targetPrompt: string | null
  prompt: string
}

export type WorkerWasteMetrics = {
  toolCalls: number
  failedToolCalls: number
  duplicateReads: number
  maxDuplicateReads: number
  duplicateReadPaths: string[]
  repeatedFailingCommands: number
  maxRepeatedFails: number
  repeatedFailCommands: string[]
  testLines: number
  codeLines: number
  testToCodeRatio: number | null
  warnings: string[]
}

export type SingleAxisScore = {
  id: WasteScorerId
  probability: number
  passed: boolean
}

export type WorkerWasteRecord = {
  worker: string
  threadId: string | null
  folderId: string | null
  step: string | null
  configId: string | null
  promptsId: string | null
  at: number
  metrics: WorkerWasteMetrics
  sampled: boolean
  scores: SingleAxisScore[]
  scope?: ScorerScope
  rationales?: Record<string, string>
  skippedScorers?: string[]
}

export type ScorerPassRate = { total: number; passed: number; rate: number | null }
export type ScorerPassRates = Record<(typeof WASTE_SCORERS)[number], ScorerPassRate> & Record<string, ScorerPassRate>

export type OutcomeMetrics = {
  mergedPrCount: number
  totalUsd: number
  costPerMergedPr: number | null
  deliveryUsd: number
  deliveryCostPerMergedPr: number | null
  medianCycleMinutes: number | null
  p90CycleMinutes: number | null
  coordinatorTurns: number
  workerCount: number
  coordinatorTurnsPerWorker: number | null
  workersScored: number
  workersWithWasteWarnings: number
  scorerPassRates: ScorerPassRates
}

const READ_TOOLS = new Set(["view", "read", "read_file", "cat", "get_file_contents"])
const SHELL_TOOLS = new Set(["bash", "shell", "run_command", "exec", "terminal"])

const asRecord = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {}

const toolArgs = (raw: unknown): Record<string, unknown> => {
  if (typeof raw === "string") {
    try {
      return asRecord(JSON.parse(raw))
    } catch {
      return { raw }
    }
  }
  return asRecord(raw)
}

const normalizeCommand = (cmd: string): string => cmd.replace(/\s+/g, " ").trim().slice(0, 160)

const isFailedToolComplete = (data: Record<string, unknown>): boolean => {
  if (data.success === false || data.isError === true) return true
  if (typeof data.exitCode === "number" && data.exitCode !== 0) return true
  if (typeof data.error === "string" && data.error.trim().length > 0) return true
  const result = asRecord(data.result)
  if (result.success === false || result.isError === true) return true
  return false
}

/** Deterministic waste signals extracted from a worker's full events.db trace and diff. */
export const analyzeWorkerWaste = (
  events: readonly FeedEvent[],
  diff: readonly DiffFile[] = [],
  c: FactoryConfig = factoryConfig(),
): WorkerWasteMetrics => {
  const readCounts = new Map<string, number>()
  const pendingShell = new Map<string, string>()
  const failCmdCounts = new Map<string, number>()
  let toolCalls = 0
  let failedToolCalls = 0

  for (const ev of events) {
    if (ev.type === "tool.execution_start") {
      toolCalls++
      const d = asRecord(ev.data)
      const name = String(d.toolName ?? "").toLowerCase()
      const args = toolArgs(d.arguments)
      const callId = typeof d.toolCallId === "string" ? d.toolCallId : String(ev.seq)
      if (READ_TOOLS.has(name)) {
        const target = String(args.path ?? args.file_path ?? args.file ?? "").trim()
        if (target) {
          const range = Array.isArray(args.view_range)
            ? args.view_range.join(":")
            : `${args.offset ?? ""}:${args.limit ?? ""}`
          const key = `${target}@${range}`
          readCounts.set(key, (readCounts.get(key) ?? 0) + 1)
        }
      } else if (SHELL_TOOLS.has(name)) {
        const cmd = String(args.command ?? args.cmd ?? args.fullCommandText ?? "").trim()
        if (cmd) pendingShell.set(callId, normalizeCommand(cmd))
      }
    } else if (ev.type === "tool.execution_complete") {
      const d = asRecord(ev.data)
      const callId = typeof d.toolCallId === "string" ? d.toolCallId : ""
      const failed = isFailedToolComplete(d)
      if (failed) {
        failedToolCalls++
        const cmd = callId ? pendingShell.get(callId) : undefined
        if (cmd) failCmdCounts.set(cmd, (failCmdCounts.get(cmd) ?? 0) + 1)
      }
      if (callId) pendingShell.delete(callId)
    }
  }

  let duplicateReads = 0
  let maxDuplicateReads = 0
  const duplicateReadPaths: string[] = []
  for (const [key, count] of readCounts) {
    if (count > 1) {
      duplicateReads += count - 1
      if (count > maxDuplicateReads) maxDuplicateReads = count
      if (count >= c.scorers.duplicate_read_warn) duplicateReadPaths.push(`${key.split("@")[0]} (${count}x)`)
    }
  }

  let repeatedFailingCommands = 0
  let maxRepeatedFails = 0
  const repeatedFailCommands: string[] = []
  for (const [cmd, count] of failCmdCounts) {
    if (count > 1) {
      repeatedFailingCommands += count - 1
      if (count > maxRepeatedFails) maxRepeatedFails = count
      if (count >= c.scorers.repeated_fail_warn) repeatedFailCommands.push(`${cmd} (${count}x)`)
    }
  }

  let testLines = 0
  let codeLines = 0
  for (const f of diff) {
    const lines = f.added + f.removed
    if (isTestPath(f.path)) testLines += lines
    else codeLines += lines
  }
  const testToCodeRatio = codeLines > 0 ? Number((testLines / codeLines).toFixed(2)) : testLines > 0 ? testLines : null

  const warnings: string[] = []
  if (maxDuplicateReads >= c.scorers.duplicate_read_warn)
    warnings.push(`duplicate identical reads: ${duplicateReadPaths.slice(0, 3).join(", ")}`)
  if (maxRepeatedFails >= c.scorers.repeated_fail_warn)
    warnings.push(`repeated failing commands: ${repeatedFailCommands.slice(0, 2).join(", ")}`)
  if (testToCodeRatio !== null && codeLines > 0 && testToCodeRatio > c.scorers.test_to_code_warn)
    warnings.push(`high test-to-code ratio: ${testToCodeRatio} (${testLines} test vs ${codeLines} code lines)`)

  return {
    toolCalls,
    failedToolCalls,
    duplicateReads,
    maxDuplicateReads,
    duplicateReadPaths: duplicateReadPaths.slice(0, 10),
    repeatedFailingCommands,
    maxRepeatedFails,
    repeatedFailCommands: repeatedFailCommands.slice(0, 10),
    testLines,
    codeLines,
    testToCodeRatio,
    warnings,
  }
}

/** Deterministic per-worker sampling decision from worker id hash in [0, 1). */
export const shouldSampleWorker = (workerId: string, rate: number): boolean => {
  if (rate <= 0) return false
  if (rate >= 1) return true
  const hash = createHash("sha256").update(workerId).digest()
  const value = hash.readUInt32BE(0) / 0x1_0000_0000
  return value < rate
}

export type SystemOneFn = typeof systemOne

const asStringArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : []

/** Load shipped and user-overridden scorers from `prompts/jev/scorers/*.md` in TOML `order`. */
export const loadScorerCatalog = (scope?: ScorerScope): ScorerSpec[] => {
  const names = catalogNames("jev/scorers")
  const ids = names.length ? names : [...WASTE_SCORERS]
  const out: ScorerSpec[] = []
  for (const id of ids) {
    const file = promptFile(`jev/scorers/${id}`)
    const m = file.meta
    const specScope: ScorerScope = m.scope === "thread" ? "thread" : "worker"
    if (scope && specScope !== scope) continue
    out.push({
      id,
      scope: specScope,
      sampleRate: typeof m.sample_rate === "number" ? m.sample_rate : null,
      passThreshold: typeof m.pass_threshold === "number" ? m.pass_threshold : null,
      selfImprovement: m.self_improvement !== false,
      skipWhenNoDiff: m.skip_when_no_diff === true,
      appliesToSteps: asStringArray(m.applies_to_steps),
      targetPrompt: typeof m.target_prompt === "string" && m.target_prompt.trim() ? m.target_prompt.trim() : null,
      prompt: loadPrompt(`jev/scorers/${id}`),
    })
  }
  return out
}

/** N/A gate: skip scorers that do not apply to the worker's step or diff. */
export const isScorerApplicable = (
  spec: ScorerSpec,
  input: { step: string | null; metrics: WorkerWasteMetrics },
): boolean => {
  if (spec.appliesToSteps.length > 0 && input.step && !spec.appliesToSteps.includes(input.step)) return false
  if (spec.skipWhenNoDiff && input.metrics.testLines === 0 && input.metrics.codeLines === 0) return false
  return true
}

/** Synthesize a concise, evidence-backed failure rationale for downstream R31 clustering and human review. */
export const synthesizeFailureRationale = (
  scorerId: string,
  score: SingleAxisScore,
  ctx: { step: string | null; metrics: WorkerWasteMetrics; extraContext?: string },
): string => {
  const parts: string[] = [`${scorerId} failed (p=${score.probability.toFixed(2)})`]
  if (ctx.step) parts.push(`step=${ctx.step}`)
  const m = ctx.metrics
  if (scorerId === "tool-efficiency") {
    if (m.duplicateReads > 0)
      parts.push(`duplicate reads=${m.duplicateReads}${m.duplicateReadPaths[0] ? ` (${m.duplicateReadPaths[0]})` : ""}`)
    if (m.repeatedFailingCommands > 0)
      parts.push(
        `repeated command fails=${m.repeatedFailingCommands}${m.repeatedFailCommands[0] ? ` (${m.repeatedFailCommands[0]})` : ""}`,
      )
    if (m.failedToolCalls > 0) parts.push(`failed tool calls=${m.failedToolCalls}/${m.toolCalls}`)
  } else if (scorerId === "redundant-tests") {
    if (m.testToCodeRatio !== null)
      parts.push(`test/code ratio=${m.testToCodeRatio} (${m.testLines} test vs ${m.codeLines} code lines)`)
  } else if (scorerId === "silent-workaround") {
    if (m.failedToolCalls > 0) parts.push(`failed tool calls=${m.failedToolCalls}`)
    if (m.repeatedFailCommands[0]) parts.push(`repeated failure: ${m.repeatedFailCommands[0]}`)
  }
  if (m.warnings.length) parts.push(`warnings: ${m.warnings.slice(0, 2).join("; ")}`)
  if (ctx.extraContext) parts.push(ctx.extraContext)
  return parts.join(" · ")
}

const effectiveSampleRate = (spec: ScorerSpec, c: FactoryConfig): number => {
  if (c.scorers.sample_rate <= 0) return 0
  if (c.scorers.sample_rate >= 1) return 1
  return spec.sampleRate ?? c.scorers.sample_rate
}

const runCatalogScorers = (
  specs: readonly ScorerSpec[],
  input: {
    workerId: string
    step: string | null
    task: string
    metrics: WorkerWasteMetrics
    diffSummary: string
    lastMessage: string
    extraState?: Record<string, unknown>
    extraRationale?: string
  },
  c: FactoryConfig = factoryConfig(),
  deps: { available?: () => boolean; ask?: SystemOneFn; record?: typeof recordCase } = {},
): Effect.Effect<{ scores: SingleAxisScore[]; rationales: Record<string, string>; skipped: string[] }, never> =>
  Effect.promise(async () => {
    const available = deps.available ?? decisionsAvailable
    const ask = deps.ask ?? systemOne
    const record = deps.record ?? recordCase
    if (!c.scorers.enabled || !available()) return { scores: [], rationales: {}, skipped: [] }
    const applicable: ScorerSpec[] = []
    const skipped: string[] = []
    for (const spec of specs) {
      if (isScorerApplicable(spec, { step: input.step, metrics: input.metrics })) applicable.push(spec)
      else skipped.push(spec.id)
    }
    if (!applicable.length) return { scores: [], rationales: {}, skipped }
    const state = JSON.stringify({
      workerId: input.workerId,
      step: input.step,
      task: input.task.slice(0, 2000),
      metrics: input.metrics,
      diffSummary: input.diffSummary.slice(0, 4000),
      lastMessage: input.lastMessage.slice(0, 2000),
      ...(input.extraState ?? {}),
    })
    try {
      const res = await ask({
        state,
        questions: Object.fromEntries(applicable.map((spec) => [spec.id, noul(spec.prompt)])),
      })
      const scores: SingleAxisScore[] = []
      const rationales: Record<string, string> = {}
      for (const spec of applicable) {
        const p = res.answers?.[spec.id]?.noul
        if (typeof p !== "number") continue
        const threshold = spec.passThreshold ?? c.scorers.pass_threshold
        const score: SingleAxisScore = { id: spec.id, probability: p, passed: p >= threshold }
        record({ prompt: `jev/scorers/${spec.id}`, vars: {}, state, answer: p })
        scores.push(score)
        if (!score.passed) {
          rationales[spec.id] = synthesizeFailureRationale(spec.id, score, {
            step: input.step,
            metrics: input.metrics,
            extraContext: input.extraRationale,
          })
        }
      }
      return { scores, rationales, skipped }
    } catch {
      return { scores: [], rationales: {}, skipped }
    }
  })

/** Run all applicable worker-scoped single-axis waste scorers in one batched Jev call. Returns [] when unavailable. */
export const runSingleAxisScorers = (
  input: {
    workerId: string
    step: string | null
    task: string
    metrics: WorkerWasteMetrics
    diffSummary: string
    lastMessage: string
  },
  c: FactoryConfig = factoryConfig(),
  deps: { available?: () => boolean; ask?: SystemOneFn; record?: typeof recordCase } = {},
): Effect.Effect<SingleAxisScore[], never> =>
  Effect.map(runCatalogScorers(loadScorerCatalog("worker"), input, c, deps), (r) => r.scores)

export const scorerDbPath = (root: string): string => path.join(root, "scorers.db")

export class ScorerDb {
  private readonly db: Database

  constructor(file: string) {
    this.db = new Database(file, { create: true })
    this.db.run("PRAGMA journal_mode = WAL")
    this.db.run("PRAGMA synchronous = NORMAL")
    this.db.run(`CREATE TABLE IF NOT EXISTS worker_scores (
      worker TEXT PRIMARY KEY,
      thread_id TEXT,
      folder_id TEXT,
      step TEXT,
      config_id TEXT,
      prompts_id TEXT,
      at INTEGER NOT NULL,
      sampled INTEGER NOT NULL,
      metrics_json TEXT NOT NULL,
      scores_json TEXT NOT NULL,
      scope TEXT,
      rationales_json TEXT,
      skipped_json TEXT
    )`)
    const cols = new Set(
      (this.db.query("PRAGMA table_info(worker_scores)").all() as { name: string }[]).map((c) => c.name),
    )
    if (!cols.has("scope")) this.db.run("ALTER TABLE worker_scores ADD COLUMN scope TEXT")
    if (!cols.has("rationales_json")) this.db.run("ALTER TABLE worker_scores ADD COLUMN rationales_json TEXT")
    if (!cols.has("skipped_json")) this.db.run("ALTER TABLE worker_scores ADD COLUMN skipped_json TEXT")
    this.db.run("CREATE INDEX IF NOT EXISTS worker_scores_at ON worker_scores (at)")
    this.db.run("CREATE INDEX IF NOT EXISTS worker_scores_snap ON worker_scores (prompts_id, config_id, at)")
  }

  put(record: WorkerWasteRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO worker_scores
         (worker, thread_id, folder_id, step, config_id, prompts_id, at, sampled, metrics_json, scores_json, scope, rationales_json, skipped_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.worker,
        record.threadId,
        record.folderId,
        record.step,
        record.configId,
        record.promptsId,
        record.at,
        record.sampled ? 1 : 0,
        JSON.stringify(record.metrics),
        JSON.stringify(record.scores),
        record.scope ?? "worker",
        record.rationales && Object.keys(record.rationales).length ? JSON.stringify(record.rationales) : null,
        record.skippedScorers?.length ? JSON.stringify(record.skippedScorers) : null,
      )
  }

  get(worker: string): WorkerWasteRecord | null {
    const row = this.db.query("SELECT * FROM worker_scores WHERE worker = ?").get(worker) as RawRow | null
    return row ? decodeRow(row) : null
  }

  list(
    opts: { since?: number; folderId?: string; promptsId?: string; scope?: ScorerScope; limit?: number } = {},
  ): WorkerWasteRecord[] {
    const where: string[] = []
    const args: (string | number)[] = []
    if (opts.since !== undefined) {
      where.push("at >= ?")
      args.push(opts.since)
    }
    if (opts.folderId) {
      where.push("folder_id = ?")
      args.push(opts.folderId)
    }
    if (opts.promptsId) {
      where.push("prompts_id = ?")
      args.push(opts.promptsId)
    }
    if (opts.scope) {
      where.push("COALESCE(scope, 'worker') = ?")
      args.push(opts.scope)
    }
    const sql = `SELECT * FROM worker_scores ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC LIMIT ?`
    const rows = this.db.query(sql).all(...args, opts.limit ?? 500) as RawRow[]
    return rows.map(decodeRow)
  }

  close(): void {
    this.db.close()
  }
}

type RawRow = {
  worker: string
  thread_id: string | null
  folder_id: string | null
  step: string | null
  config_id: string | null
  prompts_id: string | null
  at: number
  sampled: number
  metrics_json: string
  scores_json: string
  scope?: string | null
  rationales_json?: string | null
  skipped_json?: string | null
}

const decodeRow = (r: RawRow): WorkerWasteRecord => {
  const rationales = r.rationales_json ? (JSON.parse(r.rationales_json) as Record<string, string>) : undefined
  const skippedScorers = r.skipped_json ? (JSON.parse(r.skipped_json) as string[]) : undefined
  return {
    worker: r.worker,
    threadId: r.thread_id,
    folderId: r.folder_id,
    step: r.step,
    configId: r.config_id,
    promptsId: r.prompts_id,
    at: r.at,
    sampled: r.sampled === 1,
    metrics: JSON.parse(r.metrics_json) as WorkerWasteMetrics,
    scores: JSON.parse(r.scores_json) as SingleAxisScore[],
    scope: r.scope === "thread" ? "thread" : "worker",
    ...(rationales && Object.keys(rationales).length ? { rationales } : {}),
    ...(skippedScorers?.length ? { skippedScorers } : {}),
  }
}

const percentile = (sorted: readonly number[], p: number): number | null => {
  if (!sorted.length) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))
  return Number(sorted[idx]!.toFixed(2))
}

const computeDeliveryUsd = (
  threads: readonly Thread[],
  costs: Map<string, AgentCost>,
  deliveryAgentIds?: ReadonlySet<string>,
): number => {
  if (deliveryAgentIds) {
    let sum = 0
    for (const a of costs.values()) if (deliveryAgentIds.has(a.id)) sum += a.own.usd
    return sum
  }
  const deliveryRoots = new Set(threads.filter((t) => t.worktree).map((t) => `sub-${t.id}`))
  if (deliveryRoots.size > 0) {
    const cache = new Map<string, boolean>()
    const isDelivery = (id: string, seen = new Set<string>()): boolean => {
      const hit = cache.get(id)
      if (hit !== undefined) return hit
      if (deliveryRoots.has(id)) {
        cache.set(id, true)
        return true
      }
      if (seen.has(id)) return false
      seen.add(id)
      const owner = costs.get(id)?.owner
      const res = owner ? isDelivery(owner, seen) : false
      cache.set(id, res)
      return res
    }
    let matched = 0
    let sum = 0
    for (const a of costs.values()) {
      if (isDelivery(a.id)) {
        matched++
        sum += a.own.usd
      }
    }
    if (matched > 0) return sum
  }
  // Fallback for synthetic flat cost maps without sub-<thread> hierarchy: sum worker-role costs.
  let workerSum = 0
  let workerMatches = 0
  for (const a of costs.values()) {
    if (a.role === "worker") {
      workerMatches++
      workerSum += a.own.usd
    }
  }
  return workerMatches > 0 ? workerSum : [...costs.values()].reduce((s, a) => s + a.own.usd, 0)
}

/** Compute outcome-normalized factory metrics: cost/merged-PR (total & delivery), cycle time, overhead, and pass rates. */
export const computeOutcomeMetrics = (input: {
  threads: readonly Thread[]
  costs: Map<string, AgentCost>
  records: readonly WorkerWasteRecord[]
  coordinatorTurns: number
  workerCount: number
  mergedThreadIds?: ReadonlySet<string>
  deliveryAgentIds?: ReadonlySet<string>
}): OutcomeMetrics => {
  const merged = input.threads.filter((t) => {
    if (!t.worktree) return false
    if (input.mergedThreadIds !== undefined) {
      return input.mergedThreadIds.has(t.id) || (typeof t.mergedAt === "number" && t.mergedAt > 0)
    }
    if (typeof t.mergedAt === "number" && t.mergedAt > 0) return true
    return typeof t.cleanedAt === "number" && t.cleanedAt > 0
  })
  const totalUsd = [...input.costs.values()].reduce((s, a) => s + a.own.usd, 0)
  const deliveryUsd = computeDeliveryUsd(input.threads, input.costs, input.deliveryAgentIds)
  const mergedPrCount = merged.length
  const costPerMergedPr = mergedPrCount > 0 ? Number((totalUsd / mergedPrCount).toFixed(4)) : null
  const deliveryCostPerMergedPr = mergedPrCount > 0 ? Number((deliveryUsd / mergedPrCount).toFixed(4)) : null

  const cycles = merged
    .flatMap((t) => {
      const start = t.createdAt
      const end = t.mergedAt ?? t.cleanedAt
      return typeof start === "number" && typeof end === "number" && end >= start ? [(end - start) / 60_000] : []
    })
    .sort((a, b) => a - b)

  const scorerIds = new Set<string>([...loadScorerCatalog().map((s) => s.id), ...WASTE_SCORERS])
  for (const rec of input.records) for (const s of rec.scores) scorerIds.add(s.id)

  const scorerPassRates: Record<string, ScorerPassRate> = {}
  for (const id of scorerIds) {
    const items = input.records.flatMap((r) => r.scores.filter((s) => s.id === id))
    const passed = items.filter((s) => s.passed).length
    scorerPassRates[id] = {
      total: items.length,
      passed,
      rate: items.length ? Number((passed / items.length).toFixed(3)) : null,
    }
  }

  return {
    mergedPrCount,
    totalUsd: Number(totalUsd.toFixed(4)),
    costPerMergedPr,
    deliveryUsd: Number(deliveryUsd.toFixed(4)),
    deliveryCostPerMergedPr,
    medianCycleMinutes: percentile(cycles, 0.5),
    p90CycleMinutes: percentile(cycles, 0.9),
    coordinatorTurns: input.coordinatorTurns,
    workerCount: input.workerCount,
    coordinatorTurnsPerWorker:
      input.workerCount > 0 ? Number((input.coordinatorTurns / input.workerCount).toFixed(2)) : null,
    workersScored: input.records.length,
    workersWithWasteWarnings: input.records.filter((r) => r.metrics.warnings.length > 0).length,
    scorerPassRates: scorerPassRates as ScorerPassRates,
  }
}

/** Score one completed worker (deterministic metrics always; catalog single-axis Jev scorers at sample_rate) and persist. */
export const scoreCompletedWorker = (
  input: {
    workerId: string
    threadId: string | null
    folderId: string | null
    step: string | null
    task: string
    lastMessage: string
    configId: string | null
    promptsId: string | null
    store: Pick<EventStore, "load">
    db: ScorerDb
    diff?: readonly DiffFile[]
    at?: number
  },
  c: FactoryConfig = factoryConfig(),
  deps?: { available?: () => boolean; ask?: SystemOneFn; record?: typeof recordCase },
): Effect.Effect<WorkerWasteRecord | null, never> =>
  Effect.gen(function* () {
    if (!c.scorers.enabled) return null
    const events = input.store.load(input.workerId, 20_000)
    const diff = input.diff ?? []
    const metrics = analyzeWorkerWaste(events, diff, c)
    const specs = loadScorerCatalog("worker")
    const sampledSpecs = specs.filter((spec) => shouldSampleWorker(input.workerId, effectiveSampleRate(spec, c)))
    const sampled = sampledSpecs.length > 0
    const diffSummary = diff.map((f) => `${f.path} +${f.added} -${f.removed}`).join("\n")
    const result = sampled
      ? yield* runCatalogScorers(
          sampledSpecs,
          {
            workerId: input.workerId,
            step: input.step,
            task: input.task,
            metrics,
            diffSummary,
            lastMessage: input.lastMessage,
          },
          c,
          deps,
        )
      : { scores: [], rationales: {}, skipped: [] }
    const record: WorkerWasteRecord = {
      worker: input.workerId,
      threadId: input.threadId,
      folderId: input.folderId,
      step: input.step,
      configId: input.configId,
      promptsId: input.promptsId,
      at: input.at ?? Date.now(),
      metrics,
      sampled,
      scores: result.scores,
      scope: "worker",
      ...(Object.keys(result.rationales).length ? { rationales: result.rationales } : {}),
      ...(result.skipped.length ? { skippedScorers: result.skipped } : {}),
    }
    input.db.put(record)
    return record
  })

export type ThreadStageSummary = {
  threadId: string
  folderId: string | null
  title: string
  configId: string | null
  promptsId: string | null
  workerRecords: readonly WorkerWasteRecord[]
  reviewRounds: number
  humanEscalations: number
  cycleMinutes: number | null
  merged: boolean
}

/** Score a finished delivery thread on cross-stage efficiency (rework, review bounce loops, late human steering). */
export const scoreCompletedThread = (
  input: ThreadStageSummary & { db: ScorerDb; at?: number },
  c: FactoryConfig = factoryConfig(),
  deps?: { available?: () => boolean; ask?: SystemOneFn; record?: typeof recordCase },
): Effect.Effect<WorkerWasteRecord | null, never> =>
  Effect.gen(function* () {
    if (!c.scorers.enabled) return null
    const id = `thread:${input.threadId}`
    if (input.db.get(id)) return null
    const stepCounts = new Map<string, number>()
    let toolCalls = 0
    let failedToolCalls = 0
    let duplicateReads = 0
    let repeatedFailingCommands = 0
    let testLines = 0
    let codeLines = 0
    const warnings: string[] = []
    for (const r of input.workerRecords) {
      if (r.scope === "thread") continue
      const s = r.step ?? "other"
      stepCounts.set(s, (stepCounts.get(s) ?? 0) + 1)
      toolCalls += r.metrics.toolCalls
      failedToolCalls += r.metrics.failedToolCalls
      duplicateReads += r.metrics.duplicateReads
      repeatedFailingCommands += r.metrics.repeatedFailingCommands
      testLines += r.metrics.testLines
      codeLines += r.metrics.codeLines
    }
    const implementCount = stepCounts.get("implement") ?? 0
    if (implementCount > 2) warnings.push(`multi-pass implementation rework (${implementCount} implement workers)`)
    if (input.reviewRounds > 2) warnings.push(`repeated review-fix loops (${input.reviewRounds} review rounds)`)
    if (input.humanEscalations > 1) warnings.push(`multiple human escalations (${input.humanEscalations})`)

    const metrics: WorkerWasteMetrics = {
      toolCalls,
      failedToolCalls,
      duplicateReads,
      maxDuplicateReads: duplicateReads,
      duplicateReadPaths: [],
      repeatedFailingCommands,
      maxRepeatedFails: repeatedFailingCommands,
      repeatedFailCommands: [],
      testLines,
      codeLines,
      testToCodeRatio: codeLines > 0 ? Number((testLines / codeLines).toFixed(2)) : testLines > 0 ? testLines : null,
      warnings,
    }
    const specs = loadScorerCatalog("thread")
    const sampledSpecs = specs.filter((spec) => shouldSampleWorker(id, effectiveSampleRate(spec, c)))
    const sampled = sampledSpecs.length > 0
    const extraRationale = `workers=${input.workerRecords.length}, reviewRounds=${input.reviewRounds}, escalations=${input.humanEscalations}`
    const result = sampled
      ? yield* runCatalogScorers(
          sampledSpecs,
          {
            workerId: id,
            step: "thread",
            task: input.title,
            metrics,
            diffSummary: "",
            lastMessage: extraRationale,
            extraState: {
              merged: input.merged,
              cycleMinutes: input.cycleMinutes,
              reviewRounds: input.reviewRounds,
              humanEscalations: input.humanEscalations,
              stepCounts: Object.fromEntries(stepCounts),
              workerCount: input.workerRecords.length,
            },
            extraRationale,
          },
          c,
          deps,
        )
      : { scores: [], rationales: {}, skipped: [] }

    const record: WorkerWasteRecord = {
      worker: id,
      threadId: input.threadId,
      folderId: input.folderId,
      step: "thread",
      configId: input.configId,
      promptsId: input.promptsId,
      at: input.at ?? Date.now(),
      metrics,
      sampled,
      scores: result.scores,
      scope: "thread",
      ...(Object.keys(result.rationales).length ? { rationales: result.rationales } : {}),
      ...(result.skipped.length ? { skippedScorers: result.skipped } : {}),
    }
    input.db.put(record)
    return record
  })
