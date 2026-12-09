// Tools the coordinator session uses to run the factory.
import { execFileSync } from "node:child_process"
import { readFileSync, statSync, existsSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { defineTool, type Tool } from "@github/copilot-sdk"
import { finishPermissions, maxFixRounds, now, type Factory, type SpawnSpec, type Worker } from "./factory.ts"
import { SETTINGS_TOOL_DOC } from "./prompts.ts"
import { configStore, factoryConfig, pinnedConfig, type Scalar } from "./config.ts"
import {
  APPLY,
  REJECT,
  checkProposal,
  describe as describeProposal,
  saveProposal,
  type Proposal,
} from "./configChanges.ts"
import { promptErrors, promptFile, promptNames, stalePrompts } from "./prompt.ts"
import { evaluatePrompt } from "./promptEval.ts"
import { ATTENTION_KINDS, humanShipApprovalIsCurrent, type AttentionKind, type ShipGrant } from "./approvals.ts"
import { parseReport, type Report, type ReportInput } from "./report.ts"
import { isAttentionHold, ledgerOf, mergeHold, mergePr, type MergeResult } from "./cos.ts"
import { briefProblem } from "./reports.ts"
import { diffSummary, reportFindings } from "./cards.ts"
import { pendingReview, reviewIn } from "./security.ts"
import { codeReviewIn, pendingCodeReview } from "./review.ts"
import { checkEscalation, decisionsAddendum, ESCALATION_CLASSES, type EscalationScorer } from "./escalation.ts"
import type { TaskNodeInput } from "./epics.ts"
import { evaluationIn, evaluationMarkdown, lastEvaluation, pendingEvaluation } from "./evaluate.ts"
import {
  afterImplement,
  afterVerify,
  inRun,
  countWorker,
  planApprovalCheck,
  planSdlc,
  sdlcBusy,
  sdlcShipBlockers,
  sdlcTask,
  startEvaluation,
  startFinalSecurity,
} from "./gates.ts"
import {
  artifact,
  diffFiles,
  prBody,
  recordLessonRunSuccess,
  recordLessons,
  screenshotsMarkdown,
  unprovenCriteria,
  waiveGate,
} from "./sdlc.ts"
import { assessMergeRisk, mergeRiskMarkdown } from "./mergeRisk.ts"
import { fetchOrigin, upstreamState } from "./folders.ts"
import { decideNext, selectableSteps, SkillPreflightError } from "./steps.ts"
import { homeFor, readHome } from "./home.ts"
import { fanoutCatalog, routeFanout, type FanoutSelection } from "./workflows.ts"

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
})

type Args = Record<string, unknown>

/** The first of `ws` to be idle within `ms`, or null. */
export const firstIdle = <W extends { waitIdle(ms: number): Promise<boolean> }>(
  ws: W[],
  ms: number,
): Promise<W | null> =>
  new Promise((resolve) => {
    let pending = ws.length
    for (const w of ws) void w.waitIdle(ms).then((idle) => (idle ? resolve(w) : --pending === 0 && resolve(null)))
  })

const str = (args: Args | null | undefined, key: string): string => {
  const v = args?.[key]
  if (typeof v !== "string") throw new Error(`missing \`${key}\``)
  return v
}

const json = (v: unknown) => JSON.stringify(v)

/** Which coordinator owns these tools: the global one, or a conversation's sub-coordinator in its worktree. */
export type Scope = {
  id: string
  threadId: string | null
  workdir?: string
  /** Commit the worktree branched from; the security review diffs against it. */ base?: string
  /** Branch the PR targets, when it is not origin's default branch. */ prBase?: string
  /** Default decision context, e.g. the repo folder name. */ label?: string
  /** Repo folder id; its lessons file is read at start and appended by report_up. */ folderId?: string
  /** The repo's registered main checkout; merge_pr pulls it after a merge. */ repo?: string
  /** After merge_pr merged (rule R17). */ merged?: (r: MergeResult) => void
  /** A decision this scope opened (a Chief of Staff event session records it, so the answer comes back to it). */
  opened?: (approvalId: string) => void
  /** Sends a sub-coordinator's report_up to the human. */ report?: (r: Report) => void | Promise<void>
  /** A conversation exists and is not cleaned up; checks request_approval's reportThreadId. */ knownThread?: (
    threadId: string,
  ) => boolean
}

