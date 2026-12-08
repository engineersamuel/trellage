// 5-axis merge-risk vector: Alignment, Impact, Verification, Rollback cost, Error detection.
// Combines deterministic diff/gate signals with batched Jev scoring to drive pre-ship de-risking,
// compact PR impact/rollback sections, and R14/R3 autonomous merge gating.
import { noul } from "@typesafe-ai/sdk"
import { Effect } from "effect"
import { factoryConfig, type FactoryConfig } from "./config.ts"
import { decisionsAvailable, systemOne } from "./decide.ts"
import { loadPrompt } from "./prompt.ts"
import { recordCase } from "./promptEval.ts"
import { isTestPath, type DiffFile, type Risk } from "./sdlc.ts"
import type { Evaluation } from "./evaluate.ts"

export const MERGE_RISK_AXES = ["alignment", "impact", "verification", "rollback", "errorDetection"] as const
export type MergeRiskAxis = (typeof MERGE_RISK_AXES)[number]
export type RiskLevel = "low" | "medium" | "high"

export type AxisScore = {
  axis: MergeRiskAxis
  level: RiskLevel
  probability: number | null
  reason: string
}

export type MergeRiskAssessment = {
  overall: RiskLevel
  autoMergeAllowed: boolean
  assessed: boolean
  assessmentError: string | null
  headSha: string | null
  axes: Record<MergeRiskAxis, AxisScore>
  impactMap: string
  rollbackRunbook: string
  deriskAction: string | null
  evaluatedAt: number
}

const PROMPT_FOR_AXIS: Record<MergeRiskAxis, string> = {
  alignment: "jev/merge-risk/alignment",
  impact: "jev/merge-risk/impact",
  verification: "jev/merge-risk/verification",
  rollback: "jev/merge-risk/rollback",
  errorDetection: "jev/merge-risk/error-detection",
}

const RANK: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 }
const maxLevel = (a: RiskLevel, b: RiskLevel): RiskLevel => (RANK[a] >= RANK[b] ? a : b)

const levelFromProb = (p: number, c: FactoryConfig): RiskLevel =>
  p >= c.merge_risk.high_threshold ? "high" : p >= c.merge_risk.medium_threshold ? "medium" : "low"

const STATE_OR_MIGRATION = /(migration|schema|sqlite|\.sql$|prisma|alembic|config\.ts|config\.toml|state)/i
const DEPS_OR_BUILD = /(package\.json|bun\.lock|Cargo\.toml|go\.mod|pyproject\.toml|Dockerfile|\.github\/workflows\/)/i

/** Compact ASCII blast-radius map grouped by top-level component/directory. */
export const buildImpactMap = (files: readonly DiffFile[]): string => {
  if (!files.length) return "diff (0 files)"
  const groups = new Map<string, { files: number; added: number; removed: number }>()
  for (const f of files) {
    const parts = f.path.split("/")
    const key = parts.length > 1 ? `${parts[0]}/${parts[1] ?? ""}`.replace(/\/$/, "") : "(root)"
    const cur = groups.get(key) ?? { files: 0, added: 0, removed: 0 }
    cur.files++
    cur.added += f.added
    cur.removed += f.removed
    groups.set(key, cur)
  }
  const sorted = [...groups.entries()].sort((a, b) => b[1].added + b[1].removed - (a[1].added + a[1].removed))
  const totalAdd = files.reduce((s, f) => s + f.added, 0)
  const totalRem = files.reduce((s, f) => s + f.removed, 0)
  const shown = sorted.slice(0, 12)
  const lines = [`PR diff (${files.length} files, +${totalAdd}/-${totalRem})`]
  shown.forEach(([comp, stat], idx) => {
    const branch = idx === shown.length - 1 && sorted.length <= shown.length ? "└──" : "├──"
    lines.push(`${branch} ${comp} (${stat.files} file${stat.files === 1 ? "" : "s"}, +${stat.added}/-${stat.removed})`)
  })
  if (sorted.length > shown.length) lines.push(`└── ... ${sorted.length - shown.length} more component(s)`)
  return lines.join("\n")
}

/** Concrete rollback runbook derived from diff paths and optional design.md rollback section. */
export const buildRollbackRunbook = (files: readonly DiffFile[], designRollback?: string | null): string => {
  if (designRollback && designRollback.trim()) return designRollback.trim()
  const steps: string[] = ["1. Revert merge commit: `git revert -m 1 <merge-sha>` and push to main."]
  const stateful = files.filter((f) => STATE_OR_MIGRATION.test(f.path)).map((f) => f.path)
  if (stateful.length)
    steps.push(`2. Verify persisted state/schema compatibility after revert (${stateful.slice(0, 4).join(", ")}).`)
  const deps = files.filter((f) => DEPS_OR_BUILD.test(f.path)).map((f) => f.path)
  if (deps.length)
    steps.push(`3. Reinstall frozen dependencies or re-run workflow checks (${deps.slice(0, 3).join(", ")}).`)
  steps.push(`${steps.length + 1}. Confirm default-branch CI returns green before resuming merges.`)
  return steps.join("\n")
}

