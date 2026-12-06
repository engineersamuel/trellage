// Gate, review-lens, and evaluator yield tracking (Bitter Lesson scaffolding retirement).
// Each completed gate, lens, or evaluation records whether it caught an issue, findings kept/dropped,
// USD cost, duration, and implementer model family so low-yield scaffolding can be tuned or retired.
import { Database } from "bun:sqlite"
import path from "node:path"
import { add, totalsOf, zero } from "./costs.ts"
import type { FactoryConfig } from "./config.ts"
import type { Factory } from "./factory.ts"

export type YieldKind = "gate" | "lens" | "evaluator"

export type YieldEntry = {
  kind: YieldKind
  name: string
  modelFamily: string
  caught: boolean
  kept: number
  dropped: number
  costUsd: number
  durationMs: number
  scopeId: string
  completed?: boolean
  at?: number
}

export type StoredYieldEntry = Omit<YieldEntry, "at"> & { id: number; at: number }

export type YieldFamilyStats = {
  runs: number
  completedRuns: number
  failedRuns: number
  catches: number
  catchRate: number
}

export type YieldRow = {
  kind: YieldKind
  name: string
  /** All selected runs, including runs that failed before producing a usable result. */
  runs: number
  completedRuns: number
  failedRuns: number
  catches: number
  /** Catch rate among completed selected runs only; this does not estimate value on unselected runs. */
  catchRate: number
  kept: number
  dropped: number
  totalCostUsd: number
  avgDurationMs: number
  byModelFamily: Record<string, YieldFamilyStats>
}

export type YieldAdvisory = { row: YieldRow; reason: string }

const SCHEMA = `CREATE TABLE IF NOT EXISTS gate_yield (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  model_family TEXT NOT NULL,
  caught INTEGER NOT NULL,
  kept INTEGER NOT NULL,
  dropped INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  duration_ms INTEGER NOT NULL,
  scope_id TEXT NOT NULL,
  completed INTEGER NOT NULL DEFAULT 1
)`

type RawRow = {
  id: number
  at: number
  kind: YieldKind
  name: string
  model_family: string
  caught: number
  kept: number
  dropped: number
  cost_usd: number
  duration_ms: number
  scope_id: string
  completed: number
}

/** Persistent SQLite store for gate/lens/evaluator catch rate and cost in cos.db. */
export class YieldStore {
  private readonly db: Database

  constructor(root: string) {
    this.db = new Database(path.join(root, "cos.db"), { create: true })
    this.db.run("PRAGMA journal_mode = WAL")
    this.db.run("PRAGMA busy_timeout = 5000")
    this.db.run(SCHEMA)
    const columns = this.db.query("PRAGMA table_info(gate_yield)").all() as { name: string }[]
    if (!columns.some((column) => column.name === "completed"))
      this.db.run("ALTER TABLE gate_yield ADD COLUMN completed INTEGER NOT NULL DEFAULT 1")
  }

