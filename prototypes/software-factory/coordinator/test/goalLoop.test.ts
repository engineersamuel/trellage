import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { stopReason, type Run } from "../../shared/goal.ts"
import {
  afterReport,
  backtrackWorktree,
  bestArchiveTarget,
  childGoalId,
  detectLivelock,
  goalLoopPrompt,
  goalVerdict,
  GoalStates,
  livelockCard,
  loopSessionId,
  startAction,
  madeProgress,
  newGoalState,
  normalizedDiffHash,
  type GoalState,
  type ReportFacts,
} from "../src/goalLoop.ts"

const facts = (over: Partial<ReportFacts> = {}): ReportFacts => ({
  at: 1,
  status: "blocked",
  summary: "s",
  gaps: [],
  commit: "c1",
  acs: { "AC-1": "pass", "AC-2": "fail" },
  acSource: "evaluator",
  pr: { url: "u", checks: "SUCCESS" },
  usd: 3,
  ...over,
})

test("done needs every AC passing and a green PR; pending checks wait; no PR or a fail is not done", () => {
  const all = { "AC-1": "pass", "AC-2": "pass" } as const
  expect(goalVerdict(all, { url: "u", checks: "SUCCESS" })).toBe("done")
  expect(goalVerdict(all, { url: "u", checks: "NONE" })).toBe("done")
  expect(goalVerdict(all, { url: "u", checks: "PENDING" })).toBe("checking")
  expect(goalVerdict(all, { url: "u", checks: "FAILURE" })).toBe("not-done")
  expect(goalVerdict(all, null)).toBe("not-done")
  expect(goalVerdict({ "AC-1": "pass", "AC-2": "missing" }, { url: "u", checks: "SUCCESS" })).toBe("not-done")
  expect(goalVerdict({}, { url: "u", checks: "SUCCESS" })).toBe("not-done")
})

test("a loop that is not done starts the next loop; done ends the goal", () => {
  const s = newGoalState("g", "t")
  const next = afterReport(s, facts())
  expect(next.decision).toEqual({ kind: "next-loop" })
  expect(next.state).toMatchObject({ status: "running", next: true, noProgress: 0 })
  expect(next.state.loops).toHaveLength(1)
  expect(next.state.loops[0]).toMatchObject({ n: 1, acPassed: 1, acTotal: 2, progress: true })
  const done = afterReport({ ...next.state, loop: 2 }, facts({ commit: "c2", acs: { "AC-1": "pass", "AC-2": "pass" } }))
  expect(done.decision).toEqual({ kind: "done" })
  expect(done.state.status).toBe("done")
})

test("two loops in a row without monotone progress pause the goal; a new commit alone does not reset noProgress", () => {
  let s = afterReport(newGoalState("g", "t"), facts()).state
  s = afterReport({ ...s, loop: 2 }, facts({ commit: "c2" })).state
  expect(s).toMatchObject({ noProgress: 1, next: true })
  // A third loop with yet another commit SHA but flat AC count and flat PR checks still pauses.
  const paused = afterReport({ ...s, loop: 3 }, facts({ commit: "c3" }))
  expect(paused.decision).toEqual({ kind: "no-progress" })
  expect(paused.state).toMatchObject({ status: "paused", noProgress: 2, next: false })
  // Passing a new AC resets noProgress.
  const movedAc = afterReport(
    { ...s, loop: 3 },
    facts({ commit: "c4", acs: { "AC-1": "pass", "AC-2": "pass", "AC-3": "fail" } }),
  )
  expect(movedAc.state.noProgress).toBe(0)
  // Improving PR check health without regressing passed ACs counts as progress; regressing ACs does not.
  const ciFail = afterReport(newGoalState("g", "t"), facts({ pr: { url: "u", checks: "FAILURE" } })).state
  const ciFixed = afterReport({ ...ciFail, loop: 2 }, facts({ commit: "c2", pr: { url: "u", checks: "SUCCESS" } }))
  expect(ciFixed.state.noProgress).toBe(0)
  const ciRegressedAc = afterReport(
    { ...ciFail, loop: 2 },
    facts({
      commit: "c2",
      acs: { "AC-1": "fail", "AC-2": "fail" },
      pr: { url: "u", checks: "SUCCESS" },
    }),
  )
  expect(ciRegressedAc.state.noProgress).toBe(1)
  expect(madeProgress([{ acPassed: 1, acTotal: 2 } as never], { acPassed: 2, acTotal: 2 })).toBe(true)
  expect(madeProgress([{ acPassed: 0, acTotal: 0 } as never], { acPassed: 0, acTotal: 3 })).toBe(true)
})