export type MergeRiskInput = {
  request: string
  criteria: readonly string[]
  files: readonly DiffFile[]
  risk: Risk | null
  scopeWarning: string | null
  unprovenCriteria: readonly string[]
  evaluation?: Evaluation
  designRollback?: string | null
  diffExcerpt?: string
  headSha?: string | null
}

const deterministicFloors = (input: MergeRiskInput): Record<MergeRiskAxis, { level: RiskLevel; reason: string }> => {
  const nonDocCode = input.files.filter((f) => !isTestPath(f.path) && !/\.(md|txt|rst)$/i.test(f.path))
  const hasTests = input.files.some((f) => isTestPath(f.path))
  const stateful = input.files.filter((f) => STATE_OR_MIGRATION.test(f.path))
  const failedVerdicts = input.evaluation?.verdicts.filter((v) => v.verdict !== "pass") ?? []

  const alignment: { level: RiskLevel; reason: string } = input.scopeWarning
    ? { level: "high", reason: input.scopeWarning }
    : { level: "low", reason: "scope matches plan" }

  const impact: { level: RiskLevel; reason: string } =
    input.risk?.tier === "T2"
      ? {
          level: "medium",
          reason: `tier T2 (${input.risk.reasons.join("; ") || "large or sensitive diff"})`,
        }
      : { level: "low", reason: `tier ${input.risk?.tier ?? "T1"} (${input.files.length} files)` }

  const verification: { level: RiskLevel; reason: string } =
    failedVerdicts.length > 0
      ? {
          level: "high",
          reason: `evaluator failures: ${failedVerdicts.map((v) => v.id).join(", ")}`,
        }
      : input.unprovenCriteria.length > 0
        ? { level: "high", reason: `unproven criteria: ${input.unprovenCriteria.join(", ")}` }
        : nonDocCode.length > 0 && !hasTests
          ? { level: "medium", reason: "code changed without test file edits" }
          : { level: "low", reason: "criteria proven and tests updated" }

  const rollback: { level: RiskLevel; reason: string } =
    stateful.length > 0
      ? {
          level: "medium",
          reason: `touches schema/state/config: ${stateful
            .slice(0, 3)
            .map((f) => f.path)
            .join(", ")}`,
        }
      : { level: "low", reason: "stateless revert via git revert" }

  const silentCatch =
    input.diffExcerpt !== undefined && /^\+.*\bcatch\s*(\([^)]*\))?\s*\{\s*\}/m.test(input.diffExcerpt)
  const errorDetection: { level: RiskLevel; reason: string } = silentCatch
    ? { level: "high", reason: "diff introduces empty catch block that may swallow errors" }
    : { level: "low", reason: "no silent error suppression detected" }

  return { alignment, impact, verification, rollback, errorDetection }
}

/** Build a one-shot pre-ship de-risk action when Alignment or Error detection is high. */
export const deriskRecommendation = (
  axes: Record<MergeRiskAxis, AxisScore>,
  c: FactoryConfig = factoryConfig(),
): string | null => {
  if (!c.merge_risk.enabled || !c.merge_risk.derisk_before_ship) return null
  const actions: string[] = []
  if (axes.alignment.level === "high")
    actions.push(
      `Alignment risk is high (${axes.alignment.reason}): trim out-of-scope edits or justify them against acceptance criteria.`,
    )
  if (axes.errorDetection.level === "high")
    actions.push(
      `Error detection risk is high (${axes.errorDetection.reason}): add explicit error handling, assertions, or failure logging before shipping.`,
    )
  return actions.length ? actions.join(" ") : null
}

