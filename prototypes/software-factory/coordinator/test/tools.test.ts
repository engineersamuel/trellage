import { startFinalSecurity } from "../src/gates.ts"
import { artifact, decide, ensureFactoryDir, newSdlc, shipBlockers, withGates } from "../src/sdlc.ts"
import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { EVALUATOR_CODE } from "../src/evaluate.ts"
import { Factory, type SpawnSpec } from "../src/factory.ts"
import { Approvals } from "../src/approvals.ts"
import { freshTurn } from "../src/report.ts"
import { defaultSettings } from "../src/settings.ts"
import { coordinatorTools, fanout, firstIdle, globalTools, synthesisBlocked, type Scope } from "../src/tools.ts"
import type { FanoutSelection } from "../src/workflows.ts"

const fakeFactory = () => {
  const f = Object.create(Factory.prototype)
  Object.assign(f, {
    workers: new Map(),
    securityReviews: new Map(),
    codeReviews: new Map(),
    evaluations: new Map(),
    approvals: { decisionEntries: () => [] },
    sdlc: new Map(),
    researchBatches: new Map(),
    turns: new Map(),
    lastReports: new Map(),
    run: null,
    stored: defaultSettings(),
    published: [] as unknown[],
    spawned: [] as unknown[],
    escalationScorer: async () => 1,
  })
  f.publish = (_w: string, type: string, _a: null, _t: string, data: unknown) => f.published.push({ type, data })
  f.spawn = async (spec: SpawnSpec) => (f.spawned.push(spec), { id: "w-1", summary: () => ({ id: "w-1" }) })
  return f
}
const tool = (tools: { name: string; handler?: unknown }[], name: string) =>
  tools.find((t) => t.name === name)!.handler as (args: Record<string, unknown>) => string

test("research fans out all Jev selections in the conversation worktree and retains partial failures", async () => {
  const f = fakeFactory()
  const request = "Compare two agent UI frameworks"
  const route = async (input: string): Promise<FanoutSelection> => {
    expect(input).toBe(request)
    return {
      selected: ["council", "six-hats", "hyperresearch"],
      probabilities: { council: 0.9, "six-hats": 0.8, hyperresearch: 0.95 },
    }
  }
  f.spawn = async (spec: SpawnSpec) => {
    f.spawned.push(spec)
    if (spec.step === "six-hats") throw new Error("Native profile unavailable")
    return { id: spec.step, summary: () => ({ id: spec.step }) }
  }
  const result = await fanout(f, { id: "sub-r", threadId: "r", workdir: "/research-wt" }, request, route)
  expect(f.spawned.map((s: SpawnSpec) => [s.step, s.workdir, s.owner])).toEqual([
    ["council", "/research-wt", "sub-r"],
    ["six-hats", "/research-wt", "sub-r"],
    ["hyperresearch", "/research-wt", "sub-r"],
  ])
  expect(result.workers.map((w) => w.id)).toEqual(["council", "hyperresearch"])
  expect(result.errors).toEqual([{ workflow: "six-hats", error: "Native profile unavailable" }])
  expect(f.published[0].type).toBe("factory.workflows_selected")
})

test("synthesis waits for all collected workers and nonempty saved reports", async () => {
  const f = fakeFactory()
  const workdir = mkdtempSync(path.join(tmpdir(), "sf-synthesis-"))
  const scope = { id: "sub-r", threadId: "r", workdir }
  expect(synthesisBlocked(f, scope)).toContain("Run fanout")
  f.researchBatches.set(scope.id, { workers: [{ id: "w-r", workflow: "council" }], errors: [] })
  f.workers.set("w-r", { status: "running", collected: false })
  const spawn = tool(coordinatorTools(f, scope), "spawn_worker")
  expect(JSON.parse(await spawn({ name: "s", task: "x", step: "synthesis" })).error).toContain("Collect")
  f.workers.set("w-r", { status: "idle", collected: true })
  expect(synthesisBlocked(f, scope)).toContain("Cannot read")
  mkdirSync(path.join(workdir, "reports"))
  writeFileSync(path.join(workdir, "reports/council.md"), "")
  expect(synthesisBlocked(f, scope)).toContain("empty")
  writeFileSync(path.join(workdir, "reports/council.md"), "# Findings\nEvidence")
  expect(synthesisBlocked(f, scope)).toBeNull()
  f.researchBatches.get(scope.id).errors.push("launch failed")
  expect(synthesisBlocked(f, scope)).toContain("launch failed")
  expect(f.spawned).toEqual([])
})