test("one detected diff cycle counts as no progress and does not pause before the limit", () => {
  const first = afterReport(newGoalState("g", "t"), facts({ diffHash: "same" })).state
  const cycle = afterReport({ ...first, loop: 2 }, facts({ commit: "c2", diffHash: "same" }))
  expect(cycle.decision).toEqual({ kind: "next-loop" })
  expect(cycle.state).toMatchObject({ status: "running", noProgress: 1, next: true })
  expect(cycle.state.loops.at(-1)?.livelock).toBe(true)
})

test("unknown legacy PR state does not count as progress when checks first appear", () => {
  const legacy = {
    ...newGoalState("g", "t"),
    loop: 2,
    noProgress: 1,
    loops: [
      {
        n: 1,
        at: 1,
        status: "blocked",
        summary: "old loop",
        gaps: [],
        commit: "c1",
        acPassed: 1,
        acTotal: 2,
        usd: 1,
        progress: true,
      },
    ],
  }
  const result = afterReport(legacy, facts({ commit: "c2", pr: { url: "u", checks: "FAILURE" } }))
  expect(result.state.noProgress).toBe(2)
  expect(result.decision).toEqual({ kind: "no-progress" })
})

test("livelock detection pauses after the no-progress limit on diff-state cycles and failing-AC oscillation", () => {
  // Diff-state cycle: loop 1 (h1) -> loop 2 (h2) -> loop 3 commits back to h1.
  let s = afterReport(newGoalState("g", "t"), facts({ commit: "c1", diffHash: "h1" })).state
  s = afterReport({ ...s, loop: 2 }, facts({ commit: "c2", diffHash: "h2" })).state
  expect(s.status).toBe("running")
  const cycle = afterReport({ ...s, loop: 3 }, facts({ commit: "c3", diffHash: "h1" }))
  expect(cycle.decision).toEqual({
    kind: "livelock",
    reason: "livelock: loop 3 returned to the same worktree diff as loop 1",
  })
  expect(cycle.state.status).toBe("paused")
  expect(cycle.state.loops.at(-1)?.livelock).toBe(true)
  const livelockReason = cycle.decision.kind === "livelock" ? cycle.decision.reason : ""
  expect(livelockCard(cycle.state, livelockReason).title).toBe("Livelock: goal g")

  // Failing-AC oscillation: AC-2 fails -> AC-1 fails -> AC-2 fails again with distinct diffs.
  let osc = afterReport(
    newGoalState("g", "t"),
    facts({ commit: "c1", diffHash: "d1", acs: { "AC-1": "pass", "AC-2": "fail" } }),
  ).state
  osc = afterReport(
    { ...osc, loop: 2 },
    facts({ commit: "c2", diffHash: "d2", acs: { "AC-1": "fail", "AC-2": "pass" } }),
  ).state
  const bounced = afterReport(
    { ...osc, loop: 3 },
    facts({ commit: "c3", diffHash: "d3", acs: { "AC-1": "pass", "AC-2": "fail" } }),
  )
  expect(bounced.decision).toEqual({
    kind: "livelock",
    reason: "livelock: failing criteria oscillated back to loop 1 (AC-2)",
  })
  expect(
    detectLivelock(osc.loops, {
      n: 3,
      commit: "c3",
      diffHash: "d3",
      failedAcs: ["AC-2"],
      progress: true,
    }),
  ).toBeNull()
})

