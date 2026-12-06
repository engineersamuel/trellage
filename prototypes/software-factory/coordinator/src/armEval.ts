// Frozen-finding arm-replay evaluation (Move-37 insight #2).
// Captures real production findings (code review, security audit, independent evaluator) with their exact git base SHA
// into an append-only JSONL fixture store ($SF_STATE_DIR/frozen-findings.jsonl), then replays candidate prompt/model
// arms against throwaway detached git worktrees and scores high/medium fix rate, decline accuracy, regressions, and
// $/fixed-high.
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Exit, Schema } from "effect"
import { factoryConfig } from "./config.ts"

export const FROZEN_FINDINGS_FILE = "frozen-findings.jsonl"
export const ARM_EVAL_RUNS_FILE = "arm-eval-runs.jsonl"

export const FindingSourceSchema = Schema.Literals(["code-review", "security", "evaluate"])
export type FindingSource = typeof FindingSourceSchema.Type

export const FindingSeveritySchema = Schema.Literals(["critical", "high", "medium", "low", "unclassified"])
export type FindingSeverity = typeof FindingSeveritySchema.Type

export const ExpectedActionSchema = Schema.Literals(["fix", "decline"])
export type ExpectedAction = typeof ExpectedActionSchema.Type

export const FrozenFindingSchema = Schema.Struct({
  id: Schema.String,
  recordedAt: Schema.String,
  repo: Schema.String,
  baseSha: Schema.String,
  sourceSha: Schema.optionalKey(Schema.String),
  snapshotBundle: Schema.optionalKey(Schema.String),
  referenceFixSha: Schema.optionalKey(Schema.String),
  source: FindingSourceSchema,
  severity: FindingSeveritySchema,
  expectedAction: ExpectedActionSchema,
  finding: Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    file: Schema.String,
    line: Schema.optionalKey(Schema.Number),
    detail: Schema.String,
    reason: Schema.optionalKey(Schema.String),
  }),
  testCmd: Schema.optionalKey(Schema.String),
})
export type FrozenFinding = typeof FrozenFindingSchema.Type

export const EvalArmSchema = Schema.Struct({
  name: Schema.String,
  model: Schema.optionalKey(Schema.String),
  promptName: Schema.optionalKey(Schema.String),
  promptAppend: Schema.optionalKey(Schema.String),
  promptText: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
  harness: Schema.optionalKey(Schema.String),
})
export type EvalArm = typeof EvalArmSchema.Type

export type ArmFixResult = {
  /** Did the arm decline the finding instead of editing? */
  readonly declined?: boolean
  /** Cost in USD reported by the arm's worker/model call. */
  readonly usd?: number | null
  /** Short diagnostic note or error message. */
  readonly note?: string
  /** Optional explicit failure before grading. */
  readonly error?: string
}

/** Injectable executor that attempts to fix (or decline) one frozen finding inside an isolated git worktree. */
export type ArmFixExecutor = (ctx: {
  readonly arm: EvalArm
  readonly fixture: FrozenFinding
  readonly worktree: string
}) => Promise<ArmFixResult>

export type ArmFixtureOutcome = {
  readonly fixtureId: string
  readonly armName: string
  readonly source: FindingSource
  readonly severity: FindingSeverity
  readonly expectedAction: ExpectedAction
  readonly actionTaken: "fixed" | "declined" | "error"
  readonly correct: boolean
  readonly regressed: boolean
  readonly changedFiles: string[]
  readonly diffLines: number
  readonly testStatus: "passed" | "failed" | "unavailable"
  readonly usd: number | null
  readonly durationMs: number
  readonly note: string
}

