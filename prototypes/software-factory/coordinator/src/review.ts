// Code review gate: Jev picks the review lenses for the diff, one read-only reviewer per lens writes findings,
// a synthesis worker merges them, Jev scores each merged finding, and only the high-value ones go to a fix worker
// and a verify worker. Same shape as security.ts; review workers are started here, so a fix never re-triggers it.
import { approveAll, type PermissionHandler } from "@github/copilot-sdk"
import { awaitGateWorker } from "./gateWorker.ts"
import { mkdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { noul } from "@typesafe-ai/sdk"
import { decisionsAvailable, systemOne } from "./decide.ts"
import { evaluatorPermissions, narrativeBlindRejection } from "./evaluate.ts"
import { now, type Auth, type Factory, type Worker } from "./factory.ts"
import { forbiddenCommand } from "./guard.ts"
import { stopAll } from "./security.ts"
import type { Scope } from "./tools.ts"
import { catalogNames, loadPrompt, promptFile } from "./prompt.ts"
import { factoryConfig, type FactoryConfig } from "./config.ts"
import { captureFrozenFinding } from "./armEval.ts"
import { recordCase } from "./promptEval.ts"
import { workersCostUsd, yieldOf } from "./yield.ts"

/** Review lenses: prompts/lenses/<id>.md, the focus a reviewer reads the diff through. The first two are the fallback
 *  when no decision engine answers; the first is the re-review lens. */
export const lenses = (_c?: FactoryConfig): { id: string; focus: string }[] =>
  catalogNames("lenses").map((id) => ({ id, focus: promptFile(`lenses/${id}`).body }))
export type Lens = ReturnType<typeof lenses>[number]
export type LensId = string

/**
 * Model family. Reviewer models per family come from [models.review]; Gemini is reached through copilot-proxy-rs.
 * Microsoft's mai models have no frontier reviewer, so a mai implementer is read by every reviewer family.
 */
type Family = "claude" | "gpt" | "gemini" | "mai"
type ReviewFamily = Exclude<Family, "mai">

export const familyOf = (model: string | null | undefined): Family | null =>
  /^claude/i.test(model ?? "")
    ? "claude"
    : /^(gpt|o\d)/i.test(model ?? "")
      ? "gpt"
      : /^gemini/i.test(model ?? "")
        ? "gemini"
        : /^mai-/i.test(model ?? "")
          ? "mai"
          : null

/**
 * Frontier reviewer models from the families other than the implementer's (a rubber-duck read), in a fixed order.
 * `gemini: false` when no reviewer can reach Gemini (Copilot or Pi forced for every worker).
 */
export const reviewModels = (
  implementerModel: string | null | undefined,
  gemini = true,
  c: FactoryConfig = factoryConfig(),
): string[] => {
  const own = familyOf(implementerModel)
  return (["gpt", "claude", "gemini"] as ReviewFamily[])
    .filter((f) => f !== own && (gemini || f !== "gemini"))
    .map((f) => c.models.review[f])
}

/** One reviewer model (synthesis, security): the first other family. SF_REVIEW_MODEL pins one model for every review. */
export const reviewModelFor = (
  implementerModel: string | null | undefined,
  env = process.env.SF_REVIEW_MODEL,
  gemini = true,
  c: FactoryConfig = factoryConfig(),
): string => env?.trim() || reviewModels(implementerModel, gemini, c)[0]!

/** Reviewer i of a round: spread over the other families, so two lenses read with two different frontier models. */
export const lensModel = (
  implementerModel: string | null | undefined,
  i: number,
  gemini = true,
  env = process.env.SF_REVIEW_MODEL,
  c: FactoryConfig = factoryConfig(),
): string => {
  if (env?.trim()) return env.trim()
  const models = reviewModels(implementerModel, gemini, c)
  return models[i % models.length]!
}

/** Gemini reviewers reach copilot-proxy-rs in every SDK: Copilot (proxy auth), Claude and Pi (proxy base URL). */
export const geminiReachable = (_workerHarness: string): boolean => true

/**
 * How a reviewer reaches its model. Gemini goes through copilot-proxy-rs: in the Copilot SDK as BYOK (`auth: proxy`;
 * native Copilot answers "model not available"); Claude and Pi workers already use the proxy, so no change there.
 */
export const reviewerRoute = (
  model: string,
  workerHarness: string,
): { auth?: "proxy"; harness?: { kind: "claude"; profiles: string[] } } =>
  familyOf(model) !== "gemini" || workerHarness === "pi"
    ? {}
    : workerHarness === "claude"
      ? { harness: { kind: "claude", profiles: ["default"] } }
      : { auth: "proxy" }

/** Jev probability per lens; at or above review.lens_threshold the lens runs. At most review.max_lenses, the most
 *  probable first; at least one (review.min_lenses_t2 for tier T2). Without Jev: the first two lenses. */
export const pickLenses = (
  p: Record<string, number> | null,
  tier?: string,
  c: FactoryConfig = factoryConfig(),
): LensId[] => {
  const ids = lenses(c).map((l) => l.id)
  if (!p) return ids.slice(0, 2)
  const ranked = ids.sort((a, b) => (p[b] ?? 0) - (p[a] ?? 0))
  const chosen = ranked.filter((id) => (p[id] ?? 0) >= c.review.lens_threshold).slice(0, c.review.max_lenses)
  const min = tier === "T2" ? c.review.min_lenses_t2 : 1
  return chosen.length >= min ? chosen : ranked.slice(0, min)
}

export type ReviewFinding = {
  id: string
  title: string
  file: string
  severity: string
  problem: string
  fix: string
  lenses: string[]
  /** Distinct model families that independently flagged this finding (derived in code from lens assignments). */
  families?: string[]
  /** Recorded conflict when reviewers disagreed on validity, severity, or fix. */
  disagreement?: string
}
export type ScoredFinding = ReviewFinding & {
  real: number | null
  worth: number | null
  keep: boolean
  reason: string
}

/** One untrusted findings.json item after the title/problem check. */
type Raw = {
  title: string
  problem: string
  file?: unknown
  severity?: unknown
  fix?: unknown
  lenses?: unknown
  families?: unknown
  disagreement?: unknown
}

const MUTATING_GIT =
  /(^|[\s;&|(])git\s+(-C\s+\S+\s+)?(commit|add|rm|mv|reset|checkout|switch|restore|stash|apply|am|rebase|merge|cherry-pick|revert|clean|tag|push)\b/

const requestPath = (request: unknown): string => {
  const r = request as { fileName?: unknown; path?: unknown }
  return String(r.fileName ?? r.path ?? "")
}

/**
 * Narrative-blind and peer-blind permissions for one review lens worker:
 * - writes only its own `outFile`
 * - never reads builder narratives (.factory/design.md, pr.md, evidence.md, git log/show)
 * - never reads sibling lenses' files inside `reviewDir`
 * - never mutates git state
 */
export const lensPermissions =
  (outFile: string, reviewDir: string): PermissionHandler =>
  (request, invocation) => {
    const blind = narrativeBlindRejection(request as { kind: string; fullCommandText?: string })
    if (blind) return blind
    const resolvedOut = path.resolve(outFile)
    const resolvedDir = path.resolve(reviewDir)
    const dirPrefix = resolvedDir + path.sep
    if (request.kind === "read") {
      const file = requestPath(request)
      if (file) {
        const resolved = path.resolve(file)
        if (resolved.startsWith(dirPrefix) && resolved !== resolvedOut)
          return {
            kind: "reject",
            feedback: "Peer-blind firewall: do not read other reviewers' files.",
          }
      }
    }
    if (request.kind === "write") {
      const file = path.resolve(requestPath(request))
      if (file !== resolvedOut) return { kind: "reject", feedback: `Read-only reviewer: write only to ${outFile}.` }
    }
    if (request.kind === "shell") {
      const cmd = String(request.fullCommandText ?? "")
      if (forbiddenCommand(cmd) || MUTATING_GIT.test(cmd))
        return { kind: "reject", feedback: "Read-only reviewer: never change git state." }
      const withoutOwn = cmd.replaceAll(resolvedOut, "").replaceAll(outFile, "")
      if (withoutOwn.includes(resolvedDir) || withoutOwn.includes(reviewDir))
        return {
          kind: "reject",
          feedback: "Peer-blind firewall: do not inspect other reviewers' files.",
        }
    }
    return approveAll(request, invocation)
  }

/** findings.json: an array of {title, file, severity, problem, fix, lenses?, disagreement?}. Malformed input yields []. */
export const parseReviewFindings = (text: string): ReviewFinding[] => {
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(doc)) return []
  return doc
    .filter((r): r is Raw => typeof r?.title === "string" && typeof r?.problem === "string")
    .map((r, i) => {
      const families = Array.isArray(r.families) ? [...new Set(r.families.map(String).filter(Boolean))] : []
      const disagreement = typeof r.disagreement === "string" && r.disagreement.trim() ? r.disagreement.trim() : ""
      return {
        id: `cr${i + 1}`,
        title: r.title,
        file: typeof r.file === "string" ? r.file : "unknown",
        severity: typeof r.severity === "string" ? r.severity : "unknown",
        problem: r.problem,
        fix: typeof r.fix === "string" ? r.fix : "",
        lenses: Array.isArray(r.lenses) ? r.lenses.map(String) : [],
        ...(families.length ? { families } : {}),
        ...(disagreement ? { disagreement } : {}),
      }
    })
}

/** Derive distinct reviewer model families in code from each finding's lenses (never trust self-reported families). */
export const attachFamilies = (
  findings: ReviewFinding[],
  lensFamilies: Record<string, string | null>,
): ReviewFinding[] =>
  findings.map((f) => {
    const families = [...new Set(f.lenses.map((id) => lensFamilies[id]).filter((fam): fam is string => Boolean(fam)))]
    return families.length ? { ...f, families } : f
  })

/** Parse the JSON output of a 1-step disagreement reproducer worker. */
export const parseReproduction = (text: string): { reproduced: boolean; command: string; evidence: string } | null => {
  try {
    const doc = JSON.parse(text) as { reproduced?: unknown; command?: unknown; evidence?: unknown }
    if (typeof doc?.reproduced !== "boolean") return null
    return {
      reproduced: doc.reproduced,
      command: typeof doc.command === "string" ? doc.command.trim() : "",
      evidence: typeof doc.evidence === "string" ? doc.evidence.trim() : "",
    }
  } catch {
    return null
  }
}

/**
 * Keep a finding when blind cross-family convergence (>= 2 distinct families on a severe finding) occurs,
 * or when both Jev scores clear their thresholds; no score (Jev down) keeps high and critical (or converged severe).
 */
export const score = (
  f: ReviewFinding,
  real: number | undefined,
  worth: number | undefined,
  c: FactoryConfig = factoryConfig(),
): ScoredFinding => {
  const { real_threshold: REAL, worth_threshold: WORTH, min_severity, convergence_auto_keep } = c.review
  const severe = (min_severity as readonly string[]).includes(f.severity.toLowerCase())
  const families = [...new Set((f.families ?? []).filter(Boolean))]
  if (convergence_auto_keep && severe && families.length >= 2) {
    return {
      ...f,
      real: real ?? null,
      worth: worth ?? null,
      keep: true,
      reason: `blind cross-family convergence (${families.join(", ")}), severity ${f.severity}: kept`,
    }
  }
  if (real === undefined || worth === undefined) {
    const keep = /^(high|critical)$/i.test(f.severity)
    return {
      ...f,
      real: null,
      worth: null,
      keep,
      reason: `Jev unavailable; ${keep ? "kept: high severity" : "dropped: not high severity"}`,
    }
  }
  const keep = severe && real >= REAL && worth >= WORTH
  return {
    ...f,
    real,
    worth,
    keep,
    reason: `real ${real.toFixed(2)} (>= ${REAL}), worth ${worth.toFixed(2)} (>= ${WORTH}), severity ${f.severity}${severe ? "" : " (< medium)"}: ${keep ? "kept" : "dropped"}`,
  }
}

const askLenses = async (state: Record<string, unknown>, c: FactoryConfig): Promise<Record<string, number> | null> => {
  if (!decisionsAvailable()) return null
  try {
    const res = await systemOne({
      state: JSON.stringify(state),
      questions: Object.fromEntries(lenses(c).map((l) => [l.id, noul(loadPrompt("jev/lens", { focus: l.focus }))])),
    })
    return Object.fromEntries(
      lenses(c).flatMap((l) => {
        const p = res.answers[l.id]?.noul
        if (typeof p !== "number") return []
        recordCase({
          prompt: "jev/lens",
          vars: { focus: l.focus },
          state: JSON.stringify(state),
          answer: p,
        })
        return [[l.id, p]]
      }),
    )
  } catch {
    return null
  }
}

export const scoreFindings = async (
  findings: ReviewFinding[],
  request: string,
  c: FactoryConfig = factoryConfig(),
): Promise<ScoredFinding[]> => {
  if (!decisionsAvailable() || !findings.length) return findings.map((f) => score(f, undefined, undefined, c))
  try {
    const res = await systemOne({
      state: JSON.stringify({ request, findings }),
      questions: Object.fromEntries(
        findings.flatMap((f) => [
          [`${f.id}_real`, noul(loadPrompt("jev/finding-real", { id: f.id, title: f.title }))],
          [`${f.id}_worth`, noul(loadPrompt("jev/finding-worth", { id: f.id, title: f.title }))],
        ]),
      ),
    })
    return findings.map((f) => score(f, res.answers?.[`${f.id}_real`]?.noul, res.answers?.[`${f.id}_worth`]?.noul, c))
  } catch {
    return findings.map((f) => score(f, undefined, undefined))
  }
}

export type CodeReviewStatus =
  | "started"
  | "reviewing"
  | "synthesizing"
  | "scored"
  | "fixing"
  | "verifying"
  | "done"
  | "failed"
export type CodeReview = {
  id: string
  scopeId: string
  threadId: string | null
  workdir: string
  status: CodeReviewStatus
  lenses: LensId[]
  lensProbabilities: Record<string, number> | null
  findings: ScoredFinding[]
  workerIds: string[]
  workerId?: string
  error?: string
  at: number
}

const unfinished = (r: CodeReview) => r.status !== "done" && r.status !== "failed"
export const pendingCodeReview = (reviews: Iterable<CodeReview>, scopeId: string): CodeReview | undefined =>
  [...reviews].find((r) => r.scopeId === scopeId && unfinished(r))
export const codeReviewIn = (reviews: Iterable<CodeReview>, workdir: string): CodeReview | undefined =>
  [...reviews].find((r) => path.resolve(r.workdir) === path.resolve(workdir) && unfinished(r))
/** The newest review of the scope, finished after `since` (the last implement). */
export const codeReviewDoneSince = (reviews: Iterable<CodeReview>, scopeId: string, since: number): boolean =>
  [...reviews].some((r) => r.scopeId === scopeId && r.status === "done" && r.at >= since)

const FINDING_SCHEMA = `a JSON array; each item {"title","file":"path:line","severity":"low|medium|high|critical","problem","fix"}; [] when there is nothing material`

export const lensTask = (lens: Lens, base: string, criteria: string[], out: string) =>
  loadPrompt("tasks/lens", {
    base,
    focus: lens.focus,
    criteria: criteria.map((c, i) => `AC-${i + 1}: ${c}`).join("\n"),
    out,
    schema: FINDING_SCHEMA,
  })

export const synthesisTask = (inputs: string[], out: string) =>
  loadPrompt("tasks/synthesis", {
    inputs: inputs.join(", "),
    out,
    schema: FINDING_SCHEMA.replace("}", ',"lenses":[...],"disagreement?":"..."}'),
  })

export const reproduceTask = (finding: ReviewFinding, base: string, out: string) =>
  loadPrompt("tasks/review-reproduce", {
    base,
    finding: `[${finding.severity}] ${finding.title} (${finding.file})\nProblem: ${finding.problem}${finding.disagreement ? `\nDisagreement: ${finding.disagreement}` : ""}`,
    out,
  })

const list = (fs: ScoredFinding[]) =>
  fs.map((x) => `- [${x.severity}] ${x.title} (${x.file}): ${x.problem}${x.fix ? ` Fix: ${x.fix}` : ""}`).join("\n")

/** Kept findings of the thread's earlier reviews, for the fix worker (oldest first). */
export const earlierFindings = (all: Iterable<CodeReview>, r: CodeReview, max = 30): string =>
  [...all]
    .filter((x) => x.id !== r.id && (r.threadId ? x.threadId === r.threadId : x.scopeId === r.scopeId))
    .sort((a, b) => a.at - b.at)
    .flatMap((x) => x.findings.filter((y) => y.keep).map((y) => `- ${x.id}: [${y.severity}] ${y.title} (${y.file})`))
    .slice(-max)
    .join("\n") || "(none)"

/**
 * Run the code review of the scope's worktree diff against `base`. Never throws: failures land in the review.
 * `fixWith` lets the caller reuse the idle implement worker; otherwise a new implement worker fixes.
 */
export const codeReview = async (
  f: Factory,
  scope: Scope,
  opts: {
    workdir: string
    base: string
    auth: Auth
    request: string
    criteria: string[]
    diffStat: string
    tier?: string
    lenses?: LensId[]
    implementerModel?: string | null
    config?: FactoryConfig
    onFindings?: (kept: number, dropped: number) => void
    /** The implement worker whose finish started this review; the tree shows the review under it. */
    after?: string | null
  },
): Promise<CodeReview> => {
  const c = opts.config ?? factoryConfig()
  const r: CodeReview = {
    id: `cr-${crypto.randomUUID().slice(0, 8)}`,
    scopeId: scope.id,
    threadId: scope.threadId,
    workdir: opts.workdir,
    status: "started",
    lenses: [],
    lensProbabilities: null,
    findings: [],
    workerIds: [],
    at: Date.now(),
  }
  const set = (patch: Partial<CodeReview>) => {
    Object.assign(r, patch, { at: Date.now() })
    f.codeReviews.set(r.id, r)
    f.publish(scope.id, "factory.code_review", null, now(), { ...r })
  }
  set({})
  const started: string[] = []
  const gemini = geminiReachable(f.settings.workers.harness)
  const spawn = async (name: string, step: string, task: string, model?: string, permissions?: PermissionHandler) => {
    const route = model ? reviewerRoute(model, f.settings.workers.harness) : {}
    const w = await f.spawn({
      name,
      role: "worker",
      auth: opts.auth,
      step,
      task,
      owner: scope.id,
      group: { id: r.id, title: "Code review", after: opts.after ?? null },
      workdir: opts.workdir,
      ...(model ? { model } : {}),
      ...(permissions ? { permissions } : {}),
      ...route,
    })
    started.push(w.id)
    set({ workerIds: [...r.workerIds, w.id], workerId: w.id })
    return w
  }
  const startedAt = Date.now()
  const lensWorkers = new Map<LensId, { workerId: string; startedAt: number; finishedAt?: number }>()
  let selectedLenses: LensId[] = []
  try {
    const probabilities = await askLenses({ request: opts.request, criteria: opts.criteria, diff: opts.diffStat }, c)
    const chosen = opts.lenses ?? pickLenses(probabilities, opts.tier, c)
    selectedLenses = [...chosen]
    set({ status: "reviewing", lenses: chosen, lensProbabilities: probabilities })
    const dir = path.join(f.root, r.id)
    mkdirSync(dir, { recursive: true })
    const wait = (start: () => Promise<Worker>, what: string) => awaitGateWorker(start, what, (id) => f.stop(id), c)
    const lensFamilies: Record<string, string | null> = {}
    await Promise.all(
      chosen.map((id, i) => {
        const lens = lenses(c).find((l) => l.id === id)!
        const t0 = Date.now()
        const model = lensModel(opts.implementerModel, i, gemini, undefined, c)
        lensFamilies[id] = familyOf(model)
        const outFile = path.join(dir, `${id}.json`)
        return wait(async () => {
          const w = await spawn(
            `review-${id}`,
            "review",
            lensTask(lens, opts.base, opts.criteria, outFile),
            model,
            lensPermissions(outFile, dir),
          )
          lensWorkers.set(id, { workerId: w.id, startedAt: t0 })
          return w
        }, "code review").finally(() => {
          const entry = lensWorkers.get(id)
          if (entry) entry.finishedAt = Date.now()
        })
      }),
    )
    const inputs = chosen.map((id) => path.join(dir, `${id}.json`))
    let merged: ReviewFinding[]
    if (inputs.length > 1) {
      set({ status: "synthesizing" })
      await wait(
        () =>
          spawn(
            "review-synthesis",
            "synthesis",
            synthesisTask(inputs, path.join(dir, "merged.json")),
            reviewModelFor(opts.implementerModel, undefined, gemini, c),
          ),
        "review synthesis",
      )
      merged = parseReviewFindings(readFileSync(path.join(dir, "merged.json"), "utf8"))
    } else
      merged = parseReviewFindings(readFileSync(inputs[0]!, "utf8")).map((x) => ({
        ...x,
        lenses: chosen,
      }))
    merged = attachFamilies(merged, lensFamilies)
    const scored = await scoreFindings(merged, opts.request, c)
    if (c.review.reproduce_disagreements) {
      const disputed = scored.filter(
        (x) =>
          (c.review.min_severity as readonly string[]).includes(x.severity.toLowerCase()) &&
          Boolean(x.disagreement) &&
          (x.families?.length ?? 0) < 2,
      )
      await Promise.all(
        disputed.map(async (finding) => {
          const reproOut = path.join(dir, `repro-${finding.id}.json`)
          try {
            await wait(
              () =>
                spawn(
                  `review-repro-${finding.id}`,
                  "verify",
                  reproduceTask(finding, opts.base, reproOut),
                  reviewModelFor(opts.implementerModel, undefined, gemini, c),
                  evaluatorPermissions(dir),
                ),
              "review reproduce",
            )
            const repro = parseReproduction(readFileSync(reproOut, "utf8"))
            if (repro) {
              finding.keep = repro.reproduced
              finding.reason = `${finding.reason}; ${repro.reproduced ? "reproduced" : "not reproduced"}${repro.command ? ` via \`${repro.command}\`` : ""}${repro.evidence ? `: ${repro.evidence.slice(0, 200)}` : ""}`
            }
          } catch {
            // Reproducer failure leaves the existing score intact.
          }
        }),
      )
    }
    set({ status: "scored", findings: scored })
    const kept = scored.filter((x) => x.keep)
    const dropped = scored.filter((y) => !y.keep)
    opts.onFindings?.(kept.length, dropped.length)
    for (const x of dropped) console.log(`[code-review] ${r.id} dropped ${x.id} "${x.title}": ${x.reason}`)
    for (const x of kept) {
      captureFrozenFinding(f.root, {
        workdir: opts.workdir,
        source: "code-review",
        severity: x.severity,
        expectedAction: "fix",
        finding: {
          id: x.id,
          title: x.title,
          file: x.file,
          detail: x.fix ? `${x.problem}\nSuggested fix: ${x.fix}` : x.problem,
          reason: x.reason,
        },
      })
    }
    for (const x of dropped.slice(0, c.arm_eval.max_declines_per_review)) {
      captureFrozenFinding(f.root, {
        workdir: opts.workdir,
        source: "code-review",
        severity: x.severity,
        expectedAction: "decline",
        finding: {
          id: x.id,
          title: x.title,
          file: x.file,
          detail: x.fix ? `${x.problem}\nSuggested fix: ${x.fix}` : x.problem,
          reason: x.reason,
        },
      })
    }
    if (kept.length) {
      set({ status: "fixing" })
      const task = loadPrompt("tasks/review-fix", {
        base: opts.base,
        findings: list(kept),
        earlier: earlierFindings(f.codeReviews.values(), r),
      })
      await wait(() => spawn("review-fix", "implement", task), "review fix")
      set({ status: "verifying" })
      await wait(
        () => spawn("review-verify", "verify", loadPrompt("tasks/review-verify", { findings: list(kept) })),
        "review verify",
      )
    }
    set({ status: "done" })
    // Record per-lens and overall code-review yield for R34 scaffolding retirement.
    try {
      const fam = familyOf(opts.implementerModel) ?? "unknown"
      const store = yieldOf(f.root)
      for (const id of chosen) {
        const lw = lensWorkers.get(id)
        const lensKept = kept.filter((x) => x.lenses.includes(id)).length
        const lensDropped = scored.filter((x) => !x.keep && x.lenses.includes(id)).length
        store.record({
          kind: "lens",
          name: id,
          modelFamily: fam,
          caught: lensKept > 0,
          kept: lensKept,
          dropped: lensDropped,
          costUsd: lw ? workersCostUsd(f, [lw.workerId], c) : 0,
          durationMs: lw ? Math.max(0, (lw.finishedAt ?? Date.now()) - lw.startedAt) : 0,
          scopeId: scope.id,
        })
      }
      store.record({
        kind: "gate",
        name: "code-review",
        modelFamily: fam,
        caught: kept.length > 0,
        kept: kept.length,
        dropped: scored.length - kept.length,
        costUsd: workersCostUsd(f, r.workerIds, c),
        durationMs: Math.max(0, Date.now() - startedAt),
        scopeId: scope.id,
      })
    } catch {}
  } catch (e) {
    set({ status: "failed", error: e instanceof Error ? e.message : String(e) })
    try {
      const fam = familyOf(opts.implementerModel) ?? "unknown"
      const store = yieldOf(f.root)
      for (const id of selectedLenses) {
        const worker = lensWorkers.get(id)
        store.record({
          kind: "lens",
          name: id,
          modelFamily: fam,
          caught: false,
          kept: 0,
          dropped: 0,
          costUsd: worker ? workersCostUsd(f, [worker.workerId], c) : 0,
          durationMs: worker ? Math.max(0, (worker.finishedAt ?? Date.now()) - worker.startedAt) : 0,
          scopeId: scope.id,
          completed: false,
        })
      }
      store.record({
        kind: "gate",
        name: "code-review",
        modelFamily: fam,
        caught: false,
        kept: 0,
        dropped: 0,
        costUsd: workersCostUsd(f, r.workerIds, c),
        durationMs: Math.max(0, Date.now() - startedAt),
        scopeId: scope.id,
        completed: false,
      })
    } catch {}
  } finally {
    await stopAll(started, (id) => f.stop(id))
  }
  return r
}
