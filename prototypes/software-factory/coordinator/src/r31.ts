// Feature #2: Snapshot-attributed holistic self-improvement (R31).
// Attributes worker outcomes, waste warnings, and post-merge escapes to pinned (promptsId, configId) snapshots,
// detects snapshot regressions, batches concrete failures, and enforces net-neutral prompt redraft budgets.
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import type { ControlId, Grade } from "../../shared/accountability.ts"
import type { FactoryConfig } from "./config.ts"
import { ledgerOf, type LedgerEntry } from "./cos.ts"
import type { EscapeCase } from "./escapes.ts"
import { defaultPromptsDir, loadPrompt } from "./prompt.ts"
import { loadScorerCatalog, type WorkerWasteRecord } from "./scorers.ts"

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

export type FailureCategory = "prompt" | "infra" | "review" | "stage"

export type FailureCitation = {
  source: "accountability" | "scorer" | "escape"
  folderId: string | null
  id: string
  summary: string
  promptsId: string | null
  configId: string | null
  at: number
  step?: string | null
  category?: FailureCategory
  targetPrompt?: string | null
  rationale?: string | null
  scorerId?: string | null
}

export type FailureCluster = {
  key: string
  category: FailureCategory
  targetPrompt: string | null
  folderId: string | null
  failures: FailureCitation[]
  ready: boolean
}

export type CodeownersRule = {
  pattern: string
  owners: string[]
}

/** Parse a GitHub CODEOWNERS file into ordered pattern → owners rules. */
export const parseCodeowners = (content: string): CodeownersRule[] => {
  const rules: CodeownersRule[] = []
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, "").trim()
    if (!line) continue
    const parts = line.split(/\s+/)
    const pattern = parts[0]
    const owners = parts.slice(1).filter((o) => o.startsWith("@") || o.includes("@"))
    if (pattern && owners.length) rules.push({ pattern, owners })
  }
  return rules
}

const globToRegExp = (pattern: string): RegExp => {
  const anchored = pattern.startsWith("/")
  const dirOnly = pattern.endsWith("/")
  let body = pattern.replace(/^\/+/, "").replace(/\/+$/, "")
  body = body
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "(?:.*/)?")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
  const prefix = anchored ? "^" : "(?:^|/)"
  const suffix = dirOnly ? "(?:/.*)?$" : "(?:$|/.*$)"
  return new RegExp(`${prefix}${body}${suffix}`)
}

const matchesCodeownersPattern = (pattern: string, relPath: string): boolean => {
  if (pattern === "*") return true
  const normalized = relPath.replace(/^\/+/, "")
  return globToRegExp(pattern).test(normalized)
}

