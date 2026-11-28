// Chief of Staff rules (ADR 0008). Each rule is code: a pure check plus the action the service takes.
// Every action the rules take is written to the ledger (cos.db), the Chief of Staff's memory.
import { Database } from "bun:sqlite"
import { execFile } from "node:child_process"
import { realpathSync } from "node:fs"
import path from "node:path"
import { CONTROLS, type ControlId, type Grade } from "../../shared/accountability.ts"
import { AccountabilityDb, accountabilityCalibration } from "./accountability.ts"
import type { Approval } from "./approvals.ts"
import { factoryConfig, type FactoryConfig } from "./config.ts"
import type { Evaluation } from "./evaluate.ts"
import { GENERAL } from "./folders.ts"
import { loadPrompt } from "./prompt.ts"
import { checksState, type Check } from "./run.ts"
import { addLessons } from "./sdlc.ts"

export type RuleId =
  | "r1"
  | "r3"
  | "r6"
  | "r7"
  | "r8"
  | "r12"
  | "r14"
  | "r15"
  | "r17"
  | "r24"
  | "r25"
  | "r26"
  | "r27"
  | "r28"
  | "r29"
  | "r31"

export const ruleOn = (id: RuleId): boolean => factoryConfig().cos.rules[id]

// ---------- Ledger ----------

export type LedgerEntry = {
  seq: number
  at: number
  rule: string
  threadId: string | null
  action: string
  result: "done" | "refused" | "failed"
  detail: string
}

const ledgers = new Map<string, Ledger>()
const COS_SCHEMAS = {
  ledger:
    "CREATE TABLE IF NOT EXISTS ledger (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, rule TEXT NOT NULL, thread_id TEXT, action TEXT NOT NULL, result TEXT NOT NULL, detail TEXT NOT NULL)",
  repoHolds: "CREATE TABLE IF NOT EXISTS repo_holds (repo TEXT PRIMARY KEY, data TEXT NOT NULL)",
  ruleState:
    "CREATE TABLE IF NOT EXISTS rule_state (ns TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (ns, key))",
} as const

const openCosDb = (root: string, schema: keyof typeof COS_SCHEMAS): Database => {
  const db = new Database(path.join(root, "cos.db"), { create: true })
  db.run("PRAGMA journal_mode = WAL")
  db.run(COS_SCHEMAS[schema])
  return db
}

/** Append-only log of every action a rule took or refused. */
export class Ledger {
  private readonly db: Database
  constructor(root: string) {
    this.db = openCosDb(root, "ledger")
  }
  add(e: Omit<LedgerEntry, "seq" | "at">, at = Date.now()): LedgerEntry {
    const r = this.db.run(
      "INSERT INTO ledger (at, rule, thread_id, action, result, detail) VALUES (?, ?, ?, ?, ?, ?)",
      [at, e.rule, e.threadId, e.action, e.result, e.detail],
    )
    return { ...e, seq: Number(r.lastInsertRowid), at }
  }
  /** Delete entries older than `days` (the ledger keeps 90 days). */
  prune(days = 90): void {
    this.db.run("DELETE FROM ledger WHERE at < ?", [Date.now() - days * 86_400_000])
  }
  /** When a CoS event session opened decision `id`: the conversation it was about (or null); null when none did. */
  eventDecision(id: string): { threadId: string | null } | null {
    const r = this.db
      .query("SELECT thread_id AS threadId FROM ledger WHERE rule = 'CoS' AND action = ? ORDER BY seq DESC LIMIT 1")
      .get(`event decision ${id}`) as { threadId: string | null } | null
    return r ?? null
  }
  /** True when the desk's main session (a turn in the human's chat) opened decision `id`. */
  deskDecision(id: string): boolean {
    return !!this.db.query("SELECT 1 FROM ledger WHERE rule = 'CoS' AND action = ? LIMIT 1").get(`desk decision ${id}`)
  }
  list(limit = 200, threadId?: string): LedgerEntry[] {
    const sql = `SELECT seq, at, rule, thread_id AS threadId, action, result, detail FROM ledger${threadId ? " WHERE thread_id = ?" : ""} ORDER BY seq DESC LIMIT ?`
    return this.db.query(sql).all(...(threadId ? [threadId, limit] : [limit])) as LedgerEntry[]
  }
  lastAt(rule: string): number | null {
    const row = this.db.query("SELECT at FROM ledger WHERE rule = ? ORDER BY seq DESC LIMIT 1").get(rule) as {
      at: number
    } | null
    return row?.at ?? null
  }
}

