import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { CONTROLS, type ControlId, type Grade } from "../../shared/accountability.ts"
import { AccountabilityDb } from "../src/accountability.ts"
import type { Approval } from "../src/approvals.ts"
import { factoryConfig } from "../src/config.ts"
import {
  attentionBackpressure,
  attentionSummary,
  BlockerStore,
  blockerKey,
  costAlert,
  defaultBranch,
  distillInstructionRules,
  isAttentionHold,
  NUDGE_ECHO_MS,
  SETTLE_MAX_MS,
  settleDone,
  stallNudges,
  OffTrack,
  r8Scores,
  isModelError,
  issueAction,
  prEvent,
  prState,
  Ledger,
  mainCheckout,
  mergeHold,
  mergePr,
  mainCheckState,
  MainRedSightings,
  modelErrorWorkers,
  pollMainChecks,
  pullMain,
  r14Blocker,
  r1Pick,
  r31Tick,
  r32Tick,
  r33Tick,
  r34Tick,
  r25Action,
  redMainPoll,
  releaseRedMain,
  r3aBlocker,
  r3Blockers,
  sweepR25Thread,
  RepoGates,
  sameTask,
  CosState,
  type PrView,
} from "../src/cos.ts"
import { retirementConfigChange, YieldStore } from "../src/yield.ts"
import type { Evaluation } from "../src/evaluate.ts"
import { lessonsFile, readLessons } from "../src/sdlc.ts"
import { checksState } from "../src/run.ts"

const approval = (over: Partial<Approval> = {}): Approval => ({
  id: "a1",
  kind: "approval",
  threadId: null,
  title: "Apply the review findings?",
  summary: "",
  options: ["Apply", "Skip"],
  optionDetails: [],
  allowText: false,
  context: "c",
  status: "pending",
  answer: null,
  note: null,
  createdAt: 0,
  answeredAt: null,
  answeredBy: null,
  topic: "findings",
  shadow: {
    pick: "Apply",
    confidence: 0.96,
    covered: 1,
    probabilities: { Apply: 0.96, Skip: 0.04 },
  } as Approval["shadow"],
  ...over,
})

test("R1 answers at or above the threshold and never for excluded decisions", () => {
  expect(r1Pick(approval(), 0.95, false)).toBe("Apply")
  expect(r1Pick(approval({ shadow: { ...approval().shadow!, confidence: 0.94 } }), 0.95, false)).toBeNull()
  for (const topic of ["ship", "budget", "goal"] as const) expect(r1Pick(approval({ topic }), 0.95, false)).toBeNull()
  expect(r1Pick(approval({ topic: "budget" }), 0.95, false)).toBeNull()
  expect(r1Pick(approval({ topic: "goal" }), 0.95, false)).toBeNull()
  expect(r1Pick(approval({ topic: "findings" }), 0.95, false)).toBe("Apply")
  expect(r1Pick(approval({ title: "Review and merge PR #325?" }), 0.95, false)).toBeNull()
  expect(r1Pick(approval({ options: ["Delete the branch", "Keep"] }), 0.95, false)).toBeNull()
  expect(r1Pick(approval(), 0.95, true)).toBeNull()
  expect(r1Pick(approval({ status: "answered" }), 0.95, false)).toBeNull()
  expect(r1Pick(approval({ shadow: null }), 0.95, false)).toBeNull()
  expect(r1Pick(approval({ shadow: { ...approval().shadow!, covered: 0.69 } }), 0.95, false, false, 0.7)).toBeNull()
  expect(r1Pick(approval({ shadow: { ...approval().shadow!, covered: 0.7 } }), 0.95, false, false, 0.7)).toBe("Apply")
  expect(r1Pick(approval({ shadow: { ...approval().shadow!, covered: undefined } }), 0.95, false)).toBeNull()
})

const evaluation = (over: Partial<Evaluation> = {}): Evaluation => ({
  id: "e",
  scopeId: "s",
  threadId: null,
  workdir: "/w",
  status: "done",
  round: 1,
  model: "m",
  verdicts: [{ id: "AC-1", verdict: "pass", command: "", output: "", note: "" }],
  workerIds: [],
  notes: [],
  at: 0,
  ...over,
})

test("R14 grants only a finished evaluation that passed every criterion", () => {
  expect(r14Blocker(evaluation())).toContain("merge-risk vector is unassessed")
  expect(r14Blocker(undefined)).toBe("no independent evaluation")
  expect(r14Blocker(evaluation({ status: "fixing" }))).toBe("independent evaluation is fixing")
  expect(r14Blocker(evaluation({ verdicts: [] }))).toBe("independent evaluation has no verdicts")
  const failed = evaluation({
    verdicts: [...evaluation().verdicts, { id: "AC-2", verdict: "fail", command: "", output: "", note: "" }],
  })
  expect(r14Blocker(failed)).toBe("acceptance criteria failed: AC-2")
})

const pr = (over: Partial<PrView> = {}): PrView => ({
  number: 7,
  url: "u",
  state: "OPEN",
  isDraft: false,
  headRefName: "factory/x",
  reviewDecision: null,
  mergeable: "MERGEABLE",
  statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
  ...over,
})

test("R3 merges only an open, green, non-draft PR of the branch", () => {
  expect(r3Blockers(pr(), "factory/x")).toEqual([])
  expect(r3Blockers(pr({ statusCheckRollup: [] }), "factory/x")).toEqual([])
  expect(r3Blockers(pr({ statusCheckRollup: [{ status: "IN_PROGRESS" }] }), "factory/x")).toEqual([
    "checks are PENDING",
  ])
  expect(r3Blockers(pr({ statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }] }), "factory/x")).toEqual([
    "checks are FAILURE",
  ])
  expect(r3Blockers(pr({ isDraft: true }), "factory/x")).toEqual(["PR is a draft"])
  expect(r3Blockers(pr({ reviewDecision: "CHANGES_REQUESTED" }), "factory/x")).toEqual(["a reviewer requested changes"])
  expect(r3Blockers(pr({ mergeable: "CONFLICTING" }), "factory/x")[0]).toStartWith("PR is behind or conflicts")
  expect(r3Blockers(pr({ mergeStateStatus: "BEHIND" }), "factory/x")[0]).toContain("rules R21/R22")
  expect(r3Blockers(pr({ state: "MERGED" }), "factory/x")).toEqual(["PR #7 is MERGED"])
  expect(r3Blockers(pr(), "factory/y")).toEqual(["PR #7 is for factory/x, not factory/y"])
})