/** Resolve GitHub CODEOWNERS reviewers for `changedPaths` (or default `*` owners when omitted). */
export const resolveCodeowners = (repoPath: string, changedPaths: readonly string[] = []): string[] => {
  const candidates = [
    path.join(repoPath, ".github", "CODEOWNERS"),
    path.join(repoPath, "CODEOWNERS"),
    path.join(repoPath, "docs", "CODEOWNERS"),
  ]
  const file = candidates.find((p) => existsSync(p))
  if (!file) return []
  const rules = parseCodeowners(readFileSync(file, "utf8"))
  if (!rules.length) return []
  const paths = changedPaths.length ? changedPaths : ["*"]
  const owners = new Set<string>()
  for (const target of paths) {
    let matched: string[] = []
    for (const rule of rules) {
      if (target === "*" ? rule.pattern === "*" : matchesCodeownersPattern(rule.pattern, target)) {
        matched = rule.owners
      }
    }
    for (const o of matched) owners.add(o)
  }
  return [...owners]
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

const shippedPromptExists = (name: string): boolean => existsSync(path.join(defaultPromptsDir, `${name}.md`))

const stepPromptTarget = (step: string | null): string => {
  if (step && shippedPromptExists(`steps/${step}`)) return `steps/${step}`
  return "tasks/implement-rules"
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
  const catalogById = new Map(loadScorerCatalog().map((s) => [s.id, s]))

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
        step: g.step ?? null,
        category: "prompt",
        targetPrompt: stepPromptTarget(g.step ?? null),
      })
    }
  }

  for (const s of input.scores) {
    if (s.at < input.since) continue
    const eligibleFailed = s.scores.filter((r) => !r.passed && catalogById.get(r.id)?.selfImprovement !== false)
    const failedScorers = eligibleFailed.map((r) => `${r.id} (${r.probability.toFixed(2)})`)
    if (s.metrics.warnings.length || failedScorers.length) {
      const primaryScorer = eligibleFailed[0]?.id ?? null
      const primarySpec = primaryScorer ? catalogById.get(primaryScorer) : undefined
      const isInfra =
        s.metrics.repeatedFailingCommands > 0 ||
        (primaryScorer === "silent-workaround" && s.metrics.failedToolCalls > 1)
      const category: FailureCategory =
        s.scope === "thread" || primaryScorer === "stage-efficiency" ? "stage" : isInfra ? "infra" : "prompt"
      const targetPrompt =
        category === "infra"
          ? null
          : primarySpec?.targetPrompt && shippedPromptExists(primarySpec.targetPrompt)
            ? primarySpec.targetPrompt
            : stepPromptTarget(s.step)
      const rationale =
        (primaryScorer ? s.rationales?.[primaryScorer] : undefined) ??
        Object.values(s.rationales ?? {})[0] ??
        (s.metrics.warnings.length ? s.metrics.warnings.join("; ") : null)
      out.push({
        source: "scorer",
        folderId: s.folderId,
        id: s.worker,
        summary: rationale
          ? `Worker ${s.worker} (${s.step ?? "step"}): ${rationale}`
          : `Worker ${s.worker} (${s.step ?? "step"}) waste: ${[...s.metrics.warnings, ...failedScorers].join("; ")}`,
        promptsId: s.promptsId,
        configId: s.configId,
        at: s.at,
        step: s.step,
        category,
        targetPrompt,
        rationale,
        scorerId: primaryScorer,
      })
    }
  }

  for (const e of input.escapes) {
    if (e.at < input.since) continue
    const targetPrompt = shippedPromptExists("lenses/correctness") ? "lenses/correctness" : "tasks/implement-rules"
    out.push({
      source: "escape",
      folderId: null,
      id: e.id,
      summary: `Escape (${e.kind}) on ${e.commit}: ${e.ciFailureLog.slice(0, 200)}`,
      promptsId: e.promptsId,
      configId: e.configId,
      at: e.at,
      category: "review",
      targetPrompt,
    })
  }

  return out.sort((a, b) => b.at - a.at)
}

/** Group failures by root-cause category, target prompt, and repo folder to prevent cross-domain prompt rewrites. */
export const clusterFailureBatch = (failures: readonly FailureCitation[], minClusterSize = 5): FailureCluster[] => {
  const groups = new Map<string, FailureCluster>()
  for (const f of failures) {
    const category: FailureCategory = f.category ?? (f.source === "escape" ? "review" : "prompt")
    const targetPrompt = f.targetPrompt ?? (category === "infra" ? null : "tasks/implement-rules")
    const folderId = category === "infra" ? (f.folderId ?? null) : null
    const key = `${category}:${targetPrompt ?? "infra"}:${folderId ?? "global"}`
    let g = groups.get(key)
    if (!g) {
      g = { key, category, targetPrompt, folderId, failures: [], ready: false }
      groups.set(key, g)
    }
    g.failures.push(f)
  }
  return [...groups.values()]
    .map((g) => ({ ...g, ready: g.failures.length >= minClusterSize }))
    .sort((a, b) => Number(b.ready) - Number(a.ready) || b.failures.length - a.failures.length)
}

/** Pick the highest-impact cluster: prefers ready clusters meeting `minClusterSize`, else largest cluster. */
export const selectR31Cluster = (failures: readonly FailureCitation[], minClusterSize = 5): FailureCluster | null =>
  clusterFailureBatch(failures, minClusterSize)[0] ?? null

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
  clusters: FailureCluster[]
  selectedCluster: FailureCluster | null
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
    cluster?: FailureCluster | null,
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
        clusters: [],
        selectedCluster: null,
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
    const clusters = clusterFailureBatch(failures, input.config.cos.r31_cluster_min_failures)
    const selectedCluster = clusters[0] ?? null

    if (failures.length < input.config.cos.r31_min_failures) {
      return {
        snapshots,
        regressions,
        failures,
        clusters,
        selectedCluster,
        redraftProposed: false,
        reason: `only ${failures.length} failure(s); need ${input.config.cos.r31_min_failures} before holistic redraft`,
      }
    }

    if (!input.proposeRedraft) {
      return {
        snapshots,
        regressions,
        failures,
        clusters,
        selectedCluster,
        redraftProposed: false,
        reason: `${failures.length} failures ready for holistic redraft`,
      }
    }

    const res = await input.proposeRedraft(failures, snapshots, selectedCluster)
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
      clusters,
      selectedCluster,
      redraftProposed: res.proposed,
      reason: res.detail,
    }
  })
