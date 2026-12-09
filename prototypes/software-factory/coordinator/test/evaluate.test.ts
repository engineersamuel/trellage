import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { factoryConfig } from "../src/config.ts"
import {
  agreeContract,
  contractMarkdown,
  contractProblems,
  evaluate,
  evaluationIsCurrent,
  evaluationMarkdown,
  evaluatorPermissions,
  falsifyContract,
  runnableCheck,
  lockedCount,
  parseContract,
  parseVerdicts,
} from "../src/evaluate.ts"
import { Factory, type SpawnSpec } from "../src/factory.ts"
import { planApprovalCheck, planSdlc, startEvaluation } from "../src/gates.ts"
import {
  artifact,
  contractFor,
  criteriaWithChecks,
  ensureFactoryDir,
  newSdlc,
  prBody,
  type ContractItem,
  type Sdlc,
} from "../src/sdlc.ts"
import { loadPrompt } from "../src/prompt.ts"
import { defaultSettings } from "../src/settings.ts"
import { buildGrade } from "../../shared/goal.ts"

test("the contract keeps one item per criterion in order and requires a reason for baseline passes", () => {
  const text = JSON.stringify([
    { id: "AC-2", problem: "two things", rewrite: "split" },
    { id: "AC-1", check: "curl -s :18080/health", expect: "200" },
    { id: "AC-3", check: "bun test old", expect: "1 pass", baseline: "pass" },
    {
      id: "AC-4",
      check: "bun test old",
      expect: "1 pass",
      baseline: "pass",
      baselineReason: "keep the existing API response stable",
    },
    { id: "AC-9", check: "x" },
    { id: "nope", check: "x" },
    "junk",
  ])
  expect(parseContract(text, 3)).toEqual([
    { id: "AC-1", check: "curl -s :18080/health", expect: "200" },
    { id: "AC-2", problem: "two things", rewrite: "split" },
    { id: "AC-3", check: "bun test old", expect: "1 pass" },
  ])
  expect(parseContract(text, 4)[3]).toMatchObject({
    id: "AC-4",
    baseline: "pass",
    baselineReason: "keep the existing API response stable",
  })
  expect(parseContract("not json", 2)).toEqual([])
})

test("a criterion with no valid verdict fails: the evaluator did not prove it", () => {
  const v = parseVerdicts(
    JSON.stringify([
      { id: "AC-1", verdict: "pass", command: "c", output: "o", note: "n" },
      { id: "AC-2", verdict: "maybe" },
    ]),
    2,
  )
  expect(v.map((x) => [x.id, x.verdict])).toEqual([
    ["AC-1", "pass"],
    ["AC-2", "fail"],
  ])
  expect(v[1]!.note).toBe("no verdict from the evaluator")
  expect(parseVerdicts("", 1)[0]!.verdict).toBe("fail")
})

test("locked goal criteria never go back to the sub-coordinator; others do", () => {
  const request = "…locked: use them as AC-1..AC-2 word for word in sdlc_plan…"
  expect(lockedCount(request)).toBe(2)
  expect(lockedCount("plain")).toBe(0)
  const items: ContractItem[] = [
    { id: "AC-1", problem: "vague", rewrite: "r1" },
    { id: "AC-3", problem: "vague", rewrite: "r3" },
  ]
  const p = contractProblems(items, 2)
  expect(p.open.map((x) => x.id)).toEqual(["AC-3"])
  expect(p.locked.map((x) => x.id)).toEqual(["AC-1"])
})

test("tasks and contract.md carry each criterion's agreed check", () => {
  const contract: ContractItem[] = [
    {
      id: "AC-1",
      check: "cargo test x",
      expect: "ok",
      baseline: "pass",
      baselineReason: "keep the public response format stable",
      falsification: { status: "skipped", note: "missing base" },
    },
  ]
  expect(criteriaWithChecks(["x works", "y works"], contract)).toBe(
    "AC-1: x works\n  check: cargo test x\n  expect: ok\n  baseline pass rationale: keep the public response format stable\n  base falsification skipped: missing base\nAC-2: y works",
  )
  expect(contractMarkdown(["x works"], contract)).toContain("- base falsification skipped: missing base")
  expect(contractMarkdown(["x works", "y works"], contract)).toContain("## AC-2: y works\n- no check agreed")
})

