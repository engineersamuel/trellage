// Software factory coordinator: HTTP API, raw feed, and AG-UI over SSE.
import "./windowsHome.ts"
import { KEEP_PER_WORKER } from "./events.ts"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { execFileSync } from "node:child_process"
import path from "node:path"
import { tmpdir } from "node:os"
import { Translator } from "./agui.ts"
import { Factory, now, type FeedEvent, type Worker, type WorkerSummary } from "./factory.ts"
import {
  createWorktree,
  currentBase,
  discardWorktree,
  fullyMerged,
  GENERAL,
  removeWorktree,
  worktreeRoot,
  type Worktree,
} from "./folders.ts"
import { homeAll, homeFor, homeFile, homeWarning, readHome } from "./home.ts"
import { cardsPrompt, coordinatorPrompt, deskPrompt, globalPrompt, researchPrompt, subPrompt } from "./prompts.ts"
import { catalogNames, loadPrompt, promptFile } from "./prompt.ts"
import { configStore, type Scalar } from "./config.ts"
import { ScorerDb, computeOutcomeMetrics, scoreCompletedThread, scoreCompletedWorker, scorerDbPath } from "./scorers.ts"
import {
  captureGitDiff,
  detectRevertCommits,
  hasEscape,
  listEscapes,
  recordEscape,
  resolveCommitAttribution,
} from "./escapes.ts"
import {
  attributeSnapshots,
  buildRedraftPrompt,
  checkRedraftBudget,
  detectSnapshotRegressions,
  resolveCodeowners,
  runHolisticR31,
  type FailureCitation,
  type FailureCluster,
  type SnapshotMetrics,
} from "./r31.ts"
import {
  addBenchTask,
  listBenchRuns,
  loadBenchTasks,
  resolveBenchBaseSha,
  runBenchSuite,
  type BenchTask,
  type BenchVariant,
} from "./bench.ts"
import { diffFiles } from "./sdlc.ts"
import {
  APPLY,
  REJECT,
  checkProposal,
  describe as describeProposal,
  ignoredInstructionProposalRules,
  isProposal,
  saveProposal,
  settleProposal,
  type Proposal,
} from "./configChanges.ts"
import { evaluateInstructions, evaluatePrompt, type Evaluation as PromptEvaluation } from "./promptEval.ts"
import { yieldOf } from "./yield.ts"
import {
  attentionBackpressure,
  attentionSummary,
  blockerKey,
  blockersOf,
  costAlert,
  settleDone,
  stallNudges,
  OffTrack,
  r8Scores,
  isModelError,
  issueAction,
  prEvent,
  prState,
  type PrState,
  ledgerOf,
  r31Tick,
  r32Tick,
  r33Tick,
  r34Tick,
  mainChecks,
  modelErrorWorkers,
  r14Blocker,
  r1Pick,
  r25Action,
  relayText,
  ruleOn,
  sameTask,
  CosState,
  repoPrs,
  type BranchPr,
  type MergeResult,
} from "./cos.ts"
import { inRun, rerunInterruptedReview } from "./gates.ts"
import { decisionsAddendum, recordApprovalDecision } from "./escalation.ts"
import { listArmEvalRuns, loadFrozenFindings, runArmEval, type EvalArm, type FindingSource } from "./armEval.ts"
import { awaitGateWorker } from "./gateWorker.ts"
import {
  EpicStore,
  failEpicNodeForDeletedThread,
  formatEpicSummary,
  nextReadyNodes,
  recoverInterruptedEpicNodes,
  type TaskNodeInput,
} from "./epics.ts"
import {
  interruptedScopes,
  recentProcesses,
  resumePrompt,
  type Interrupted,
  type Resumed,
  type Shutdown,
} from "./resume.ts"
import { GoalBudgets, pauseApproval, PAUSE_REASON, readAnswer, shouldPause, type Budget } from "./budget.ts"
import {
  afterReport,
  backtrackWorktree,
  childDoneCard,
  childGoalId,
  childGoalPrompt,
  defectCard,
  goalVerdict,
  measureMetric,
  METRIC_LOOP_RULE,
  GoalStates,
  livelockCard,
  LOOP_ANYWAY,
  goalLoopPrompt,
  loopSessionId,
  newGoalState,
  noProgressCard,
  normalizedDiffHash,
  OPEN_CHILD,
  RESUME,
  RUN_AGAIN,
  startAction,
  STOP_GOAL,
  type GoalState,
} from "./goalLoop.ts"
import { criteriaResults, factoryThreadUrl } from "./sdlc.ts"
import type { Verdict } from "../../shared/goal.ts"
import { DEFAULT_RUN_USD } from "../../shared/goal.ts"
import type { Approval } from "./approvals.ts"
import { evaluationIsCurrent, evaluatorPermissions, lastEvaluation, parseVerdicts, verdictResults } from "./evaluate.ts"
import { humanInstructionsBlock, instructionsPath, predict, readInstructions, shadowStats } from "./shadow.ts"
import { findingTask, findReport } from "./reports.ts"
import { CARD_TOOLS, cardOpenUi, reportFindings } from "./cards.ts"
import { cardView } from "../../shared/cardviews.ts"
import {
  conversationStatus,
  cosRoute,
  deletedNotice,
  DESK_ID,
  factorySnapshot,
  genId,
  isOldChat,
  statusNote,
} from "./general.ts"
import { EVENT_KINDS, eventKind, type EventKind } from "./turnKind.ts"
import { specView } from "./spec.ts"
import { onTrack, steps } from "./steps.ts"
import { findIssues, supervisorPrompt, type Issue } from "./supervisor.ts"
import { answerPrompt, classifyAttentionKind, judgmentLesson } from "./approvals.ts"
import { loop, stopLoops } from "./loops.ts"
import { sendWhenIdle } from "./delivery.ts"
import { freshTurn, reportNudge, reportPrompt, shouldReport, type Report } from "./report.ts"
import { pendingReview } from "./security.ts"
import { branchPr, pastWorkers, runWorkers, withSubagents, type Run } from "./run.ts"
import {
  add,
  costReport,
  GOAL_PAGE_AGENT,
  gradeCost,
  rollUp,
  runCost,
  totalsOf,
  zero,
  type AgentInfo,
} from "./costs.ts"
import { geminiReachable, reviewModelFor } from "./review.ts"
import { factoryConfig } from "./config.ts"
import { addLessons, artifact, readLessons, unprovenCriteria } from "./sdlc.ts"
import { makeGrading } from "./grading.ts"
import { makeTodoApi } from "./todo/api.ts"
import { makeHttpHandler, type Handler } from "./http.ts"
import { adoptDraftTodo, createTodoDraft, draftGoalSeed } from "./todo/draft.ts"
import { makeTodoLifecycle, type PendingTodoRelease } from "./todo/lifecycle.ts"
import { makeTodoPrSweep } from "./todo/pr-sweep.ts"
import { makeTodoRoutes } from "./todo/routes.ts"
import { makeTickTickAuth } from "./todo/ticktick-auth.ts"
import { makeTickTickTodoSource } from "./todo/ticktick.ts"
import { postMergeCheck } from "./postmerge.ts"
import { ARTIFACTS_DIR, peekFile, servableImage } from "./files.ts"
import { checkoutCommit, GoalError, goalsDir, loopPrompt, makeGoals } from "./goals.ts"
import { defineTool, type SessionEvent, type Tool } from "@github/copilot-sdk"
import { messageThread, RunRecorder, subId, Threads, type DraftAction, type Thread } from "./threads.ts"
import { cardData, coordinatorTools, factoryConfigView, globalTools, spawnHealing, type Scope } from "./tools.ts"
import { DRAFT_NOTE, DraftError, draftNodeId, isUnstartedDraft, makeDrafts } from "./drafts.ts"
import { enhanceWith, stopEnhance } from "./enhance.ts"
import { makeGoalPage, startGoalRun } from "./goalPage.ts"
import { Effect, Option, Schema } from "effect"
import { worktreeDiff } from "./worktreeDiff.ts"
import { guideOutdated, guideView, latestGuide, openInHerdr, writeGuide } from "./testGuide.ts"
import { llmTitle } from "./titles.ts"
import { buildFile, gallery, leaderboard, TournamentStore } from "./tournament.ts"
import { makeTournaments, STOP_TOURNAMENT } from "./tournamentRun.ts"
import { assetUrl, leaderboardTable, thumbUrl, tournamentTools } from "./tournamentTools.ts"
import { presetOf, presetPrompt, PRESETS } from "./tournamentPresets.ts"
import { checkNames } from "./uiJudge.ts"
import {
  AccountabilityDb,
  AccountabilityGrades,
  accountabilityCalibration,
  accountabilityDbPath,
  accountabilityDimensions,
  accountabilityEvaluation,
  accountabilityRoutes,
  accountabilityWorkerEnd,
} from "./accountability.ts"

const asset = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8")
const landing = asset("landing.html")
const openuiPrompt = asset("openui-prompt.txt")

const factory = (() => {
  try {
    return new Factory()
  } catch (e) {
    // Another coordinator owns the state folder (statedir.ts acquireStateLock).
    console.error(e instanceof Error ? e.message : e)
    process.exit(1)
  }
})()
// Gate state, code and security reviews survive a restart: the newest published copy of each wins. A review that
// was mid-run when the process stopped lost its workers, so it is marked failed (the gate then blocks shipping).
const restore = <T extends object>(
  type: string,
  key: (v: T) => string,
  into: Map<string, T>,
  unfinished?: (v: T) => boolean,
) => {
  for (const v of factory.store.latest(type, 2000) as T[]) into.set(key(v), v)
  if (unfinished)
    for (const [k, v] of into)
      if (unfinished(v)) into.set(k, { ...v, status: "failed", error: "coordinator restarted" } as T)
}
restore("factory.sdlc", (sdlc) => sdlc.scopeId, factory.sdlc)
restore(
  "factory.code_review",
  (r) => r.id,
  factory.codeReviews,
  (r) => r.status !== "done" && r.status !== "failed",
)
restore(
  "factory.evaluation",
  (e) => e.id,
  factory.evaluations,
  (e) => e.status !== "done" && e.status !== "failed",
)
restore(
  "factory.security_review",
  (r) => r.id,
  factory.securityReviews,
  (r) => r.status !== "done" && r.status !== "failed",
)
for (const [k, s] of factory.sdlc) {
  const stopped = s.contractState?.status === "running"
  factory.sdlc.set(k, {
    ...s,
    // The test-first gate was removed: a saved run that still lists it neither shows nor blocks it.
    gates: s.gates
      .filter((g) => String(g.id) !== "testFirst")
      .map((g) => (g.status === "running" ? { ...g, status: "failed", detail: "coordinator restarted" } : g)),
    // A contract the restart stopped does not count as a round; sdlc_plan runs it again.
    ...(stopped
      ? {
          contractRounds: Math.max(0, (s.contractRounds ?? 1) - 1),
          contractState: {
            ...s.contractState!,
            status: "failed" as const,
            error: "coordinator restarted",
          },
        }
      : {}),
  })
}
const threads = new Threads(factory.root)
const accountabilityDb = new AccountabilityDb(accountabilityDbPath(factory.root))
const scorerDb = new ScorerDb(scorerDbPath(factory.root))
const accountabilityGrades = new AccountabilityGrades({
  store: factory.store,
  db: accountabilityDb,
  config: factoryConfig(),
  dimensions: accountabilityDimensions(threads),
  publish: (worker, type, data) => factory.publish(worker, type, null, now(), data),
})
// Model profile of an agent: its conversation's (set at start), else its goal's, else models.profile.
factory.profileHook = (id) => {
  const t = threads.list().find((x) => subId(x.id) === id)
  return t?.profile ?? t?.goalSpec?.profile
}
const runAccountabilityEnd = accountabilityWorkerEnd(accountabilityGrades, () => factoryConfig().accountability.enabled)
factory.onWorkerEnd = (w, why) => {
  runAccountabilityEnd(w, why)
  if (w.role !== "worker") return
  const cfg = factoryConfig()
  if (!cfg.scorers.enabled) return
  const t = threads.list().find((x) => subId(x.id) === w.owner)
  const sdlc = w.owner ? factory.sdlc.get(w.owner) : undefined
  const diff = t?.worktree && t.base ? diffFiles(t.worktree, t.base) : undefined
  void Effect.runPromise(
    scoreCompletedWorker(
      {
        workerId: w.id,
        threadId: t?.id ?? null,
        folderId: t?.folderId ?? null,
        step: w.spec?.step ?? null,
        task: w.task ?? "",
        lastMessage: w.lastMessage ?? "",
        configId: sdlc?.configId ?? null,
        promptsId: sdlc?.promptsId ?? null,
        store: factory.store,
        db: scorerDb,
        diff,
      },
      cfg,
    ),
  )
    .then((row) => {
      if (row) factory.publish(w.id, "factory.worker_scored", null, now(), row)
    })
    .catch(() => {})
}
factory.feed.subscribe(
  accountabilityEvaluation(accountabilityDb, (worker, type, value) =>
    factory.publish(worker, type, null, now(), value),
  ),
)
/** Warn when FACTORY.md sections and the repo folders disagree: a section only reaches a matching folder. */
const checkHome = () => {
  const w = homeWarning(
    readHome(),
    threads
      .folders()
      .filter((f) => f.path)
      .map((f) => f.name),
  )
  if (w) console.error(`factory home: ${w}`)
}
checkHome()
const instructions = readInstructions()
const config = configStore()
console.error(`factory config: ${config.user}${config.error ? ` (invalid, using defaults: ${config.error})` : ""}`)
/** Tell every open UI the config changed (file edit, override, promote, applied proposal). */
const publishConfig = () => {
  factory.publish("coordinator", "factory.config_updated", null, now(), factoryConfigView())
  void factory.onConfigChanged()
}
config.watch((c) => {
  console.error(c.error ? `factory config: keeping the last good config; ${c.error}` : "factory config reloaded")
  publishConfig()
})
console.error(
  `global instructions: ${instructionsPath()} (${instructions ? `${instructions.length} chars` : "missing"})`,
)
/** Tools of a global-level coordinator: the desk, or one General chat (`chat` is its thread id). */
const globalScopeTools = (
  id: string,
  chat: string | null,
  extra: Pick<Scope, "opened"> & { noWait?: boolean } = {},
) => [
  ...coordinatorTools(factory, {
    ...(extra.opened ? { opened: extra.opened } : {}),
    id,
    threadId: chat,
    knownThread: (tid) => !!threads.get(tid) && !threads.get(tid)!.cleanedAt,
  }),
  ...globalTools({
    list: () =>
      threads.list().map((t) => ({
        ...t,
        folder: threads.folder(t.folderId)?.name,
        status: statusOf(t.id),
        pending: factory.approvals.pending().filter((a) => a.threadId === t.id).length,
        ...(isUnstartedDraft(t) ? { note: DRAFT_NOTE } : {}),
      })),
    folders: () => threads.folders(),
    start: (folder, task, fresh, profile) => {
      const held =
        startHold(folder, task, fresh) ??
        (profile && !factoryConfig().profiles[profile]
          ? `no model profile ${profile}; known: ${Object.keys(factoryConfig().profiles).join(", ") || "none"}`
          : null)
      return held ? Promise.resolve({ error: held }) : startConversation(folder, task, chat, profile)
    },
    message: async (tid, text) => logFailure(await deliverToThread(tid, `[from the global coordinator] ${text}`)),
    read: async (tid, wait) => {
      const w = factory.workers.get(subId(tid))
      if (w && wait && !extra.noWait) await w.waitIdle(300_000)
      const status = statusOf(tid)
      return {
        status,
        ...(statusNote(status) ? { note: statusNote(status) } : {}),
        lastMessage: w?.lastMessage ?? null,
      }
    },
    status: snapshot,
    epics: {
      create: (input) => {
        const epic = epics.create(input)
        factory.publish("coordinator", "factory.epic_updated", null, now(), epic)
        return epic
      },
      revise: (eid, patch) => {
        const epic = epics.revise(eid, patch)
        factory.publish("coordinator", "factory.epic_updated", null, now(), epic)
        return epic
      },
      requestApproval: (eid) => requestEpicApproval(eid, chat),
      status: (eid) => (eid ? (epics.get(eid) ?? { error: `unknown epic ${eid}` }) : epics.list()),
    },
  }),
]

const statusOf = (threadId: string) =>
  conversationStatus(threads.get(threadId), factory.workers.get(subId(threadId)), threads.count(threadId))

const lastText = (threadId: string): string | null =>
  factory.workers.get(subId(threadId))?.lastMessage ??
  [...threads.messages(threadId, { limit: 50 })]
    .reverse()
    .flatMap((m) => (m.role === "assistant" && m.content ? [m.content] : []))[0] ??
  null

const snapshot = () =>
  factorySnapshot(
    threads.list().filter((t) => !t.archivedAt || t.worktree),
    factory.summaries().map((a) => ({ id: a.id, name: a.name, status: a.status, owner: a.owner })),
    factory.approvals.pending(),
    lastText,
    subId,
    // The board has no item limit (ADR 0008).
    Number.POSITIVE_INFINITY,
  )

/** The desk and General chats work in the folder that holds FACTORY.md (~/projects), like a home repo. */
const DESK_DIR = path.dirname(homeFile())
const deskWhere = `Your working directory is ${DESK_DIR}, the folder that holds the human's repos. Read any repo there (ls, cat, git -C <repo> log). Never edit there: writes and non-read-only shell are refused. To change a repo, start_conversation in its folder; its workers edit in their own worktree.`
const homeBlock = (h: string) => (h ? `\n\n${h}` : "")

/** System prompt of a CoS event session: the global prompt without the live-card and OpenUI Lang references. */
const eventSystem = () =>
  `${coordinatorPrompt()}\n\n${globalPrompt()}\n\n${deskPrompt()}${homeBlock(homeAll(readHome()))}\n\n${deskWhere}${humanInstructionsBlock()}`

const globalSystem = (extra: string) =>
  `${coordinatorPrompt()}\n\n${cardsPrompt()}\n\n${globalPrompt()}${extra}${homeBlock(homeAll(readHome()))}\n\n${deskWhere}${humanInstructionsBlock()}\n\n# OpenUI Lang\n${openuiPrompt}`

/** Session id of the desk's main session; a renewal (below) moves it to a new one, kept across restarts. */
const deskSessionFile = path.join(factory.root, DESK_ID, "session-id")
const deskSessionId = (): string => {
  try {
    return readFileSync(deskSessionFile, "utf8").trim() || "sf-coordinator"
  } catch {
    return "sf-coordinator"
  }
}
// The Factory desk keeps the id "coordinator" and its runtime process; General chats open their own sessions on it.
const coord = await factory.spawn({
  id: DESK_ID,
  name: "Chief of Staff",
  role: "coordinator",
  sessionId: deskSessionId(),
  system: globalSystem(`\n\n${deskPrompt()}`),
  // A decision the main session opens (in a turn of the human's chat) gets its answer back in that session.
  tools: globalScopeTools(DESK_ID, null, {
    opened: (approvalId) => cosLog("CoS", null, `desk decision ${approvalId}`, "done", "opened in the human's chat"),
  }),
  permissions: factory.globalPermissions,
  // The model decides the SDK: a Claude model runs the desk in the Claude Agent SDK, any other in the Copilot SDK.
  model: factory.settings.agent.model,
  workdir: DESK_DIR,
})
const { model, reasoningEffort } = factory.settings.agent
if (reasoningEffort !== "default")
  await coord
    .setModel(model, reasoningEffort)
    .catch((e) => console.error(`reasoning effort ${reasoningEffort} not applied: ${e}`))

/** The desk's own conversation in the General folder: events it handles are saved there. */
const deskThread = (): Thread => {
  const t = threads.list().find((x) => x.desk && x.folderId === GENERAL.id)
  if (t) return t
  const n = threads.create("Chief of Staff", GENERAL.id)
  threads.setMeta(n.id, { desk: true })
  return threads.get(n.id)!
}

// One Chief of Staff (ADR 0008): the desk and General chats are one thing. Archive the old General chats; their
// history stays readable under Marked done.
for (const t of threads.list()) if (isOldChat(t) && !t.archivedAt) threads.update(t.id, { archivedAt: Date.now() })
// The desk thread from before ADR 0008 keeps its id and history, under the new name.
if (deskThread().title !== "Chief of Staff") threads.update(deskThread().id, { title: "Chief of Staff" })

const desk = coord.summary()
console.error(`coordinator runtime pid=${desk.pid} auth=${desk.auth} model=${desk.model}`)

// ---------- helpers ----------

const json = (v: unknown, status = 200) => Response.json(v, { status })
const bad = (e: unknown) => new Response(e instanceof Error ? e.message : String(e), { status: 400 })
const empty = (status: number) => new Response(null, { status })

/** SSE response. `start` pushes JSON values and returns a cleanup function. */
const sse = (start: (send: (v: unknown) => boolean, close: () => void) => () => void): Response => {
  let cleanup = () => {}
  let open = true
  let ping: ReturnType<typeof setInterval> | undefined
  // Runs once, whether the server ends the stream or the browser disconnects.
  const stop = () => {
    if (!open) return false
    open = false
    clearInterval(ping)
    cleanup()
    return true
  }
  const enc = new TextEncoder()
  const stream = new ReadableStream({
    start(ctrl) {
      const close = () => {
        if (stop()) ctrl.close()
      }
      const write = (text: string) => {
        if (!open) return false
        try {
          ctrl.enqueue(enc.encode(text))
          return true
        } catch {
          stop()
          return false
        }
      }
      // Events with a seq carry it as the SSE id, so a client can resume after a gap.
      const send = (v: unknown) => {
        const seq = (v as { seq?: unknown })?.seq
        return write(`${typeof seq === "number" && seq > 0 ? `id: ${seq}\n` : ""}data: ${JSON.stringify(v)}\n\n`)
      }
      ping = setInterval(() => write(": ping\n\n"), 15_000)
      cleanup = start(send, close)
    },
    cancel() {
      stop()
    },
  })
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  })
}

type Fields = { readonly [key: string]: unknown }
const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))
/** The fields of an untrusted JSON value; a value that is not an object (null, array, number, string) has none. */
const fieldsOf = (v: unknown): Fields => Option.getOrElse(decodeFields(v), () => ({}))
/** The fields of a request body. A null body is an error, as reading a field of null was before. */
const bodyFields = (v: unknown): Fields => {
  if (v === null) throw new TypeError("request body is null")
  return fieldsOf(v)
}
/** An untrusted JSON value as a list; a value that is not an array is an empty list. */
const listOf = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : [])

/** The text of the run's new user message: the last message, when it is a user message. A resume or a tool-result run has none. */
const newUserText = (input: Fields): string | null => {
  const msg = fieldsOf(listOf(input.messages).at(-1))
  if (msg.role !== "user") return null
  if (typeof msg.content === "string") return msg.content
  if (Array.isArray(msg.content))
    return listOf(msg.content)
      .map((p) => fieldsOf(p).text)
      .filter((t) => typeof t === "string")
      .join("\n")
  return null
}

/** AG-UI run input `context` as a block the coordinator reads with the prompt. */
const uiContext = (context: unknown): string => {
  const items = listOf(context).flatMap((c) => {
    const { description, value } = fieldsOf(c)
    return typeof description === "string" && value !== undefined ? [{ description, value }] : []
  })
  if (!items.length) return ""
  const line = (c: { description: string; value: unknown }) =>
    `- ${c.description}: ${typeof c.value === "string" ? c.value : JSON.stringify(c.value)}`
  return `\n\n<ui-context>\n${items.map(line).join("\n")}\n</ui-context>`
}

// Both UIs share one coordinator session, so every turn says which format the
// current UI renders. Without this the agent copies the format of earlier turns.
const uiFormat = (p: string, answer: string | null) =>
  `${p}\n\n${loadPrompt(answer === "openui" ? "ui-format-openui" : "ui-format-markdown")}`

// ---------- conversations ----------

/** Folder a browser picked for new conversations (cookie sf_folder), so both UIs need no API change. */
const cookieFolder = (req: Request): string =>
  req.headers.get("cookie")?.match(/(?:^|;\s*)sf_folder=([\w-]+)/)?.[1] ?? GENERAL.id

/** Worktree maker for a new conversation in a repo folder; none for the General folder. `base` overrides origin's default branch. */
const worktreeFor = (folderId: string, base?: string) => {
  const f = threads.folder(folderId)
  if (!f?.path) return undefined
  return (id: string) =>
    createWorktree(f.path, path.join(worktreeRoot(), f.id, id.slice(0, 8)), `factory/${f.id}-${id.slice(0, 8)}`, base)
}

/** The conversation's base now: it follows the branch after a rebase (gates, reviews and diffs use it). */
const baseOf = (t: Thread): string | undefined =>
  t.base && t.worktree ? currentBase(t.worktree, t.base, t.prBase) : t.base

const createThread = (text: string | null, folderId: string, base?: string) => {
  const t = threads.create(text, folderId, worktreeFor(folderId, base))
  factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId: t.id })
  if (text?.trim()) void retitle(t.id, t.title, text)
  return t
}

/** Replace a new conversation's cut-text title with a model title, unless the human renamed it meanwhile. */
const retitle = async (id: string, cut: string, text: string) => {
  const title = await llmTitle(text, factory.proxyUrl)
  if (!title || threads.get(id)?.title !== cut) return
  threads.update(id, { title })
  factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId: id })
}