export const ledgerOf = (root: string): Ledger => {
  let l = ledgers.get(root)
  if (!l) ledgers.set(root, (l = new Ledger(root)))
  return l
}

// ---------- R31: weekly accountability lessons ----------

const R31_WEEK = 7 * 86_400_000

export const r31Due = (lastRunAt: number | null, now: number): boolean =>
  lastRunAt === null || now - lastRunAt >= R31_WEEK

const controlTitle = (control: ControlId): string => CONTROLS.find(({ id }) => id === control)!.title
const controlOrder = new Map(CONTROLS.map(({ id }, index) => [id, index]))

const r31RepoGrade = (grade: Grade, since: number, now: number): boolean =>
  !!grade.folderId && grade.folderId !== GENERAL.id && grade.stoppedAt >= since && grade.stoppedAt <= now

const r31Failures = (
  rows: readonly Grade[],
  calibrated: ReadonlySet<ControlId>,
  since: number,
  now: number,
): Map<string, Map<ControlId, Grade[]>> => {
  const failures = new Map<string, Map<ControlId, Grade[]>>()
  for (const grade of rows) {
    if (!r31RepoGrade(grade, since, now)) continue
    for (const control of calibrated) {
      if (grade.controls[control].result !== "fail") continue
      const byControl = failures.get(grade.folderId!) ?? new Map<ControlId, Grade[]>()
      const matching = byControl.get(control) ?? []
      matching.push(grade)
      byControl.set(control, matching)
      failures.set(grade.folderId!, byControl)
    }
  }
  return failures
}

const r31Lesson = ([control, matching]: [ControlId, Grade[]]): string => {
  matching.sort((a, b) => b.stoppedAt - a.stoppedAt || a.worker.localeCompare(b.worker))
  return loadPrompt("cos/r31-lesson", {
    control,
    title: controlTitle(control),
    count: matching.length,
    example: matching[0]!.worker,
  })
}

const rankR31Failures = (byControl: Map<ControlId, Grade[]>): string[] =>
  [...byControl]
    .sort(
      ([left, leftRows], [right, rightRows]) =>
        rightRows.length - leftRows.length || controlOrder.get(left)! - controlOrder.get(right)!,
    )
    .slice(0, 3)
    .map(r31Lesson)

export const r31Lessons = (
  rows: readonly Grade[],
  calibrated: ReadonlySet<ControlId>,
  now: number,
): Map<string, string[]> => {
  const failures = r31Failures(rows, calibrated, now - R31_WEEK, now)
  return new Map([...failures].map(([folderId, byControl]) => [folderId, rankR31Failures(byControl)]))
}

type R31Config = Pick<FactoryConfig, "accountability" | "cos">
type R31Input = {
  root: string
  db: AccountabilityDb
  config: R31Config
  now?: number
  publish?: (entry: LedgerEntry) => void
}

