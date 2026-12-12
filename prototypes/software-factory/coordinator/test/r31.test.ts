import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { factoryConfig } from "../src/config.ts"
import { ledgerOf, r31Due } from "../src/cos.ts"
import type { ControlId } from "../../shared/accountability.ts"
import type { EscapeCase } from "../src/escapes.ts"
import {
  attributeSnapshots,
  buildRedraftPrompt,
  checkRedraftBudget,
  clusterFailureBatch,
  collectFailureBatch,
  detectSnapshotRegressions,
  parseCodeowners,
  resolveCodeowners,
  runHolisticR31,
} from "../src/r31.ts"
import type { WorkerWasteRecord } from "../src/scorers.ts"

const mkScore = (
  worker: string,
  promptsId: string,
  passed: boolean,
  at: number,
  warnings: string[] = [],
): WorkerWasteRecord => ({
  worker,
  threadId: `t-${worker}`,
  folderId: "repo-1",
  step: "implement",
  configId: "cfg-1",
  promptsId,
  at,
  sampled: true,
  metrics: {
    toolCalls: 10,
    failedToolCalls: 0,
    duplicateReads: 0,
    maxDuplicateReads: 1,
    duplicateReadPaths: [],
    repeatedFailingCommands: 0,
    maxRepeatedFails: 0,
    repeatedFailCommands: [],
    testLines: 10,
    codeLines: 20,
    testToCodeRatio: 0.5,
    warnings,
  },
  scores: [{ id: "tool-efficiency", probability: passed ? 0.9 : 0.2, passed }],
})