export const coordinatorTools = (f: Factory, scope: Scope = { id: "coordinator", threadId: null }): Tool<Args>[] => [
  spawnWorker(f, scope),
  fanoutTool(
    "fanout",
    `For a research, design-decision or find-optimizations request, ask Jev which workers fit, then start each selected worker (at most ${factoryConfig().fanout.max_workers}) in this conversation's worktree. Workers: ${fanoutCatalog()
      .map((e) => e.id)
      .join(
        ", ",
      )}. Each saves reports/<step>.md. Takes the exact user request, not worker names. Read every returned worker with wait=true before spawning a synthesis worker.`,
    (request) => fanout(f, scope, request),
  ),
  defineTool("next_step", {
    description:
      "Ask Jev (a fast decision model) whether more work is useful and which SDLC step runs next. Call it at the start and after every step. Pass the user's request, a short progress summary, and the last step's output.",
    parameters: obj({ request: { type: "string" }, progress: { type: "string" }, lastOutput: { type: "string" } }, [
      "request",
      "progress",
      "lastOutput",
    ]),
    handler: async (a: Args) => {
      const pending = pendingReview(f.securityReviews.values(), scope.id)
      if (pending)
        return json({
          step: "wait_security_review",
          securityReview: {
            id: pending.id,
            status: pending.status,
            workerId: pending.workerId ?? null,
          },
          note: "The automatic security review of the last implement step is still running. Wait for its current worker with read_worker wait=true, then call next_step again.",
        })
      if (f.sdlc.get(scope.id)?.contractState?.status === "running")
        return json({
          step: "wait_contract",
          note: "The independent evaluator is agreeing a check per acceptance criterion. Call next_step again in a moment; then ask for the plan approval.",
        })
      const ev = pendingEvaluation(f.evaluations.values(), scope.id)
      if (ev)
        return json({
          step: "wait_evaluation",
          evaluation: {
            id: ev.id,
            status: ev.status,
            round: ev.round,
            workerId: ev.workerId ?? null,
          },
          note: "The independent evaluator is checking the acceptance criteria (and fixing failed ones). Wait for its current worker with read_worker wait=true, then call next_step again.",
        })
      const cr = pendingCodeReview(f.codeReviews.values(), scope.id)
      if (cr)
        return json({
          step: "wait_code_review",
          codeReview: {
            id: cr.id,
            status: cr.status,
            lenses: cr.lenses,
            workerId: cr.workerId ?? null,
          },
          note: "The code review gate is running (Jev-picked lenses, synthesis, Jev-scored fixes). Wait for its current worker with read_worker wait=true, then call next_step again.",
        })
      const busy = sdlcBusy(f, scope.id)
      if (busy) return json({ step: "wait_gates", note: `${busy}. Call next_step again in a moment.` })
      const state = {
        request: str(a, "request"),
        progress: str(a, "progress"),
        lastOutput: str(a, "lastOutput"),
      }
      try {
        const d = await inRun(f, f.sdlc.get(scope.id), () => decideNext(state))
        if (scope.workdir) f.turn(scope.id).moreWork = d.moreWork
        // Tagged with the deciding coordinator, so each conversation's delivery card shows only its own steps.
        const entry = {
          ...d,
          request: state.request.slice(0, 200),
          at: Date.now(),
          scopeId: scope.id,
          threadId: scope.threadId,
        }
        f.publish("coordinator", "factory.step_decided", null, String(Date.now()), entry)
        return json({
          ...d,
          steps: selectableSteps().map(({ id, description }) => ({ id, description })),
        })
      } catch (e) {
        return json({
          error: e instanceof Error ? e.message : String(e),
          steps: selectableSteps(),
        })
      }
    },
  }),
  decisionTool(f, scope, "request_approval"),
  decisionTool(f, scope, "ask_user"),
  defineTool("list_workers", {
    description: "List all workers with status, model, pid and last message.",
    parameters: obj({}),
    handler: () => json(f.summaries()),
  }),
  defineTool("message_worker", {
    description: "Send a follow-up prompt to a worker.",
    parameters: obj({ id: { type: "string" }, prompt: { type: "string" } }, ["id", "prompt"]),
    handler: async (a: Args) => {
      await f.get(str(a, "id")).send(str(a, "prompt"))
      return json({ sent: true })
    },
  }),
  defineTool("read_worker", {
    description:
      "Read a worker's latest assistant message. With wait=true, wait (max timeout_s, default 300) until the worker is idle first. With `any` (worker ids, wait=true), wait until the FIRST of them is idle and read that one: use it for a batch of workers that work toward one target (for example N records), so you can check the target after each one and stop the rest when it is met.",
    parameters: obj(
      {
        id: { type: "string" },
        any: { type: "array", items: { type: "string" } },
        wait: { type: "boolean" },
        timeout_s: { type: "integer" },
      },
      [],
    ),
    handler: async (a: Args) => {
      const ms = ((a.timeout_s as number | undefined) ?? 300) * 1000
      const ids = Array.isArray(a.any) && a.any.length ? (a.any as string[]) : [str(a, "id")]
      // In a batch, a worker already read and still idle has nothing new: wait for the others.
      const all = ids.map((id) => f.get(id))
      const fresh = all.filter((x) => x.status === "running" || !x.collected)
      const ws = all.length > 1 && fresh.length ? fresh : all
      const first = a.wait === true ? await firstIdle(ws, ms) : null
      const w = first ?? ws.find((x) => x.status !== "running") ?? ws[0]!
      const idle = w.status !== "running" || first !== null
      if (idle) w.collected = true
      const review = [...f.securityReviews.values()].find((r) => r.implementWorkerId === w.id)
      return json({
        id: w.id,
        status: w.status,
        idle,
        lastMessage: w.lastMessage,
        ...(review ? { securityReview: review.status } : w.onDone ? { securityReview: "after_idle" } : {}),
      })
    },
  }),
  defineTool("stop_worker", {
    description: "Stop a worker and terminate its runtime process.",
    parameters: obj({ id: { type: "string" } }, ["id"]),
    handler: async (a: Args) => {
      await f.stop(str(a, "id"))
      return json({ stopped: true })
    },
  }),
  defineTool("show_worker_board", {
    description:
      "Show the human a live board of the worker fleet in the chat (counts, status, model, memory, context use). Use it instead of render_ui whenever the answer is the fleet's status. It takes no arguments and updates live.",
    parameters: obj({}),
    handler: (a: Args) => json(cardData(f, scope, "show_worker_board", a ?? {})),
  }),
  defineTool("show_decisions", {
    description:
      "Show every decision waiting for the human (approvals and questions from all conversations) as one card the human can answer in place. Use it when the human asks what needs them or several decisions are open.",
    parameters: obj({}),
    handler: (a: Args) => json(cardData(f, scope, "show_decisions", a ?? {})),
  }),
  defineTool("show_security_review", {
    description:
      "Show the security review of this conversation as a live card: status, each finding with severity and Jev's keep/discard verdict and reason, and the fix/verify progress. Use it when the human asks about security or when a review finishes, instead of listing findings in text.",
    parameters: obj({}),
    handler: (a: Args) => json(cardData(f, scope, "show_security_review", a ?? {})),
  }),
  defineTool("show_code_review", {
    description:
      "Show this conversation's latest code review as a live card: the Jev-picked reviewer lenses, every synthesized finding with severity, Jev's real/worth scores, and whether it was kept (fixed) or dropped. Use it when a code review finishes and when the human asks about the review.",
    parameters: obj({}),
    handler: (a: Args) => json(cardData(f, scope, "show_code_review", a ?? {})),
  }),
  defineTool("show_evaluation", {
    description:
      "Show this conversation's independent acceptance evaluation as a live card: status, round, evaluator model, each criterion's pass/fail verdict with the command it ran and its note, and the evaluator's notes. Use it when the evaluation finishes, before asking to ship, and when the human asks about the acceptance checks.",
    parameters: obj({}),
    handler: (a: Args) => json(cardData(f, scope, "show_evaluation", a ?? {})),
  }),
  defineTool("show_sdlc", {
    description:
      "Show this conversation's SDLC gates as a live card: risk tier, each gate (floor or Jev probability vs threshold, status), criteria proven, review findings kept, and what still blocks shipping. Use it after sdlc_plan, after implement, and before asking to ship.",
    parameters: obj({}),
    handler: (a: Args) => json(cardData(f, scope, "show_sdlc", a ?? {})),
  }),
  defineTool("show_delivery_run", {
    description:
      "Show this conversation's delivery run as a live card: branch, Jev's step decisions with confidence, and how much work is left (moreWork). Only in a conversation that runs the delivery loop (next_step); in a General chat use factory_status instead.",
    parameters: obj({}),
    handler: (a: Args) => json(cardData(f, scope, "show_delivery_run", a ?? {})),
  }),
  defineTool("show_diff_summary", {
    description:
      "Show the files changed in this conversation's worktree (against its base commit) as a card with +/- per file. Use it before asking for approval to ship, and when the human asks what changed.",
    parameters: obj({}),
    handler: (a: Args) => json(cardData(f, scope, "show_diff_summary", a ?? {})),
  }),
  defineTool("show_report_findings", {
    description:
      "Show a saved report's ranked findings (## 1. Title sections) as a card with a 'Start in Factory' button per finding. `path` is the report path, e.g. reports/synthesis.md. Use it to present a synthesis or optimization report instead of pasting it.",
    parameters: obj({ path: { type: "string", description: "Report path, e.g. reports/synthesis.md" } }, ["path"]),
    handler: (a: Args) => json(cardData(f, scope, "show_report_findings", a ?? {})),
  }),
  defineTool("render_ui", {
    description:
      "Show generative UI inline in the chat. `program` is an OpenUI Lang program (see the OpenUI Lang section of your instructions).",
    parameters: obj(
      {
        title: { type: "string" },
        program: { type: "string", description: "OpenUI Lang program." },
      },
      ["program"],
    ),
    handler: () => json({ rendered: true }),
  }),
  ...browserTools(f, scope),
  ...configTools(f, scope),
  defineTool("get_settings", {
    description: "Read the factory settings (the same document the UI edits) and the allowed values for each field.",
    parameters: obj({}),
    handler: async () => json(await f.settingsView()),
  }),
  defineTool("update_settings", {
    description: SETTINGS_TOOL_DOC,
    parameters: obj({ patch: { type: "object", description: "JSON merge patch over the settings document." } }, [
      "patch",
    ]),
    handler: async (a: Args) => {
      try {
        return json({ applied: true, settings: await f.updateSettings(a.patch) })
      } catch (e) {
        return json({ applied: false, error: e instanceof Error ? e.message : String(e) })
      }
    },
  }),
  ...(scope.workdir
    ? [
        reportUp(f, scope, scope.workdir),
        sdlcPlanTool(f, scope),
        sdlcStatusTool(f, scope),
        waiveGateTool(f, scope),
        mergePrTool(f, scope),
      ]
    : []),
  defineTool("extension_errors", {
    description:
      "Runtime errors that UI extensions threw in the browsers (per extension and UI). Call this a few seconds after installing or changing an extension, and fix any error with update_settings.",
    parameters: obj({}),
    handler: async () => {
      await Bun.sleep(2000)
      return json([...f.extensionErrors.values()])
    },
  }),
]

/** sdlc_plan: acceptance criteria plus Jev's plan-phase gate (design note). */
const sdlcPlanTool = (f: Factory, scope: Scope) =>
  defineTool("sdlc_plan", {
    description:
      "Call once before the plan approval (and again if the plan changes). Saves numbered, testable acceptance criteria to .factory/acceptance.md, reads the repo's CI checks, and asks Jev which plan-phase gates this change needs (design note). Returns the gates and the checks verify will run.",
    parameters: obj(
      {
        request: { type: "string", description: "The user's request, verbatim." },
        plan: { type: "string", description: "The plan in a few bullets." },
        criteria: {
          ...list,
          description:
            "2-8 testable acceptance criteria, each one observable with a command (e.g. 'GET /health on 18080 returns 200').",
        },
      },
      ["request", "plan", "criteria"],
    ),
    handler: async (a: Args) => {
      const criteria = Array.isArray(a.criteria) ? a.criteria.map(String).filter((c: string) => c.trim()) : []
      if (!criteria.length) return json({ error: "criteria must have at least one item" })
      const s = await planSdlc(f, scope, str(a, "request"), criteria, str(a, "plan"))
      return json({
        criteria: s.criteria.map((c, i) => `AC-${i + 1}: ${c}`),
        ...(s.contractState?.status === "running"
          ? {
              contract:
                "The independent evaluator is agreeing a check per criterion in the background (.factory/contract.md). The plan approval waits for it; meanwhile you may spawn step=plan for a design note.",
            }
          : {}),
        topology: s.topology ?? null,
        checks: s.checks,
        gates: s.gates,
        next: [
          s.topology?.kind === "flat"
            ? "Topology flat: use one direct implement worker and verify; design note skipped."
            : s.topology?.kind === "decoupled"
              ? "Topology decoupled: split independent subtasks across parallel implement workers on non-overlapping files, then verify."
              : null,
          s.gates.find((g) => g.id === "design")?.chosen
            ? "Design gate on: spawn step=plan to write .factory/design.md (decision, alternatives, rollback) before implement."
            : null,
          "Put the criteria in the plan approval summary (request_approval topic=plan).",
          "Implement and verify tasks get the criteria and gate rules appended by the factory.",
        ].filter(Boolean),
      })
    },
  })