  record(entry: YieldEntry): void {
    this.db.run(
      `INSERT INTO gate_yield (at, kind, name, model_family, caught, kept, dropped, cost_usd, duration_ms, scope_id, completed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.at ?? Date.now(),
        entry.kind,
        entry.name,
        entry.modelFamily || "unknown",
        entry.caught ? 1 : 0,
        Math.max(0, Math.trunc(entry.kept)),
        Math.max(0, Math.trunc(entry.dropped)),
        Number.isFinite(entry.costUsd) ? Math.max(0, entry.costUsd) : 0,
        Math.max(0, Math.trunc(entry.durationMs)),
        entry.scopeId,
        entry.completed === false ? 0 : 1,
      ],
    )
  }

  recent(limit = 100): StoredYieldEntry[] {
    const rows = this.db.query("SELECT * FROM gate_yield ORDER BY id DESC LIMIT ?").all(limit) as RawRow[]
    return rows.map((r) => ({
      id: r.id,
      at: r.at,
      kind: r.kind,
      name: r.name,
      modelFamily: r.model_family,
      caught: r.caught !== 0,
      kept: r.kept,
      dropped: r.dropped,
      costUsd: r.cost_usd,
      durationMs: r.duration_ms,
      scopeId: r.scope_id,
      completed: r.completed !== 0,
    }))
  }

  summary(sinceMs = 0): YieldRow[] {
    const rows = (
      sinceMs > 0
        ? this.db.query("SELECT * FROM gate_yield WHERE at >= ? ORDER BY id").all(sinceMs)
        : this.db.query("SELECT * FROM gate_yield ORDER BY id").all()
    ) as RawRow[]

    type Acc = {
      kind: YieldKind
      name: string
      runs: number
      completedRuns: number
      failedRuns: number
      catches: number
      kept: number
      dropped: number
      totalCostUsd: number
      totalDurationMs: number
      families: Map<string, { runs: number; completedRuns: number; failedRuns: number; catches: number }>
    }

    const byKey = new Map<string, Acc>()
    for (const r of rows) {
      const key = `${r.kind}:${r.name}`
      let acc = byKey.get(key)
      if (!acc) {
        acc = {
          kind: r.kind,
          name: r.name,
          runs: 0,
          completedRuns: 0,
          failedRuns: 0,
          catches: 0,
          kept: 0,
          dropped: 0,
          totalCostUsd: 0,
          totalDurationMs: 0,
          families: new Map(),
        }
        byKey.set(key, acc)
      }
      acc.runs++
      if (r.completed) {
        acc.completedRuns++
        if (r.caught) acc.catches++
      } else {
        acc.failedRuns++
      }
      acc.kept += r.kept
      acc.dropped += r.dropped
      acc.totalCostUsd += r.cost_usd
      acc.totalDurationMs += r.duration_ms
      const fam = acc.families.get(r.model_family) ?? { runs: 0, completedRuns: 0, failedRuns: 0, catches: 0 }
      fam.runs++
      if (r.completed) {
        fam.completedRuns++
        if (r.caught) fam.catches++
      } else {
        fam.failedRuns++
      }
      acc.families.set(r.model_family, fam)
    }

    return [...byKey.values()]
      .map((a): YieldRow => {
        const byModelFamily: Record<string, YieldFamilyStats> = {}
        for (const [f, s] of a.families)
          byModelFamily[f] = {
            runs: s.runs,
            completedRuns: s.completedRuns,
            failedRuns: s.failedRuns,
            catches: s.catches,
            catchRate: s.completedRuns ? s.catches / s.completedRuns : 0,
          }
        return {
          kind: a.kind,
          name: a.name,
          runs: a.runs,
          completedRuns: a.completedRuns,
          failedRuns: a.failedRuns,
          catches: a.catches,
          catchRate: a.completedRuns ? a.catches / a.completedRuns : 0,
          kept: a.kept,
          dropped: a.dropped,
          totalCostUsd: Number(a.totalCostUsd.toFixed(4)),
          avgDurationMs: a.runs ? Math.round(a.totalDurationMs / a.runs) : 0,
          byModelFamily,
        }
      })
      .sort((a, b) => a.catchRate - b.catchRate || b.totalCostUsd - a.totalCostUsd || a.name.localeCompare(b.name))
  }

  lowYieldCandidates(minRuns: number, maxCatchRate: number, sinceMs = 0): YieldRow[] {
    return this.summary(sinceMs).filter((r) => r.completedRuns >= minRuns && r.catchRate <= maxCatchRate)
  }
}

const stores = new Map<string, YieldStore>()
export const yieldOf = (root: string): YieldStore => {
  let s = stores.get(root)
  if (!s) {
    s = new YieldStore(root)
    stores.set(root, s)
  }
  return s
}

/** Total USD spent across a set of worker ids (best-effort: 0 when store has no usage rows). */
export const workersCostUsd = (f: Factory, workerIds: readonly string[], c: FactoryConfig): number => {
  if (!workerIds.length) return 0
  try {
    const rates = f.store.rates()
    let total = zero()
    for (const id of workerIds) {
      for (const row of f.store.usageRowsOf(id))
        total = add(total, totalsOf(row, rates[row.model], c.costs.usd_per_ai_credit))
    }
    return total.usd
  } catch {
    return 0
  }
}

/** Suggest only safe, gate-specific tuning. Security, evaluator, and per-lens changes remain advisory-only. */
export const retirementConfigChange = (
  row: YieldRow,
  c: FactoryConfig,
): { key: string; value: number | boolean } | null => {
  if (row.kind === "gate" && row.name === "code-review" && c.gates.codeReview < 1)
    return {
      key: "gates.codeReview",
      value: Math.min(1, Number((c.gates.codeReview + 0.15).toFixed(2))),
    }
  return null
}

export const yieldAdvisoryReason = (row: YieldRow): string => {
  if (row.kind === "evaluator")
    return "Keep the independent evaluator enabled: R14 uses its result as an acceptance gate."
  if (row.kind === "gate" && row.name === "supply-chain")
    return "Keep the supply-chain security gate enabled; a low catch rate on clean runs is not evidence that it is safe to disable."
  if (row.kind === "lens")
    return "No automatic change: review.lens_threshold is global and would change selection for every lens."
  return "No safe automatic config change is mapped to this yield row."
}
