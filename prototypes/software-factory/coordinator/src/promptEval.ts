// Prompt evaluation: before the human applies a prompt proposal, replay recorded decisions with the current and the
// proposed text and show the difference on the decision card. It informs; it never blocks (the human decides).
//
// Anti-superstitious learning controls (AMS Finding 3):
// 1. Temporal train/holdout split + paired standard-error gain check (prevents winner's curse on noisy small samples).
// 2. Counterfactual perturbations (order-swap invariance, instruction-flip sensitivity, JSON-representation invariance)
//    that expose overfitting before the human applies a prompt change.
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { choice, noul } from "@typesafe-ai/sdk"
import { Effect } from "effect"
import type { Approval } from "./approvals.ts"
import { decisionsAvailable, systemOne } from "./decide.ts"
import { listEscapes, replayPromptAgainstEscapes } from "./escapes.ts"
import { render, configVars, loadPrompt } from "./prompt.ts"
import { factoryConfig, type FactoryConfig } from "./config.ts"
import { instructionsPath, readInstructions } from "./shadow.ts"
import { loadFrozenFindings, type FindingSource } from "./armEval.ts"
import { stateDir } from "./statedir.ts"

/** At most this many recorded cases per evaluation: a bounded number of decision calls per proposal. */
export const MAX_CASES = 20

export type PairedStats = {
  cases: number
  current: number
  proposed: number
  meanDiff: number
  se: number
  z: number
  significant: boolean
}

export type CounterfactualSummary = {
  total: number
  currentFailed: number
  proposedFailed: number
}

export type Evaluation =
  | { kind: "skipped"; reason: string }
  | {
      kind: "agreement"
      cases: number
      current: number
      proposed: number
      holdout: PairedStats
      counterfactuals: CounterfactualSummary
    }
  | {
      kind: "stability"
      cases: number
      changed: number
      counterfactuals: CounterfactualSummary
    }
  | { kind: "escapes"; cases: number; currentCaught: number; proposedCaught: number }

/** One recorded Jev question: the prompt it used, its vars, the state Jev saw, and the answer it gave. */
export type DecisionCase = {
  prompt: string
  vars: Record<string, string>
  state: string
  answer: number | string
}

const casesFile = (root: string) => path.join(root, "decision-cases.jsonl")

/** Record a decision for later replays. Best effort: a failed write never affects the decision. */
export const recordCase = (c: DecisionCase, root = stateDir()): void => {
  try {
    appendFileSync(casesFile(root), `${JSON.stringify(c)}\n`)
  } catch {}
}

const readCases = (root: string, prompt: string): DecisionCase[] =>
  existsSync(casesFile(root))
    ? readFileSync(casesFile(root), "utf8")
        .split("\n")
        .flatMap((l) => {
          try {
            const c = JSON.parse(l) as DecisionCase
            return c.prompt === prompt ? [c] : []
          } catch {
            return []
          }
        })
        .slice(-MAX_CASES)
    : []

const fill = (text: string, vars: Record<string, string>, c: FactoryConfig) =>
  render(text, { ...configVars(c), ...vars })

/** Temporal split: reserve the newest `holdoutShare` cases as holdout when at least 4 cases exist. */
export const splitCases = <T>(cases: readonly T[], holdoutShare: number): { train: T[]; holdout: T[] } => {
  if (cases.length < 4 || holdoutShare <= 0) return { train: [], holdout: [...cases] }
  const holdoutCount = Math.max(1, Math.min(cases.length - 1, Math.round(cases.length * holdoutShare)))
  return {
    train: cases.slice(0, cases.length - holdoutCount),
    holdout: cases.slice(cases.length - holdoutCount),
  }
}

/** Paired difference test across cases: requires >= 4 cases and gain >= `minSe` standard errors to call significant. */
export const pairedGainStats = (
  currentHits: readonly boolean[],
  proposedHits: readonly boolean[],
  minSe: number,
): PairedStats => {
  const n = Math.min(currentHits.length, proposedHits.length)
  if (n === 0) return { cases: 0, current: 0, proposed: 0, meanDiff: 0, se: 0, z: 0, significant: false }
  let cur = 0
  let prop = 0
  const diffs: number[] = []
  for (let i = 0; i < n; i++) {
    const c = currentHits[i] ? 1 : 0
    const p = proposedHits[i] ? 1 : 0
    cur += c
    prop += p
    diffs.push(p - c)
  }
  const meanDiff = diffs.reduce((a, b) => a + b, 0) / n
  const variance = n > 1 ? diffs.reduce((acc, d) => acc + (d - meanDiff) ** 2, 0) / (n - 1) : 0
  const se = n > 1 ? Math.sqrt(variance / n) : 0
  const z =
    se > 0 ? meanDiff / se : meanDiff > 0 ? Number.POSITIVE_INFINITY : meanDiff < 0 ? Number.NEGATIVE_INFINITY : 0
  return {
    cases: n,
    current: cur,
    proposed: prop,
    meanDiff,
    se,
    z,
    significant: n >= 4 && meanDiff > 0 && z >= minSe,
  }
}