test("research requires a conversation worktree, respects review gates, and never hides Jev failures", async () => {
  const f = fakeFactory()
  const fail = async (): Promise<never> => {
    throw new Error("Jev timeout")
  }
  await expect(fanout(f, { id: "coordinator", threadId: null }, "x", fail)).rejects.toThrow("own worktree")
  f.securityReviews.set("sr", { id: "sr", status: "started", workdir: "/wt" })
  await expect(fanout(f, { id: "sub-r", threadId: "r", workdir: "/wt" }, "x", fail)).rejects.toThrow("security review")
  f.securityReviews.clear()
  await expect(fanout(f, { id: "sub-r", threadId: "r", workdir: "/wt" }, "x", fail)).rejects.toThrow("Jev timeout")
  expect(f.spawned).toEqual([])
})

test("a research no-match starts no workers and does not request synthesis", async () => {
  const f = fakeFactory()
  const result = await fanout(f, { id: "sub-r", threadId: "r", workdir: "/wt" }, "simple fact", async () => ({
    selected: [],
    probabilities: { council: 0.03, "six-hats": 0.05, hyperresearch: 0.08 },
  }))
  expect(f.spawned).toEqual([])
  expect(result.next).toContain("Do not run synthesis")
  expect(synthesisBlocked(f, { id: "sub-r", threadId: "r", workdir: "/wt" })).toContain("No research workflows")
})

test("spawn_worker refuses every step while a security review is unfinished in the same worktree", async () => {
  const f = fakeFactory()
  const spawn = tool(coordinatorTools(f, { id: "sub-1", threadId: "t", workdir: "/wt" }), "spawn_worker")
  f.securityReviews.set("sr", { id: "sr", status: "started", workdir: "/wt/" })
  for (const step of ["implement", "verify", undefined])
    expect(JSON.parse(await spawn({ name: "i", task: "x", step })).error).toContain("sr")
  f.securityReviews.get("sr").status = "fixing"
  f.securityReviews.get("sr").workerId = "w-fix"
  expect(JSON.parse(await spawn({ name: "i", task: "x" })).error).toContain("w-fix")
  expect(f.spawned).toEqual([])
  f.securityReviews.get("sr").status = "done"
  await spawn({ name: "i", task: "x", step: "implement" })
  expect(f.spawned.map((s: SpawnSpec) => s.step)).toEqual(["implement"])
})

test("the global coordinator's spawn gate uses the run worktree, and none without a run", async () => {
  const f = fakeFactory()
  f.securityReviews.set("sr", { id: "sr", status: "verifying", workdir: "/run", workerId: "w-v" })
  const spawn = tool(coordinatorTools(f), "spawn_worker")
  await spawn({ name: "i", task: "x", step: "implement" })
  f.run = { worktree: "/run" }
  expect(JSON.parse(await spawn({ name: "r", task: "x", step: "review" })).error).toContain("verifying")
  expect(f.spawned).toHaveLength(1)
})

const gitRepo = () => {
  const repo = mkdtempSync(path.join(tmpdir(), "sf-rep-"))
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" }).trim()
  git("init", "-q", "-b", "feat")
  git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "x")
  return { repo, head: git("rev-parse", "HEAD") }
}