/** The tool scope of a repo conversation's sub-coordinator. */
const subScope = (t: Thread): Scope => {
  const folder = threads.folder(t.folderId)!
  return {
    id: subId(t.id),
    threadId: t.id,
    workdir: t.worktree!,
    // A getter: the scope lives as long as the sub-coordinator, and a rebase moves the base.
    get base() {
      return baseOf(threads.get(t.id) ?? t)
    },
    ...(t.prBase ? { prBase: t.prBase } : {}),
    label: folder.name,
    folderId: folder.id,
    repo: folder.path,
    merged: (m) => afterMerge(t, folder.path, m),
    report: (r) => {
      // A done report gets a fresh manual test guide (src/testGuide.ts) for the header pin.
      if (r.status === "done") void writeGuide(factory, subScope(t), r.summary)
      return cosOnReport(t.id, r)
        .catch(() => false)
        .then((handled) =>
          handled
            ? cosNote(
                `[report from ${folder.name} · ${t.title}] (conversation ${t.id}) **${r.status}**: ${r.summary.slice(0, 1500)}`,
              )
            : reportToGeneral(folder.name, threads.get(t.id) ?? t, r),
        )
        .finally(
          () =>
            void gradeThread(t.id, r).finally(
              () => void goalReported(t.id, r).catch((e) => console.error(`goal loop: ${e}`)),
            ),
        )
    },
  }
}

/** The coordinator for a conversation: the global one, or the conversation's sub-coordinator in its worktree (started on first use). */
const starting = new Map<string, Promise<Worker>>()
/** How often a sub-coordinator's long session was renewed (sub-renew below); part of its session id. */
const subRenewalsFile = (id: string) => path.join(factory.root, id, "session-renewals")
const subRenewals = (id: string): number => {
  try {
    return Number(readFileSync(subRenewalsFile(id), "utf8")) || 0
  } catch {
    return 0
  }
}
const coordinatorFor = (t: Thread | undefined): Promise<Worker> => {
  if (!t) return Promise.resolve(coord)
  if (t.tournamentId) return tournamentCoordinator(t)
  // One Chief of Staff (ADR 0008): every conversation without a worktree is answered by it.
  if (!t.worktree) return Promise.resolve(coord)
  if (isUnstartedDraft(t))
    return Promise.reject(new Error(`conversation ${t.id} is an unstarted draft; only Run on its draft node starts it`))
  const id = subId(t.id)
  const live = factory.workers.get(id)
  if (live) return Promise.resolve(live)
  if (!starting.has(id)) {
    const folder = threads.folder(t.folderId)!
    const p = factory
      .spawn({
        id,
        name: `${folder.name} · ${t.title}`.slice(0, 60),
        role: "coordinator",
        ...(t.parentThreadId ? { owner: genId(t.parentThreadId) } : {}),
        system: `${coordinatorPrompt()}\n\n${cardsPrompt()}\n\n${subPrompt(folder.name, folder.path, t.worktree, t.branch!, t.prBase, readLessons(factory.root, folder.id))}${homeBlock(homeFor(readHome(), folder.name))}${humanInstructionsBlock()}\n\n${researchPrompt()}\n\n# OpenUI Lang\n${openuiPrompt}`,
        tools: coordinatorTools(factory, subScope(t)),
        permissions: factory.subPermissions,
        workdir: t.worktree,
        model: factory.coordinatorModel(id).model,
        // A goal's loop n > 1 is a fresh session (a fresh context) of the same sub-coordinator (ADR 0007).
        sessionId: loopSessionId(id, (t.goalId && goalStates.get(t.goalId)?.loop) || 1, subRenewals(id)),
      })
      .then(async (w) => {
        // Resumed sessions keep their old model: always apply the sub-coordinator model and effort (its profile's).
        const { model: subModel, reasoningEffort: subEffort } = factory.coordinatorModel(id)
        await w
          .setModel(subModel, subEffort)
          .catch((e) => console.error(`sub-coordinator model ${subModel}/${subEffort} not applied: ${e}`))
        w.events.subscribe((ev) => watchSub(w, t.id, ev))
        return w
      })
      .finally(() => starting.delete(id))
    starting.set(id, p)
  }
  return starting.get(id)!
}

/**
 * A tournament's sub-coordinator (`sub-<thread>`): it runs the tournament with the tournament tools; every scout,
 * builder and judge it starts hangs under it, so the conversation tree and its cost show the whole tournament.
 */
const tournamentCoordinator = (t: Thread): Promise<Worker> => {
  const id = subId(t.id)
  const live = factory.workers.get(id)
  if (live) return Promise.resolve(live)
  if (!starting.has(id)) {
    const tour = tournaments.get(t.tournamentId!)
    const preset = presetOf(tour.preset)
    const dir = tournamentStore.dir(tour.id)
    const scope: Scope = { id, threadId: t.id, label: `tournament ${tour.title}` }
    const p = factory
      .spawn({
        id,
        name: `Tournament · ${tour.title}`.slice(0, 60),
        role: "coordinator",
        system: `${loadPrompt("tournament/coordinator", {
          id: tour.id,
          title: tour.title,
          preset: preset.id,
          brief: tour.brief,
          sources: preset.variants === "sources" ? tour.sources.map((s) => `- ${s}`).join("\n") : "",
          approaches: preset.variants === "approaches" ? "yes" : "",
          aspects: preset.aspects.join(", "),
        })}\n\n${cardsPrompt()}\n\n# OpenUI Lang\n${openuiPrompt}`,
        tools: [
          ...tournamentTools(tournaments, tour.id),
          ...coordinatorTools(factory, scope).filter((x) =>
            ["ask_user", "list_workers", "read_worker", "stop_worker", "render_ui", "focus_agent"].includes(x.name),
          ),
        ],
        permissions: factory.subPermissions,
        workdir: dir,
        model: factory.settings.subAgent.model,
        sessionId: `sf-tour-${tour.id}`,
      })
      .then(async (w) => {
        const { model: subModel, reasoningEffort: subEffort } = factory.settings.subAgent
        await w.setModel(subModel, subEffort).catch(() => {})
        return w
      })
      .finally(() => starting.delete(id))
    starting.set(id, p)
  }
  return starting.get(id)!
}

/** A delivery whose coordinator is ready; `sent` settles once the prompt was handed to it, rejecting if it was not. */
type Delivery = { sent: Promise<void> }

/** Marked handled so a caller that settles it later does not trip an unhandled rejection; awaiting `sent` still rejects. */
const delivery = (sent: Promise<void>): Delivery => {
  sent.catch(() => {})
  return { sent }
}

/** Log a delivery that fails instead of waiting for it. */
const logFailure = (d: Delivery) => void d.sent.catch((e) => console.error(e instanceof Error ? e.message : String(e)))

/** Save a delivered prompt and the coordinator's answering run in the conversation, so every UI shows it. */
const recordTurn = (t: Thread, c: Worker, text: string, kind: EventKind | null = eventKind(text)) => {
  threads.append(t.id, { kind }, { id: crypto.randomUUID(), role: "user", content: text })
  if (c === coord) factory.currentThread = t.id
  const tr = new Translator(t.id, crypto.randomUUID())
  const rec = new RunRecorder()
  const off = c.events.subscribe((ev) => {
    for (const e of tr.translate(ev)) rec.add(e)
    if (tr.done) {
      off()
      threads.append(t.id, { kind }, ...rec.messages())
      factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId: t.id })
    }
  })
  factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId: t.id })
}

/**
 * Send a prompt into a conversation from outside a browser run (approval answers, the global
 * coordinator). Saved like any turn, so every UI shows it. Waits while that coordinator is busy.
 */
const deliverToThread = async (
  threadId: string | null,
  text: string,
  kind: EventKind | null = eventKind(text),
): Promise<Delivery> => {
  const t = threadId ? threads.get(threadId) : undefined
  if (t?.cleanedAt)
    return delivery(Promise.reject(new Error(`not delivered: conversation ${t.id} is merged and cleaned up`)))
  if (t?.goalId && goalBlocked(t.goalId))
    return delivery(
      Promise.reject(new Error(`not delivered: goal ${t.goalId} is ${budgetOf(t.goalId).status} at its cost limit`)),
    )
  const c = await coordinatorFor(t)
  const sent = sendWhenIdle(c, factory.coordinatorPrompt(text), () => t && recordTurn(t, c, text, kind)).catch((e) => {
    throw new Error(`delivery to ${c.id} failed: ${e instanceof Error ? e.message : e}`)
  })
  return delivery(sent)
}

/** A notice in the CoS conversation, written by code: no model turn (ADR 0008: rules first, the model only for the rest). */
const cosNote = (text: string): void => {
  const id = deskThread().id
  threads.append(id, { id: crypto.randomUUID(), role: "assistant", content: text })
  factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId: id })
}

/** A report no rule handled goes to the Chief of Staff as one event (queued, never awaited by the sub). */
const reportToGeneral = async (folder: string, t: Thread, r: Report): Promise<void> =>
  cosEvent(t.id, reportPrompt(folder, t.title, t.id, r))

/** Deliver without waiting; failures are logged. */
const deliverAndLog = (threadId: string | null, text: string) =>
  void deliverToThread(threadId, text).then(logFailure, (e) =>
    console.error(`not delivered: ${e instanceof Error ? e.message : e}`),
  )

/** Track a sub-coordinator's turn; when it goes idle done or blocked without reporting, nudge it once to report_up. */
const watchSub = (w: Worker, threadId: string, ev: SessionEvent) => {
  const content = String(fieldsOf(ev.data).content ?? "")
  if (ev.type === "user.message" && !content.startsWith(reportNudge())) factory.turns.set(w.id, freshTurn(Date.now()))
  if (ev.type === "session.error") factory.turn(w.id).blocked = true
  if (ev.type !== "session.idle") return
  const turn = factory.turn(w.id)
  const owned = [...factory.workers.values()].filter((x) => x.owner === w.id)
  const reviews = [...factory.securityReviews.values()]
  const state = {
    turn,
    runningWorkers: owned.filter((x) => x.status === "running").length,
    pendingReview: pendingReview(reviews, w.id) !== undefined,
    pendingDecision: factory.approvals.pending().some((a) => a.threadId === threadId),
    failed:
      owned.some((x) => x.status === "error" && x.lastActivity >= turn.start) ||
      reviews.some((r) => r.scopeId === w.id && r.status === "failed" && r.at >= turn.start),
  }
  if (!inRun(factory, factory.sdlc.get(w.id), () => shouldReport(state))) {
    // New commits without a done report (that one writes the guide itself): write the test guide again.
    const t = threads.get(threadId)
    if (t?.worktree && !t.cleanedAt && state.runningWorkers === 0 && guideOutdated(factory, w.id)) rewriteGuide(t)
    return
  }
  turn.nudged = true
  deliverAndLog(threadId, reportNudge())
}

/** Write the conversation's test guide again, from its newest report_up summary (else its title). */
const rewriteGuide = (t: Thread) => {
  const last = (factory.store.latest("factory.report_up", 2000) as { threadId: string; report: Report }[]).findLast(
    (r) => r.threadId === t.id,
  )
  void writeGuide(factory, subScope(t), last?.report.summary ?? t.title)
}

/** Open a conversation in a folder (id, or a repo path to add) with `meta` set before its first prompt, and send the task. */
const openConversation = async (
  folder: string,
  task: string,
  meta: Pick<Thread, "parentThreadId" | "improvementOf" | "profile"> = {},
) => {
  const f = threads.folder(folder) ?? threads.addFolder(folder)
  const t = createThread(task, f.id)
  threads.setMeta(t.id, meta)
  const sent = await deliverToThread(t.id, `[from the global coordinator] ${task}`)
  return {
    info: {
      threadId: t.id,
      folder: f.name,
      worktree: t.worktree ?? null,
      branch: t.branch ?? null,
    },
    sent,
  }
}

/** Global coordinator tool: open a conversation and give its sub-coordinator a task. */
const startConversation = async (
  folder: string,
  task: string,
  parentThreadId: string | null = null,
  profile?: string,
) => {
  const { info, sent } = await openConversation(folder, task, {
    ...(parentThreadId ? { parentThreadId } : {}),
    ...(profile ? { profile } : {}),
  })
  logFailure(sent)
  return info
}

/**
 * Cleanup: every 10 min, remove the worktree and local branch of each repo conversation whose work is
 * fully merged upstream, and stop its sub-coordinator. The conversation and its memory stay.
 */
const conversationBusy = (threadId: string): boolean =>
  [...factory.workers.values()].some(
    (w) => (w.id === subId(threadId) || w.owner === subId(threadId)) && w.status === "running",
  )

const stopConversationWorkers = async (threadId: string): Promise<void> => {
  for (const w of [...factory.workers.values()])
    if (w.owner === subId(threadId) || w.owner === draftNodeId(threadId)) await factory.stop(w.id)
  if (factory.workers.has(subId(threadId))) await factory.stop(subId(threadId))
}

/** Delete a conversation: stop its workers, discard its worktree, and tell the chat that started it. */
const deleteThread = async (id: string): Promise<void> => {
  const t = threads.get(id)
  const repo = t && threads.folder(t.folderId)?.path
  if (t?.worktree && !t.cleanedAt && repo) {
    await stopConversationWorkers(t.id)
    discardWorktree(repo, t as Worktree)
  }
  onEpicThreadDeleted(id)
  threads.delete(id)
  factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId: id })
  if (t?.worktree) {
    // The chat that started it forgets it; a repeat of the same request starts a new run.
    const parent = t.parentThreadId && threads.get(t.parentThreadId)
    if (parent) deliverAndLog(parent.id, deletedNotice(t))
  } else if (t && factory.workers.has(genId(t.id))) await factory.stop(genId(t.id))
}

const publishWorktreeCleanup = (t: Thread): void => {
  factory.publish("coordinator", "factory.worktree_cleaned", null, now(), {
    threadId: t.id,
    branch: t.branch,
    worktree: t.worktree,
  })
  factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId: t.id })
}

const cleanMergedThread = async (t: Thread): Promise<void> => {
  if (!t.worktree || t.cleanedAt || conversationBusy(t.id)) return
  const repo = threads.folder(t.folderId)?.path
  if (!repo || !fullyMerged(repo, t as Worktree)) return
  const sdlc = factory.sdlc.get(subId(t.id))
  if (sdlc?.gates.some((g) => g.id === "postMerge" && g.chosen))
    void postMergeCheck(repo, t.branch!).then((r) => {
      factory.publish(subId(t.id), "factory.post_merge", null, now(), { threadId: t.id, ...r })
      if (!r.ok) {
        if (factoryConfig().escapes.enabled) {
          const ev = lastEvaluation(factory.evaluations.values(), subId(t.id))
          let sha = "HEAD"
          try {
            sha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
              encoding: "utf8",
            }).trim()
          } catch {}
          if (!hasEscape(factory.root, "post-merge-fail", repo, sha))
            recordEscape(factory.root, {
              kind: "post-merge-fail",
              repo,
              commit: sha,
              revertedCommit: null,
              prUrl: null,
              threadId: t.id,
              configId: sdlc.configId ?? null,
              promptsId: sdlc.promptsId ?? null,
              diff: captureGitDiff(repo, sha),
              criteria: sdlc.criteria,
              reviewFindings: [],
              evaluatorVerdicts: ev?.verdicts.map((v) => `${v.id}:${v.verdict}`) ?? [],
              ciFailureLog: r.detail,
            })
        }
        cosEvent(t.id, `[post-merge ${t.title}] ${r.detail}`)
      }
    })
  try {
    await stopConversationWorkers(t.id)
    removeWorktree(repo, t as Worktree)
    const nowMs = Date.now()
    threads.update(t.id, { cleanedAt: nowMs, ...(t.mergedAt ? {} : { mergedAt: nowMs }) })
    publishWorktreeCleanup(t)
    triggerThreadScore(t, true)
  } catch (e) {
    console.error(`cleanup of ${t.worktree} failed: ${e}`)
  }
}

const cleanMerged = async () => {
  for (const t of threads.list()) await cleanMergedThread(t)
}
loop("clean-merged", "10 minutes", cleanMerged, "30 seconds")

/** Where a chat message goes: the asked thread, or the CoS thread for General chats (ADR 0008). */
const cosTarget = (
  threadId: string,
  prompt: string | null,
  req: Request,
): { threadId: string; prompt: string | null } => {
  const asked = threads.get(threadId)
  const r = cosRoute(asked, !asked && !threads.folder(cookieFolder(req))?.path, prompt, deskThread().id)
  return { threadId: r.threadId ?? threadId, prompt: r.prompt }
}

const ensureAguiThread = (threadId: string, prompt: string | null, req: Request): Response | null => {
  if (prompt === null || threads.get(threadId)) return null
  const requestedFolder = cookieFolder(req)
  const folderId = threads.folder(requestedFolder) ? requestedFolder : GENERAL.id
  try {
    threads.ensure(threadId, prompt, folderId, worktreeFor(folderId))
    return null
  } catch (e) {
    return bad(e)
  }
}

const findAguiWorker = async (id: string | null, threadId: string): Promise<Worker | Response> => {
  let worker: Worker | undefined
  try {
    worker = id ? factory.workers.get(id) : await coordinatorFor(threads.get(threadId))
  } catch (e) {
    return bad(e)
  }
  return worker ?? bad(`unknown worker ${id}`)
}

const recordAguiPrompt = (worker: Worker, threadId: string, prompt: string): void => {
  if (worker === coord) factory.currentThread = threadId
  threads.append(threadId, { id: crypto.randomUUID(), role: "user", content: prompt })
  factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId })
}

/** A run that is still recording, by thread, so a stop request reaches it after the browser closed its stream. */
const activeRuns = new Map<string, { worker: Worker; tr: Translator; finish: () => void }>()

/** Client tool calls (AG-UI frontend tools) waiting for the browser's result, by tool call id. */
const clientCalls = new Map<string, (content: string) => void>()

/** How long a client tool call waits for the browser before the coordinator gets an error result. */
const CLIENT_TOOL_TIMEOUT_MS = 120_000

/** An AG-UI client tool as a session tool: the handler waits until the next run carries the browser's result. */
const clientTool = (t: { name: string; description?: unknown; parameters?: unknown }): Tool<Record<string, unknown>> =>
  defineTool<Record<string, unknown>>(t.name, {
    description: String(t.description ?? ""),
    parameters: (t.parameters ?? { type: "object", properties: {} }) as Record<string, unknown>,
    handler: (_args: unknown, inv: { toolCallId: string }) =>
      new Promise<string>((resolve) => {
        const timer = setTimeout(
          () => (clientCalls.delete(inv.toolCallId), resolve("The UI did not run this tool in time.")),
          CLIENT_TOOL_TIMEOUT_MS,
        )
        clientCalls.set(
          inv.toolCallId,
          (content) => (clearTimeout(timer), clientCalls.delete(inv.toolCallId), resolve(content)),
        )
      }),
  })

/**
 * Give the session the run's client tools (AG-UI `tools`) next to its own: Copilot sessions through setTools, Claude
 * sessions through an MCP server. A run without client tools (Foldkit) puts the session back to its own. Returns the
 * client tool names.
 */
const syncClientTools = async (w: Worker, tools: unknown): Promise<Set<string>> => {
  if (!w.session.setTools) return new Set()
  const own = new Set(w.tools.map((t) => t.name))
  const list = listOf(tools).flatMap((t) => {
    const { name, description, parameters } = fieldsOf(t)
    return typeof name === "string" && !own.has(name) ? [{ name, description, parameters }] : []
  })
  const key = list
    .map((t) => t.name)
    .sort()
    .join(",")
  if (key !== w.clientToolKey) {
    try {
      await w.session.setTools([...w.tools, ...list.map(clientTool)])
      w.clientToolKey = key
    } catch (e) {
      console.error(`client tools not set on ${w.id}: ${e instanceof Error ? e.message : e}`)
      return new Set()
    }
  }
  return new Set(list.map((t) => t.name))
}

/** Persist every answered decision to the conversation worktree's `.factory/decisions.md` ledger. */
const persistDecisionToWorktree = (a: Approval) => {
  const tid = a.reportThreadId ?? a.threadId
  const wt = tid ? threads.get(tid)?.worktree : null
  if (wt) {
    factory.approvals.recordDecision(wt, a)
    recordApprovalDecision(wt, a)
  }
}

/**
 * Answer the decisions a resuming run answers (AG-UI `resume`).
 * A resolved entry answers the decision; a cancelled one leaves it open in the decision center.
 * Returns the answer prompts for the coordinator.
 */
const resumeAnswers = (resume: unknown): string[] =>
  listOf(resume).flatMap((entry) => {
    const r = fieldsOf(entry)
    const payload = fieldsOf(r.payload)
    if (r.status !== "resolved" || typeof payload.answer !== "string") return []
    try {
      const note = typeof payload.note === "string" && payload.note.trim() ? payload.note.trim() : null
      const a = factory.approvals.answer(String(r.interruptId), payload.answer, note)
      persistDecisionToWorktree(a)
      factory.publish("coordinator", "factory.approval_answered", null, now(), a)
      return improvementAnswered(a) ||
        budgetAnswered(a) ||
        goalAnswered(a) ||
        tournamentBudgetAnswered(a) ||
        epicAnswered(a)
        ? []
        : [answerPrompt(a)]
    } catch (e) {
      // Answered elsewhere first, or an unknown id: the coordinator already got that answer.
      console.error(`resume ${String(r.interruptId)}: ${e instanceof Error ? e.message : e}`)
      return []
    }
  })

/** The card of a worker this run started: an AG-UI activity message, updated as the worker changes. */
const workerCard = (ev: FeedEvent): Record<string, unknown> => {
  if (ev.type === "factory.worker_stopped") return { id: ev.workerId, status: "stopped" }
  const w = ev.data as Record<string, unknown>
  const pick = ["id", "name", "status", "harness", "model", "task", "lastMessage"] as const
  return Object.fromEntries(
    pick.flatMap((k) =>
      w[k] === undefined || w[k] === null
        ? []
        : [[k, k === "lastMessage" || k === "task" ? String(w[k]).slice(0, 300) : w[k]]],
    ),
  )
}

type RunOptions = {
  /** Starts the run's work after the stream subscribed; null: nothing to do, the run finishes at once. */
  start: (() => Promise<unknown>) | null
  interrupts: boolean
  clientTools: Set<string>
  /** Client tool calls whose results this run delivers; their completion is not sent again. */
  delivered: string[]
  /** Turn kind of the run's prompt (src/turnKind.ts); its answer is saved with it. */
  kind?: EventKind | null
  /** The UI draws OpenUI Lang only: card tools also send their card as an OpenUI program. */
  openUi?: boolean
}

/**
 * Stream one AG-UI run from the worker's session events until it is idle. The run is saved when it ends,
 * also when the browser left early (a reload, a closed tab): only a stop request (/api/agui/stop) aborts it.
 */
const streamAguiRun = (worker: Worker, threadId: string, runId: string, o: RunOptions): Response => {
  const tr = new Translator(threadId, runId, {
    interrupts: o.interrupts,
    pending: (id) => factory.approvals.get(id)?.status === "pending",
    clientTool: (name) => o.clientTools.has(name),
    ...(o.openUi
      ? {
          card: (name: string, result: string, args: Record<string, unknown>, prefix: string) =>
            cardOpenUi(name, result, worker.id, args, prefix),
        }
      : {}),
  })
  for (const id of o.delivered) tr.clientCalls.add(id)
  const rec = new RunRecorder()
  return sse((send, close) => {
    for (const e of tr.started()) send(e)
    if (o.start === null) {
      send(tr.finished())
      close()
      return () => {}
    }
    const mine = new Set<string>()
    let offEvents = () => {}
    let offFeed = () => {}
    const handle = (events: unknown[]) => {
      for (const e of events) {
        rec.add(e)
        send(e)
      }
      if (!tr.done) return
      offEvents()
      offFeed()
      if (activeRuns.get(threadId)?.tr === tr) activeRuns.delete(threadId)
      if (o.kind === undefined) threads.append(threadId, ...rec.messages())
      else threads.append(threadId, { kind: o.kind }, ...rec.messages())
      factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId })
      queueMicrotask(close)
    }
    offEvents = worker.events.subscribe((ev) => handle(tr.translate(ev)))
    offFeed = factory.feed.subscribe((ev) => {
      if (
        ev.type === "factory.worker_started" &&
        Option.exists(decodeOwner(ev.data), ({ owner }) => owner === worker.id)
      )
        mine.add(ev.workerId)
      if (!mine.has(ev.workerId) || !/^factory\.worker_(started|updated|stopped)$/.test(ev.type)) return
      handle(tr.activity(`worker-${ev.workerId}`, "worker", workerCard(ev)))
    })
    const finish = () => {
      if (tr.done) return
      const out: unknown[] = []
      tr.finish(out, { type: "cancelled" })
      handle(out)
    }
    activeRuns.set(threadId, { worker, tr, finish })
    o.start().catch((e) => {
      handle([{ type: "RUN_ERROR", message: String(e?.message ?? e) }])
      tr.done = true
      handle([])
    })
    // The browser left: keep recording so the run is saved; send() is a no-op from now on.
    return () => {}
  })
}

/** AG-UI stop: abort the thread's running coordinator. Its run ends with the cancelled outcome and is saved. */
const aguiStop = async (req: Request): Promise<Response> => {
  const { threadId } = ((await req.json().catch(() => ({}))) ?? {}) as { threadId?: string }
  const run = threadId ? activeRuns.get(threadId) : undefined
  if (!run) return json({ stopped: false })
  run.tr.cancelled = true
  await run.worker.session.abort().catch((e) => console.error(`abort ${run.worker.id}: ${e}`))
  // A session that sends no idle after the abort still ends the run.
  setTimeout(run.finish, 10_000)
  return json({ stopped: true })
}

/** AG-UI capabilities of the coordinator agent (AgentCapabilities, AG-UI 1.0). */
const CAPABILITIES = {
  identity: { name: "Software factory coordinator", type: "copilot-sdk", provider: "github" },
  transport: { streaming: true, resumable: false },
  tools: { supported: true, clientProvided: true, parallelCalls: true },
  state: { snapshots: false, deltas: false, persistentState: true, memory: true },
  multiAgent: { supported: true, delegation: true },
  reasoning: { supported: true, streaming: true },
  humanInTheLoop: { supported: true, approvals: true, interrupts: true },
  custom: { activityTypes: ["subagent", "worker"], tokenUsage: true },
}

