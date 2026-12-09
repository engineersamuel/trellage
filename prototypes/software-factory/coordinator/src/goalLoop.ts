// Goal loops (docs/adr/0007-factory-goal-loops.md). A goal is one objective in one repo. Each loop is a fresh
// sub-coordinator session in the goal's one conversation (same worktree, branch and PR). After every report_up the
// coordinator updates the goal state and decides, in code: done, wait for checks, ask the human, or the next loop.
import { execFile, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { ChecksState, GoalArchiveEntry, GoalBacktrack, GoalLoop, GoalState, Verdict } from "../../shared/goal.ts"
import { factoryConfig, type FactoryConfig } from "./config.ts"
import { loadPrompt } from "./prompt.ts"

export type { GoalArchiveEntry, GoalBacktrack, GoalLoop, GoalState }

/** Loops in a row with no progress before the goal pauses and asks the human. */
export const NO_PROGRESS_LIMIT = 2

/**
 * What starting a goal does: a goal with a live worktree resumes its conversation; one whose first prompt never
 * arrived (a failed delivery leaves no message) gets the prompt again, or it would wait forever as "not started".
 */
export const startAction = (p: {
  hasState: boolean
  liveWorktree: boolean
  messageCount: number
}): "new" | "resume" | "resend" => (!p.hasState || !p.liveWorktree ? "new" : p.messageCount > 0 ? "resume" : "resend")

/** One file per goal under `$SF_STATE_DIR/goal-state/`, written atomically. */
export class GoalStates {
  private readonly dir: string
  constructor(root: string) {
    this.dir = path.join(root, "goal-state")
    mkdirSync(this.dir, { recursive: true })
  }
  private file(id: string) {
    if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(id)) throw new Error(`bad goal id ${id}`)
    return path.join(this.dir, `${id}.json`)
  }
  get(id: string): GoalState | null {
    const file = this.file(id)
    try {
      return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as GoalState) : null
    } catch (e) {
      console.error(`goal state ${id} unreadable: ${e}`)
      return null
    }
  }
  set(s: GoalState): GoalState {
    const next = { ...s, updatedAt: Date.now() }
    const tmp = `${this.file(s.goalId)}.tmp`
    writeFileSync(tmp, JSON.stringify(next, null, 2))
    renameSync(tmp, this.file(s.goalId))
    return next
  }
  list(): GoalState[] {
    return readdirSync(this.dir)
      .filter((n) => n.endsWith(".json"))
      .flatMap((n) => {
        const s = this.get(n.slice(0, -5))
        return s ? [s] : []
      })
  }
  /** The goal whose open human decision is approval `id`. */
  byApproval(id: string): GoalState | undefined {
    return this.list().find((s) => s.approvalId === id)
  }
  /** The goal whose conversation is `threadId`. */
  byThread(threadId: string): GoalState | undefined {
    return this.list().find((s) => s.threadId === threadId)
  }
}

export const newGoalState = (
  goalId: string,
  threadId: string,
  parentGoalId?: string,
  baseCommit?: string,
): GoalState => ({
  goalId,
  threadId,
  status: "running",
  loop: 1,
  next: false,
  acs: {},
  acSource: null,
  pr: null,
  loops: [],
  noProgress: 0,
  ...(parentGoalId ? { parentGoalId } : {}),
  ...(baseCommit ? { baseCommit } : {}),
  updatedAt: Date.now(),
})

const passed = (acs: Record<string, Verdict>) => Object.values(acs).filter((v) => v === "pass").length

const failedAcIds = (acs: Record<string, Verdict>): string[] =>
  Object.entries(acs)
    .filter(([, v]) => v !== "pass")
    .map(([id]) => id)
    .sort()

const prRank = (checks: ChecksState): number =>
  checks === "SUCCESS" || checks === "NONE" ? 3 : checks === "PENDING" ? 2 : 1

/** Hash of the normalized worktree diff against `base` (excluding `.factory/`), for livelock cycle detection. */
export const normalizedDiffHash = (workdir: string, base?: string): string | null => {
  if (!base) return null
  try {
    const raw = execFileSync("git", ["-C", workdir, "diff", "--no-ext-diff", base, "--", ".", ":(exclude).factory"], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    })
    const normalized = raw.replace(/^index [0-9a-f]+\.\.[0-9a-f]+.*$/gm, "").trim()
    return normalized ? createHash("sha256").update(normalized).digest("hex").slice(0, 16) : "empty"
  } catch {
    return null
  }
}