export const r31Tick = ({
  root,
  db,
  config,
  now = Date.now(),
  publish,
}: R31Input): { ran: boolean; lessons: number } => {
  if (!config.cos.rules.r31 || !config.accountability.enabled) return { ran: false, lessons: 0 }
  const ledger = ledgerOf(root)
  if (!r31Due(ledger.lastAt("R31"), now)) return { ran: false, lessons: 0 }
  const calibrated = new Set(
    accountabilityCalibration(db, config.accountability)
      .filter(({ calibrated: isCalibrated }) => isCalibrated)
      .map(({ control }) => control),
  )
  if (!calibrated.size) {
    const entry = ledger.add(
      {
        rule: "R31",
        threadId: null,
        action: "weekly accountability lessons",
        result: "refused",
        detail: "no calibrated control; nothing written",
      },
      now,
    )
    publish?.(entry)
    return { ran: true, lessons: 0 }
  }
  const lessons = r31Lessons(db.rows(), calibrated, now)
  const counts: string[] = []
  const failures: string[] = []
  let total = 0
  for (const [folderId, lines] of lessons) {
    try {
      addLessons(root, folderId, lines)
      counts.push(`${folderId}: ${lines.length} lessons`)
      total += lines.length
    } catch (error) {
      failures.push(`${folderId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const entry = ledger.add(
    {
      rule: "R31",
      threadId: null,
      action: "weekly accountability lessons",
      result: failures.length ? "failed" : "done",
      detail: failures.length ? [...counts, ...failures].join("; ") : counts.length ? counts.join("; ") : "0 lessons",
    },
    now,
  )
  publish?.(entry)
  return { ran: true, lessons: total }
}

// ---------- R1: Jev answers a decision ----------

/** Topics R1 never answers: ship (R14 only), cost, goal runner decisions. */
const R1_EXCLUDED_TOPICS = new Set<string>(["ship", "budget", "goal"])
/** Wording R1 never answers: merge and delete stay with the rules that own them, or the human. */
const R1_EXCLUDED_WORDS = /\b(merge|merging|delete|deleting|remove the branch)\b/i

/** The option R1 picks for the human, or null when the human decides. Config proposals (Apply/Reject) stay with the human. */
export const r1Pick = (a: Approval, threshold: number, isProposal: boolean, cosOpened = false): string | null => {
  // Decisions marked human-only, or opened by a CoS event turn (no CoS -> R1 -> CoS loop), are for the human.
  if (a.humanOnly || cosOpened) return null
  const s = a.shadow
  // Decisions the rules themselves open (R24) are for the human.
  if (a.status !== "pending" || !s || isProposal || a.context.startsWith("Chief of Staff")) return null
  if (R1_EXCLUDED_TOPICS.has(a.topic ?? "other")) return null
  if (R1_EXCLUDED_WORDS.test([a.title, ...a.options].join(" "))) return null
  if (s.pick === null || s.confidence < threshold || !a.options.includes(s.pick)) return null
  return s.pick
}

// ---------- R14: the Chief of Staff grants a ship ----------

/**
 * Why R14 does not grant this ship, or null when it does. The ship request itself was refused unless verify, the
 * security review and every SDLC gate were done (request_approval); R14 adds: the independent evaluator finished and
 * passed every acceptance criterion.
 */
export const r14Blocker = (ev: Evaluation | undefined): string | null => {
  if (!ev) return "no independent evaluation"
  if (ev.status !== "done") return `independent evaluation is ${ev.status}`
  if (!ev.verdicts.length) return "independent evaluation has no verdicts"
  const failed = ev.verdicts.filter((v) => v.verdict !== "pass").map((v) => v.id)
  return failed.length ? `acceptance criteria failed: ${failed.join(", ")}` : null
}

// ---------- R3: merge, then pull the main checkout ----------

export type PrView = {
  number: number
  url: string
  state: string
  isDraft: boolean
  headRefName: string
  reviewDecision: string | null
  mergeable: string
  mergeStateStatus?: string
  headRefOid?: string
  baseRefName?: string
  statusCheckRollup: Check[] | null
}

/** Why R3 does not merge this PR, or [] when it may. A repo with no checks counts as green (ADR 0007). */
export const r3Blockers = (pr: PrView, branch: string, base?: string): string[] => {
  const out: string[] = []
  // R3 merges into the default branch only; another base (a stacked PR) is the human's.
  if (base && pr.baseRefName && pr.baseRefName !== base)
    out.push(`PR targets ${pr.baseRefName}, not the default branch ${base}; the human merges it`)
  if (pr.headRefName !== branch) out.push(`PR #${pr.number} is for ${pr.headRefName}, not ${branch}`)
  if (pr.state !== "OPEN") out.push(`PR #${pr.number} is ${pr.state}`)
  if (pr.isDraft) out.push("PR is a draft")
  if (pr.reviewDecision === "CHANGES_REQUESTED") out.push("a reviewer requested changes")
  // R21/R22: a PR is rebased only when it needs it (on demand, not after every merge).
  if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "BEHIND")
    out.push(
      "PR is behind or conflicts with its base branch (rules R21/R22): spawn step=finish to rebase on the base branch, resolve any conflict, run the tests and push with --force-with-lease; then call merge_pr again",
    )
  const checks = checksState(pr.statusCheckRollup ?? [])
  if (checks !== "SUCCESS" && checks !== "NONE") out.push(`checks are ${checks}`)
  return out
}

const run = (cmd: string, args: string[], cwd: string, timeout = 60_000): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) =>
    execFile(cmd, args, { cwd, timeout, maxBuffer: 8 << 20 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: (err ? `${stderr || err.message}` : stdout).trim() }),
    ),
  )

const real = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

/**
 * The repo's main checkout, found from the conversation's worktree (any path, also nested): the parent of git's
 * common dir. It must be the folder the factory registered for the repo.
 */