/** Assess all 5 merge-risk axes using deterministic floors + one batched Jev call. */
export const assessMergeRisk = (
  input: MergeRiskInput,
  c: FactoryConfig = factoryConfig(),
  deps: { available?: () => boolean; ask?: typeof systemOne; record?: typeof recordCase } = {},
): Effect.Effect<MergeRiskAssessment, never> =>
  Effect.promise(async () => {
    const floors = deterministicFloors(input)
    const available = deps.available ?? decisionsAvailable
    const ask = deps.ask ?? systemOne
    const record = deps.record ?? recordCase

    const probs: Partial<Record<MergeRiskAxis, number>> = {}
    let assessmentError: string | null =
      c.merge_risk.enabled && input.files.length === 0 ? "merge-risk diff is empty; merge risk is unassessed" : null
    let isAvailable = false
    if (c.merge_risk.enabled && input.files.length > 0) {
      try {
        isAvailable = available()
      } catch (error) {
        assessmentError = `Jev availability check failed: ${error instanceof Error ? error.message : String(error)}`
      }
    }
    if (c.merge_risk.enabled && input.files.length > 0 && isAvailable) {
      const state = JSON.stringify({
        request: input.request.slice(0, 2000),
        criteria: input.criteria,
        tier: input.risk?.tier ?? null,
        reasons: input.risk?.reasons ?? [],
        scopeWarning: input.scopeWarning,
        unprovenCriteria: input.unprovenCriteria,
        files: input.files.slice(0, 60),
        diffExcerpt: (input.diffExcerpt ?? "").slice(0, 4000),
      })
      try {
        const res = await ask({
          state,
          questions: Object.fromEntries(MERGE_RISK_AXES.map((axis) => [axis, noul(loadPrompt(PROMPT_FOR_AXIS[axis]))])),
        })
        for (const axis of MERGE_RISK_AXES) {
          const p = res.answers?.[axis]?.noul
          if (typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 1) {
            probs[axis] = p
            record({ prompt: PROMPT_FOR_AXIS[axis], vars: {}, state, answer: p })
          }
        }
        if (MERGE_RISK_AXES.some((axis) => probs[axis] === undefined))
          assessmentError = "Jev returned an incomplete merge-risk assessment"
      } catch (error) {
        assessmentError = `Jev merge-risk assessment failed: ${error instanceof Error ? error.message : String(error)}`
      }
    } else if (c.merge_risk.enabled && input.files.length > 0 && !assessmentError)
      assessmentError = "Jev is unavailable; merge risk is unassessed"
    const assessed =
      !c.merge_risk.enabled || (input.files.length > 0 && MERGE_RISK_AXES.every((axis) => probs[axis] !== undefined))

    const axes = Object.fromEntries(
      MERGE_RISK_AXES.map((axis) => {
        const floor = floors[axis]
        const p = probs[axis]
        const jevLevel = p !== undefined ? levelFromProb(p, c) : "low"
        const level = maxLevel(floor.level, jevLevel)
        const reason =
          p !== undefined
            ? `${floor.reason}; Jev risk ${p.toFixed(2)} (${jevLevel})`
            : assessmentError
              ? `${floor.reason}; ${assessmentError}`
              : floor.reason
        return [axis, { axis, level, probability: p ?? null, reason }]
      }),
    ) as Record<MergeRiskAxis, AxisScore>

    const overall = MERGE_RISK_AXES.reduce<RiskLevel>((acc, a) => maxLevel(acc, axes[a].level), "low")
    const autoMergeAllowed = !c.merge_risk.enabled || (assessed && overall === "low")
    const impactMap = buildImpactMap(input.files)
    const rollbackRunbook = buildRollbackRunbook(input.files, input.designRollback)
    const deriskAction = deriskRecommendation(axes, c)

    return {
      overall,
      autoMergeAllowed,
      assessed,
      assessmentError,
      headSha: input.headSha ?? null,
      axes,
      impactMap,
      rollbackRunbook,
      deriskAction,
      evaluatedAt: Date.now(),
    }
  })

/** Axes rated medium or high, formatted for blockers and ledger logs. */
export const nonLowAxes = (assessment: MergeRiskAssessment): string[] => [
  ...MERGE_RISK_AXES.filter((a) => assessment.axes[a].level !== "low").map(
    (a) => `${a}=${assessment.axes[a].level} (${assessment.axes[a].reason})`,
  ),
  ...(!assessment.assessed
    ? [`assessment=unavailable (${assessment.assessmentError ?? "incomplete Jev result"})`]
    : []),
]

/** An assessment is current only for the exact commit shown to the human and checked by R3. */
export const mergeRiskMatchesHead = (assessment: MergeRiskAssessment, headSha: string): boolean =>
  assessment.assessed && assessment.headSha !== null && assessment.headSha === headSha

/** Compact markdown block for .factory/pr.md and ship approvals. */
export const mergeRiskMarkdown = (assessment: MergeRiskAssessment): string => {
  const rows = MERGE_RISK_AXES.map((a) => {
    const s = assessment.axes[a]
    return `| ${a} | ${s.level.toUpperCase()} | ${s.probability === null ? "—" : s.probability.toFixed(2)} | ${s.reason} |`
  }).join("\n")
  return [
    `Overall: **${assessment.overall.toUpperCase()}** (assessment: ${assessment.assessed ? "complete" : "unavailable"}; autonomous merge: ${assessment.autoMergeAllowed ? "allowed" : "human review required"})`,
    "",
    "| Axis | Level | P(risk) | Reason |",
    "| --- | --- | --- | --- |",
    rows,
    "",
    "### Impact map",
    "```",
    assessment.impactMap,
    "```",
  ].join("\n")
}