/**
 * AG-UI run on a conversation's coordinator (or a worker). A run brings one of: a new user message, `resume`
 * answers to the decisions the last run ended with, or results of client tools the last run ended at.
 */
const aguiRun = async (id: string | null, url: URL, req: Request): Promise<Response> => {
  const input = fieldsOf(await req.json().catch(() => ({})))
  const asked = typeof input.threadId === "string" ? input.threadId : "default"
  const raw = newUserText(input)
  // One Chief of Staff (ADR 0008): a new General chat or an old (archived) one is answered in the CoS thread.
  const target = id ? { threadId: asked, prompt: raw } : cosTarget(asked, raw, req)
  const threadId = target.threadId
  const prompt = target.prompt
  const ensureError = ensureAguiThread(threadId, prompt, req)
  if (ensureError) return ensureError
  if (!id && threads.get(threadId)?.cleanedAt)
    return bad(
      "This conversation's branch is merged and its worktree was removed. Start a new conversation in the folder.",
    )
  const worker = await findAguiWorker(id, threadId)
  if (worker instanceof Response) return worker
  const runId = typeof input.runId === "string" ? input.runId : crypto.randomUUID()
  const props = fieldsOf(input.forwardedProps)
  const format = typeof props.answer === "string" ? props.answer : url.searchParams.get("answer")
  const clientTools = await syncClientTools(worker, input.tools)
  const results = listOf(input.messages).flatMap((entry) => {
    const { role, id: messageId, toolCallId, content } = fieldsOf(entry)
    return role === "tool" && typeof toolCallId === "string" && clientCalls.has(toolCallId)
      ? [{ id: messageId, toolCallId, content }]
      : []
  })
  const answers = resumeAnswers(input.resume)
  const text = [...answers, ...(prompt === null ? [] : [prompt])].join("\n\n")
  const start = (): (() => Promise<unknown>) | null => {
    if (results.length) {
      // The browser ran the client tools: save their results and let the waiting session continue.
      threads.append(
        threadId,
        ...results.map((m) => ({
          id: String(m.id ?? crypto.randomUUID()),
          role: "tool" as const,
          toolCallId: m.toolCallId,
          content: String(m.content ?? ""),
        })),
      )
      return async () =>
        results.forEach((m) =>
          clientCalls.get(m.toolCallId)?.(typeof m.content === "string" ? m.content : JSON.stringify(m.content)),
        )
    }
    if (!text) return null
    recordAguiPrompt(worker, threadId, text)
    const full = (worker.role === "coordinator" ? factory.coordinatorPrompt(text) : text) + uiContext(input.context)
    return () => worker.send(uiFormat(full, format))
  }
  return streamAguiRun(worker, threadId, runId, {
    start: start(),
    interrupts: props.interrupts === true,
    clientTools,
    delivered: results.map((m) => m.toolCallId),
    ...(text ? { kind: eventKind(text) } : {}),
    openUi: format === "openui",
  })
}

/** Most events a reconnecting feed client gets replayed; past this it reloads instead. */
const REPLAY_LIMIT = 5000

/**
 * Raw factory feed: every worker's SDK events plus factory.* lifecycle events.
 * With ?since=SEQ (or a Last-Event-ID header) it first replays the stored events after SEQ, then a
 * factory.feed_replay marker ({ complete }) and the current worker summaries, then goes live.
 */
const feed = (req: Request, url: URL): Response => {
  const worker = url.searchParams.get("worker")
  // The browser's own reconnect sends Last-Event-ID; it is newer than a since in the URL.
  const since = Number(req.headers.get("last-event-id") ?? url.searchParams.get("since") ?? NaN)
  const wanted = (ev: FeedEvent) =>
    !ev.type.startsWith("model.") && (worker === null || ev.workerId === worker || ev.type.startsWith("factory."))
  return sse((send) => {
    // Visible heartbeat (SSE comments are invisible to EventSource), so a browser can tell a dead feed.
    // The Vite dev proxy keeps a browser's stream open, silent, when the coordinator dies; only this reveals it.
    const ping = () =>
      send({
        seq: -1,
        workerId: "",
        type: "factory.ping",
        agentId: null,
        timestamp: String(Date.now()),
        data: null,
      })
    ping()
    const beat = setInterval(ping, 5_000)
    // Live events that arrive during the replay wait, so none is lost or sent twice.
    let held: FeedEvent[] | null = Number.isFinite(since) && since > 0 ? [] : null
    const off = factory.feed.subscribe((ev: FeedEvent) => {
      if (!wanted(ev)) return
      if (held) held.push(ev)
      else send(ev)
    })
    if (held) {
      const replay = factory.store.after(since, REPLAY_LIMIT, worker)
      let last = since
      for (const ev of replay ?? []) {
        send(ev)
        last = ev.seq
      }
      send({
        seq: -1,
        workerId: "",
        type: "factory.feed_replay",
        agentId: null,
        timestamp: now(),
        data: { complete: replay !== null, replayed: replay?.length ?? 0 },
      })
      // Status changes are not stored; send the current state of every agent instead.
      for (const w of factory.workers.values())
        send({
          seq: -1,
          workerId: w.id,
          type: "factory.worker_updated",
          agentId: null,
          timestamp: now(),
          data: w.summary(),
        })
      for (const ev of held) if (ev.seq > last || ev.seq < 0) send(ev)
      held = null
    }
    return () => (clearInterval(beat), off())
  })
}

/** Deliver an approval answer to the coordinator of the approval's conversation, so it continues. */
const answerApproval = (a: ReturnType<typeof factory.approvals.answer>) => {
  // A config, prompt, instructions, or infra PR proposal applies here, on the human's answer, never in the agent's tool call.
  try {
    const settled = settleProposal(factory.root, a, {
      onInfraPr: (p) => {
        void startConversation(p.folderId, p.task, deskThread().id).catch((err) =>
          console.error(`infra PR start failed: ${err instanceof Error ? err.message : err}`),
        )
      },
    })
    if (settled) {
      publishConfig()
      a = { ...a, note: [a.note, `factory config ${settled}`].filter(Boolean).join("; ") }
    }
  } catch (e) {
    a = {
      ...a,
      note: [a.note, `factory config change failed: ${e instanceof Error ? e.message : e}`].filter(Boolean).join("; "),
    }
  }
  // A decision a CoS event turn opened: its answer is a new event about the same conversation (that session is gone).
  const ev = a.reportThreadId ? null : ledgerOf(factory.root).eventDecision(a.id)
  if (ev) return cosEvent(ev.threadId, answerPrompt(a))
  // R27: an answer to a report goes straight to the reporting conversation; no global coordinator turn.
  if (a.reportThreadId && ruleOn("r27")) {
    cosLog("R27", a.reportThreadId, `relay decision ${a.id}`, "done", `"${a.title}": ${a.answer}`)
    return deliverAndLog(a.reportThreadId, relayText(a))
  }
  // Any other decision of the CoS conversation (a grader proposal, a decision from before event sessions) is an
  // event: the main session holds only the human's conversation. One the main session asked comes back to it, as
  // part of the human's chat.
  const cos = deskThread().id
  if (a.threadId === cos && !ledgerOf(factory.root).deskDecision(a.id)) return cosEvent(null, answerPrompt(a))
  if (a.threadId === cos)
    return void deliverToThread(cos, answerPrompt(a), null).then(logFailure, (e) =>
      console.error(`not delivered: ${e instanceof Error ? e.message : e}`),
    )
  return deliverAndLog(a.threadId, answerPrompt(a))
}

/** Write a Chief of Staff action to the ledger and the feed. */
const cosLog = (
  rule: string,
  threadId: string | null,
  action: string,
  result: "done" | "refused" | "failed",
  detail: string,
) => {
  const e = ledgerOf(factory.root).add({ rule, threadId, action, result, detail })
  factory.publish("coordinator", "factory.cos_action", null, now(), e)
}

/** A rule answers a decision for the human, then the answer flows on like the human's. */
const ruleAnswer = (id: string, pick: string, rule: string, why: string) => {
  try {
    const a = factory.approvals.answer(id, pick, `Chief of Staff rule ${rule}: ${why}`, `cos:${rule}`)
    persistDecisionToWorktree(a)
    factory.publish("coordinator", "factory.approval_answered", null, now(), a)
    cosLog(rule, a.threadId, `answer decision ${a.id}`, "done", `"${a.title}": ${pick} (${why})`)
    if (
      !improvementAnswered(a) &&
      !budgetAnswered(a) &&
      !goalAnswered(a) &&
      !tournamentBudgetAnswered(a) &&
      !epicAnswered(a)
    )
      answerApproval(a)
  } catch (e) {
    cosLog(rule, null, `answer decision ${id}`, "failed", e instanceof Error ? e.message : String(e))
  }
}

/** R14: a ship request whose evaluation passed every criterion is granted by the Chief of Staff. Returns true when granted. */
const r14Grant = (a: Approval): boolean => {
  const scopeId = a.topic === "ship" ? factory.approvals.shipScope(a.id) : null
  if (!scopeId || !ruleOn("r14")) return false
  const mergeRisk = factory.sdlc.get(scopeId)?.mergeRisk ?? null
  const blocker = r14Blocker(lastEvaluation(factory.evaluations.values(), scopeId), mergeRisk)
  if (blocker) {
    cosLog("R14", a.threadId, `ship decision ${a.id}`, "refused", blocker)
    return false
  }
  ruleAnswer(a.id, a.options[0]!, "R14", "every gate done; evaluator passed and merge-risk vector is all low")
  return true
}

/** Shadow mode: Jev predicts each new decision's answer from INSTRUCTIONS.md (re-read each time, so edits apply at once). */
factory.feed.subscribe((ev) => {
  if (ev.type === "factory.approval_answered") {
    holdSweep()
    return
  }
  if (ev.type !== "factory.approval_requested") return
  const requested = Option.flatMap(decodeId(ev.data), ({ id }) => Option.fromNullishOr(factory.approvals.get(id)))
  if (Option.isNone(requested)) return
  const { id } = requested.value
  if (requested.value.attentionKind === "ops") {
    const t = requested.value.threadId ? threads.get(requested.value.threadId) : undefined
    blockersOf(factory.root).record({
      threadId: requested.value.threadId ?? DESK_ID,
      repo: t ? (threads.folder(t.folderId)?.name ?? null) : null,
      kind: "ops",
      key: blockerKey([], requested.value.title),
      sample: requested.value.title,
    })
  }
  holdSweep()
  if (r14Grant(requested.value)) return
  predict(requested.value, readInstructions())
    .catch((e) => (console.error(`shadow prediction failed: ${e}`), null))
    .then((shadow) => {
      const a = factory.approvals.setShadow(id, shadow)
      if (a) factory.publish("coordinator", "factory.approval_shadowed", null, now(), a)
      // R1: Jev at or above the confidence and coverage thresholds answers for the human.
      const threshold = factoryConfig().cos.auto_answer_confidence
      const coveredThreshold = factoryConfig().cos.auto_answer_covered
      const pick =
        a && ruleOn("r1")
          ? r1Pick(
              a,
              threshold,
              isProposal(factory.root, a.id),
              // An event decision that R27 relays to its conversation never comes back to the CoS, so R1 may answer it.
              ledgerOf(factory.root).eventDecision(a.id) !== null && !(a.reportThreadId && ruleOn("r27")),
              coveredThreshold,
            )
          : null
      if (a && pick)
        ruleAnswer(
          a.id,
          pick,
          "R1",
          `Jev confidence ${a.shadow!.confidence.toFixed(2)} >= ${threshold}, coverage ${a.shadow!.covered?.toFixed(2) ?? "unknown"} >= ${coveredThreshold}`,
        )
    })
})

/**
 * Chief of Staff event turns are stateless (ADR 0008): each event gets a fresh session on the CoS runtime with the
 * event, the conversation's case file (its last ledger entries) and the board. One event at a time; the turn is
 * saved in the CoS thread, so the human sees it. The human's own chat with the CoS stays one session.
 */
// Events run in parallel (at most [cos] max_parallel_events at once); events of one conversation run in order, so
// two turns never act on it at once.
const cosChains = new Map<string, Promise<void>>()
let cosRunning = 0
const cosWaiting: (() => void)[] = []
const cosSlot = async <T>(f: () => Promise<T>): Promise<T> => {
  while (cosRunning >= factoryConfig().cos.max_parallel_events) await new Promise<void>((ok) => cosWaiting.push(ok))
  cosRunning++
  try {
    return await f()
  } finally {
    cosRunning--
    cosWaiting.shift()?.()
  }
}
const cosEvent = (caseThread: string | null, event: string): void => {
  const run = () => cosSlot(() => runCosEvent(caseThread, event)).catch((e) => console.error(`CoS event failed: ${e}`))
  if (!caseThread) return void run()
  const next = (cosChains.get(caseThread) ?? Promise.resolve()).then(run)
  cosChains.set(caseThread, next)
  void next.finally(() => cosChains.get(caseThread) === next && cosChains.delete(caseThread))
}

/** Backstop for one event turn; event sessions never wait on a conversation (read_conversation wait is off). */
const COS_EVENT_WAIT_MS = 10 * 60_000

const caseFile = (threadId: string | null): string => {
  if (!threadId) return ""
  const entries = ledgerOf(factory.root).list(10, threadId)
  return entries.length
    ? `\n\n<case-file conversation="${threadId}">\n${entries.map((e) => `- ${new Date(e.at).toISOString()} ${e.rule} ${e.action}: ${e.result} (${e.detail.slice(0, 300)})`).join("\n")}\n</case-file>`
    : ""
}

const runCosEvent = async (caseThread: string | null, event: string): Promise<void> => {
  const cosThread = deskThread()
  const id = `cos-ev-${crypto.randomUUID().slice(0, 8)}`
  const w = await factory.spawn({
    id,
    name: "Chief of Staff · event",
    role: "coordinator",
    owner: DESK_ID,
    threadId: cosThread.id,
    shareRuntimeOf: DESK_ID,
    // Short prompt: an event turn writes markdown, so no live-card or OpenUI Lang reference (ADR 0008 cost).
    system: eventSystem(),
    // Workers it starts belong to the CoS, not to this short session. Decisions it opens come back as events.
    tools: globalScopeTools(DESK_ID, cosThread.id, {
      opened: (approvalId) =>
        cosLog("CoS", caseThread, `event decision ${approvalId}`, "done", "opened by an event turn"),
      noWait: true,
    }),
    permissions: factory.globalPermissions,
    workdir: DESK_DIR,
    model: factory.settings.agent.model,
  })
  try {
    const text = `${event}${caseFile(caseThread)}\n\n<factory-status>\n${JSON.stringify(snapshot())}\n</factory-status>`
    recordTurn(cosThread, w, text)
    await w.send(factory.coordinatorPrompt(text))
    await w.waitIdle(COS_EVENT_WAIT_MS)
  } finally {
    await factory.stop(id).catch(() => {})
  }
}

/**
 * The desk's main session holds only the human's chat (events run in their own sessions). When its context is
 * [cos] renew_context_share full and it is idle, it starts again in a new session from its own short handoff.
 */
loop("desk-renew", "1 minute", async () => {
  const [used, limit] = coord.context ?? [0, 0]
  if (!limit || used / limit < factoryConfig().cos.renew_context_share || coord.status === "running") return
  if (activeRuns.has(deskThread().id)) return
  const next = `sf-coordinator-${Date.now().toString(36)}`
  if (!(await factory.renew(coord, next))) return
  mkdirSync(path.dirname(deskSessionFile), { recursive: true })
  writeFileSync(deskSessionFile, next)
  cosLog("CoS", null, "renew main session", "done", `context ${Math.round((100 * used) / limit)}% -> ${next}`)
  // Part of the human's chat (kind null), so it shows without a filter.
  const id = deskThread().id
  threads.append(
    id,
    { kind: null },
    {
      id: crypto.randomUUID(),
      role: "assistant",
      content: `↻ My context was ${Math.round((100 * used) / limit)}% full, so I continue in a new session from a short handoff.`,
    },
  )
  factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId: id })
})

/** Fire each enabled cron prompt at the coordinator on schedule, skipping while it is busy. */
const lastCron = new Map<string, number>()
loop("crons", "1 second", () => {
  const crons = factory.settings.crons
  for (const k of lastCron.keys()) if (!(k in crons)) lastCron.delete(k)
  const c = factory.workers.get("coordinator")
  if (!c) return
  for (const [name, cron] of Object.entries(crons)) {
    if (!cron.enabled) continue
    if (!lastCron.has(name)) lastCron.set(name, Date.now())
    if (Date.now() - lastCron.get(name)! < cron.everySeconds * 1000 || c.status === "running") continue
    lastCron.set(name, Date.now())
    factory.publish("coordinator", "factory.cron_fired", null, now(), { name })
    cosEvent(null, `[cron: ${name}] ${cron.prompt}`)
  }
})

/**
 * Supervisor: every `supervisor.everySeconds`, check the workers. Stuck, failing, off-track or
 * uncollected workers go to the coordinator as one prompt. An issue is reported once until it changes.
 */
let lastSupervision = Date.now()
const reported = new Map<string, string>()
const latestWorkerActivity = (worker: Worker): string =>
  worker.log
    .filter((e) => e.type === "tool.execution_start" || e.type === "assistant.message")
    .slice(-6)
    .map((e) =>
      e.type === "tool.execution_start"
        ? Option.match(decodeToolStart(e.data), {
            onNone: () => "",
            onSome: (d) => `${d.toolName} ${JSON.stringify(d.arguments ?? {}).slice(0, 200)}`,
          })
        : Option.match(decodeContent(e.data), {
            onNone: () => "",
            onSome: (d) => d.content.slice(0, 300),
          }),
    )
    .join("\n")

/** A worker a gate (security review, code review, independent evaluation) waits on. */
const isGateWorker = (id: string): boolean =>
  [...factory.securityReviews.values(), ...factory.codeReviews.values()].some((r) => r.workerId === id) ||
  [...factory.evaluations.values()].some((e) => e.workerId === id || e.workerIds.includes(id))

const offTrack = new OffTrack()
const offTrackIssues = async (workers: Worker[]): Promise<Issue[]> => {
  offTrack.forget((id) => factory.workers.has(id))
  // R8 scores only workers between tool calls that are not gate or check workers (ADR 0008).
  const running = workers.filter(
    (w) =>
      w.role === "worker" &&
      w.status === "running" &&
      w.task &&
      r8Scores({ step: w.summary().step, toolsInFlight: w.toolsInFlight }, isGateWorker(w.id)),
  )
  const scores = await onTrack(
    running.map((w) => ({ id: w.id, task: w.task!, latest: latestWorkerActivity(w) })),
  ).catch(() => ({}) as Record<string, number>)
  return running.flatMap((worker) =>
    worker.id in scores && offTrack.score(worker.id, scores[worker.id]!)
      ? [
          {
            worker: worker.id,
            name: worker.name,
            kind: "off-track" as const,
            detail: `Jev on-track probability ${scores[worker.id]!.toFixed(2)}, low twice in a row`,
          },
        ]
      : [],
  )
}

const collectSupervisionIssues = async (
  workers: Worker[],
  cfg: typeof factory.settings.supervisor,
): Promise<Issue[]> => {
  // Tournament workers are watched by their job (awaitGateWorker), not the supervisor or R8.
  const tourSubs = new Set(threads.list().flatMap((t) => (t.tournamentId ? [subId(t.id)] : [])))
  workers = workers.filter((w) => !tourSubs.has(w.owner))
  const issues = findIssues(workers, Date.now(), {
    stallSeconds: cfg.stallSeconds,
    uncollectedSeconds: cfg.everySeconds,
    failedToolsInARow: 3,
  })
  if (cfg.offTrackCheck) issues.push(...(await offTrackIssues(workers)))
  return issues
}

const freshSupervisionIssues = (issues: Issue[]): Issue[] => {
  for (const key of reported.keys()) if (!factory.workers.has(key.split("|")[0]!)) reported.delete(key)
  // Rule state of workers that are gone (R6, R7) is dropped too.
  for (const key of issueSeen.keys()) if (!factory.workers.has(key.split("|")[0]!)) issueSeen.delete(key)
  for (const id of stallNudgedAt.keys()) if (!factory.workers.has(id)) stallNudgedAt.delete(id)
  for (const id of r7Asked) if (!factory.workers.has(id)) r7Asked.delete(id)
  return issues.filter((issue) => reported.get(`${issue.worker}|${issue.kind}`) !== issue.detail)
}

const groupIssuesByOwner = (issues: Issue[], coordinator: Worker): Map<string, Issue[]> => {
  const grouped = new Map<string, Issue[]>()
  for (const issue of issues) {
    const owner = factory.workers.get(issue.worker)?.owner ?? coordinator.id
    grouped.set(owner, [...(grouped.get(owner) ?? []), issue])
  }
  return grouped
}

/** How often each worker had each issue kind (R6, R7: the second time acts harder). */
const issueSeen = new Map<string, number>()

/** R6, R7, R8: act on an issue in code. Returns false when the issue goes to its owner as before. */
/** R6: when each worker was last nudged. R7: workers whose failures already went to the human (one card each). */
const stallNudgedAt = new Map<string, number>()
const r7Asked = new Set<string>()

const ruleIssue = async (issue: Issue, coordinator: Worker): Promise<boolean> => {
  const key = `${issue.worker}|${issue.kind}`
  const w = factory.workers.get(issue.worker)
  // R6 counts nudges per stall (activity after a nudge starts over); others count fresh issues.
  const seen =
    issue.kind === "stalled" && w ? stallNudges(stallNudgedAt.get(w.id), w.lastActivity) : (issueSeen.get(key) ?? 0)
  const action = issueAction(issue.kind, seen, ruleOn)
  if (!action) return false
  issueSeen.set(key, (issueSeen.get(key) ?? 0) + 1)
  if (!w) return true
  if (action === "to-human" && r7Asked.has(w.id)) return true
  if (action === "to-human") r7Asked.add(w.id)
  const ownerId = w.owner ?? coordinator.id
  const owner = factory.workers.get(ownerId)
  const threadOfOwner = threads.list().find((t) => subId(t.id) === ownerId)?.id ?? null
  const rule = issue.kind === "stalled" ? "R6" : issue.kind === "failing-tools" ? "R7" : "R8"
  const toOwner = (text: string) =>
    owner && owner !== coordinator && threadOfOwner ? deliverAndLog(threadOfOwner, text) : cosEvent(null, text)
  switch (action) {
    case "nudge":
      stallNudgedAt.set(w.id, Date.now())
      await w
        .send(
          `[Chief of Staff · rule R6] You have been silent for a while (${issue.detail}). Continue your task now, or finish with what you have and say what blocks you.`,
        )
        .catch(() => {})
      break
    case "stop":
      await factory.stop(w.id).catch(() => {})
      toOwner(
        `[Chief of Staff · rule R6] Worker ${w.name} (${w.id}) stalled again after a nudge (${issue.detail}) and was stopped. Read it with read_worker, then spawn a replacement with a narrower task, or report blocked.`,
      )
      break
    case "to-owner":
      toOwner(
        `[Chief of Staff · rule R7] Worker ${w.name} (${w.id}): ${issue.detail}. Read it with read_worker and send it a concrete correction with message_worker, or stop it and spawn a replacement.`,
      )
      break
    case "to-human": {
      const item = factory.approvals.open({
        threadId: threadOfOwner,
        title: `Worker ${w.name} keeps failing tool calls`,
        summary: `Rule R7: ${issue.detail}\n\nIts owner already got the errors once.`,
        options: ["Stop the worker", "Let it continue"],
        optionDetails: ["Its owner spawns a replacement", "Nothing changes"],
        context: "Chief of Staff · R7",
        ...(threadOfOwner ? { reportThreadId: threadOfOwner } : {}),
        topic: "other",
      })
      factory.publish("coordinator", "factory.approval_requested", null, now(), item)
      break
    }
    case "warn-owner":
      toOwner(
        `[Chief of Staff · rule R8] Worker ${w.name} (${w.id}) may be off its task: ${issue.detail}. It keeps running. Its latest activity:\n${latestWorkerActivity(w).slice(0, 1200)}\nIf it is off track, message_worker with a correction or stop_worker; else do nothing.`,
      )
      break
  }
  cosLog(rule, threadOfOwner, `${action} ${w.name}`, "done", issue.detail)
  return true
}

const sendSupervisionIssues = async (all: Issue[], coordinator: Worker): Promise<void> => {
  const issues: Issue[] = []
  for (const issue of all) {
    if (await ruleIssue(issue, coordinator)) reported.set(`${issue.worker}|${issue.kind}`, issue.detail)
    else issues.push(issue)
  }
  for (const [owner, list] of groupIssuesByOwner(issues, coordinator)) {
    const recipient = factory.workers.get(owner) ?? coordinator
    if (recipient.status === "running") continue
    for (const issue of list) reported.set(`${issue.worker}|${issue.kind}`, issue.detail)
    if (recipient === coordinator) cosEvent(null, supervisorPrompt(list))
    else
      recipient
        .send(factory.coordinatorPrompt(supervisorPrompt(list)))
        .catch((e) => console.error(`supervisor prompt failed: ${e}`))
  }
}

// ---------- Chief of Staff rules in the service (ADR 0008) ----------

/** The task a conversation was started with: its first user message, else its title. */
const firstTask = (t: Thread): string => {
  const m = threads.firstUser(t.id)
  return typeof m === "string" ? m : t.title
}