export const mainCheckout = async (worktree: string, registered: string): Promise<string | { error: string }> => {
  const r = await run("git", ["-C", worktree, "rev-parse", "--path-format=absolute", "--git-common-dir"], worktree)
  if (!r.ok) return { error: `git rev-parse failed: ${r.out}` }
  // git prints C:/ paths on Windows; resolve gives the native form.
  const checkout = path.resolve(path.dirname(r.out))
  return real(checkout) === real(registered)
    ? checkout
    : { error: `main checkout ${checkout} is not the registered repo folder ${registered}` }
}

/** R3a: why the main checkout is not pulled (not clean, not on main), or null. Never stashes. */
export const r3aBlocker = async (checkout: string, main = "main"): Promise<string | null> => {
  const branch = await run("git", ["-C", checkout, "rev-parse", "--abbrev-ref", "HEAD"], checkout)
  if (!branch.ok) return `git failed in ${checkout}: ${branch.out}`
  if (branch.out !== main) return `${checkout} is on ${branch.out}, not ${main}`
  const status = await run("git", ["-C", checkout, "status", "--porcelain"], checkout)
  if (!status.ok) return `git status failed in ${checkout}: ${status.out}`
  return status.out ? `${checkout} has uncommitted changes` : null
}

export type MergeInput = {
  worktree: string
  repo: string
  branch: string
  /** The branch has a ship grant (the human's or R14's). */
  shipGranted: boolean
}

export type MergeResult = {
  merged: boolean
  pr?: string
  reason?: string
  pull?: string
  sha?: string | null
}

/** R3: squash-merge the conversation's PR when every condition holds, then pull the main checkout (R3a). */
export const mergePr = async (m: MergeInput): Promise<MergeResult> => {
  if (!ruleOn("r3")) return { merged: false, reason: "rule R3 (automatic merge) is off; the human merges" }
  if (!m.branch.startsWith("factory/"))
    return { merged: false, reason: `only factory/* branches merge; on ${m.branch}` }
  if (!m.shipGranted) return { merged: false, reason: `no accepted ship approval for ${m.branch}` }
  const fields =
    "number,url,state,isDraft,headRefName,headRefOid,baseRefName,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup"
  const view = await run("gh", ["pr", "view", m.branch, "--json", fields], m.worktree)
  if (!view.ok) return { merged: false, reason: `gh pr view failed: ${view.out.split("\n")[0]}` }
  const pr = JSON.parse(view.out) as PrView
  const blockers = r3Blockers(pr, m.branch, await defaultBranch(m.repo))
  if (blockers.length) return { merged: false, pr: pr.url, reason: blockers.join("; ") }
  // Pin the checked commit: a push after the check makes the merge fail instead of merging unchecked code.
  const pin = pr.headRefOid ? ["--match-head-commit", pr.headRefOid] : []
  const merged = await run("gh", ["pr", "merge", String(pr.number), "--squash", ...pin], m.worktree, 120_000)
  if (!merged.ok)
    return {
      merged: false,
      pr: pr.url,
      reason: `gh pr merge failed: ${merged.out.split("\n")[0]}`,
    }
  return {
    merged: true,
    pr: pr.url,
    sha: await mergeCommit(m.worktree, String(pr.number)),
    pull: await pullMain(m.worktree, m.repo),
  }
}

/** After a merge: `git pull --rebase origin main` in the main checkout, or why it was not pulled. */
export const pullMain = async (worktree: string, repo: string): Promise<string> => {
  const checkout = await mainCheckout(worktree, repo)
  if (typeof checkout !== "string") return `not pulled: ${checkout.error}`
  const main = await defaultBranch(checkout)
  const blocked = await r3aBlocker(checkout, main)
  if (blocked) return `not pulled: ${blocked}`
  const pull = await run("git", ["-C", checkout, "pull", "--ff-only", "origin", main], checkout, 120_000)
  return pull.ok ? `pulled ${checkout}` : `pull failed in ${checkout}: ${pull.out.split("\n")[0]}`
}

// ---------- R27: code relays the human's answer ----------

/** The text a reporting conversation gets when its decision is answered; no global coordinator turn. */
export const relayText = (a: Approval): string =>
  `[decision ${a.id} answered${a.answeredBy ? ` by ${a.answeredBy}` : ""}] "${a.title}": ${a.answer}${a.note ? `\nNote: ${a.note}` : ""}\nContinue accordingly.`

