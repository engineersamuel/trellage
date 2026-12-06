import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  captureFrozenFinding,
  formatArmTable,
  listArmEvalRuns,
  loadFrozenFindings,
  runArmEval,
  type ArmFixExecutor,
} from "../src/armEval.ts"
import { evaluatePrompt } from "../src/promptEval.ts"

const dirs: string[] = []
const tmpDir = (prefix = "sf-armeval-") => {
  const d = mkdtempSync(path.join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()

const initRepo = () => {
  const repo = tmpDir("sf-armeval-repo-")
  git(repo, "init")
  git(repo, "config", "user.email", "test@example.com")
  git(repo, "config", "user.name", "Test")
  writeFileSync(
    path.join(repo, "math.js"),
    "export const divide = (a, b) => a / b;\nexport const keepWrapper = (x) => x + 1;\n",
  )
  writeFileSync(
    path.join(repo, "check.mjs"),
    `import { divide, keepWrapper } from "./math.js";
if (keepWrapper(2) !== 3) process.exit(2);
if (divide(10, 0) !== null) process.exit(1);
`,
  )
  git(repo, "add", ".")
  git(repo, "commit", "-m", "initial")
  return { repo, sha: git(repo, "rev-parse", "HEAD") }
}

describe("frozen-finding fixture capture and arm-replay evaluation", () => {
  test("captures deduplicated fixtures and reports availability in evaluatePrompt", async () => {
    const state = tmpDir("sf-armeval-state-")
    const { repo, sha } = initRepo()

    const first = captureFrozenFinding(state, {
      workdir: repo,
      source: "code-review",
      severity: "high",
      expectedAction: "fix",
      finding: {
        id: "f-div0",
        title: "divide by zero returns Infinity",
        file: "math.js",
        detail: "Return null when b === 0",
      },
      testCmd: "node check.mjs",
      force: true,
    })
    expect(first).not.toBeNull()
    expect(first!.sourceSha).toBe(sha)
    expect(first!.snapshotBundle).toBe("snapshots/" + first!.id + ".bundle")

    // Duplicate capture at same commit + finding id is skipped.
    const dup = captureFrozenFinding(state, {
      workdir: repo,
      source: "code-review",
      severity: "high",
      expectedAction: "fix",
      finding: {
        id: "f-div0",
        title: "divide by zero returns Infinity",
        file: "math.js",
        detail: "Return null when b === 0",
      },
      force: true,
    })
    expect(dup).toBeNull()
    expect(loadFrozenFindings(state)).toHaveLength(1)

    const evalNotice = await evaluatePrompt(state, [], "tasks/review-fix", "old", "new")
    expect(evalNotice.kind).toBe("skipped")
    if (evalNotice.kind === "skipped") {
      expect(evalNotice.reason).toContain("1 frozen code-review fixture")
      expect(evalNotice.reason).toContain("sf eval run")
    }
  })

  test("replays multiple arms in isolated git worktrees, detects decline regressions, computes $/fixed-high, and cleans up", async () => {
    const state = tmpDir("sf-armeval-state-")
    const { repo } = initRepo()

    const fixFixture = captureFrozenFinding(state, {
      workdir: repo,
      source: "code-review",
      severity: "high",
      expectedAction: "fix",
      finding: {
        id: "f-div0",
        title: "divide by zero returns Infinity",
        file: "math.js",
        detail: "Return null when b === 0",
      },
      testCmd: "node check.mjs",
      force: true,
    })!

    const declineFixture = captureFrozenFinding(state, {
      workdir: repo,
      source: "code-review",
      severity: "medium",
      expectedAction: "decline",
      finding: {
        id: "f-wrapper",
        title: "Delete thin keepWrapper helper",
        file: "math.js",
        detail: "False positive: callers rely on keepWrapper",
      },
      testCmd: "node -e 'import(\"./math.js\").then(m => process.exit(m.keepWrapper(2) === 3 ? 0 : 1))'",
      force: true,
    })!

    const seenWorktrees: string[] = []
    const executor: ArmFixExecutor = async ({ arm, fixture, worktree }) => {
      seenWorktrees.push(worktree)
      if (arm.name === "disciplined-arm") {
        if (fixture.expectedAction === "decline") return { declined: true, usd: 0.05 }
        const file = path.join(worktree, "math.js")
        writeFileSync(
          file,
          readFileSync(file, "utf8").replace(
            "const divide = (a, b) => a / b;",
            "const divide = (a, b) => (b === 0 ? null : a / b);",
          ),
        )
        return { usd: 0.25 }
      }
      // Over-eager arm fixes the bug at higher cost AND mistakenly deletes the wrapper on the decline fixture!
      if (fixture.expectedAction === "decline") {
        unlinkSync(path.join(worktree, "math.js"))
        return { usd: 0.4 }
      }
      const file = path.join(worktree, "math.js")
      writeFileSync(
        file,
        readFileSync(file, "utf8").replace(
          "const divide = (a, b) => a / b;",
          "const divide = (a, b) => (b === 0 ? null : a / b);",
        ),
      )
      return { usd: 0.75 }
    }

    const run = await runArmEval({
      root: state,
      arms: [
        { name: "disciplined-arm", model: "model-a" },
        { name: "overeager-arm", model: "model-b" },
      ],
      fixtures: [fixFixture, declineFixture],
      executor,
    })

    expect(run.summaries).toHaveLength(2)
    const disciplined = run.summaries.find((s) => s.armName === "disciplined-arm")!
    const overeager = run.summaries.find((s) => s.armName === "overeager-arm")!

    expect(disciplined.highFixed).toBe(1)
    expect(disciplined.highTotal).toBe(1)
    expect(disciplined.declineAgreement).toBe(1)
    expect(disciplined.declineTotal).toBe(1)
    expect(disciplined.regressions).toBe(0)
    expect(disciplined.totalUsd).toBeCloseTo(0.3, 6)
    expect(disciplined.usdPerFixedHigh).toBeCloseTo(0.3, 6)

    expect(overeager.highFixed).toBe(1)
    expect(overeager.declineAgreement).toBe(0)
    expect(overeager.regressions).toBe(1)
    expect(overeager.usdPerFixedHigh).toBeCloseTo(1.15, 6)
    expect(disciplined.declineAgreementRate).toBe(1)

    // Throwaway worktrees must all be cleaned up and original repo left clean.
    for (const wt of seenWorktrees) expect(existsSync(wt)).toBe(false)
    expect(git(repo, "status", "--porcelain")).toBe("")
    expect(git(repo, "worktree", "list")).not.toContain("sf-arm-eval-")

    // Run history persisted and table renders cleanly.
    expect(listArmEvalRuns(state)).toHaveLength(1)
    const table = formatArmTable(run.summaries)
    expect(table).toContain("disciplined-arm")
    expect(table).toContain("Decline / scorer agreement")
    expect(table).toContain("$0.300")
    expect(table).toContain("$1.150")
  })

  test("freezes dirty and untracked files, survives source cleanup, and marks missing evidence unavailable", async () => {
    const state = tmpDir("sf-armeval-state-")
    const { repo } = initRepo()
    writeFileSync(path.join(repo, "math.js"), "export const divide = (a, b) => b === 0 ? null : a / b;\n")
    writeFileSync(path.join(repo, "new-file.txt"), "reviewed untracked content\n")
    const fixture = captureFrozenFinding(state, {
      workdir: repo,
      source: "evaluate",
      severity: "high",
      expectedAction: "fix",
      finding: {
        id: "dirty",
        title: "Test reviewed content",
        file: "math.js",
        detail: "Check snapshot.",
      },
      force: true,
    })!
    const originalRepo = fixture.repo
    rmSync(originalRepo, { recursive: true, force: true })

    const run = await runArmEval({
      root: state,
      arms: [{ name: "unverified-arm" }],
      fixtures: [fixture],
      executor: async ({ worktree }) => {
        expect(readFileSync(path.join(worktree, "math.js"), "utf8")).toContain("b === 0")
        expect(readFileSync(path.join(worktree, "new-file.txt"), "utf8")).toBe("reviewed untracked content\n")
        writeFileSync(path.join(worktree, "math.js"), "changed without a test\n")
        return {}
      },
    })

    expect(run.outcomes[0]?.testStatus).toBe("unavailable")
    expect(run.outcomes[0]?.correct).toBe(false)
    expect(run.outcomes[0]?.note).toBe("test evidence unavailable")
    expect(run.summaries[0]?.totalUsd).toBeNull()
    expect(run.summaries[0]?.usdPerFixedHigh).toBeNull()
  })

  test("does not score an edit as fixed when the arm declines it", async () => {
    const state = tmpDir("sf-armeval-state-")
    const { repo } = initRepo()
    const fixture = captureFrozenFinding(state, {
      workdir: repo,
      source: "code-review",
      severity: "high",
      expectedAction: "fix",
      finding: {
        id: "declined",
        title: "Check decline signal",
        file: "math.js",
        detail: "Fix required.",
      },
      testCmd: "node check.mjs",
      force: true,
    })!
    const run = await runArmEval({
      root: state,
      arms: [{ name: "conflicted-arm" }],
      fixtures: [fixture],
      executor: async ({ worktree }) => {
        writeFileSync(
          path.join(worktree, "math.js"),
          readFileSync(path.join(worktree, "math.js"), "utf8") + "// edit\n",
        )
        return { declined: true, usd: 0.1 }
      },
    })
    expect(run.outcomes[0]?.actionTaken).toBe("declined")
    expect(run.outcomes[0]?.correct).toBe(false)
  })
})