test("merge_pr refuses without a ship grant or off a factory branch, before calling gh", async () => {
  const m = { worktree: "/nowhere", repo: "/nowhere", branch: "factory/x", shipGranted: false }
  expect(await mergePr(m)).toEqual({
    merged: false,
    reason: "no accepted ship approval for factory/x",
  })
  expect(await mergePr({ ...m, branch: "main", shipGranted: true })).toEqual({
    merged: false,
    reason: "only factory/* branches merge; on main",
  })
})

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
  })

/** origin (bare), a main checkout nested under projects/<subdir>/<repo>, and a factory worktree outside it. */
const repoFixture = () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "cos-")))
  const origin = path.join(root, "origin.git")
  git(root, "init", "-q", "--bare", "-b", "main", origin)
  const checkout = path.join(root, "projects", "team", "app")
  mkdirSync(path.dirname(checkout), { recursive: true })
  git(root, "clone", "-q", origin, checkout)
  git(checkout, "checkout", "-q", "-b", "main")
  writeFileSync(path.join(checkout, "a.txt"), "1\n")
  git(checkout, "add", "a.txt")
  git(checkout, "commit", "-qm", "one")
  git(checkout, "push", "-q", "-u", "origin", "main")
  const worktree = path.join(root, "worktrees", "app-1")
  git(checkout, "worktree", "add", "-q", "-b", "factory/x", worktree)
  return { root, origin, checkout, worktree }
}

test("the main checkout is found from the worktree at a nested path and must be the registered folder", async () => {
  const { checkout, worktree, root } = repoFixture()
  expect(await mainCheckout(worktree, checkout)).toBe(checkout)
  expect(await mainCheckout(worktree, path.join(root, "projects", "other"))).toEqual({
    error: `main checkout ${checkout} is not the registered repo folder ${path.join(root, "projects", "other")}`,
  })
})

test("R3a: a dirty or non-main checkout is not pulled; a clean one pulls the merge", async () => {
  const { root, origin, checkout, worktree } = repoFixture()
  // Someone else lands a commit on origin/main (the squash merge).
  const other = path.join(root, "other")
  git(root, "clone", "-q", origin, other)
  writeFileSync(path.join(other, "b.txt"), "2\n")
  git(other, "add", "b.txt")
  git(other, "commit", "-qm", "two")
  git(other, "push", "-q", "origin", "main")

  writeFileSync(path.join(checkout, "a.txt"), "dirty\n")
  expect(await r3aBlocker(checkout)).toBe(`${checkout} has uncommitted changes`)
  expect(await pullMain(worktree, checkout)).toBe(`not pulled: ${checkout} has uncommitted changes`)
  git(checkout, "checkout", "-q", "a.txt")

  git(checkout, "checkout", "-q", "-b", "local")
  expect(await r3aBlocker(checkout)).toBe(`${checkout} is on local, not main`)
  git(checkout, "checkout", "-q", "main")

  expect(await pullMain(worktree, checkout)).toBe(`pulled ${checkout}`)
  expect(git(checkout, "log", "--format=%s", "-1").trim()).toBe("two")
})

test("the ledger keeps every action, newest first, filterable by conversation", () => {
  const l = new Ledger(mkdtempSync(path.join(tmpdir(), "ledger-")))
  l.add({ rule: "R1", threadId: "t1", action: "answer decision a", result: "done", detail: "x" })
  l.add({
    rule: "R3",
    threadId: "t2",
    action: "merge factory/x",
    result: "refused",
    detail: "checks are PENDING",
  })
  expect(l.list().map((e) => e.rule)).toEqual(["R3", "R1"])
  expect(l.list(10, "t1").map((e) => e.action)).toEqual(["answer decision a"])
})

test("R1 never answers a decision a rule opened for the human", () => {
  expect(r1Pick(approval({ context: "Chief of Staff · R24" }), 0.95, false)).toBeNull()
})

test("mainCheckState ignores the Dependabot check run", () => {
  expect(
    mainCheckState([
      { name: "CI", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "Dependabot", status: "COMPLETED", conclusion: "FAILURE" },
    ]),
  ).toBe("SUCCESS")
  expect(
    mainCheckState([
      { name: "CI", status: "COMPLETED", conclusion: "FAILURE" },
      { name: "Dependabot", status: "COMPLETED", conclusion: "SUCCESS" },
    ]),
  ).toBe("FAILURE")
  expect(
    mainCheckState([
      { name: "CI", status: "IN_PROGRESS" },
      { name: "Dependabot", status: "COMPLETED", conclusion: "FAILURE" },
    ]),
  ).toBe("PENDING")
})

test("R15/R17: a red main holds every merge but its fix; a fresh merge holds the next one; waiters are kept", () => {
  const g = new RepoGates()
  expect(mergeHold(g.get("/r"), "t1")).toBeNull()
  g.set("/r", { red: { fixThread: "fix", since: 1 } })
  expect(mergeHold(g.get("/r"), "t1")).toContain("rule R15")
  expect(mergeHold(g.get("/r"), "fix")).toBeNull()
  g.wait("/r", "t1")
  g.wait("/r", "t1")
  expect(g.get("/r").waiting).toEqual(["t1"])
  g.set("/r", { settling: { pr: "u/7", sha: "abc" } })
  expect(mergeHold(g.get("/r"), "fix")).toContain("rule R17")
  g.set("/r", {})
  expect(g.all()).toEqual([])
})

test("R24: the same blocker matches across commits, numbers and spacing; another does not", () => {
  const a = blockerKey(["Test foo fails at 3f2a9c1d", "lint:  12 errors"], "x")
  expect(blockerKey(["test foo fails at 9e8d7c6b", "lint: 7 errors"], "y")).toBe(a)
  expect(blockerKey(["build fails"], "x")).not.toBe(a)
  expect(blockerKey([], "Hook   failed")).toBe("hook failed")
})

test("R26: only the same task (case and spacing aside) is a duplicate", () => {
  expect(sameTask("[from the global coordinator] Fix  the\nLogin bug", "fix the login BUG")).toBe(true)
  expect(sameTask("fix tests", "fix tests in auth module")).toBe(false)
})