// ---------- R15, R16, R17: CI on main and one merge at a time ----------

/** Per repo: main is red (R15; only its fix conversation may merge), or a merge waits for main CI (R17). */
export type RepoHold = {
  red?: { fixThread: string | null; since: number }
  /** A merge is running now (set before it starts, so two never run at once). */
  merging?: { threadId: string; at: number }
  /** `reservedFor`: the waiting conversation told to merge next; only it passes the hold. */
  settling?: { pr: string; sha: string; at?: number; reservedFor?: string }
  /** Conversations whose merge_pr was held; told to call it again when the hold ends. */
  waiting?: string[]
}

/** Merge holds per repo, saved in cos.db so a restart keeps them (with `root`; in memory without). */
export class RepoGates {
  private readonly holds = new Map<string, RepoHold>()
  private readonly db: Database | null
  constructor(root?: string) {
    this.db = root ? openCosDb(root, "repoHolds") : null
    if (!this.db) return
    const rows = this.db.query("SELECT repo, data FROM repo_holds").all() as {
      repo: string
      data: string
    }[]
    for (const r of rows) this.holds.set(r.repo, JSON.parse(r.data) as RepoHold)
  }
  get(repo: string): RepoHold {
    return this.holds.get(repo) ?? {}
  }
  set(repo: string, h: RepoHold): void {
    if (!h.red && !h.settling && !h.merging && !h.waiting?.length) {
      this.holds.delete(repo)
      this.db?.run("DELETE FROM repo_holds WHERE repo = ?", [repo])
    } else {
      this.holds.set(repo, h)
      this.db?.run("INSERT OR REPLACE INTO repo_holds (repo, data) VALUES (?, ?)", [repo, JSON.stringify(h)])
    }
  }
  /** Remember a conversation whose merge was held. */
  wait(repo: string, threadId: string): void {
    const h = this.get(repo)
    if (!h.waiting?.includes(threadId)) this.set(repo, { ...h, waiting: [...(h.waiting ?? []), threadId] })
  }
  all(): [string, RepoHold][] {
    return [...this.holds]
  }
}

/** Why merge_pr must wait in this repo, or null. The fix conversation of a red main may merge (R15). */
export const mergeHold = (h: RepoHold, threadId: string | null): string | null => {
  if (h.red && h.red.fixThread !== threadId)
    return "CI on main is red (rule R15); only its fix conversation merges until main is green. The factory tells you when to call merge_pr again; report nothing until then."
  if (h.merging && h.merging.threadId !== threadId)
    return "Another PR in this repo is merging now (rule R17). The factory tells you when to call merge_pr again; report nothing until then."
  if (h.settling && h.settling.reservedFor !== threadId)
    return `PR ${h.settling.pr} was just merged; one merge at a time (rule R17). The factory tells you when CI on main is green; then call merge_pr again.`
  return null
}

/** The repo's default branch from origin/HEAD (e.g. main or master); "main" when git cannot tell. */
export const defaultBranch = async (repo: string): Promise<string> => {
  const r = await run("git", ["-C", repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], repo, 10_000)
  return r.ok && r.out.startsWith("origin/") ? r.out.slice("origin/".length) : "main"
}

/** R15: the check state of main without Dependabot update runs, which a code change cannot fix. */
export const mainCheckState = (runs: (Check & { name?: string })[]): string =>
  checksState(runs.filter((check) => check.name !== "Dependabot"))

/** The check state of the newest commit on the default branch, or null when gh cannot tell (no GitHub remote). */
export const mainChecks = async (repo: string): Promise<{ sha: string; state: string } | null> => {
  const sha = await run(
    "git",
    ["-C", repo, "ls-remote", "origin", `refs/heads/${await defaultBranch(repo)}`],
    repo,
    30_000,
  )
  const head = sha.ok ? sha.out.split(/\s/)[0] : ""
  if (!head) return null
  const runs = await run(
    "gh",
    [
      "api",
      `repos/{owner}/{repo}/commits/${head}/check-runs`,
      "--jq",
      '[.check_runs[] | {name: .name, status: (.status|ascii_upcase), conclusion: ((.conclusion // "")|ascii_upcase)}]',
    ],
    repo,
    30_000,
  )
  return runs.ok ? { sha: head, state: mainCheckState(JSON.parse(runs.out) as (Check & { name?: string })[]) } : null
}