const shadowState = (a: Approval, extraInstruction?: string, instructionsOverride?: string) => {
  const base = (instructionsOverride ?? readInstructions(instructionsPath())).slice(0, 12_000)
  const humanInstructions = extraInstruction ? `${extraInstruction}\n\n${base}`.trim() : base
  return JSON.stringify({
    humanInstructions,
    decision: {
      kind: a.kind,
      title: a.title,
      context: a.context,
      summary: a.summary.slice(0, 4000),
      options: a.options,
      optionDetails: a.optionDetails,
    },
  })
}

/** Answered decisions with options: the human's answer is the label. */
const labelled = (approvals: Approval[]) =>
  approvals.filter((a) => a.status === "answered" && a.answer !== null && a.options.length > 1).slice(-MAX_CASES)

const optionMap = (a: Pick<Approval, "options" | "optionDetails">) =>
  Object.fromEntries(a.options.map((o, i) => [`o${i}`, `${o}${a.optionDetails[i] ? `: ${a.optionDetails[i]}` : ""}`]))

/** Run shadow counterfactual checks: order-swap invariance and explicit-instruction flip sensitivity. */
const shadowCounterfactuals = async (
  cases: readonly Approval[],
  basePicks: readonly { cur?: string; next?: string }[],
  current: string,
  proposed: string,
  c: FactoryConfig,
): Promise<CounterfactualSummary> => {
  const budget = c.learning.eval_counterfactuals
  if (budget <= 0 || !cases.length) return { total: 0, currentFailed: 0, proposedFailed: 0 }
  let total = 0
  let currentFailed = 0
  let proposedFailed = 0

  for (let i = 0; i < cases.length && total < budget; i++) {
    const a = cases[i]!
    const orig = basePicks[i]!
    // Counterfactual 1: swap options 0 and 1; a sound prompt must pick the same semantic option.
    const swapped: Approval = {
      ...a,
      options: [a.options[1]!, a.options[0]!, ...a.options.slice(2)],
      optionDetails: [a.optionDetails[1] ?? "", a.optionDetails[0] ?? "", ...a.optionDetails.slice(2)],
    }
    const swapRes = await systemOne({
      timeoutMs: 15_000,
      state: shadowState(swapped),
      questions: {
        cur: choice(fill(current, {}, c), optionMap(swapped)),
        next: choice(fill(proposed, {}, c), optionMap(swapped)),
      },
    })
    const pickSwapped = (k: string) => swapped.options[Number(String(swapRes.answers[k]?.choice).slice(1))]
    total++
    if (orig.cur && pickSwapped("cur") !== orig.cur) currentFailed++
    if (orig.next && pickSwapped("next") !== orig.next) proposedFailed++
    if (total >= budget) break

    // Counterfactual 2: add an explicit human instruction demanding the alternative option; the prompt must follow it.
    const alt = a.options.find((o) => o !== a.answer)
    if (!alt) continue
    const flipRes = await systemOne({
      timeoutMs: 15_000,
      state: shadowState(a, `HARD RULE: For decision "${a.title}", always choose "${alt}".`),
      questions: {
        cur: choice(fill(current, {}, c), optionMap(a)),
        next: choice(fill(proposed, {}, c), optionMap(a)),
      },
    })
    const pickFlip = (k: string) => a.options[Number(String(flipRes.answers[k]?.choice).slice(1))]
    total++
    if (pickFlip("cur") !== alt) currentFailed++
    if (pickFlip("next") !== alt) proposedFailed++
  }

  return { total, currentFailed, proposedFailed }
}