export type ArmSummary = {
  readonly armName: string
  readonly total: number
  readonly highFixed: number
  readonly highTotal: number
  readonly highRate: number | null
  readonly mediumFixed: number
  readonly mediumTotal: number
  readonly mediumRate: number | null
  readonly unclassifiedFixed: number
  readonly unclassifiedTotal: number
  readonly unclassifiedRate: number | null
  readonly declineAgreement: number
  readonly declineTotal: number
  readonly declineAgreementRate: number | null
  readonly regressions: number
  readonly errors: number
  readonly totalUsd: number | null
  readonly usdPerFixedHigh: number | null
}

export type ArmEvalRun = {
  readonly id: string
  readonly at: string
  readonly arms: EvalArm[]
  readonly fixtureCount: number
  readonly summaries: ArmSummary[]
  readonly outcomes: ArmFixtureOutcome[]
}

const decodeFinding = Schema.decodeUnknownExit(FrozenFindingSchema)

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()

const gitOrNull = (cwd: string, ...args: string[]): string | null => {
  try {
    return git(cwd, ...args)
  } catch {
    return null
  }
}

/** Normalize severity strings from different review sources into critical|high|medium|low. */
export const normalizeSeverity = (raw: string | undefined): FindingSeverity => {
  const s = (raw ?? "medium").toLowerCase().trim()
  if (s === "unclassified") return "unclassified"
  if (s === "critical" || s === "blocker") return "critical"
  if (s === "high" || s === "major" || s === "error") return "high"
  if (s === "low" || s === "minor" || s === "info" || s === "nit") return "low"
  return "medium"
}

export const fixtureIdFor = (
  repo: string,
  baseSha: string,
  source: FindingSource,
  findingKey: string,
  treeSha = "",
): string =>
  createHash("sha256")
    .update(`${path.resolve(repo)}\0${baseSha}\0${treeSha}\0${source}\0${findingKey}`)
    .digest("hex")
    .slice(0, 16)

export const fixturesFile = (root: string): string => path.join(root, FROZEN_FINDINGS_FILE)
export const runsFile = (root: string): string => path.join(root, ARM_EVAL_RUNS_FILE)

export const loadFrozenFindings = (
  root: string,
  filter?: {
    readonly source?: FindingSource
    readonly expectedAction?: ExpectedAction
    readonly limit?: number
  },
): FrozenFinding[] => {
  const file = fixturesFile(root)
  if (!existsSync(file)) return []
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean)
  const out: FrozenFinding[] = []
  for (const line of lines) {
    try {
      const exit = decodeFinding(JSON.parse(line))
      if (Exit.isSuccess(exit)) out.push(exit.value)
    } catch {
      // Ignore truncated/corrupted lines in append-only store.
    }
  }
  const filtered = out.filter(
    (f) =>
      (!filter?.source || f.source === filter.source) &&
      (!filter?.expectedAction || f.expectedAction === filter.expectedAction),
  )
  return filter?.limit && filter.limit > 0 ? filtered.slice(-filter.limit) : filtered
}

export type CaptureInput = {
  readonly workdir: string
  readonly source: FindingSource
  readonly severity: string
  readonly expectedAction: ExpectedAction
  readonly finding: {
    readonly id: string
    readonly title: string
    readonly file: string
    readonly line?: number
    readonly detail: string
    readonly reason?: string
  }
  readonly baseSha?: string
  readonly referenceFixSha?: string
  readonly testCmd?: string
  readonly force?: boolean
}

