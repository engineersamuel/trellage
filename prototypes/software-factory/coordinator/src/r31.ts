// Feature #2: Snapshot-attributed holistic self-improvement (R31).
// Attributes worker outcomes, waste warnings, and post-merge escapes to pinned (promptsId, configId) snapshots,
// detects snapshot regressions, batches concrete failures, and enforces net-neutral prompt redraft budgets.
import { Effect } from "effect"
import type { ControlId, Grade } from "../../shared/accountability.ts"
import type { FactoryConfig } from "./config.ts"
import { ledgerOf, type LedgerEntry } from "./cos.ts"
import type { EscapeCase } from "./escapes.ts"
import { loadPrompt } from "./prompt.ts"
import type { WorkerWasteRecord } from "./scorers.ts"

export type SnapshotMetrics = {
  key: string
  promptsId: string | null
  configId: string | null
  workers: number
  failures: number
  passRate: number
  wasteWarnings: number
  escapes: number
  firstSeenAt: number
  lastSeenAt: number
}

export type SnapshotRegression = {
  current: SnapshotMetrics
  previous: SnapshotMetrics
  passRateDrop: number
  newEscapes: number
  recommendation: string
}

export type FailureCitation = {
  source: "accountability" | "scorer" | "escape"
  folderId: string | null
  id: string
  summary: string
  promptsId: string | null
  configId: string | null
  at: number
}

export type RedraftBudgetCheck = {
  ok: boolean
  currentLines: number
  proposedLines: number
  maxLines: number
  currentChars: number
  proposedChars: number
  maxChars: number
  reason: string
}

const snapshotKey = (promptsId: string | null, configId: string | null): string =>
  `${promptsId ?? "default"}::${configId ?? "default"}`

/** Attribute worker outcomes, waste warnings, and post-merge escapes to (promptsId, configId) snapshots. */
export const attributeSnapshots = (input: {
  scores: readonly WorkerWasteRecord[]
  escapes: readonly EscapeCase[]
  grades?: readonly Grade[]
}): SnapshotMetrics[] => {
  const gradeByWorker = new Map<string, Grade>()
  for (const g of input.grades ?? []) gradeByWorker.set(g.worker, g)

  const buckets = new Map<
    string,
    {
      promptsId: string | null
      configId: string | null
      workers: number
      failures: number
      wasteWarnings: number
      escapes: number
      firstSeenAt: number
      lastSeenAt: number
    }
  >()

  const touch = (promptsId: string | null, configId: string | null, at: number) => {
    const key = snapshotKey(promptsId, configId)
    let b = buckets.get(key)
    if (!b) {
      b = {
        promptsId,
        configId,
        workers: 0,
        failures: 0,
        wasteWarnings: 0,
        escapes: 0,
        firstSeenAt: at,
        lastSeenAt: at,
      }
      buckets.set(key, b)
    } else {
      b.firstSeenAt = Math.min(b.firstSeenAt, at)
      b.lastSeenAt = Math.max(b.lastSeenAt, at)
    }
    return b
  }

  for (const s of input.scores) {
    if (!s.promptsId || !s.configId) continue
    const b = touch(s.promptsId, s.configId, s.at)
    b.workers++
    const grade = gradeByWorker.get(s.worker)
    const gradeFailed = grade ? Object.values(grade.controls).some((c) => c.result === "fail") : false
    const scorerFailed = s.scores.some((r) => !r.passed)
    if (gradeFailed || scorerFailed) b.failures++
    if (s.metrics.warnings.length > 0 || scorerFailed) b.wasteWarnings++
  }

  for (const e of input.escapes) {
    if (!e.promptsId || !e.configId) continue
    const b = touch(e.promptsId, e.configId, e.at)
    b.escapes++
  }

  return [...buckets.entries()]
    .map(([key, b]) => ({
      key,
      promptsId: b.promptsId,
      configId: b.configId,
      workers: b.workers,
      failures: b.failures,
      passRate: b.workers > 0 ? Number(((b.workers - b.failures) / b.workers).toFixed(4)) : 1,
      wasteWarnings: b.wasteWarnings,
      escapes: b.escapes,
      firstSeenAt: b.firstSeenAt,
      lastSeenAt: b.lastSeenAt,
    }))
    .sort((a, b) => a.firstSeenAt - b.firstSeenAt)
}