test("R28: auth and rate-limit errors count once per worker inside the window", () => {
  expect(isModelError("HTTP 429 Too Many Requests")).toBe(true)
  expect(isModelError("401 Unauthorized")).toBe(true)
  expect(isModelError("rate limit exceeded")).toBe(true)
  expect(isModelError("ENOENT: no such file")).toBe(false)
  const errs = [
    { worker: "a", at: 0 },
    { worker: "a", at: 100 },
    { worker: "b", at: 200 },
    { worker: "c", at: 1000 },
  ]
  expect(modelErrorWorkers(errs, 1000, 900)).toEqual(["a", "b", "c"])
  expect(modelErrorWorkers(errs, 1000, 850)).toEqual(["b", "c"])
})

test("R25: idle and done archives; idle, not done and not reported reports; busy or recent does nothing", () => {
  const q = 15 * 60_000
  const base = { idle: true, quietMs: q, done: false, reported: false }
  expect(r25Action({ ...base, done: true }, q)).toBe("archive")
  expect(r25Action(base, q)).toBe("report")
  expect(r25Action({ ...base, reported: true }, q)).toBeNull()
  expect(r25Action({ ...base, idle: false }, q)).toBeNull()
  expect(r25Action({ ...base, quietMs: q - 1 }, q)).toBeNull()
})

const cancellationRuns = () => [
  { name: "unit", status: "COMPLETED", conclusion: "CANCELLED" },
  { name: "summary", status: "COMPLETED", conclusion: "FAILURE" },
]

test("AC-1: R25 retains the live red-main fix", async () => {
  const gates = new RepoGates()
  gates.set("/repo", { red: { fixThread: "fix", since: 1 } })
  gates.set("/elsewhere", { red: { fixThread: "cross-repo-fix", since: 2 } })

  type R25Thread = { id: string; archivedAt?: number; cleanedAt?: number }

  const fix: R25Thread = { id: "fix" }
  const crossRepoFix: R25Thread = { id: "cross-repo-fix" }
  const other: R25Thread = { id: "other" }
  const archived: string[] = []
  const cleaned: string[] = []
  let starts = 0
  let observed = 0
  const idle = { idle: true, quietMs: 15 * 60_000, done: true, reported: false }

  const deps = {
    gates,
    archive: (thread: { id: string; archivedAt?: number; cleanedAt?: number }) => {
      archived.push(thread.id)
      thread.archivedAt = 10
    },
    clean: async (thread: { id: string }) => {
      cleaned.push(thread.id)
    },
    observed: () => {
      observed++
    },
  }

  await sweepR25Thread(fix, idle, 15 * 60_000, deps)
  await sweepR25Thread(crossRepoFix, idle, 15 * 60_000, deps)
  const sightings = new MainRedSightings()

  const main = await pollMainChecks("/repo", sightings, {
    clock: () => 10,
    mainChecks: async () => ({
      sha: "abc",
      state: "FAILURE",
      runs: [{ name: "unit", status: "COMPLETED", conclusion: "FAILURE" }],
    }),
  })

  await redMainPoll("/repo", main!, {
    clock: () => 10,
    gates,
    getThread: (id) => (id === "fix" ? fix : undefined),
    getFolder: () => ({ id: "folder" }),
    spawnHeld: () => false,
    startConversation: async () => {
      starts++

      return { threadId: "new-fix" }
    },
  })
  await sweepR25Thread(other, idle, 15 * 60_000, deps)

  expect(fix.archivedAt).toBeUndefined()
  expect(fix.cleanedAt).toBeUndefined()
  expect(crossRepoFix.archivedAt).toBeUndefined()
  expect(observed).toBe(1)
  expect(archived).toEqual(["other"])
  expect(cleaned).toEqual(["other"])
  expect(starts).toBe(0)
  expect(gates.get("/repo").red?.fixThread).toBe("fix")

  const startGates = new RepoGates()
  let reported = 0
  expect(
    await redMainPoll("/new-repo", main!, {
      clock: () => 10,
      gates: startGates,
      getThread: () => undefined,
      getFolder: () => ({ id: "folder" }),
      spawnHeld: () => false,
      startConversation: async () => ({ threadId: "started-fix" }),
    }),
  ).toBe("started")
  expect(
    await redMainPoll("/blocked-repo", main!, {
      clock: () => 10,
      gates: new RepoGates(),
      getThread: () => undefined,
      getFolder: () => undefined,
      spawnHeld: () => false,
      startConversation: async () => ({ threadId: "blocked-fix" }),
    }),
  ).toBe("blocked")
  await sweepR25Thread({ id: "report" }, { ...idle, done: false }, 15 * 60_000, {
    gates: new RepoGates(),
    archive: () => {
      throw new Error("must not archive")
    },
    report: () => {
      reported++
    },
  })
  expect(reported).toBe(1)
  expect(startGates.get("/new-repo").red?.fixThread).toBe("started-fix")

  const cleanedGates = new RepoGates()
  cleanedGates.set("/cleaned", { red: { fixThread: "cleaned-fix", since: 1 } })
  expect(
    await redMainPoll("/cleaned", main!, {
      clock: () => 10,
      gates: cleanedGates,
      getThread: () => ({ id: "cleaned-fix", cleanedAt: 1 }),
      getFolder: () => ({ id: "folder" }),
      spawnHeld: () => false,
      startConversation: async () => ({ threadId: "cleaned-replacement" }),
    }),
  ).toBe("started")
  const archivedGates = new RepoGates()
  archivedGates.set("/archived", { red: { fixThread: "archived-fix", since: 0 } })
  expect(
    await redMainPoll("/archived", main!, {
      clock: () => 10,
      gates: archivedGates,
      getThread: () => ({ id: "archived-fix", archivedAt: 1 }),
      getFolder: () => ({ id: "folder" }),
      spawnHeld: () => false,
      startConversation: async () => ({ threadId: "archived-replacement" }),
    }),
  ).toBe("started")
  expect(archivedGates.get("/archived").red?.since).toBe(0)

  const noRed = new RepoGates()
  noRed.wait("/repo", "waiting")
  await sweepR25Thread({ id: "optional-report" }, { ...idle, done: false }, 15 * 60_000, {
    gates: noRed,
    archive: () => {},
  })
  await sweepR25Thread({ id: "optional-clean" }, idle, 15 * 60_000, { gates: noRed, archive: () => {} })
})

