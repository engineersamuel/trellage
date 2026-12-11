import { expect, spyOn, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { setDecisionEngine } from "../src/decide.ts"
import { hasEscape, listEscapes, parseRevertLog, recordEscape, resolveCommitAttribution } from "../src/escapes.ts"
import { describeEvaluation, evaluatePrompt } from "../src/promptEval.ts"

test("recordEscape deduplicates by kind + repo + commit and lists newest first", () => {
  const root = mkdtempSync(path.join(tmpdir(), "sf-escapes-"))
  const first = recordEscape(root, {
    kind: "red-main",
    repo: "/repo/a",
    commit: "abc1234",
    revertedCommit: null,
    prUrl: "https://github.com/org/repo/pull/10",
    threadId: "t-1",
    configId: "cfg-1",
    promptsId: "prm-1",
    diff: "+broken()",
    criteria: ["AC-1: builds cleanly"],
    reviewFindings: [],
    evaluatorVerdicts: ["AC-1: pass"],
    ciFailureLog: "FAIL test/a.test.ts",
    at: 100,
  })
  expect(first.saved).toBe(true)
  expect(hasEscape(root, "red-main", "/repo/a", "abc1234")).toBe(true)
  expect(hasEscape(root, "revert", "/repo/a", "abc1234")).toBe(false)
  const dup = recordEscape(root, {
    kind: "red-main",
    repo: "/repo/a",
    commit: "abc1234",
    revertedCommit: null,
    prUrl: null,
    threadId: null,
    configId: null,
    promptsId: null,
    diff: "",
    criteria: [],
    reviewFindings: [],
    evaluatorVerdicts: [],
    ciFailureLog: "",
    at: 200,
  })
  expect(dup.saved).toBe(false)
  const second = recordEscape(root, {
    kind: "revert",
    repo: "/repo/a",
    commit: "def5678",
    revertedCommit: "abc1234",
    prUrl: null,
    threadId: null,
    configId: null,
    promptsId: null,
    diff: "-broken()",
    criteria: [],
    reviewFindings: [],
    evaluatorVerdicts: [],
    ciFailureLog: "Reverted broken PR",
    at: 300,
  })
  expect(second.saved).toBe(true)
  const list = listEscapes(root)
  expect(list.map((e) => e.commit)).toEqual(["def5678", "abc1234"])
})

test("parseRevertLog extracts revert commits and reverted SHAs", () => {
  const raw = [
    'aaaa111\t1700000000\tRevert "Add cache"\tThis reverts commit bbbb2222222.',
    "cccc333\t1700000001\tNormal commit\tNothing reverted",
    "dddd444\t1700000002\tRevert broken deploy\tManual rollback",
  ].join("\0")
  expect(parseRevertLog(raw)).toEqual([
    {
      revertCommit: "aaaa111",
      revertedCommit: "bbbb2222222",
      subject: 'Revert "Add cache"',
      at: 1_700_000_000_000,
    },
    {
      revertCommit: "dddd444",
      revertedCommit: null,
      subject: "Revert broken deploy",
      at: 1_700_000_002_000,
    },
  ])
})

test("evaluatePrompt replays lenses/* and gates/* proposals against recorded escapes", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "sf-esc-eval-"))
  recordEscape(root, {
    kind: "red-main",
    repo: "/repo/a",
    commit: "bad0001",
    revertedCommit: null,
    prUrl: null,
    threadId: null,
    configId: null,
    promptsId: null,
    diff: "+unsafeNull()",
    criteria: ["AC-1: no null deref"],
    reviewFindings: [],
    evaluatorVerdicts: [],
    ciFailureLog: "TypeError: null deref",
  })
  setDecisionEngine("microsoft-decision-1", "http://fake/v1")
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation((async (_url: string, init: { body: string }) => {
    const { questions } = JSON.parse(init.body) as { questions: Record<string, unknown> }
    const answers = Object.fromEntries(
      Object.entries(questions).map(([k, q]) => [k, { noul: JSON.stringify(q).includes("CATCH") ? 0.9 : 0.2 }]),
    )
    return new Response(JSON.stringify({ answers }))
  }) as never)
  try {
    const lensEv = await evaluatePrompt(root, [], "lenses/correctness", "old focus", "CATCH null deref")
    expect(lensEv).toEqual({ kind: "escapes", cases: 1, currentCaught: 0, proposedCaught: 1 })
    expect(describeEvaluation(lensEv)).toContain("current text caught 0, proposed text caught 1")

    const gateEv = await evaluatePrompt(root, [], "gates/codeReview", "old gate", "CATCH gate")
    expect(gateEv).toEqual({ kind: "escapes", cases: 1, currentCaught: 0, proposedCaught: 1 })
  } finally {
    fetchMock.mockRestore()
    setDecisionEngine("jev")
  }
})

test("resolveCommitAttribution links revert commits to originating thread and snapshot ids", () => {
  const bySha = resolveCommitAttribution({
    repo: "/repo/a",
    targetCommit: "bbbb2222222",
    subject: 'Revert "Add cache"',
    threads: [
      {
        id: "t-1",
        title: "Add cache",
        mergedSha: "bbbb2222222999999",
        mergedPr: "https://github.com/org/repo/pull/42",
        repoPath: "/repo/a",
      },
    ],
    scores: [{ threadId: "t-1", at: 100, configId: "cfg-1", promptsId: "p-1" }],
    sdlcForThread: () => ({ criteria: ["AC-1: cache hits"] }),
  })
  expect(bySha).toEqual({
    threadId: "t-1",
    prUrl: "https://github.com/org/repo/pull/42",
    configId: "cfg-1",
    promptsId: "p-1",
    criteria: ["AC-1: cache hits"],
  })

  const byPr = resolveCommitAttribution({
    repo: "/repo/a",
    targetCommit: "deadbeef123",
    subject: 'Revert "Fix auth (#99)"',
    threads: [{ id: "t-2", title: "Auth", mergedPr: "https://github.com/org/repo/pull/99", repoPath: "/repo/a" }],
    scores: [],
    sdlcForThread: () => ({ configId: "cfg-2", promptsId: "p-2", criteria: [] }),
  })
  expect(byPr.threadId).toBe("t-2")
  expect(byPr.promptsId).toBe("p-2")
  expect(byPr.configId).toBe("cfg-2")
})
