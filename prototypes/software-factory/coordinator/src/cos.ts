// Chief of Staff rules (ADR 0008). Each rule is code: a pure check plus the action the service takes.
// Every action the rules take is written to the ledger (cos.db), the Chief of Staff's memory.
import { Database } from "bun:sqlite"
import { execFile } from "node:child_process"
import { realpathSync } from "node:fs"
import path from "node:path"
import { CONTROLS, type ControlId, type Grade } from "../../shared/accountability.ts"
import { AccountabilityDb, accountabilityCalibration } from "./accountability.ts"
import { classifyAttentionKind, type Approval, type AttentionKind } from "./approvals.ts"
import { factoryConfig, type FactoryConfig } from "./config.ts"
import type { Evaluation } from "./evaluate.ts"
import { GENERAL } from "./folders.ts"
import { loadPrompt } from "./prompt.ts"
import { mergeRiskMatchesHead, nonLowAxes, type MergeRiskAssessment } from "./mergeRisk.ts"
import { checksState, type Check } from "./run.ts"
import { addLessons } from "./sdlc.ts"
import { readInstructions } from "./shadow.ts"
import {
  retirementConfigChange,
  yieldAdvisoryReason,
  type YieldAdvisory,
  type YieldRow,
  type YieldStore,
} from "./yield.ts"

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
  | "r30"
  | "r31"
  | "r32"
  | "r33"
  | "r34"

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
  blockers:
    "CREATE TABLE IF NOT EXISTS blockers (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, thread_id TEXT NOT NULL, repo TEXT, kind TEXT NOT NULL, key TEXT NOT NULL, sample TEXT NOT NULL)",
} as const