test("the evaluator may write only under its output folder, never change git state, and stays narrative-blind", () => {
  const gate = evaluatorPermissions("/state/w-1/evaluate")
  const ask = (r: object) => gate(r as never, {} as never) as { kind: string }
  expect(ask({ kind: "write", fileName: "/state/w-1/evaluate/verdicts.json" }).kind).not.toBe("reject")
  expect(ask({ kind: "write", fileName: "/repo/src/main.rs" }).kind).toBe("reject")
  expect(ask({ kind: "write", fileName: "/state/w-1/evaluate/../../x" }).kind).toBe("reject")
  for (const file of ["/repo/.factory/design.md", "/repo/.factory/pr.md", "/repo/.factory/evidence.md"])
    expect(ask({ kind: "read", fileName: file }).kind).toBe("reject")
  expect(ask({ kind: "read", fileName: "/repo/.factory/contract.md" }).kind).not.toBe("reject")
  for (const cmd of [
    "git commit -am x",
    "git -C /r stash",
    "cd /r && git checkout .",
    "git push origin x",
    "git log --oneline",
    "git show HEAD",
    "cat .factory/design.md",
    "head .factory/evidence.md",
  ])
    expect(ask({ kind: "shell", fullCommandText: cmd }).kind).toBe("reject")
  for (const cmd of ["cargo build", "git diff main", "curl -s :18080/v1/models"])
    expect(ask({ kind: "shell", fullCommandText: cmd }).kind).not.toBe("reject")
})

// ---------- orchestration with a fake factory ----------

const repo = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sf-eval-"))
  const git = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { stdio: "ignore" })
  git("init", "-q", "-b", "factory/x")
  git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "base")
  return dir
}

/** A fake factory whose evaluate workers write the verdicts `rounds[i]` gives (AC id → pass/fail). */
const fakeFactory = (rounds: Record<string, "pass" | "fail">[], contract?: unknown[]) => {
  const f = Object.create(Factory.prototype)
  const root = mkdtempSync(path.join(tmpdir(), "sf-eval-state-"))
  let evals = 0
  Object.assign(f, {
    root,
    workers: new Map(),
    securityReviews: new Map(),
    codeReviews: new Map(),
    evaluations: new Map(),
    sdlc: new Map(),
    stored: defaultSettings(),
    spawned: [] as SpawnSpec[],
    stopped: [] as string[],
    published: [] as { type: string; data: unknown }[],
  })
  f.publish = (_w: string, type: string, _a: null, _t: string, data: unknown) => f.published.push({ type, data })
  f.stop = async (id: string) => void f.stopped.push(id)
  f.spawn = async (spec: SpawnSpec) => {
    f.spawned.push(spec)
    const out = spec.id ? path.join(root, spec.id, "evaluate") : null
    if (spec.name === "evaluate" && out) {
      const r = rounds[evals++] ?? {}
      writeFileSync(
        path.join(out, "verdicts.json"),
        JSON.stringify(
          Object.entries(r).map(([id, verdict]) => ({
            id,
            verdict,
            command: "c",
            output: "o",
            note: `${verdict} note`,
          })),
        ),
      )
    }
    if (spec.name === "evaluate-contract" && out)
      writeFileSync(path.join(out, "contract.json"), JSON.stringify(contract ?? []))
    const id = spec.id ?? `w-${f.spawned.length}`
    return { id, status: "idle", lastError: null, waitIdle: async () => true }
  }
  return f as Factory & {
    spawned: SpawnSpec[]
    stopped: string[]
    published: { type: string; data: unknown }[]
  }
}

const sdlc = (over: Partial<Sdlc> = {}): Sdlc => ({
  ...newSdlc("sub-1", "t"),
  criteria: ["a works", "b works"],
  implementDoneAt: 1,
  verifyDoneAt: 2,
  implementerModel: "claude-sonnet-5.5",
  ...over,
})