/** R26, R29, R28: why start_conversation must not start this task now, or null. */
const startHold = (folder: string, task: string, fresh = false): string | null => {
  if (factory.spawnHold) return factory.spawnHold
  if (fresh || !ruleOn("r26")) return null
  const f = threads.folder(folder)
  const dup = f
    ? threads
        .list()
        .find((t) => t.folderId === f.id && t.worktree && !t.cleanedAt && !t.archivedAt && sameTask(firstTask(t), task))
    : undefined
  if (!dup) return null
  cosLog("R26", dup.id, `hold duplicate task in ${f!.name}`, "refused", task.slice(0, 200))
  return `Rule R26: conversation ${dup.id} ("${dup.title}") in ${f!.name} already has this task. Message it, or ask the human with request_approval before starting a duplicate.`
}

/** R24: the same blocker twice stops the conversation's workers and asks the human. */
const cosState = new CosState(factory.root)
const todoAuth = makeTickTickAuth({
  uiUrl: () => process.env.SF_UI_URL ?? "http://localhost:5174/",
})
const todoSource = makeTickTickTodoSource({
  accessToken: async () => {
    const token = await todoAuth.accessToken()
    if (!token) throw new Error("Todo source is disconnected")
    return token
  },
  tag: factoryConfig().todo.tag,
  markExpired: () => todoAuth.markUnauthorized(),
})
const todoPending = cosState.map<PendingTodoRelease>("todo-release")
const todoLifecycle = makeTodoLifecycle({
  threads,
  pending: todoPending,
  threadUrl: (id) => factoryThreadUrl(id),
  changed: (threadId) => factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId }),
  onError: (id, message) => cosLog("TODO", id, message, "failed", "TickTick lifecycle will retry"),
  actions: {
    task: async (id) => (await Effect.runPromise(todoSource.task(id))).task,
    claim: (task, url, marker) => Effect.runPromise(todoSource.claim(task, url, marker)),
    note: (task, text, marker) => Effect.runPromise(todoSource.note(task, text, marker)),
    release: (task, reason, checkpoint, marker) =>
      Effect.runPromise(todoSource.release(task, reason, checkpoint, marker)),
    complete: (task, url, onCommented, commentPosted, marker) =>
      Effect.runPromise(todoSource.complete(task, url, { commentPosted, onCommented, marker })),
  },
})
const todoApi = makeTodoApi({
  enabled: () => factoryConfig().todo.enabled,
  threads,
  uiUrl: process.env.SF_UI_URL ?? "http://localhost:5174/",
  coordinatorAddress: process.env.SF_ADDR ?? "127.0.0.1:7700",
  resetSource: () => todoSource.resetConnection(),
  auth: todoAuth,
  source: {
    lists: () => Effect.runPromise(todoSource.lists()),
    tasks: (listId) => Effect.runPromise(todoSource.tasks(listId)),
    task: (id) => Effect.runPromise(todoSource.task(id)),
  },
  onError: () => cosLog("TODO", null, "API request", "failed", "TickTick request failed"),
})
const lastBlocker = cosState.map<string>("r24-blocker")
/** When each conversation last reported (R25). */
const lastReportAt = cosState.map<{ at: number; status: string }>("last-report")
/** Every live agent below `owner` (children, their children, ...). */
const descendants = (owner: string): string[] => {
  const out: string[] = []
  const walk = (id: string) => {
    for (const w of factory.workers.values())
      if (w.owner === id && !out.includes(w.id)) {
        out.push(w.id)
        walk(w.id)
      }
  }
  walk(owner)
  return out
}

/** Rules on a report. True when a rule handled it (done, or R24): no CoS model turn, only a note in the CoS thread. */
const cosOnReport = async (threadId: string, r: Report): Promise<boolean> => {
  lastReportAt.set(threadId, { at: Date.now(), status: r.status })
  if (r.status !== "blocked") {
    lastBlocker.delete(threadId)
    return r.status === "done"
  }
  const key = blockerKey(r.gaps, r.summary)
  const t = threads.get(threadId)
  blockersOf(factory.root).record({
    threadId,
    repo: t ? (threads.folder(t.folderId)?.name ?? null) : null,
    kind: classifyAttentionKind({ title: key, summary: r.summary, options: [], topic: "other" }),
    key,
    sample: r.gaps[0] ?? r.summary,
  })
  const repeat = lastBlocker.get(threadId) === key
  lastBlocker.set(threadId, key)
  if (!repeat || !ruleOn("r24")) return false
  // Every agent under the conversation, also workers its workers and gates started.
  for (const id of descendants(subId(threadId))) await factory.stop(id).catch(() => {})
  const item = factory.approvals.open({
    threadId,
    title: `Same blocker twice: ${t?.title.slice(0, 80) ?? threadId}`,
    summary: `Rule R24 stopped this conversation's workers: it reported the same blocker twice.\n\n${r.summary.slice(0, 1500)}${r.gaps.length ? `\n\nGaps:\n- ${r.gaps.join("\n- ")}` : ""}`,
    options: ["Retry with my note", "Stop this conversation"],
    optionDetails: ["The sub-coordinator gets your note and continues", "Nothing more runs here"],
    allowText: true,
    context: "Chief of Staff · R24",
    reportThreadId: threadId,
    topic: "other",
  })
  factory.publish("coordinator", "factory.approval_requested", null, now(), item)
  cosLog("R24", threadId, "stop loop, ask the human", "done", key.slice(0, 200))
  return true
}

const triggerThreadScore = (t: Thread, merged: boolean) => {
  const cfg = factoryConfig()
  if (!cfg.scorers.enabled || !t.worktree) return
  const sdlc = factory.sdlc.get(subId(t.id))
  const workerRecords = scorerDb.list({ limit: 500 }).filter((r) => r.threadId === t.id && r.scope !== "thread")
  const reviewRounds = workerRecords.filter((r) => r.step === "review").length
  const humanEscalations = factory.approvals
    .list()
    .filter((a) => a.threadId === t.id || a.reportThreadId === t.id).length
  const endAt = t.mergedAt ?? t.cleanedAt ?? Date.now()
  const cycleMinutes =
    typeof t.createdAt === "number" && endAt >= t.createdAt ? Number(((endAt - t.createdAt) / 60_000).toFixed(2)) : null
  void Effect.runPromise(
    scoreCompletedThread(
      {
        threadId: t.id,
        folderId: t.folderId,
        title: t.title,
        configId: sdlc?.configId ?? workerRecords[0]?.configId ?? null,
        promptsId: sdlc?.promptsId ?? workerRecords[0]?.promptsId ?? null,
        workerRecords,
        reviewRounds,
        humanEscalations,
        cycleMinutes,
        merged,
        db: scorerDb,
      },
      cfg,
    ),
  )
    .then((row) => {
      if (row) factory.publish(row.worker, "factory.worker_scored", null, now(), row)
    })
    .catch(() => {})
}

/** R17 after merge_pr merged: hold the repo's merges until main CI is green. R21/R22 rebase on demand (merge_pr). */
const afterMerge = (t: Thread, repo: string, m: MergeResult) => {
  threads.update(t.id, {
    mergedAt: Date.now(),
    ...(m.sha ? { mergedSha: m.sha } : {}),
    ...(m.pr ? { mergedPr: m.pr } : {}),
  })
  const before = factory.repoGates.get(repo)
  const waiting = (before.waiting ?? []).filter((id) => id !== t.id)
  factory.repoGates.set(repo, {
    ...before,
    waiting,
    settling: ruleOn("r17") && m.sha ? { pr: m.pr ?? "?", sha: m.sha, at: Date.now() } : undefined,
  })
  const hold = factory.repoGates.get(repo)
  if (hold.red?.fixThread === t.id) factory.repoGates.set(repo, { ...hold, red: { ...hold.red, fixThread: null } })
  triggerThreadScore(threads.get(t.id) ?? t, true)
}

/** R15, R16, R17: per repo, check CI on main. Red: one fix conversation, others hold; green: release the holds. */
const lastMainPoll = new Map<string, number>()
/** Repos whose main has had checks: there, no checks yet on a new commit means they have not started. */
const reposWithChecks = cosState.map<true>("repos-with-checks")
const watchMain = async () => {
  const every = factoryConfig().cos.main_ci_poll_seconds * 1000
  const repos = new Set(
    threads
      .list()
      .filter((t) => t.worktree && !t.cleanedAt && !t.archivedAt)
      .map((t) => threads.folder(t.folderId)?.path)
      .filter((p): p is string => !!p),
  )
  for (const [repo] of factory.repoGates.all()) repos.add(repo)
  for (const repo of repos) {
    if (Date.now() - (lastMainPoll.get(repo) ?? 0) < every) continue
    lastMainPoll.set(repo, Date.now())
    const main = await mainChecks(repo)
    if (!main) continue
    const hold = factory.repoGates.get(repo)
    if (main.state !== "NONE") reposWithChecks.set(repo, true)
    // R17: a merge hold whose main CI never finishes (skipped or path-filtered checks) ends after 30 min.
    const stale = !hold.red && hold.settling && settleDone(main.state, hold.settling.at, Date.now())
    if (stale && main.state !== "SUCCESS")
      cosLog(
        "R17",
        null,
        `release merge hold in ${repo}`,
        "done",
        `no green checks on main after 30 min (${main.state})`,
      )
    if (!stale && (main.state === "PENDING" || (main.state === "NONE" && reposWithChecks.get(repo)))) continue
    if (stale || main.state === "SUCCESS" || main.state === "NONE") {
      // The conversation told to merge next has the slot until it merges (or 30 min pass: stale).
      if (!stale && hold.settling?.reservedFor) continue
      if (hold.red)
        cosLog("R15", hold.red.fixThread, `main green in ${repo}`, "done", `merges resume at ${main.sha.slice(0, 10)}`)
      // One waiting conversation at a time: it gets a reserved slot; its merge starts the next R17 hold.
      const cur = factory.repoGates.get(repo)
      const [next, ...rest] = cur.waiting ?? []
      factory.repoGates.set(repo, {
        ...(cur.merging ? { merging: cur.merging } : {}),
        waiting: rest,
        ...(next ? { settling: { pr: "(next in line)", sha: main.sha, at: Date.now(), reservedFor: next } } : {}),
      })
      if (next) deliverAndLog(next, `[Chief of Staff · rules R15/R17] CI on main is green. Call merge_pr again now.`)
      continue
    }
    // Red: the merge that just landed (R17) is now the cause; keep holding until a fix lands.
    if (!ruleOn("r15")) continue
    const fix = hold.red?.fixThread ? threads.get(hold.red.fixThread) : undefined
    // Red replaces a settling hold; waiting conversations and a running merge are kept.
    const keep = () => {
      const cur = factory.repoGates.get(repo)
      return {
        ...(cur.merging ? { merging: cur.merging } : {}),
        ...(cur.waiting ? { waiting: cur.waiting } : {}),
      }
    }
    if (fix && !fix.cleanedAt && !fix.archivedAt) {
      factory.repoGates.set(repo, { ...keep(), red: hold.red! })
      continue
    }
    // R16: no live fix conversation (none yet, or its fix merged and main is still red): start one.
    const folder = threads.folders().find((f) => f.path === repo)
    if (factoryConfig().escapes.enabled) {
      if (!hasEscape(factory.root, "red-main", repo, main.sha)) {
        const attr = resolveCommitAttribution({
          repo,
          targetCommit: main.sha,
          threads: threads.list().map((t) => ({
            id: t.id,
            title: t.title,
            branch: t.branch,
            mergedSha: t.mergedSha,
            mergedPr: t.mergedPr,
            repoPath: threads.folder(t.folderId)?.path,
          })),
          scores: scorerDb.list({ limit: 500 }),
          sdlcForThread: (tid) => factory.sdlc.get(subId(tid)),
        })
        recordEscape(factory.root, {
          kind: "red-main",
          repo,
          commit: main.sha,
          revertedCommit: null,
          prUrl: attr.prUrl,
          threadId: attr.threadId,
          configId: attr.configId,
          promptsId: attr.promptsId,
          diff: captureGitDiff(repo, main.sha),
          criteria: attr.criteria,
          reviewFindings: [],
          evaluatorVerdicts: [],
          ciFailureLog: `main CI ${main.state} at ${main.sha}`,
        })
      }
    }
    if (!folder || factory.spawnHold) continue
    const task = `Fix CI on main (Chief of Staff rule R15). The newest commit on main, ${main.sha}, has failing checks. Diagnose with \`gh run list --branch main\` and \`gh run view <id> --log-failed\`, fix the cause in this worktree, verify, ship and merge with merge_pr. Keep the change to the CI failure only.`
    const info = await startConversation(folder.id, task, deskThread().id)
    factory.repoGates.set(repo, {
      ...keep(),
      red: { fixThread: info.threadId, since: hold.red?.since ?? Date.now() },
    })
    cosLog(
      "R15",
      info.threadId,
      `fix red main in ${folder.name}`,
      "done",
      `main ${main.sha.slice(0, 10)} checks ${main.state}`,
    )
  }
  if (factoryConfig().escapes.enabled) {
    const allThreads = threads.list().map((t) => ({
      id: t.id,
      title: t.title,
      branch: t.branch,
      mergedSha: t.mergedSha,
      mergedPr: t.mergedPr,
      repoPath: threads.folder(t.folderId)?.path,
    }))
    const recentScores = scorerDb.list({ limit: 500 })
    for (const repo of repos) {
      for (const rev of detectRevertCommits(repo)) {
        const targetCommit = rev.revertedCommit ?? rev.revertCommit
        if (!hasEscape(factory.root, "revert", repo, targetCommit)) {
          const attr = resolveCommitAttribution({
            repo,
            targetCommit,
            subject: rev.subject,
            threads: allThreads,
            scores: recentScores,
            sdlcForThread: (tid) => factory.sdlc.get(subId(tid)),
          })
          recordEscape(factory.root, {
            kind: "revert",
            at: rev.at || undefined,
            repo,
            commit: targetCommit,
            revertedCommit: rev.revertedCommit,
            prUrl: attr.prUrl,
            threadId: attr.threadId,
            configId: attr.configId,
            promptsId: attr.promptsId,
            diff: captureGitDiff(repo, targetCommit),
            criteria: attr.criteria,
            reviewFindings: [],
            evaluatorVerdicts: [],
            ciFailureLog: `${rev.subject} (revert ${rev.revertCommit.slice(0, 10)})`,
          })
        }
      }
    }
  }
}
loop("cos-main-ci", "30 seconds", watchMain)

/** R25: a sub-coordinator idle without a report: done (PR merged) is archived; not done is told to report. */
const r25Told = new Map<string, number>()
const idleSweep = async () => {
  if (!ruleOn("r25")) return
  const quietMs = factoryConfig().cos.idle_report_minutes * 60_000
  for (const t of threads.list()) {
    if (!t.worktree || t.archivedAt || t.goalId) continue
    // Merged and cleaned up: its sub-coordinator is already stopped.
    if (t.cleanedAt) {
      archiveDone(t)
      continue
    }
    const w = factory.workers.get(subId(t.id))
    if (!w || (r25Told.get(t.id) ?? 0) >= w.lastActivity) continue
    const idle =
      w.status === "idle" && ![...factory.workers.values()].some((x) => x.owner === w.id && x.status === "running")
    const quiet = Date.now() - w.lastActivity
    if (!idle || quiet < quietMs) continue
    r25Told.set(t.id, Date.now())
    const last = lastReportAt.get(t.id)
    const hasReported = (last?.at ?? 0) >= factory.turn(w.id).start
    // Done = its PR is merged; with no PR (research, plan only), its last report said done (gh is async).
    const { pr } = await prOf(t)
    if (pr?.state === "MERGED" && !t.mergedAt) {
      threads.update(t.id, { mergedAt: Date.now(), ...(pr.url ? { mergedPr: pr.url } : {}) })
    }
    const done = pr ? pr.state === "MERGED" : last?.status === "done"
    const action = r25Action({ idle, quietMs: quiet, done, reported: hasReported }, quietMs)
    if (action === "archive") {
      archiveDone(t)
      void cleanMergedThread(t)
    } else if (action === "report") {
      cosLog("R25", t.id, "tell it to report up", "done", `idle ${Math.round(quiet / 60_000)} min, PR not merged`)
      deliverAndLog(t.id, reportNudge())
    }
  }
}
const archiveDone = (t: Thread) => {
  threads.update(t.id, { archivedAt: Date.now() })
  factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId: t.id })
  cosLog("R25", t.id, "archive as successful", "done", t.mergedAt || t.cleanedAt ? "PR merged" : "done")
  triggerThreadScore(threads.get(t.id) ?? t, Boolean(t.mergedAt))
}

const proposeR31Redraft = async (
  failures: readonly FailureCitation[],
  snapshots: readonly SnapshotMetrics[],
  cfg: ReturnType<typeof factoryConfig>,
  cluster?: FailureCluster | null,
): Promise<{ proposed: boolean; detail: string }> => {
  if (cluster && !cluster.ready) {
    return {
      proposed: false,
      detail: `largest failure cluster ${cluster.key} has ${cluster.failures.length}/${cfg.cos.r31_cluster_min_failures} failures; waiting for a clear root-cause cluster`,
    }
  }
  const activeFailures = cluster ? cluster.failures : failures

  if (cluster?.category === "infra") {
    const folder = cluster.folderId ? threads.folder(cluster.folderId) : threads.folders().find((f) => f.path)
    if (!folder?.path) {
      return {
        proposed: false,
        detail: `infra failure cluster ${cluster.key} has no registered repo folder for a PR proposal`,
      }
    }
    const title = `Fix recurring factory tool/env friction (${folder.name})`
    const existing = factory.approvals
      .pending()
      .find((a) => isProposal(factory.root, a.id) && a.title === `Open infra PR: ${title}`)
    if (existing) {
      return {
        proposed: false,
        detail: `infra PR proposal ${existing.id} is still awaiting a human decision`,
      }
    }
    const reviewers = resolveCodeowners(folder.path)
    const examples = activeFailures
      .slice(0, 6)
      .map((f) => `- ${f.summary}`)
      .join("\n")
    const proposal: Proposal = {
      kind: "infra_pr",
      folderId: folder.id,
      title,
      reviewers,
      reason: `R31 clustered ${activeFailures.length} recurring tool/command/environment failures in ${folder.name} instead of rewriting agent prompts.`,
      task: `Investigate and fix the recurring environment/tooling failures detected by R31 in ${folder.name}:\n\n${examples}\n\nFix the underlying setup script, skill, or test harness command, verify the fix locally, and open a PR${reviewers.length ? ` requesting review from ${reviewers.join(", ")}` : ""}.`,
    }
    checkProposal(proposal)
    openProposalCard(proposal, undefined, "Chief of Staff · R31")
    return {
      proposed: true,
      detail: `infra PR proposal for ${folder.name} is awaiting human review`,
    }
  }

  const name = cluster?.targetPrompt ?? "tasks/implement-rules"
  const existing = factory.approvals
    .pending()
    .find((a) => isProposal(factory.root, a.id) && a.title === `Change prompt ${name}`)
  if (existing)
    return {
      proposed: false,
      detail: `prompt proposal ${existing.id} is still awaiting a human decision`,
    }
  const attempts = ledgerOf(factory.root)
    .list(1000)
    .filter((entry) => entry.rule === "R31H" && entry.action === "holistic prompt redraft")
  const lastProposal = attempts.find((entry) => entry.result === "done")
  if (lastProposal && Date.now() - lastProposal.at < 7 * 86_400_000)
    return {
      proposed: false,
      detail: "R31 prompt redraft cooldown is active after a recent human proposal",
    }
  const lastAttempt = attempts[0]
  if (lastAttempt?.result === "refused" && Date.now() - lastAttempt.at < 60 * 60_000)
    return {
      proposed: false,
      detail: "R31 prompt redraft cooldown is active after a recent attempt",
    }

  const original = promptFile(name).body
  const dir = mkdtempSync(path.join(tmpdir(), "sf-r31-redraft-"))
  let worker: Worker | undefined
  try {
    const snapshotSummary = snapshots
      .map((s) => `${s.key}: pass=${(s.passRate * 100).toFixed(1)}%, workers=${s.workers}, escapes=${s.escapes}`)
      .join("\n")
    worker = await factory.spawn({
      name: "r31-redraft",
      role: "worker",
      step: "evaluate",
      model: cfg.models.review.gpt,
      workdir: dir,
      permissions: evaluatorPermissions(dir),
      task: `${buildRedraftPrompt(name, original, activeFailures, cfg.cos.r31_budget_growth_max)}\n\nSnapshot results:\n${snapshotSummary}\n\nReturn only the complete replacement prompt body. Do not use a code fence or add commentary.`,
    })
    if (!(await worker.waitIdle(5 * 60_000)) || worker.status !== "idle")
      return { proposed: false, detail: "R31 redraft worker did not finish within five minutes" }

    const text = worker.lastMessage?.trim() ?? ""
    const budget = checkRedraftBudget(original, text, cfg.cos.r31_budget_growth_max)
    if (!budget.ok) return { proposed: false, detail: budget.reason }
    const proposal: Proposal = {
      kind: "prompt",
      name,
      text,
      reason: `R31 clustered ${activeFailures.length} failure(s) targeting ${name} across ${snapshots.length} prompt/config snapshot(s). The proposed full rewrite passed the configured size budget.`,
    }
    checkProposal(proposal)
    const evaluation = await evaluatePrompt(factory.root, factory.approvals.list(), name, original, text)
    const item = factory.approvals.open({
      kind: "approval",
      threadId: factory.currentThread,
      ...describeProposal(proposal, evaluation),
      options: [APPLY, REJECT],
      optionDetails: ["Write the prompt override", "Keep the current prompt"],
      context: "Chief of Staff · R31",
      topic: "other",
      humanOnly: true,
    })
    saveProposal(factory.root, item.id, proposal)
    factory.publish("coordinator", "factory.approval_requested", null, now(), item)
    return {
      proposed: true,
      detail: `prompt proposal ${item.id} (${name}) is awaiting human review`,
    }
  } catch (error) {
    return {
      proposed: false,
      detail: `R31 redraft failed: ${error instanceof Error ? error.message : String(error)}`,
    }
  } finally {
    if (worker) await factory.stop(worker.id).catch((error) => console.error(`R31 worker cleanup failed: ${error}`))
    rmSync(dir, { recursive: true, force: true })
  }
}

loop("cos-idle", "1 minute", idleSweep)
loop(
  "cos-r31",
  "1 hour",
  () => {
    const cfg = factoryConfig()
    const publish = (entry: ReturnType<ReturnType<typeof ledgerOf>["add"]>) =>
      factory.publish("coordinator", "factory.cos_action", null, now(), entry)
    r31Tick({ root: factory.root, db: accountabilityDb, config: cfg, publish })
    const calibrated = new Set(
      accountabilityCalibration(accountabilityDb, cfg.accountability)
        .filter((c) => c.calibrated)
        .map((c) => c.control),
    )
    void Effect.runPromise(
      runHolisticR31({
        root: factory.root,
        grades: accountabilityDb.rows(),
        calibrated,
        scores: scorerDb.list({ limit: 500 }),
        escapes: listEscapes(factory.root, { limit: 200 }),
        config: cfg,
        publish,
        proposeRedraft: (failures, snapshots, cluster) => proposeR31Redraft(failures, snapshots, cfg, cluster),
      }),
    ).catch((error) => console.error(`R31 analysis failed: ${error instanceof Error ? error.message : error}`))
  },
  "5 minutes",
)
const openProposalCard = (p: Proposal, evaluation?: PromptEvaluation, context = "Chief of Staff") => {
  const { title, summary } = describeProposal(p, evaluation)
  const item = factory.approvals.open({
    threadId: deskThread().id,
    title,
    summary,
    options: [APPLY, REJECT],
    optionDetails: ["Apply this change now", "Keep current settings"],
    context,
    topic: "other",
    attentionKind: "accountability",
    humanOnly: true,
  })
  saveProposal(factory.root, item.id, p)
  factory.publish("coordinator", "factory.approval_requested", null, now(), item)
}

loop(
  "cos-r32",
  "1 hour",
  async () => {
    if (!ruleOn("r32")) return
    await r32Tick({
      approvals: factory.approvals.list(),
      state: cosState,
      ledger: ledgerOf(factory.root),
      ignoredInstructions: ignoredInstructionProposalRules(factory.root),
      propose: async (additions, reason) => {
        const current = readInstructions()
        const proposed = `${current.trimEnd()}\n${additions.join("\n")}\n`
        const evaluation = await evaluateInstructions(factory.approvals.list(), current, proposed)
        openProposalCard({ kind: "instructions", additions, reason }, evaluation, "Chief of Staff · R32")
      },
      publish: (entry) => factory.publish("coordinator", "factory.cos_action", null, now(), entry),
    })
  },
  "6 minutes",
)
loop(
  "cos-r33",
  "1 hour",
  () => {
    if (!ruleOn("r33")) return
    r33Tick({
      blockers: blockersOf(factory.root),
      state: cosState,
      ledger: ledgerOf(factory.root),
      notify: (digest, clusters) =>
        cosNote(
          `[Chief of Staff · rule R33] Weekly host/ops friction digest (${clusters.length} recurring cluster${clusters.length === 1 ? "" : "s"} in the last 14 days):\n${digest}`,
        ),
      proposeInfraPr: (cluster) => {
        const folder =
          threads.folders().find((f) => f.path && f.name === cluster.repos[0]) ?? threads.folders().find((f) => f.path)
        if (!folder?.path) return
        const title = `Eliminate ops blocker: ${cluster.key.slice(0, 60)}`
        const dup = factory.approvals
          .pending()
          .some((a) => isProposal(factory.root, a.id) && a.title === `Open infra PR: ${title}`)
        if (dup) return
        const reviewers = resolveCodeowners(folder.path)
        const proposal: Proposal = {
          kind: "infra_pr",
          folderId: folder.id,
          title,
          reviewers,
          reason: `R33 observed "${cluster.key}" ${cluster.count} times across ${cluster.threadCount} threads in the last 14 days.`,
          task: `Resolve recurring ops/environment blocker "${cluster.key}" (${cluster.count} occurrences across ${cluster.threadCount} threads).\n\nRepresentative report:\n${cluster.sample}\n\nFix the setup script, dependency configuration, or local tooling, verify locally, and open a PR${reviewers.length ? ` requesting review from ${reviewers.join(", ")}` : ""}.`,
        }
        checkProposal(proposal)
        openProposalCard(proposal, undefined, "Chief of Staff · R33")
      },
      publish: (entry) => factory.publish("coordinator", "factory.cos_action", null, now(), entry),
    })
  },
  "7 minutes",
)
loop(
  "cos-r34",
  "1 hour",
  () => {
    if (!ruleOn("r34")) return
    r34Tick({
      yieldStore: yieldOf(factory.root),
      config: factoryConfig(),
      state: cosState,
      ledger: ledgerOf(factory.root),
      proposeConfig: (key, value, reason) =>
        openProposalCard({ kind: "config", key, value, reason }, undefined, "Chief of Staff · R34"),
      notify: (advisories) =>
        cosNote(
          `[Chief of Staff · rule R34] Low-yield gates/lenses below catch-rate floor:\n${advisories.map(({ row, reason }) => `- ${row.kind} ${row.name}: ${row.catches}/${row.completedRuns} completed selected runs; ${row.failedRuns} failed; ${(row.catchRate * 100).toFixed(1)}%; $${row.totalCostUsd.toFixed(2)}. ${reason}`).join("\n")}`,
        ),
      publish: (entry) => factory.publish("coordinator", "factory.cos_action", null, now(), entry),
    })
  },
  "8 minutes",
)
// The ledger and blocker history keep 90 days.
loop(
  "cos-ledger-prune",
  "1 day",
  () => {
    ledgerOf(factory.root).prune()
    blockersOf(factory.root).prune()
  },
  "1 minute",
)

