// Independent acceptance evaluator (docs/adr/0006-factory-acceptance-evaluator.md). A worker from a model family
// other than the builder's, in a fresh context:
// 1. Contract, at sdlc_plan: one check and expected output per criterion, or a problem and a testable rewrite.
// 2. Evaluation, when the sub-coordinator first asks to ship: it runs every check itself and writes verdicts outside
//    the worktree. A failed criterion gets a fix and a verify worker, then a new evaluation, at most
//    [evaluate].max_rounds evaluations. It never blocks shipping: the verdicts go to the PR body and the grade (g2).
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { approveAll, type PermissionHandler } from "@github/copilot-sdk"
import type { FactoryConfig } from "./config.ts"
import { now, type Auth, type Factory, type GateGroup, type Worker } from "./factory.ts"
import { forbiddenCommand } from "./guard.ts"
import { awaitGateWorker } from "./gateWorker.ts"
import { captureFrozenFinding } from "./armEval.ts"
import { loadPrompt } from "./prompt.ts"
import { familyOf, geminiReachable, reviewModelFor, reviewerRoute } from "./review.ts"
import { workersCostUsd, yieldOf } from "./yield.ts"
import {
  contractFor,
  criteriaWithChecks,
  diffFiles,
  implementAddendum,
  isVacuousOutput,
  verifyAddendum,
  type ContractItem,
  type ContractProblem,
  type Sdlc,
} from "./sdlc.ts"
import type { Scope } from "./tools.ts"

export type AcVerdict = {
  id: string
  verdict: "pass" | "fail"
  command: string
  output: string
  note: string
  cases?: number
}
export type EvaluationStatus = "evaluating" | "fixing" | "verifying" | "done" | "failed"
export type Evaluation = {
  id: string
  scopeId: string
  threadId: string | null
  workdir: string
  status: EvaluationStatus
  /** Evaluation round, from 1. */
  round: number
  model: string
  /** Verdicts of the last finished evaluation round. */
  verdicts: AcVerdict[]
  /** The verdicts file outside the worktree, with its sha256, for the grade's evidence. */
  file?: { path: string; sha256: string }
  /** Worker the evaluation waits on; review and resume code treat it as the gate's. */
  workerId?: string
  workerIds: string[]
  /** Worktree identity and implementation timestamp captured before the last evaluator round. */
  checkedWorktree?: string | null
  checkedCodeChangedAt?: number
  /** Things the human should know (the evaluator changed files, a check had no verdict). */
  notes: string[]
  /** Every failed verdict of every round, kept so later fix rounds see what already failed. */
  failures?: { round: number; id: string; note: string }[]
  /** EVALUATOR_CODE when the evaluation started; a different (or missing) value makes a done evaluation stale. */
  code?: string
  error?: string
  at: number
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "")
const parseArray = (text: string): unknown[] => {
  try {
    const v = JSON.parse(text)
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

/** contract.json: one item per criterion AC-1..AC-n; a missing or malformed item gets no check. */
export const parseContract = (text: string, n: number): ContractItem[] => {
  const byId = new Map<string, ContractItem>()
  for (const r of parseArray(text)) {
    const o = (r ?? {}) as Record<string, unknown>
    const id = str(o.id)
    if (!/^AC-\d+$/.test(id)) continue
    if (str(o.check)) {
      const baselineReason = str(o.baselineReason)
      const baseline = o.baseline === "pass" && baselineReason.length >= 20 ? "pass" : undefined
      byId.set(id, {
        id,
        check: str(o.check),
        expect: str(o.expect),
        ...(baseline ? { baseline } : {}),
        ...(baseline ? { baselineReason } : {}),
      })
    } else if (str(o.problem)) byId.set(id, { id, problem: str(o.problem), rewrite: str(o.rewrite) })
  }
  return Array.from({ length: n }, (_, i) => `AC-${i + 1}`).flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []))
}

/** verdicts.json for criteria AC-1..AC-n. Missing, invalid, or vacuous (0-case) verdicts fail. */
export const parseVerdicts = (text: string, n: number): AcVerdict[] => {
  const byId = new Map<string, AcVerdict>()
  for (const r of parseArray(text)) {
    const o = (r ?? {}) as Record<string, unknown>
    const id = str(o.id)
    if (!/^AC-\d+$/.test(id) || (o.verdict !== "pass" && o.verdict !== "fail")) continue
    const rawOutput = str(o.output)
    const output = rawOutput.slice(-2000)
    const cases = typeof o.cases === "number" && Number.isFinite(o.cases) ? Math.trunc(o.cases) : undefined
    let verdict: "pass" | "fail" = o.verdict
    let note = str(o.note)
    if (verdict === "pass" && cases !== undefined && cases <= 0) {
      verdict = "fail"
      note = `${note ? `${note} — ` : ""}vacuous pass: 0 cases executed`
    } else if (verdict === "pass" && isVacuousOutput(rawOutput)) {
      verdict = "fail"
      note = `${note ? `${note} — ` : ""}vacuous pass: output reports 0 executed tests`
    }
    byId.set(id, {
      id,
      verdict,
      command: str(o.command),
      output,
      note,
      ...(cases !== undefined ? { cases } : {}),
    })
  }
  return Array.from({ length: n }, (_, i) => `AC-${i + 1}`).map(
    (id) =>
      byId.get(id) ?? {
        id,
        verdict: "fail",
        command: "",
        output: "",
        note: "no verdict from the evaluator",
      },
  )
}