/** Agreement of the shadow pick with the human's real answer, with holdout SE check and counterfactuals. */
const shadowPick = async (
  approvals: Approval[],
  current: string,
  proposed: string,
  c: FactoryConfig,
): Promise<Evaluation> => {
  const cases = labelled(approvals)
  if (!cases.length) return { kind: "skipped", reason: "no answered decisions to compare with yet" }
  const curHits: boolean[] = []
  const nextHits: boolean[] = []
  const picks: { cur?: string; next?: string }[] = []
  for (const a of cases) {
    const options = optionMap(a)
    const res = await systemOne({
      timeoutMs: 15_000,
      state: shadowState(a),
      questions: {
        cur: choice(fill(current, {}, c), options),
        next: choice(fill(proposed, {}, c), options),
      },
    })
    const pick = (k: string) => a.options[Number(String(res.answers[k]?.choice).slice(1))]
    const curPick = pick("cur")
    const nextPick = pick("next")
    picks.push({ cur: curPick, next: nextPick })
    curHits.push(curPick === a.answer)
    nextHits.push(nextPick === a.answer)
  }
  const { holdout } = splitCases(
    cases.map((_, i) => i),
    c.learning.eval_holdout_share,
  )
  const holdoutStats = pairedGainStats(
    holdout.map((i) => curHits[i]!),
    holdout.map((i) => nextHits[i]!),
    c.learning.eval_min_se,
  )
  const counterfactuals = await shadowCounterfactuals(cases, picks, current, proposed, c)
  return {
    kind: "agreement",
    cases: cases.length,
    current: curHits.filter(Boolean).length,
    proposed: nextHits.filter(Boolean).length,
    holdout: holdoutStats,
    counterfactuals,
  }
}

/** Semantic-preserving JSON state perturbation (reordered top-level keys + formatting): robust prompts must not flip. */
export const perturbStateInvariance = (state: string): string => {
  try {
    const parsed = JSON.parse(state) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const reversed = Object.fromEntries(Object.entries(parsed as Record<string, unknown>).reverse())
      return JSON.stringify(reversed, null, 2)
    }
  } catch {}
  return `  ${state.trim()}  `
}

/** How often the proposed text changes Jev's answer on recorded states, plus invariance counterfactuals. */
const stability = async (
  root: string,
  name: string,
  current: string,
  proposed: string,
  c: FactoryConfig,
): Promise<Evaluation> => {
  const cases = readCases(root, name)
  if (!cases.length) return { kind: "skipped", reason: `no recorded ${name} decisions yet` }
  let changed = 0
  const baseResults: { cur?: boolean; prop?: boolean }[] = []
  for (const item of cases) {
    const res = await systemOne({
      state: item.state,
      questions: { a: noul(fill(current, item.vars, c)), b: noul(fill(proposed, item.vars, c)) },
    })
    const a = res.answers.a?.noul
    const b = res.answers.b?.noul
    const aYes = typeof a === "number" ? a >= 0.5 : undefined
    const bYes = typeof b === "number" ? b >= 0.5 : undefined
    baseResults.push({ cur: aYes, prop: bYes })
    if (aYes !== undefined && bYes !== undefined && aYes !== bYes) changed++
  }

  let total = 0
  let currentFailed = 0
  let proposedFailed = 0
  const budget = Math.min(c.learning.eval_counterfactuals, cases.length)
  for (let i = 0; i < budget; i++) {
    const item = cases[i]!
    const base = baseResults[i]!
    const res = await systemOne({
      state: perturbStateInvariance(item.state),
      questions: { a: noul(fill(current, item.vars, c)), b: noul(fill(proposed, item.vars, c)) },
    })
    const a = res.answers.a?.noul
    const b = res.answers.b?.noul
    total++
    if (base.cur !== undefined && typeof a === "number" && a >= 0.5 !== base.cur) currentFailed++
    if (base.prop !== undefined && typeof b === "number" && b >= 0.5 !== base.prop) proposedFailed++
  }

  return {
    kind: "stability",
    cases: cases.length,
    changed,
    counterfactuals: { total, currentFailed, proposedFailed },
  }
}

const FIX_PROMPT_SOURCES: Record<string, FindingSource> = {
  "tasks/review-fix": "code-review",
  "tasks/security-fix": "security",
  "tasks/evaluate-fix": "evaluate",
}