test("the coordinator reruns agreed test commands and rejects a reported pass when zero tests execute", async () => {
  const workdir = repo()
  mkdirSync(path.join(workdir, "tests"))
  writeFileSync(
    path.join(workdir, "tests", "sample.test.ts"),
    'import { test, expect } from "bun:test"; test("sample", () => expect(1).toBe(1))\n',
  )
  const f = fakeFactory([{ "AC-1": "pass" }, { "AC-1": "pass" }])
  const criteria = ["the test exists"]
  const s = sdlc({
    criteria,
    contract: [{ id: "AC-1", check: "bun test -t missing", expect: "1 pass" }],
    contractState: { status: "done", criteria, round: 1, open: [], locked: [], final: true },
  })
  const e = await evaluate(f, { id: "sub-1", threadId: "t", workdir }, s, factoryConfig())
  expect(e.verdicts[0]).toMatchObject({
    verdict: "fail",
    command: "bun test -t missing",
    note: expect.stringContaining("coordinator check"),
  })
  expect(e.verdicts[0]!.output).toMatch(/0 tests|no tests/i)
})

test("a finished evaluation is current only for the same worktree and implementation timestamp", async () => {
  const workdir = repo()
  const f = fakeFactory([{ "AC-1": "pass" }])
  const s = sdlc({ criteria: ["a works"], implementDoneAt: 10, codeChangedAt: 10 })
  const e = await evaluate(f, { id: "sub-1", threadId: "t", workdir }, s, factoryConfig())
  expect(evaluationIsCurrent(e, workdir, 10)).toBe(true)
  // An evaluation made by other evaluator code (or before the code was recorded) is stale.
  expect(evaluationIsCurrent({ ...e, code: "other" }, workdir, 10)).toBe(false)
  expect(evaluationIsCurrent({ ...e, code: undefined }, workdir, 10)).toBe(false)
  expect(evaluationIsCurrent(e, workdir, 11)).toBe(false)
  writeFileSync(path.join(workdir, "new.ts"), "export const changed = true\n")
  expect(evaluationIsCurrent(e, workdir, 10)).toBe(false)
})