export const FALSIFY_TIMEOUT_MS = 15_000
export const FALSIFY_TOTAL_TIMEOUT_MS = 60_000
/** Re-running the evaluator's passing test checks at ship: a full suite can take minutes. */
const VERIFY_TIMEOUT_MS = 5 * 60_000
const VERIFY_TOTAL_TIMEOUT_MS = 10 * 60_000
const MAX_CHECK_OUTPUT = 256 * 1024

export type BaseCheckResult = { exitCode: number | null; output: string; timedOut?: boolean; error?: string }
export type BaseCheckRunner = (
  command: string,
  workdir: string,
  timeoutMs?: number,
) => BaseCheckResult | Promise<BaseCheckResult>

const GENERIC_EXPECT = /^(?:exit\s*0|0|ok|pass(?:es|ed)?|success|succeeds?|green|all\s+tests?\s+pass|no\s+errors?)$/i
const TEST_RUNNER_CMD =
  /(?:^|[\s;&|(])(?:bun\s+(?:run\s+)?(?:test|check)|(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|check)|cargo\s+test|go\s+test|pytest\b|python3?\s+-m\s+(?:pytest|unittest)|vitest\b|jest\b|mocha\b|rspec\b|dotnet\s+test|swift\s+test|mix\s+test|make\s+(?:test|check))\b/i
const COMMAND_SETUP_FAILURE =
  /command not found|not found:|no such file or directory|cannot find module|cannot find package|module not found|failed to resolve|not recognized as an internal or external command|package .* not found/i

/** `text` parses as shell and its first word (after VAR=value prefixes) is a command or builtin in `cwd`. */
const isShellCommand = (text: string, cwd: string): boolean => {
  const first = text
    .trim()
    .replace(/^\(+/, "")
    .split(/\s+/)
    .find((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w))
  // A sentence starts with a capital ("Read", "Run"); on case-insensitive macOS those still resolve to commands.
  if (!first || /^[A-Z][a-z]/.test(first)) return false
  try {
    execFileSync("sh", ["-c", 'sh -n -c "$1" 2>/dev/null && command -v "$2" >/dev/null', "_", text, first], {
      cwd,
      stdio: "ignore",
      timeout: 5_000,
    })
    return true
  } catch {
    return false
  }
}

/**
 * The shell command of a contract check: the check itself when it is one, else the one backtick span in its prose that
 * is a command. Null when there is none or more than one, so prose is never run as a command.
 */
export const runnableCheck = (check: string, cwd: string): string | null => {
  if (isShellCommand(check, cwd)) return check
  const spans = [...check.matchAll(/`([^`]+)`/g)].map((m) => m[1]!.trim()).filter((c) => isShellCommand(c, cwd))
  return spans.length === 1 ? spans[0]! : null
}

const killTree = (pid: number | undefined, child: ReturnType<typeof spawn>) => {
  if (!pid) return child.kill("SIGKILL")
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" })
    killer.on("error", () => child.kill("SIGKILL"))
    return true
  }
  try {
    process.kill(-pid, "SIGKILL")
    return true
  } catch {
    return child.kill("SIGKILL")
  }
}

const runBaseCheck: BaseCheckRunner = (command, workdir, timeoutMs = FALSIFY_TIMEOUT_MS) =>
  new Promise((resolve) => {
    const child = spawn(
      process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : "sh",
      process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-c", command],
      {
        cwd: workdir,
        detached: process.platform !== "win32",
        env: { ...process.env, CI: "true" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
    let output = ""
    let outputSize = 0
    let timedOut = false
    let exceededOutput = false
    let finished = false
    const append = (chunk: Buffer) => {
      outputSize += chunk.length
      output += chunk.toString("utf8")
      if (output.length > MAX_CHECK_OUTPUT) output = output.slice(-MAX_CHECK_OUTPUT)
      if (outputSize > MAX_CHECK_OUTPUT && !exceededOutput) {
        exceededOutput = true
        killTree(child.pid, child)
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child.pid, child)
    }, timeoutMs)
    const finish = (result: BaseCheckResult) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve({ ...result, output: output.trim() })
    }
    child.stdout?.on("data", append)
    child.stderr?.on("data", append)
    child.once("error", (error) => finish({ exitCode: null, output: "", error: error.message, timedOut }))
    child.once("close", (code) => {
      finish({
        exitCode: code,
        output: "",
        ...(timedOut ? { timedOut: true } : {}),
        ...(exceededOutput ? { error: "check output exceeded 256 KiB" } : {}),
      })
    })
  })

const matchesExpectOnBase = (command: string, output: string, expect: string): boolean => {
  const want = expect.trim()
  if (!want || GENERIC_EXPECT.test(want) || TEST_RUNNER_CMD.test(command)) return true
  const lower = output.toLowerCase()
  if (lower.includes(want.toLowerCase())) return true
  const quoted = [...want.matchAll(/`([^`]+)`|"([^"]+)"/g)].map((m) => (m[1] ?? m[2] ?? "").trim()).filter(Boolean)
  return quoted.length > 0 && quoted.every((token) => lower.includes(token.toLowerCase()))
}

const casesInOutput = (output: string): number | undefined => {
  const patterns = [
    /\bRan\s+(\d+)\s+tests?\b/i,
    /\b(\d+)\s+(?:passed|pass)\b/i,
    /\btests?\s*:\s*(\d+)\s+passed\b/i,
    /\b(\d+)\s+tests?\s+passed\b/i,
    /\b(\d+)\s+examples?\b/i,
  ]
  for (const pattern of patterns) {
    const match = output.match(pattern)
    if (match) return Number(match[1])
  }
  return undefined
}

const verifyTestRunnerVerdicts = async (
  workdir: string,
  verdicts: AcVerdict[],
  contract: readonly ContractItem[],
): Promise<AcVerdict[]> => {
  const checks = new Map(
    contract.flatMap((item) =>
      "check" in item && TEST_RUNNER_CMD.test(item.check) ? [[item.id, item.check] as const] : [],
    ),
  )
  const results = new Map<string, BaseCheckResult>()
  const deadline = Date.now() + VERIFY_TOTAL_TIMEOUT_MS
  const checked: AcVerdict[] = []
  for (const verdict of verdicts) {
    const agreed = checks.get(verdict.id)
    if (verdict.verdict !== "pass" || !agreed) {
      checked.push(verdict)
      continue
    }
    const command = runnableCheck(agreed, workdir)
    if (!command) {
      checked.push({
        ...verdict,
        verdict: "fail",
        note: `${verdict.note} — coordinator could not find one shell command in the agreed check`,
      })
      continue
    }
    let result = results.get(command)
    if (!result) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        checked.push({
          ...verdict,
          verdict: "fail",
          note: `${verdict.note} — coordinator check not run: time budget reached`,
        })
        continue
      }
      if (forbiddenCommand(command) || MUTATING_GIT.test(command)) {
        checked.push({
          ...verdict,
          verdict: "fail",
          note: `${verdict.note} — coordinator could not safely run the agreed check`,
        })
        continue
      }
      result = await runBaseCheck(command, workdir, Math.min(VERIFY_TIMEOUT_MS, remaining))
      results.set(command, result)
    }
    if (result.timedOut || result.error || result.exitCode === null || result.exitCode !== 0) {
      const reason = result.timedOut
        ? "coordinator timed out running the agreed check"
        : `coordinator check failed${result.error ? `: ${result.error}` : ` with exit ${result.exitCode}`}`
      checked.push({
        ...verdict,
        verdict: "fail",
        command,
        output: result.output.slice(-2000),
        note: `${verdict.note} — ${reason}`,
      })
      continue
    }
    const cases = casesInOutput(result.output)
    if (isVacuousOutput(result.output) || cases === 0) {
      checked.push({
        ...verdict,
        verdict: "fail",
        command,
        output: result.output.slice(-2000),
        cases: 0,
        note: `${verdict.note} — coordinator check reports 0 executed tests`,
      })
      continue
    }
    const validated: AcVerdict = {
      ...verdict,
      command,
      output: result.output.slice(-2000),
      note: `${verdict.note} — coordinator ran the agreed check`,
    }
    if (cases !== undefined) validated.cases = cases
    else delete validated.cases
    checked.push(validated)
  }
  return checked
}