/** R28, R29: hold new workers and conversations on model errors across workers, or at the daily spend limit. */
const modelErrors: { worker: string; at: number }[] = []
factory.feed.subscribe((ev) => {
  if (ev.type !== "session.error") return
  const msg = String(fieldsOf(ev.data).message ?? "")
  if (msg && isModelError(msg)) modelErrors.push({ worker: ev.workerId, at: Date.now() })
})
const spendToday = (): number => {
  const start = new Date()
  start.setHours(0, 0, 0, 0)
  const usd = factoryConfig().costs.usd_per_ai_credit
  const costs = rollUp(factory.store.usageRows(start.toISOString()), [], factory.store.rates(), usd, DESK_ID)
  return [...costs.values()].reduce((sum, a) => sum + a.own.usd, 0)
}
const holdSweep = () => {
  const c = factoryConfig().cos
  const windowMs = c.model_error_window_minutes * 60_000
  while (modelErrors.length && Date.now() - modelErrors[0]!.at > windowMs) modelErrors.shift()
  const failing = ruleOn("r28") ? modelErrorWorkers(modelErrors, Date.now(), windowMs) : []
  const spent = ruleOn("r29") ? spendToday() : 0
  const attention = ruleOn("r30")
    ? attentionBackpressure(factory.approvals.pending().length, c.max_pending_human_decisions)
    : null
  const hold =
    failing.length >= c.model_error_workers
      ? `Rule R28: ${failing.length} workers got auth or rate-limit errors in ${c.model_error_window_minutes} min; no new workers until it clears.`
      : spent >= c.daily_usd_limit
        ? `Rule R29: factory spend today is $${spent.toFixed(2)}, at the $${c.daily_usd_limit} daily limit; no new workers or conversations today.`
        : attention
  if (hold === factory.spawnHold) return
  const was = factory.spawnHold
  factory.spawnHold = hold
  const rule =
    hold?.startsWith("Rule R28") || was?.startsWith("Rule R28")
      ? "R28"
      : hold?.startsWith("Rule R29") || was?.startsWith("Rule R29")
        ? "R29"
        : "R30"
  cosLog(rule, null, hold ? "hold new work" : "release hold", "done", hold ?? "cleared")
  if (hold) cosNote(`[Chief of Staff · rule ${rule}] ${hold}`)
}
loop("cos-holds", "1 minute", holdSweep)

/** Typed PR events (ADR 0008 step 1): pr-green, pr-red, merged, from each conversation's PR state. */
const prStates = cosState.map<PrState>("pr-state")
const prEventFor = (t: Thread, pr: BranchPr) => {
  const state = prState(pr.state, pr.checks)
  const ev = prEvent(prStates.get(t.id), state)
  prStates.set(t.id, state)
  if (!ev) return
  factory.publish(subId(t.id), `factory.${ev}`, null, new Date().toISOString(), {
    threadId: t.id,
    pr: pr.url,
    checks: pr.checks,
  })
  cosLog("PR", t.id, ev, "done", pr.url)
  // Green and not merged: the sub-coordinator merges it (R3). Red: its fix loop (R4) runs in the finish worker.
  if (ev === "pr-green" && ruleOn("r3"))
    deliverAndLog(t.id, `[Chief of Staff · rule R3] ${pr.url} is green. Call merge_pr now.`)
  if (ev === "merged") onEpicThreadMerged(t.id, pr.url)
}
const prSweep = makeTodoPrSweep({
  threads,
  prStates,
  repoPrs,
  onPr: prEventFor,
  todoEnabled: () => factoryConfig().todo.enabled,
  todoSweep: (prs) => todoLifecycle.sweep(prs),
  onError: (id) => cosLog("TODO", id, "PR sweep request", "failed", "TickTick lifecycle request failed"),
})
loop("cos-pr-events", "2 minutes", prSweep)

const supervise = async () => {
  const cfg = factory.settings.supervisor
  const coordinator = factory.workers.get("coordinator")
  if (!cfg.enabled || !coordinator || Date.now() - lastSupervision < cfg.everySeconds * 1000) return
  lastSupervision = Date.now()
  const workers = [...factory.workers.values()]
  const issues = await collectSupervisionIssues(workers, cfg)
  const fresh = freshSupervisionIssues(issues)
  factory.publish("coordinator", "factory.supervisor_check", null, now(), {
    issues,
    reported: fresh.length,
  })
  await sendSupervisionIssues(fresh, coordinator)
}
loop("supervisor", "5 seconds", supervise)

// ---------- drafts ----------

const drafts = makeDrafts({
  threads,
  createThread: (prompt, folderId) => {
    if (!threads.folder(folderId)) throw new DraftError(400, "unknown folder")
    return createThread(prompt, folderId)
  },
  spawn: (spec) =>
    spawnHealing(
      factory,
      {
        id: spec.owner,
        threadId: threads.list().find((t) => t.worktree === spec.workdir)?.id ?? null,
        workdir: spec.workdir,
      },
      { ...spec, role: "worker", auth: factory.defaultAuth },
    ),
  isRunning: (workerId) => factory.workers.get(workerId)?.status === "running",
  stopOwned: async (owner) => {
    for (const w of [...factory.workers.values()]) if (w.owner === owner) await factory.stop(w.id)
  },
  discard: (t) => deleteThread(t.id),
  // Awaits the hand-off, so a failed delivery rejects and run() unlocks the draft.
  deliver: async (id, text) => {
    await (
      await deliverToThread(id, text)
    ).sent
  },
  stopSub: async (id) => {
    if (factory.workers.has(subId(id))) await factory.stop(subId(id))
  },
  enhance: enhanceWith(factory),
  stopEnhance: (id) => stopEnhance(factory, draftNodeId(id)),
  changed: (threadId) => factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId }),
  onRun: (threadId) => (factoryConfig().todo.enabled ? todoLifecycle.run(threadId) : Promise.resolve()),
  beforeDiscard: (thread) =>
    factoryConfig().todo.enabled ? todoLifecycle.discard(thread, "draft discarded") : Promise.resolve(),
})

const draftFromTodo = (folderId: string, link: typeof TodoLinkBody.Type, prompt?: string) =>
  createTodoDraft(
    {
      threads,
      drafts,
      source: {
        lists: () => Effect.runPromise(todoSource.lists()),
        task: (id) => Effect.runPromise(todoSource.task(id)),
      },
      claim: (id) => todoLifecycle.claim(id),
    },
    folderId,
    link,
    prompt,
  )

const todoRoutes = makeTodoRoutes({
  enabled: () => factoryConfig().todo.enabled,
  threads,
  drafts,
  createTodoDraft: draftFromTodo,
  discard: (thread, reason) => todoLifecycle.discard(thread, reason),
  deleteThread,
})

/** Read one payload shape from a feed event; a payload of another shape gives None. */
const decodeOwner = Schema.decodeUnknownOption(Schema.Struct({ owner: Schema.NullOr(Schema.String) }))
const decodeId = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))

/** A canned prompt's front matter `title`. */
const decodeTitle = Schema.decodeUnknownOption(Schema.Struct({ title: Schema.String }))
const decodeToolStart = Schema.decodeUnknownOption(
  Schema.Struct({ toolName: Schema.String, arguments: Schema.optionalKey(Schema.Unknown) }),
)
const decodeContent = Schema.decodeUnknownOption(Schema.Struct({ content: Schema.String }))

const TodoLinkBody = Schema.Struct({
  source: Schema.Literal("ticktick"),
  listId: Schema.String,
  taskId: Schema.String,
})
const VersionBody = Schema.Struct({ prompt: Schema.String })
const CurrentBody = Schema.Struct({ versionId: Schema.String })
const PickBody = Schema.Struct({ index: Schema.Int })

/**
 * The thread fields a PATCH may change: title, cleanedAt, archivedAt. An archivedAt that is not a number (null)
 * is sent as present but empty, so the update clears it.
 */
const threadPatch = (b: Fields): Partial<Thread> => ({
  ...(typeof b.title === "string" ? { title: b.title } : {}),
  ...(typeof b.cleanedAt === "number" ? { cleanedAt: b.cleanedAt } : {}),
  ...("archivedAt" in b ? { archivedAt: typeof b.archivedAt === "number" ? b.archivedAt : undefined } : {}),
})

/** Decode a draft request body; bad JSON or a bad shape is a 400. */
const draftBody = async <A>(req: Request, schema: Schema.Codec<A, unknown>): Promise<A> => {
  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    throw new DraftError(400, "body is not JSON")
  }
  try {
    return Schema.decodeUnknownSync(schema)(raw)
  } catch (e) {
    throw new DraftError(400, e instanceof Error ? e.message : String(e))
  }
}

/** JSON reply for a draft route: no value is 204, DraftError keeps its status, anything else is 500. */
const draftReply = async (run: () => unknown): Promise<Response> => {
  try {
    const v = await run()
    return v === undefined ? empty(204) : json(v)
  } catch (e) {
    if (e instanceof DraftError) return json({ error: e.message }, e.status)
    return json({ error: e instanceof Error ? e.message : String(e) }, 500)
  }
}

// ---------- routes ----------

/** The repo conversation an agent works in: its own (sub-coordinator), its owner's, or the one whose worktree it uses. */
const threadOfAgent = (w: Worker): Thread | undefined =>
  threads
    .list()
    .find((t) => t.worktree && (t.worktree === w.spec?.workdir || subId(t.id) === w.id || subId(t.id) === w.owner))

/** The tool scope of a coordinator by worker id: a repo sub-coordinator's worktree, a General chat's thread, the desk. */
const cardScope = (id: string): Scope => {
  const w = factory.workers.get(id)
  const t = w ? threadOfAgent(w) : threads.list().find((x) => subId(x.id) === id || genId(x.id) === id)
  if (t?.worktree) return { id, threadId: t.id, workdir: t.worktree, ...(t.base ? { base: baseOf(t) } : {}) }
  return { id, threadId: t?.id ?? null }
}

// Per-goal state (ADR 0007), cost limits, and version-pinned Task-DAG epics.
const goalStates = new GoalStates(factory.root)
const goalBudgets = new GoalBudgets(factory.root)
const epics = new EpicStore(factory.root)

const EPIC_APPROVE = "Approve epic plan"
const EPIC_REVISE = "Reject / request revision"

const requestEpicApproval = (epicId: string, threadId: string | null) => {
  const epic = epics.get(epicId)
  if (!epic) throw new Error(`unknown epic ${epicId}`)
  const card = factory.approvals.open({
    kind: "approval",
    threadId,
    title: `Approve epic ${epic.id} (v${epic.planVersion}): ${epic.title}`.slice(0, 120),
    summary: formatEpicSummary(epic),
    options: [EPIC_APPROVE, EPIC_REVISE],
    optionDetails: [
      `Pin approval to plan hash ${epic.planHash.slice(0, 12)} and dispatch ready tasks`,
      "Leave epic in draft for revision",
    ],
    context: `epic · ${epic.id} v${epic.planVersion}`,
    topic: "plan",
    humanOnly: true,
    escalationClass: "explicit_signoff",
    planHash: epic.planHash,
  })
  const updated = epics.bindApproval(epic.id, card.id)
  factory.publish("coordinator", "factory.approval_requested", null, now(), card)
  factory.publish("coordinator", "factory.epic_updated", null, now(), updated)
  return { epic: updated, approval: card }
}

const dispatchEpicReadyNodes = (epicId: string): string[] => {
  const epic = epics.get(epicId)
  if (!epic) return []
  const ready = nextReadyNodes(epic)
  const dispatched: string[] = []
  const approvalThreadId = epic.approvalId ? factory.approvals.get(epic.approvalId)?.threadId : null
  const decisionWorkdir = approvalThreadId ? threads.get(approvalThreadId)?.worktree : null
  const decisions = decisionWorkdir
    ? decisionsAddendum(decisionWorkdir, factory.approvals.decisionEntries(decisionWorkdir))
    : ""
  for (const node of ready) {
    try {
      const t = threads.create(
        `[${epic.id}/${node.id}] ${node.title}`,
        epic.folderId,
        worktreeFor(epic.folderId, node.baseBranch),
      )
      const updated = epics.markNode(epic.id, node.id, "running", { threadId: t.id })
      factory.publish("coordinator", "factory.epic_updated", null, now(), updated)
      const prompt = [
        `Epic ${epic.id} (${epic.title}) — Task ${node.id}: ${node.title}`,
        node.dependsOn.length ? `Merged parent tasks: ${node.dependsOn.join(", ")}` : "",
        "",
        node.prompt,
        decisions,
      ]
        .filter(Boolean)
        .join("\n")
      deliverAndLog(t.id, prompt)
      dispatched.push(node.id)
    } catch (e) {
      const updated = epics.markNode(epic.id, node.id, "failed", {
        error: e instanceof Error ? e.message : String(e),
      })
      factory.publish("coordinator", "factory.epic_updated", null, now(), updated)
    }
  }
  return dispatched
}

const epicAnswered = (a: Approval): boolean => {
  const epic = epics.byApproval(a.id)
  if (!epic) return false
  if (a.status !== "answered" || a.answeredBy !== null) return true
  if (a.answer !== EPIC_APPROVE) {
    const paused = epics.setStatus(epic.id, "draft")
    factory.publish("coordinator", "factory.epic_updated", null, now(), paused)
    return true
  }
  const result = epics.approve(epic.id, a.planHash ?? "")
  if (!result.ok) {
    factory.publish("coordinator", "factory.epic_approval_stale", null, now(), {
      epicId: epic.id,
      approvalId: a.id,
      error: result.error,
    })
    return true
  }
  factory.publish("coordinator", "factory.epic_updated", null, now(), result.epic)
  dispatchEpicReadyNodes(result.epic.id)
  return true
}

const onEpicThreadMerged = (threadId: string, prUrl?: string): void => {
  const hit = epics.byThread(threadId)
  if (!hit || (hit.node.status !== "running" && hit.node.status !== "pr_open")) return
  const updated = epics.markNode(hit.epic.id, hit.node.id, "merged", ...(prUrl ? [{ prUrl }] : []))
  factory.publish("coordinator", "factory.epic_updated", null, now(), updated)
  if (updated.status === "running") dispatchEpicReadyNodes(updated.id)
}

function onEpicThreadDeleted(threadId: string): void {
  const updated = failEpicNodeForDeletedThread(epics, threadId)
  if (!updated) return
  factory.publish("coordinator", "factory.epic_updated", null, now(), updated)
}

for (const epic of recoverInterruptedEpicNodes(epics))
  factory.publish("coordinator", "factory.epic_updated", null, now(), epic)
const goals = makeGoals(
  goalsDir(),
  steps().map((step) => step.id),
)
/** prototypes/software-factory: its commit (and dirty flag) is the factory version a goal run ran on. */
const FACTORY_DIR = path.resolve(new URL(".", import.meta.url).pathname, "../..")

const [hostname, port] = (process.env.SF_ADDR ?? "127.0.0.1:7700").split(":")

/** Guided goal page (web-foldkit/public/goal-page/): routes /api/goal-page/<name>. */
const goalPage = makeGoalPage({
  proxyUrl: () => factory.proxyUrl,
  folders: () => threads.folders().filter((f) => f.path),
  knownSteps: () => steps().map((step) => step.id),
  goals,
  startResearch: async (folderId, brief, action = "research") => {
    const t = drafts.create(folderId, brief)
    const d = await drafts.act(t.id, action)
    const r = d.reports.find((x) => x.action === action)!
    return { threadId: t.id, workerId: r.workerId, worktree: t.worktree!, report: r.path }
  },
  workerState: (id) => factory.workers.get(id)?.summary(),
  removeDraft: (id) => drafts.remove(id),
  startRun: startGoalRun(`http://${hostname}:${port}`, path.join(factory.root, "logs", "goal-runs")),
  draft: (id) => {
    const t = threads.get(id)
    return t ? draftGoalSeed(t, (w) => factory.workers.get(w)?.status === "running") : undefined
  },
  adoptDraft: (draftId, goalThreadId) => {
    adoptDraftTodo(threads, draftId, goalThreadId, Date.now())
    for (const threadId of [draftId, goalThreadId])
      factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId })
  },
  recordUsage: (data) => factory.publish(GOAL_PAGE_AGENT, "assistant.usage", null, now(), data),
})

/** JSON reply for a goal route: GoalError is 400, anything else 500. */
const goalReply = async (run: () => unknown): Promise<Response> => {
  try {
    const v = await run()
    return v === null ? json({ error: "not found" }, 404) : json(v)
  } catch (e) {
    return json(
      { error: e instanceof Error ? e.message : String(e) },
      e instanceof GoalError || e instanceof SyntaxError ? 400 : 500,
    )
  }
}

/** SDLC record of a conversation: tier, criteria and which lack PASS evidence, gates, code reviews, metrics. */
const runSdlc = (scopeId: string, workdir: string | undefined): Run["sdlc"] => {
  const sdlc = factory.sdlc.get(scopeId)
  if (!sdlc) return null
  const evidence =
    workdir && existsSync(artifact(workdir, "evidence.md"))
      ? readFileSync(artifact(workdir, "evidence.md"), "utf8")
      : null
  return {
    tier: sdlc.risk?.tier ?? null,
    criteria: sdlc.criteria,
    unproven: unprovenCriteria(sdlc.criteria, evidence),
    gates: sdlc.gates,
    codeReviews: [...factory.codeReviews.values()]
      .filter((r) => r.scopeId === scopeId)
      .map((r) => ({
        id: r.id,
        status: r.status,
        lenses: r.lenses,
        kept: r.findings.filter((x) => x.keep).length,
        dropped: r.findings.filter((x) => !x.keep).length,
      })),
    metrics: {
      minutes: Math.round((Date.now() - sdlc.startedAt) / 60_000),
      workers: sdlc.workers,
      findingsKept: sdlc.findings.kept,
      findingsDropped: sdlc.findings.dropped,
    },
  }
}

/** Newest report_up of a conversation, from the event store. */
const latestReport = (threadId: string): Run["report"] => {
  const all = factory.store.latest("factory.report_up", 500) as {
    threadId: string | null
    report: Report
  }[]
  const r = all.filter((e) => e.threadId === threadId).at(-1)?.report
  return r ? { status: r.status, summary: r.summary, gaps: r.gaps } : null
}

/** The branch's PR, or why it could not be read: a gh failure is a grading error, never "no PR". */
const prOf = async (t: Thread): Promise<Pick<Run, "pr" | "prError">> => {
  const repo = threads.folder(t.folderId)?.path
  if (!repo || !t.branch) return { pr: null }
  const r = await branchPr(repo, t.branch)
  return "error" in r ? { pr: null, prError: r.error } : { pr: r.pr }
}

/** Cost of every agent, rolled up the agent tree; owners from each agent's start event (live agents win). */
const costTree = () => {
  const byId = new Map<string, AgentInfo>()
  for (const a of [...(factory.store.latest("factory.worker_started", 100_000) as AgentInfo[]), ...factory.summaries()])
    byId.set(a.id, {
      id: a.id,
      name: a.name,
      role: a.role,
      owner: a.owner,
      step: a.step ?? null,
      harness: a.harness ?? "copilot",
    })
  const usd = factoryConfig().costs.usd_per_ai_credit
  return {
    costs: rollUp(factory.store.usageRows(), [...byId.values()], factory.store.rates(), usd, DESK_ID),
    usd,
  }
}

/** Cost of one worker's own model calls; unknown or partly unpriced usage stays unavailable. */
const workerUsd = (workerId: string): number | null => {
  const rows = factory.store.usageRowsOf(workerId)
  if (!rows.length) return null
  const rates = factory.store.rates()
  const usdPerAic = factoryConfig().costs.usd_per_ai_credit
  const total = rows.reduce((sum, row) => add(sum, totalsOf(row, rates[row.model], usdPerAic)), zero())
  return total.unpricedCalls ? null : total.usd
}

/** The delivery record of a repo conversation; null when the thread does not exist. */
const runRecord = async (threadId: string): Promise<Run | null> => {
  const t = threads.get(threadId)
  if (!t) return null
  const started = factory.store.latest("factory.worker_started", 100_000) as Parameters<typeof runWorkers>[0]
  const listed = runWorkers(started, subId(t.id), (id) => factory.workers.get(id)?.status)
  const invoked = factory.store.skillsInvoked(listed.map((w) => w.id))
  const workers = listed.map((w) => ({ ...w, skills: invoked.get(w.id) ?? [] }))
  return {
    threadId: t.id,
    status: statusOf(t.id),
    branch: t.branch ?? null,
    base: baseOf(t) ?? null,
    workers,
    steps: [...new Set(workers.flatMap((w) => (w.step ? [w.step] : [])))],
    approvals: factory.approvals
      .list()
      .filter((a) => a.threadId === t.id || a.reportThreadId === t.id)
      .map((a) => ({
        id: a.id,
        title: a.title,
        topic: a.topic ?? "other",
        status: a.status,
        answer: a.answer,
        options: a.options,
        ...(a.humanOnly ? { humanOnly: true } : {}),
      })),
    securityReviews: [...factory.securityReviews.values()]
      .filter((r) => r.threadId === t.id)
      .map((r) => ({ id: r.id, status: r.status })),
    report: latestReport(t.id),
    sdlc: runSdlc(subId(t.id), t.worktree),
    ...(await prOf(t)),
    grades: gradesOf(t),
    goal: t.goalId ? goalStates.get(t.goalId) : null,
    budget: t.goalId
      ? (() => {
          const costs = costTree().costs
          const b = budgetOf(t.goalId)
          return {
            limitUsd: b.limitUsd,
            spentUsd: goalSpent(t.goalId, costs),
            runUsd: runCost(costs, t, subId, false)?.total.usd ?? 0,
            status: b.status,
          }
        })()
      : null,
    improvement: t.improvement ?? null,
    ...(t.improvementOf ? { improvementOf: t.improvementOf } : {}),
  }
}

// ---------- grading and human-gated improvement (README "Grading") ----------

const {
  enabled: GRADING,
  gradesOf,
  gradeThread,
  improvementAnswered,
  retryImprovements,
  regradePending,
} = makeGrading({
  threads,
  goals,
  approvals: factory.approvals,
  runRecord,
  openConversation,
  criteria: (id) => factory.sdlc.get(subId(id))?.criteria ?? [],
  loopManaged: (id) => !!goalStates.byThread(id),
  evaluation: (id) => {
    const e = lastEvaluation(factory.evaluations.values(), subId(id))
    return e && e.verdicts.length && e.file ? { results: verdictResults(e), file: e.file } : null
  },
  cost: (id) => {
    const t = threads.get(id)
    const r = t && runCost(costTree().costs, t, subId, true)
    return r ? gradeCost(r) : null
  },
  deskThreadId: () => deskThread().id,
  factoryDir: FACTORY_DIR,
  publish: (type, data) => factory.publish("coordinator", type, null, now(), data),
})

/** The sub-coordinator that runs a tournament: the agent of its conversation. */
const tournamentOwner = (t: { threadId?: string; id: string }) =>
  t.threadId ? subId(t.threadId) : `tournament-${t.id}`

/**
 * USD of a tournament: its sub-coordinator, every agent it started, and its judge calls. Start events keep the
 * original owner, because the roll-up moves agents whose owner is gone to the root.
 */
const tournamentSpent = (t: { threadId?: string; id: string }) => {
  const owner = tournamentOwner(t)
  const started = [...(factory.store.latest("factory.worker_started", 100_000) as AgentInfo[]), ...factory.summaries()]
  const ids = new Set([owner, ...started.filter((a) => a.owner === owner).map((a) => a.id), `${owner}-judge`])
  const costs = costTree().costs
  return [...ids].reduce((s, id) => s + (costs.get(id)?.own.usd ?? 0), 0)
}