/** The goal is done when every AC passes and the PR is green (or the repo has no checks). */
export const goalVerdict = (acs: Record<string, Verdict>, pr: GoalState["pr"]): "done" | "checking" | "not-done" => {
  const all = Object.keys(acs).length > 0 && passed(acs) === Object.keys(acs).length
  if (!all || !pr) return "not-done"
  if (pr.checks === "SUCCESS" || pr.checks === "NONE") return "done"
  return pr.checks === "PENDING" ? "checking" : "not-done"
}

/**
 * Monotone progress: first loop, more ACs pass than in any earlier loop, criteria newly established (acTotal > 0
 * after 0), or PR checks strictly improved without regressing passed ACs. A new commit SHA alone is not progress.
 */
export const madeProgress = (
  earlier: readonly GoalLoop[],
  loop: Pick<GoalLoop, "acPassed"> & Partial<Pick<GoalLoop, "acTotal" | "prChecks" | "metric">>,
  metric?: { base?: number | null; epsilon: number },
): boolean => {
  if (metric && metricDropped(earlier, loop.metric, metric)) return true
  if (!earlier.length) return true
  const bestPassed = Math.max(...earlier.map((l) => l.acPassed))
  if (loop.acPassed > bestPassed) return true
  const bestTotal = Math.max(...earlier.map((l) => l.acTotal ?? 0))
  if (bestTotal === 0 && (loop.acTotal ?? 0) > 0) return true
  if (loop.acPassed >= bestPassed) {
    const earlierChecks = earlier
      .filter((l) => l.acPassed === bestPassed && l.prChecks != null)
      .map((l) => prRank(l.prChecks!))
    if (loop.prChecks != null && earlierChecks.length && prRank(loop.prChecks) > Math.max(...earlierChecks)) return true
  }
  return false
}

/** Metric goals: the lowest value seen before this loop (the base commit's value and every earlier loop). */
const bestMetric = (earlier: readonly GoalLoop[], base?: number | null): number | null => {
  const seen = [base, ...earlier.map((l) => l.metric)].filter((v): v is number => typeof v === "number")
  return seen.length ? Math.min(...seen) : null
}

/** Metric goals: this loop lowered the metric by at least epsilon below its best earlier value. */
const metricDropped = (
  earlier: readonly GoalLoop[],
  value: number | null | undefined,
  m: { base?: number | null; epsilon: number },
): boolean => {
  const best = bestMetric(earlier, m.base)
  return typeof value === "number" && best !== null && value <= best - m.epsilon
}

/** Run a metric goal's command in `cwd`; its last output line is the value. Null when it fails or prints no number. */
export const measureMetric = (command: string, cwd: string): Promise<number | null> =>
  new Promise((resolve) => {
    execFile("bash", ["-c", command], { cwd, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      const last =
        String(stdout ?? "")
          .trim()
          .split("\n")
          .at(-1)
          ?.trim() ?? ""
      resolve(err || !/^-?\d+(\.\d+)?$/.test(last) ? null : Number(last))
    })
  })

const acSignature = (ids?: readonly string[]): string => (ids?.length ? [...ids].sort().join(",") : "")

/**
 * Detect livelock (non-converging state cycle) when a loop made no progress:
 * 1. Diff-state cycle: a new commit returned the worktree to the exact normalized diff of an earlier loop.
 * 2. Failing-AC oscillation: failing criteria changed away from an earlier set and then cycled back (A -> B -> A).
 */
export const detectLivelock = (
  earlier: readonly GoalLoop[],
  loop: Pick<GoalLoop, "n" | "commit" | "diffHash" | "failedAcs" | "progress">,
): string | null => {
  if (loop.progress || !earlier.length) return null
  if (loop.diffHash) {
    const sameDiff = earlier.find((e) => e.diffHash === loop.diffHash && e.commit !== loop.commit)
    if (sameDiff) return `livelock: loop ${loop.n} returned to the same worktree diff as loop ${sameDiff.n}`
  }
  if (earlier.length >= 2) {
    const cur = acSignature(loop.failedAcs)
    const prev = acSignature(earlier.at(-1)?.failedAcs)
    if (cur && prev && cur !== prev) {
      const earlierMatch = earlier.slice(0, -1).find((e) => acSignature(e.failedAcs) === cur)
      if (earlierMatch) return `livelock: failing criteria oscillated back to loop ${earlierMatch.n} (${cur})`
    }
  }
  return null
}