test("the base worktree is not falsified when the command cannot start", async () => {
  const workdir = repo()
  const base = execFileSync("git", ["-C", workdir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  const out = await falsifyContract(workdir, base, [{ id: "AC-1", check: "bun test x", expect: "1 pass" }], () => ({
    exitCode: 127,
    output: "bun: command not found",
  }))
  expect(out[0]).toMatchObject({
    check: "bun test x",
    falsification: { status: "skipped", note: expect.stringContaining("failed to start") },
  })
})

test("a base-falsified check cannot turn into a passing evaluation verdict", async () => {
  const workdir = repo()
  const f = fakeFactory([{ "AC-1": "pass" }, { "AC-1": "pass" }])
  const s = sdlc({
    criteria: ["a works"],
    contract: [
      {
        id: "AC-1",
        problem: "check already passes on base",
        rewrite: "write a discriminating check",
        rejectedCheck: "true",
        falsified: true,
      },
    ],
    contractState: { status: "done", criteria: ["a works"], round: 1, open: [], locked: [], final: true },
  })
  const e = await evaluate(f, { id: "sub-1", threadId: "t", workdir }, s, factoryConfig())
  expect(e.verdicts[0]!.verdict).toBe("fail")
  expect(e.verdicts[0]!.note).toContain("rejected contract check cannot prove")
})

test("a failed criterion gets one fix and verify round, then a new evaluation; a later fail ends it without blocking", async () => {
  const workdir = repo()
  const f = fakeFactory([
    { "AC-1": "pass", "AC-2": "fail" },
    { "AC-1": "pass", "AC-2": "pass" },
  ])
  const e = await evaluate(f, { id: "sub-1", threadId: "t", workdir }, sdlc(), factoryConfig())
  expect(f.spawned.map((s) => [s.name, s.step])).toEqual([
    ["evaluate", "evaluate"],
    ["evaluate-fix", "implement"],
    ["evaluate-verify", "verify"],
    ["evaluate", "evaluate"],
  ])
  // The evaluator is from another family than the implementer (claude), and gated; the fixer is not.
  expect(f.spawned[0]!.model).not.toMatch(/^claude/)
  expect(f.spawned[0]!.permissions).toBeDefined()
  expect(f.spawned[1]!.permissions).toBeUndefined()
  expect(f.spawned[1]!.task).toContain("AC-2: fail note")
  expect(e).toMatchObject({ status: "done", round: 2 })
  expect(e.verdicts.map((v) => v.verdict)).toEqual(["pass", "pass"])
  expect(readFileSync(e.file!.path, "utf8")).toContain("AC-2")

  const g = fakeFactory([{ "AC-1": "fail" }, { "AC-1": "fail" }])
  const still = await evaluate(g, { id: "sub-1", threadId: "t", workdir }, sdlc(), factoryConfig())
  expect(g.spawned.filter((s) => s.name === "evaluate")).toHaveLength(2)
  expect(still).toMatchObject({ status: "done", round: 2 })
  expect(still.verdicts.map((v) => v.verdict)).toEqual(["fail", "fail"])
  expect(evaluationMarkdown(still)).toContain("- [ ] AC-1: FAIL")
})

test("a ship request starts the evaluation once per implement, before the final security review", () => {
  const workdir = repo()
  ensureFactoryDir(workdir)
  writeFileSync(artifact(workdir, "evidence.md"), "AC-1: PASS\nAC-2: PASS\n")
  const f = fakeFactory([{ "AC-1": "pass", "AC-2": "pass" }])
  f.sdlc.set("sub-1", sdlc())
  const scope = { id: "sub-1", threadId: "t", workdir }
  expect(startEvaluation(f, scope)).toContain("independent evaluator started")
  expect(startEvaluation(f, scope)).toContain("is evaluating")
  const ev = [...f.evaluations.values()][0]!
  f.evaluations.set(ev.id, { ...ev, status: "done", at: 5 })
  expect(startEvaluation(f, scope)).toBeNull()
  // A later implement needs a new evaluation; one a restart stopped runs again.
  f.sdlc.set("sub-1", sdlc({ implementDoneAt: 9, verifyDoneAt: 10 }))
  expect(startEvaluation(f, scope)).toContain("independent evaluator started")
  for (const e of f.evaluations.values())
    f.evaluations.set(e.id, { ...e, status: "failed", error: "coordinator restarted", at: 20 })
  expect(startEvaluation(f, scope)).toContain("independent evaluator started")
  // Not before the floors: no verify after the last implement.
  const g = fakeFactory([])
  g.sdlc.set("sub-1", sdlc({ verifyDoneAt: 0 }))
  expect(startEvaluation(g, scope)).toBeNull()
})

test("the contract runs in the background; the plan approval waits for it and gets the open problems back", async () => {
  const workdir = repo()
  const contract = [
    { id: "AC-1", check: "cargo test a", expect: "ok" },
    { id: "AC-2", problem: "not observable", rewrite: "b returns 200" },
  ]
  let release = () => {}
  const gate = new Promise<void>((r) => (release = r))
  const slow: typeof agreeContract = async (...a) => (await gate, agreeContract(...a))
  const f = fakeFactory([], contract)
  const scope = { id: "sub-1", threadId: "t", workdir }
  const first = await planSdlc(f, scope, "req", ["a works", "b is nice"], "plan", slow)
  // sdlc_plan returned while the contract still runs; the plan approval must wait.
  expect(first.contractState).toMatchObject({ status: "running", round: 1, final: false })
  expect(planApprovalCheck(f, "sub-1").wait).toContain("still agreeing")
  release()
  await first.job
  expect(f.sdlc.get("sub-1")!.contractState).toMatchObject({ status: "done", round: 1 })
  expect(planApprovalCheck(f, "sub-1").wait).toContain("AC-2: not observable Suggested: b returns 200")
  expect(readFileSync(artifact(workdir, "contract.md"), "utf8")).toContain("check: `cargo test a`")
  // Round 2 is the last: open problems no longer block; they become notes for the approval summary.
  await (
    await planSdlc(f, scope, "req", ["a works", "b is nice"], "plan")
  ).job
  expect(planApprovalCheck(f, "sub-1")).toEqual({
    wait: null,
    notes: ["AC-2: not observable Suggested: b returns 200"],
  })
  const third = await planSdlc(f, scope, "req", ["a works", "b is nice"], "plan")
  expect(third.job).toBeUndefined()
  expect(f.spawned.filter((s) => s.name === "evaluate-contract")).toHaveLength(2)
  expect(contractFor(f.sdlc.get("sub-1")!)).toEqual([
    {
      id: "AC-1",
      check: "cargo test a",
      expect: "ok",
      falsification: { status: "skipped", note: "the goal has no base revision" },
    },
    { id: "AC-2", problem: "not observable", rewrite: "b returns 200" },
  ])
})

test("changed criteria drop the old contract, so an old check never tests a new AC", async () => {
  const workdir = repo()
  const f = fakeFactory([], [{ id: "AC-1", check: "old check", expect: "ok" }])
  const scope = { id: "sub-1", threadId: "t", workdir }
  for (let i = 0; i < 2; i++) await (await planSdlc(f, scope, "req", ["old"], "plan")).job
  expect(contractFor(f.sdlc.get("sub-1")!)).toHaveLength(1)
  // The round limit is used up; new criteria get no contract rather than the old one.
  const changed = await planSdlc(f, scope, "req", ["new"], "plan")
  expect(changed.job).toBeUndefined()
  expect(contractFor(changed)).toBeUndefined()
  expect(changed.contract).toBeUndefined()
  expect(existsSync(artifact(workdir, "contract.md"))).toBe(false)
  expect(criteriaWithChecks(changed.criteria, contractFor(changed))).toBe("AC-1: new")
  expect(planApprovalCheck(f, "sub-1")).toEqual({ wait: null, notes: [] })
})

test("a contract the sub-coordinator replaced with new criteria never lands", async () => {
  const workdir = repo()
  let release = () => {}
  const gate = new Promise<void>((r) => (release = r))
  const f = fakeFactory([], [{ id: "AC-1", check: "stale", expect: "ok" }])
  const slow: typeof agreeContract = async (...a) => (await gate, agreeContract(...a))
  const scope = { id: "sub-1", threadId: "t", workdir }
  const first = await planSdlc(f, scope, "req", ["one"], "plan", slow)
  await planSdlc(f, scope, "req", ["two"], "plan", async () => null)
  release()
  await first.job
  expect(f.sdlc.get("sub-1")!.contract).toBeUndefined()
  expect(f.sdlc.get("sub-1")!.contractState?.criteria).toEqual(["two"])
})

test("the PR body shows the evaluator's verdicts; a g2 grade uses them and counts disagreements", () => {
  const workdir = repo()
  ensureFactoryDir(workdir)
  writeFileSync(artifact(workdir, "evidence.md"), "AC-1: PASS\n")
  const body = prBody(
    sdlc({ criteria: ["a works"] }),
    workdir,
    "sum",
    "Independent evaluator (m), 1 round.\n- [ ] AC-1: FAIL — stub",
  )
  expect(body).toContain("## Independent evaluation\nIndependent evaluator (m)")

  const base = {
    at: 1,
    factoryCommit: "c",
    subject: { kind: "goal" as const, id: "g" },
    report: { status: "done", commit: "x" },
    benchmarks: null,
    evidence: [],
    quality: [],
    errors: [],
  }
  const run = { threadId: "t", pr: null }
  const g2 = buildGrade(run, {
    ...base,
    criteria: { "AC-1": "fail", "AC-2": "pass" },
    selfCriteria: { "AC-1": "pass", "AC-2": "pass" },
  })
  expect(g2).toMatchObject({ gradingVersion: "g2", status: "fail", disagreements: ["AC-1"] })
  expect(g2.key.endsWith("|g2")).toBe(true)
  const g1 = buildGrade(run, { ...base, criteria: { "AC-1": "pass" } })
  expect(g1.gradingVersion).toBe("g1")
  expect("disagreements" in g1).toBe(false)
})

test("the evaluator may let checks write git-ignored outputs and must not sandbox them", () => {
  const task = loadPrompt("tasks/evaluate", {
    contract: "AC-1: x works",
    checks: "- `bun test`",
    diff: "- a.ts +1 -0",
    out: "/tmp/out-dir",
    round: "1",
  })
  expect(task).toContain("git-ignored")
  expect(task).toContain("tracked files")
  expect(task).toContain("sandbox")
  expect(task).toContain("no PR or CI run")
  expect(task).toContain("/tmp/out-dir/verdicts.json")
})

test("the contract never relies on a PR or CI run that cannot exist at evaluation time", () => {
  const contract = loadPrompt("tasks/evaluate-contract", {
    request: "r",
    plan: "p",
    criteria: "AC-1: x works",
    locked: "",
    out: "/tmp/out-dir",
  })
  expect(contract).toContain("no PR or CI run")
})

test("vacuous verdicts (0 cases or 0-test runner output) fail even when marked pass", () => {
  const v = parseVerdicts(
    JSON.stringify([
      {
        id: "AC-1",
        verdict: "pass",
        cases: 0,
        command: "bun test -t foo",
        output: "ok",
        note: "done",
      },
      {
        id: "AC-2",
        verdict: "pass",
        command: "bun test -t nope",
        output: "0 pass\n0 fail\nRan 0 tests",
        note: "ok",
      },
      {
        id: "AC-3",
        verdict: "pass",
        command: "cargo test x",
        output: "running 0 tests\ntest result: ok. 0 passed; 0 failed",
        note: "ok",
      },
      {
        id: "AC-4",
        verdict: "pass",
        cases: 2,
        command: "bun test a",
        output: "2 pass\n0 fail",
        note: "real",
      },
    ]),
    4,
  )
  expect(v.map((x) => [x.id, x.verdict])).toEqual([
    ["AC-1", "fail"],
    ["AC-2", "fail"],
    ["AC-3", "fail"],
    ["AC-4", "pass"],
  ])
  expect(v[0]!.note).toContain("vacuous pass")
  expect(v[1]!.note).toContain("vacuous pass")
  expect(v[2]!.note).toContain("vacuous pass")
  const truncated = parseVerdicts(
    JSON.stringify([
      {
        id: "AC-1",
        verdict: "pass",
        command: "bun test -t missing",
        output: `${"x".repeat(2200)}\nRan 0 tests`,
        note: "done",
      },
    ]),
    1,
  )
  expect(truncated[0]!.verdict).toBe("fail")
})

test("pre-implementation falsification runs in isolated worktrees and records passed, skipped, and rejected checks", async () => {
  const workdir = repo()
  const base = execFileSync("git", ["-C", workdir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  const items: ContractItem[] = [
    { id: "AC-1", check: "bun test -t missing", expect: "ok" },
    { id: "AC-2", check: "bun test", expect: "all tests pass" },
    {
      id: "AC-3",
      check: "bun test existing",
      expect: "5 pass",
      baseline: "pass",
      baselineReason: "keep the current behavior stable",
    },
    { id: "AC-4", check: "bun test new-feature", expect: "ok" },
    { id: "AC-5", check: "node -e 'console.log(1)'", expect: "2" },
    { id: "AC-6", check: "git reset --hard", expect: "ok" },
    { id: "AC-7", check: `node -e 'console.log("${workdir}")'`, expect: "never matched" },
  ]
  const workdirs: string[] = []
  const commands: string[] = []
  const out = await falsifyContract(workdir, base, items, (cmd, baseWorkdir) => {
    workdirs.push(baseWorkdir)
    commands.push(cmd)
    if (cmd.includes("missing") || cmd.includes("empty")) return { exitCode: 0, output: "Ran 0 tests" }
    if (cmd === "bun test") return { exitCode: 0, output: "12 pass, 0 fail" }
    if (cmd.includes("existing")) return { exitCode: 0, output: "5 pass, 0 fail" }
    if (cmd.includes("new-feature")) return { exitCode: 1, output: "1 fail" }
    return { exitCode: 0, output: "1" }
  })
  expect("problem" in out[0]!).toBe(true)
  expect(out[0]).toMatchObject({ problem: expect.stringContaining("vacuous check on base"), falsified: true })
  expect("problem" in out[1]!).toBe(true)
  expect(out[1]).toMatchObject({ problem: expect.stringContaining("already passes on base"), falsified: true })
  expect(out[2]).toMatchObject({ check: "bun test existing", falsification: { status: "passed" } })
  expect(out[3]).toMatchObject({ check: "bun test new-feature", falsification: { status: "passed" } })
  expect(out[4]).toMatchObject({
    check: "node -e 'console.log(1)'",
    falsification: { status: "passed" },
  })
  expect(out[5]).toMatchObject({
    check: "git reset --hard",
    falsification: { status: "skipped", note: expect.stringContaining("not allowed") },
  })
  expect(commands.at(-1)).not.toContain(workdir)
  expect(commands.at(-1)).toContain(workdirs.at(-1)!)
  expect(workdirs.every((dir) => dir !== workdir && dir !== "/tmp")).toBe(true)
  expect(execFileSync("git", ["-C", workdir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(base)
})

test("agreeContract always falsifies at the base, even when the active worktree is dirty or ahead", async () => {
  const workdir = repo()
  const base = execFileSync("git", ["-C", workdir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim()
  const f = fakeFactory([], [{ id: "AC-1", check: "true", expect: "ok" }])
  writeFileSync(path.join(workdir, "untracked.txt"), "keep me")
  const onDirtyWorktree = await agreeContract(
    f,
    { id: "sub-1", threadId: "t", workdir, base },
    {
      request: "add x",
      plan: "p",
      criteria: ["x works"],
      c: factoryConfig(),
    },
  )
  expect(onDirtyWorktree).toHaveLength(1)
  expect("problem" in onDirtyWorktree![0]!).toBe(true)
  expect(readFileSync(path.join(workdir, "untracked.txt"), "utf8")).toBe("keep me")

  // The check still runs at the requested base after the active branch moves.
  execFileSync("git", [
    "-C",
    workdir,
    "-c",
    "user.email=a@b",
    "-c",
    "user.name=a",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "impl",
  ])
  const afterCommit = await agreeContract(
    f,
    { id: "sub-1", threadId: "t", workdir, base },
    {
      request: "add x",
      plan: "p",
      criteria: ["x works"],
      c: factoryConfig(),
    },
  )
  expect(afterCommit).toHaveLength(1)
  expect("problem" in afterCommit![0]!).toBe(true)
})

test("runnableCheck: a command runs as is; prose yields its one backtick command, else null", () => {
  const dir = tmpdir()
  expect(runnableCheck("cd . && bun test x", dir)).toBe("cd . && bun test x")
  expect(runnableCheck("CI=1 bun test x", dir)).toBe("CI=1 bun test x")
  // The defect seen in PR #401: prose around a command ran with sh -c and exited 2.
  const prose =
    "From the repository root run `cd . && bun test x`. Capture each command's exit status; if bun is missing, skip."
  expect(runnableCheck(prose, dir)).toBe("cd . && bun test x")
  expect(runnableCheck("Read progress.md and reconcile every loop against the diff.", dir)).toBeNull()
  expect(runnableCheck("Run `bun test a` then `bun test b`.", dir)).toBeNull()
})

test("a prose check with no single command is sent back, never counted as falsified on base", async () => {
  const workdir = repo()
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workdir, encoding: "utf8" }).trim()
  let ran = false
  const out = await falsifyContract(
    workdir,
    base,
    [{ id: "AC-1", check: "Read progress.md and confirm every loop is recorded.", expect: "all loops" }],
    () => {
      ran = true
      return { exitCode: 2, output: "" }
    },
  )
  expect(ran).toBe(false)
  expect(out[0]).toMatchObject({ id: "AC-1", falsified: true, problem: expect.stringContaining("prose") })
})