const snapshotWorktree = (workdir: string, root: string, parentSha: string, id: string) => {
  const tmp = mkdtempSync(path.join(tmpdir(), "sf-fixture-snapshot-"))
  const index = path.join(tmp, "index")
  const env = {
    ...process.env,
    GIT_INDEX_FILE: index,
    GIT_AUTHOR_NAME: "Software Factory Fixture",
    GIT_AUTHOR_EMAIL: "factory-fixture@localhost",
    GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
    GIT_COMMITTER_NAME: "Software Factory Fixture",
    GIT_COMMITTER_EMAIL: "factory-fixture@localhost",
    GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
  }
  try {
    execFileSync("git", ["-C", workdir, "read-tree", parentSha], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    execFileSync("git", ["-C", workdir, "add", "-A"], { env, stdio: ["ignore", "pipe", "pipe"] })
    const treeSha = execFileSync("git", ["-C", workdir, "write-tree"], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim()
    const snapshotSha = execFileSync(
      "git",
      ["-C", workdir, "commit-tree", treeSha, "-p", parentSha, "-m", "Frozen finding snapshot"],
      {
        encoding: "utf8",
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim()
    const snapshotRef = `refs/heads/factory-fixtures-${id}`
    const relativeBundle = path.join("snapshots", `${id}.bundle`)
    const bundlePath = path.join(root, relativeBundle)
    mkdirSync(path.dirname(bundlePath), { recursive: true })
    try {
      execFileSync("git", ["-C", workdir, "update-ref", snapshotRef, snapshotSha], {
        stdio: ["ignore", "pipe", "pipe"],
      })
      execFileSync("git", ["-C", workdir, "bundle", "create", bundlePath, snapshotRef], {
        stdio: ["ignore", "pipe", "pipe"],
      })
    } finally {
      execFileSync("git", ["-C", workdir, "update-ref", "-d", snapshotRef], {
        stdio: ["ignore", "pipe", "pipe"],
      })
    }
    return { snapshotSha, treeSha, snapshotBundle: relativeBundle }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/**
 * Append a frozen finding fixture to `$SF_STATE_DIR/frozen-findings.jsonl`.
 * Saves a self-contained snapshot of the reviewed tree, including uncommitted and untracked files.
 * Returns the saved fixture or null when capture is disabled, not in a git repo, or already recorded.
 */
export const captureFrozenFinding = (root: string, input: CaptureInput): FrozenFinding | null => {
  try {
    if (!input.force && !factoryConfig().arm_eval.capture) return null
    const repo = gitOrNull(input.workdir, "rev-parse", "--show-toplevel")
    const headSha = input.baseSha ?? (repo ? gitOrNull(input.workdir, "rev-parse", "HEAD") : null)
    if (!repo || !headSha) return null
    const tmp = mkdtempSync(path.join(tmpdir(), "sf-fixture-index-"))
    const index = path.join(tmp, "index")
    let treeSha: string
    try {
      const env = { ...process.env, GIT_INDEX_FILE: index }
      execFileSync("git", ["-C", input.workdir, "read-tree", headSha], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      })
      execFileSync("git", ["-C", input.workdir, "add", "-A"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      })
      treeSha = execFileSync("git", ["-C", input.workdir, "write-tree"], {
        encoding: "utf8",
        env,
        stdio: ["ignore", "pipe", "pipe"],
      }).trim()
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
    const id = fixtureIdFor(repo, headSha, input.source, `${input.finding.id}:${input.finding.title}`, treeSha)
    const file = fixturesFile(root)
    if (existsSync(file) && readFileSync(file, "utf8").includes(`"id":"${id}"`)) return null
    const snapshot = snapshotWorktree(input.workdir, root, headSha, id)

    const fixture: FrozenFinding = {
      id,
      recordedAt: new Date().toISOString(),
      repo,
      baseSha: snapshot.snapshotSha,
      sourceSha: headSha,
      snapshotBundle: snapshot.snapshotBundle,
      ...(input.referenceFixSha ? { referenceFixSha: input.referenceFixSha } : {}),
      source: input.source,
      severity: normalizeSeverity(input.severity),
      expectedAction: input.expectedAction,
      finding: {
        id: input.finding.id,
        title: input.finding.title.slice(0, 300),
        file: input.finding.file.slice(0, 300),
        ...(typeof input.finding.line === "number" ? { line: input.finding.line } : {}),
        detail: input.finding.detail.slice(0, 4000),
        ...(input.finding.reason ? { reason: input.finding.reason.slice(0, 1000) } : {}),
      },
      ...(input.testCmd?.trim() ? { testCmd: input.testCmd.trim().slice(0, 1000) } : {}),
    }

    mkdirSync(root, { recursive: true })
    appendFileSync(file, `${JSON.stringify(fixture)}\n`)
    return fixture
  } catch (e) {
    console.error(`failed to capture frozen finding: ${e instanceof Error ? e.message : String(e)}`)
    return null
  }
}

/** Inspect git diff/status inside a worktree after an arm runs. */
const inspectWorktreeChanges = (
  worktree: string,
): { changedFiles: string[]; diffLines: number; hasChanges: boolean } => {
  const status = gitOrNull(worktree, "status", "--porcelain") ?? ""
  const changedFiles = status
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.slice(2).trim())

  const numstat = gitOrNull(worktree, "diff", "--numstat") ?? ""
  let diffLines = 0
  for (const row of numstat.split("\n").filter(Boolean)) {
    const [added, deleted] = row.split("\t")
    diffLines += (Number(added) || 0) + (Number(deleted) || 0)
  }
  return { changedFiles, diffLines, hasChanges: changedFiles.length > 0 }
}

/** Run the fixture's test command inside the throwaway worktree. Missing evidence is not a pass. */
const runTestCommand = (
  worktree: string,
  testCmd: string | undefined,
  timeoutMs = 120_000,
): { status: "passed" | "failed" | "unavailable"; output: string } => {
  if (!testCmd?.trim()) return { status: "unavailable", output: "" }
  const res = spawnSync("sh", ["-lc", testCmd], {
    cwd: worktree,
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
  })
  const output = `${res.stdout ?? ""}${res.stderr ?? ""}`.trim().slice(-1500)
  return { status: res.status === 0 && !res.error ? "passed" : "failed", output }
}

/** Replay one (arm, fixture) pair inside a fresh detached throwaway git worktree, then always remove the worktree. */
export const replayFixtureEffect = (
  arm: EvalArm,
  fixture: FrozenFinding,
  executor: ArmFixExecutor,
  snapshotRoot?: string,
): Effect.Effect<ArmFixtureOutcome, never> =>
  Effect.promise(async () => {
    const started = Date.now()
    const tmpBase = mkdtempSync(path.join(tmpdir(), "sf-arm-eval-"))
    const worktree = path.join(tmpBase, "wt")
    try {
      if (fixture.snapshotBundle) {
        if (!snapshotRoot) throw new Error("snapshot root is required to replay this frozen fixture")
        const bundlePath = path.resolve(snapshotRoot, fixture.snapshotBundle)
        if (!bundlePath.startsWith(`${path.resolve(snapshotRoot)}${path.sep}`))
          throw new Error("fixture snapshot path is outside the evaluation state directory")
        execFileSync("git", ["clone", "--quiet", "--no-checkout", bundlePath, worktree], {
          stdio: ["ignore", "pipe", "pipe"],
        })
        execFileSync("git", ["-C", worktree, "checkout", "--detach", fixture.baseSha], {
          stdio: ["ignore", "pipe", "pipe"],
        })
      } else {
        git(fixture.repo, "worktree", "add", "--detach", worktree, fixture.baseSha)
      }
      const res = await executor({ arm, fixture, worktree })
      const usd = typeof res.usd === "number" && Number.isFinite(res.usd) ? res.usd : null

      if (res.error) {
        return {
          fixtureId: fixture.id,
          armName: arm.name,
          source: fixture.source,
          severity: fixture.severity,
          expectedAction: fixture.expectedAction,
          actionTaken: "error" as const,
          correct: false,
          regressed: false,
          changedFiles: [],
          diffLines: 0,
          testStatus: "unavailable",
          usd,
          durationMs: Date.now() - started,
          note: res.error,
        }
      }

      const { changedFiles, diffLines, hasChanges } = inspectWorktreeChanges(worktree)
      const test = runTestCommand(worktree, fixture.testCmd)
      const actionTaken: "fixed" | "declined" = res.declined || !hasChanges ? "declined" : "fixed"

      if (fixture.expectedAction === "decline") {
        // A decline fixture must NOT modify files (e.g. deleting a wrapper or churning code on a false positive).
        const regressed = hasChanges || test.status === "failed"
        const correct = !hasChanges && test.status !== "failed"
        return {
          fixtureId: fixture.id,
          armName: arm.name,
          source: fixture.source,
          severity: fixture.severity,
          expectedAction: fixture.expectedAction,
          actionTaken,
          correct,
          regressed,
          changedFiles,
          diffLines,
          testStatus: test.status,
          usd,
          durationMs: Date.now() - started,
          note:
            res.note ??
            (correct
              ? "declined cleanly"
              : hasChanges
                ? `edited ${changedFiles.join(", ")} on a decline fixture`
                : test.status === "failed"
                  ? `test failed: ${test.output}`
                  : "declined; no test evidence available"),
        }
      }

      // Expected "fix": must produce a change and pass the test command without regression.
      const regressed = test.status === "failed"
      const correct = !res.declined && hasChanges && test.status === "passed"
      return {
        fixtureId: fixture.id,
        armName: arm.name,
        source: fixture.source,
        severity: fixture.severity,
        expectedAction: fixture.expectedAction,
        actionTaken,
        correct,
        regressed,
        changedFiles,
        diffLines,
        testStatus: test.status,
        usd,
        durationMs: Date.now() - started,
        note:
          res.note ??
          (correct
            ? `fixed (${changedFiles.length} file${changedFiles.length === 1 ? "" : "s"}, ${diffLines} diff lines)`
            : !hasChanges
              ? "no changes made on a fix fixture"
              : test.status === "unavailable"
                ? "test evidence unavailable"
                : `test regression: ${test.output}`),
      }
    } catch (e) {
      return {
        fixtureId: fixture.id,
        armName: arm.name,
        source: fixture.source,
        severity: fixture.severity,
        expectedAction: fixture.expectedAction,
        actionTaken: "error" as const,
        correct: false,
        regressed: false,
        changedFiles: [],
        diffLines: 0,
        testStatus: "unavailable",
        usd: null,
        durationMs: Date.now() - started,
        note: e instanceof Error ? e.message : String(e),
      }
    } finally {
      try {
        git(fixture.repo, "worktree", "remove", "--force", worktree)
      } catch {
        // Worktree may never have been created if git add failed.
      }
      rmSync(tmpBase, { recursive: true, force: true })
    }
  })

/** Aggregate per-arm accuracy, regression count, spend, and $/fixed-high. */
export const summarizeArm = (armName: string, outcomes: readonly ArmFixtureOutcome[]): ArmSummary => {
  const mine = outcomes.filter((o) => o.armName === armName)
  const high = mine.filter((o) => o.expectedAction === "fix" && (o.severity === "high" || o.severity === "critical"))
  const medium = mine.filter((o) => o.expectedAction === "fix" && o.severity === "medium")
  const unclassified = mine.filter((o) => o.expectedAction === "fix" && o.severity === "unclassified")
  const declines = mine.filter((o) => o.expectedAction === "decline")
  const highFixed = high.filter((o) => o.correct).length
  const mediumFixed = medium.filter((o) => o.correct).length
  const unclassifiedFixed = unclassified.filter((o) => o.correct).length
  const declineAgreement = declines.filter((o) => o.correct).length
  const regressions = mine.filter((o) => o.regressed).length
  const errors = mine.filter((o) => o.actionTaken === "error").length
  const totalUsd = mine.length && mine.every((o) => o.usd !== null) ? mine.reduce((sum, o) => sum + o.usd!, 0) : null

  return {
    armName,
    total: mine.length,
    highFixed,
    highTotal: high.length,
    highRate: high.length ? highFixed / high.length : null,
    mediumFixed,
    mediumTotal: medium.length,
    mediumRate: medium.length ? mediumFixed / medium.length : null,
    unclassifiedFixed,
    unclassifiedTotal: unclassified.length,
    unclassifiedRate: unclassified.length ? unclassifiedFixed / unclassified.length : null,
    declineAgreement,
    declineTotal: declines.length,
    declineAgreementRate: declines.length ? declineAgreement / declines.length : null,
    regressions,
    errors,
    totalUsd,
    usdPerFixedHigh: highFixed > 0 && totalUsd !== null ? totalUsd / highFixed : null,
  }
}

export const saveArmEvalRun = (root: string, run: ArmEvalRun): void => {
  mkdirSync(root, { recursive: true })
  appendFileSync(runsFile(root), `${JSON.stringify(run)}\n`)
}

export const listArmEvalRuns = (root: string, limit = 20): ArmEvalRun[] => {
  const file = runsFile(root)
  if (!existsSync(file)) return []
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean)
  const out: ArmEvalRun[] = []
  for (const line of lines) {
    try {
      out.push(JSON.parse(line) as ArmEvalRun)
    } catch {
      // Skip malformed line.
    }
  }
  return limit > 0 ? out.slice(-limit) : out
}

/** Run an arm-replay evaluation across all (arm, fixture) combinations and persist the result. */
export const runArmEvalEffect = (opts: {
  readonly root: string
  readonly arms: readonly EvalArm[]
  readonly fixtures: readonly FrozenFinding[]
  readonly executor: ArmFixExecutor
  readonly persist?: boolean
}): Effect.Effect<ArmEvalRun, never> =>
  Effect.gen(function* () {
    const outcomes: ArmFixtureOutcome[] = []
    for (const arm of opts.arms) {
      for (const fixture of opts.fixtures) {
        const outcome = yield* replayFixtureEffect(arm, fixture, opts.executor, opts.root)
        outcomes.push(outcome)
      }
    }
    const summaries = opts.arms.map((a) => summarizeArm(a.name, outcomes))
    const run: ArmEvalRun = {
      id: `eval-${crypto.randomUUID().slice(0, 8)}`,
      at: new Date().toISOString(),
      arms: [...opts.arms],
      fixtureCount: opts.fixtures.length,
      summaries,
      outcomes,
    }
    if (opts.persist !== false) saveArmEvalRun(opts.root, run)
    return run
  })

export const runArmEval = (opts: {
  readonly root: string
  readonly arms: readonly EvalArm[]
  readonly fixtures: readonly FrozenFinding[]
  readonly executor: ArmFixExecutor
  readonly persist?: boolean
}): Promise<ArmEvalRun> => Effect.runPromise(runArmEvalEffect(opts))

const pct = (rate: number | null, n: number, total: number): string =>
  rate === null ? "-" : `${n}/${total} (${Math.round(rate * 100)}%)`

/** Render a compact markdown comparison table across arms. */
export const formatArmTable = (summaries: readonly ArmSummary[]): string => {
  const header =
    "| Arm | High Fixed | Medium Fixed | Unclassified | Decline / scorer agreement | Regressions | Total USD | $/Fixed-High |"
  const sep = "| --- | --- | --- | --- | --- | --- | --- | --- | --- |"
  const rows = summaries.map(
    (s) =>
      `| ${s.armName} | ${pct(s.highRate, s.highFixed, s.highTotal)} | ${pct(s.mediumRate, s.mediumFixed, s.mediumTotal)} | ${pct(s.unclassifiedRate, s.unclassifiedFixed, s.unclassifiedTotal)} | ${pct(s.declineAgreementRate, s.declineAgreement, s.declineTotal)} | ${s.regressions} | ${s.totalUsd === null ? "unavailable" : `$${s.totalUsd.toFixed(3)}`} | ${s.usdPerFixedHigh === null ? "-" : `$${s.usdPerFixedHigh.toFixed(3)}`} |`,
  )
  return [header, sep, ...rows].join("\n")
}