const openCosDb = (root: string, schema: keyof typeof COS_SCHEMAS): Database => {
  const db = new Database(path.join(root, "cos.db"), { create: true })
  db.run("PRAGMA journal_mode = WAL")
  db.run("PRAGMA busy_timeout = 5000")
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
export const r1Pick = (
  a: Approval,
  threshold: number,
  isProposal: boolean,
  cosOpened = false,
  coveredThreshold = 0.7,
): string | null => {
  // Decisions marked human-only, or opened by a CoS event turn (no CoS -> R1 -> CoS loop), are for the human.
  if (a.humanOnly || cosOpened) return null
  const s = a.shadow
  // Decisions the rules themselves open (R24) are for the human.
  if (a.status !== "pending" || !s || isProposal || a.context.startsWith("Chief of Staff")) return null
  if (R1_EXCLUDED_TOPICS.has(a.topic ?? "other")) return null
  if (R1_EXCLUDED_WORDS.test([a.title, ...a.options].join(" "))) return null
  if (
    s.pick === null ||
    s.confidence < threshold ||
    s.covered === undefined ||
    s.covered < coveredThreshold ||
    !a.options.includes(s.pick)
  )
    return null
  return s.pick
}

// ---------- R30: human-attention backpressure ----------

/** R30: hold new conversations and non-finish workers when pending human decisions reach the cap. */
export const attentionBackpressure = (pendingCount: number, maxPending: number): string | null => {
  if (maxPending <= 0 || pendingCount < maxPending) return null
  return `Human attention queue has ${pendingCount} pending decision${pendingCount === 1 ? "" : "s"} (limit ${maxPending}, rule R30). New conversations and non-finish workers wait until decisions are answered.`
}

/** True when a spawn hold reason is an R30 human-attention hold (finish workers may still drain). */
export const isAttentionHold = (reason: string | null): boolean => reason !== null && reason.includes("rule R30")

// ---------- R14: the Chief of Staff grants a ship ----------

/**
 * Why R14 does not grant this ship, or null when it does. The ship request itself was refused unless verify, the
 * security review and every SDLC gate were done (request_approval); R14 adds: the independent evaluator finished and
 * passed every acceptance criterion.
 */
export const r14Blocker = (
  ev: Evaluation | undefined,
  mergeRisk?: MergeRiskAssessment | null,
  c: FactoryConfig = factoryConfig(),
): string | null => {
  if (!ev) return "no independent evaluation"
  if (ev.status !== "done") return `independent evaluation is ${ev.status}`
  if (!ev.verdicts.length) return "independent evaluation has no verdicts"
  const failed = ev.verdicts.filter((v) => v.verdict !== "pass").map((v) => v.id)
  if (failed.length) return `acceptance criteria failed: ${failed.join(", ")}`
  if (c.merge_risk.enabled && c.merge_risk.gate_r14) {
    if (!mergeRisk) return "merge-risk vector is unassessed: no current assessment"
    if (!mergeRisk.assessed || !mergeRisk.autoMergeAllowed)
      return `merge-risk vector requires human review: ${nonLowAxes(mergeRisk).join("; ")}`
  }
  return null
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
  /** True when a human explicitly granted the ship approval (not autonomous R14). */
  humanShipApproved?: boolean
  /** 5-axis merge-risk assessment for R3 autonomous-merge gating. */
  mergeRisk?: MergeRiskAssessment | null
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
  const cfg = factoryConfig()
  const riskGate = cfg.merge_risk.enabled && cfg.merge_risk.gate_r3
  if (riskGate && (!m.mergeRisk || !m.mergeRisk.assessed))
    return {
      merged: false,
      reason: `merge-risk vector is unassessed: ${m.mergeRisk?.assessmentError ?? "no current assessment"}`,
    }
  if (riskGate && m.mergeRisk && !m.mergeRisk.autoMergeAllowed && !m.humanShipApproved) {
    return {
      merged: false,
      reason: `merge-risk vector requires human ship approval: ${nonLowAxes(m.mergeRisk).join("; ")}`,
    }
  }
  const fields =
    "number,url,state,isDraft,headRefName,headRefOid,baseRefName,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup"
  const view = await run("gh", ["pr", "view", m.branch, "--json", fields], m.worktree)
  if (!view.ok) return { merged: false, reason: `gh pr view failed: ${view.out.split("\n")[0]}` }
  const pr = JSON.parse(view.out) as PrView
  if (riskGate && m.mergeRisk && !mergeRiskMatchesHead(m.mergeRisk, pr.headRefOid ?? ""))
    return {
      merged: false,
      pr: pr.url,
      reason: `merge-risk assessment is stale for PR head ${pr.headRefOid ?? "unknown"}; request a new ship approval`,
    }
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

export const MAIN_CANCELLATION_GRACE_MS = 60 * 60_000

type MainCheck = Check & { name?: string }

export type MainChecksResult = { sha: string; state: string; runs: MainCheck[] }

/** R15: main cancellation may be a GitHub retry; after an hour it is a real failure. */
export const mainCheckState = (runs: MainCheck[], firstRedAt?: number, at = Date.now()): string => {
  const relevant = runs.filter((check) => check.name !== "Dependabot")
  const state = checksState(relevant)
  const cancelled = relevant.some((check) => check.conclusion?.toUpperCase() === "CANCELLED")

  return state === "FAILURE" && cancelled && firstRedAt !== undefined && at - firstRedAt < MAIN_CANCELLATION_GRACE_MS
    ? "PENDING"
    : state
}

/** In-memory first red sighting for each default-branch commit, separate by repository. */
export class MainRedSightings {
  private readonly first = new Map<string, number>()

  observe(repo: string, sha: string, rawState: string, at: number): number | undefined {
    const key = `${repo}@${sha}`

    if (rawState === "FAILURE" && !this.first.has(key)) this.first.set(key, at)

    return this.first.get(key)
  }
}

export const pollMainChecks = async (
  repo: string,
  sightings: MainRedSightings,
  deps: {
    mainChecks: (repo: string) => Promise<MainChecksResult | null>
    clock: () => number
  },
): Promise<(MainChecksResult & { rawState: string; firstRedAt?: number }) | null> => {
  const result = await deps.mainChecks(repo)

  if (!result) return null
  const at = deps.clock()
  const rawState = mainCheckState(result.runs)
  const firstRedAt = sightings.observe(repo, result.sha, rawState, at)

  return { ...result, rawState, firstRedAt, state: mainCheckState(result.runs, firstRedAt, at) }
}

/** The check state of the newest commit on the default branch, or null when gh cannot tell (no GitHub remote). */
export const mainChecks = async (repo: string): Promise<MainChecksResult | null> => {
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

  if (!runs.ok) return null
  // SAFETY: gh's --jq projection emits only the MainCheck fields below.
  const checks = JSON.parse(runs.out) as MainCheck[]

  return { sha: head, state: mainCheckState(checks), runs: checks }
}

type R15Thread = { id: string; cleanedAt?: number; archivedAt?: number }

type RedMainDeps = {
  gates: Pick<RepoGates, "get" | "set">
  getThread: (id: string) => R15Thread | undefined
  getFolder: () => { id: string } | undefined
  spawnHeld: () => boolean
  startConversation: (folderId: string, task: string) => Promise<{ threadId: string }>
  clock: () => number
  beforeStart?: (sha: string) => void | Promise<void>
  started?: (threadId: string, sha: string) => void
}

/** Remove the red hold after main is green or has no checks. */
export const releaseRedMain = (
  repo: string,
  main: { state: string; sha?: string },
  gates: Pick<RepoGates, "get" | "set">,
): boolean => {
  if (main.state !== "SUCCESS" && main.state !== "NONE") return false
  const hold = gates.get(repo)

  if (!hold.red) return false
  const { red: _red, ...rest } = hold
  gates.set(repo, rest)

  return true
}

const keepMainHold = (gates: Pick<RepoGates, "get">, repo: string): RepoHold => {
  const current = gates.get(repo)
  const kept: RepoHold = {}

  if (current.merging) kept.merging = current.merging

  if (current.waiting) kept.waiting = current.waiting

  return kept
}

const liveRedMainFix = (hold: RepoHold, getThread: RedMainDeps["getThread"]): R15Thread | undefined => {
  if (!hold.red?.fixThread) return undefined
  const fix = getThread(hold.red.fixThread)

  return fix && !fix.cleanedAt && !fix.archivedAt ? fix : undefined
}

const startRedMainFix = async (
  repo: string,
  main: { sha: string; state: string },
  deps: RedMainDeps,
): Promise<"started" | "blocked"> => {
  const hold = deps.gates.get(repo)
  await deps.beforeStart?.(main.sha)
  const folder = deps.getFolder()

  if (!folder || deps.spawnHeld()) return "blocked"
  const task = `Fix CI on main (Chief of Staff rule R15). The newest commit on main, ${main.sha}, has failing checks. Diagnose with \`gh run list --branch main\` and \`gh run view <id> --log-failed\`, fix the cause in this worktree, verify, ship and merge with merge_pr. Keep the change to the CI failure only.`
  const info = await deps.startConversation(folder.id, task)
  deps.gates.set(repo, {
    ...keepMainHold(deps.gates, repo),
    red: { fixThread: info.threadId, since: hold.red?.since ?? deps.clock() },
  })
  deps.started?.(info.threadId, main.sha)

  return "started"
}

export const redMainPoll = async (
  repo: string,
  main: { sha: string; state: string },
  deps: RedMainDeps,
): Promise<"held" | "started" | "blocked" | null> => {
  if (main.state !== "FAILURE") return null
  const hold = deps.gates.get(repo)
  const fix = liveRedMainFix(hold, deps.getThread)

  if (!fix) return startRedMainFix(repo, main, deps)

  deps.gates.set(repo, { ...keepMainHold(deps.gates, repo), red: hold.red! })

  return "held"
}

/** The merge commit of a merged PR, for R17's wait on main CI. */
export const mergeCommit = async (worktree: string, pr: string): Promise<string | null> => {
  const r = await run("gh", ["pr", "view", pr, "--json", "mergeCommit", "--jq", ".mergeCommit.oid"], worktree)
  return r.ok && r.out ? r.out : null
}

/** R17: a merge hold whose main CI never finished (skipped, path-filtered) ends after this long. */
export const SETTLE_MAX_MS = 30 * 60_000

/** R17: release on effective green, or time out only when the raw check state is not a failure. */
export const settleDone = (
  main: { state: string; rawState: string },
  since: number | undefined,
  now: number,
): boolean =>
  main.state === "SUCCESS" || (main.rawState !== "FAILURE" && since !== undefined && now - since > SETTLE_MAX_MS)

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

// ---------- Attention metrics (ops / taste / accountability) ----------

export type AttentionBucketStats = {
  pending: number
  answered: number
  humanAnswered: number
  autoAnswered: number
  medianWaitMs: number | null
  avgWaitMs: number | null
  shadowScored: number
  shadowMatched: number
  shadowAccuracy: number | null
}

export type AttentionSummary = {
  totalPending: number
  byKind: Record<AttentionKind, AttentionBucketStats>
}

const emptyBucket = (): AttentionBucketStats => ({
  pending: 0,
  answered: 0,
  humanAnswered: 0,
  autoAnswered: 0,
  medianWaitMs: null,
  avgWaitMs: null,
  shadowScored: 0,
  shadowMatched: 0,
  shadowAccuracy: null,
})

const median = (nums: number[]): number | null => {
  if (!nums.length) return null
  const s = [...nums].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid]! : Math.round((s[mid - 1]! + s[mid]!) / 2)
}

/** Per-attention-kind volume, wait time, auto-answer rate, and shadow accuracy over decisions. */
export const attentionSummary = (items: readonly Approval[], sinceMs = 0): AttentionSummary => {
  const byKind: Record<AttentionKind, AttentionBucketStats> = {
    ops: emptyBucket(),
    taste: emptyBucket(),
    accountability: emptyBucket(),
  }
  const waits: Record<AttentionKind, number[]> = { ops: [], taste: [], accountability: [] }
  let totalPending = 0
  for (const a of items) {
    if (sinceMs > 0 && a.createdAt < sinceMs) continue
    const k = a.attentionKind ?? classifyAttentionKind(a)
    const b = byKind[k]
    if (a.status === "pending") {
      b.pending++
      totalPending++
    } else {
      b.answered++
      if (a.answeredBy) b.autoAnswered++
      else b.humanAnswered++
      if (a.answeredAt !== null && a.answeredAt >= a.createdAt) waits[k].push(a.answeredAt - a.createdAt)
      if (a.shadow?.pick) {
        b.shadowScored++
        if (a.shadow.pick === a.answer) b.shadowMatched++
      }
    }
  }
  for (const k of ["ops", "taste", "accountability"] as const) {
    const b = byKind[k]
    const w = waits[k]
    b.medianWaitMs = median(w)
    b.avgWaitMs = w.length ? Math.round(w.reduce((s, x) => s + x, 0) / w.length) : null
    b.shadowAccuracy = b.shadowScored ? Number((b.shadowMatched / b.shadowScored).toFixed(4)) : null
  }
  return { totalPending, byKind }
}

// ---------- Recurring blocker store & R33 ----------

export type BlockerCluster = {
  key: string
  kind: AttentionKind
  count: number
  threadCount: number
  threads: string[]
  repos: string[]
  latestAt: number
  sample: string
}

type RawBlockerRow = {
  id: number
  at: number
  thread_id: string
  repo: string | null
  kind: AttentionKind
  key: string
  sample: string
}

/** Persistent store of reported blockers across threads for R33 host-friction clustering. */
export class BlockerStore {
  private readonly db: Database
  constructor(root: string) {
    this.db = openCosDb(root, "blockers")
  }
  record(entry: {
    threadId: string
    repo?: string | null
    kind: AttentionKind
    key: string
    sample: string
    at?: number
  }): void {
    const k = entry.key.trim()
    if (!k) return
    this.db.run("INSERT INTO blockers (at, thread_id, repo, kind, key, sample) VALUES (?, ?, ?, ?, ?, ?)", [
      entry.at ?? Date.now(),
      entry.threadId,
      entry.repo ?? null,
      entry.kind,
      k,
      entry.sample.slice(0, 400),
    ])
  }
  prune(days = 90): void {
    this.db.run("DELETE FROM blockers WHERE at < ?", [Date.now() - days * 86_400_000])
  }
  clusters(opts?: { sinceMs?: number; kind?: AttentionKind; minCount?: number }): BlockerCluster[] {
    const sinceMs = opts?.sinceMs ?? 0
    const clauses: string[] = []
    const params: (string | number)[] = []
    if (sinceMs > 0) {
      clauses.push("at >= ?")
      params.push(sinceMs)
    }
    if (opts?.kind) {
      clauses.push("kind = ?")
      params.push(opts.kind)
    }
    const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""
    const rows = this.db.query(`SELECT * FROM blockers${where} ORDER BY at ASC`).all(...params) as RawBlockerRow[]

    type Acc = {
      key: string
      kind: AttentionKind
      count: number
      threads: Set<string>
      repos: Set<string>
      latestAt: number
      sample: string
    }
    const map = new Map<string, Acc>()
    for (const r of rows) {
      const mk = `${r.kind}:${r.key}`
      let a = map.get(mk)
      if (!a) {
        a = {
          key: r.key,
          kind: r.kind,
          count: 0,
          threads: new Set(),
          repos: new Set(),
          latestAt: 0,
          sample: r.sample,
        }
        map.set(mk, a)
      }
      a.count++
      a.threads.add(r.thread_id)
      if (r.repo) a.repos.add(r.repo)
      if (r.at >= a.latestAt) {
        a.latestAt = r.at
        a.sample = r.sample
      }
    }
    const minCount = opts?.minCount ?? 1
    return [...map.values()]
      .filter((a) => a.count >= minCount)
      .map((a) => ({
        key: a.key,
        kind: a.kind,
        count: a.count,
        threadCount: a.threads.size,
        threads: [...a.threads],
        repos: [...a.repos],
        latestAt: a.latestAt,
        sample: a.sample,
      }))
      .sort((a, b) => b.count - a.count || b.threadCount - a.threadCount || b.latestAt - a.latestAt)
  }
}

const blockerStores = new Map<string, BlockerStore>()
export const blockersOf = (root: string): BlockerStore => {
  let s = blockerStores.get(root)
  if (!s) {
    s = new BlockerStore(root)
    blockerStores.set(root, s)
  }
  return s
}

/** R33: weekly digest of recurring hands-on ops blockers across conversations, with optional infra-PR proposals. */
export const r33Tick = (opts: {
  blockers: BlockerStore
  state: CosState
  ledger: Ledger
  notify: (digest: string, clusters: BlockerCluster[]) => void
  proposeInfraPr?: (cluster: BlockerCluster) => void
  now?: number
  force?: boolean
  publish?: (e: LedgerEntry) => void
}): { ran: boolean; clusters: number } => {
  const now = opts.now ?? Date.now()
  const st = opts.state.map<number>("r33")
  const last = st.get("lastRun") ?? 0
  if (!opts.force && last && now - last < R31_WEEK) return { ran: false, clusters: 0 }
  st.set("lastRun", now)
  const found = opts.blockers
    .clusters({ sinceMs: now - 14 * 86_400_000, kind: "ops", minCount: 2 })
    .filter((cluster) => cluster.threadCount >= 2)
    .slice(0, 10)
  if (found.length) {
    const lines = found.map((c) =>
      loadPrompt("cos/r33-blocker", {
        key: c.key,
        count: String(c.count),
        threads: String(c.threadCount),
        sample: c.sample,
      }).trim(),
    )
    opts.notify(lines.join("\n"), found)
    if (opts.proposeInfraPr) {
      for (const cluster of found) {
        if (cluster.count >= 3 && cluster.threadCount >= 2) opts.proposeInfraPr(cluster)
      }
    }
  }
  const entry = opts.ledger.add(
    {
      rule: "R33",
      threadId: null,
      action: "weekly ops blocker digest",
      result: "done",
      detail: found.length ? `${found.length} recurring ops cluster(s)` : "no recurring ops blockers",
    },
    now,
  )
  opts.publish?.(entry)
  return { ran: true, clusters: found.length }
}

// ---------- R32: weekly INSTRUCTIONS.md distillation ----------

/** Distill repeated human answers where Jev missed or had low coverage into candidate INSTRUCTIONS.md bullets. */
export const distillInstructionRules = (
  approvals: readonly Approval[],
  existingInstructions: string,
  coveredThreshold = 0.7,
  minRepeats = 2,
  maxRules = 3,
  ignoredInstructions: readonly string[] = [],
): string[] => {
  const existing = new Set(
    [...existingInstructions.split("\n"), ...ignoredInstructions]
      .map((l) => l.trim().replace(/\s+/g, " ").toLowerCase())
      .filter(Boolean),
  )
  type Group = {
    topic: string
    kind: AttentionKind
    pattern: string
    answer: string
    count: number
  }
  const groups = new Map<string, Group>()
  for (const a of approvals) {
    if (a.status !== "answered" || a.answeredBy || a.humanOnly || a.answer === null) continue
    // Focus on decisions Jev got wrong, had low coverage on, or could not score.
    if (a.shadow && a.shadow.covered === undefined) continue
    const missed = !a.shadow || a.shadow.pick !== a.answer || a.shadow.covered! < coveredThreshold
    if (!missed) continue
    const topic = a.topic ?? "other"
    if (R1_EXCLUDED_TOPICS.has(topic)) continue
    const pattern = blockerKey([], a.title)
    if (!pattern) continue
    const kind = a.attentionKind ?? classifyAttentionKind(a)
    const key = `${topic}|${kind}|${pattern}|${a.answer.trim().toLowerCase()}`
    const g = groups.get(key)
    if (g) g.count++
    else groups.set(key, { topic, kind, pattern, answer: a.answer.trim(), count: 1 })
  }
  const rules: string[] = []
  for (const g of [...groups.values()].sort((a, b) => b.count - a.count || a.pattern.localeCompare(b.pattern))) {
    if (g.count < minRepeats) continue
    const line = loadPrompt("cos/r32-rule", {
      topic: g.topic,
      kind: g.kind,
      pattern: g.pattern,
      answer: g.answer,
      count: String(g.count),
    }).trim()
    const norm = line.replace(/\s+/g, " ").toLowerCase()
    if (existing.has(norm)) continue
    existing.add(norm)
    rules.push(line)
    if (rules.length >= maxRules) break
  }
  return rules
}

/** R32: weekly, distill repeated human answers and shadow misses into an INSTRUCTIONS.md proposal. */
export const r32Tick = async (opts: {
  approvals: readonly Approval[]
  state: CosState
  ledger: Ledger
  propose: (additions: string[], reason: string) => Promise<void> | void
  instructions?: string
  ignoredInstructions?: readonly string[]
  coveredThreshold?: number
  now?: number
  force?: boolean
  publish?: (e: LedgerEntry) => void
}): Promise<{ ran: boolean; rules: number }> => {
  const now = opts.now ?? Date.now()
  const st = opts.state.map<number>("r32")
  const last = st.get("lastRun") ?? 0
  if (!opts.force && last && now - last < R31_WEEK) return { ran: false, rules: 0 }
  st.set("lastRun", now)
  const additions = distillInstructionRules(
    opts.approvals,
    opts.instructions ?? readInstructions(),
    opts.coveredThreshold ?? factoryConfig().cos.auto_answer_covered,
    2,
    3,
    opts.ignoredInstructions,
  )
  if (additions.length) {
    await opts.propose(
      additions,
      `Distilled ${additions.length} repeated human preference${additions.length === 1 ? "" : "s"} where Jev missed or had low coverage (rule R32).`,
    )
  }
  const entry = opts.ledger.add(
    {
      rule: "R32",
      threadId: null,
      action: "weekly instructions distillation",
      result: "done",
      detail: additions.length ? `proposed ${additions.length} rule(s)` : "no repeated misses",
    },
    now,
  )
  opts.publish?.(entry)
  return { ran: true, rules: additions.length }
}

// ---------- R34: weekly low-yield gate/lens retirement ----------

const R34_COOLDOWN_MS = 30 * 86_400_000

/** R34: weekly, propose tuning or retiring SDLC gates and lenses below the yield floor. */
export const r34Tick = (opts: {
  yieldStore: YieldStore
  config: FactoryConfig
  state: CosState
  ledger: Ledger
  proposeConfig: (key: string, value: number | boolean, reason: string, row: YieldRow) => void
  notify?: (advisories: YieldAdvisory[]) => void
  now?: number
  force?: boolean
  publish?: (e: LedgerEntry) => void
}): { ran: boolean; proposed: number } => {
  const now = opts.now ?? Date.now()
  const st = opts.state.map<number>("r34")
  const last = st.get("lastRun") ?? 0
  if (!opts.force && last && now - last < R31_WEEK) return { ran: false, proposed: 0 }
  st.set("lastRun", now)
  const candidates = opts.yieldStore.lowYieldCandidates(
    opts.config.cos.yield_min_runs,
    opts.config.cos.yield_retire_rate,
  )
  let proposed = 0
  const advisories: YieldAdvisory[] = []
  for (const row of candidates) {
    const stateKey = `proposed:${row.kind}:${row.name}`
    const prev = st.get(stateKey) ?? 0
    if (!opts.force && prev && now - prev < R34_COOLDOWN_MS) continue
    const change = retirementConfigChange(row, opts.config)
    const pct = `${(row.catchRate * 100).toFixed(1)}%`
    const reason = `${row.kind} "${row.name}" caught issues in ${row.catches}/${row.completedRuns} completed selected runs (${pct}, <= ${(opts.config.cos.yield_retire_rate * 100).toFixed(1)}% floor); ${row.failedRuns} selected run(s) failed and are excluded from catch rate; total cost $${row.totalCostUsd.toFixed(2)} (rule R34).`
    st.set(stateKey, now)
    if (change) {
      opts.proposeConfig(change.key, change.value, reason, row)
      proposed++
    } else {
      advisories.push({ row, reason: yieldAdvisoryReason(row) })
    }
  }
  if (advisories.length) opts.notify?.(advisories)
  const entry = opts.ledger.add(
    {
      rule: "R34",
      threadId: null,
      action: "weekly gate yield check",
      result: "done",
      detail:
        proposed || advisories.length ? `proposed ${proposed}, advisory ${advisories.length}` : "all gates above floor",
    },
    now,
  )
  opts.publish?.(entry)
  return { ran: true, proposed }
}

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

export const r25ProtectedFix = (threadId: string, gates: Pick<RepoGates, "all">): boolean =>
  gates.all().some(([, hold]) => hold.red?.fixThread === threadId)

/** Apply R25 once for a thread. Red-main fixes are intentionally excluded before any R25 latch. */
export const sweepR25Thread = async <T extends { id: string; archivedAt?: number; cleanedAt?: number }>(
  thread: T,
  state: IdleState,
  quietMs: number,
  deps: {
    gates: Pick<RepoGates, "all">
    archive: (thread: T) => void
    clean?: (thread: T) => Promise<void>
    report?: (thread: T) => void
    observed?: () => void
  },
): Promise<"archive" | "report" | null> => {
  if (r25ProtectedFix(thread.id, deps.gates)) return null
  deps.observed?.()
  const action = r25Action(state, quietMs)

  if (action === "archive") {
    deps.archive(thread)

    if (!thread.cleanedAt) await deps.clean?.(thread)
  } else if (action === "report") deps.report?.(thread)

  return action
}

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
