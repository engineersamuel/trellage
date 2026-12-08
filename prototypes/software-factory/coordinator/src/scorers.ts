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
import { loadPrompt } from "./prompt.ts"
import { recordCase } from "./promptEval.ts"
import { isTestPath, type DiffFile } from "./sdlc.ts"
import type { Thread } from "./threads.ts"

export const WASTE_SCORERS = ["redundant-tests", "tool-efficiency", "silent-workaround"] as const
export type WasteScorerId = (typeof WASTE_SCORERS)[number]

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
}

export type OutcomeMetrics = {
  mergedPrCount: number
  totalUsd: number
  costPerMergedPr: number | null
  medianCycleMinutes: number | null
  p90CycleMinutes: number | null
  coordinatorTurns: number
  workerCount: number
  coordinatorTurnsPerWorker: number | null
  workersScored: number
  workersWithWasteWarnings: number
  scorerPassRates: Record<WasteScorerId, { total: number; passed: number; rate: number | null }>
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

/** Run all single-axis waste scorers in one batched Jev call. Returns [] when unavailable or not sampled. */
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
  Effect.promise(async () => {
    const available = deps.available ?? decisionsAvailable
    const ask = deps.ask ?? systemOne
    const record = deps.record ?? recordCase
    if (!c.scorers.enabled || !available()) return []
    const state = JSON.stringify({
      workerId: input.workerId,
      step: input.step,
      task: input.task.slice(0, 2000),
      metrics: input.metrics,
      diffSummary: input.diffSummary.slice(0, 4000),
      lastMessage: input.lastMessage.slice(0, 2000),
    })
    try {
      const res = await ask({
        state,
        questions: Object.fromEntries(WASTE_SCORERS.map((id) => [id, noul(loadPrompt(`jev/scorers/${id}`))])),
      })
      const out: SingleAxisScore[] = []
      for (const id of WASTE_SCORERS) {
        const p = res.answers?.[id]?.noul
        if (typeof p !== "number") continue
        record({ prompt: `jev/scorers/${id}`, vars: {}, state, answer: p })
        out.push({ id, probability: p, passed: p >= c.scorers.pass_threshold })
      }
      return out
    } catch {
      return []
    }
  })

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
      scores_json TEXT NOT NULL
    )`)
    this.db.run("CREATE INDEX IF NOT EXISTS worker_scores_at ON worker_scores (at)")
    this.db.run("CREATE INDEX IF NOT EXISTS worker_scores_snap ON worker_scores (prompts_id, config_id, at)")
  }

  put(record: WorkerWasteRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO worker_scores
         (worker, thread_id, folder_id, step, config_id, prompts_id, at, sampled, metrics_json, scores_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      )
  }

  get(worker: string): WorkerWasteRecord | null {
    const row = this.db.query("SELECT * FROM worker_scores WHERE worker = ?").get(worker) as RawRow | null
    return row ? decodeRow(row) : null
  }

  list(opts: { since?: number; folderId?: string; promptsId?: string; limit?: number } = {}): WorkerWasteRecord[] {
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
}

const decodeRow = (r: RawRow): WorkerWasteRecord => ({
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
})

const percentile = (sorted: readonly number[], p: number): number | null => {
  if (!sorted.length) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))
  return Number(sorted[idx]!.toFixed(2))
}

/** Compute outcome-normalized factory metrics: cost/merged-PR, cycle time, coordinator overhead, and waste pass rates. */
export const computeOutcomeMetrics = (input: {
  threads: readonly Thread[]
  costs: Map<string, AgentCost>
  records: readonly WorkerWasteRecord[]
  coordinatorTurns: number
  workerCount: number
  mergedThreadIds?: ReadonlySet<string>
}): OutcomeMetrics => {
  const merged = input.threads.filter((t) => {
    if (!t.worktree) return false
    if (input.mergedThreadIds?.has(t.id)) return true
    return typeof t.cleanedAt === "number" && t.cleanedAt > 0
  })
  const totalUsd = [...input.costs.values()].reduce((s, a) => s + a.own.usd, 0)
  const mergedPrCount = merged.length
  const costPerMergedPr = mergedPrCount > 0 ? Number((totalUsd / mergedPrCount).toFixed(4)) : null

  const cycles = merged
    .flatMap((t) => {
      const start = t.createdAt
      const end = t.cleanedAt
      return typeof start === "number" && typeof end === "number" && end >= start ? [(end - start) / 60_000] : []
    })
    .sort((a, b) => a - b)

  const scorerPassRates = Object.fromEntries(
    WASTE_SCORERS.map((id) => {
      const items = input.records.flatMap((r) => r.scores.filter((s) => s.id === id))
      const passed = items.filter((s) => s.passed).length
      return [
        id,
        {
          total: items.length,
          passed,
          rate: items.length ? Number((passed / items.length).toFixed(3)) : null,
        },
      ]
    }),
  ) as OutcomeMetrics["scorerPassRates"]

  return {
    mergedPrCount,
    totalUsd: Number(totalUsd.toFixed(4)),
    costPerMergedPr,
    medianCycleMinutes: percentile(cycles, 0.5),
    p90CycleMinutes: percentile(cycles, 0.9),
    coordinatorTurns: input.coordinatorTurns,
    workerCount: input.workerCount,
    coordinatorTurnsPerWorker:
      input.workerCount > 0 ? Number((input.coordinatorTurns / input.workerCount).toFixed(2)) : null,
    workersScored: input.records.length,
    workersWithWasteWarnings: input.records.filter((r) => r.metrics.warnings.length > 0).length,
    scorerPassRates,
  }
}

/** Score one completed worker (deterministic metrics always; single-axis Jev scorers at sample_rate) and persist. */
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
    const sampled = shouldSampleWorker(input.workerId, c.scorers.sample_rate)
    const diffSummary = diff.map((f) => `${f.path} +${f.added} -${f.removed}`).join("\n")
    const scores = sampled
      ? yield* runSingleAxisScorers(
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
      : []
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
      scores,
    }
    input.db.put(record)
    return record
  })
