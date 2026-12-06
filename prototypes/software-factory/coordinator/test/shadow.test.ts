import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Approval } from "../src/approvals.ts"
import { appendInstructions, humanInstructionsBlock, instructionsPath, shadowStats, toShadow } from "../src/shadow.ts"

test("Jev option keys map back to option text", () => {
  expect(
    toShadow(["Approve", "Reject"], 0.8, {
      choice: "o1",
      confidence: 0.9,
      probabilities: { o0: 0.1, o1: 0.9 },
    }),
  ).toEqual({
    pick: "Reject",
    confidence: 0.9,
    covered: 0.8,
    probabilities: { Approve: 0.1, Reject: 0.9 },
  })
  expect(toShadow([], 0.2, undefined).pick).toBeNull()
})

test("stats count matches and the current streak; unscored decisions are skipped", () => {
  const a = (answer: string | null, pick: string | null) =>
    ({
      status: answer ? "answered" : "pending",
      answer,
      shadow: pick === null ? null : { pick },
    }) as Approval
  expect(shadowStats([a("A", "B"), a("A", "A"), a("B", null), a("B", "B"), a(null, "A")])).toEqual({
    scored: 3,
    matched: 2,
    streak: 2,
  })
})

test("humanInstructionsBlock reads live INSTRUCTIONS.md and appendInstructions deduplicates lines", () => {
  const prev = process.env.SF_CONFIG
  const dir = mkdtempSync(path.join(tmpdir(), "sf-instr-"))
  process.env.SF_CONFIG = path.join(dir, "config.toml")
  try {
    expect(humanInstructionsBlock()).toBe("")
    const first = appendInstructions(["- Always run tests before ship", "- Always run tests before ship"])
    expect(first).toEqual(["- Always run tests before ship"])
    expect(humanInstructionsBlock()).toContain("Always run tests before ship")
    const second = appendInstructions(["- Always run tests before ship", "- Keep PRs focused"])
    expect(second).toEqual(["- Keep PRs focused"])
    expect(readFileSync(instructionsPath(), "utf8")).toContain("- Keep PRs focused")
  } finally {
    process.env.SF_CONFIG = prev
  }
})