test("AC-2: R25 archives the fix after main is green", async () => {
  const gates = new RepoGates()
  gates.set("/repo", { red: { fixThread: "fix", since: 1 } })

  type R25Thread = { id: string; archivedAt?: number; cleanedAt?: number }

  const fix: R25Thread = { id: "fix" }
  const archived: string[] = []
  const cleaned: string[] = []
  const idle = { idle: true, quietMs: 15 * 60_000, done: true, reported: false }

  const deps = {
    gates,
    archive: (thread: typeof fix) => {
      archived.push(thread.id)
      thread.archivedAt = 20
    },
    clean: async (thread: typeof fix) => {
      cleaned.push(thread.id)
      thread.cleanedAt = 20
    },
    observed: () => {},
  }

  await sweepR25Thread(fix, idle, 15 * 60_000, deps)
  expect(releaseRedMain("/repo", { sha: "def", state: "SUCCESS" }, gates)).toBe(true)
  await sweepR25Thread(fix, idle, 15 * 60_000, deps)

  expect(gates.get("/repo").red).toBeUndefined()
  expect(releaseRedMain("/repo", { state: "PENDING" }, gates)).toBe(false)
  expect(releaseRedMain("/repo", { state: "SUCCESS" }, gates)).toBe(false)
  gates.set("/none", { red: { fixThread: "none", since: 1 } })
  expect(releaseRedMain("/none", { state: "NONE" }, gates)).toBe(true)
  expect(archived).toEqual(["fix"])
  expect(cleaned).toEqual(["fix"])
  expect(fix.archivedAt).toBe(20)
  expect(fix.cleanedAt).toBe(20)
})

test("AC-3: main cancellation grace expires at 60 minutes", async () => {
  const runs = cancellationRuns()
  const first = 1_000
  expect(mainCheckState(runs, first, first)).toBe("PENDING")
  expect(mainCheckState(runs, first, first + 60 * 60_000 - 0.001)).toBe("PENDING")
  expect(mainCheckState(runs, first, first + 60 * 60_000)).toBe("FAILURE")
  expect(mainCheckState(runs, first, first + 60 * 60_000 + 1)).toBe("FAILURE")

  const sightings = new MainRedSightings()
  let now = first
  let repo = "/one"
  let sha = "sha-one"

  const poll = (pollRepo: string, pollSha: string, at: number) => {
    repo = pollRepo
    sha = pollSha
    now = at

    return pollMainChecks(repo, sightings, {
      clock: () => now,
      mainChecks: async () => ({ sha, state: "FAILURE", runs }),
    })
  }

  await poll("/one", "sha-one", first)
  const firstAgain = await poll("/one", "sha-one", first + 30 * 60_000)
  const secondSha = await poll("/one", "sha-two", first + 30 * 60_000)
  const secondRepo = await poll("/two", "sha-one", first + 30 * 60_000)
  expect(firstAgain?.firstRedAt).toBe(first)
  expect(secondSha?.firstRedAt).toBe(first + 30 * 60_000)
  expect(secondRepo?.firstRedAt).toBe(first + 30 * 60_000)
  expect((await poll("/one", "sha-one", first + 60 * 60_000))?.state).toBe("FAILURE")

  const duringGrace = await poll("/one", "sha-one", first + SETTLE_MAX_MS + 1)
  expect(duringGrace?.state).toBe("PENDING")
  expect(settleDone(duringGrace!, 0, first + SETTLE_MAX_MS + 1)).toBe(false)
})

test("AC-4: preserve failure Dependabot and PR semantics", () => {
  const success = { status: "COMPLETED", conclusion: "SUCCESS" }
  const failure = { status: "COMPLETED", conclusion: "FAILURE" }
  const cancelled = { status: "COMPLETED", conclusion: "CANCELLED" }
  expect(mainCheckState([failure], 0, 1)).toBe("FAILURE")
  expect(
    mainCheckState(
      [
        { name: "Dependabot", ...failure },
        { name: "CI", ...success },
      ],
      0,
      1,
    ),
  ).toBe("SUCCESS")
  expect(
    mainCheckState(
      [
        { name: "Dependabot", ...cancelled },
        { name: "CI", ...success },
      ],
      0,
      1,
    ),
  ).toBe("SUCCESS")
  expect(
    mainCheckState(
      [
        { name: "Dependabot", ...cancelled },
        { name: "CI", ...failure },
      ],
      0,
      1,
    ),
  ).toBe("FAILURE")
  expect(mainCheckState([{ name: "Dependabot", ...failure }], 0, 1)).toBe("NONE")
  expect(checksState([cancelled])).toBe("FAILURE")
  expect(checksState([cancelled, failure])).toBe("FAILURE")
})

test("merge holds survive a restart (saved in cos.db)", () => {
  const root = mkdtempSync(path.join(tmpdir(), "gates-"))
  const a = new RepoGates(root)
  a.set("/r", { red: { fixThread: "fix", since: 1 } })
  a.wait("/r", "t1")
  expect(new RepoGates(root).get("/r")).toEqual({
    red: { fixThread: "fix", since: 1 },
    waiting: ["t1"],
  })
  a.set("/r", {})
  expect(new RepoGates(root).all()).toEqual([])
})

test("R6/R7/R8: first stall nudges, second stops; tool failures go to the owner, then the human; off-track warns the owner", () => {
  const on = () => true
  expect(issueAction("stalled", 0, on)).toBe("nudge")
  expect(issueAction("stalled", 1, on)).toBe("stop")
  expect(issueAction("failing-tools", 0, on)).toBe("to-owner")
  expect(issueAction("failing-tools", 3, on)).toBe("to-human")
  expect(issueAction("off-track", 0, on)).toBe("warn-owner")
  expect(issueAction("uncollected", 0, on)).toBeNull()
  expect(issueAction("stalled", 0, () => false)).toBeNull()
})

test("R12: one alert between 80% and the limit", () => {
  expect(costAlert(80, 100, 0.8, false)).toBe(true)
  expect(costAlert(79, 100, 0.8, false)).toBe(false)
  expect(costAlert(90, 100, 0.8, true)).toBe(false)
  expect(costAlert(100, 100, 0.8, false)).toBe(false)
})

test("typed PR events fire on a change of state only", () => {
  expect(prState("OPEN", "SUCCESS")).toBe("green")
  expect(prState("OPEN", "NONE")).toBe("green")
  expect(prState("OPEN", "FAILURE")).toBe("red")
  expect(prState("OPEN", "PENDING")).toBe("pending")
  expect(prState("MERGED", "SUCCESS")).toBe("merged")
  expect(prEvent(undefined, "green")).toBe("pr-green")
  expect(prEvent("green", "green")).toBeNull()
  expect(prEvent("pending", "red")).toBe("pr-red")
  expect(prEvent("green", "merged")).toBe("merged")
  expect(prEvent("pending", "closed")).toBe("closed")
  expect(prEvent("closed", "closed")).toBeNull()
  expect(prEvent("red", "pending")).toBeNull()
})