const skippedCheck = (item: Extract<ContractItem, { check: string }>, note: string): ContractItem => ({
  ...item,
  falsification: { status: "skipped", note },
})

const falsifiedCheck = (item: Extract<ContractItem, { check: string }>, problem: string): ContractItem => ({
  id: item.id,
  problem,
  rejectedCheck: item.check,
  falsified: true,
  rewrite:
    "Use a check that runs at least one real test or assertion and fails on the base branch before implementation, or provide a justified baseline pass for a pure regression criterion.",
})

const withBaseWorktree = async <T>(
  repo: string,
  base: string,
  run: (workdir: string) => Promise<T>,
): Promise<{ value?: T; error?: string }> => {
  const root = mkdtempSync(path.join(tmpdir(), "sf-falsify-"))
  const workdir = path.join(root, "base")
  let added = false
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn("git", ["-C", repo, "worktree", "add", "--detach", workdir, base], {
        stdio: ["ignore", "ignore", "pipe"],
      })
      let stderr = ""
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8")
      })
      const timer = setTimeout(() => {
        killTree(child.pid, child)
        reject(new Error("timed out creating base worktree"))
      }, 10_000)
      child.once("error", (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.once("close", (code) => {
        clearTimeout(timer)
        if (code === 0) {
          added = true
          resolve()
        } else reject(new Error(stderr.trim() || `git worktree add exited ${code}`))
      })
    })
    return { value: await run(workdir) }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  } finally {
    if (added) {
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("git", ["-C", repo, "worktree", "remove", "--force", workdir], {
            stdio: "ignore",
          })
          const timer = setTimeout(() => {
            killTree(child.pid, child)
            reject(new Error("timed out removing base worktree"))
          }, 10_000)
          child.once("error", (error) => {
            clearTimeout(timer)
            reject(error)
          })
          child.once("close", (code) => {
            clearTimeout(timer)
            if (code === 0) resolve()
            else reject(new Error(`git worktree remove exited ${code}`))
          })
        })
      } catch (error) {
        console.error(`falsification worktree cleanup failed: ${error instanceof Error ? error.message : error}`)
      }
    }
    rmSync(root, { recursive: true, force: true })
  }
}