/** Detect snapshots whose pass rate dropped by >= threshold or accumulated new escapes vs the prior snapshot. */
export const detectSnapshotRegressions = (
  snapshots: readonly SnapshotMetrics[],
  dropThreshold: number,
  minWorkers = 3,
): SnapshotRegression[] => {
  const eligible = snapshots.filter((s) => s.workers >= minWorkers)
  const out: SnapshotRegression[] = []
  for (let i = 1; i < eligible.length; i++) {
    const prev = eligible[i - 1]!
    const cur = eligible[i]!
    const passRateDrop = Number((prev.passRate - cur.passRate).toFixed(4))
    const newEscapes = Math.max(0, cur.escapes - prev.escapes)
    if (passRateDrop >= dropThreshold || (newEscapes >= 2 && cur.passRate < prev.passRate)) {
      out.push({
        current: cur,
        previous: prev,
        passRateDrop,
        newEscapes,
        recommendation: `Snapshot ${cur.key} regressed vs ${prev.key} (pass rate ${(prev.passRate * 100).toFixed(1)}% -> ${(cur.passRate * 100).toFixed(1)}%, escapes ${prev.escapes} -> ${cur.escapes}). Consider reverting prompts/config to ${prev.key}.`,
      })
    }
  }
  return out
}

/** Enforce net-neutral (or bounded) line and character budget on holistic prompt redrafts. */
export const checkRedraftBudget = (
  currentText: string,
  proposedText: string,
  maxGrowthRatio = 0,
): RedraftBudgetCheck => {
  const currentLines = currentText.trim() ? currentText.trim().split("\n").length : 0
  const proposedLines = proposedText.trim() ? proposedText.trim().split("\n").length : 0
  const currentChars = currentText.trim().length
  const proposedChars = proposedText.trim().length
  const ratio = Math.max(0, maxGrowthRatio)
  const maxLines = Math.max(currentLines, Math.floor(currentLines * (1 + ratio)))
  const maxChars = Math.max(currentChars, Math.floor(currentChars * (1 + ratio)))

  if (proposedLines === 0 || proposedChars === 0) {
    return {
      ok: false,
      currentLines,
      proposedLines,
      maxLines,
      currentChars,
      proposedChars,
      maxChars,
      reason: "proposed redraft is empty",
    }
  }
  if (proposedLines > maxLines || proposedChars > maxChars) {
    return {
      ok: false,
      currentLines,
      proposedLines,
      maxLines,
      currentChars,
      proposedChars,
      maxChars,
      reason: `redraft exceeded budget: ${proposedLines}/${maxLines} lines, ${proposedChars}/${maxChars} chars (must condense instead of appending)`,
    }
  }
  return {
    ok: true,
    currentLines,
    proposedLines,
    maxLines,
    currentChars,
    proposedChars,
    maxChars,
    reason: `within budget (${proposedLines}/${maxLines} lines, ${proposedChars}/${maxChars} chars)`,
  }
}

/** Collect concrete failures from calibrated accountability grades, waste scorers, and recorded escapes. */
export const collectFailureBatch = (input: {
  grades: readonly Grade[]
  calibrated: ReadonlySet<ControlId>
  scores: readonly WorkerWasteRecord[]
  escapes: readonly EscapeCase[]
  since: number
}): FailureCitation[] => {
  const out: FailureCitation[] = []
  const scoreByWorker = new Map(input.scores.map((s) => [s.worker, s]))

  for (const g of input.grades) {
    if (g.stoppedAt < input.since) continue
    const linked = scoreByWorker.get(g.worker)
    for (const control of input.calibrated) {
      if (g.controls[control].result !== "fail") continue
      out.push({
        source: "accountability",
        folderId: g.folderId ?? null,
        id: `${g.worker}:${control}`,
        summary: `Accountability control ${control} failed in worker ${g.worker}`,
        promptsId: linked?.promptsId ?? null,
        configId: linked?.configId ?? null,
        at: g.stoppedAt,
      })
    }
  }

  for (const s of input.scores) {
    if (s.at < input.since) continue
    const failedScorers = s.scores.filter((r) => !r.passed).map((r) => `${r.id} (${r.probability.toFixed(2)})`)
    if (s.metrics.warnings.length || failedScorers.length) {
      out.push({
        source: "scorer",
        folderId: s.folderId,
        id: s.worker,
        summary: `Worker ${s.worker} (${s.step ?? "step"}) waste: ${[...s.metrics.warnings, ...failedScorers].join("; ")}`,
        promptsId: s.promptsId,
        configId: s.configId,
        at: s.at,
      })
    }
  }

  for (const e of input.escapes) {
    if (e.at < input.since) continue
    out.push({
      source: "escape",
      folderId: null,
      id: e.id,
      summary: `Escape (${e.kind}) on ${e.commit}: ${e.ciFailureLog.slice(0, 200)}`,
      promptsId: e.promptsId,
      configId: e.configId,
      at: e.at,
    })
  }

  return out.sort((a, b) => b.at - a.at)
}