test("R8 scores only non-gate, non-check workers between tool calls", () => {
  expect(r8Scores({ step: "implement", toolsInFlight: 0 }, false)).toBe(true)
  expect(r8Scores({ step: null, toolsInFlight: 0 }, false)).toBe(true)
  expect(r8Scores({ step: "implement", toolsInFlight: 1 }, false)).toBe(false)
  expect(r8Scores({ step: "implement", toolsInFlight: 0 }, true)).toBe(false)
  for (const step of ["verify", "evaluate", "security", "review"])
    expect(r8Scores({ step, toolsInFlight: 0 }, false)).toBe(false)
})

test("R8 acts on the second low score in a row, once per streak", () => {
  const o = new OffTrack()
  expect(o.score("w", 0.1)).toBe(false)
  expect(o.score("w", 0.2)).toBe(true)
  expect(o.score("w", 0.1)).toBe(false)
  expect(o.score("w", 0.9)).toBe(false)
  expect(o.score("w", 0.1)).toBe(false)
  expect(o.score("w", 0.1)).toBe(true)
  expect(o.score("x", 0.1)).toBe(false)
  expect(o.score("x", 0.5)).toBe(false)
  expect(o.score("x", 0.1)).toBe(false)
})

test("R6 stops only a worker that did nothing since its nudge; real work after it starts over", () => {
  expect(stallNudges(undefined, 5)).toBe(0)
  expect(stallNudges(1000, 1000)).toBe(1)
  expect(stallNudges(1000, 1000 + NUDGE_ECHO_MS)).toBe(1)
  expect(stallNudges(1000, 1001 + NUDGE_ECHO_MS)).toBe(0)
})

test("R17 only times out non-failed raw states and always releases green main", () => {
  expect(settleDone({ state: "SUCCESS", rawState: "SUCCESS" }, 0, 1)).toBe(true)
  expect(settleDone({ state: "PENDING", rawState: "PENDING" }, 0, SETTLE_MAX_MS)).toBe(false)
  expect(settleDone({ state: "PENDING", rawState: "PENDING" }, 0, SETTLE_MAX_MS + 1)).toBe(true)
  expect(settleDone({ state: "NONE", rawState: "NONE" }, 0, SETTLE_MAX_MS + 1)).toBe(true)
  expect(settleDone({ state: "FAILURE", rawState: "FAILURE" }, 0, SETTLE_MAX_MS + 1)).toBe(false)
  expect(settleDone({ state: "PENDING", rawState: "PENDING" }, undefined, Number.MAX_SAFE_INTEGER)).toBe(false)

  for (const state of ["PENDING", "NONE"])
    expect(settleDone({ state, rawState: "FAILURE" }, 0, SETTLE_MAX_MS + 1)).toBe(false)
})

test("the default branch comes from origin/HEAD; R3a then checks that branch, not main", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "cos-master-")))
  const origin = path.join(root, "origin.git")
  git(root, "init", "-q", "--bare", "-b", "master", origin)
  const seed = path.join(root, "seed")
  git(root, "clone", "-q", origin, seed)
  git(seed, "checkout", "-q", "-b", "master")
  writeFileSync(path.join(seed, "a"), "1\n")
  git(seed, "add", "a")
  git(seed, "commit", "-qm", "one")
  git(seed, "push", "-q", "-u", "origin", "master")
  const checkout = path.join(root, "app")
  git(root, "clone", "-q", origin, checkout)
  expect(await defaultBranch(checkout)).toBe("master")
  expect(await r3aBlocker(checkout, "master")).toBeNull()
  expect(await r3aBlocker(checkout)).toBe(`${checkout} is on master, not main`)
  expect(await defaultBranch(root)).toBe("main")
})

test("the ledger prunes entries older than 90 days and remembers decisions an event turn opened", () => {
  const l = new Ledger(mkdtempSync(path.join(tmpdir(), "ledger-")))
  l.add({ rule: "CoS", threadId: "t1", action: "event decision d1", result: "done", detail: "" })
  l.add({ rule: "CoS", threadId: null, action: "event decision d2", result: "done", detail: "" })
  expect(l.eventDecision("d1")).toEqual({ threadId: "t1" })
  expect(l.eventDecision("d2")).toEqual({ threadId: null })
  expect(l.eventDecision("d3")).toBeNull()
  l.prune(90)
  expect(l.list()).toHaveLength(2)
  l.prune(-1)
  expect(l.list()).toHaveLength(0)
})

test("R1 never answers a human-only decision or one a CoS event turn opened", () => {
  expect(r1Pick(approval({ humanOnly: true }), 0.95, false)).toBeNull()
  expect(r1Pick(approval(), 0.95, false, true)).toBeNull()
  expect(r1Pick(approval(), 0.95, false, false)).toBe("Apply")
})

test("R17: a running merge holds every other one; a reserved slot lets only its conversation through", () => {
  expect(mergeHold({ merging: { threadId: "a", at: 1 } }, "b")).toContain("merging now")
  expect(mergeHold({ merging: { threadId: "a", at: 1 } }, "a")).toBeNull()
  const reserved = { settling: { pr: "(next in line)", sha: "s", reservedFor: "b" } }
  expect(mergeHold(reserved, "b")).toBeNull()
  expect(mergeHold(reserved, "c")).toContain("rule R17")
})

test("R3 refuses a PR whose base is not the default branch", () => {
  expect(r3Blockers(pr({ baseRefName: "release" }), "factory/x", "main")).toEqual([
    "PR targets release, not the default branch main; the human merges it",
  ])
  expect(r3Blockers(pr({ baseRefName: "main" }), "factory/x", "main")).toEqual([])
})

test("rule state survives a restart (cos.db)", () => {
  const root = mkdtempSync(path.join(tmpdir(), "state-"))
  const a = new CosState(root).map<string>("pr-state")
  a.set("t1", "green")
  a.set("t2", "red")
  a.delete("t2")
  const b = new CosState(root).map<string>("pr-state")
  expect(b.get("t1")).toBe("green")
  expect(b.keys()).toEqual(["t1"])
  expect(new CosState(root).map<string>("other").keys()).toEqual([])
})