/** Run contract checks in fresh throwaway worktrees at the base, without blocking the coordinator event loop. */
export const falsifyContract = async (
  repo: string,
  base: string | undefined,
  items: readonly ContractItem[],
  runner: BaseCheckRunner = runBaseCheck,
): Promise<ContractItem[]> => {
  const deadline = Date.now() + FALSIFY_TOTAL_TIMEOUT_MS
  const result: ContractItem[] = []
  for (const item of items) {
    if ("problem" in item) {
      result.push(item)
      continue
    }
    if (!base) {
      result.push(skippedCheck(item, "the goal has no base revision"))
      continue
    }
    if (Date.now() >= deadline) {
      result.push(skippedCheck(item, "the total falsification time limit was reached"))
      continue
    }
    if (forbiddenCommand(item.check) || MUTATING_GIT.test(item.check)) {
      result.push(skippedCheck(item, "the command is not allowed for base falsification"))
      continue
    }
    const command = runnableCheck(item.check, repo)
    if (!command) {
      result.push(
        falsifiedCheck(
          item,
          "the check is prose, not one shell command; give the exact command and put notes in expect",
        ),
      )
      continue
    }
    const remaining = Math.max(1, deadline - Date.now())
    const worktree = await withBaseWorktree(repo, base, (dir) => {
      const activeRoot = path.resolve(repo)
      const isolatedRoot = path.resolve(dir)
      const check = command
        .split(activeRoot)
        .join(isolatedRoot)
        .split(activeRoot.replaceAll(path.sep, "/"))
        .join(isolatedRoot.replaceAll(path.sep, "/"))
      return Promise.resolve(runner(check, dir, Math.min(FALSIFY_TIMEOUT_MS, remaining)))
    })
    if (worktree.error || !worktree.value) {
      result.push(
        skippedCheck(item, `could not prepare an isolated base worktree: ${worktree.error ?? "unknown error"}`),
      )
      continue
    }
    const res = worktree.value
    if (res.timedOut) {
      result.push(skippedCheck(item, "the check timed out on base"))
      continue
    }
    if (res.error || res.exitCode === null) {
      result.push(skippedCheck(item, `the check could not run on base: ${res.error ?? "no exit status"}`))
      continue
    }
    if (res.exitCode !== 0) {
      if (COMMAND_SETUP_FAILURE.test(res.output)) {
        result.push(skippedCheck(item, `the check failed to start on base: ${res.output.slice(-400)}`))
        continue
      }
      result.push({
        ...item,
        falsification: { status: "passed", note: `check exited ${res.exitCode} on base` },
      })
      continue
    }
    if (isVacuousOutput(res.output)) {
      result.push(falsifiedCheck(item, `vacuous check on base: \`${item.check}\` exited 0 with 0 executed tests`))
      continue
    }
    if (item.baseline !== "pass" && matchesExpectOnBase(item.check, res.output, item.expect)) {
      result.push(
        falsifiedCheck(item, `check already passes on base before implementation: \`${item.check}\` exited 0`),
      )
      continue
    }
    result.push({
      ...item,
      falsification: {
        status: "passed",
        note:
          item.baseline === "pass"
            ? "baseline pass accepted with the stated rationale"
            : "expected result absent on base",
      },
    })
  }
  return result
}

