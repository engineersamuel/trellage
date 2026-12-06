// Shadow mode: Jev predicts the human's answer to each decision from the user's INSTRUCTIONS.md.
// The prediction is only shown next to the decision; the human still answers. Matches build the
// evidence for turning on auto-answer later.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { choice, noul } from "@typesafe-ai/sdk"
import { decisionsAvailable, systemOne } from "./decide.ts"
import { ATTENTION_KINDS, type Approval, type AttentionKind } from "./approvals.ts"
import { loadPrompt } from "./prompt.ts"

export type Shadow = {
  /** Option Jev would pick, or null when the decision has no options. */
  pick: string | null
  confidence: number
  /** Probability that the instructions clearly cover this decision. */
  covered?: number
  probabilities: Record<string, number>
  /** Optional Jev classification of which human attention queue this decision belongs to. */
  attentionKind?: AttentionKind
}

export const instructionsPath = (env = process.env): string =>
  env.SF_INSTRUCTIONS ??
  (env.SF_CONFIG
    ? path.join(path.dirname(env.SF_CONFIG), "INSTRUCTIONS.md")
    : path.join(env.XDG_CONFIG_HOME ?? path.join(env.HOME ?? "", ".config"), "trellage", "factory", "INSTRUCTIONS.md"))

export const readInstructions = (file = instructionsPath()): string =>
  existsSync(file) ? readFileSync(file, "utf8") : ""

/** Live `<human-instructions>` block appended to coordinator system prompts; empty when the file is absent or blank. */
export const humanInstructionsBlock = (file = instructionsPath()): string => {
  const text = readInstructions(file).trim()
  return text ? `\n\n<human-instructions>\n${text}\n</human-instructions>` : ""
}

const normalizeLine = (line: string) => line.trim().replace(/\s+/g, " ").toLowerCase()

/** Append unique non-empty rule lines to INSTRUCTIONS.md. Returns the lines actually written. */
export const appendInstructions = (additions: readonly string[], file = instructionsPath()): string[] => {
  const existing = readInstructions(file)
  const seen = new Set(existing.split("\n").map(normalizeLine).filter(Boolean))
  const toAdd: string[] = []
  for (const raw of additions) {
    const line = raw.trim()
    if (!line) continue
    const key = normalizeLine(line)
    if (seen.has(key)) continue
    seen.add(key)
    toAdd.push(line)
  }
  if (!toAdd.length) return []
  mkdirSync(path.dirname(file), { recursive: true })
  const prefix = existing.trimEnd()
  const body = prefix ? `${prefix}\n${toAdd.join("\n")}\n` : `# Factory instructions\n\n${toAdd.join("\n")}\n`
  writeFileSync(file, body)
  return toAdd
}

const isAttentionKind = (v: unknown): v is AttentionKind =>
  typeof v === "string" && (ATTENTION_KINDS as readonly string[]).includes(v)

/** Map Jev's answer (keys o0..oN) back to option text. */
export const toShadow = (
  options: string[],
  covered: number,
  next: { choice: string; confidence: number; probabilities: Record<string, number> } | undefined,
  attentionKind?: AttentionKind,
): Shadow => {
  const opt = (k: string) => options[Number(k.slice(1))] ?? k
  return {
    pick: next ? opt(next.choice) : null,
    confidence: next?.confidence ?? 0,
    covered,
    probabilities: Object.fromEntries(Object.entries(next?.probabilities ?? {}).map(([k, v]) => [opt(k), v])),
    ...(attentionKind ? { attentionKind } : {}),
  }
}

/** Ask Jev what the human would answer. Null when Jev is not configured. */
export const predict = async (a: Approval, instructions: string): Promise<Shadow | null> => {
  if (!decisionsAvailable()) return null
  const res = await systemOne({
    timeoutMs: 15_000,
    state: JSON.stringify({
      humanInstructions: instructions.slice(0, 12_000),
      decision: {
        kind: a.kind,
        title: a.title,
        context: a.context,
        summary: a.summary.slice(0, 4000),
        options: a.options,
        optionDetails: a.optionDetails,
      },
    }),
    questions: {
      covered: noul(loadPrompt("jev/shadow-covered")),
      attentionKind: choice(loadPrompt("jev/attention-kind"), {
        ops: "Hands-on IT/DevOps setup: commands, accounts, auth, credentials, host tools, or stuck tooling",
        taste: "Subjective design, UX, architecture, naming, plan, or review-findings preference",
        accountability:
          "Irreversible or authority-bearing sign-off: ship, merge, delete, cost limit, config, or release",
      }),
      ...(a.options.length
        ? {
            next: choice(
              loadPrompt("jev/shadow-pick"),
              Object.fromEntries(
                a.options.map((o, i) => [`o${i}`, `${o}${a.optionDetails[i] ? `: ${a.optionDetails[i]}` : ""}`]),
              ),
            ),
          }
        : {}),
    },
  })
  if (typeof res.answers.covered?.noul !== "number") return null
  const kindChoice = res.answers.attentionKind?.choice
  return toShadow(
    a.options,
    res.answers.covered.noul,
    typeof res.answers.next?.choice === "string" ? res.answers.next : undefined,
    isAttentionKind(kindChoice) ? kindChoice : undefined,
  )
}

/** Agreement between Jev and the human over answered decisions, oldest first. */
export const shadowStats = (items: Approval[]) => {
  const scored = items.filter((a) => a.status === "answered" && a.shadow?.pick)
  let streak = 0
  for (const a of scored) streak = a.shadow!.pick === a.answer ? streak + 1 : 0
  return {
    scored: scored.length,
    matched: scored.filter((a) => a.shadow!.pick === a.answer).length,
    streak,
  }
}