test("R3a: a pull that cannot fast-forward fails and leaves the checkout as it was (no half rebase)", async () => {
  const { root, origin, checkout, worktree } = repoFixture()
  const other = path.join(root, "other2")
  git(root, "clone", "-q", origin, other)
  writeFileSync(path.join(other, "a.txt"), "theirs\n")
  git(other, "commit", "-qam", "theirs")
  git(other, "push", "-q", "origin", "main")
  writeFileSync(path.join(checkout, "a.txt"), "mine\n")
  git(checkout, "commit", "-qam", "local commit")
  const out = await pullMain(worktree, checkout)
  expect(out).toStartWith("pull failed")
  expect(git(checkout, "status", "--porcelain").trim()).toBe("")
  expect(git(checkout, "log", "--format=%s", "-1").trim()).toBe("local commit")
})

const DAY = 86_400_000
const r31Grade = (worker: string, folderId: string, stoppedAt: number, failures: ControlId[]): Grade => ({
  worker,
  owner: `sub-${worker}`,
  thread: `thread-${worker}`,
  goal: "goal",
  folderId,
  repo: `/repo/${folderId}`,
  step: "implement",
  model: "model",
  harness: "copilot",
  modelSource: "pinned",
  roleCardSha256: null,
  startedAt: stoppedAt - 1000,
  stoppedAt,
  costUsd: 1,
  budgetUsd: 4,
  controls: Object.fromEntries(
    CONTROLS.map(({ id }) => [id, { result: failures.includes(id) ? "fail" : "pass" }]),
  ) as Grade["controls"],
  score: 1,
  engine: "fake",
  graderVersion: "test",
  gradedAt: stoppedAt,
  extract: "",
})

const r31Config = (r31 = true, enabled = true) => {
  const c = factoryConfig()
  return {
    ...c,
    accountability: { ...c.accountability, enabled },
    cos: { ...c.cos, rules: { ...c.cos.rules, r31 } },
  }
}

const r31Fixture = (seed: (db: AccountabilityDb) => void) => {
  const root = mkdtempSync(path.join(tmpdir(), "cos-r31-"))
  const db = new AccountabilityDb(path.join(root, "accountability.db"))
  seed(db)
  return { root, db }
}

test("R31 writes at most three recent calibrated failures per repo and excludes old and uncalibrated failures", () => {
  const now = Date.parse("2026-11-24T12:00:00.000Z")
  const controls: ControlId[] = ["3.1", "3.5", "4.6", "4.7", "5.2/6.3"]
  const counts = [5, 4, 3, 2, 1]
  const { root, db } = r31Fixture((store) => {
    for (const folder of ["repo-a", "repo-b"]) {
      for (let i = 0; i < 20; i++) {
        const failures = controls.filter((_control, index) => i < counts[index]!)
        if (i < 6) failures.push("5.5")
        const grade = r31Grade(`${folder}-w-${i}`, folder, now - 2 * DAY + i, failures)
        store.put(grade)
        for (const control of controls)
          store.label(grade.worker, control, grade.controls[control].result as "pass" | "fail", i)
      }
      for (let i = 0; i < 8; i++) {
        const grade = r31Grade(`${folder}-old-${i}`, folder, now - 8 * DAY + i, ["5.2/6.3"])
        store.put(grade)
        store.label(grade.worker, "5.2/6.3", "fail", i)
      }
    }
  })

  const result = r31Tick({ root, db, config: r31Config(), now })
  expect(result.ran).toBe(true)
  for (const folder of ["repo-a", "repo-b"]) {
    const lessons = readLessons(root, folder)
    expect(lessons).toHaveLength(3)
    expect(lessons.map((lesson) => lesson.match(/^3\.1|^3\.5|^4\.6|^4\.7|^5\.2\/6\.3/)?.[0])).toEqual([
      "3.1",
      "3.5",
      "4.6",
    ])
    expect(lessons.join("\n")).not.toContain("5.5")
    expect(lessons[0]).toContain(`${folder}-w-4`)
  }
  const entries = new Ledger(root).list()
  expect(entries).toHaveLength(1)
  expect(entries[0]).toMatchObject({ rule: "R31", result: "done" })
  expect(entries[0]!.detail).toContain("repo-a: 3 lessons")
  expect(entries[0]!.detail).toContain("repo-b: 3 lessons")
})

test("R31 records the run and preserves earlier repo lessons when a later filesystem write fails", () => {
  const now = Date.parse("2026-11-24T12:00:00.000Z")
  const { root, db } = r31Fixture((store) => {
    for (const folder of ["repo-a", "repo-b"]) {
      for (let i = 0; i < 10; i++) {
        const grade = r31Grade(`${folder}-w-${i}`, folder, now - DAY + i, ["3.1"])
        store.put(grade)
        store.label(grade.worker, "3.1", "fail", i)
      }
    }
  })
  mkdirSync(path.join(root, "lessons"), { recursive: true })
  mkdirSync(path.join(root, "lessons", "repo-b.md"))

  expect(r31Tick({ root, db, config: r31Config(), now })).toEqual({ ran: true, lessons: 1 })
  expect(readLessons(root, "repo-a")).toHaveLength(1)
  expect(new Ledger(root).list()).toEqual([
    expect.objectContaining({
      rule: "R31",
      result: "failed",
    }),
  ])
})

test("R31 records a no-lessons run with no calibrated controls", () => {
  const now = Date.parse("2026-11-24T12:00:00.000Z")
  const { root, db } = r31Fixture((store) => store.put(r31Grade("uncalibrated", "repo-a", now - DAY, ["3.1"])))

  expect(r31Tick({ root, db, config: r31Config(), now })).toEqual({ ran: true, lessons: 0 })
  expect(existsSync(lessonsFile(root, "repo-a"))).toBe(false)
  expect(new Ledger(root).list()).toEqual([
    expect.objectContaining({
      rule: "R31",
      result: "refused",
      detail: "no calibrated control; nothing written",
    }),
  ])
})

test("R31 runs weekly, and is fully off when its toggle or accountability is disabled", () => {
  const now = Date.parse("2026-11-24T12:00:00.000Z")
  const { root, db } = r31Fixture((store) => store.put(r31Grade("worker", "repo-a", now - DAY, ["3.1"])))

  expect(r31Tick({ root, db, config: r31Config(false), now }).ran).toBe(false)
  expect(r31Tick({ root, db, config: r31Config(true, false), now }).ran).toBe(false)
  expect(new Ledger(root).list()).toHaveLength(0)

  expect(r31Tick({ root, db, config: r31Config(), now }).ran).toBe(true)
  expect(r31Tick({ root, db, config: r31Config(), now: now + 6 * DAY }).ran).toBe(false)
  expect(r31Tick({ root, db, config: r31Config(), now: now + 7 * DAY }).ran).toBe(true)
  expect(new Ledger(root).list()).toHaveLength(2)
})