/**
 * The upstream branch against the conversation's base. A branch is rebased once, at ship time, and only when its
 * changes conflict with upstream: an upstream that merely moved does not need a rebase (GitHub merges it).
 */
const upstreamOf = (scope: Scope, fetch: boolean) => {
  if (!scope.workdir || !scope.base) return null
  if (fetch) fetchOrigin(scope.workdir)
  return upstreamState(scope.workdir, scope.base, scope.prBase)
}

/** sdlc_status: tier, gates, what still blocks shipping, and the PR body to use. */
const sdlcStatusTool = (f: Factory, scope: Scope) =>
  defineTool("sdlc_status", {
    description:
      "The conversation's SDLC state: risk tier, each gate (chosen by Jev or a floor, with probability and status), and what still blocks shipping. With summary set, also writes .factory/pr.md (criteria with checks, tier, gates, evidence, rollback) for the finish worker's `gh pr create --body-file`.",
    parameters: obj({
      summary: {
        type: "string",
        description: "Optional PR summary in 1-3 sentences; writes .factory/pr.md.",
      },
    }),
    handler: async (a: Args) => {
      const s = f.sdlc.get(scope.id)
      const blockers = sdlcShipBlockers(f, scope)
      let prFile: string | null = null
      if (s && typeof a.summary === "string" && a.summary.trim() && scope.workdir) {
        prFile = path.join(scope.workdir, ".factory", "pr.md")
        const ev = lastEvaluation(f.evaluations.values(), scope.id)
        await Bun.write(
          prFile,
          prBody(
            s,
            scope.workdir,
            a.summary,
            ev && ev.verdicts.length ? evaluationMarkdown(ev) : undefined,
            scope.threadId,
          ),
        )
      }
      return json({
        tier: s?.risk ?? null,
        topology: s?.topology ?? null,
        gates: s?.gates ?? [],
        criteria: s?.criteria ?? [],
        scopeWarning: s?.scopeWarning ?? null,
        base: scope.base ?? null,
        upstream: upstreamOf(scope, false),
        blockers,
        readyToShip: blockers.length === 0,
        ...(prFile ? { prBody: prFile } : {}),
      })
    },
  })

/** waive_gate: waive only the chosen docs gate, using words quoted from the request. */
const waiveGateTool = (f: Factory, scope: Scope) =>
  defineTool("waive_gate", {
    description:
      'Waive the docs gate only. The reason must contain at least 3 words and be a literal substring of the current request, containing scope-limiting words (e.g. "only", "tests", "minimal").',
    parameters: obj(
      {
        gate: { type: "string", description: "Gate to waive; only docs is allowed." },
        reason: {
          type: "string",
          description: "Exact scope-limiting words quoted from the request.",
        },
      },
      ["gate", "reason"],
    ),
    handler: async (a: Args) => {
      const s = f.sdlc.get(scope.id)
      if (!s) return json({ error: "no SDLC plan: call sdlc_plan first" })
      const result = waiveGate(s, str(a, "gate"), str(a, "reason"))
      if ("error" in result) return json({ error: result.error })
      f.sdlc.set(scope.id, result.sdlc)
      f.publish(scope.id, "factory.sdlc", null, now(), result.sdlc)
      return json({ gate: str(a, "gate"), blockers: sdlcShipBlockers(f, scope) })
    },
  })

/** One doctor per broken skill set at a time; concurrent spawns share it. */
const healing = new Map<string, Promise<string>>()

export const doctorTask = (e: SkillPreflightError, healRoot: string) =>
  [
    `A factory worker for step ${e.step} did not start. Its skill preflight failed:`,
    ...e.failures.map((f) => `- skill ${f.name}: ${f.problem}. Folder: ${f.dir ?? "not found"}.`),
    `Diagnose the cause. Make each skill usable by a model-invoked worker without editing its source: copy the skill folder to ${healRoot}/<skill name>/ and apply the smallest fix there. Keep the skill's name, purpose and instructions. If a skill cannot be fixed (for example it does not exist upstream), do not create a copy; say why.`,
    "Do not edit any repository. End with one line per skill: healed or not healed, and why.",
  ].join("\n")

/**
 * Spawn a worker; when its skill preflight fails, start one skill-doctor worker, wait for it, and retry once.
 * The doctor writes fixed copies under the factory's heal folder, which the preflight prefers.
 */
export const spawnHealing = async (
  f: Factory,
  scope: Scope,
  spec: SpawnSpec,
  waitMs = 10 * 60_000,
): Promise<Worker> => {
  try {
    return await f.spawn(spec)
  } catch (e) {
    if (!(e instanceof SkillPreflightError)) throw e
    const key = e.failures
      .map((x) => x.name)
      .sort()
      .join(",")
    f.publish(scope.id, "factory.skill_preflight_failed", null, now(), {
      step: e.step,
      worker: spec.name,
      error: e.message,
    })
    if (!healing.has(key)) {
      const run = (async () => {
        const doctor = await f.spawn({
          name: `skill-doctor-${key.replaceAll(",", "-")}`.slice(0, 60),
          role: "worker",
          auth: spec.auth ?? "native",
          owner: scope.id,
          workdir: f.healRoot,
          task: doctorTask(e, f.healRoot),
        })
        await doctor.waitIdle(waitMs)
        return doctor.lastMessage ?? ""
      })().finally(() => healing.delete(key))
      healing.set(key, run)
    }
    const report = await healing.get(key)!
    try {
      const w = await f.spawn(spec)
      f.publish(scope.id, "factory.skill_healed", null, now(), { step: e.step, worker: w.id })
      return w
    } catch (again) {
      throw new Error(
        `${again instanceof Error ? again.message : String(again)} (skill-doctor: ${report.slice(0, 400)})`,
        { cause: again },
      )
    }
  }
}

/** Why no worker may start: a security review is unfinished in the same worktree. */
const spawnBlocked = (f: Factory, scope: Scope): string | null => {
  const workdir = scope.workdir ?? f.run?.worktree
  const r = workdir
    ? (reviewIn(f.securityReviews.values(), workdir) ??
      codeReviewIn(f.codeReviews.values(), workdir) ??
      evaluationIn(f.evaluations.values(), workdir))
    : undefined
  if (!r) return null
  const wait = r.workerId ? `wait for worker ${r.workerId} with read_worker wait=true` : "call next_step to wait for it"
  const what = r.id.startsWith("cr-")
    ? "code review"
    : r.id.startsWith("ev-")
      ? "independent evaluation"
      : "security review"
  return `${what} ${r.id} is ${r.status} in this worktree; ${wait}, then spawn again.`
}

const fanoutTool = (name: string, description: string, run: (request: string) => Promise<unknown>) =>
  defineTool<Args>(name, {
    description,
    parameters: obj({ request: { type: "string" } }, ["request"]),
    handler: async (a: unknown) => {
      try {
        if (
          typeof a !== "object" ||
          a === null ||
          !("request" in a) ||
          typeof a.request !== "string" ||
          !a.request.trim()
        )
          throw new Error(`${name} requires a nonempty request`)
        return json(await run(a.request))
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) })
      }
    },
  })