/** Build the holistic redraft prompt payload for a target prompt file. */
export const buildRedraftPrompt = (
  target: string,
  currentBody: string,
  failures: readonly FailureCitation[],
  maxGrowthRatio = 0,
): string => {
  const currentLines = Math.max(1, currentBody.trim().split("\n").length)
  const currentChars = Math.max(1, currentBody.trim().length)
  const ratio = Math.max(0, maxGrowthRatio)
  return loadPrompt("cos/r31-redraft", {
    target,
    current: currentBody.trim(),
    failures: failures
      .slice(0, 12)
      .map((f) => `- [${f.source}] (${f.id}, snapshot=${snapshotKey(f.promptsId, f.configId)}): ${f.summary}`)
      .join("\n"),
    max_lines: Math.floor(currentLines * (1 + ratio)),
    max_chars: Math.floor(currentChars * (1 + ratio)),
  })
}

export type HolisticR31Result = {
  snapshots: SnapshotMetrics[]
  regressions: SnapshotRegression[]
  failures: FailureCitation[]
  redraftProposed: boolean
  reason: string
}

/** Run snapshot-attributed regression analysis and optional holistic redraft proposal. */
export const runHolisticR31 = (input: {
  root: string
  grades: readonly Grade[]
  calibrated: ReadonlySet<ControlId>
  scores: readonly WorkerWasteRecord[]
  escapes: readonly EscapeCase[]
  config: FactoryConfig
  now?: number
  windowMs?: number
  publish?: (entry: LedgerEntry) => void
  onRegression?: (regression: SnapshotRegression) => void
  proposeRedraft?: (
    failures: readonly FailureCitation[],
    snapshots: readonly SnapshotMetrics[],
  ) => Promise<{ proposed: boolean; detail: string }>
}): Effect.Effect<HolisticR31Result, never> =>
  Effect.promise(async () => {
    const now = input.now ?? Date.now()
    const since = now - (input.windowMs ?? 7 * 86_400_000)
    if (!input.config.cos.rules.r31 || !input.config.accountability.enabled)
      return {
        snapshots: [],
        regressions: [],
        failures: [],
        redraftProposed: false,
        reason: "R31 is disabled by config",
      }
    const { grades, calibrated } = input
    const scores = input.scores.filter((s) => s.at >= since && s.at <= now)
    const escapes = input.escapes.filter((e) => e.at >= since && e.at <= now)
    const snapshots = attributeSnapshots({ scores, escapes, grades })
    const regressions = detectSnapshotRegressions(snapshots, input.config.cos.r31_regression_drop)
    const ledger = ledgerOf(input.root)

    const holisticHistory = ledger.list(1000).filter((e) => e.rule === "R31H")
    const previousStates = new Map<string, "active" | "resolved">()
    for (const entry of holisticHistory) {
      const match = entry.action.match(/^snapshot regression (detected|resolved): (.+)$/)
      if (!match || previousStates.has(match[2]!)) continue
      previousStates.set(match[2]!, match[1] === "detected" ? "active" : "resolved")
    }
    const currentKeys = new Set(regressions.map((r) => `${r.previous.key}=>${r.current.key}`))
    for (const reg of regressions) {
      input.onRegression?.(reg)
      const key = `${reg.previous.key}=>${reg.current.key}`
      if (previousStates.get(key) === "active") continue
      const entry = ledger.add(
        {
          rule: "R31H",
          threadId: null,
          action: `snapshot regression detected: ${key}`,
          result: "done",
          detail: reg.recommendation,
        },
        now,
      )
      input.publish?.(entry)
    }
    for (const [key, state] of previousStates) {
      if (state !== "active" || currentKeys.has(key)) continue
      const entry = ledger.add(
        {
          rule: "R31H",
          threadId: null,
          action: `snapshot regression resolved: ${key}`,
          result: "done",
          detail: "The snapshot regression is no longer present in the rolling analysis window.",
        },
        now,
      )
      input.publish?.(entry)
    }

    const failures = collectFailureBatch({
      grades,
      calibrated,
      scores,
      escapes,
      since,
    })

    if (failures.length < input.config.cos.r31_min_failures) {
      return {
        snapshots,
        regressions,
        failures,
        redraftProposed: false,
        reason: `only ${failures.length} failure(s); need ${input.config.cos.r31_min_failures} before holistic redraft`,
      }
    }

    if (!input.proposeRedraft) {
      return {
        snapshots,
        regressions,
        failures,
        redraftProposed: false,
        reason: `${failures.length} failures ready for holistic redraft`,
      }
    }

    const res = await input.proposeRedraft(failures, snapshots)
    const previousRedraft = holisticHistory.find((entry) => entry.action === "holistic prompt redraft")
    if (
      !previousRedraft ||
      previousRedraft.result !== (res.proposed ? "done" : "refused") ||
      previousRedraft.detail !== res.detail
    ) {
      const entry = ledger.add(
        {
          rule: "R31H",
          threadId: null,
          action: "holistic prompt redraft",
          result: res.proposed ? "done" : "refused",
          detail: res.detail,
        },
        now,
      )
      input.publish?.(entry)
    }
    return {
      snapshots,
      regressions,
      failures,
      redraftProposed: res.proposed,
      reason: res.detail,
    }
  })