test("R30 holds new spawns at or above max pending decisions and is recognized by isAttentionHold", () => {
  expect(attentionBackpressure(4, 5)).toBeNull()
  const hold = attentionBackpressure(5, 5)
  expect(hold).toContain("rule R30")
  expect(isAttentionHold(hold)).toBe(true)
  expect(isAttentionHold("daily spend cap reached")).toBe(false)
  expect(isAttentionHold(null)).toBe(false)
  expect(attentionBackpressure(10, 0)).toBeNull()
})

test("attentionSummary reports pending, human vs auto answers, wait times, and shadow accuracy per kind", () => {
  const items: Approval[] = [
    approval({ id: "p1", attentionKind: "ops", status: "pending", createdAt: 100 }),
    approval({
      id: "a1",
      attentionKind: "taste",
      status: "answered",
      answer: "Apply",
      answeredBy: null,
      createdAt: 100,
      answeredAt: 400,
    }),
    approval({
      id: "a2",
      attentionKind: "taste",
      status: "answered",
      answer: "Skip",
      answeredBy: "cos:R1",
      createdAt: 200,
      answeredAt: 300,
    }),
  ]
  const sum = attentionSummary(items)
  expect(sum.totalPending).toBe(1)
  expect(sum.byKind.ops.pending).toBe(1)
  expect(sum.byKind.taste).toMatchObject({
    pending: 0,
    answered: 2,
    humanAnswered: 1,
    autoAnswered: 1,
    medianWaitMs: 200,
    avgWaitMs: 200,
    shadowScored: 2,
    shadowMatched: 1,
    shadowAccuracy: 0.5,
  })
})

test("R32 distills repeated human shadow misses into INSTRUCTIONS.md rules weekly and skips accountability topics", async () => {
  const now = Date.parse("2026-11-24T12:00:00.000Z")
  const root = mkdtempSync(path.join(tmpdir(), "cos-r32-"))
  const state = new CosState(root)
  const ledger = new Ledger(root)
  const miss = (id: string, topic: Approval["topic"], title: string, answer: string): Approval =>
    approval({
      id,
      topic,
      title,
      status: "answered",
      answer,
      answeredBy: null,
      shadow: { pick: "Other", confidence: 0.6, covered: 0.4, probabilities: { Other: 0.6 } },
    })
  const items = [
    miss("m1", "findings", "Apply lint fix #1?", "Apply"),
    miss("m2", "findings", "Apply lint fix #2?", "Apply"),
    miss("s1", "ship", "Merge PR #1?", "Merge"),
    miss("s2", "ship", "Merge PR #2?", "Merge"),
    miss("h1", "findings", "Prefer tabs #1?", "Tabs"),
    miss("h2", "findings", "Prefer tabs #2?", "Tabs"),
    approval({
      ...miss("u1", "findings", "Format code #1?", "Format"),
      shadow: { pick: "Other", confidence: 0.5, probabilities: { Other: 0.5 } } as Approval["shadow"],
    }),
    approval({
      ...miss("u2", "findings", "Format code #2?", "Format"),
      shadow: { pick: "Other", confidence: 0.5, probabilities: { Other: 0.5 } } as Approval["shadow"],
    }),
  ]
  items[4] = { ...items[4]!, humanOnly: true }
  items[5] = { ...items[5]!, humanOnly: true }
  const rules = distillInstructionRules(items, "")
  expect(rules).toHaveLength(1)
  expect(rules[0]).toContain("Apply")

  const proposed: string[][] = []
  const first = await r32Tick({
    approvals: items,
    state,
    ledger,
    instructions: "",
    propose: (additions) => {
      proposed.push(additions)
    },
    now,
  })
  expect(first).toEqual({ ran: true, rules: 1 })
  expect(proposed).toHaveLength(1)
  expect(
    await r32Tick({
      approvals: items,
      state,
      ledger,
      instructions: "",
      ignoredInstructions: rules,
      propose: (additions) => {
        proposed.push(additions)
      },
      now: now + 8 * DAY,
    }),
  ).toEqual({ ran: true, rules: 0 })
  expect(proposed).toHaveLength(1)
  expect(
    await r32Tick({ approvals: items, state, ledger, instructions: "", propose: () => {}, now: now + 9 * DAY }),
  ).toEqual({ ran: false, rules: 0 })
})

test("R33 clusters recurring ops blockers across threads and emits a weekly digest", () => {
  const now = Date.parse("2026-11-24T12:00:00.000Z")
  const root = mkdtempSync(path.join(tmpdir(), "cos-r33-"))
  const blockers = new BlockerStore(root)
  blockers.record({
    threadId: "t1",
    repo: "app",
    kind: "ops",
    key: "gh auth expired",
    sample: "gh auth failed",
    at: now - DAY,
  })
  blockers.record({
    threadId: "t2",
    repo: "app",
    kind: "ops",
    key: "gh auth expired",
    sample: "gh token expired",
    at: now - 1000,
  })
  blockers.record({
    threadId: "t3",
    repo: "app",
    kind: "ops",
    key: "one thread repeats",
    sample: "once",
    at: now - 1000,
  })
  blockers.record({
    threadId: "t3",
    repo: "app",
    kind: "ops",
    key: "one thread repeats",
    sample: "again",
    at: now - 500,
  })
  blockers.record({
    threadId: "t4",
    repo: "app",
    kind: "taste",
    key: "style choice",
    sample: "s",
    at: now - 1000,
  })
  blockers.record({
    threadId: "t5",
    repo: "app",
    kind: "taste",
    key: "style choice",
    sample: "s",
    at: now - 500,
  })

  const state = new CosState(root)
  const ledger = new Ledger(root)
  let notified = ""
  const res = r33Tick({
    blockers,
    state,
    ledger,
    notify: (digest) => {
      notified = digest
    },
    now,
  })
  expect(res).toEqual({ ran: true, clusters: 1 })
  expect(notified).toContain("gh auth expired")
  expect(notified).not.toContain("one thread repeats")
  expect(r33Tick({ blockers, state, ledger, notify: () => {}, now: now + DAY })).toEqual({
    ran: false,
    clusters: 0,
  })
})