/** Start one worker per selected item in the conversation worktree; synthesis waits for all of them. */
export const fanout = async (
  f: Factory,
  scope: Scope,
  request: string,
  route: (request: string) => Promise<FanoutSelection> = routeFanout,
) => {
  if (!scope.workdir) throw new Error("Start a repo conversation first; research workers require its own worktree")
  const blocked = spawnBlocked(f, scope)
  if (blocked) throw new Error(blocked)
  const selection = await route(request)
  const decision = { ...selection, request, scopeId: scope.id, at: Date.now() }
  f.publish(scope.id, "factory.workflows_selected", null, now(), decision)
  const plans = selection.selected.map((id) => {
    const e = fanoutCatalog().find((x) => x.id === id)!
    return { step: e.step, report: e.step, kind: e.kind, task: e.task(request) }
  })
  const results = await Promise.allSettled(
    plans.map(({ step, task }) =>
      spawnHealing(f, scope, {
        name: step,
        role: "worker",
        auth: f.workers.get(scope.id)?.auth ?? "native",
        step,
        owner: scope.id,
        workdir: scope.workdir,
        task,
      }),
    ),
  )
  f.researchBatches.set(scope.id, {
    workers: results.flatMap((r, i) =>
      r.status === "fulfilled" ? [{ id: r.value.id, workflow: plans[i]!.report }] : [],
    ),
    errors: results.flatMap((r) =>
      r.status === "rejected" ? [r.reason instanceof Error ? r.reason.message : String(r.reason)] : [],
    ),
  })
  return {
    ...selection,
    workers: results.flatMap((r) => (r.status === "fulfilled" ? [r.value.summary()] : [])),
    kinds: [...new Set(plans.map((p) => p.kind))],
    reports: plans.map(({ report }) => `reports/${report}.md`),
    errors: results.flatMap((r, i) =>
      r.status === "rejected"
        ? [
            {
              workflow: selection.selected[i],
              error: r.reason instanceof Error ? r.reason.message : String(r.reason),
            },
          ]
        : [],
    ),
    next: selection.selected.length
      ? "Collect every selected worker. On errors, report a blocked or partial run, not success. Only then spawn step=synthesis with all report paths and the exact user request."
      : "Nothing matched. Use next_step for an SDLC request, or answer directly. Do not run synthesis.",
  }
}

const researchWorkerBlocked = (
  f: Factory,
  workdir: string,
  { id, workflow }: { id: string; workflow: string },
): string | null => {
  const worker = f.workers.get(id)
  if (!worker || worker.status !== "idle" || !worker.collected) return `Collect completed worker ${id} before synthesis`
  try {
    const report = statSync(path.join(workdir, "reports", `${workflow}.md`))
    return report.isFile() && report.size > 0 ? null : `Missing or empty ${workflow} report`
  } catch (e) {
    return `Cannot read ${workflow} report: ${e instanceof Error ? e.message : String(e)}`
  }
}

export const synthesisBlocked = (f: Factory, scope: Scope): string | null => {
  const workdir = scope.workdir
  const batch = f.researchBatches.get(scope.id)
  if (!workdir) return "Start a repo conversation before synthesis"
  if (!batch) return "Run fanout before synthesis"
  if (batch.errors.length) return `Research launch failed: ${batch.errors.join("; ")}`
  if (!batch.workers.length) return "No research workflows were selected"
  return batch.workers.map((worker) => researchWorkerBlocked(f, workdir, worker)).find(Boolean) ?? null
}

/** Fix-round limit of the conversation's delivery run (its pinned config). */
const runFixRounds = (f: Factory, scope: Scope) => maxFixRounds(pinnedConfig(f.root, f.sdlc.get(scope.id)?.configId))

/** The branch an accepted ship approval lets this conversation's finish worker push, or why there is none. */
export const shipGrant = (f: Factory, scope: Scope): ShipGrant | string => {
  if (!scope.workdir) return "step=finish runs only in a repo conversation"
  const branch = gitOr(scope.workdir, "--abbrev-ref", "HEAD")
  const accepted = f.approvals.acceptedShips(scope.id, branch)
  const limit = runFixRounds(f, scope)
  const open = accepted.find((g) => g.pushes <= limit)
  if (open) return open
  return accepted.length
    ? `Fix round limit reached for ${branch} (${limit} after the first push). report_up blocked, or ask for a new ship approval.`
    : `No accepted ship approval for branch ${branch}. Call request_approval with ship=true, end your turn, and spawn step=finish after the human picks the first option.`
}

/** Workers run in a worktree outside ~/projects, so they get their repo's part of FACTORY.md in the task. */
export const withHome = (task: string, scope: Pick<Scope, "folderId" | "label">): string => {
  const h = scope.folderId && scope.label ? homeFor(readHome(), scope.label) : ""
  return h ? `${task}\n\n${h}` : task
}

/** Start a worker; every step waits while a security review is unfinished in the same worktree. */
const spawnWorker = (f: Factory, scope: Scope) =>
  defineTool("spawn_worker", {
    description: "Start a new isolated worker agent (separate Copilot runtime process) and give it a task.",
    parameters: obj(
      {
        name: { type: "string", description: "Short worker name, e.g. 'api-designer'." },
        task: { type: "string", description: "Self-contained task for the worker." },
        model: {
          type: "string",
          description: "Optional model id. Omit it to let copilot-proxy-rs Jev routing pick the model for the task.",
        },
        step: {
          type: "string",
          enum: selectableSteps().map((x) => x.id),
          description:
            "SDLC step this worker performs. 'implement' loads ub-mode and the crapper/dryer/mutator tools; a security review runs automatically when it finishes.",
        },
        harness: {
          type: "string",
          enum: ["copilot", "claude", "pi"],
          description:
            "Agent harness. Omit it to let the factory pick: claude when the worker model is a Claude (Anthropic) model, else copilot. Strongly prefer claude for any Claude model. Use pi only for skills built for Pi. A step that needs one sets it itself.",
        },
        profiles: {
          type: "array",
          items: { type: "string" },
          description: "trx profiles composed into a claude or pi worker (see `trx list`).",
        },
      },
      ["name", "task"],
    ),
    handler: async (a: Args) => {
      // Allow finish workers to drain already-approved work under R30 human-attention backpressure.
      if (f.spawnHold && !(a.step === "finish" && isAttentionHold(f.spawnHold))) return json({ error: f.spawnHold })
      const blocked = spawnBlocked(f, scope) ?? (a.step === "synthesis" ? synthesisBlocked(f, scope) : null)
      if (blocked) return json({ error: blocked })
      const ship = a.step === "finish" ? shipGrant(f, scope) : null
      if (typeof ship === "string") return json({ error: ship })
      const scopeAuth = f.workers.get(scope.id)?.auth
      const auth = scopeAuth ?? "native"
      const dropped = profileDrops(f, scope.id, a.model)
      const w = await spawnHealing(f, scope, {
        name: str(a, "name"),
        role: "worker",
        auth,
        ...(typeof a.model === "string" && !dropped ? { model: a.model } : {}),
        task: `${withHome(sdlcTask(f, scope, a.step as string | undefined, str(a, "task")), scope)}${decisionsAddendum(
          scope.workdir,
          scope.workdir ? f.approvals.decisionEntries(scope.workdir) : [],
        )}`,
        ...(typeof a.step === "string" ? { step: a.step } : {}),
        ...(ship
          ? {
              permissions: finishPermissions(
                ship,
                (g) => f.approvals.setPushes(g),
                runFixRounds(f, scope),
                () => f.settings.workers.forceWithLease,
              ),
            }
          : {}),
        ...(!ship && (a.harness === "claude" || a.harness === "pi")
          ? {
              harness: {
                kind: a.harness,
                profiles: Array.isArray(a.profiles) ? a.profiles.map(String) : [],
              },
            }
          : {}),
        owner: scope.id,
        ...(scope.workdir ? { workdir: scope.workdir } : {}),
        // Review workers are spawned by the reviews directly, so a review fix never triggers another review.
        ...(a.step === "implement"
          ? { onDone: (done: { id: string }) => void afterImplement(f, scope, done.id, scopeAuth) }
          : a.step === "verify"
            ? { onDone: () => void afterVerify(f, scope) }
            : {}),
      })
      countWorker(f, scope.id)
      return json({
        ...w.summary(),
        ...(scope.workdir ? { worktree: scope.workdir } : { run: f.run }),
        ...(dropped ? { note: dropped } : {}),
      })
    },
  })

/** Under a model profile, a model the profile does not list is not used: the reason, or null to keep it. */
export const profileDrops = (f: Factory, scopeId: string, model: unknown): string | null => {
  const p = f.profileFor(scopeId)
  if (!p || typeof model !== "string") return null
  const allowed = new Set([...p.workers, p.small_model, p.claude_worker])
  return allowed.has(model)
    ? null
    : `model ${model} is not in this conversation's model profile ${f.profileName(scopeId)}; the profile chose the model (allowed: ${[...allowed].join(", ")})`
}