test("normalizedDiffHash ignores .factory artifacts and matches identical reverted tree diffs", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sf-diff-"))
  const git = (...a: string[]) =>
    execFileSync("git", ["-C", dir, "-c", "user.email=a@b", "-c", "user.name=a", ...a], {
      encoding: "utf8",
    }).trim()
  git("init", "-q")
  writeFileSync(path.join(dir, "a.txt"), "base\n")
  git("add", "a.txt")
  git("commit", "-q", "-m", "base")
  const base = git("rev-parse", "HEAD")
  expect(normalizedDiffHash(dir)).toBeNull()

  writeFileSync(path.join(dir, "a.txt"), "v1\n")
  git("commit", "-q", "-am", "v1")
  const h1 = normalizedDiffHash(dir, base)

  writeFileSync(path.join(dir, "a.txt"), "v2\n")
  git("commit", "-q", "-am", "v2")
  const h2 = normalizedDiffHash(dir, base)
  expect(h2).not.toBe(h1)

  writeFileSync(path.join(dir, "a.txt"), "v1\n")
  git("commit", "-q", "-am", "back to v1")
  const h3 = normalizedDiffHash(dir, base)
  expect(h3).toBe(h1)
})

test("a factory defect and needs-decision stop the loop for the human", () => {
  const s = newGoalState("g", "t")
  expect(afterReport(s, facts({ factoryDefect: "spawn_worker drops the harness" })).decision).toEqual({
    kind: "factory-defect",
    defect: "spawn_worker drops the harness",
  })
  const wait = afterReport(s, facts({ status: "needs-decision" }))
  expect(wait.decision).toEqual({ kind: "wait-human" })
  expect(wait.state.next).toBe(false)
})

test("a repeated report of one loop does not count twice toward no progress", () => {
  let s = afterReport(newGoalState("g", "t"), facts()).state
  s = afterReport({ ...s, loop: 2 }, facts()).state
  expect(s.noProgress).toBe(1)
  // Loop 2 reports again (a retry inside it): still 1, not 2, so the goal does not pause.
  const again = afterReport(s, facts({ summary: "retry" }))
  expect(again.state.noProgress).toBe(1)
  expect(again.decision).toEqual({ kind: "next-loop" })
  // Loop 3 without progress is the second loop in a row: it pauses.
  expect(afterReport({ ...again.state, loop: 3 }, facts()).decision).toEqual({
    kind: "no-progress",
  })
})

test("a repeated report of the same loop replaces its entry", () => {
  const s = afterReport(newGoalState("g", "t"), facts()).state
  const again = afterReport({ ...s, loop: 1 }, facts({ summary: "second" })).state
  expect(again.loops.map((l) => [l.n, l.summary])).toEqual([[1, "second"]])
})

test("loop sessions: loop 1 keeps the old id, later loops get a fresh one", () => {
  expect(loopSessionId("sub-1", 1)).toBe("sf-sub-1")
  expect(loopSessionId("sub-1", 3)).toBe("sf-sub-1-l3")
  expect(loopSessionId("sub-1", 1, 2)).toBe("sf-sub-1-r2")
  expect(loopSessionId("sub-1", 3, 1)).toBe("sf-sub-1-l3-r1")
})