const tournamentStore = new TournamentStore(path.join(factory.root, "tournaments"))
const tournaments = makeTournaments({
  factory,
  store: tournamentStore,
  ownerOf: tournamentOwner,
  spent: tournamentSpent,
  recordUsage: (agent, data) => factory.publish(agent, "assistant.usage", null, now(), data),
  notify: (t, text) => {
    if (t.threadId) deliverAndLog(t.threadId, text)
  },
  ask: (t, a) => {
    const item = factory.approvals.open({
      threadId: t.threadId ?? null,
      ...a,
      allowText: true,
      context: `tournament ${t.title}`,
      topic: "budget",
      humanOnly: true,
    })
    factory.publish("coordinator", "factory.approval_requested", null, now(), item)
    return item.id
  },
})

/** A tournament with its leaderboard, for the API, `sf tournament` and the header pin. */
const tournamentView = (id: string) => {
  const t = tournamentStore.get(id)
  if (!t) return null
  const rows = leaderboard(t)
  return {
    ...t,
    running: tournaments.running(id),
    leaderboard: rows,
    leaderboardMd: leaderboardTable(rows),
    gallery: gallery(t),
    asset: presetOf(t.preset).asset,
    assets: Object.fromEntries(
      rows.map((r) => [
        r.id,
        r.builds
          .filter((b) => b.status === "ok" || b.status === "dropped")
          .map((b) => ({
            build: b.n,
            url: assetUrl(t.id, r.id, b.n, presetOf(t.preset).asset.file),
            thumb: b.shots[0] ? thumbUrl(b.shots[0].file) : null,
          })),
      ]),
    ),
    checks: checkNames(presetPrompt(t.preset, "checks")),
    aspects: presetOf(t.preset).aspects,
  }
}

/** Start a tournament: its conversation, then the sub-coordinator's first turn. */
const startTournament = (input: Parameters<typeof tournaments.create>[0]) => {
  const t = tournaments.create(input)
  const thread = threads.create(`♛ ${t.title}`)
  threads.setMeta(thread.id, { tournamentId: t.id })
  tournaments.attach(t.id, thread.id)
  factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId: thread.id })
  deliverAndLog(thread.id, loadPrompt("tournament/start", { id: t.id }))
  return tournaments.get(t.id)
}

/** The answer to a tournament's cost-limit decision: a new limit (the sub-coordinator goes on) or a stop. */
const tournamentBudgetAnswered = (a: Approval): boolean => {
  const t = tournaments.byApproval(a.id)
  if (!t) return false
  const spent = tournamentSpent(t)
  const r = readAnswer(a.answer === STOP_TOURNAMENT ? "stop" : (a.answer ?? ""), spent)
  if (r.kind === "stop") tournaments.stopAtLimit(t.id)
  else if (r.kind === "raise") {
    tournaments.raise(t.id, r.limitUsd)
    if (t.threadId)
      deliverAndLog(
        t.threadId,
        `[cost limit raised to $${r.limitUsd}] Call tournament_status and go on where the job stopped.`,
      )
  } else if (t.threadId)
    deliverAndLog(t.threadId, `[cost limit answer not understood: ${r.why}] Ask the human again with ask_user.`)
  return true
}

/** After a restart: a job it cut off is marked interrupted, and the sub-coordinator is told once. */
for (const t of tournaments.settleAfterRestart())
  if (t.threadId)
    deliverAndLog(
      t.threadId,
      "[factory restarted] Your running job was stopped. Call tournament_status and start it again.",
    )

const executeBenchCell = async ({
  task,
  variant,
  workdir,
  signal,
}: {
  task: BenchTask
  variant: BenchVariant
  workdir: string
  signal: AbortSignal
}) => {
  if (!task.criteria.length) throw new Error(`benchmark task ${task.id} has no acceptance criteria`)
  const startedAt = Date.now()
  const workerIds: string[] = []
  const cfg = factoryConfig()
  let out: string | null = null
  const runAgent = async (spec: Parameters<Factory["spawn"]>[0]): Promise<Worker> => {
    if (signal.aborted) throw new Error("benchmark cell was cancelled")
    const id = `bench-${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`
    workerIds.push(id)
    const stop = () => {
      if (factory.workers.has(id))
        void factory.stop(id).catch((error) => console.error(`benchmark worker stop failed: ${error}`))
    }
    signal.addEventListener("abort", stop, { once: true })
    try {
      const worker = await factory.spawn({ ...spec, id, owner: "coordinator", workdir })
      if (signal.aborted) throw new Error("benchmark cell was cancelled")
      if (!(await worker.waitIdle(cfg.bench.timeout_minutes * 60_000)))
        throw new Error(`benchmark worker ${id} exceeded ${cfg.bench.timeout_minutes} minutes`)
      if (worker.status !== "idle")
        throw new Error(`benchmark worker ${id} ended with status ${worker.status}: ${worker.lastError ?? ""}`)
      return worker
    } finally {
      signal.removeEventListener("abort", stop)
    }
  }

  try {
    const builder = await runAgent({
      name: `bench-${task.id}-${variant.id}`,
      role: "worker",
      step: "implement",
      ...(variant.model ? { model: variant.model } : {}),
      ...(variant.harness ? { harness: { kind: variant.harness, profiles: [] } } : {}),
      task: [
        "Counterfactual benchmark task.",
        `Request: ${task.request}`,
        "Acceptance criteria:",
        ...task.criteria.map((criterion, index) => `- AC-${index + 1}: ${criterion}`),
        "Implement and verify this request in the supplied worktree. Do not commit, push, or modify any other checkout.",
        "Report what you changed and which checks you ran.",
      ].join("\n"),
    })

    const diff = execFileSync("git", ["-C", workdir, "diff", "--no-ext-diff", "--unified=2", "HEAD"], {
      encoding: "utf8",
      maxBuffer: 8 << 20,
    }).slice(0, 12_000)
    out = mkdtempSync(path.join(factory.root, "bench-eval-"))
    await runAgent({
      name: `bench-eval-${task.id}-${variant.id}`,
      role: "worker",
      step: "evaluate",
      model: reviewModelFor(
        variant.model ?? cfg.models.worker,
        process.env.SF_REVIEW_MODEL,
        geminiReachable(factory.settings.workers.harness),
        cfg,
      ),
      permissions: evaluatorPermissions(out),
      task: loadPrompt("tasks/evaluate", {
        contract: task.criteria
          .map((criterion, index) => `## AC-${index + 1}: ${criterion}\n- no check agreed`)
          .join("\n\n"),
        checks: task.checks?.length
          ? task.checks.map((check) => `- \`${check}\``).join("\n")
          : "- Run the repository's existing checks relevant to the changed files.",
        diff: diff || "(no diff produced)",
        out,
        round: "1",
      }),
    })
    const verdictsText = readFileSync(path.join(out, "verdicts.json"), "utf8")
    const verdicts = parseVerdicts(verdictsText, task.criteria.length)
    const criteriaPassed = verdicts.filter((v) => v.verdict === "pass").length
    const rates = factory.store.rates()
    const usd = factory.store
      .usageRows()
      .filter((row) => workerIds.includes(row.worker))
      .reduce((sum, row) => sum + totalsOf(row, rates[row.model], cfg.costs.usd_per_ai_credit).usd, 0)
    return {
      passed: criteriaPassed === task.criteria.length,
      criteriaPassed,
      criteriaTotal: task.criteria.length,
      usd: Number(usd.toFixed(4)),
      durationMs: Date.now() - startedAt,
      wasteWarnings: builder.failedTools,
    }
  } finally {
    for (const id of workerIds)
      if (factory.workers.has(id))
        await factory.stop(id).catch((error) => console.error(`benchmark worker cleanup failed: ${error}`))
    if (out) rmSync(out, { recursive: true, force: true })
  }
}

if (GRADING) {
  loop("improvement-retry", "1 minute", retryImprovements)
  loop("grade-pending-checks", "1 minute", regradePending)
}