export type ReportFacts = {
  at: number
  status: string
  summary: string
  gaps: string[]
  commit: string
  diffHash?: string | null
  factoryDefect?: string
  acs: Record<string, Verdict>
  acSource: GoalState["acSource"]
  pr: GoalState["pr"]
  usd: number
  /** Metric goals: the metric measured on this loop's worktree (null when the command failed). */
  metric?: number | null
}

export type Decision =
  | { kind: "done" }
  | { kind: "checking" }
  | { kind: "wait-human" }
  | { kind: "factory-defect"; defect: string }
  | { kind: "livelock"; reason: string }
  | { kind: "no-progress" }
  | { kind: "next-loop" }

/**
 * Select the best distinct prior commit to backtrack to from the goal's archive (highest acPassed, earliest on tie).
 * Falls back to `baseCommit` when no archived loop improves on the current commit.
 */
export const bestArchiveTarget = (
  archive: GoalArchiveEntry[],
  currentCommit: string,
  baseCommit?: string,
): { commit: string; acPassed: number } | null => {
  const candidates = archive.filter((e) => e.commit && e.commit !== currentCommit)
  if (candidates.length) {
    let best = candidates[0]!
    for (const c of candidates.slice(1)) {
      if (c.acPassed > best.acPassed || (c.acPassed === best.acPassed && c.loop < best.loop)) best = c
    }
    return { commit: best.commit, acPassed: best.acPassed }
  }
  if (baseCommit && baseCommit !== currentCommit) return { commit: baseCommit, acPassed: 0 }
  return null
}

/** Count trailing consecutive loops (after loop 1) that did not strictly improve acPassed over all earlier loops. */
const trailingAcStalls = (loops: GoalLoop[]): number => {
  let stalls = 0
  for (let i = loops.length - 1; i >= 1; i--) {
    const prevBest = Math.max(...loops.slice(0, i).map((l) => l.acPassed))
    if (loops[i]!.acPassed <= prevBest) stalls++
    else break
  }
  return stalls
}

/**
 * Execute a counterfactual backtrack in a goal's git worktree:
 * 1. Preserves current HEAD under refs/factory/archive/<goalId>/loop-<n> (zero work lost).
 * 2. Hard-resets the worktree to `bt.targetCommit`.
 * 3. Removes stale .factory/design.md and .factory/evidence.md so the next loop is not anchored to the dead-end design.
 */
export const backtrackWorktree = (
  workdir: string,
  goalId: string,
  bt: GoalBacktrack,
): { ok: boolean; archiveRef?: string; error?: string } => {
  const archiveRef = `refs/factory/archive/${goalId}/loop-${bt.fromLoop}`
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workdir, encoding: "utf8" }).trim()
    if (head) execFileSync("git", ["update-ref", archiveRef, head], { cwd: workdir, stdio: "pipe" })
    execFileSync("git", ["reset", "--hard", bt.targetCommit], { cwd: workdir, stdio: "pipe" })
    for (const stale of ["design.md", "evidence.md"]) {
      const p = path.join(workdir, ".factory", stale)
      if (existsSync(p)) rmSync(p, { force: true })
    }
    return { ok: true, archiveRef }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** Record one loop's report in the goal state and decide what comes next. Pure. */
