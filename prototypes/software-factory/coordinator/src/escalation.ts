// Fail-closed human escalation intake gate and durable per-worktree Q&A ledger (.factory/decisions.md).
// Rejects ad-hoc agent questions outside the 6 human-only classes before creating a decision card, and persists
// answered decisions into .factory/decisions.md so later workers and goal loops never re-ask settled questions.
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import { noul } from "@typesafe-ai/sdk"
import { Data, Effect, Schema } from "effect"
import type { Approval } from "./approvals.ts"
import { factoryConfig, type FactoryConfig } from "./config.ts"
import { decisionsAvailable, systemOne } from "./decide.ts"
import { loadPrompt } from "./prompt.ts"
import { recordCase } from "./promptEval.ts"
import { artifact, ensureFactoryDir } from "./sdlc.ts"

export const ESCALATION_CLASSES = [
  "credentials",
  "spend",
  "live_infra",
  "irreversible",
  "product_decision",
  "explicit_signoff",
] as const

export const EscalationClassSchema = Schema.Literals(ESCALATION_CLASSES)
export type EscalationClass = typeof EscalationClassSchema.Type

export const DECISIONS_FILE = "decisions.md"

export class EscalationRejected extends Data.TaggedError("EscalationRejected")<{
  readonly reason: string
  readonly escalationClass: string | null
  readonly probability: number | null
}> {}

export type EscalationCheckInput = {
  readonly title: string
  readonly summary: string
  readonly escalationClass?: unknown
  readonly topic?: string
  readonly ship?: boolean
  /** Set only after the coordinator validates a request_approval plan against its live plan state. */
  readonly verifiedPlanApproval?: boolean
}

export type EscalationCheckResult = {
  readonly allowed: true
  readonly escalationClass: EscalationClass
  readonly probability: number | null
}

export type EscalationScorer = (input: {
  readonly escalationClass: EscalationClass
  readonly title: string
  readonly summary: string
  readonly topic: string
}) => Promise<number | null>

const isEscalationClass = (value: unknown): value is EscalationClass =>
  typeof value === "string" && (ESCALATION_CLASSES as readonly string[]).includes(value)

const rejectionMessage = (detail: string): string =>
  `Escalation rejected: ${detail} Allowed human-only classes: ${ESCALATION_CLASSES.join(", ")}. ` +
  `Do not write a human decision to .factory/${DECISIONS_FILE}; continue from repository evidence or submit a valid human-only request.`

const defaultScorer: EscalationScorer = async (input) => {
  if (!decisionsAvailable()) return null
  const vars = {
    escalationClass: input.escalationClass,
    title: input.title,
    summary: input.summary.slice(0, 2000),
  }
  const state = JSON.stringify({
    escalationClass: input.escalationClass,
    topic: input.topic,
    title: input.title,
    summary: input.summary.slice(0, 2000),
  })
  const res = await systemOne({
    state,
    questions: { ask: noul(loadPrompt("jev/must-ask-human", vars)) },
  })
  const p = res.answers?.ask?.noul
  if (typeof p === "number") {
    recordCase({ prompt: "jev/must-ask-human", vars, state, answer: p })
    return p
  }
  return null
}

/**
 * Evaluate whether an ask_user / request_approval call may interrupt the human.
 * Ship requests map to live_infra; validated plan approvals map to explicit_signoff.
 * All other calls must declare a valid human-only escalationClass and pass Jev's must-ask-human check.
 */
export const checkEscalationEffect = (
  input: EscalationCheckInput,
  config: FactoryConfig = factoryConfig(),
  scorer: EscalationScorer = defaultScorer,
): Effect.Effect<EscalationCheckResult, EscalationRejected> =>
  Effect.gen(function* () {
    if (input.ship === true)
      return { allowed: true as const, escalationClass: "live_infra" as const, probability: null }
    if (input.verifiedPlanApproval === true)
      return {
        allowed: true as const,
        escalationClass: "explicit_signoff" as const,
        probability: null,
      }

    const declared = isEscalationClass(input.escalationClass) ? input.escalationClass : null
    if (!config.escalation.enforce) {
      return {
        allowed: true as const,
        escalationClass: declared ?? "explicit_signoff",
        probability: null,
      }
    }

    if (!declared) {
      return yield* new EscalationRejected({
        reason: rejectionMessage(
          `missing or invalid escalationClass (${JSON.stringify(input.escalationClass ?? null)}).`,
        ),
        escalationClass: null,
        probability: null,
      })
    }

    const probability = yield* Effect.tryPromise({
      try: () =>
        scorer({
          escalationClass: declared,
          title: input.title,
          summary: input.summary,
          topic: input.topic ?? "other",
        }),
      catch: () => null,
    }).pipe(Effect.catch(() => Effect.succeed(null)))

    if (probability === null) {
      return yield* new EscalationRejected({
        reason: rejectionMessage("Jev could not verify that this request must interrupt the human."),
        escalationClass: declared,
        probability: null,
      })
    }

    if (probability < config.escalation.jev_threshold) {
      return yield* new EscalationRejected({
        reason: rejectionMessage(
          `Jev scored must-ask-human at ${probability.toFixed(2)} (< ${config.escalation.jev_threshold}) for class "${declared}".`,
        ),
        escalationClass: declared,
        probability,
      })
    }

    return { allowed: true as const, escalationClass: declared, probability }
  })