test("waive_gate stores a docs waiver and sdlc_status writes it in the PR body", async () => {
  const { repo, head } = gitRepo()
  ensureFactoryDir(repo)
  writeFileSync(path.join(repo, "src.ts"), "export const x = 1\n")
  writeFileSync(path.join(repo, "src.test.ts"), "test('x', () => {})\n")
  execFileSync("git", ["-C", repo, "-c", "user.email=a@b", "-c", "user.name=a", "add", "src.ts", "src.test.ts"])
  execFileSync("git", ["-C", repo, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "feat: x"])

  const f = fakeFactory()
  const scope = { id: "sub-1", threadId: "t", workdir: repo, base: head }
  let s = withGates(
    {
      ...newSdlc("sub-1", null),
      request: "code and tests only",
      criteria: ["works"],
      implementDoneAt: 2,
      verifyDoneAt: 1,
    },
    decide("diff", { docs: 0.9, codeReview: 0.1, supplyChain: 0.1 }, null),
  )
  f.sdlc.set(scope.id, s)
  writeFileSync(artifact(repo, "evidence.md"), "AC-1: PASS — bun test — ok\n")
  f.securityReviews.set("sr", { scopeId: scope.id, status: "started", at: 0 })

  const tools = coordinatorTools(f, scope)
  expect(tools.some((t) => t.name === "waive_gate")).toBe(true)
  const status = tool(tools, "sdlc_status")
  const pendingStatus = JSON.parse(await status({}))
  expect(pendingStatus.blockers.some((b: string) => b.startsWith("docs gate:"))).toBe(true)
  expect(pendingStatus.blockers.some((b: string) => b.startsWith("security review not done"))).toBe(true)
  expect(pendingStatus.blockers.some((b: string) => b === "no verify step after the last implement")).toBe(true)

  for (const gate of ["design", "codeReview", "supplyChain", "postMerge", "security", "verify", "unknown"]) {
    const sdlcSnapshot = structuredClone(f.sdlc.get(scope.id))
    const shipBlockersSnapshot = shipBlockers(sdlcSnapshot, repo, head, false, false)
    const statusBlockersSnapshot = JSON.parse(await status({})).blockers
    expect(shipBlockersSnapshot.some((b: string) => b.startsWith("docs gate:"))).toBe(true)
    expect(statusBlockersSnapshot.some((b: string) => b.startsWith("docs gate:"))).toBe(true)
    const rejected = JSON.parse(await tool(tools, "waive_gate")({ gate, reason: "code and tests only" }))
    expect(rejected.error).toContain("only the docs gate")
    expect(f.sdlc.get(scope.id)).toEqual(sdlcSnapshot)
    expect(shipBlockers(f.sdlc.get(scope.id), repo, head, false, false)).toEqual(shipBlockersSnapshot)
    const refusedStatus = JSON.parse(await status({}))
    expect(refusedStatus.blockers).toEqual(statusBlockersSnapshot)
    expect(refusedStatus.blockers.some((b: string) => b.startsWith("docs gate:"))).toBe(true)
    expect(refusedStatus.blockers.some((b: string) => b.startsWith("security review not done"))).toBe(true)
    expect(refusedStatus.blockers.some((b: string) => b === "no verify step after the last implement")).toBe(true)
  }
  for (const reason of ["", "documentation updates", " code and tests only "]) {
    const sdlcSnapshot = structuredClone(f.sdlc.get(scope.id))
    const shipBlockersSnapshot = shipBlockers(sdlcSnapshot, repo, head, false, false)
    const statusBlockersSnapshot = JSON.parse(await status({})).blockers
    expect(shipBlockersSnapshot.some((b: string) => b.startsWith("docs gate:"))).toBe(true)
    expect(statusBlockersSnapshot.some((b: string) => b.startsWith("docs gate:"))).toBe(true)
    const rejected = JSON.parse(await tool(tools, "waive_gate")({ gate: "docs", reason }))
    expect(rejected.error).toMatch(/reason.*request|request.*reason|words of the request/i)
    expect(f.sdlc.get(scope.id)).toEqual(sdlcSnapshot)
    expect(shipBlockers(f.sdlc.get(scope.id), repo, head, false, false)).toEqual(shipBlockersSnapshot)
    const refusedStatus = JSON.parse(await status({}))
    expect(refusedStatus.blockers).toEqual(statusBlockersSnapshot)
    expect(refusedStatus.blockers.some((b: string) => b.startsWith("docs gate:"))).toBe(true)
    expect(refusedStatus.blockers.some((b: string) => b.startsWith("security review not done"))).toBe(true)
    expect(refusedStatus.blockers.some((b: string) => b === "no verify step after the last implement")).toBe(true)
  }

  const beforeSuccessStatus = JSON.parse(await status({}))
  const otherGatesBefore = f.sdlc.get(scope.id)!.gates.filter((g: { id: string }) => g.id !== "docs")
  const nonDocsBlockersBefore = beforeSuccessStatus.blockers.filter((b: string) => !b.startsWith("docs gate:"))
  const waive = tool(tools, "waive_gate")
  const accepted = JSON.parse(await waive({ gate: "docs", reason: "code and tests only" }))
  expect(accepted.blockers.some((b: string) => b.startsWith("docs gate:"))).toBe(false)
  const stored = f.sdlc.get(scope.id)!
  expect(stored.gates.find((g: { id: string }) => g.id === "docs")).toMatchObject({
    status: "done",
    detail: "waived: code and tests only",
  })
  expect(stored.gates.filter((g: { id: string }) => g.id !== "docs")).toEqual(otherGatesBefore)
  expect(accepted.blockers.filter((b: string) => !b.startsWith("docs gate:"))).toEqual(nonDocsBlockersBefore)
  expect(shipBlockers(stored, repo, head, false, false).some((b: string) => b.startsWith("docs gate:"))).toBe(false)

  const withSummary = JSON.parse(await status({ summary: "Adds code-only behavior with tests." }))
  expect(withSummary.prBody).toBe(path.join(repo, ".factory/pr.md"))
  expect(withSummary.gates.find((g: { id: string }) => g.id === "docs")).toMatchObject({
    status: "done",
    detail: "waived: code and tests only",
  })
  expect(withSummary.blockers.some((b: string) => b.startsWith("docs gate:"))).toBe(false)
  const body = readFileSync(withSummary.prBody, "utf8")
  expect(body).toMatch(/## Gates[\s\S]*- docs: done \([^)]*\) — waived: code and tests only/)
})

test("waive_gate uses only the current scope's recorded request", async () => {
  const f = fakeFactory()
  const scope = { id: "sub-1", threadId: "t", workdir: "/tmp/sf-waiver-current" }
  const current = withGates(
    { ...newSdlc("sub-1", null), request: "fix the parser", criteria: ["works"] },
    decide("diff", { docs: 0.9 }, null),
  )
  f.sdlc.set(scope.id, current)
  f.sdlc.set("sub-2", {
    ...newSdlc("sub-2", null),
    request: "code and tests only",
  })

  const waive = tool(coordinatorTools(f, scope), "waive_gate")
  const rejected = JSON.parse(
    await waive({
      gate: "docs",
      reason: "code and tests only",
      request: "code and tests only",
    }),
  )
  expect(rejected.error).toBeTruthy()
  expect(f.sdlc.get(scope.id)).toEqual(current)
})

test("report_up is for sub-coordinators; it takes branch and commit from git, reports once per commit and status", async () => {
  const { repo, head } = gitRepo()
  const f = fakeFactory()
  const sent: unknown[] = []
  expect(coordinatorTools(f).some((t) => t.name === "report_up")).toBe(false)
  const report = tool(
    coordinatorTools(f, {
      id: "sub-1",
      threadId: "t",
      workdir: repo,
      report: (r) => void sent.push(r),
    }),
    "report_up",
  )
  expect(JSON.parse(await report({ status: "maybe", summary: "x" })).error).toContain("status")
  expect(JSON.parse(await report({ status: "done", summary: "ok", branch: "main", commit: "f00" })).sent).toBe(true)
  expect(JSON.parse(await report({ status: "done", summary: "again" })).sent).toBe(false)
  expect(sent).toMatchObject([{ status: "done", branch: "feat", commit: head }])
  expect(f.turn("sub-1").reported).toBe(true)
  expect(f.published).toMatchObject([{ type: "factory.report_up", data: { threadId: "t", report: { summary: "ok" } } }])
  const bare = tool(coordinatorTools(f, { id: "sub-2", threadId: "u", workdir: repo }), "report_up")
  expect(JSON.parse(await bare({ status: "blocked", summary: "no callback" })).sent).toBe(true)
})

test("report_up sends the same report again in a later turn", async () => {
  const { repo } = gitRepo()
  const f = fakeFactory()
  const sent: unknown[] = []
  const report = tool(
    coordinatorTools(f, {
      id: "sub-1",
      threadId: "t",
      workdir: repo,
      report: (r) => void sent.push(r),
    }),
    "report_up",
  )
  await report({ status: "done", summary: "ok" })
  f.turns.set("sub-1", freshTurn(f.turn("sub-1").start + 1))
  expect(JSON.parse(await report({ status: "done", summary: "ok" })).sent).toBe(true)
  expect(sent).toHaveLength(2)
})

test("report_up marks branch and commit unknown outside git", async () => {
  const sent: unknown[] = []
  const dir = mkdtempSync(path.join(tmpdir(), "sf-nogit-"))
  const report = tool(
    coordinatorTools(fakeFactory(), {
      id: "sub-1",
      threadId: "t",
      workdir: dir,
      report: (r) => void sent.push(r),
    }),
    "report_up",
  )
  await report({ status: "blocked", summary: "x", branch: "main", commit: "f00" })
  expect(sent).toMatchObject([{ branch: "unknown", commit: "unknown" }])
})

test("a failed report_up leaves no trace, so a retry is sent", async () => {
  const { repo } = gitRepo()
  const f = fakeFactory()
  let fail = true
  const report = tool(
    coordinatorTools(f, {
      id: "sub-1",
      threadId: "t",
      workdir: repo,
      report: async () => {
        if (fail) throw new Error("delivery down")
      },
    }),
    "report_up",
  )
  expect(JSON.parse(await report({ status: "done", summary: "ok" }))).toEqual({
    error: "delivery down",
  })
  expect(f.turn("sub-1").reported).toBe(false)
  expect(f.lastReports.size).toBe(0)
  expect(f.published).toEqual([])
  fail = false
  expect(JSON.parse(await report({ status: "done", summary: "ok" })).sent).toBe(true)
  expect(f.turn("sub-1").reported).toBe(true)
})

test("only the global coordinator's request_approval stores the report conversation to relay to", async () => {
  const opened: Record<string, unknown>[] = []
  const f = fakeFactory()
  f.approvals = { open: (a: Record<string, unknown>) => (opened.push(a), { id: "a1", ...a }) }
  const global = coordinatorTools(f, {
    id: "coordinator",
    threadId: null,
    knownThread: (id) => id === "t-7",
  })
  await tool(
    global,
    "request_approval",
  )({
    title: "Next?",
    summary: "s",
    options: ["Merge"],
    reportThreadId: "t-7",
    escalationClass: "live_infra",
  })
  await tool(
    global,
    "ask_user",
  )({
    title: "Q",
    summary: "s",
    options: [],
    reportThreadId: "t-7",
    escalationClass: "product_decision",
  })
  await tool(
    coordinatorTools(f, { id: "sub-1", threadId: "t", workdir: "/wt" }),
    "request_approval",
  )({
    title: "Plan",
    summary: "s",
    options: ["Ok"],
    reportThreadId: "t-7",
    escalationClass: "explicit_signoff",
  })
  expect(opened.map((a) => a.reportThreadId)).toEqual(["t-7", undefined, undefined])
})

test("the global coordinator opens no second decision while the conversation already waits on one", async () => {
  const opened: Record<string, unknown>[] = []
  const f = fakeFactory()
  f.approvals = {
    open: (a: Record<string, unknown>) => (opened.push(a), { id: "a1", ...a }),
    pending: () => [{ id: "q9", title: "Gate blocks ship", threadId: "t-7" }],
  }
  const global = coordinatorTools(f, {
    id: "coordinator",
    threadId: null,
    knownThread: () => true,
  })
  const r = JSON.parse(
    await tool(
      global,
      "request_approval",
    )({
      title: "Unblock?",
      summary: "s",
      options: ["A"],
      reportThreadId: "t-7",
      escalationClass: "explicit_signoff",
    }),
  )
  expect(r.error).toContain("q9")
  expect(opened).toEqual([])
  await tool(
    global,
    "request_approval",
  )({
    title: "Next?",
    summary: "s",
    options: ["A"],
    reportThreadId: "t-8",
    escalationClass: "explicit_signoff",
  })
  expect(opened).toHaveLength(1)
})

test("request_approval rejects an unknown or cleaned-up report conversation", async () => {
  const opened: Record<string, unknown>[] = []
  const f = fakeFactory()
  f.approvals = { open: (a: Record<string, unknown>) => (opened.push(a), { id: "a1", ...a }) }
  const ask = (scope: Scope) =>
    tool(
      coordinatorTools(f, scope),
      "request_approval",
    )({ title: "Next?", summary: "s", options: ["Merge"], reportThreadId: "t-x" })
  expect(JSON.parse(await ask({ id: "coordinator", threadId: null, knownThread: () => false })).error).toContain("t-x")
  expect(JSON.parse(await ask({ id: "coordinator", threadId: null })).error).toContain("t-x")
  expect(opened).toEqual([])
})

test("optimize fans out one read-only worker per Jev-selected skill and gates synthesis on their reports", async () => {
  const f = fakeFactory()
  const workdir = mkdtempSync(path.join(tmpdir(), "sf-optimize-"))
  const scope = { id: "sub-o", threadId: "o", workdir }
  const result = await fanout(f, scope, "top 3 optimizations", async () => ({
    selected: ["first-principles", "improve-codebase-architecture"],
    probabilities: {
      "first-principles": 0.9,
      "behavior-preservation": 0.4,
      "improve-codebase-architecture": 0.8,
      "ui-css": 0.1,
    },
  }))
  expect(f.spawned.map((s: SpawnSpec) => [s.step, s.workdir, s.owner])).toEqual([
    ["optimize-first-principles", workdir, "sub-o"],
    ["optimize-improve-codebase-architecture", workdir, "sub-o"],
  ])
  expect(f.spawned[0].task).toContain("Do not edit, stage, commit, or push")
  expect(result.reports).toEqual([
    "reports/optimize-first-principles.md",
    "reports/optimize-improve-codebase-architecture.md",
  ])
  expect(f.published.map((e: { type: string }) => e.type)).toEqual(["factory.workflows_selected"])
  f.workers.set("w-1", { status: "idle", collected: true })
  expect(synthesisBlocked(f, scope)).toContain("optimize-first-principles")
  mkdirSync(path.join(workdir, "reports"))
  writeFileSync(path.join(workdir, "reports", "optimize-first-principles.md"), "x")
  writeFileSync(path.join(workdir, "reports", "optimize-improve-codebase-architecture.md"), "x")
  expect(synthesisBlocked(f, scope)).toBeNull()
})

test("fanout is offered to coordinators and rejects an empty request", async () => {
  const f = fakeFactory()
  const tools = coordinatorTools(f, { id: "sub-o", threadId: "o", workdir: "/wt" })
  expect(JSON.parse(await tool(tools, "fanout")({ request: " " })).error).toContain("nonempty")
  await expect(fanout(f, { id: "coordinator", threadId: null }, "x")).rejects.toThrow("own worktree")
})

test("optimize_repo always starts a new conversation that fans out and fans in", async () => {
  const started: [string, string][] = []
  const tools = globalTools({
    list: () => [],
    folders: () => [],
    start: async (folder, task) => (started.push([folder, task]), { id: "t" }),
    message: async () => {},
    read: async () => ({}),
    status: () => ({}),
  })
  await tool(tools, "optimize_repo")({ folder: "copilot-proxy-rs", request: "top 3 optimizations" })
  expect(started[0]![0]).toBe("copilot-proxy-rs")
  expect(started[0]![1]).toStartWith("Optimize: top 3 optimizations\n")
  expect(started[0]![1]).toContain('"top 3 optimizations"')
  expect(started[0]![1]).toContain("Call fanout")
  expect(started[0]![1]).toContain("step=synthesis")
})

test("spawn_worker passes a named harness and its trx profiles; copilot is the default", async () => {
  const f = fakeFactory()
  const spawn = tool(coordinatorTools(f, { id: "sub", threadId: "t", workdir: "/wt" }), "spawn_worker")
  await spawn({ name: "a", task: "x" })
  await spawn({ name: "b", task: "x", harness: "pi", profiles: ["research"] })
  await spawn({ name: "c", task: "x", harness: "copilot" })
  expect(f.spawned.map((s: SpawnSpec) => s.harness)).toEqual([
    undefined,
    { kind: "pi", profiles: ["research"] },
    undefined,
  ])
})

test("step=finish needs an accepted ship approval for this conversation's factory branch; it gets the finish gate", async () => {
  const repo = mkdtempSync(path.join(tmpdir(), "sf-ship-"))
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { stdio: "ignore" })
  git("init", "-q", "-b", "factory/x")
  git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "x")
  const root = mkdtempSync(path.join(tmpdir(), "sf-ship-state-"))
  const f = fakeFactory()
  f.approvals = new Approvals(root)
  const tools = coordinatorTools(f, { id: "sub-1", threadId: "t", workdir: repo })
  // No SDLC plan yet: the ship request itself is refused.
  const refused = JSON.parse(
    await tool(tools, "request_approval")({ title: "Ship?", summary: "s", options: ["Ship", "Hold"], ship: true }),
  )
  expect(refused.error).toContain("no SDLC plan")
  // A conversation whose floors are met: criteria proven, verify after implement, security done; no optional gate on.
  ensureFactoryDir(repo)
  writeFileSync(artifact(repo, "evidence.md"), "AC-1: PASS — t — ok\n")
  f.sdlc.set("sub-1", {
    ...newSdlc("sub-1", "t"),
    criteria: ["works"],
    implementDoneAt: 1,
    verifyDoneAt: 2,
  })
  f.securityReviews.set("sr-1", {
    id: "sr-1",
    scopeId: "sub-1",
    threadId: "t",
    implementWorkerId: "w",
    status: "done",
    model: "",
    findings: [],
    at: 3,
  })
  // The independent evaluation of this implement finished (it never blocks shipping by its verdicts).
  f.evaluations.set("ev-1", {
    id: "ev-1",
    scopeId: "sub-1",
    threadId: "t",
    workdir: repo,
    status: "done",
    round: 1,
    model: "m",
    verdicts: [],
    workerIds: [],
    notes: [],
    code: EVALUATOR_CODE,
    at: 3,
  })
  const finish = () => tool(tools, "spawn_worker")({ name: "finish", task: "ship", step: "finish", harness: "claude" })
  expect(JSON.parse(await finish()).error).toContain("No accepted ship approval")
  const ask = async () =>
    JSON.parse(
      await tool(tools, "request_approval")({ title: "Ship?", summary: "s", options: ["Ship", "Hold"], ship: true }),
    ).id
  const held = await ask()
  expect(JSON.parse(await finish()).error).toContain("No accepted ship approval")
  f.approvals.answer(held, "Hold", null)
  expect(JSON.parse(await finish()).error).toContain("No accepted ship approval")
  const first = await ask()
  f.approvals.answer(first, "Ship", null)
  expect(JSON.parse(await finish()).error).toBeUndefined()
  expect(f.spawned).toHaveLength(1)
  expect(f.spawned[0].harness).toBeUndefined()
  const gate = f.spawned[0].permissions
  expect(gate({ kind: "shell", fullCommandText: "git push -u origin factory/x" }, {})).toEqual({
    kind: "approve-once",
  })
  expect(gate({ kind: "shell", fullCommandText: "git push origin main" }, {}).kind).toBe("reject")
  expect(gate({ kind: "shell", fullCommandText: "git push --force-with-lease origin factory/x" }, {}).kind).toBe(
    "approve-once",
  )
  // The push count is saved; after a restart a new finish worker continues it, and once spent step=finish is refused.
  for (let i = 0; i < 5; i++) gate({ kind: "shell", fullCommandText: "git push origin factory/x" }, {})
  f.approvals = new Approvals(root)
  expect(f.approvals.acceptedShips("sub-1", "factory/x")[0]!.pushes).toBe(6)
  expect(JSON.parse(await finish()).error).toContain("limit")
  // A new accepted ship approval gives a fresh limit.
  const second = await ask()
  f.approvals.answer(second, "Ship", null)
  expect(JSON.parse(await finish()).error).toBeUndefined()
  // Another conversation's approval does not count; a non-factory branch cannot ask.
  const other = coordinatorTools(f, { id: "sub-2", threadId: "u", workdir: repo })
  expect(
    JSON.parse(await tool(other, "spawn_worker")({ name: "finish", task: "ship", step: "finish" })).error,
  ).toContain("No accepted ship approval")
  git("checkout", "-q", "-b", "main")
  expect(
    JSON.parse(await tool(tools, "request_approval")({ title: "Ship?", summary: "s", options: ["Ship"], ship: true }))
      .error,
  ).toContain("factory/*")
  expect(f.approvals.list()).toHaveLength(3)
})