export const afterReport = (
  s: GoalState,
  r: ReportFacts,
  c: FactoryConfig = factoryConfig(),
  metric?: { epsilon: number },
): { state: GoalState; decision: Decision } => {
  const loop: GoalLoop = {
    n: s.loop,
    at: r.at,
    status: r.status,
    summary: r.summary.slice(0, 600),
    gaps: r.gaps.slice(0, 10),
    commit: r.commit,
    acPassed: passed(r.acs),
    acTotal: Object.keys(r.acs).length,
    failedAcs: failedAcIds(r.acs),
    prChecks: r.pr?.checks ?? null,
    diffHash: r.diffHash ?? null,
    usd: r.usd,
    ...(metric ? { metric: r.metric ?? null } : {}),
    progress: false,
  }
  // A second report of the same loop (a retry inside it) replaces its entry and must not count as another loop.
  const repeat = s.loops.some((l) => l.n === s.loop)
  const earlier = s.loops.filter((l) => l.n !== s.loop)
  const m = metric ? { base: s.metricBase, epsilon: metric.epsilon } : undefined
  loop.progress = madeProgress(earlier, loop, m)
  const livelock = detectLivelock(earlier, loop)
  if (livelock) loop.livelock = true
  const loops = [...earlier, loop]
  const earlierArchive = (s.archive ?? []).filter((e) => e.loop !== s.loop)
  const archive: GoalArchiveEntry[] = [
    ...earlierArchive,
    {
      loop: s.loop,
      commit: r.commit,
      acPassed: loop.acPassed,
      acTotal: loop.acTotal,
      summary: loop.summary,
      gaps: loop.gaps,
    },
  ]
  const base: GoalState = {
    ...s,
    acs: r.acs,
    acSource: r.acSource,
    pr: r.pr,
    loops,
    archive,
    pendingBacktrack: undefined,
    lastBacktrack: undefined,
    next: false,
    reason: undefined,
    // The count before this loop's first report, so a repeated report recomputes from the same start.
    noProgressBefore: repeat ? (s.noProgressBefore ?? 0) : s.noProgress,
  }
  const verdict = goalVerdict(r.acs, r.pr)
  // A metric goal keeps going while its loops still lower the metric; done once a green loop no longer does.
  if (verdict === "done" && m && metricDropped(earlier, loop.metric, m))
    return { state: { ...base, noProgress: 0, status: "running", next: true }, decision: { kind: "next-loop" } }
  // A loop that committed nothing did not try a batch (it stopped early, crashed or was blocked): its flat metric is
  // no proof of convergence. Count it as no progress; two in a row pause the goal for the human.
  const idle = Boolean(m) && earlier.length > 0 && r.commit === earlier.at(-1)?.commit
  if (verdict === "done" && idle) {
    const noProgress = (repeat ? (s.noProgressBefore ?? 0) : s.noProgress) + 1
    return noProgress >= NO_PROGRESS_LIMIT
      ? {
          state: { ...base, noProgress, status: "paused", reason: `no new commit in ${noProgress} loops` },
          decision: { kind: "no-progress" },
        }
      : { state: { ...base, noProgress, status: "running", next: true }, decision: { kind: "next-loop" } }
  }
  if (verdict === "done") return { state: { ...base, status: "done" }, decision: { kind: "done" } }
  if (verdict === "checking") return { state: { ...base, status: "checking" }, decision: { kind: "checking" } }
  if (r.status === "needs-decision") return { state: base, decision: { kind: "wait-human" } }
  if (r.factoryDefect?.trim())
    return {
      state: { ...base, status: "paused", reason: "factory defect" },
      decision: { kind: "factory-defect", defect: r.factoryDefect.trim() },
    }

  const before = repeat ? (s.noProgressBefore ?? 0) : s.noProgress
  const noProgress = loop.progress ? 0 : before + 1
  if (livelock && noProgress >= NO_PROGRESS_LIMIT)
    return {
      state: { ...base, noProgress, status: "paused", reason: livelock },
      decision: { kind: "livelock", reason: livelock },
    }

  const canBacktrack =
    c.goal_loop.backtrack_enabled && Boolean(s.baseCommit) && (s.backtracks ?? 0) < c.goal_loop.max_backtracks
  const target = canBacktrack ? bestArchiveTarget(earlierArchive, r.commit, s.baseCommit) : null
  const prevBestAc = earlier.length ? Math.max(...earlier.map((l) => l.acPassed)) : -1
  const regressed = earlier.length > 0 && loop.acPassed < prevBestAc
  const stalled = trailingAcStalls(loops) >= c.goal_loop.backtrack_after_stalls

  if (canBacktrack && target && (regressed || stalled || noProgress >= NO_PROGRESS_LIMIT)) {
    const reason = regressed
      ? `AC count regressed (${loop.acPassed}/${loop.acTotal} < best ${prevBestAc}/${loop.acTotal})`
      : stalled
        ? `no AC improvement for ${trailingAcStalls(loops)} loops`
        : `no progress in ${noProgress} loops`
    const pendingBacktrack: GoalBacktrack = {
      fromLoop: s.loop,
      fromCommit: r.commit,
      targetCommit: target.commit,
      reason,
      excludedSummary: loop.summary,
      excludedGaps: loop.gaps,
    }
    return {
      state: { ...base, noProgress: 0, status: "running", next: true, pendingBacktrack },
      decision: { kind: "next-loop" },
    }
  }

  if (noProgress >= NO_PROGRESS_LIMIT)
    return {
      state: {
        ...base,
        noProgress,
        status: "paused",
        reason: `no progress in ${noProgress} loops`,
      },
      decision: { kind: "no-progress" },
    }
  return {
    state: { ...base, noProgress, status: "running", next: true },
    decision: { kind: "next-loop" },
  }
}