/** How many criteria the goal page locked: its launch prompt says "AC-1..AC-<n> word for word". */
export const lockedCount = (request: string): number =>
  Number(request.match(/AC-1\.\.AC-(\d+) word for word/)?.[1] ?? 0)

/** Problems on locked criteria are not sent back (the human owns them); they stay as notes. */
export const contractProblems = (items: ContractItem[], locked: number) => {
  const problems = items.filter((x): x is ContractProblem => "problem" in x)
  const isLocked = (id: string) => Number(id.slice(3)) <= locked
  return {
    open: problems.filter((p) => !isLocked(p.id)),
    locked: problems.filter((p) => isLocked(p.id)),
  }
}

export const contractMarkdown = (criteria: string[], contract: ContractItem[]): string =>
  `# Acceptance contract\n\n${criteria
    .map((c, i) => {
      const k = contract.find((x) => x.id === `AC-${i + 1}`)
      const how = !k
        ? "- no check agreed"
        : "check" in k
          ? [
              `- check: \`${k.check}\``,
              `- expect: ${k.expect || "(not given)"}`,
              ...(k.baselineReason ? [`- baseline pass rationale: ${k.baselineReason}`] : []),
              ...(k.falsification ? [`- base falsification ${k.falsification.status}: ${k.falsification.note}`] : []),
            ].join("\n")
          : [
              `- problem: ${k.problem}`,
              `- rewrite: ${k.rewrite}`,
              ...(k.rejectedCheck ? [`- rejected check: \`${k.rejectedCheck}\``] : []),
            ].join("\n")
      return `## AC-${i + 1}: ${c}\n${how}`
    })
    .join("\n\n")}\n`

const MUTATING_GIT =
  /(^|[\s;&|(])git\s+(-C\s+\S+\s+)?(commit|add|rm|mv|reset|checkout|switch|restore|stash|apply|am|rebase|merge|cherry-pick|revert|clean|tag|push)\b/

/** Builder-authored narrative artifacts that bias evaluators and blind reviewers. */
const NARRATIVE_PATH = /(^|[\\/])\.factory[\\/](design|pr|evidence)\.md$/i
const NARRATIVE_SHELL_PATH = /\.factory[\\/](design|pr|evidence)\.md\b/i
const NARRATIVE_GIT = /(^|[\s;&|(])git\s+(-C\s+\S+\s+)?(log|show|shortlog)\b/

const requestPath = (request: unknown): string => {
  const r = request as { fileName?: unknown; path?: unknown }
  return String(r.fileName ?? r.path ?? "")
}

/** Reject narrative reads/commands (design.md, pr.md, evidence.md, git log/show) to prevent anchoring and sycophancy. */
export const narrativeBlindRejection = (request: {
  kind: string
  fullCommandText?: string
}): { kind: "reject"; feedback: string } | null => {
  if (request.kind === "read") {
    const file = requestPath(request)
    if (file && NARRATIVE_PATH.test(file))
      return {
        kind: "reject",
        feedback: "Narrative-blind firewall: do not read .factory/design.md, .factory/pr.md, or .factory/evidence.md.",
      }
  }
  if (request.kind === "shell") {
    const cmd = String(request.fullCommandText ?? "")
    if (NARRATIVE_SHELL_PATH.test(cmd) || NARRATIVE_GIT.test(cmd))
      return {
        kind: "reject",
        feedback:
          "Narrative-blind firewall: do not read builder narratives (.factory/design.md, pr.md, evidence.md) or git commit messages (git log/show).",
      }
  }
  return null
}

/** The evaluator may read, build, run and call the deliverable; it writes only under `out`, never changes git state, and stays narrative-blind. */
export const evaluatorPermissions =
  (out: string): PermissionHandler =>
  (request, invocation) => {
    const blind = narrativeBlindRejection(request as { kind: string; fullCommandText?: string })
    if (blind) return blind
    if (request.kind === "write") {
      const file = path.resolve(requestPath(request))
      if (!file.startsWith(path.resolve(out) + path.sep))
        return {
          kind: "reject",
          feedback: `The evaluator never edits the worktree. Write only under ${out}.`,
        }
    }
    if (
      request.kind === "shell" &&
      (forbiddenCommand(request.fullCommandText) || MUTATING_GIT.test(request.fullCommandText))
    )
      return {
        kind: "reject",
        feedback: "The evaluator never changes git state. Report what you found instead.",
      }
    return approveAll(request, invocation)
  }

const status = (workdir: string): string => {
  try {
    return execFileSync("git", ["-C", workdir, "status", "--porcelain"], { encoding: "utf8" })
  } catch {
    return ""
  }
}

const worktreeFingerprint = (workdir: string): string | null => {
  try {
    const head = execFileSync("git", ["-C", workdir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
    const diff = execFileSync("git", ["-C", workdir, "diff", "--binary", "HEAD", "--", ".", ":(exclude).factory"], {
      encoding: "buffer",
      maxBuffer: 8 * 1024 * 1024,
    })
    const untracked = execFileSync(
      "git",
      ["-C", workdir, "ls-files", "--others", "--exclude-standard", "-z", "--", ".", ":(exclude).factory"],
      { encoding: "buffer", maxBuffer: 1024 * 1024 },
    )
      .toString("utf8")
      .split("\0")
      .filter(Boolean)
    const hash = createHash("sha256").update(head).update(diff)
    for (const file of untracked) {
      const absolute = path.resolve(workdir, file)
      if (!absolute.startsWith(`${path.resolve(workdir)}${path.sep}`)) return null
      const stat = lstatSync(absolute)
      hash.update(file)
      if (stat.isSymbolicLink()) hash.update(readlinkSync(absolute))
      else if (stat.isFile()) hash.update(readFileSync(absolute))
      else return null
    }
    return hash.digest("hex")
  } catch {
    return null
  }
}

const codeChangedAt = (s: Sdlc): number => s.codeChangedAt ?? s.implementDoneAt ?? 0

/** True only when the finished evaluation covers the exact current worktree and latest implementation. */
/** Hash of this module's source: an evaluator fix makes earlier evaluations stale, so they run again. */
export const EVALUATOR_CODE = createHash("sha256")
  .update(readFileSync(fileURLToPath(import.meta.url)))
  .digest("hex")
  .slice(0, 12)

export const evaluationIsCurrent = (e: Evaluation, workdir: string, latestCodeChangedAt: number): boolean =>
  e.status === "done" &&
  e.code === EVALUATOR_CODE &&
  e.checkedWorktree !== null &&
  e.checkedWorktree !== undefined &&
  e.checkedWorktree === worktreeFingerprint(workdir) &&
  e.checkedCodeChangedAt !== undefined &&
  e.checkedCodeChangedAt >= latestCodeChangedAt

type Run = {
  f: Factory
  scope: Scope
  workdir: string
  auth: Auth | undefined
  c: FactoryConfig
  group?: GateGroup
}

const work = async (
  r: Run,
  p: { name: string; step: string; task: string; model?: string; evaluator?: string; id?: string },
  started?: (w: Worker) => void,
): Promise<Worker> => {
  const route = p.model ? reviewerRoute(p.model, r.f.settings.workers.harness) : {}
  let n = 0
  const start = async () => {
    const w = await spawnOne(r, p, route, n++ ? undefined : p.id)
    started?.(w)
    return w
  }
  const w = await awaitGateWorker(start, p.name, (id) => r.f.stop(id), r.c)
  if (p.evaluator) await r.f.stop(w.id).catch(() => {})
  return w
}

const spawnOne = (
  r: Run,
  p: { name: string; step: string; task: string; model?: string; evaluator?: string },
  route: ReturnType<typeof reviewerRoute>,
  id: string | undefined,
): Promise<Worker> =>
  r.f.spawn({
    ...(id ? { id } : {}),
    name: p.name,
    role: "worker",
    ...(r.auth ? { auth: r.auth } : {}),
    step: p.step,
    task: p.task,
    owner: r.scope.id,
    ...(r.group ? { group: r.group } : {}),
    workdir: r.workdir,
    ...(p.model ? { model: p.model } : {}),
    ...(p.evaluator ? { permissions: evaluatorPermissions(p.evaluator) } : {}),
    ...route,
  })

const outDir = (f: Factory) => {
  const id = `w-${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`
  const out = path.join(f.root, id, "evaluate")
  mkdirSync(out, { recursive: true })
  return { id, out }
}

/** The evaluator model: a frontier model of a family other than `builder`'s. */
const evaluatorModel = (f: Factory, builder: string | null | undefined, c: FactoryConfig) =>
  reviewModelFor(builder, process.env.SF_REVIEW_MODEL, geminiReachable(f.settings.workers.harness), c)

/**
 * The contract for `criteria`. The builder is the sub-coordinator, whose model wrote the criteria. Null when the
 * evaluator could not run; the plan then goes on without a contract (logged).
 */
export const agreeContract = async (
  f: Factory,
  scope: Scope,
  p: { request: string; plan: string; criteria: string[]; c: FactoryConfig },
): Promise<ContractItem[] | null> => {
  if (!scope.workdir) return null
  const { id, out } = outDir(f)
  const model = evaluatorModel(f, f.workers.get(scope.id)?.model ?? f.coordinatorModel(scope.id).model, p.c)
  const r: Run = { f, scope, workdir: scope.workdir, auth: f.workers.get(scope.id)?.auth, c: p.c }
  try {
    const locked = lockedCount(p.request)
    await work(r, {
      id,
      name: "evaluate-contract",
      step: "evaluate",
      model,
      evaluator: out,
      task: loadPrompt("tasks/evaluate-contract", {
        request: p.request,
        plan: p.plan,
        criteria: p.criteria.map((c, i) => `AC-${i + 1}: ${c}`).join("\n"),
        locked: locked ? String(locked) : "",
        out,
      }),
    })
    const parsed = parseContract(readFileSync(path.join(out, "contract.json"), "utf8"), p.criteria.length)
    return await falsifyContract(scope.workdir, scope.base, parsed)
  } catch (e) {
    console.error(`evaluator contract for ${scope.id}: ${e instanceof Error ? e.message : e}`)
    return null
  }
}

const unfinished = (e: Evaluation) => e.status !== "done" && e.status !== "failed"

export const pendingEvaluation = (all: Iterable<Evaluation>, scopeId: string): Evaluation | undefined =>
  [...all].find((e) => e.scopeId === scopeId && unfinished(e))

export const evaluationIn = (all: Iterable<Evaluation>, workdir: string): Evaluation | undefined =>
  [...all].find((e) => path.resolve(e.workdir) === path.resolve(workdir) && unfinished(e))

/** The scope's newest evaluation. */
export const lastEvaluation = (all: Iterable<Evaluation>, scopeId: string): Evaluation | undefined =>
  [...all]
    .filter((e) => e.scopeId === scopeId)
    .sort((a, b) => a.at - b.at)
    .at(-1)

/** Failed verdicts of the thread's earlier rounds and evaluations, for the fix worker (newest last). */
export const earlierFailures = (all: Iterable<Evaluation>, e: Evaluation, max = 30): string =>
  [...all]
    .filter((x) => (e.threadId ? x.threadId === e.threadId : x.scopeId === e.scopeId))
    .sort((a, b) => a.at - b.at)
    .flatMap((x) => (x.failures ?? []).map((v) => `- ${x.id} round ${v.round}, ${v.id}: ${v.note.slice(0, 300)}`))
    .slice(-max)
    .join("\n") || "(none)"

/** Verdicts as grade results: AC id → pass or fail. */
export const verdictResults = (e: Evaluation): Record<string, "pass" | "fail"> =>
  Object.fromEntries(e.verdicts.map((v) => [v.id, v.verdict]))

/** Lines for the PR body. */
export const evaluationMarkdown = (e: Evaluation): string =>
  [
    `Independent evaluator (${e.model}), ${e.round} round${e.round === 1 ? "" : "s"}${e.status === "failed" ? `, stopped: ${e.error}` : ""}.`,
    ...e.verdicts.map(
      (v) =>
        `- [${v.verdict === "pass" ? "x" : " "}] ${v.id}: ${v.verdict.toUpperCase()} — ${v.note}${v.command ? ` (\`${v.command.slice(0, 200)}\`)` : ""}`,
    ),
    ...e.notes.map((n) => `- note: ${n}`),
  ].join("\n")

/** Run the evaluation rounds. Never throws: an error ends it as `failed`, which does not block shipping. */
export const evaluate = async (f: Factory, scope: Scope, s: Sdlc, c: FactoryConfig): Promise<Evaluation> => {
  const workdir = scope.workdir!
  const contractItems = contractFor(s) ?? []
  const contract = criteriaWithChecks(s.criteria, contractItems)
  const contractNotes = contractItems.flatMap((item) => {
    if ("problem" in item)
      return item.falsified ? [`${item.id} check rejected by base falsification: ${item.problem}`] : []
    return [
      ...(item.baselineReason ? [`${item.id} baseline pass accepted: ${item.baselineReason}`] : []),
      ...(item.falsification?.status === "skipped"
        ? [`${item.id} base falsification skipped: ${item.falsification.note}`]
        : []),
    ]
  })
  const e: Evaluation = {
    id: `ev-${crypto.randomUUID().slice(0, 8)}`,
    scopeId: scope.id,
    threadId: scope.threadId,
    workdir,
    status: "evaluating",
    round: 1,
    model: evaluatorModel(f, s.implementerModel, c),
    verdicts: [],
    workerIds: [],
    notes: contractNotes,
    code: EVALUATOR_CODE,
    at: Date.now(),
  }
  const set = (patch: Partial<Evaluation>) => {
    Object.assign(e, patch, { at: Date.now() })
    f.evaluations.set(e.id, e)
    f.publish(scope.id, "factory.evaluation", null, now(), { ...e })
  }
  // Synchronous first transition: ship and spawn gates see it before any await.
  set({})
  const r: Run = {
    f,
    scope,
    workdir,
    auth: f.workers.get(scope.id)?.auth,
    c,
    group: { id: e.id, title: "Evaluation", after: null },
  }
  const track = (w: Worker) => set({ workerId: w.id, workerIds: [...e.workerIds, w.id] })
  const startedAt = Date.now()
  let caughtFailures = 0
  try {
    for (let round = 1; ; round++) {
      const currentSdlc = f.sdlc.get(scope.id) ?? s
      set({
        status: "evaluating",
        round,
        checkedWorktree: worktreeFingerprint(workdir),
        checkedCodeChangedAt: codeChangedAt(currentSdlc),
      })
      const { id, out } = outDir(f)
      const before = status(workdir)
      await work(
        r,
        {
          id,
          name: "evaluate",
          step: "evaluate",
          model: e.model,
          evaluator: out,
          task: loadPrompt("tasks/evaluate", {
            contract,
            checks: s.checks.map((x) => `- \`${x}\``).join("\n") || "- (none found; use the repo's own)",
            diff: scope.base
              ? diffFiles(workdir, scope.base)
                  .map((x) => `- ${x.path} +${x.added} -${x.removed}`)
                  .join("\n")
                  .slice(0, 3000)
              : "(see git diff)",
            out,
            round: String(round),
          }),
        },
        track,
      )
      const file = path.join(out, "verdicts.json")
      const text = (() => {
        try {
          return readFileSync(file, "utf8")
        } catch {
          return ""
        }
      })()
      let verdicts = parseVerdicts(text, s.criteria.length)
      verdicts = await verifyTestRunnerVerdicts(workdir, verdicts, contractItems)
      const falsified = new Map(
        contractItems.flatMap((item) =>
          "problem" in item && item.falsified ? [[item.id, item.problem] as const] : [],
        ),
      )
      verdicts = verdicts.map((v) => {
        const problem = falsified.get(v.id)
        return problem && v.verdict === "pass"
          ? {
              ...v,
              verdict: "fail",
              note: `${v.note} — rejected contract check cannot prove this criterion: ${problem}`,
            }
          : v
      })
      const notes = [...e.notes]
      if (status(workdir) !== before)
        notes.push(`evaluator round ${round} changed files in the worktree; check git status`)
      set({
        verdicts,
        notes,
        file: { path: file, sha256: createHash("sha256").update(text).digest("hex") },
      })
      const failed = verdicts.filter((v) => v.verdict === "fail")
      // The ledger before this round: the fix worker sees this round's failures in `failed`.
      const earlier = earlierFailures(f.evaluations.values(), e)
      set({ failures: [...(e.failures ?? []), ...failed.map((v) => ({ round, id: v.id, note: v.note }))] })
      if (failed.length) caughtFailures += failed.length
      for (const v of failed) {
        captureFrozenFinding(f.root, {
          workdir,
          source: "evaluate",
          severity: "unclassified",
          expectedAction: "fix",
          finding: {
            id: v.id,
            title: `${v.id}: ${v.note.slice(0, 120)}`,
            file: "",
            detail: `${v.note}${v.output ? `\n${v.output}` : ""}`,
          },
          ...(v.command ? { testCmd: v.command } : {}),
        })
      }
      if (!failed.length || round >= c.evaluate.max_rounds) break
      set({ status: "fixing" })
      const list = failed
        .map(
          (v) =>
            `- ${v.id}: ${v.note}${v.command ? ` (ran \`${v.command}\`)` : ""}${v.output ? `\n  output: ${v.output.split("\n").slice(0, 5).join(" | ")}` : ""}`,
        )
        .join("\n")
      await work(
        r,
        {
          name: "evaluate-fix",
          step: "implement",
          ...(s.implementerModel ? { model: s.implementerModel } : {}),
          task: loadPrompt("tasks/evaluate-fix", { failed: list, contract, earlier }) + implementAddendum(s),
        },
        track,
      )
      set({ status: "verifying" })
      await work(
        r,
        {
          name: "evaluate-verify",
          step: "verify",
          task: `Run the repo checks after the evaluator fixes.${verifyAddendum(s)}`,
        },
        track,
      )
    }
    set({ status: "done", workerId: undefined })
    try {
      yieldOf(f.root).record({
        kind: "evaluator",
        name: "evaluator",
        modelFamily: familyOf(s.implementerModel) ?? "unknown",
        caught: caughtFailures > 0,
        kept: caughtFailures,
        dropped: 0,
        costUsd: workersCostUsd(f, e.workerIds, c),
        durationMs: Math.max(0, Date.now() - startedAt),
        scopeId: scope.id,
      })
    } catch {}
  } catch (err) {
    set({ status: "failed", workerId: undefined, error: err instanceof Error ? err.message : String(err) })
    try {
      yieldOf(f.root).record({
        kind: "evaluator",
        name: "evaluator",
        modelFamily: familyOf(s.implementerModel) ?? "unknown",
        caught: false,
        kept: 0,
        dropped: 0,
        costUsd: workersCostUsd(f, e.workerIds, c),
        durationMs: Math.max(0, Date.now() - startedAt),
        scopeId: scope.id,
        completed: false,
      })
    } catch {}
  } finally {
    await Promise.all(e.workerIds.map((id) => f.stop(id).catch(() => {})))
  }
  return e
}