test("the handoff names the loop, the AC status, the PR, earlier loops and the human's direction", () => {
  const s = {
    ...afterReport(newGoalState("g", "t"), facts({ gaps: ["AC-2 stub"] })).state,
    loop: 2,
  }
  const text = goalLoopPrompt(s, { id: "g", prompt: "Build X", usd: 250 }, "try the other API")
  expect(text).toContain("[goal loop 2]")
  expect(text).toContain("Build X")
  expect(text).toContain("- AC-2: fail")
  expect(text).toContain("the independent evaluator")
  expect(text).toContain("u (checks SUCCESS)")
  expect(text).toContain("loop 1: blocked, 1/2 AC")
  expect(text).toContain("Gaps: AC-2 stub")
  expect(text).toContain("try the other API")
  expect(goalLoopPrompt({ ...s, acSource: "stale-evaluator" }, { id: "g", prompt: "p", usd: 1 })).toContain(
    "stale for this code",
  )
  expect(goalLoopPrompt(s, { id: "g", prompt: "p", usd: 1 })).not.toContain("Direction from the human")
  expect(text).toContain("may have changed things since")
  expect(text).not.toContain("Human decisions since")
  const decided = goalLoopPrompt(s, { id: "g", prompt: "p", usd: 1 }, undefined, [
    { title: "Fix main checkout?", answer: "Fixed; ship", note: "core.bare is false" },
  ])
  expect(decided).toContain("Human decisions since the last loop ended")
  expect(decided).toContain("- Fix main checkout?: Fixed; ship (note: core.bare is false)")
})

test("goal states persist per goal, found by thread and by open approval; child ids do not collide", () => {
  const root = mkdtempSync(path.join(tmpdir(), "sf-gs-"))
  const a = new GoalStates(root)
  a.set({ ...newGoalState("g", "t1"), approvalId: "ap" })
  const b = new GoalStates(root)
  expect(b.get("g")?.threadId).toBe("t1")
  expect(b.byThread("t1")?.goalId).toBe("g")
  expect(b.byApproval("ap")?.goalId).toBe("g")
  expect(() => b.get("../x")).toThrow("bad goal id")
  expect(childGoalId("g", (id) => id === "g-fix-1")).toBe("g-fix-2")
})

test("a stopped goal ends the watch even while a question is open; a goal's blocked loop does not", () => {
  const run = {
    threadId: "t",
    status: "idle",
    branch: null,
    base: null,
    workers: [],
    steps: [],
    securityReviews: [],
    pr: null,
    sdlc: null,
    approvals: [{ id: "q", title: "merge?", topic: "other", status: "pending", answer: null, options: ["a"] }],
    report: { status: "blocked", summary: "x", gaps: [] },
  } as Run
  expect(
    stopReason({
      ...run,
      goal: { ...newGoalState("g", "t"), status: "stopped", reason: "by you" },
    }),
  ).toEqual({
    code: 3,
    reason: "goal stopped: by you",
  })
  expect(stopReason({ ...run, approvals: [], goal: newGoalState("g", "t") })).toBeNull()
})

test("startAction: a live goal thread is resumed, one whose first prompt never arrived gets it again", () => {
  expect(startAction({ hasState: false, liveWorktree: false, messageCount: 0 })).toBe("new")
  expect(startAction({ hasState: true, liveWorktree: false, messageCount: 3 })).toBe("new")
  expect(startAction({ hasState: true, liveWorktree: true, messageCount: 3 })).toBe("resume")
  expect(startAction({ hasState: true, liveWorktree: true, messageCount: 0 })).toBe("resend")
})