/** The merge commit of a merged PR, for R17's wait on main CI. */
export const mergeCommit = async (worktree: string, pr: string): Promise<string | null> => {
  const r = await run("gh", ["pr", "view", pr, "--json", "mergeCommit", "--jq", ".mergeCommit.oid"], worktree)
  return r.ok && r.out ? r.out : null
}

/** R17: a merge hold whose main CI never finished (skipped, path-filtered) ends after this long. */
export const SETTLE_MAX_MS = 30 * 60_000

/** R17: release the hold when main is green, or when it is not red and the hold is older than SETTLE_MAX_MS. */
export const settleDone = (state: string, since: number | undefined, now: number): boolean =>
  state === "SUCCESS" || (state !== "FAILURE" && since !== undefined && now - since > SETTLE_MAX_MS)

// ---------- R24: same blocker twice ----------

/** A blocked report as a comparable key: gaps (else summary), lower case, without numbers, hashes and spacing. */
export const blockerKey = (gaps: readonly string[], summary: string): string =>
  (gaps.length ? gaps.join(" | ") : summary)
    .toLowerCase()
    .replace(/\b[0-9a-f]{7,40}\b/g, "")
    .replace(/\d+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400)

// ---------- R26: duplicate task ----------

export const taskKey = (task: string): string =>
  task
    .replace(/^\[from the global coordinator\]\s*/i, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()

/** R26: the same task, exactly (case and spacing aside). */
export const sameTask = (a: string, b: string): boolean => taskKey(a) === taskKey(b)

// ---------- R28: model errors across workers ----------

const MODEL_ERROR =
  /\b(401|403|429|unauthori[sz]ed|forbidden|rate.?limit|too many requests|quota|auth(entication)? (failed|error|required)|token expired)\b/i
export const isModelError = (message: string): boolean => MODEL_ERROR.test(message)

/** Workers with a model error in the window; R28 holds new workers at `min` or more. */
export const modelErrorWorkers = (
  errors: readonly { worker: string; at: number }[],
  now: number,
  windowMs: number,
): string[] => [...new Set(errors.filter((e) => now - e.at <= windowMs).map((e) => e.worker))]

// ---------- R25: idle and not reported ----------

export type IdleState = {
  /** The sub-coordinator is idle, with no running worker of its own. */
  idle: boolean
  quietMs: number
  /** The PR of its branch is merged (or, with no PR, its last report was done). */
  done: boolean
  /** It reported after its last turn started. */
  reported: boolean
}

export const r25Action = (s: IdleState, quietMs: number): "archive" | "report" | null =>
  !s.idle || s.quietMs < quietMs ? null : s.done ? "archive" : s.reported ? null : "report"

// ---------- R6, R7, R8: worker issues the rules handle in code ----------

export type IssueKind = "error" | "stalled" | "failing-tools" | "off-track" | "uncollected"
export type IssueAction = "nudge" | "stop" | "to-owner" | "to-human" | "warn-owner" | null

/**
 * What the rules do with one supervisor issue, given how often this worker had it before.
 * R6 stalled: nudge once, then stop. R7 failing tools: errors to the owner, again to the human. R8 off-track: tell
 * the owner (never stops the worker; offTrackStreak decides when the issue exists).
 * Other kinds (error, uncollected) go to their owner as before (null).
 */
/**
 * R6: nudges this stall already had: 1 when the worker was nudged and did nothing since (its last activity is the
 * nudge itself, or the session echoing it within NUDGE_ECHO_MS), else 0 (a new stall after real work starts over).
 */
export const NUDGE_ECHO_MS = 30_000
export const stallNudges = (nudgedAt: number | undefined, lastActivity: number): number =>
  nudgedAt !== undefined && lastActivity <= nudgedAt + NUDGE_ECHO_MS ? 1 : 0

export const issueAction = (kind: IssueKind, seenBefore: number, on: (r: RuleId) => boolean): IssueAction => {
  if (kind === "stalled" && on("r6")) return seenBefore === 0 ? "nudge" : "stop"
  if (kind === "failing-tools" && on("r7")) return seenBefore === 0 ? "to-owner" : "to-human"
  if (kind === "off-track" && on("r8")) return "warn-owner"
  return null
}

/** Steps R8 never scores: their workers run long checks whose output reads like no progress. */
const R8_EXEMPT_STEPS = new Set(["verify", "evaluate", "security", "review"])

/** R8 scores a worker only when it is not a gate or check worker and no tool call is running. */
export const r8Scores = (w: { step: string | null; toolsInFlight: number }, isGateWorker: boolean): boolean =>
  !isGateWorker && w.toolsInFlight === 0 && !R8_EXEMPT_STEPS.has(w.step ?? "")

/** R8 low-score streaks: the issue exists on the second low score in a row, once per streak. */
export class OffTrack {
  private readonly streak = new Map<string, number>()
  /** Record one score; true when this score starts an R8 issue (exactly the second low score in a row). */
  score(worker: string, p: number, below = 0.3): boolean {
    const n = p < below ? (this.streak.get(worker) ?? 0) + 1 : 0
    this.streak.set(worker, n)
    return n === 2
  }
  forget(live: (id: string) => boolean): void {
    for (const id of this.streak.keys()) if (!live(id)) this.streak.delete(id)
  }
}

// ---------- R12: goal cost alert ----------

/** R12: alert once when a goal's spend reaches `share` of its limit (100% is the existing goal pause). */
export const costAlert = (spent: number, limit: number, share: number, alerted: boolean): boolean =>
  !alerted && limit > 0 && spent >= limit * share && spent < limit

// ---------- Typed PR events ----------

export type PrState = "green" | "red" | "pending" | "merged" | "closed"

export const prState = (state: string, checks: string): PrState =>
  state === "MERGED"
    ? "merged"
    : state !== "OPEN"
      ? "closed"
      : checks === "SUCCESS" || checks === "NONE"
        ? "green"
        : checks === "FAILURE"
          ? "red"
          : "pending"

/** The typed event for a change of PR state, or null when nothing worth an event changed. */
export const prEvent = (
  before: PrState | undefined,
  now: PrState,
): "pr-green" | "pr-red" | "merged" | "closed" | null =>
  before === now
    ? null
    : now === "green"
      ? "pr-green"
      : now === "red"
        ? "pr-red"
        : now === "merged"
          ? "merged"
          : now === "closed"
            ? "closed"
            : null

// ---------- Persistent rule state ----------

/** Small rule state that must survive a restart (PR states, report times, alerts), as JSON by namespace and key. */
export class CosState {
  private readonly db: Database
  constructor(root: string) {
    this.db = openCosDb(root, "ruleState")
  }
  /** A Map-like view of one namespace, written through to SQLite. */
  map<V>(ns: string): {
    get(k: string): V | undefined
    set(k: string, v: V): void
    delete(k: string): void
    keys(): string[]
  } {
    const cache = new Map<string, V>()
    const rows = this.db.query("SELECT key, value FROM rule_state WHERE ns = ?").all(ns) as {
      key: string
      value: string
    }[]
    for (const row of rows) cache.set(row.key, JSON.parse(row.value) as V)
    return {
      get: (k) => cache.get(k),
      set: (k, v) => {
        cache.set(k, v)
        this.db.run("INSERT OR REPLACE INTO rule_state (ns, key, value) VALUES (?, ?, ?)", [ns, k, JSON.stringify(v)])
      },
      delete: (k) => {
        cache.delete(k)
        this.db.run("DELETE FROM rule_state WHERE ns = ? AND key = ?", [ns, k])
      },
      keys: () => [...cache.keys()],
    }
  }
}

// ---------- PR state per repo (one gh call per repo) ----------

export type BranchPr = { number: number; url: string; state: string; checks: string }

/** The newest same-repository PR of every branch, in one `gh pr list` call; null when gh fails. */
export const repoPrs = async (repo: string): Promise<Map<string, BranchPr> | null> => {
  const r = await run(
    "gh",
    [
      "pr",
      "list",
      "--state",
      "all",
      "--limit",
      "200",
      "--json",
      "number,url,state,headRefName,isCrossRepository,statusCheckRollup",
    ],
    repo,
  )
  if (!r.ok) return null
  const out = new Map<string, BranchPr>()
  const list = JSON.parse(r.out) as {
    number: number
    url: string
    state: string
    headRefName: string
    isCrossRepository: boolean
    statusCheckRollup: Check[] | null
  }[]
  for (const p of list) {
    // A branch name identifies Factory work only within the registered repository.
    if (p.isCrossRepository !== false) continue
    if (!out.has(p.headRefName) || out.get(p.headRefName)!.number < p.number)
      out.set(p.headRefName, {
        number: p.number,
        url: p.url,
        state: p.state,
        checks: checksState(p.statusCheckRollup ?? []),
      })
  }
  return out
}