test("the security review starts last: only when every other gate is ready, and once per implement", async () => {
  const repo = mkdtempSync(path.join(tmpdir(), "sf-last-"))
  execFileSync("git", ["-C", repo, "init", "-q", "-b", "factory/x"])
  execFileSync("git", [
    "-C",
    repo,
    "-c",
    "user.email=a@b",
    "-c",
    "user.name=a",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "x",
  ])
  const f = fakeFactory()
  f.approvals = new Approvals(mkdtempSync(path.join(tmpdir(), "sf-last-state-")))
  const scope = { id: "sub-1", threadId: "t", workdir: repo }
  ensureFactoryDir(repo)
  f.sdlc.set("sub-1", {
    ...newSdlc("sub-1", "t"),
    criteria: ["works"],
    implementDoneAt: 1,
    verifyDoneAt: 2,
  })
  // Criteria not proven yet: no security review starts, the normal blockers come back.
  expect(startFinalSecurity(f, scope)).toBeNull()
  writeFileSync(artifact(repo, "evidence.md"), "AC-1: PASS — t — ok\n")
  // Everything else ready, the review running: wait note.
  f.securityReviews.set("sr-1", {
    id: "sr-1",
    scopeId: "sub-1",
    threadId: "t",
    implementWorkerId: "w",
    status: "started",
    model: "",
    findings: [],
    at: 3,
  })
  expect(startFinalSecurity(f, scope)).toContain("final security review sr-1 is started")
  // Done after the last implement: nothing more to start.
  f.securityReviews.set("sr-1", { ...f.securityReviews.get("sr-1")!, status: "done" })
  expect(startFinalSecurity(f, scope)).toBeNull()
})