/** request_approval and ask_user: open a decision card for the human. */
const decisionTool = (f: Factory, scope: Scope, name: "request_approval" | "ask_user") => {
  // Only the global coordinator's approvals answer a report and relay the answer.
  const relays = name === "request_approval" && !scope.workdir
  // Only a sub-coordinator asks to ship its own branch.
  const ships = name === "request_approval" && !!scope.workdir
  return defineTool(name, {
    description:
      name === "request_approval"
        ? "Ask the human to approve before you continue (plans before implement, review findings before applying them). Every UI alerts the human at once with a decision card and a deep link. After calling it, end your turn with one short line. The answer comes back as an [approval ID answered] message. Never ask for approval with buttons or text alone."
        : "Ask the human a question you cannot answer from the code or docs (missing context, a choice between designs). Every UI alerts the human at once with a question card and a deep link. Give likely answers as options; the human may also type a free answer. After calling it, end your turn with one short line. The answer comes back as a [question ID answered] message.",
    parameters: obj(
      {
        title: { type: "string", description: "The decision or question in one short line." },
        summary: {
          type: "string",
          description:
            "Markdown the human reads before deciding: context in 1-3 bullets, the items to decide on, and what each option does next. Short.",
        },
        options: {
          type: "array",
          items: { type: "string" },
          description: "2-4 short choices; the first is your recommendation.",
        },
        optionDetails: {
          type: "array",
          items: { type: "string" },
          description: "Optional, one per option: what happens next if the human picks it, in under 12 words.",
        },
        context: {
          type: "string",
          description: "Who asks and about what, e.g. 'coordinator · review of b39040eb'.",
        },
        topic: {
          type: "string",
          enum: ["plan", "findings", "other"],
          description:
            "plan: approve a plan before implement. findings: apply review findings. other: anything else. A ship request is always topic ship.",
        },
        attentionKind: {
          type: "string",
          enum: [...ATTENTION_KINDS],
          description:
            "Optional human attention bucket: ops (host/auth/tooling setup), taste (design/plan/findings preference), or accountability (ship/merge/cost/irreversible sign-off).",
        },
        escalationClass: {
          type: "string",
          enum: [...ESCALATION_CLASSES],
          description:
            "Required for non-ship escalations unless the coordinator has verified a request_approval plan. Must be one of: credentials, spend, live_infra, irreversible, product_decision, explicit_signoff.",
        },
        ...(ships
          ? {
              ship: {
                type: "boolean",
                description:
                  "Ask to push this worktree's branch and open a PR. The first option means ship; when the human picks it, spawn_worker step=finish may push. Ask only after verify passed and the security review finished.",
              },
            }
          : {}),
        ...(relays
          ? {
              reportThreadId: {
                type: "string",
                description:
                  "On a [report from ...] turn: the reporting conversation's id. The answer then comes back with a reminder to relay it there.",
              },
            }
          : {}),
      },
      ["title", "summary", "options"],
    ),
    handler: async (a: Args) => {
      const reportThreadId = relays && typeof a.reportThreadId === "string" ? a.reportThreadId : undefined
      if (reportThreadId !== undefined && !scope.knownThread?.(reportThreadId))
        return json({
          error: `unknown or cleaned-up conversation ${JSON.stringify(reportThreadId)}; use an id from list_conversations`,
        })
      // One open decision per conversation: a second card on the same blocker gets conflicting answers.
      const open =
        reportThreadId !== undefined &&
        f.approvals.pending?.().find((x) => x.threadId === reportThreadId || x.reportThreadId === reportThreadId)
      if (open)
        return json({
          error: `conversation ${reportThreadId} already waits on the human's decision ${open.id} ("${open.title}"). Do not open another; its answer reaches that conversation. Add context with message_conversation, or end your turn.`,
        })
      const shipBranch = ships && a.ship === true ? gitOr(scope.workdir!, "--abbrev-ref", "HEAD") : null
      if (shipBranch !== null && !shipBranch.startsWith("factory/"))
        return json({ error: `Only factory/* branches ship; this worktree is on ${shipBranch}` })
      const plan = ships && a.topic === "plan" && !shipBranch ? planApprovalCheck(f, scope.id) : null
      if (plan?.wait) return json({ error: `Not ready for the plan approval: ${plan.wait}` })
      const topic = shipBranch ? "ship" : a.topic === "plan" || a.topic === "findings" ? a.topic : "other"
      const scorer = (f as { escalationScorer?: EscalationScorer }).escalationScorer
      const gate = await checkEscalation(
        {
          title: str(a, "title"),
          summary: str(a, "summary"),
          escalationClass: a.escalationClass,
          topic,
          ship: shipBranch !== null,
          verifiedPlanApproval: plan !== null,
        },
        factoryConfig(),
        scorer,
      )
      if (!gate.ok) {
        f.publish?.(scope.id, "factory.escalation_rejected", null, now(), {
          tool: name,
          threadId: scope.threadId ?? f.currentThread,
          title: str(a, "title"),
          escalationClass: gate.escalationClass,
          probability: gate.probability,
          reason: gate.error,
        })
        return json({ error: gate.error })
      }
      // The independent evaluation runs before the final security review, so security sees the evaluator's fixes.
      const evaluation = shipBranch !== null ? startEvaluation(f, scope) : null
      if (evaluation) return json({ error: `Not ready to ship yet: ${evaluation}` })
      const security = shipBranch !== null ? startFinalSecurity(f, scope) : null
      if (security) return json({ error: `Not ready to ship yet: ${security}` })
      const up = shipBranch !== null ? upstreamOf(scope, true) : null
      const blockers = [
        ...(shipBranch !== null ? sdlcShipBlockers(f, scope) : []),
        ...(up?.conflicts
          ? [
              `the branch conflicts with upstream ${up.upstream} (${up.behind} commits past the base): rebase onto exactly ${up.upstream} once, resolve the conflicts, verify, then ask again`,
            ]
          : []),
      ]
      if (blockers.length)
        return json({
          error: `Not ready to ship:\n- ${blockers.join("\n- ")}\nFix these (sdlc_status shows the gates), then ask again.`,
        })
      let mergeRiskSummary = ""
      // The merge-risk vector wants a human: no goal policy may answer this ship card for them.
      let needsHuman = false
      if (shipBranch !== null) {
        const s = f.sdlc.get(scope.id)
        const cfg = factoryConfig()
        if (s && cfg.merge_risk.enabled) {
          const files = scope.base ? diffFiles(scope.workdir!, scope.base) : []
          const headSha = gitOr(scope.workdir!, "rev-parse", "HEAD")
          const evidencePath = artifact(scope.workdir!, "evidence.md")
          const evidenceText = existsSync(evidencePath) ? readFileSync(evidencePath, "utf8") : null
          const designPath = artifact(scope.workdir!, "design.md")
          const designText = existsSync(designPath) ? readFileSync(designPath, "utf8") : null
          const designRollback = designText?.match(/#+\s*Rollback\s*\n([\s\S]*?)(\n#|$)/i)?.[1]?.trim() ?? null
          let diffExcerpt = ""
          if (scope.base) {
            try {
              diffExcerpt = execFileSync("git", ["-C", scope.workdir!, "diff", `${scope.base}..HEAD`], {
                encoding: "utf8",
                maxBuffer: 2 << 20,
              }).slice(0, 4000)
            } catch {}
          }
          const assessment = await Effect.runPromise(
            assessMergeRisk(
              {
                request: s.request,
                criteria: s.criteria,
                files,
                risk: s.risk,
                scopeWarning: s.scopeWarning,
                unprovenCriteria: unprovenCriteria(s.criteria, evidenceText),
                evaluation: lastEvaluation(f.evaluations.values(), scope.id),
                designRollback,
                diffExcerpt,
                headSha,
              },
              cfg,
            ),
          )
          f.sdlc.set(scope.id, { ...s, mergeRisk: assessment })
          if (assessment.deriskAction && !s.deriskRequestedAt) {
            f.sdlc.set(scope.id, { ...s, mergeRisk: assessment, deriskRequestedAt: Date.now() })
            return json({
              error: `Pre-ship de-risk required before shipping:\n${assessment.deriskAction}\nAddress this once, re-verify, then ask to ship again.`,
            })
          }
          mergeRiskSummary = `**Merge-risk vector:**\n${mergeRiskMarkdown(assessment)}`
          needsHuman = cfg.merge_risk.gate_r3 && !assessment.autoMergeAllowed
        }
      }
      const item = f.approvals.open({
        kind: name === "ask_user" ? "question" : "approval",
        threadId: scope.threadId ?? f.currentThread,
        title: str(a, "title"),
        summary: [
          str(a, "summary"),
          plan?.notes.length ? `**Untestable criteria (independent evaluator):**\n- ${plan.notes.join("\n- ")}` : "",
          mergeRiskSummary,
          shipBranch !== null ? screenshotsMarkdown(scope.workdir!) : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
        options:
          Array.isArray(a.options) && a.options.length
            ? a.options.map(String)
            : name === "ask_user"
              ? []
              : ["Approve", "Reject"],
        context: typeof a.context === "string" ? a.context : (scope.label ?? "coordinator"),
        ...(Array.isArray(a.optionDetails) ? { optionDetails: a.optionDetails.map(String) } : {}),
        ...(reportThreadId !== undefined ? { reportThreadId } : {}),
        ...(typeof a.attentionKind === "string" && (ATTENTION_KINDS as readonly string[]).includes(a.attentionKind)
          ? { attentionKind: a.attentionKind as AttentionKind }
          : {}),
        topic,
        escalationClass: gate.escalationClass,
        ...(needsHuman ? { humanOnly: true } : {}),
      })
      if (shipBranch) f.approvals.addShip(item.id, scope.id, shipBranch)
      scope.opened?.(item.id)
      f.publish("coordinator", "factory.approval_requested", null, String(Date.now()), item)
      return json({
        id: item.id,
        status: "pending",
        note: "Shown to the human. End your turn now.",
      })
    },
  })
}

/** Read the factory config; propose a change to it or to a prompt. Only the human's answer applies a proposal. */
const configTools = (f: Factory, scope: Scope): Tool<Args>[] => [
  defineTool("get_factory_config", {
    description:
      "Read the factory config: every key with its value, source (default, file, override) and reload rule (live: next use; run: a delivery run keeps the value it started with), the prompt names, and load errors.",
    parameters: obj({}),
    handler: async () => json(factoryConfigView()),
  }),
  defineTool("propose_config_change", {
    description:
      "Propose a change to one factory config key (key + value) or to one prompt's full text (prompt + text). You cannot apply it: it opens a decision, and only the human's Apply writes it. Use it when the human asks to change factory behavior, thresholds, models or prompt wording. Keep every {{placeholder}} the prompt uses. End your turn after calling it.",
    parameters: obj(
      {
        key: {
          type: "string",
          description: "Config key from get_factory_config, e.g. review.lens_threshold.",
        },
        value: {
          description: "New value, same type as the current one (number, string, boolean, or list of strings).",
        },
        prompt: {
          type: "string",
          description: "Prompt name from get_factory_config, e.g. jev/lens.",
        },
        text: { type: "string", description: "The prompt's complete new text." },
        reason: { type: "string", description: "Why, in one or two sentences, for the human." },
      },
      ["reason"],
    ),
    handler: async (a: Args) => {
      try {
        const reason = str(a, "reason")
        const p: Proposal =
          typeof a.prompt === "string"
            ? { kind: "prompt", name: a.prompt, text: str(a, "text"), reason }
            : { kind: "config", key: str(a, "key"), value: a.value as Scalar, reason }
        checkProposal(p)
        // Prompt proposals: replay recorded decisions with the current and the new text (bounded; never blocks).
        const evaluation =
          p.kind === "prompt"
            ? await evaluatePrompt(f.root, f.approvals.list(), p.name, promptFile(p.name).body, p.text)
            : undefined
        const item = f.approvals.open({
          kind: "approval",
          threadId: scope.threadId ?? f.currentThread,
          ...describeProposal(p, evaluation),
          options: [APPLY, REJECT],
          optionDetails: ["Write the change now", "Keep the current value"],
          context: scope.label ?? "coordinator",
          topic: "other",
        })
        saveProposal(f.root, item.id, p)
        f.publish("coordinator", "factory.approval_requested", null, String(Date.now()), item)
        return json({
          id: item.id,
          status: "pending",
          note: "Shown to the human. End your turn now.",
        })
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) })
      }
    },
  }),
]