test("git-archive counterfactual backtracking triggers on AC regression and stalls, respects max_backtracks, and renders exclusion brief", () => {
  let s = newGoalState("g", "t", undefined, "base0")
  // Loop 1 achieves 2/3 ACs on commit c1.
  s = afterReport(
    s,
    facts({ commit: "c1", acs: { "AC-1": "pass", "AC-2": "pass", "AC-3": "fail" }, summary: "v1" }),
  ).state
  expect(s.pendingBacktrack).toBeUndefined()

  // Loop 2 regresses to 1/3 ACs on commit c2 -> immediately schedules backtrack to c1.
  const reg = afterReport(
    { ...s, loop: 2 },
    facts({
      commit: "c2",
      acs: { "AC-1": "pass", "AC-2": "fail", "AC-3": "fail" },
      summary: "rewrote parser",
      gaps: ["AC-2 broke"],
    }),
  )
  expect(reg.decision).toEqual({ kind: "next-loop" })
  expect(reg.state.pendingBacktrack).toMatchObject({
    fromLoop: 2,
    fromCommit: "c2",
    targetCommit: "c1",
    excludedSummary: "rewrote parser",
  })

  // Rendered handoff carries the Counterfactual Exclusion Brief when lastBacktrack is present.
  const brief = goalLoopPrompt(
    {
      ...reg.state,
      loop: 3,
      lastBacktrack: {
        ...reg.state.pendingBacktrack!,
        archiveRef: "refs/factory/archive/g/loop-2",
      },
    },
    { id: "g", prompt: "Build X", usd: 100 },
  )
  expect(brief).toContain("Counterfactual backtrack")
  expect(brief).toContain("refs/factory/archive/g/loop-2")
  expect(brief).toContain("Do NOT repeat the abandoned approach: rewrote parser")
  expect(brief).toContain("2 short read-only hypothesis spikes in parallel")

  // Trailing AC stalls across distinct commits also backtrack to the earliest best commit.
  let stalled = newGoalState("g2", "t2", undefined, "base0")
  stalled = afterReport(stalled, facts({ commit: "c1", acs: { "AC-1": "pass", "AC-2": "fail" } })).state
  stalled = afterReport({ ...stalled, loop: 2 }, facts({ commit: "c2", acs: { "AC-1": "pass", "AC-2": "fail" } })).state
  expect(stalled.pendingBacktrack).toBeUndefined()
  const onThird = afterReport({ ...stalled, loop: 3 }, facts({ commit: "c3", acs: { "AC-1": "pass", "AC-2": "fail" } }))
  expect(onThird.state.pendingBacktrack?.targetCommit).toBe("c1")
  expect(bestArchiveTarget(stalled.archive ?? [], "c3", "base0")?.commit).toBe("c1")

  // Exhausted max_backtracks falls back to pausing on no-progress.
  const capped = afterReport(
    { ...stalled, loop: 3, backtracks: 3, noProgress: 1 },
    facts({ commit: "c2", acs: { "AC-1": "pass", "AC-2": "fail" } }),
  )
  expect(capped.decision).toEqual({ kind: "no-progress" })
})

test("backtrackWorktree preserves abandoned HEAD in an archive ref, resets to target, and clears stale design/evidence", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sf-bt-"))
  const git = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" }).trim()
  git("init", "-q", "-b", "main")
  git("config", "user.email", "a@b")
  git("config", "user.name", "a")
  writeFileSync(path.join(dir, "app.ts"), "export const v = 1\n")
  git("add", ".")
  git("commit", "-q", "-m", "good")
  const goodSha = git("rev-parse", "HEAD")

  writeFileSync(path.join(dir, "app.ts"), "export const v = 2 // broken\n")
  git("commit", "-q", "-am", "dead end")
  const badSha = git("rev-parse", "HEAD")
  mkdirSync(path.join(dir, ".factory"), { recursive: true })
  writeFileSync(path.join(dir, ".factory", "acceptance.md"), "AC-1: works\n")
  writeFileSync(path.join(dir, ".factory", "design.md"), "bad design\n")
  writeFileSync(path.join(dir, ".factory", "evidence.md"), "stale evidence\n")

  const res = backtrackWorktree(dir, "goal-x", {
    fromLoop: 2,
    fromCommit: badSha,
    targetCommit: goodSha,
    reason: "regressed",
    excludedSummary: "dead end",
    excludedGaps: [],
  })
  expect(res).toEqual({ ok: true, archiveRef: "refs/factory/archive/goal-x/loop-2" })
  expect(git("rev-parse", "HEAD")).toBe(goodSha)
  expect(git("rev-parse", "refs/factory/archive/goal-x/loop-2")).toBe(badSha)
  expect(existsSync(path.join(dir, ".factory", "acceptance.md"))).toBe(true)
  expect(existsSync(path.join(dir, ".factory", "design.md"))).toBe(false)
  expect(existsSync(path.join(dir, ".factory", "evidence.md"))).toBe(false)
})