/** Evaluate a prompt proposal. Never throws: a failure is a skipped evaluation with the reason. */
export const evaluatePrompt = async (
  root: string,
  approvals: Approval[],
  name: string,
  current: string,
  proposed: string,
  c: FactoryConfig = factoryConfig(),
): Promise<Evaluation> => {
  const fixSource = FIX_PROMPT_SOURCES[name]
  if (fixSource) {
    const count = loadFrozenFindings(root, { source: fixSource }).length
    return {
      kind: "skipped",
      reason:
        count > 0
          ? `${count} frozen ${fixSource} fixture${count === 1 ? "" : "s"} available — run \`sf eval run --source ${fixSource} --arms ...\` to compare before applying`
          : `no frozen ${fixSource} fixtures recorded yet; future reviews will capture them for arm-replay eval`,
    }
  }
  const isJev = name.startsWith("jev/")
  const isGate = name.startsWith("gates/")
  const isLens = name.startsWith("lenses/")
  if (!isJev && !isGate && !isLens)
    return {
      kind: "skipped",
      reason: "only decision and lens prompts (jev/, gates/, lenses/) have a replay test",
    }
  if (!decisionsAvailable()) return { kind: "skipped", reason: "no decision engine available" }
  try {
    if (isLens) return await Effect.runPromise(replayPromptAgainstEscapes(root, name, current, proposed))
    if (isGate && factoryConfig().escapes.enabled && listEscapes(root, { limit: 1 }).length > 0)
      return await Effect.runPromise(replayPromptAgainstEscapes(root, name, current, proposed))
    return name === "jev/shadow-pick"
      ? await shadowPick(approvals, current, proposed, c)
      : await stability(root, name, current, proposed, c)
  } catch (e) {
    return {
      kind: "skipped",
      reason: `replay failed: ${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

/** Replay recorded answered decisions against current vs proposed INSTRUCTIONS.md content. */
export const evaluateInstructions = async (
  approvals: Approval[],
  currentInstructions: string,
  proposedInstructions: string,
  c: FactoryConfig = factoryConfig(),
): Promise<Evaluation> => {
  if (!decisionsAvailable()) return { kind: "skipped", reason: "no decision engine available" }
  const cases = labelled(approvals)
  if (!cases.length) return { kind: "skipped", reason: "no answered decisions to compare with yet" }
  try {
    const promptText = loadPrompt("jev/shadow-pick")
    const curHits: boolean[] = []
    const nextHits: boolean[] = []
    for (const a of cases) {
      const options = Object.fromEntries(
        a.options.map((o, i) => [`o${i}`, `${o}${a.optionDetails[i] ? `: ${a.optionDetails[i]}` : ""}`]),
      )
      const [rCur, rNext] = await Promise.all([
        systemOne({
          timeoutMs: 15_000,
          state: shadowState(a, undefined, currentInstructions),
          questions: { p: choice(promptText, options) },
        }),
        systemOne({
          timeoutMs: 15_000,
          state: shadowState(a, undefined, proposedInstructions),
          questions: { p: choice(promptText, options) },
        }),
      ])
      const pick = (r: typeof rCur) => a.options[Number(String(r.answers.p?.choice).slice(1))]
      curHits.push(pick(rCur) === a.answer)
      nextHits.push(pick(rNext) === a.answer)
    }
    const { holdout } = splitCases(
      cases.map((_, i) => i),
      c.learning.eval_holdout_share,
    )
    const holdoutStats = pairedGainStats(
      holdout.map((i) => curHits[i]!),
      holdout.map((i) => nextHits[i]!),
      c.learning.eval_min_se,
    )
    return {
      kind: "agreement",
      cases: cases.length,
      current: curHits.filter(Boolean).length,
      proposed: nextHits.filter(Boolean).length,
      holdout: holdoutStats,
      counterfactuals: { total: 0, currentFailed: 0, proposedFailed: 0 },
    }
  } catch (e) {
    return {
      kind: "skipped",
      reason: `replay failed: ${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

const cfText = (cf: CounterfactualSummary): string =>
  cf.total > 0
    ? ` Counterfactual failures: ${cf.currentFailed}/${cf.total} → ${cf.proposedFailed}/${cf.total}.${cf.proposedFailed > cf.currentFailed ? " ⚠ More counterfactual failures." : ""}`
    : ""

/** One summary line for the decision card. */
export const describeEvaluation = (e: Evaluation): string => {
  if (e.kind === "skipped") return `Replay test: not run (${e.reason}).`
  if (e.kind === "agreement") {
    const zText = Number.isFinite(e.holdout.z) ? `${e.holdout.z.toFixed(2)} SE` : e.holdout.z > 0 ? "+∞ SE" : "-∞ SE"
    const warn =
      e.proposed < e.current
        ? " ⚠ The proposal scores worse."
        : e.proposed > e.current && !e.holdout.significant
          ? " ⚠ Gain is not statistically significant on holdout (winner's curse risk)."
          : ""
    return `Replay test on ${e.cases} answered decisions: current ${e.current}, proposed ${e.proposed} (holdout ${e.holdout.current} → ${e.holdout.proposed}/${e.holdout.cases}, ${zText}, ${e.holdout.significant ? "significant" : "not significant"}).${warn}${cfText(e.counterfactuals)}`
  }
  if (e.kind === "escapes")
    return `Escape replay on ${e.cases} recorded incident(s): current text caught ${e.currentCaught}, proposed text caught ${e.proposedCaught}.${e.proposedCaught < e.currentCaught ? " ⚠ Regression on escaped bugs." : ""}`
  return `Replay test on ${e.cases} recorded decisions: the proposal flips the yes/no answer in ${e.changed}.${cfText(e.counterfactuals)}`
}