/** Config values, prompt names and errors: what the UI and get_factory_config show. */
export const factoryConfigView = () => {
  const store = configStore()
  return {
    path: store.user,
    error: store.error,
    values: store.values(),
    prompts: promptNames(),
    promptErrors: Object.fromEntries(promptErrors),
    /** Your prompt copies made from an older shipped version: compare them with the new default. */
    stalePrompts: stalePrompts(),
  }
}

/**
 * Point the human at things in the UI. Each tool publishes a feed event every open UI applies, so it works with any
 * frontend (or none: the call still succeeds). They do not wait for the human.
 */
const browserTools = (f: Factory, scope: Scope): Tool<Args>[] => [
  defineTool("focus_agent", {
    description:
      "Show one agent (coordinator or worker id) in the human's Inbox. Use it when you point the human at a worker.",
    parameters: obj({ id: { type: "string", description: "Agent id, e.g. w-1a2b3c4d or coordinator." } }, ["id"]),
    handler: async (a: Args) => {
      const id = str(a, "id")
      if (!f.workers.has(id)) return json({ error: `unknown agent ${id}; use an id from list_workers` })
      await f.updateSettings({ focus: id })
      return json({ shown: id })
    },
  }),
  defineTool("open_report", {
    description:
      "Open a saved report (e.g. reports/synthesis.md) in the human's report viewer. A relative path is read in this conversation's worktree.",
    parameters: obj(
      {
        path: {
          type: "string",
          description: "reports/<name>.md, or an absolute path ending in .md",
        },
      },
      ["path"],
    ),
    handler: (a: Args) => {
      const p = str(a, "path")
      if (!/^(?:\/[^\s`'"]+\/)?reports\/[\w.-]+\.mdx?$/.test(p))
        return json({ error: "path must look like reports/<name>.md" })
      f.publish(scope.id, "factory.ui_open_report", null, now(), {
        path: p,
        agent: scope.id,
        threadId: scope.threadId,
      })
      return json({ opened: p })
    },
  }),
  defineTool("confirm_action", {
    description:
      "Ask the human for a quick yes/no before a destructive step they did not ask for in this turn (stopping several workers, abandoning a branch). Shown as a decision card with Confirm and Cancel. End your turn after calling it; the answer comes back as an [approval ID answered] message: Confirm means go on, Cancel means do not.",
    parameters: obj(
      {
        title: { type: "string", description: "The step, in one short line." },
        detail: { type: "string", description: "What it does and what cannot be undone." },
        confirmLabel: { type: "string", description: "Label of the yes option. Default Confirm." },
      },
      ["title"],
    ),
    handler: (a: Args) => {
      const confirm = typeof a.confirmLabel === "string" && a.confirmLabel.trim() ? a.confirmLabel.trim() : "Confirm"
      const item = f.approvals.open({
        kind: "approval",
        threadId: scope.threadId ?? f.currentThread,
        title: str(a, "title"),
        summary: typeof a.detail === "string" ? a.detail : "",
        options: [confirm, "Cancel"],
        context: scope.label ?? "coordinator",
        topic: "other",
        humanOnly: true,
      })
      f.publish("coordinator", "factory.approval_requested", null, now(), item)
      return json({
        id: item.id,
        status: "pending",
        note: "Shown to the human. End your turn now.",
      })
    },
  }),
]

const list = { type: "array", items: { type: "string" } }

/** Sub-coordinator tool: report a finished or blocked delivery loop up to the human. */
const reportUp = (f: Factory, scope: Scope, workdir: string) =>
  defineTool("report_up", {
    description:
      "Report your delivery loop to the human through the global coordinator when it is done, blocked, or needs a decision. Call it once per outcome, then end your turn.",
    parameters: obj(
      {
        status: { type: "string", enum: ["done", "blocked", "needs-decision"] },
        summary: {
          type: "string",
          description: "What changed or what blocks you, in 1-3 sentences.",
        },
        checks: {
          type: "array",
          items: obj({ name: { type: "string" }, result: { type: "string" }, evidence: { type: "string" } }, [
            "name",
            "result",
            "evidence",
          ]),
        },
        gaps: { ...list, description: "What is not done or not proven." },
        nextSteps: {
          ...list,
          description: "Options for the human; the first is your recommendation.",
        },
        lessons: {
          ...list,
          description:
            "0-3 short lessons about this repo for the next conversation (a check that failed in CI, a tool quirk, a convention). Saved per repo.",
        },
        factoryDefect: {
          type: "string",
          description:
            "Only when a defect in the software factory itself (its tools, gates, workers or prompts; not this repo) stops your work: what it is and how you saw it. A goal then asks the human to open a goal that fixes the factory.",
        },
      },
      ["status", "summary"],
    ),
    handler: async (a: Args) => {
      let input: ReportInput
      try {
        input = parseReport(a)
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) })
      }
      const brief = input.status === "done" ? briefProblem(workdir) : null
      if (brief)
        return json({
          error: `Not sent: ${brief}. Fix the brief (or spawn a synthesis worker to fix it), then call report_up again.`,
        })
      const r: Report = {
        ...input,
        branch: gitOr(workdir, "--abbrev-ref", "HEAD"),
        commit: gitOr(workdir, "HEAD"),
      }
      const turn = f.turn(scope.id)
      const key = `${turn.start}|${r.commit}|${r.status}`
      if (f.lastReports.get(scope.id) === key)
        return json({
          sent: false,
          note: "This report was already sent this turn for this commit and status. End your turn.",
        })
      try {
        await scope.report?.(r)
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) })
      }
      turn.reported = true
      f.lastReports.set(scope.id, key)
      if (scope.folderId) {
        const reportedLessons = Array.isArray(a.lessons) ? a.lessons.map(String).slice(0, 3) : []
        if (reportedLessons.length)
          recordLessons(f.root, scope.folderId, reportedLessons, {
            source: "report_up",
            verified: false,
            runId: scope.threadId ?? scope.id,
          })
        if (r.status === "done") recordLessonRunSuccess(f.root, scope.folderId, reportedLessons)
      }
      f.publish(scope.id, "factory.report_up", null, now(), {
        threadId: scope.threadId,
        report: r,
      })
      return json({ sent: true, note: "The human decides the next step. End your turn now." })
    },
  })

/** merge_pr (rule R3): the code checks every merge condition; the shell never merges. */
const mergePrTool = (f: Factory, scope: Scope) =>
  defineTool("merge_pr", {
    description:
      "Squash-merge this conversation's PR (rule R3), then pull the repo's main checkout. Code checks every condition: rule on, factory/* branch, accepted ship approval, PR open, not a draft, no change request, no conflict, every check green. Call it when the finish worker reports green. It returns merged=true, or the reason it did not merge.",
    parameters: obj({}),
    handler: async (_a: Args) => {
      const branch = gitOr(scope.workdir!, "--abbrev-ref", "HEAD")
      const repo = scope.repo
      const hold = repo ? mergeHold(f.repoGates.get(repo), scope.threadId) : null
      if (hold && scope.threadId) f.repoGates.wait(repo!, scope.threadId)
      // R17: take the repo's merge slot before the first await, so two merges never run at once.
      if (!hold && repo && scope.threadId)
        f.repoGates.set(repo, {
          ...f.repoGates.get(repo),
          merging: { threadId: scope.threadId, at: Date.now() },
        })
      let r: MergeResult
      try {
        const acceptedShips = f.approvals.acceptedShips(scope.id, branch)
        const risk = f.sdlc.get(scope.id)?.mergeRisk ?? null
        const latestGrant = acceptedShips.at(-1)
        const latestApproval = latestGrant ? f.approvals.get(latestGrant.id) : undefined
        const pendingShip = f.approvals
          .pending()
          .some((a) => a.topic === "ship" && f.approvals.shipScope(a.id) === scope.id)
        const humanShipApproved =
          !pendingShip && !!risk?.assessed && humanShipApprovalIsCurrent(latestApproval, risk.evaluatedAt)
        r = hold
          ? { merged: false, reason: hold }
          : repo
            ? await mergePr({
                worktree: scope.workdir!,
                repo,
                branch,
                shipGranted: acceptedShips.length > 0,
                humanShipApproved,
                mergeRisk: risk,
              })
            : { merged: false, reason: "this conversation has no registered repo folder" }
      } finally {
        if (!hold && repo) {
          const { merging: _done, ...rest } = f.repoGates.get(repo)
          f.repoGates.set(repo, rest)
        }
      }
      const e = ledgerOf(f.root).add({
        rule: "R3",
        threadId: scope.threadId,
        action: `merge ${branch}`,
        result: r.merged ? "done" : "refused",
        detail: [r.pr, r.reason, r.pull].filter(Boolean).join("; "),
      })
      f.publish("coordinator", "factory.cos_action", null, now(), e)
      if (r.merged && scope.repo) scope.merged?.(r)
      return json(r)
    },
  })

/** `git rev-parse` in the worktree, or "unknown" when git fails. */
const gitOr = (workdir: string, ...args: string[]): string => {
  try {
    return execFileSync("git", ["-C", workdir, "rev-parse", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {
    return "unknown"
  }
}

/** The sub-coordinator task optimize_repo sends: fan out, then fan in. */
export const optimizeRepoTask = (request: string) =>
  `Optimize: ${request.replace(/\s+/g, " ").trim()}\n\nUser request (exact): ${JSON.stringify(request)}\n\nCall fanout with this exact request. Do not analyze the repo yourself. Collect every worker, spawn step=synthesis with all report paths, and report_up with the ranked result and reports/synthesis.md.`

/** Epic DAG bridge provided by main.ts to the global coordinator. */
export type EpicBridge = {
  create: (input: { title: string; folderId: string; nodes: TaskNodeInput[]; maxParallel?: number }) => unknown
  revise: (id: string, patch: { title?: string; nodes?: TaskNodeInput[]; maxParallel?: number }) => unknown
  requestApproval: (id: string) => unknown
  status: (id?: string) => unknown
}

/** What the global coordinator can do with conversations; main.ts implements it. */
export type Conversations = {
  list: () => unknown
  folders: () => unknown
  /** `fresh`: a new conversation even when one in the folder has the same task (optimize_repo; skips R26). */
  start: (folder: string, task: string, fresh?: boolean, profile?: string) => Promise<unknown>
  message: (threadId: string, text: string) => Promise<void>
  read: (threadId: string, wait: boolean) => Promise<unknown>
  /** Compact live snapshot of every conversation, worker and pending decision. */
  status: () => unknown
  epics?: EpicBridge
}

/** Tools only the global coordinator gets: manage repo conversations and their sub-coordinators. */
export const globalTools = (c: Conversations): Tool<Args>[] => [
  defineTool("factory_status", {
    description:
      "The whole factory right now, as live state: every repo conversation (status running|idle|error|stopped|merged, branch, workers, last message, pending decisions), every General chat, and what needs attention. Call it before you answer about other conversations or decide to wait; it is fresh every time, unlike your memory.",
    parameters: obj({}),
    handler: () => json(c.status()),
  }),
  defineTool("list_conversations", {
    description:
      "List folders and every conversation with its folder, worktree, sub-coordinator status, and pending decision count.",
    parameters: obj({}),
    handler: () => json({ folders: c.folders(), conversations: c.list() }),
  }),
  defineTool("start_conversation", {
    description:
      "Open a new conversation in a repo folder and give its sub-coordinator a task. It gets its own git worktree and branch.",
    parameters: obj(
      {
        folder: {
          type: "string",
          description:
            "Folder id from list_conversations, or an absolute path inside a git repo (adds the repo as a folder).",
        },
        task: { type: "string", description: "Self-contained task for the sub-coordinator." },
        profile: {
          type: "string",
          description:
            "Optional model profile from [profiles] in the factory config (e.g. budget: low-cost worker models, frontier reviewers). Omit for the default models.",
        },
      },
      ["folder", "task"],
    ),
    handler: async (a: Args) =>
      json(
        await c.start(
          str(a, "folder"),
          str(a, "task"),
          undefined,
          typeof a.profile === "string" && a.profile.trim() ? a.profile.trim() : undefined,
        ),
      ),
  }),
  defineTool("optimize_repo", {
    description:
      "Find and rank optimizations in a repo. Always starts a NEW conversation in that folder whose sub-coordinator fans out the `trx guide --optimize` skills (fanout) and fans in with a synthesis. Use it for every optimization request, even one asked before; never answer from an earlier conversation.",
    parameters: obj(
      {
        folder: {
          type: "string",
          description: "Folder id from list_conversations, or an absolute repo path.",
        },
        request: { type: "string", description: "The user's exact request." },
      },
      ["folder", "request"],
    ),
    handler: async (a: Args) => json(await c.start(str(a, "folder"), optimizeRepoTask(str(a, "request")), true)),
  }),
  defineTool("message_conversation", {
    description:
      "Send instructions to a conversation's sub-coordinator. It is saved in that conversation, so the human sees it.",
    parameters: obj({ threadId: { type: "string" }, text: { type: "string" } }, ["threadId", "text"]),
    handler: async (a: Args) => {
      await c.message(str(a, "threadId"), str(a, "text"))
      return json({ sent: true })
    },
  }),
  defineTool("read_conversation", {
    description:
      "Read a conversation's sub-coordinator status and last message. wait=true waits (max 5 min) until it is idle.",
    parameters: obj({ threadId: { type: "string" }, wait: { type: "boolean" } }, ["threadId"]),
    handler: async (a: Args) => json(await c.read(str(a, "threadId"), a.wait === true)),
  }),
  ...(c.epics
    ? [
        defineTool("create_epic", {
          description:
            "Create a version-pinned Task-DAG epic of small PR-sized tasks for a repo folder. Validates the DAG (no cycles, valid dependencies) and computes its planHash.",
          parameters: obj(
            {
              title: { type: "string", description: "Short epic title." },
              folderId: { type: "string", description: "Repo folder id from list_conversations." },
              maxParallel: { type: "number", description: "Optional max concurrent task PRs (default from config)." },
              nodes: {
                type: "array",
                description: "DAG task nodes: { id, title, prompt, dependsOn?, baseBranch? }.",
                items: { type: "object" },
              },
            },
            ["title", "folderId", "nodes"],
          ),
          handler: (a: Args) => {
            try {
              return json(
                c.epics!.create({
                  title: str(a, "title"),
                  folderId: str(a, "folderId"),
                  nodes: (Array.isArray(a.nodes) ? a.nodes : []) as TaskNodeInput[],
                  ...(typeof a.maxParallel === "number" ? { maxParallel: a.maxParallel } : {}),
                }),
              )
            } catch (e) {
              return json({ error: e instanceof Error ? e.message : String(e) })
            }
          },
        }),
        defineTool("revise_epic", {
          description:
            "Revise an epic's title, maxParallel, or task DAG. Any plan change increments planVersion, recomputes planHash, and invalidates prior approval.",
          parameters: obj(
            {
              id: { type: "string", description: "Epic id." },
              title: { type: "string" },
              maxParallel: { type: "number" },
              nodes: { type: "array", items: { type: "object" } },
            },
            ["id"],
          ),
          handler: (a: Args) => {
            try {
              return json(
                c.epics!.revise(str(a, "id"), {
                  ...(typeof a.title === "string" ? { title: a.title } : {}),
                  ...(typeof a.maxParallel === "number" ? { maxParallel: a.maxParallel } : {}),
                  ...(Array.isArray(a.nodes) ? { nodes: a.nodes as TaskNodeInput[] } : {}),
                }),
              )
            } catch (e) {
              return json({ error: e instanceof Error ? e.message : String(e) })
            }
          },
        }),
        defineTool("request_epic_approval", {
          description:
            "Open a version-pinned human approval card for an epic's current planHash. Editing the epic later invalidates this card.",
          parameters: obj({ id: { type: "string", description: "Epic id." } }, ["id"]),
          handler: (a: Args) => {
            try {
              return json(c.epics!.requestApproval(str(a, "id")))
            } catch (e) {
              return json({ error: e instanceof Error ? e.message : String(e) })
            }
          },
        }),
        defineTool("epic_status", {
          description: "Inspect one epic by id or list all epics with their DAG node statuses and plan hashes.",
          parameters: obj({ id: { type: "string", description: "Optional epic id; omit to list all." } }),
          handler: (a: Args) => json(c.epics!.status(typeof a.id === "string" ? a.id : undefined)),
        }),
      ]
    : []),
]

/** The checked-out branch of a worktree, or null when git cannot tell. */
const currentBranch = (wt: string): string | null => {
  try {
    return (
      execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: wt,
        encoding: "utf8",
      }).trim() || null
    )
  } catch {
    return null
  }
}

/** Jev decisions made by one coordinator. Untagged (older) decisions belong to the Factory desk ("coordinator"). */
export const ownDecisions = (all: readonly unknown[], scopeId: string): unknown[] =>
  all.filter((d) => ((d as { scopeId?: unknown }).scopeId ?? "coordinator") === scopeId)

/**
 * The data of one card (show_* tool), for a coordinator's scope. The tool returns it, and GET /api/cards returns
 * its view (shared/cardviews.ts) so a card in an OpenUI-only UI refreshes live.
 */
export const cardData = (f: Factory, scope: Scope, name: string, a: Record<string, unknown>): unknown => {
  switch (name) {
    case "show_worker_board":
      return { workers: f.summaries(), at: Date.now() }
    case "show_decisions":
      return {
        pending: f.approvals
          .list()
          .filter((x) => x.status === "pending")
          .map((x) => ({
            id: x.id,
            title: x.title,
            kind: x.kind ?? "approval",
            context: x.context ?? "coordinator",
            options: x.options,
          })),
      }
    case "show_security_review": {
      const r = [...f.securityReviews.values()]
        .filter((x) => x.scopeId === scope.id || (scope.threadId !== null && x.threadId === scope.threadId))
        .at(-1)
      if (!r) return { reviewId: null, note: "No security review yet." }
      const findings = r.findings.map((x) => ({
        title: x.title,
        severity: x.severity,
        file: x.file,
        verdict: x.verdict ?? "",
        reason: x.reason ?? "",
      }))
      return {
        reviewId: r.id,
        status: r.status,
        model: r.model,
        ...(r.error ? { error: r.error } : {}),
        findings,
      }
    }
    case "show_code_review": {
      const r = [...f.codeReviews.values()].filter((x) => x.scopeId === scope.id).at(-1)
      if (!r) return { note: "No code review yet." }
      return {
        reviewId: r.id,
        status: r.status,
        lenses: r.lenses,
        lensProbabilities: r.lensProbabilities,
        findings: r.findings,
        ...(r.error ? { error: r.error } : {}),
      }
    }
    case "show_evaluation": {
      const e = lastEvaluation(f.evaluations.values(), scope.id)
      if (!e) return { note: "No acceptance evaluation yet." }
      return {
        evaluationId: e.id,
        status: e.status,
        round: e.round,
        model: e.model,
        verdicts: e.verdicts.map((v) => ({
          id: v.id,
          verdict: v.verdict,
          command: v.command,
          note: v.note,
        })),
        notes: e.notes,
        ...(e.error ? { error: e.error } : {}),
      }
    }
    case "show_sdlc": {
      const s = f.sdlc.get(scope.id)
      if (!s) return { note: "No SDLC plan yet (sdlc_plan)." }
      const sec = [...f.securityReviews.values()].filter((r) => r.scopeId === scope.id).at(-1)
      const evidence =
        scope.workdir && existsSync(artifact(scope.workdir, "evidence.md"))
          ? readFileSync(artifact(scope.workdir, "evidence.md"), "utf8")
          : null
      return {
        tier: s.risk?.tier ?? null,
        reasons: s.risk?.reasons ?? [],
        criteria: s.criteria,
        unproven: unprovenCriteria(s.criteria, evidence),
        gates: s.gates,
        security: sec?.status ?? null,
        verified: s.verifyDoneAt !== null && s.implementDoneAt !== null && s.verifyDoneAt >= s.implementDoneAt,
        kept: s.findings.kept,
        dropped: s.findings.dropped,
        blockers: sdlcShipBlockers(f, scope),
      }
    }
    case "show_delivery_run": {
      const wt = scope.workdir
      const decisions = ownDecisions(f.decisions, scope.id).slice(-8)
      return {
        scopeId: scope.id,
        branch: wt ? currentBranch(wt) : (f.run?.branch ?? null),
        worktree: wt ?? f.run?.worktree ?? null,
        base: scope.base ?? f.run?.base ?? null,
        decisions,
        ...(decisions.length
          ? {}
          : {
              note: "No delivery run in this conversation yet. Answer from factory_status or your last step instead.",
            }),
      }
    }
    case "show_diff_summary": {
      const wt = scope.workdir ?? f.run?.worktree
      const base = scope.base ?? f.run?.base
      if (!wt || !base) return { error: "No worktree or base commit in this conversation." }
      try {
        return diffSummary(wt, base)
      } catch (e) {
        return { error: `git diff failed: ${e instanceof Error ? e.message : String(e)}` }
      }
    }
    case "show_report_findings": {
      const p = typeof a.path === "string" ? a.path : ""
      const file = scope.workdir ? path.resolve(scope.workdir, p) : null
      if (!file || !file.startsWith(path.resolve(scope.workdir!) + path.sep))
        return { path: p, findings: [], note: "The UI loads the report." }
      try {
        return { path: p, findings: reportFindings(readFileSync(file, "utf8")) }
      } catch {
        return { path: p, findings: [], error: "report not found" }
      }
    }
    default:
      return { error: `unknown card ${name}` }
  }
}