describe("Feature #2: snapshot-attributed holistic R31", () => {
  test("attributeSnapshots groups by (promptsId, configId) and detects regressions", () => {
    const scores: WorkerWasteRecord[] = [
      mkScore("w1", "p-v1", true, 1000),
      mkScore("w2", "p-v1", true, 2000),
      mkScore("w3", "p-v1", true, 3000),
      mkScore("w4", "p-v2", true, 4000),
      mkScore("w5", "p-v2", false, 5000, ["high retry"]),
      mkScore("w6", "p-v2", false, 6000),
    ]
    const escapes: EscapeCase[] = [
      {
        id: "esc-1",
        kind: "red-main",
        at: 6500,
        repo: "/repo",
        commit: "abc",
        revertedCommit: null,
        prUrl: null,
        threadId: "t-w6",
        configId: "cfg-1",
        promptsId: "p-v2",
        diff: "+bad",
        criteria: [],
        reviewFindings: [],
        evaluatorVerdicts: [],
        ciFailureLog: "CI failed on main",
      },
    ]

    const snaps = attributeSnapshots({ scores, escapes })
    expect(snaps.length).toBe(2)
    expect(snaps[0]!.promptsId).toBe("p-v1")
    expect(snaps[0]!.passRate).toBe(1)
    expect(snaps[1]!.promptsId).toBe("p-v2")
    expect(snaps[1]!.passRate).toBeCloseTo(0.3333, 3)
    expect(snaps[1]!.escapes).toBe(1)

    const regs = detectSnapshotRegressions(snaps, 0.15)
    expect(regs.length).toBe(1)
    expect(regs[0]!.passRateDrop).toBeGreaterThan(0.5)
    expect(regs[0]!.recommendation).toContain("p-v2::cfg-1")
    expect(regs[0]!.recommendation).toContain("p-v1::cfg-1")
    expect(
      attributeSnapshots({
        scores: [{ ...scores[0]!, configId: null }],
        escapes: [{ ...escapes[0]!, configId: null, promptsId: null }],
      }),
    ).toEqual([])
  })

  test("checkRedraftBudget rejects append-only growth and accepts condensed rewrites", () => {
    const original = "Rule 1: Keep diffs minimal.\nRule 2: Run tests.\nRule 3: Avoid unrelated edits."
    const appended = `${original}\nRule 4: Also check linting.`
    const condensed = "Keep diffs minimal, avoid unrelated edits, and run tests + linting."

    expect(checkRedraftBudget(original, appended, 0).ok).toBe(false)
    expect(checkRedraftBudget(original, condensed, 0).ok).toBe(true)
    expect(checkRedraftBudget(original, "", 0).ok).toBe(false)
  })

  test("holistic R31 respects its toggle, uses a separate schedule, and logs only regression state changes", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sf-r31-ledger-"))
    const cfg = structuredClone(factoryConfig())
    const now = 100_000
    const scores = [
      mkScore("old-1", "p-old", true, now - 6000),
      mkScore("old-2", "p-old", true, now - 5000),
      mkScore("old-3", "p-old", true, now - 4000),
      mkScore("new-1", "p-new", false, now - 3000),
      mkScore("new-2", "p-new", false, now - 2000),
      mkScore("new-3", "p-new", false, now - 1000),
    ]
    const input = {
      root: dir,
      grades: [],
      calibrated: new Set<ControlId>(),
      scores,
      escapes: [],
      config: cfg,
      now,
    }

    await Effect.runPromise(runHolisticR31(input))
    await Effect.runPromise(runHolisticR31(input))
    expect(
      ledgerOf(dir)
        .list(100)
        .filter((entry) => entry.rule === "R31H" && entry.action.startsWith("snapshot regression detected")).length,
    ).toBe(1)
    expect(ledgerOf(dir).lastAt("R31")).toBeNull()
    expect(r31Due(ledgerOf(dir).lastAt("R31"), now)).toBe(true)

    const disabled = {
      ...cfg,
      cos: { ...cfg.cos, rules: { ...cfg.cos.rules, r31: false } },
    }
    const off = await Effect.runPromise(
      runHolisticR31({
        ...input,
        root: mkdtempSync(path.join(tmpdir(), "sf-r31-off-")),
        config: disabled,
      }),
    )
    expect(off.reason).toBe("R31 is disabled by config")
  })

  test("runHolisticR31 batches failures, formats redraft prompt, and enforces min failure threshold", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sf-r31-"))
    const cfg = factoryConfig()
    const now = 100_000
    const scores = [
      mkScore("w1", "p-v1", true, now - 1000, ["tool retry ratio 0.4"]),
      mkScore("w2", "p-v1", false, now - 2000, ["repeated calls"]),
    ]
    const escapes: EscapeCase[] = [
      {
        id: "esc-2",
        kind: "revert",
        at: now - 500,
        repo: "/repo",
        commit: "def",
        revertedCommit: "def",
        prUrl: null,
        threadId: null,
        configId: "cfg-1",
        promptsId: "p-v1",
        diff: "+auth",
        criteria: [],
        reviewFindings: [],
        evaluatorVerdicts: [],
        ciFailureLog: "Revert broke auth",
      },
    ]

    const batch = collectFailureBatch({
      grades: [],
      calibrated: new Set(),
      scores,
      escapes,
      since: now - 10_000,
    })
    expect(batch.length).toBe(3)

    const promptText = buildRedraftPrompt("tasks/implement-rules", "Line 1\nLine 2", batch, 0)
    expect(promptText).toContain("tasks/implement-rules")
    expect(promptText).toContain("esc-2")
    expect(promptText).toContain("Do NOT append")

    let called = false
    const res = await Effect.runPromise(
      runHolisticR31({
        root: dir,
        grades: [],
        calibrated: new Set(),
        scores,
        escapes,
        config: cfg,
        now,
        proposeRedraft: async (f) => {
          called = true
          return { proposed: true, detail: `proposed redraft from ${f.length} citations` }
        },
      }),
    )
    expect(called).toBe(true)
    expect(res.redraftProposed).toBe(true)
    expect(res.failures.length).toBe(3)

    await Effect.runPromise(
      runHolisticR31({
        root: dir,
        grades: [],
        calibrated: new Set<ControlId>(),
        scores,
        escapes,
        config: cfg,
        now: now + 1,
        proposeRedraft: async (f) => ({
          proposed: true,
          detail: `proposed redraft from ${f.length} citations`,
        }),
      }),
    )
    expect(
      ledgerOf(dir)
        .list(100)
        .filter((entry) => entry.rule === "R31H" && entry.action === "holistic prompt redraft"),
    ).toHaveLength(1)
  })

  test("clusterFailureBatch routes infra, stage, and review failures separately and resolves CODEOWNERS", () => {
    const now = Date.now()
    const infraScores: WorkerWasteRecord[] = Array.from({ length: 5 }, (_, i) => ({
      ...mkScore(`w-infra-${i}`, "p-1", false, now - i * 1000, ["repeated failing commands: bun test (3x)"]),
      metrics: {
        ...mkScore(`w-infra-${i}`, "p-1", false, now).metrics,
        repeatedFailingCommands: 2,
        warnings: ["repeated failing commands: bun test (3x)"],
      },
    }))
    const stageScore: WorkerWasteRecord = {
      ...mkScore("thread:t-1", "p-1", false, now - 500, ["repeated review-fix loops (3 review rounds)"]),
      scope: "thread",
      step: "thread",
      scores: [{ id: "stage-efficiency", probability: 0.2, passed: false }],
    }
    const batch = collectFailureBatch({
      grades: [],
      calibrated: new Set(),
      scores: [...infraScores, stageScore],
      escapes: [],
      since: now - 60_000,
    })
    const clusters = clusterFailureBatch(batch, 5)
    expect(clusters[0]?.category).toBe("infra")
    expect(clusters[0]?.ready).toBe(true)
    expect(clusters[0]?.targetPrompt).toBeNull()
    const stageCluster = clusters.find((c) => c.category === "stage")
    expect(stageCluster?.targetPrompt).toBe("sub-coordinator")
    expect(stageCluster?.ready).toBe(false)

    const repo = mkdtempSync(path.join(tmpdir(), "sf-codeowners-"))
    mkdirSync(path.join(repo, ".github"), { recursive: true })
    writeFileSync(
      path.join(repo, ".github", "CODEOWNERS"),
      "# Default\n* @default-owner\nprototypes/software-factory/ @factory-team @alice\n",
    )
    expect(parseCodeowners("* @a\n*.ts @b").length).toBe(2)
    expect(resolveCodeowners(repo)).toEqual(["@default-owner"])
    expect(resolveCodeowners(repo, ["prototypes/software-factory/coordinator/src/r31.ts"])).toEqual([
      "@factory-team",
      "@alice",
    ])
  })
})