test("UI tools tell every open UI what to show, and confirm_action opens a yes/no decision", async () => {
  const f = fakeFactory()
  f.workers.set("w-1", {})
  const patches: unknown[] = []
  f.updateSettings = async (p: unknown) => (patches.push(p), {})
  f.approvals = new Approvals(mkdtempSync(path.join(tmpdir(), "sf-ui-tools-")))
  f.currentThread = "t0"
  const tools = coordinatorTools(f, { id: "gen-1", threadId: "t1" })

  expect(JSON.parse(await tool(tools, "focus_agent")({ id: "w-1" }))).toEqual({ shown: "w-1" })
  expect(patches).toEqual([{ focus: "w-1" }])
  expect(JSON.parse(await tool(tools, "focus_agent")({ id: "w-404" })).error).toContain("unknown agent")

  expect(JSON.parse(tool(tools, "open_report")({ path: "reports/synthesis.md" }))).toEqual({
    opened: "reports/synthesis.md",
  })
  expect(JSON.parse(tool(tools, "open_report")({ path: "src/main.ts" })).error).toContain("reports/")

  const asked = JSON.parse(
    tool(
      tools,
      "confirm_action",
    )({ title: "Stop 3 workers?", detail: "They lose unsaved work.", confirmLabel: "Stop them" }),
  )
  const decision = f.approvals.get(asked.id)!
  expect([decision.options, decision.threadId, decision.status, decision.summary]).toEqual([
    ["Stop them", "Cancel"],
    "t1",
    "pending",
    "They lose unsaved work.",
  ])

  expect(
    f.published.map((e: { type: string; data?: { path?: string; title?: string } }) => [
      e.type,
      e.data?.path ?? e.data?.title,
    ]),
  ).toEqual([
    ["factory.ui_open_report", "reports/synthesis.md"],
    ["factory.approval_requested", "Stop 3 workers?"],
  ])
  expect(f.published[0].data).toEqual({
    path: "reports/synthesis.md",
    agent: "gen-1",
    threadId: "t1",
  })
})