/**
 * Session id of a loop: loop 1 keeps the plain id; later loops get a fresh session (a fresh context). Each renewal of
 * a long session (`renewals`) gets a fresh one too.
 */
export const loopSessionId = (subId: string, loop: number, renewals = 0) =>
  `sf-${subId}${loop > 1 ? `-l${loop}` : ""}${renewals > 0 ? `-r${renewals}` : ""}`

/** Format the Counterfactual Exclusion Brief after a git-archive backtrack. */
const exclusionBrief = (bt: GoalBacktrack | undefined): string => {
  if (!bt) return ""
  const gaps = bt.excludedGaps.length ? `\nUnresolved gaps on the abandoned branch: ${bt.excludedGaps.join("; ")}` : ""
  const ref = bt.archiveRef ? ` (preserved at ${bt.archiveRef})` : ""
  return [
    `The worktree was rolled back to ${bt.targetCommit.slice(0, 8)} from loop ${bt.fromLoop} (${bt.fromCommit.slice(0, 8)})${ref}.`,
    `Reason: ${bt.reason}.`,
    `Do NOT repeat the abandoned approach: ${bt.excludedSummary.replace(/\s+/g, " ").slice(0, 400)}${gaps}`,
    `Before writing code, run 2 short read-only hypothesis spikes in parallel to compare distinct architectural approaches, then pick the cleanest one.`,
  ].join("\n")
}

/**
 * Metric goals: one batch per loop. The factory measures only when a loop ends, so a loop that does every batch
 * leaves nothing to measure progress or convergence with.
 */
export const METRIC_LOOP_RULE =
  "This is a metric goal: do ONE batch in this loop (the largest drop for the least risk), verify it, ship it to the PR, then end the loop with report_up. The factory measures the metric and starts the next loop; do not plan or do further batches in this loop. When little budget is left, do a smaller batch; end a loop without a batch only when no work is left, and say so in report_up."

/** Metric goals: the values so far, for the next loop's handoff. */
const metricBrief = (s: GoalState): string => {
  const fmt = (v: number | null | undefined) => (typeof v === "number" ? String(v) : "not measured")
  const loops = s.loops.map((l) => `loop ${l.n}: ${fmt(l.metric)}`).join(", ")
  return `Metric (lower is better, measured by the factory): base ${fmt(s.metricBase)}${loops ? `; ${loops}` : ""}. ${METRIC_LOOP_RULE}`
}

/** The first turn of loop n > 1: the goal and its state, so a fresh session continues the work. */
export const goalLoopPrompt = (
  s: GoalState,
  goal: { id: string; prompt: string; usd: number; metric?: boolean },
  note?: string,
  decisions: { title: string; answer: string; note?: string | null }[] = [],
): string => {
  const acs = Object.entries(s.acs)
  return loadPrompt("goal-loop", {
    goal: goal.id,
    loop: String(s.loop),
    prompt: goal.prompt,
    acs: acs.length ? acs.map(([id, v]) => `- ${id}: ${v}`).join("\n") : "- none recorded yet (sdlc_plan has not run)",
    acSource:
      s.acSource === "evaluator"
        ? "the independent evaluator"
        : s.acSource === "stale-evaluator"
          ? "an earlier independent evaluation that is stale for this code"
          : s.acSource === "evidence"
            ? "the run's own evidence"
            : "nobody yet",
    pr: s.pr ? `${s.pr.url} (checks ${s.pr.checks})` : "none yet",
    history:
      s.loops
        .slice(-5)
        .map(
          (l) =>
            `- loop ${l.n}: ${l.status}, ${l.acPassed}/${l.acTotal} AC, commit ${l.commit.slice(0, 8)}, $${l.usd.toFixed(2)}${l.livelock ? " (cycle detected)" : ""}: ${l.summary.replace(/\s+/g, " ").slice(0, 300)}${l.gaps.length ? ` Gaps: ${l.gaps.join("; ").slice(0, 300)}` : ""}`,
        )
        .join("\n") || "- none",
    exclusion: exclusionBrief(s.lastBacktrack),
    note: note ?? "",
    decisions: decisions
      .map(
        (d) =>
          `- ${d.title.replace(/\s+/g, " ").slice(0, 160)}: ${d.answer}${d.note ? ` (note: ${d.note.replace(/\s+/g, " ").slice(0, 600)})` : ""}`,
      )
      .join("\n"),
    usd: String(goal.usd),
    metric: goal.metric ? metricBrief(s) : "",
  })
}