export const checkEscalation = (
  input: EscalationCheckInput,
  config: FactoryConfig = factoryConfig(),
  scorer: EscalationScorer = defaultScorer,
): Promise<
  | { ok: true; escalationClass: EscalationClass; probability: number | null }
  | { ok: false; error: string; escalationClass: string | null; probability: number | null }
> =>
  Effect.runPromise(
    checkEscalationEffect(input, config, scorer).pipe(
      Effect.map((r) => ({
        ok: true as const,
        escalationClass: r.escalationClass,
        probability: r.probability,
      })),
      Effect.catchTag("EscalationRejected", (e) =>
        Effect.succeed({
          ok: false as const,
          error: e.reason,
          escalationClass: e.escalationClass,
          probability: e.probability,
        }),
      ),
    ),
  )

// ---------- Durable Q&A ledger (.factory/decisions.md) ----------

export type DecisionLedgerEntry = {
  readonly id: string
  readonly title: string
  readonly answer: string
  readonly note?: string | null
  readonly escalationClass?: string | null
  readonly answeredBy?: string | null
  readonly at?: number
}

/** Format one durable decision entry. Marker `<!-- decision:<id> -->` makes appends idempotent. */
export const formatDecisionEntry = (e: DecisionLedgerEntry): string => {
  const at = new Date(e.at ?? Date.now()).toISOString()
  const lines = [
    `<!-- decision:${e.id} -->`,
    `## [${e.id}] ${e.title}`,
    `- Answer: ${e.answer}`,
    ...(e.note ? [`- Note: ${e.note}`] : []),
    ...(e.escalationClass ? [`- Class: ${e.escalationClass}`] : []),
    `- Decided by: ${e.answeredBy ?? "human"}`,
    `- At: ${at}`,
    "",
  ]
  return lines.join("\n")
}

/** Append an answered decision to `<workdir>/.factory/decisions.md`. Idempotent per decision id. */
export const appendDecisionLedger = (workdir: string, entry: DecisionLedgerEntry): boolean => {
  if (!workdir || !existsSync(workdir)) return false
  ensureFactoryDir(workdir)
  const file = artifact(workdir, DECISIONS_FILE)
  const existing = existsSync(file) ? readFileSync(file, "utf8") : ""
  if (existing.includes(`<!-- decision:${entry.id} -->`)) return false
  const header = existing
    ? existing.endsWith("\n\n")
      ? ""
      : existing.endsWith("\n")
        ? "\n"
        : "\n\n"
    : "# Decisions\n\n"
  appendFileSync(file, `${header}${formatDecisionEntry(entry)}`)
  return true
}

/** Persist an answered Approval into the worktree's `.factory/decisions.md`. */
export const recordApprovalDecision = (workdir: string | null | undefined, a: Approval): boolean => {
  if (!workdir || a.status !== "answered" || !a.answer) return false
  return appendDecisionLedger(workdir, {
    id: a.id,
    title: a.title,
    answer: a.answer,
    note: a.note,
    escalationClass: a.escalationClass ?? null,
    answeredBy: a.answeredBy ?? "human",
    at: a.answeredAt ?? Date.now(),
  })
}

/** Read `.factory/decisions.md` (tail-bounded so prompts stay compact). Returns "" when absent or empty. */
export const readDecisionLedger = (workdir: string | null | undefined): string => {
  if (!workdir) return ""
  const file = artifact(workdir, DECISIONS_FILE)
  if (!existsSync(file)) return ""
  return readFileSync(file, "utf8").trim()
}

/** Prompt addendum uses coordinator-owned records, never editable worktree text, as decision authority. */
export const decisionsAddendum = (
  workdir: string | null | undefined,
  entries: readonly DecisionLedgerEntry[] = [],
): string => {
  if (!workdir || entries.length === 0) return ""
  const ledger = entries.map(formatDecisionEntry).join("\n")
  return `\n\n## Prior decisions (verified by the coordinator; do not re-ask)\n${ledger}`
}