test("the final security review uses SF_SECURITY_MODEL, then models.security, then the reviewer model", async () => {
  const cfg = await import("../src/config.ts")
  const repo = mkdtempSync(path.join(tmpdir(), "sf-final-sec-"))
  execFileSync("git", ["-C", repo, "init", "-q", "-b", "factory/x"])
  execFileSync("git", [
    "-C",
    repo,
    "-c",
    "user.email=a@b",
    "-c",
    "user.name=a",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "x",
  ])
  ensureFactoryDir(repo)
  writeFileSync(artifact(repo, "evidence.md"), "AC-1: PASS — t — ok\n")
  const store = new cfg.ConfigStore(path.join(mkdtempSync(path.join(tmpdir(), "sf-c-")), "config.toml"))
  const savedEnv = process.env.SF_SECURITY_MODEL
  const scope = { id: "sub-1", threadId: "t", workdir: repo, base: "HEAD" }
  const firstSpawnModel = async (env: string | undefined, security: string) => {
    const f = fakeFactory()
    f.approvals = new Approvals(mkdtempSync(path.join(tmpdir(), "sf-final-sec-state-")))
    f.sdlc.set("sub-1", {
      ...newSdlc("sub-1", "t"),
      criteria: ["works"],
      implementDoneAt: 1,
      verifyDoneAt: 2,
    })
    f.routeModel = async () => null
    f.workers.set("sub-1", { auth: "proxy" } as never)
    f.root = mkdtempSync(path.join(tmpdir(), "sf-final-sec-root-"))
    store.current = { ...store.current, models: { ...store.current.models, security } }
    cfg.setConfigStore(store)
    if (env === undefined) delete process.env.SF_SECURITY_MODEL
    else process.env.SF_SECURITY_MODEL = env
    startFinalSecurity(f, scope)
    await new Promise((r) => setTimeout(r, 20))
    return (f.spawned[0] as { model?: string } | undefined)?.model
  }
  try {
    expect(await firstSpawnModel("sec-env", "sec-config")).toBe("sec-env")
    expect(await firstSpawnModel(undefined, "sec-config")).toBe("sec-config")
    expect(await firstSpawnModel(undefined, "")).toBe("gpt-6-astra")
  } finally {
    if (savedEnv === undefined) delete process.env.SF_SECURITY_MODEL
    else process.env.SF_SECURITY_MODEL = savedEnv
    cfg.resetConfigStore()
    store.close()
  }
})

test("firstIdle returns the first worker to be idle, or null when none is in time", async () => {
  const after = (ms: number, idle: boolean) => ({
    waitIdle: () => new Promise<boolean>((r) => setTimeout(() => r(idle), ms)),
  })
  const slow = after(30, true)
  const fast = after(5, true)
  expect(await firstIdle([slow, fast], 100)).toBe(fast)
  expect(await firstIdle([after(5, false), after(10, false)], 100)).toBeNull()
  expect(await firstIdle([after(5, false), slow], 100)).toBe(slow)
})