const routes: [string, RegExp, Handler][] = [
  ...accountabilityRoutes(accountabilityDb, factoryConfig),
  ["GET", /^\/$/, () => new Response(landing, { headers: { "content-type": "text/html" } })],
  [
    "GET",
    /^\/api\/info$/,
    () =>
      json({
        defaultAuth: factory.defaultAuth,
        defaultModel: factory.defaultModel,
        proxyUrl: factory.proxyUrl,
        workers: factory.summaries(),
      }),
  ],
  ["GET", /^\/api\/settings$/, async () => json(await factory.settingsView())],
  ["GET", /^\/api\/config$/, () => json(factoryConfigView())],
  [
    "PATCH",
    /^\/api\/config$/,
    async (req) => {
      // {key, value}: set a runtime override; value null clears it. {key, promote: true}: write it to the user file.
      try {
        const b = bodyFields(await req.json())
        const key = String(b.key)
        if (b.promote === true) config.promote(key)
        else config.setOverride(key, (b.value ?? null) as Scalar | null)
        publishConfig()
        return json(factoryConfigView())
      } catch (e) {
        return bad(e)
      }
    },
  ],
  [
    "PATCH",
    /^\/api\/settings$/,
    async (req) => {
      try {
        return json(await factory.updateSettings(await req.json()))
      } catch (e) {
        return bad(e)
      }
    },
  ],
  [
    "GET",
    /^\/api\/steps$/,
    () =>
      json({
        steps: steps(),
        decisions: factory.decisions,
        run: factory.run,
        securityReviews: [...factory.securityReviews.values()].slice(-20),
      }),
  ],
  [
    // The ＋ Draft form's canned prompts: prompts/canned/<id>.md (front matter `title`; the body is the prompt).
    "GET",
    /^\/api\/canned-prompts$/,
    () =>
      json(
        catalogNames("canned").map((id) => {
          const f = promptFile(`canned/${id}`)

          return {
            id,
            title: decodeTitle(f.meta).pipe(Option.match({ onNone: () => id, onSome: (m) => m.title })),
            prompt: f.body,
          }
        }),
      ),
  ],
  ["GET", /^\/api\/approvals$/, () => json(factory.approvals.list().slice(-50))],
  [
    // "Start" on a report finding card: a new conversation in the report's repo runs that finding (same as the viewer).
    "POST",
    /^\/api\/cards\/start-finding$/,
    async (req) => {
      try {
        const b = fieldsOf(await req.json())
        const scope = cardScope(String(b.scope ?? DESK_ID))
        const r = findReport(threads.list(), String(b.path ?? ""), scope.threadId)
        if (!r) return bad("report not found")
        const f = reportFindings(r.content).find((x) => x.rank === Number(b.rank))
        if (!f) return bad(`finding ${String(b.rank)} not found`)
        return json(
          await startConversation(r.folderId, findingTask(r, { title: `${f.rank}. ${f.title}`, body: f.body })),
        )
      } catch (e) {
        return bad(e)
      }
    },
  ],
  [
    // A live card's current view (OpenUI Query "factory_card"): the same data its show_* tool returns, for that
    // coordinator's scope, as the view shared/cardviews.ts builds. Read-only.
    "GET",
    /^\/api\/cards$/,
    (_req, url) => {
      const name = url.searchParams.get("name") ?? ""
      if (!CARD_TOOLS.has(name)) return bad(`unknown card ${name}`)
      const cardPath = url.searchParams.get("path")
      return json(
        cardView(
          name,
          cardData(
            factory,
            cardScope(url.searchParams.get("scope") ?? DESK_ID),
            name,
            cardPath ? { path: cardPath } : {},
          ),
        ),
      )
    },
  ],
  [
    "GET",
    /^\/api\/shadow$/,
    () => json({ ...shadowStats(factory.approvals.list()), instructions: instructionsPath() }),
  ],
  [
    "GET",
    /^\/api\/cos\/ledger$/,
    (_req, url) => json(ledgerOf(factory.root).list(200, url.searchParams.get("thread") ?? undefined)),
  ],
  [
    "GET",
    /^\/api\/cos\/attention$/,
    (_req, url) => {
      const days = Number(url.searchParams.get("days") ?? "0")
      const since = Number.isFinite(days) && days > 0 ? Date.now() - days * 86_400_000 : 0
      return json({
        ...attentionSummary(factory.approvals.list(), since),
        hold: factory.spawnHold,
        maxPending: factoryConfig().cos.max_pending_human_decisions,
      })
    },
  ],
  [
    "GET",
    /^\/api\/cos\/blockers$/,
    (_req, url) => {
      const days = Number(url.searchParams.get("days") ?? "14")
      const sinceMs = Number.isFinite(days) && days > 0 ? Date.now() - days * 86_400_000 : 0
      const rawKind = url.searchParams.get("kind")
      const kind = rawKind === "ops" || rawKind === "taste" || rawKind === "accountability" ? rawKind : undefined
      const minCount = Math.max(1, Number(url.searchParams.get("min") ?? "1") || 1)
      return json(blockersOf(factory.root).clusters({ sinceMs, ...(kind ? { kind } : {}), minCount }))
    },
  ],
  [
    "GET",
    /^\/api\/cos\/yield$/,
    (_req, url) => {
      const days = Number(url.searchParams.get("days") ?? "0")
      const sinceMs = Number.isFinite(days) && days > 0 ? Date.now() - days * 86_400_000 : 0
      const c = factoryConfig().cos
      const store = yieldOf(factory.root)
      return json({
        methodology: "Catch rate is measured among completed selected runs; unselected runs are not measured.",
        summary: store.summary(sinceMs),
        candidates: store.lowYieldCandidates(c.yield_min_runs, c.yield_retire_rate, sinceMs),
      })
    },
  ],
  ["GET", /^\/api\/folders$/, () => json(threads.folders())],
  [
    "POST",
    /^\/api\/folders$/,
    async (req) => {
      try {
        const f = threads.addFolder(String(bodyFields(await req.json()).path ?? ""))
        checkHome()
        factory.publish("coordinator", "factory.thread_updated", null, now(), { folderId: f.id })
        return json(f)
      } catch (e) {
        return bad(e)
      }
    },
  ],
  [
    "GET",
    /^\/api\/approvals\/([^/]+)$/,
    (_req, _url, [id]) => {
      const a = factory.approvals.get(id!)
      return a
        ? json({
            ...a,
            threadTitle: threads.list().find((t) => t.id === a.threadId)?.title ?? null,
          })
        : new Response("unknown decision", { status: 404 })
    },
  ],
  [
    "POST",
    /^\/api\/approvals$/,
    async (req) => {
      // Open a decision directly (tests, scripts). Same shape as the coordinator tools.
      try {
        const b = bodyFields(await req.json())
        const item = factory.approvals.open({
          kind: b.kind === "question" ? "question" : "approval",
          threadId: typeof b.threadId === "string" ? b.threadId : null,
          title: String(b.title ?? ""),
          summary: String(b.summary ?? ""),
          options: Array.isArray(b.options) ? b.options.map(String) : [],
          ...(typeof b.context === "string" ? { context: b.context } : {}),
          ...(Array.isArray(b.optionDetails) ? { optionDetails: b.optionDetails.map(String) } : {}),
        })
        if (!item.title.trim()) throw new Error("title is empty")
        factory.publish("coordinator", "factory.approval_requested", null, now(), item)
        return json(item)
      } catch (e) {
        return bad(e)
      }
    },
  ],
  [
    "POST",
    /^\/api\/approvals\/([^/]+)$/,
    async (req, _url, [id]) => {
      try {
        const b = bodyFields(await req.json())
        const a = factory.approvals.answer(
          id!,
          String(b.answer),
          typeof b.note === "string" && b.note.trim() ? b.note.trim() : null,
          typeof b.by === "string" && b.by.trim() ? b.by.trim().slice(0, 200) : null,
        )
        persistDecisionToWorktree(a)
        factory.publish("coordinator", "factory.approval_answered", null, now(), a)
        const folderId = a.threadId ? threads.get(a.threadId)?.folderId : undefined
        const lesson = judgmentLesson(a)
        if (lesson && folderId && folderId !== GENERAL.id) addLessons(factory.root, folderId, [lesson])
        if (
          !improvementAnswered(a) &&
          !budgetAnswered(a) &&
          !goalAnswered(a) &&
          !tournamentBudgetAnswered(a) &&
          !epicAnswered(a)
        )
          answerApproval(a)
        return json(a)
      } catch (e) {
        return bad(e)
      }
    },
  ],
  ["GET", /^\/api\/epics$/, () => json(epics.list())],
  [
    "POST",
    /^\/api\/epics$/,
    async (req) => {
      try {
        const b = bodyFields(await req.json())
        const epic = epics.create({
          ...(typeof b.id === "string" ? { id: b.id } : {}),
          title: String(b.title ?? ""),
          folderId: String(b.folderId ?? ""),
          nodes: (Array.isArray(b.nodes) ? b.nodes : []) as TaskNodeInput[],
          ...(typeof b.maxParallel === "number" ? { maxParallel: b.maxParallel } : {}),
        })
        factory.publish("coordinator", "factory.epic_updated", null, now(), epic)
        return json(epic, 201)
      } catch (e) {
        return bad(e)
      }
    },
  ],
  [
    "GET",
    /^\/api\/epics\/([^/]+)$/,
    (_req, _url, [id]) => {
      const epic = epics.get(id!)
      return epic ? json(epic) : json({ error: `unknown epic ${id}` }, 404)
    },
  ],
  [
    "PATCH",
    /^\/api\/epics\/([^/]+)$/,
    async (req, _url, [id]) => {
      try {
        const b = bodyFields(await req.json())
        const epic = epics.revise(
          id!,
          {
            ...(typeof b.title === "string" ? { title: b.title } : {}),
            ...(typeof b.maxParallel === "number" ? { maxParallel: b.maxParallel } : {}),
            ...(Array.isArray(b.nodes) ? { nodes: b.nodes as TaskNodeInput[] } : {}),
          },
          new Set(threads.list().map((t) => t.id)),
        )
        factory.publish("coordinator", "factory.epic_updated", null, now(), epic)
        return json(epic)
      } catch (e) {
        return bad(e)
      }
    },
  ],
  [
    "POST",
    /^\/api\/epics\/([^/]+)\/request-approval$/,
    (_req, _url, [id]) => {
      try {
        const epic = epics.get(id!)
        if (!epic) return json({ error: `unknown epic ${id}` }, 404)
        if (epic.status !== "draft") return json({ error: `epic ${id} is not a draft` }, 409)
        const result = requestEpicApproval(epic.id, null)
        return json(result, 201)
      } catch (e) {
        return bad(e)
      }
    },
  ],
  [
    "POST",
    /^\/api\/epics\/([^/]+)\/dispatch$/,
    (_req, _url, [id]) => {
      const epic = epics.get(id!)
      if (!epic) return json({ error: `unknown epic ${id}` }, 404)
      const dispatched = dispatchEpicReadyNodes(epic.id)
      return json({ epic: epics.get(epic.id) ?? epic, dispatched })
    },
  ],
  [
    "POST",
    /^\/api\/epics\/([^/]+)\/nodes\/([^/]+)\/retry$/,
    (_req, _url, [id, nodeId]) => {
      try {
        const updated = epics.retryNode(id!, nodeId!)
        factory.publish("coordinator", "factory.epic_updated", null, now(), updated)
        const dispatched = updated.status === "running" ? dispatchEpicReadyNodes(updated.id) : []
        return json({ epic: epics.get(updated.id) ?? updated, dispatched })
      } catch (e) {
        return bad(e)
      }
    },
  ],
  ["GET", /^\/api\/runner\/nodes$/, () => json(factory.runners.leases.listNodes())],
  [
    "POST",
    /^\/api\/runner\/nodes$/,
    async (req) => {
      try {
        const b = bodyFields(await req.json())
        const id = String(b.id ?? "").trim()
        const url = typeof b.url === "string" ? b.url.trim().replace(/\/$/, "") : null
        const maxSlots = typeof b.maxSlots === "number" && b.maxSlots >= 0 ? Math.floor(b.maxSlots) : 4
        if (!id) return bad(new Error("node id required"))
        const node = factory.runners.leases.registerNode({
          id,
          kind: id === "local" ? "local" : "remote",
          url: id === "local" ? null : url,
          maxSlots,
          healthy: b.healthy !== false,
          ...(typeof b.token === "string" && b.token.trim() ? { token: b.token.trim() } : {}),
        })
        return json(node, 201)
      } catch (e) {
        return bad(e)
      }
    },
  ],
  [
    "GET",
    /^\/api\/runner\/leases$/,
    (_req, url) => {
      const status = url.searchParams.get("status") as "active" | "released" | "expired" | null
      return json(factory.runners.leases.listLeases(status ?? undefined))
    },
  ],
  ["GET", /^\/api\/extension-errors$/, () => json([...factory.extensionErrors.values()])],
  [
    "GET",
    /^\/api\/eval\/fixtures$/,
    (_req, url) => {
      const source = url.searchParams.get("source") as FindingSource | null
      const limit = Number(url.searchParams.get("limit") ?? "0") || undefined
      return json(
        loadFrozenFindings(factory.root, {
          ...(source ? { source } : {}),
          ...(limit ? { limit } : {}),
        }),
      )
    },
  ],
  [
    "GET",
    /^\/api\/eval\/runs$/,
    (_req, url) => {
      const limit = Number(url.searchParams.get("limit") ?? "20") || 20
      return json(listArmEvalRuns(factory.root, limit))
    },
  ],
  [
    "POST",
    /^\/api\/eval\/run$/,
    async (req) => {
      try {
        const b = bodyFields(await req.json())
        const arms = (Array.isArray(b.arms) ? b.arms : []) as EvalArm[]
        if (!arms.length) return bad(new Error("arms must be a non-empty array"))
        const source = typeof b.source === "string" ? (b.source as FindingSource) : undefined
        const limit = typeof b.limit === "number" && b.limit > 0 ? b.limit : factoryConfig().arm_eval.default_limit
        const fixtures = loadFrozenFindings(factory.root, { ...(source ? { source } : {}), limit })
        const run = await runArmEval({
          root: factory.root,
          arms,
          fixtures,
          executor: async ({ arm, fixture, worktree }) => {
            const promptBody =
              arm.promptText ??
              `${arm.promptName ? loadPrompt(arm.promptName, { base: fixture.baseSha, findings: `- [${fixture.severity}] ${fixture.finding.title} (${fixture.finding.file}): ${fixture.finding.detail}` }) : `Inspect this finding and fix it only if it is real and worth changing; if it is a false positive or harmful change, leave the repository untouched and explain why.\n\nFinding: [${fixture.severity}] ${fixture.finding.title}\nFile: ${fixture.finding.file}\nDetail: ${fixture.finding.detail}`}${arm.promptAppend ? `\n\n${arm.promptAppend}` : ""}`
            let workerId: string | null = null
            let worker: Worker | null = null
            try {
              worker = await awaitGateWorker(
                async () => {
                  const spawned = await factory.spawn({
                    name: `arm-eval-${arm.name}`,
                    role: "worker",
                    step: "implement",
                    workdir: worktree,
                    task: promptBody,
                    ...(arm.model ? { model: arm.model } : {}),
                    ...(arm.effort ? { effort: arm.effort } : {}),
                  })
                  workerId = spawned.id
                  return spawned
                },
                `arm-eval ${arm.name}`,
                (id) => factory.stop(id),
                factoryConfig(),
              )
              return { usd: workerUsd(worker.id), note: worker.lastMessage?.slice(0, 200) }
            } catch (e) {
              return { error: e instanceof Error ? e.message : String(e) }
            } finally {
              if (workerId) await factory.stop(workerId).catch(() => {})
            }
          },
        })
        return json(run)
      } catch (e) {
        return bad(e)
      }
    },
  ],
  [
    "POST",
    /^\/api\/extension-errors$/,
    async (req) => {
      // Browsers report extension failures here so the agent can see and fix them.
      const b = bodyFields(await req.json().catch(() => ({})))
      const ext = typeof b.extension === "string" ? b.extension : "?"
      const ui = typeof b.ui === "string" ? b.ui : "?"
      const entry = { extension: ext, ui, error: b.error ?? null, at: now() }
      factory.extensionErrors.set(`${ext}@${ui}`, entry)
      factory.publish("coordinator", "factory.extension_error", null, now(), entry)
      return empty(204)
    },
  ],
  ["GET", /^\/api\/workers$/, () => json(factory.summaries())],
  // Stopped agents, for a historical record (live ones are in /api/workers). Their transcripts stay in the event store.
  [
    "GET",
    /^\/api\/workers\/past$/,
    () =>
      json(
        withSubagents(
          pastWorkers(
            factory.store.latestTimed("factory.worker_started", 100_000) as {
              ts: number
              data: WorkerSummary
            }[],
            (id) => factory.workers.has(id),
          ),
          factory.store.subagentEvents(),
        ),
      ),
  ],
  [
    "DELETE",
    /^\/api\/workers\/([^/]+)$/,
    async (_req, _url, [id]) => {
      if (id === "coordinator") return bad("the coordinator cannot be stopped")
      try {
        await factory.stop(id!)
        return empty(204)
      } catch (e) {
        return bad(e)
      }
    },
  ],
  [
    "POST",
    /^\/api\/workers\/([^/]+)\/message$/,
    async (req, _url, [id]) => {
      try {
        const body = bodyFields(await req.json())
        const prompt = body.prompt
        if (typeof prompt !== "string") return bad("prompt must be a string")
        // A coordinator's prompt is saved as a turn in its conversation, so every chat shows it and the answer.
        // The caller may name the conversation (the card it answers came from); it must belong to this coordinator.
        const named = typeof body.threadId === "string" ? body.threadId : undefined
        const threadId = messageThread(threads.list(), id!, named, factory.currentThread)
        if (threadId) logFailure(await deliverToThread(threadId, prompt))
        else await factory.get(id!).send(prompt)
        return empty(202)
      } catch (e) {
        return bad(e)
      }
    },
  ],
  [
    "POST",
    /^\/api\/workers\/([^/]+)\/abort$/,
    async (_req, _url, [id]) => {
      try {
        await factory.get(id!).session.abort()
        return empty(202)
      } catch (e) {
        return bad(e)
      }
    },
  ],
  [
    "GET",
    /^\/api\/reports$/,
    (_req, url) => {
      // An agent id scopes a relative path to that agent's conversation worktree.
      const agent = url.searchParams.get("agent")
      const w = agent ? factory.workers.get(agent) : undefined
      const scope = url.searchParams.get("thread") ?? (w ? threadOfAgent(w)?.id : undefined) ?? null
      const r = findReport(threads.list(), url.searchParams.get("path") ?? "", scope)
      return r ? json(r) : new Response("report not found in any conversation worktree", { status: 404 })
    },
  ],
  [
    // One click from a report finding: a new conversation in the report's repo folder runs the delivery loop.
    "POST",
    /^\/api\/reports\/start$/,
    async (req) => {
      try {
        const b = fieldsOf(await req.json())
        const r = findReport(threads.list(), String(b.path ?? ""), typeof b.thread === "string" ? b.thread : null)
        if (!r) return bad("report not found")
        if (typeof b.title !== "string" || !b.title.trim()) return bad("finding title required")
        return json(await startConversation(r.folderId, findingTask(r, { title: b.title, body: String(b.body ?? "") })))
      } catch (e) {
        return bad(e)
      }
    },
  ],
  [
    "GET",
    /^\/api\/workers\/([^/]+)\/spec$/,
    (_req, _url, [id]) => {
      try {
        const w = factory.get(id!)
        const thread = threadOfAgent(w)
        let plugins: string[] = []
        try {
          plugins = readdirSync(path.join(w.home, "installed-plugins"))
        } catch {}
        return json(specView(w, w.spec, w.log, thread, plugins))
      } catch (e) {
        return bad(e)
      }
    },
  ],
  [
    "GET",
    /^\/api\/workers\/([^/]+)\/events$/,
    (_req, url, [id]) => {
      try {
        // ?from=SEQ&before=SEQ: the stored events older than a loaded window (to reach an old search hit).
        const from = Number(url.searchParams.get("from")),
          before = Number(url.searchParams.get("before"))
        if (from > 0 && before > 0) return json(factory.store.between(id!, from, before, KEEP_PER_WORKER))
        // A stopped agent's history comes from the event store.
        const w = factory.workers.get(id!)
        return json(w ? w.log : factory.store.load(id!, 4000))
      } catch (e) {
        return bad(e)
      }
    },
  ],
  [
    "GET",
    /^\/api\/search$/,
    // Full-text search over every agent's messages, errors and tool calls: ?q=TEXT&workers=a,b&limit=N
    (_req, url) =>
      json(
        factory.store.search(
          url.searchParams.get("q") ?? "",
          Math.min(Number(url.searchParams.get("limit") ?? 50) || 50, 200),
          url.searchParams.get("workers")?.split(",").filter(Boolean),
        ),
      ),
  ],
  [
    "GET",
    /^\/api\/events$/,
    // One timeline across agents: ?workers=a,b&types=x,y&perWorker=N&since=SEQ (all optional).
    (_req, url) => {
      const list = (k: string) => url.searchParams.get(k)?.split(",").filter(Boolean)
      const since = url.searchParams.get("since")
      return new Response(
        factory.store.timeline({
          workers: list("workers"),
          types: list("types"),
          perWorker: Math.min(Number(url.searchParams.get("perWorker") ?? 4000) || 4000, 20_000),
          ...(since ? { since: Number(since) } : {}),
        }),
        { headers: { "content-type": "application/json" } },
      )
    },
  ],
  ["GET", /^\/api\/feed$/, (req, url) => feed(req, url)],
  ["POST", /^\/api\/agui\/stop$/, (req) => aguiStop(req)],
  ["GET", /^\/api\/agui\/capabilities$/, () => json(CAPABILITIES)],
  ["POST", /^\/api\/agui$/, (req, url) => aguiRun(null, url, req)],
  ["POST", /^\/api\/agui\/([^/]+)$/, (req, url, [id]) => aguiRun(id!, url, req)],
  [
    "GET",
    /^\/api\/costs$/,
    () => {
      const { costs, usd } = costTree()
      return json(costReport(costs, threads.list(), subId, usd, DESK_ID))
    },
  ],
  [
    "GET",
    /^\/api\/costs\/([^/]+)$/,
    (_req, _url, [id]) => {
      const t = threads.get(id!)
      const r = t && runCost(costTree().costs, t, subId, true)
      return r ? json(r) : json({ error: `no repo conversation ${id}` }, 404)
    },
  ],
  [
    "GET",
    /^\/api\/costs$/,
    () => {
      const { costs, usd } = costTree()
      return json(costReport(costs, threads.list(), subId, usd, DESK_ID))
    },
  ],
  [
    "GET",
    /^\/api\/costs\/([^/]+)$/,
    (_req, _url, [id]) => {
      const t = threads.get(id!)
      const r = t && runCost(costTree().costs, t, subId, true)
      return r ? json(r) : json({ error: `no repo conversation ${id}` }, 404)
    },
  ],
  [
    "GET",
    /^\/api\/runs\/([^/]+)$/,
    async (_req, _url, [id]) => {
      const run = await runRecord(id!)
      return run ? json(run) : json({ error: `no thread ${id}` }, 404)
    },
  ],
  [
    "GET",
    /^\/api\/scorers$/,
    (_req, url) =>
      json(
        scorerDb.list({
          limit: Math.min(Number(url.searchParams.get("limit") ?? 100) || 100, 1000),
        }),
      ),
  ],
  [
    "GET",
    /^\/api\/metrics\/outcomes$/,
    () => {
      const records = scorerDb.list({ limit: 2000 })
      const { costs } = costTree()
      let coordinatorTurns = 0
      let workerCount = 0
      for (const a of costs.values()) {
        if (a.role === "worker") workerCount++
        else coordinatorTurns += a.own.calls
      }
      const allThreads = threads.list()
      const mergedThreadIds = new Set<string>()
      for (const t of allThreads) {
        if (typeof t.mergedAt === "number" && t.mergedAt > 0) mergedThreadIds.add(t.id)
      }
      for (const entry of ledgerOf(factory.root).list(5000)) {
        if (entry.rule === "R3" && entry.result === "done" && entry.threadId) mergedThreadIds.add(entry.threadId)
      }
      return json(
        computeOutcomeMetrics({
          threads: allThreads,
          costs,
          records,
          coordinatorTurns,
          workerCount,
          mergedThreadIds,
        }),
      )
    },
  ],
  [
    "GET",
    /^\/api\/escapes$/,
    (_req, url) =>
      json(
        listEscapes(factory.root, {
          limit: Math.min(Number(url.searchParams.get("limit") ?? 100) || 100, 500),
        }),
      ),
  ],
  [
    "GET",
    /^\/api\/merge-risk\/([^/]+)$/,
    (_req, _url, [id]) => {
      const s = factory.sdlc.get(subId(id!))
      return s?.mergeRisk ? json(s.mergeRisk) : json({ error: `no merge-risk assessment for thread ${id}` }, 404)
    },
  ],
  [
    "GET",
    /^\/api\/r31\/snapshots$/,
    () => {
      const snapshots = attributeSnapshots({
        scores: scorerDb.list({ limit: 2000 }),
        escapes: listEscapes(factory.root, { limit: 500 }),
        grades: accountabilityDb.rows(),
      })
      const regressions = detectSnapshotRegressions(snapshots, factoryConfig().cos.r31_regression_drop)
      return json({ snapshots, regressions })
    },
  ],
  ["GET", /^\/api\/bench\/tasks$/, () => json(loadBenchTasks(factory.root))],
  [
    "POST",
    /^\/api\/bench\/tasks$/,
    async (req) => {
      const b = (await req.json().catch(() => ({}))) as Record<string, unknown>
      if (typeof b.threadId === "string" && b.threadId) {
        const t = threads.get(b.threadId)
        if (!t) return json({ error: `unknown thread ${b.threadId}` }, 404)
        const folder = threads.folder(t.folderId)
        if (!folder?.path) return json({ error: `thread ${b.threadId} has no registered repo folder` }, 400)
        const s = factory.sdlc.get(subId(t.id))
        if (!s?.criteria.length)
          return json({ error: `thread ${b.threadId} has no acceptance criteria to benchmark` }, 400)
        let baseSha = t.base ?? ""
        if (!t.base) {
          try {
            baseSha = execFileSync("git", ["-C", folder.path, "rev-parse", "HEAD"], {
              encoding: "utf8",
            }).trim()
          } catch (error) {
            return json(
              {
                error: `cannot resolve benchmark base commit: ${error instanceof Error ? error.message : error}`,
              },
              400,
            )
          }
        }
        try {
          baseSha = await resolveBenchBaseSha(folder.path, baseSha)
        } catch (error) {
          return json({ error: error instanceof Error ? error.message : String(error) }, 400)
        }
        const task = addBenchTask(factory.root, {
          id: typeof b.id === "string" && b.id ? b.id : `thread-${t.id}`,
          title: t.title || t.id,
          repo: folder.path,
          baseSha,
          request: s?.request ?? t.title ?? "",
          criteria: s?.criteria ?? [],
          checks: s.checks,
          capturedFromThread: t.id,
        })
        return json(task)
      }
      if (
        typeof b.id !== "string" ||
        typeof b.repo !== "string" ||
        typeof b.baseSha !== "string" ||
        typeof b.request !== "string" ||
        !b.request.trim() ||
        !Array.isArray(b.criteria) ||
        !b.criteria.length ||
        b.criteria.some((criterion) => typeof criterion !== "string" || !criterion.trim())
      )
        return json({ error: "provide threadId, or id + repo + baseSha + request" }, 400)
      let repoPath: string
      try {
        repoPath = realpathSync(b.repo)
      } catch {
        return json({ error: "benchmark repo must be a registered repo folder" }, 400)
      }
      const registeredFolder = threads.folders().find((folder) => {
        if (!folder.path) return false
        try {
          return realpathSync(folder.path) === repoPath
        } catch {
          return false
        }
      })
      if (!registeredFolder?.path) return json({ error: "benchmark repo must be a registered repo folder" }, 400)
      let baseSha: string
      try {
        baseSha = await resolveBenchBaseSha(registeredFolder.path, b.baseSha)
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 400)
      }
      return json(
        addBenchTask(factory.root, {
          id: b.id,
          title: typeof b.title === "string" ? b.title : b.id,
          repo: registeredFolder.path,
          baseSha,
          request: b.request,
          criteria: b.criteria,
        }),
      )
    },
  ],
  [
    "GET",
    /^\/api\/bench\/runs$/,
    (_req, url) => json(listBenchRuns(factory.root, Math.min(Number(url.searchParams.get("limit") ?? 20) || 20, 100))),
  ],
  [
    "POST",
    /^\/api\/bench\/runs$/,
    async (req) => {
      const b = (await req.json().catch(() => ({}))) as Record<string, unknown>
      const allTasks = loadBenchTasks(factory.root)
      if (b.taskIds !== undefined && (!Array.isArray(b.taskIds) || b.taskIds.some((id) => typeof id !== "string")))
        return json({ error: "taskIds must be an array of strings" }, 400)
      const taskIds = Array.isArray(b.taskIds) ? b.taskIds : null
      const tasks = taskIds ? allTasks.filter((task) => taskIds.includes(task.id)) : allTasks
      if (!tasks.length) return json({ error: "no benchmark tasks selected" }, 400)
      if (taskIds && (tasks.length !== taskIds.length || tasks.length !== new Set(taskIds).size))
        return json({ error: "unknown or duplicate benchmark task id" }, 400)
      const registeredRepos = threads.folders().flatMap((folder) => {
        if (!folder.path) return []
        try {
          return [realpathSync(folder.path)]
        } catch {
          return []
        }
      })
      if (
        tasks.some((task) => {
          try {
            return !registeredRepos.includes(realpathSync(task.repo))
          } catch {
            return true
          }
        })
      )
        return json({ error: "benchmark tasks must use currently registered repo folders" }, 400)

      const cfg = factoryConfig()
      const defaults: BenchVariant[] = [
        { id: "worker", label: `Worker (${cfg.models.worker})`, model: cfg.models.worker },
        {
          id: "small",
          label: `Small (${cfg.routing.small_model})`,
          model: cfg.routing.small_model,
        },
      ]
      const variants: BenchVariant[] = Array.isArray(b.variants)
        ? b.variants.flatMap((v): BenchVariant[] => {
            if (!v || typeof v !== "object") return []
            const item = v as Record<string, unknown>
            if (
              typeof item.id !== "string" ||
              !item.id.trim() ||
              typeof item.label !== "string" ||
              !item.label.trim() ||
              (item.model !== undefined && typeof item.model !== "string") ||
              (item.harness !== undefined && !["claude", "pi"].includes(String(item.harness)))
            )
              return []
            return [
              {
                id: item.id,
                label: item.label,
                ...(typeof item.model === "string" ? { model: item.model } : {}),
                ...(typeof item.harness === "string" ? { harness: item.harness as BenchVariant["harness"] } : {}),
              },
            ]
          })
        : defaults
      if (!variants.length || variants.length > 10 || new Set(variants.map((v) => v.id)).size !== variants.length)
        return json(
          {
            error: "provide 1-10 unique benchmark variants with id, label, and optional model/claude-or-pi harness",
          },
          400,
        )

      const runs = b.runs === undefined ? cfg.bench.default_runs : Number(b.runs)
      if (!Number.isInteger(runs) || runs < 1 || runs > 20)
        return json({ error: "runs must be an integer from 1 to 20" }, 400)
      const run = await Effect.runPromise(
        runBenchSuite({
          root: factory.root,
          tasks,
          variants,
          runs,
          concurrency: cfg.bench.max_parallel,
          timeoutMs: cfg.bench.timeout_minutes * 60_000,
          execute: executeBenchCell,
        }),
      )
      return json(run)
    },
  ],
  [
    "GET",
    /^\/api\/files\/peek$/,
    // Quick look at a path a card names: the factory folders, the worktrees, temp folders and the registered repos.
    (_req, url) => {
      const roots = [
        factory.root,
        worktreeRoot(),
        ARTIFACTS_DIR,
        "/tmp",
        tmpdir(),
        ...threads.folders().flatMap((f) => (f.path ? [f.path] : [])),
      ]
      const r = peekFile(url.searchParams.get("path") ?? "", roots, url.searchParams.get("content") === "1")
      return "error" in r ? json(r, 404) : json(r)
    },
  ],
  [
    "GET",
    /^\/api\/files\/image$/,
    (_req, url) => {
      // Agents also save screenshots in the system temp folder (/tmp, $TMPDIR); images only, and the API is local.
      const r = servableImage(url.searchParams.get("path") ?? "", [
        factory.root,
        worktreeRoot(),
        ARTIFACTS_DIR,
        "/tmp",
        tmpdir(),
      ])
      return "error" in r
        ? json({ error: r.error }, 404)
        : new Response(Bun.file(r.path), {
            headers: { "content-type": r.type, "cache-control": "no-store" },
          })
    },
  ],
  [
    "GET",
    /^\/api\/tournaments$/,
    () =>
      json(
        tournamentStore.list().map((t) => ({
          id: t.id,
          preset: t.preset,
          title: t.title,
          threadId: t.threadId ?? null,
          createdAt: t.createdAt,
          status: t.status,
          reason: t.reason,
          sources: t.sources.length,
          variants: Object.keys(t.variants).length,
          spentUsd: t.spentUsd,
          limitUsd: t.limitUsd,
          leader: leaderboard(t).find((r) => r.games > 0)?.label ?? null,
          running: tournaments.running(t.id),
        })),
      ),
  ],
  [
    "POST",
    /^\/api\/tournaments$/,
    async (req) => {
      const b = (await req.json().catch(() => ({}))) as Record<string, unknown>
      try {
        const t = startTournament({
          preset: typeof b.preset === "string" ? b.preset : "ui-skills",
          ...(Array.isArray(b.sources) ? { sources: b.sources.map(String) } : {}),
          ...(typeof b.idea === "string" ? { idea: b.idea } : {}),
          ...(typeof b.title === "string" ? { title: b.title } : {}),
          ...(typeof b.limitUsd === "number" ? { limitUsd: b.limitUsd } : {}),
        })
        return json(tournamentView(t.id))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    },
  ],
  ["GET", /^\/api\/tournament-presets$/, () => json(Object.values(PRESETS))],
  [
    "GET",
    /^\/api\/tournaments\/([a-z0-9-]+)\/builds\/([a-z0-9+-]+)\/(\d+)\/(.+)$/,
    (_req, _url, [id, variant, n, file]) => {
      // A build's files (its pages, CSS, JS), so its HTML opens live with relative links working.
      const full = buildFile(tournamentStore.dir(id!), variant!, n!, file!)
      if (!full) return json({ error: "not found" }, 404)
      return new Response(Bun.file(full), {
        headers: {
          "cache-control": "no-store",
          // An agent wrote this page: no scripts reach the factory's origin.
          "content-security-policy": "sandbox allow-scripts allow-forms allow-popups",
        },
      })
    },
  ],
  [
    "GET",
    /^\/api\/tournaments\/([^/]+)$/,
    (_req, _url, [id]) => {
      const v = /^[a-z0-9-]+$/.test(id!) ? tournamentView(id!) : null
      return v ? json(v) : json({ error: "not found" }, 404)
    },
  ],
  [
    "POST",
    /^\/api\/tournaments\/([^/]+)\/(resume|stop)$/,
    async (req, _url, [id, action]) => {
      const b = (await req.json().catch(() => ({}))) as { limitUsd?: unknown }
      try {
        const t = tournaments.get(id!)
        if (action === "stop")
          await tournaments.stop(id!, async () => {
            const owner = tournamentOwner(t)
            for (const w of [...factory.workers.values()])
              if (w.owner === owner) await factory.stop(w.id).catch(() => {})
            if (factory.workers.has(owner))
              await factory.workers
                .get(owner)!
                .session.abort()
                .catch(() => {})
          })
        else {
          tournaments.reopen(id!, typeof b.limitUsd === "number" ? b.limitUsd : undefined)
          if (t.threadId)
            deliverAndLog(t.threadId, "[tournament resumed by the human] Call tournament_status and go on.")
        }
        return json(tournamentView(id!))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      }
    },
  ],
  [
    "GET",
    /^\/api\/goals$/,
    () =>
      goalReply(() => ({
        dir: goals.dir,
        factoryCommit: checkoutCommit(FACTORY_DIR),
        goals: goals.list().map((g) => ({ ...g, state: goalStates.get(g.spec.id) })),
      })),
  ],
  ["POST", /^\/api\/goals$/, (req) => goalReply(async () => goals.save(await req.json()))],
  ["GET", /^\/api\/goals\/([^/]+)$/, (_req, _url, [id]) => goalReply(() => goals.get(id!))],
  [
    "GET",
    /^\/api\/goals\/([^/]+)\/prompt$/,
    (_req, _url, [id]) =>
      goalReply(() => {
        const spec = goals.get(id!)
        return (
          spec && {
            skill: `sf goal run ${spec.id}`,
            prompt: loopPrompt(readFileSync(path.join(FACTORY_DIR, "skills/factory-loop/SKILL.md"), "utf8"), spec),
          }
        )
      }),
  ],
  ["GET", /^\/api\/goals\/([^/]+)\/runs$/, (_req, _url, [id]) => goalReply(() => goals.runs(id!))],
  [
    "POST",
    /^\/api\/goals\/([^/]+)\/start$/,
    (_req, _url, [id]) =>
      goalReply(async () => {
        const r = await startGoal(id!)
        const s = goalStates.get(id!)
        return { ...r, loop: s?.loop ?? 1, status: s?.status ?? "running" }
      }),
  ],
  ["GET", /^\/api\/goals\/([^/]+)\/state$/, (_req, _url, [id]) => goalReply(() => goalStates.get(id!))],
  [
    "POST",
    /^\/api\/goals\/([^/]+)\/runs$/,
    (req, _url, [id]) =>
      goalReply(async () =>
        goals.appendRun(id!, { factoryCommit: checkoutCommit(FACTORY_DIR), ...(await req.json()) }),
      ),
  ],
  ["GET", /^\/api\/threads\/get$/, () => json({ threads: threads.list(), folders: threads.folders() })],
  // ?view=human&show=reports,rules&limit=N on the CoS conversation: the human's own turns, plus the event kinds in
  // show, newest N. Other conversations come back whole.
  [
    "GET",
    /^\/api\/threads\/get\/([^/]+)$/,
    (_req, url, [id]) => {
      if (url.searchParams.get("view") !== "human" || !threads.get(id!)?.desk) return json(threads.messages(id!))
      const show = url.searchParams.get("show")?.split(",") ?? []
      const limit = Number(url.searchParams.get("limit"))
      return json(
        threads.messages(id!, {
          show: new Set(EVENT_KINDS.filter((k) => show.includes(k))),
          ...(limit > 0 ? { limit } : {}),
        }),
      )
    },
  ],
  // Manual test guide of a repo conversation (src/testGuide.ts): read, write again, run its setup in herdr.
  ["GET", /^\/api\/threads\/([^/]+)\/test-guide$/, (_req, _url, [id]) => json(guideView(factory, subId(id!)))],
  [
    "POST",
    /^\/api\/threads\/([^/]+)\/test-guide$/,
    (_req, _url, [id]) => {
      const t = threads.get(id!)
      if (!t?.worktree || t.cleanedAt) return new Response("no worktree for this conversation", { status: 404 })
      rewriteGuide(t)
      return empty(202)
    },
  ],
  [
    "POST",
    /^\/api\/threads\/([^/]+)\/test-guide\/herdr$/,
    (_req, _url, [id]) => {
      const t = threads.get(id!)
      const g = latestGuide(factory, subId(id!))
      if (!t || !g || g.status !== "ready" || t.cleanedAt) return new Response("no ready test guide", { status: 404 })
      try {
        return json({ pane: openInHerdr(g, `test: ${t.title}`.slice(0, 40)) })
      } catch (e) {
        return new Response(`herdr failed: ${e instanceof Error ? e.message : String(e)}`, {
          status: 500,
        })
      }
    },
  ],
  // Diff panel: every change of the conversation's worktree against its base. A thread without a worktree
  // (general chat) shows the factory run worktree. Paths come from the server only, never from the request.
  [
    "GET",
    /^\/api\/threads\/([^/]+)\/diff$/,
    (_req, _url, [id]) => {
      const t = threads.get(id!)
      const wt =
        t?.worktree && !t.cleanedAt
          ? { worktree: t.worktree, base: baseOf(t) }
          : factory.run && { worktree: factory.run.worktree, base: factory.run.base }
      if (!wt?.base) return new Response("no worktree for this conversation", { status: 404 })
      try {
        return json(worktreeDiff(wt.worktree, wt.base))
      } catch (e) {
        return new Response(`git diff failed: ${e instanceof Error ? e.message : String(e)}`, {
          status: 500,
        })
      }
    },
  ],
  [
    "POST",
    /^\/api\/threads\/create$/,
    async (req) => {
      const b = fieldsOf(await req.json().catch(() => ({})))
      const first = fieldsOf(listOf(b.messages)[0]).content
      const folderId = typeof b.folderId === "string" ? b.folderId : cookieFolder(req)
      try {
        const base = typeof b.base === "string" && b.base.trim() ? b.base.trim() : undefined
        const goalId = typeof b.goalId === "string" ? b.goalId : undefined
        const goalSpec = goalId ? goals.get(goalId) : null
        if (goalId && !goalSpec) throw new Error(`no goal ${goalId}`)
        // A paused or stopped goal starts no new run; a stopped one asks the human again for a limit.
        if (goalId && goalBlocked(goalId)) {
          const gb = budgetOf(goalId)
          const item = gb.status === "stopped" ? openPause(goalId, gb, goalSpent(goalId), [], "stopped earlier") : null
          throw new Error(
            `goal ${goalId} is ${gb.status} at its cost limit ($${gb.limitUsd} for all its runs); answer approval ${item?.id ?? gb.approvalId} to raise the limit, then run it again`,
          )
        }
        const t = createThread(
          typeof first === "string" ? first : null,
          threads.folder(folderId) ? folderId : GENERAL.id,
          base,
        )
        if (goalId && goalSpec) threads.setMeta(t.id, { goalId, goalSpec })
        return json(threads.get(t.id) ?? t)
      } catch (e) {
        return bad(e)
      }
    },
  ],
  [
    "PATCH",
    /^\/api\/threads\/update\/([^/]+)$/,
    async (req, _url, [id]) => {
      const t = threads.update(id!, threadPatch(bodyFields(await req.json())))
      // Archiving a General chat stops its session; its next message starts it again.
      if (t?.archivedAt && !t.worktree && !t.desk && factory.workers.has(genId(t.id))) await factory.stop(genId(t.id))
      if (t) factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId: t.id })
      return json(t ?? null)
    },
  ],
  ["DELETE", /^\/api\/threads\/delete\/([^/]+)$/, (_req, _url, [id]) => todoRoutes.deleteThread(id!)],
  ["POST", /^\/api\/drafts$/, (req) => todoRoutes.create(req)],
  [
    "POST",
    /^\/api\/drafts\/([^/]+)\/versions$/,
    (req, _url, [id]) => draftReply(async () => drafts.addVersion(id!, (await draftBody(req, VersionBody)).prompt)),
  ],
  [
    "POST",
    /^\/api\/drafts\/([^/]+)\/current$/,
    (req, _url, [id]) => draftReply(async () => drafts.setCurrent(id!, (await draftBody(req, CurrentBody)).versionId)),
  ],
  ["POST", /^\/api\/drafts\/([^/]+)\/enhance$/, (_req, _url, [id]) => draftReply(() => drafts.enhance(id!))],
  [
    "POST",
    /^\/api\/drafts\/([^/]+)\/pick$/,
    (req, _url, [id]) => draftReply(async () => drafts.pick(id!, (await draftBody(req, PickBody)).index)),
  ],
  ["POST", /^\/api\/drafts\/([^/]+)\/dismiss$/, (_req, _url, [id]) => draftReply(async () => drafts.dismiss(id!))],
  [
    "POST",
    /^\/api\/drafts\/([^/]+)\/(council|debate|research|hyperresearch|deep-research)$/,
    (_req, _url, [id, action]) => draftReply(() => drafts.act(id!, action as DraftAction)),
  ],
  ["POST", /^\/api\/drafts\/([^/]+)\/run$/, (_req, _url, [id]) => todoRoutes.run(id!)],
  ["DELETE", /^\/api\/drafts\/([^/]+)$/, (_req, _url, [id]) => todoRoutes.discardDraft(id!)],
  ["GET", /^\/api\/todo(?:\/.*)?$/, (req, url) => todoApi.handle(req, url)],
  ["DELETE", /^\/api\/todo(?:\/.*)?$/, (req, url) => todoApi.handle(req, url)],
  ["GET", /^\/api\/artifacts$/, () => json({ artifacts: [] })],
  ["GET", /^\/api\/goal-page\/(info|repos|draft)$/, (req, _url, [name]) => goalPage.handle(req, name!)],
  ["POST", /^\/api\/goal-page\/([a-z]+(?:\/[a-z]+)?)$/, (req, _url, [name]) => goalPage.handle(req, name!)],
]