test("metric goal: a lower metric is progress even with the same AC count", () => {
  const m = { epsilon: 5 }
  const green = { acs: { "AC-1": "pass" }, pr: { url: "u", checks: "SUCCESS" } } as const
  let s: GoalState = { ...newGoalState("g", "t"), metricBase: 100 }
  const l1 = afterReport(s, facts({ ...green, metric: 90 }), undefined, m)
  expect(l1.decision).toEqual({ kind: "next-loop" })
  expect(l1.state.loops[0]).toMatchObject({ metric: 90, progress: true })
  s = { ...l1.state, loop: 2 }
  const l2 = afterReport(s, facts({ ...green, commit: "c2", metric: 80 }), undefined, m)
  expect(l2.decision).toEqual({ kind: "next-loop" })
  expect(l2.state.loops[1]?.progress).toBe(true)
  // A drop smaller than epsilon on a green loop: converged, so done.
  const l3 = afterReport({ ...l2.state, loop: 3 }, facts({ ...green, commit: "c3", metric: 77 }), undefined, m)
  expect(l3.decision).toEqual({ kind: "done" })
})

test("metric goal: a failed measure is not progress, and plain goals ignore the metric", () => {
  const green = { acs: { "AC-1": "pass" }, pr: { url: "u", checks: "SUCCESS" } } as const
  const s = { ...newGoalState("g", "t"), metricBase: 100 }
  expect(afterReport(s, facts({ ...green, metric: null }), undefined, { epsilon: 1 }).decision).toEqual({
    kind: "done",
  })
  const plain = afterReport(newGoalState("g", "t"), facts({ ...green, metric: 1 }))
  expect(plain.decision).toEqual({ kind: "done" })
  expect(plain.state.loops[0]?.metric).toBeUndefined()
})

test("metric goal: the loop prompt shows the base and each loop's value", () => {
  const s = { ...newGoalState("g", "t"), metricBase: 100, loop: 2 }
  const after = afterReport(s, facts({ metric: 90 }), undefined, { epsilon: 1 }).state
  const text = goalLoopPrompt({ ...after, loop: 2 }, { id: "g", prompt: "p", usd: 50, metric: true })
  expect(text).toContain("base 100; loop 2: 90")
  expect(text).toContain("do ONE batch in this loop")
  expect(goalLoopPrompt(after, { id: "g", prompt: "p", usd: 50 })).not.toContain("Metric (lower")
})

test("measureMetric reads the last line as a number and returns null on failure", async () => {
  const { measureMetric } = await import("../src/goalLoop.ts")
  expect(await measureMetric("echo '{\"x\":1}'; echo 42", tmpdir())).toBe(42)
  expect(await measureMetric("echo nope", tmpdir())).toBeNull()
  expect(await measureMetric("echo 3; exit 1", tmpdir())).toBeNull()
})

test("metric goal: a loop with no new commit is not convergence; two in a row pause the goal", () => {
  const m = { epsilon: 10 }
  const green = { acs: { "AC-1": "pass" }, pr: { url: "u", checks: "SUCCESS" } } as const
  const l1 = afterReport({ ...newGoalState("g", "t"), metricBase: 100 }, facts({ ...green, metric: 50 }), undefined, m)
  // Trial 2, loop 6: the loop stopped before a batch (budget), same commit, flat metric. Not done.
  const l2 = afterReport({ ...l1.state, loop: 2 }, facts({ ...green, metric: 50 }), undefined, m)
  expect(l2.decision).toEqual({ kind: "next-loop" })
  expect(l2.state).toMatchObject({ status: "running", noProgress: 1 })
  const l3 = afterReport({ ...l2.state, loop: 3 }, facts({ ...green, metric: 50 }), undefined, m)
  expect(l3.decision).toEqual({ kind: "no-progress" })
  expect(l3.state).toMatchObject({ status: "paused", reason: "no new commit in 2 loops" })
  // A new commit that no longer lowers the metric is real convergence.
  const real = afterReport({ ...l1.state, loop: 2 }, facts({ ...green, commit: "c2", metric: 45 }), undefined, m)
  expect(real.decision).toEqual({ kind: "done" })
})