test("YieldStore separates failed selections from completed selected-run catch rates", () => {
  const root = mkdtempSync(path.join(tmpdir(), "yield-failures-"))
  const store = new YieldStore(root)
  store.record({
    kind: "gate",
    name: "code-review",
    modelFamily: "claude",
    caught: true,
    kept: 1,
    dropped: 0,
    costUsd: 1,
    durationMs: 1000,
    scopeId: "completed",
  })
  store.record({
    kind: "gate",
    name: "code-review",
    modelFamily: "claude",
    caught: false,
    kept: 0,
    dropped: 0,
    costUsd: 2,
    durationMs: 2000,
    scopeId: "failed",
    completed: false,
  })
  expect(store.summary()[0]).toMatchObject({
    runs: 2,
    completedRuns: 1,
    failedRuns: 1,
    catches: 1,
    catchRate: 1,
    totalCostUsd: 3,
    byModelFamily: { claude: { runs: 2, completedRuns: 1, failedRuns: 1, catches: 1, catchRate: 1 } },
  })
})

test("YieldStore upgrades existing databases and treats old records as completed", () => {
  const root = mkdtempSync(path.join(tmpdir(), "yield-migrate-"))
  const db = new Database(path.join(root, "cos.db"))
  db.run(`CREATE TABLE gate_yield (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    model_family TEXT NOT NULL,
    caught INTEGER NOT NULL,
    kept INTEGER NOT NULL,
    dropped INTEGER NOT NULL,
    cost_usd REAL NOT NULL,
    duration_ms INTEGER NOT NULL,
    scope_id TEXT NOT NULL
  )`)
  db.run(
    "INSERT INTO gate_yield (at, kind, name, model_family, caught, kept, dropped, cost_usd, duration_ms, scope_id) VALUES (1, 'gate', 'code-review', 'claude', 0, 0, 0, 0, 100, 'old')",
  )
  db.close()

  const store = new YieldStore(root)
  expect(store.summary()[0]).toMatchObject({ runs: 1, completedRuns: 1, failedRuns: 0, catchRate: 0 })
})

test("YieldStore and R34 track gate yield by model family, propose config retirement, and honor 30-day cooldown", () => {
  const now = Date.parse("2026-11-24T12:00:00.000Z")
  const root = mkdtempSync(path.join(tmpdir(), "cos-r34-"))
  const store = new YieldStore(root)
  for (let i = 0; i < 20; i++) {
    store.record({
      kind: "gate",
      name: "code-review",
      modelFamily: i < 10 ? "claude" : "gpt",
      caught: false,
      kept: 0,
      dropped: 0,
      costUsd: 0.25,
      durationMs: 1000,
      scopeId: `s${i}`,
      at: now - 1000,
    })
  }
  const summary = store.summary()
  expect(summary).toHaveLength(1)
  expect(summary[0]).toMatchObject({
    kind: "gate",
    name: "code-review",
    runs: 20,
    catches: 0,
    catchRate: 0,
    totalCostUsd: 5,
  })
  expect(summary[0]!.byModelFamily.claude).toEqual({
    runs: 10,
    completedRuns: 10,
    failedRuns: 0,
    catches: 0,
    catchRate: 0,
  })

  const cfg = factoryConfig()
  expect(retirementConfigChange(summary[0]!, cfg)).toEqual({
    key: "gates.codeReview",
    value: Number((cfg.gates.codeReview + 0.15).toFixed(2)),
  })

  const state = new CosState(root)
  const ledger = new Ledger(root)
  const calls: Array<{ key: string; value: number | boolean }> = []
  const first = r34Tick({
    yieldStore: store,
    config: cfg,
    state,
    ledger,
    proposeConfig: (key, value) => calls.push({ key, value }),
    now,
  })
  expect(first).toEqual({ ran: true, proposed: 1 })
  expect(calls).toEqual([{ key: "gates.codeReview", value: Number((cfg.gates.codeReview + 0.15).toFixed(2)) }])

  // Next week: R34 runs, but code-review is still in its 30-day proposal cooldown.
  const second = r34Tick({
    yieldStore: store,
    config: cfg,
    state,
    ledger,
    proposeConfig: (key, value) => calls.push({ key, value }),
    now: now + 8 * DAY,
  })
  expect(second).toEqual({ ran: true, proposed: 0 })
  expect(calls).toHaveLength(1)
})

test("R34 keeps supply-chain, evaluator, and lens findings advisory-only", () => {
  const now = Date.parse("2026-11-24T12:00:00.000Z")
  const root = mkdtempSync(path.join(tmpdir(), "cos-r34-advisory-"))
  const store = new YieldStore(root)
  for (const [kind, name] of [
    ["gate", "supply-chain"],
    ["evaluator", "evaluator"],
    ["lens", "security"],
  ] as const) {
    for (let i = 0; i < 20; i++) {
      store.record({
        kind,
        name,
        modelFamily: "claude",
        caught: false,
        kept: 0,
        dropped: 0,
        costUsd: 0.1,
        durationMs: 100,
        scopeId: `${kind}-${i}`,
        at: now - 1,
      })
    }
  }
  const cfg = factoryConfig()
  const candidates = store.lowYieldCandidates(cfg.cos.yield_min_runs, cfg.cos.yield_retire_rate)
  expect(candidates.map((row) => [row.kind, row.name])).toEqual([
    ["evaluator", "evaluator"],
    ["lens", "security"],
    ["gate", "supply-chain"],
  ])
  for (const row of candidates) expect(retirementConfigChange(row, cfg)).toBeNull()

  const advisories: Array<{ row: { kind: string; name: string }; reason: string }> = []
  const result = r34Tick({
    yieldStore: store,
    config: cfg,
    state: new CosState(root),
    ledger: new Ledger(root),
    proposeConfig: () => {
      throw new Error("unsafe proposal")
    },
    notify: (items) => advisories.push(...items),
    now,
  })
  expect(result).toEqual({ ran: true, proposed: 0 })
  expect(advisories).toHaveLength(3)
  expect(advisories.find((item) => item.row.kind === "evaluator")?.reason).toContain("R14")
  expect(advisories.find((item) => item.row.name === "supply-chain")?.reason).toContain("security gate enabled")
  expect(advisories.find((item) => item.row.kind === "lens")?.reason).toContain("global")
})