const server = Bun.serve({
  hostname,
  port: Number(port),
  idleTimeout: 0,
  fetch: makeHttpHandler(
    routes,
    process.env.SF_UI_URL ?? "http://localhost:5174/",
    process.env.SF_ADDR ?? "127.0.0.1:7700",
  ),
})
console.error(`software-factory coordinator on http://${server.hostname}:${server.port}`)

/** Hand a stopped conversation back to its sub-coordinator: rerun a stopped code review, then one handoff turn. */
const handoff = (t: Thread, lost: Interrupted[], at: number, event?: { tag: string; text: string }) => {
  const scopeId = subId(t.id)
  rerunInterruptedReview(factory, subScope(t))
  // Review and security workers belong to their gate (it runs again by itself), not to the sub-coordinator.
  const gateWorkers = new Set([
    ...[...factory.codeReviews.values()].flatMap((r) => (r.scopeId === scopeId ? r.workerIds : [])),
    ...[...factory.securityReviews.values()].flatMap((r) => (r.scopeId === scopeId && r.workerId ? [r.workerId] : [])),
    ...[...factory.evaluations.values()].flatMap((e) => (e.scopeId === scopeId ? e.workerIds : [])),
  ])
  const text = resumePrompt({
    at,
    ...(event ? { event } : {}),
    lost: lost.filter((w) => !gateWorkers.has(w.id) && w.id !== scopeId),
    workdir: t.worktree!,
    base: baseOf(t),
    sdlc: factory.sdlc.get(scopeId),
  })
  deliverAndLog(t.id, text)
}

// ---------- cost limit of goals (budget.ts): no time limit; pause the goal at its limit and ask the human ----------

/** Every run (repo conversation) of a goal. */
const goalRuns = (goalId: string) => threads.list().filter((t) => t.goalId === goalId && t.worktree)
const specUsd = (goalId: string) =>
  goals.get(goalId)?.limits.usd ?? goalRuns(goalId).at(-1)?.goalSpec?.limits.usd ?? DEFAULT_RUN_USD
const budgetOf = (goalId: string): Budget => goalBudgets.get(goalId, specUsd(goalId))
/** What the goal spent: every run of it together. */
const goalSpent = (goalId: string, costs = costTree().costs): number =>
  goalRuns(goalId).reduce((n, t) => n + (runCost(costs, t, subId, false)?.total.usd ?? 0), 0)
const runAgents = (t: Thread) =>
  [...factory.workers.values()].filter((w) => w.id === subId(t.id) || w.owner === subId(t.id))
const goalBlocked = (goalId: string | undefined) => !!goalId && budgetOf(goalId).status !== "ok"

/** Open the decision card of a paused or stopped goal and record it. */
const openPause = (goalId: string, b: Budget, spent: number, paused: Budget["paused"], why?: string) => {
  const card = pauseApproval(goalId, b, spent, goalRuns(goalId).length)
  const at = paused?.[0]?.threadId ?? goalRuns(goalId).at(-1)?.id ?? null
  const item = factory.approvals.open({
    threadId: at,
    ...card,
    context: `cost limit · ${why ?? "human only"}`,
    humanOnly: true,
    topic: "budget",
  })
  goalBudgets.set(goalId, {
    ...b,
    status: "paused",
    approvalId: item.id,
    pausedAt: b.pausedAt ?? Date.now(),
    paused,
  })
  factory.publish("coordinator", "factory.approval_requested", null, now(), item)
  return item
}

const pauseGoal = async (goalId: string, b: Budget, spent: number) => {
  const busy = goalRuns(goalId).filter((t) => runAgents(t).some((w) => w.status === "running"))
  const paused = busy.map((t) => ({
    threadId: t.id,
    lost: runAgents(t)
      .filter((w) => w.status === "running")
      .map((w) => w.summary())
      .map((w) => ({ id: w.id, name: w.name, owner: w.owner, step: w.step, task: w.task })),
  }))
  openPause(goalId, b, spent, paused)
  for (const t of busy) {
    const sub = subId(t.id)
    // A contract the pause stops is not a round, as after a restart; the handoff asks for sdlc_plan again.
    const s = factory.sdlc.get(sub)
    if (s?.contractState?.status === "running")
      factory.sdlc.set(sub, {
        ...s,
        contractRounds: Math.max(0, (s.contractRounds ?? 1) - 1),
        contractState: { ...s.contractState, status: "failed", error: PAUSE_REASON },
      })
    // Workers first, so gates waiting on them end with PAUSE_REASON (and run again when the run goes on).
    for (const w of runAgents(t).filter((x) => x.id !== sub)) await factory.interrupt(w.id, PAUSE_REASON)
    await factory.interrupt(sub, PAUSE_REASON)
    factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId: t.id })
  }
  factory.publish("coordinator", "factory.budget_paused", null, now(), {
    goalId,
    limitUsd: b.limitUsd,
    spentUsd: spent,
  })
  console.error(`goal ${goalId} paused at its cost limit: $${spent.toFixed(2)} of $${b.limitUsd}`)
}

/** R12: the limit each goal was last alerted at; a raised limit alerts again. */
const costAlerted = cosState.map<number>("r12-alerted")
const checkBudgets = async () => {
  const costs = costTree().costs
  const ids = new Set(threads.list().flatMap((t) => (t.goalId && t.worktree && !t.cleanedAt ? [t.goalId] : [])))
  for (const goalId of ids) {
    const b = budgetOf(goalId)
    const busy = goalRuns(goalId).some((t) => runAgents(t).some((w) => w.status === "running"))
    const spent = goalSpent(goalId, costs)
    if (shouldPause(b, spent, busy)) await pauseGoal(goalId, b, spent)
    else if (
      ruleOn("r12") &&
      costAlert(spent, b.limitUsd, factoryConfig().cos.cost_alert_share, costAlerted.get(goalId) === b.limitUsd)
    ) {
      costAlerted.set(goalId, b.limitUsd)
      const msg = `Goal ${goalId} has spent $${spent.toFixed(2)} of its $${b.limitUsd} cost limit (rule R12). At the limit it pauses.`
      cosLog("R12", goalRuns(goalId)[0]?.id ?? null, "cost alert", "done", msg)
      cosNote(`[Chief of Staff · rule R12] ${msg}`)
    }
  }
}
loop("goal-budgets", "30 seconds", checkBudgets)

// ---------- goal loops (goalLoop.ts, ADR 0007): code runs the loops; each loop is a fresh sub-coordinator ----------

const repoRoot = (dir: string) => {
  try {
    return execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
    }).trim()
  } catch {
    return dir
  }
}

/** Start a goal (a new conversation and loop 1), or return its live conversation. */
const startGoal = async (goalId: string, parentGoalId?: string): Promise<{ threadId: string; resumed: boolean }> => {
  const spec = goals.get(goalId)
  if (!spec) throw new Error(`no goal ${goalId}`)
  if (goalBlocked(goalId)) {
    const gb = budgetOf(goalId)
    const item = gb.status === "stopped" ? openPause(goalId, gb, goalSpent(goalId), [], "stopped earlier") : null
    throw new Error(
      `goal ${goalId} is ${gb.status} at its cost limit ($${gb.limitUsd} for all its loops); answer approval ${item?.id ?? gb.approvalId} to raise the limit, then run it again`,
    )
  }
  const s = goalStates.get(goalId)
  const live = s && threads.get(s.threadId)
  const action = startAction({
    hasState: !!s,
    liveWorktree: !!live?.worktree && !live.cleanedAt,
    messageCount: s ? threads.count(s.threadId) : 0,
  })
  if (s && action === "resend") {
    logFailure(await deliverToThread(s.threadId, spec.prompt))
    return { threadId: s.threadId, resumed: true }
  }
  if (s && action === "resume") {
    // A stopped goal started again continues with its next loop.
    if (s.status === "stopped") goalStates.set({ ...s, status: "running", next: true, reason: undefined })
    return { threadId: s.threadId, resumed: true }
  }
  const f = threads.folder(spec.repo) ?? threads.addFolder(spec.repo)
  const t = createThread(spec.prompt, f.id, spec.base)
  threads.setMeta(t.id, { goalId, goalSpec: spec })
  let baseCommit: string | undefined
  if (t.worktree) {
    try {
      baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: t.worktree, encoding: "utf8" }).trim() || undefined
    } catch {
      baseCommit = undefined
    }
  }
  const metricBase = spec.metric && t.worktree ? await measureMetric(spec.metric.command, t.worktree) : undefined
  goalStates.set({
    ...newGoalState(goalId, t.id, parentGoalId, baseCommit),
    ...(spec.metric ? { metricBase: metricBase ?? null } : {}),
  })
  logFailure(await deliverToThread(t.id, spec.metric ? `${spec.prompt}\n\n${METRIC_LOOP_RULE}` : spec.prompt))
  return { threadId: t.id, resumed: false }
}

/** AC results of a goal loop: the independent evaluator's verdicts, else the run's own evidence. */
const goalAcs = (t: Thread): { acs: Record<string, Verdict>; acSource: GoalState["acSource"] } => {
  const e = lastEvaluation(factory.evaluations.values(), subId(t.id))
  const sdlc = factory.sdlc.get(subId(t.id))
  const criteria = sdlc?.criteria ?? []
  if (e?.verdicts.length) {
    const changedAt = sdlc ? (sdlc.codeChangedAt ?? sdlc.implementDoneAt ?? 0) : Number.POSITIVE_INFINITY
    if (!t.worktree || !evaluationIsCurrent(e, t.worktree, changedAt))
      return {
        acs: Object.fromEntries(criteria.map((_, i) => [`AC-${i + 1}`, "missing"])),
        acSource: "stale-evaluator",
      }
    const v = verdictResults(e)
    return {
      acs: Object.fromEntries(criteria.map((_, i) => [`AC-${i + 1}`, v[`AC-${i + 1}`] ?? "missing"])),
      acSource: "evaluator",
    }
  }
  const ev =
    t.worktree && existsSync(artifact(t.worktree, "evidence.md"))
      ? readFileSync(artifact(t.worktree, "evidence.md"), "utf8")
      : null
  return { acs: criteriaResults(criteria, ev), acSource: criteria.length ? "evidence" : null }
}

const goalPr = async (t: Thread): Promise<GoalState["pr"]> => {
  const { pr } = await prOf(t)
  return pr ? { url: pr.url, checks: pr.checks } : null
}

/** Open a human-only decision of the goal loop and remember it. */
const askGoal = (
  s: GoalState,
  card: {
    title: string
    summary: string
    options: string[]
    optionDetails: string[]
    allowText: boolean
  },
  patch: Partial<GoalState>,
) => {
  const item = factory.approvals.open({
    threadId: s.threadId,
    ...card,
    context: `goal ${s.goalId} · human only`,
    humanOnly: true,
    topic: "goal",
  })
  factory.publish("coordinator", "factory.approval_requested", null, now(), item)
  return goalStates.set({ ...s, ...patch, approvalId: item.id })
}

const goalDone = (s: GoalState) => {
  const t = threads.get(s.threadId)
  if (t)
    cosEvent(
      t.id,
      `[goal ${s.goalId} done] Every acceptance criterion passes and the PR is green after ${s.loop} loop(s): ${s.pr?.url ?? "no PR"}. Its sub-coordinator merges it with merge_pr when the rules pass (R3).`,
    )
  const parent = s.parentGoalId && goalStates.get(s.parentGoalId)
  if (parent && parent.status === "waiting-child" && parent.childGoalId === s.goalId)
    askGoal(parent, childDoneCard(parent, s), {})
}

/** report_up of a goal's loop: update the goal state, then decide in code. */
const goalReported = async (threadId: string, r: Report) => {
  const t = threads.get(threadId)
  const s = t?.goalId ? goalStates.get(t.goalId) : undefined
  if (!t || !s || s.threadId !== t.id || s.status === "stopped" || s.status === "done") return
  const metric = (t.goalSpec ?? goals.get(s.goalId))?.metric
  const { state, decision } = afterReport(
    s,
    {
      at: Date.now(),
      status: r.status,
      summary: r.summary,
      gaps: r.gaps,
      commit: r.commit,
      diffHash: t.worktree ? normalizedDiffHash(t.worktree, t.base) : null,
      ...(r.factoryDefect ? { factoryDefect: r.factoryDefect } : {}),
      ...goalAcs(t),
      pr: await goalPr(t),
      usd: goalSpent(t.goalId!),
      ...(metric && t.worktree ? { metric: await measureMetric(metric.command, t.worktree) } : {}),
    },
    undefined,
    metric,
  )
  const saved = goalStates.set(state)
  factory.publish("coordinator", "factory.goal_updated", null, now(), saved)
  if (decision.kind === "done") goalDone(saved)
  else if (decision.kind === "livelock") askGoal(saved, livelockCard(saved, decision.reason), {})
  else if (decision.kind === "no-progress") askGoal(saved, noProgressCard(saved), {})
  else if (decision.kind === "factory-defect")
    askGoal(saved, defectCard(saved, decision.defect), { reason: decision.defect.slice(0, 300) })
}

const conversationIdle = (t: Thread) =>
  !runAgents(t).some((w) => w.status === "running") && !factory.approvals.pending().some((a) => a.threadId === t.id)

/**
 * A sub-coordinator re-reads its whole context on every model call, so a long one is the costliest agent of a run.
 * When its context passes [cos] sub_renew_tokens, no agent of its conversation runs, and it waits for something that
 * will message it (a decision for the human, or an answer to its report), it writes a handoff and stops; that next
 * message starts it in a new session with the handoff. A sub-coordinator that neither asked nor reported is left
 * to R25, which only nudges a live one.
 */
loop("sub-renew", "1 minute", async () => {
  const limit = factoryConfig().cos.sub_renew_tokens
  for (const w of [...factory.workers.values()]) {
    const t = threads.list().find((x) => subId(x.id) === w.id)
    if (!t?.worktree || t.tournamentId || (w.context?.[0] ?? 0) < limit) continue
    if (runAgents(t).some((x) => x.status === "running") || activeRuns.has(t.id) || starting.has(w.id)) continue
    const asked = factory.approvals.pending().some((a) => a.threadId === t.id)
    const hasReported = (lastReportAt.get(t.id)?.at ?? 0) >= factory.turn(w.id).start
    if (!asked && !hasReported) continue
    const used = w.context![0]
    const n = subRenewals(w.id) + 1
    mkdirSync(path.dirname(subRenewalsFile(w.id)), { recursive: true })
    writeFileSync(subRenewalsFile(w.id), String(n))
    if (!(await factory.handOffAndStop(w))) {
      writeFileSync(subRenewalsFile(w.id), String(n - 1))
      continue
    }
    cosLog("CoS", t.id, "renew sub-coordinator session", "done", `context ${used} tokens -> renewal ${n}`)
  }
})

/** Start the next loop: a fresh sub-coordinator session on the same worktree, seeded from the goal state. */
const startNextLoop = async (s: GoalState) => {
  const t = threads.get(s.threadId)
  const spec = t?.goalSpec ?? goals.get(s.goalId)
  if (!t?.worktree || t.cleanedAt || !spec)
    return void goalStates.set({
      ...s,
      next: false,
      status: "stopped",
      reason: "the goal's conversation is gone",
    })
  if (factory.workers.has(subId(t.id))) await factory.stop(subId(t.id))
  let lastBacktrack = s.lastBacktrack
  let backtracks = s.backtracks ?? 0
  let archive = s.archive
  if (s.pendingBacktrack) {
    const bt = backtrackWorktree(t.worktree, s.goalId, s.pendingBacktrack)
    if (bt.ok) {
      backtracks += 1
      lastBacktrack = { ...s.pendingBacktrack, archiveRef: bt.archiveRef }
      archive = (s.archive ?? []).map((e) =>
        e.loop === s.pendingBacktrack!.fromLoop ? { ...e, archiveRef: bt.archiveRef } : e,
      )
      cosLog(
        "CoS",
        t.id,
        "goal backtrack",
        "done",
        `reset ${s.pendingBacktrack.fromCommit.slice(0, 8)} -> ${s.pendingBacktrack.targetCommit.slice(0, 8)} (${bt.archiveRef})`,
      )
    } else {
      console.error(`goal ${s.goalId} backtrack failed: ${bt.error}`)
    }
  }
  const next = goalStates.set({
    ...s,
    loop: s.loop + 1,
    next: false,
    note: undefined,
    pendingBacktrack: undefined,
    lastBacktrack,
    backtracks,
    archive,
    status: "running",
  })
  factory.publish("coordinator", "factory.goal_updated", null, now(), next)
  console.error(`goal ${s.goalId}: loop ${next.loop}`)
  deliverAndLog(
    t.id,
    `${goalLoopPrompt(
      next,
      {
        id: s.goalId,
        prompt: spec.prompt,
        usd: budgetOf(s.goalId).limitUsd,
        metric: Boolean(spec.metric),
      },
      s.note,
      // Answers given after the last loop reported are newer than its gaps: the fresh session must see them.
      factory.approvals
        .list()
        .filter(
          (a) => a.threadId === t.id && a.status === "answered" && (a.answeredAt ?? 0) > (s.loops.at(-1)?.at ?? 0),
        )
        .map((a) => ({ title: a.title, answer: a.answer ?? "", note: a.note })),
    )}${decisionsAddendum(t.worktree, factory.approvals.decisionEntries(t.worktree))}`,
  )
}

const tickGoals = async () => {
  for (const s of goalStates.list()) {
    const t = threads.get(s.threadId)
    if (!t?.worktree || t.cleanedAt || goalBlocked(s.goalId)) continue
    if (s.status === "checking" && conversationIdle(t)) {
      const pr = await goalPr(t)
      const v = goalVerdict(s.acs, pr)
      if (v === "done") goalDone(goalStates.set({ ...s, pr, status: "done" }))
      else if (v === "not-done") goalStates.set({ ...s, pr, status: "running", next: true })
    } else if (s.status === "running" && s.next && conversationIdle(t)) await startNextLoop(s)
  }
}
loop("goal-loops", "30 seconds", tickGoals)
loop("worker-leases", "30 seconds", () => {
  for (const l of factory.runners.reapExpired(undefined, new Set(factory.workers.keys()))) {
    factory.publish("coordinator", "factory.lease_expired", null, now(), l)
  }
})

/** The human answered a goal-loop decision. True when `a` was one. */
const goalAnswered = (a: Approval): boolean => {
  const s = goalStates.byApproval(a.id)
  if (!s) return false
  const answer = a.answer ?? ""
  const base = { ...s, approvalId: undefined }
  if (answer === STOP_GOAL) goalStates.set({ ...base, status: "stopped", next: false, reason: "stopped by the human" })
  else if (answer === OPEN_CHILD) {
    const parent = threads.get(s.threadId)
    const spec = goals.get(s.goalId)
    const id = childGoalId(s.goalId, (x) => !!goals.get(x))
    goals.save({
      id,
      title: `Factory fix for goal ${s.goalId}`,
      repo: repoRoot(FACTORY_DIR),
      base: "main",
      prompt: childGoalPrompt({ id: s.goalId, repo: spec?.repo ?? "" }, s.reason ?? "see the parent goal", s.threadId),
      limits: { usd: spec?.limits.usd ?? DEFAULT_RUN_USD },
    })
    goalStates.set({ ...base, status: "waiting-child", childGoalId: id, next: false })
    void startGoal(id, s.goalId).catch((e) => console.error(`child goal ${id}: ${e}`))
    if (parent) cosEvent(parent.id, `[goal ${s.goalId}] waits for child goal ${id}, which fixes a factory defect.`)
  } else {
    // Run another loop, loop again without a fix, resume after a child goal, or typed direction.
    const typed = ![RUN_AGAIN, LOOP_ANYWAY, RESUME].includes(answer)
    goalStates.set({
      ...base,
      status: "running",
      next: true,
      noProgress: 0,
      reason: undefined,
      ...(typed ? { note: answer.slice(0, 2000) } : {}),
    })
  }
  factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId: s.threadId })
  return true
}

/** The human answered a cost-limit pause: stop the goal, or raise its limit and resume. True when `a` was one. */
const budgetAnswered = (a: Approval): boolean => {
  const goalId = goalBudgets.byApproval(a.id)
  if (!goalId) return false
  const b = budgetOf(goalId)
  const spent = goalSpent(goalId)
  const r = readAnswer(a.answer ?? "", spent)
  if (r.kind === "stop") goalBudgets.set(goalId, { ...b, status: "stopped", approvalId: undefined })
  // Ask again with the same choices; the goal stays paused.
  else if (r.kind === "invalid") openPause(goalId, b, spent, b.paused, r.why)
  else {
    goalBudgets.set(goalId, { limitUsd: r.limitUsd, status: "ok" })
    for (const p of b.paused ?? []) {
      const t = threads.get(p.threadId)
      if (!t?.worktree || t.cleanedAt) continue
      handoff(t, p.lost, b.pausedAt ?? Date.now(), {
        tag: "cost limit raised",
        text: `Goal ${goalId} reached its cost limit of $${b.limitUsd} (all its runs together) and this run was paused; the human raised the goal's limit to $${r.limitUsd}. Continue; keep the work focused on the criteria.`,
      })
    }
  }
  for (const t of goalRuns(goalId))
    factory.publish("coordinator", "factory.thread_updated", null, now(), { threadId: t.id })
  return true
}

// Repo conversations whose work the last shutdown stopped get one handoff turn (resume.ts), after the server is up.
const resumeInterrupted = async () => {
  const shutdownRec = factory.store.latest("factory.shutdown", 1)[0] as Shutdown | undefined
  const resumed = factory.store.latest("factory.resumed", 1)[0] as Resumed | undefined
  const scopes = interruptedScopes(shutdownRec, resumed)
  if (!shutdownRec || !scopes.size) return
  const done: string[] = []
  for (const [scopeId, lost] of scopes) {
    const t = threads.list().find((x) => subId(x.id) === scopeId)
    if (!t?.worktree || t.cleanedAt || t.archivedAt) continue
    // A run of a goal paused at its cost limit stays paused; the human's answer resumes it.
    if (goalBlocked(t.goalId)) continue
    // A goal whose current loop already reported is the goal loop's to continue (next loop, or a human decision);
    // waking that loop again would repeat work it finished and report it twice.
    const g = t.goalId ? goalStates.get(t.goalId) : null
    if (g && g.threadId === t.id && g.loops.some((l) => l.n === g.loop && l.at <= shutdownRec.at)) continue
    handoff(t, lost, shutdownRec.at)
    done.push(scopeId)
  }
  factory.publish("coordinator", "factory.resumed", null, now(), {
    shutdownAt: shutdownRec.at,
    scopes: done,
  })
  console.error(`resumed ${done.length} interrupted conversation(s): ${done.join(", ")}`)
}
void resumeInterrupted().catch((e) => console.error(`resume after restart failed: ${e}`))

const shutdown = async (signal: string) => {
  // Say who asked: a restart from process-compose, a human, or a stray group signal from a tool tree.
  console.error(`coordinator: ${signal} received (ppid ${process.ppid}); stopping`)
  const running = factory
    .summaries()
    .filter((w) => w.status === "running")
    .map((w) => ({ id: w.id, name: w.name, owner: w.owner, step: w.step, task: w.task }))
  // The log file is cleared at the next start, so the reason and the newest processes (the likely sender of a
  // stray signal) go into the event store. Windows has no ps, and no process groups to send such a signal.
  const ps =
    process.platform === "win32" ? "" : Bun.spawnSync(["ps", "-axo", "pid=,ppid=,etime=,command="]).stdout.toString()
  factory.publish("coordinator", "factory.shutdown", null, now(), {
    at: Date.now(),
    running,
    reason: `${signal} (ppid ${process.ppid})`,
    recent: recentProcesses(ps).slice(0, 40),
  } satisfies Shutdown)
  await stopLoops()
  await factory.stopAll()
  process.exit(0)
}
// The desk is a fixed session the whole service uses: when its runtime or Claude process dies, restart the service (process-compose
// restarts it). Other workers are unregistered by the factory and start again on their next message.
factory.onRuntimeExit = (ids) => {
  console.error(`runtime of ${ids.join(", ")} exited without a stop`)
  if (ids.includes(DESK_ID)) void shutdown("desk runtime exit")
}
// A desk model of the other SDK: restart, so the desk starts in that SDK (the model is a saved config override).
factory.onDeskSdkChange = () => void shutdown("desk model needs the other agent SDK")
process.on("SIGINT", () => void shutdown("SIGINT"))
process.on("SIGTERM", () => void shutdown("SIGTERM"))