/** A child goal's id: `<parent>-fix-<n>`, the first n not taken. */
export const childGoalId = (parent: string, taken: (id: string) => boolean): string => {
  const stem = parent.slice(0, 56)
  for (let n = 1; ; n++) if (!taken(`${stem}-fix-${n}`)) return `${stem}-fix-${n}`
}

export const childGoalPrompt = (parent: { id: string; repo: string }, defect: string, threadId: string): string =>
  loadPrompt("goal-child", { parent: parent.id, repo: parent.repo, defect, thread: threadId })

/** Human decision cards of the goal loop (topic `goal`: never auto-answered). */
export const RUN_AGAIN = "Run another loop"
export const STOP_GOAL = "Stop the goal"
export const OPEN_CHILD = "Open a child goal to fix the factory"
export const LOOP_ANYWAY = "Loop again without a fix"
export const RESUME = "Resume the goal"

export const noProgressCard = (s: GoalState) => ({
  title: `No progress: goal ${s.goalId}`.slice(0, 120),
  summary: `Goal ${s.goalId} made no progress in its last ${s.noProgress} loops (no AC newly passing, no PR check improvement). AC: ${passed(s.acs)}/${Object.keys(s.acs).length} pass.\n\nRun another loop (type direction for it, if you like), or stop the goal.`,
  options: [RUN_AGAIN, STOP_GOAL],
  optionDetails: ["Start the next loop; your typed text goes into its handoff", "Stop; nothing more is spent"],
  allowText: true,
})

export const livelockCard = (s: GoalState, reason: string) => ({
  title: `Livelock: goal ${s.goalId}`.slice(0, 120),
  summary: `Goal ${s.goalId} paused on loop ${s.loop}: ${reason}. AC: ${passed(s.acs)}/${Object.keys(s.acs).length} pass.\n\nRun another loop (type direction to break the cycle), or stop the goal.`,
  options: [RUN_AGAIN, STOP_GOAL],
  optionDetails: ["Start the next loop; your typed text goes into its handoff", "Stop; nothing more is spent"],
  allowText: true,
})

export const defectCard = (s: GoalState, defect: string) => ({
  title: `Factory defect blocks goal ${s.goalId}`.slice(0, 120),
  summary: `Loop ${s.loop} of goal ${s.goalId} reports a defect in the software factory itself:\n\n> ${defect.slice(0, 1500)}\n\nOpen a child goal on the factory repo to fix it (this goal waits), loop again without a fix, or stop the goal.`,
  options: [OPEN_CHILD, LOOP_ANYWAY, STOP_GOAL],
  optionDetails: [
    "A new goal on the factory repo; when it is done, merge its PR, restart the factory, and resume this goal",
    "Start the next loop as if nothing happened",
    "Stop; nothing more is spent",
  ],
  allowText: false,
})

export const childDoneCard = (s: GoalState, child: GoalState) => ({
  title: `Child goal ${child.goalId} is done: resume ${s.goalId}?`.slice(0, 120),
  summary: `The factory fix ${child.goalId} is done${child.pr ? ` (${child.pr.url})` : ""}. Merge its PR and restart the factory (\`mise run factory:restart coordinator\`), then resume goal ${s.goalId}.`,
  options: [RESUME, STOP_GOAL],
  optionDetails: ["Start the next loop of this goal", "Stop; nothing more is spent"],
  allowText: false,
})
