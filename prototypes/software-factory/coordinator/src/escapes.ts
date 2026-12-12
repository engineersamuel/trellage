// Escape-to-eval regression loop: records red-main incidents, post-merge failures, and git reverts under
// $SF_STATE_DIR/escapes/ so review lenses and gates can be replayed against real escaped bugs before changes land.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { noul } from "@typesafe-ai/sdk"
import { Effect } from "effect"
import { factoryConfig, type FactoryConfig } from "./config.ts"
import { decisionsAvailable, systemOne } from "./decide.ts"
import { loadPrompt, render, configVars } from "./prompt.ts"

export type EscapeKind = "red-main" | "revert" | "post-merge-fail"

export type EscapeCase = {
  id: string
  kind: EscapeKind
  at: number
  repo: string
  commit: string
  revertedCommit: string | null
  prUrl: string | null
  threadId: string | null
  configId: string | null
  promptsId: string | null
  diff: string
  criteria: string[]
  reviewFindings: string[]
  evaluatorVerdicts: string[]
  ciFailureLog: string
}

export type RecordEscapeInput = Omit<EscapeCase, "id" | "at"> & { at?: number }

export const escapesDir = (root: string): string => path.join(root, "escapes")

export const escapeId = (kind: EscapeKind, repo: string, commit: string): string =>
  createHash("sha256").update(`${kind}:${repo}:${commit}`).digest("hex").slice(0, 16)

/** True only when a valid case is already recorded; callers can avoid repeated synchronous diff capture. */
export const hasEscape = (root: string, kind: EscapeKind, repo: string, commit: string): boolean => {
  const file = path.join(escapesDir(root), `${escapeId(kind, repo, commit)}.json`)
  if (!existsSync(file)) return false
  try {
    return (JSON.parse(readFileSync(file, "utf8")) as EscapeCase).id === escapeId(kind, repo, commit)
  } catch {
    return false
  }
}

/** Save an escape case under $SF_STATE_DIR/escapes/<id>.json; deduplicates by kind + repo + commit. */
export const recordEscape = (root: string, input: RecordEscapeInput): { saved: boolean; escape: EscapeCase } => {
  const dir = escapesDir(root)
  mkdirSync(dir, { recursive: true })
  const id = escapeId(input.kind, input.repo, input.commit)
  const file = path.join(dir, `${id}.json`)
  if (existsSync(file)) {
    try {
      return { saved: false, escape: JSON.parse(readFileSync(file, "utf8")) as EscapeCase }
    } catch {}
  }
  const entry: EscapeCase = {
    id,
    kind: input.kind,
    at: input.at ?? Date.now(),
    repo: input.repo,
    commit: input.commit,
    revertedCommit: input.revertedCommit,
    prUrl: input.prUrl,
    threadId: input.threadId,
    configId: input.configId,
    promptsId: input.promptsId,
    diff: input.diff.slice(0, 12_000),
    criteria: input.criteria,
    reviewFindings: input.reviewFindings,
    evaluatorVerdicts: input.evaluatorVerdicts,
    ciFailureLog: input.ciFailureLog.slice(0, 6_000),
  }
  writeFileSync(file, JSON.stringify(entry, null, 2))
  return { saved: true, escape: entry }
}

/** List recorded escape cases, newest first. */
export const listEscapes = (
  root: string,
  opts: { repo?: string; since?: number; limit?: number } = {},
): EscapeCase[] => {
  const dir = escapesDir(root)
  if (!existsSync(dir)) return []
  const items: EscapeCase[] = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue
    try {
      const c = JSON.parse(readFileSync(path.join(dir, name), "utf8")) as EscapeCase
      if (opts.repo && c.repo !== opts.repo) continue
      if (opts.since !== undefined && c.at < opts.since) continue
      items.push(c)
    } catch {}
  }
  items.sort((a, b) => b.at - a.at)
  return opts.limit ? items.slice(0, opts.limit) : items
}

export type RevertCommit = {
  revertCommit: string
  revertedCommit: string | null
  subject: string
  at: number
}

/** Parse git log output (commit \t epoch \t subject \t body, separated by NUL) for revert commits. */
export const parseRevertLog = (raw: string): RevertCommit[] => {
  const out: RevertCommit[] = []
  for (const rec of raw.split("\0")) {
    const trimmed = rec.trim()
    if (!trimmed) continue
    const fields = trimmed.split("\t")
    const [sha = ""] = fields
    const dated = fields.length >= 4
    const at = dated ? Number(fields[1]) * 1000 : 0
    const subject = fields[dated ? 2 : 1] ?? ""
    const body = fields[dated ? 3 : 2] ?? ""
    const isRevert = /^revert\b/i.test(subject) || /this reverts commit\s+[0-9a-f]{7,40}/i.test(body)
    if (!sha || !isRevert) continue
    const match = body.match(/this reverts commit\s+([0-9a-f]{7,40})/i)
    out.push({
      revertCommit: sha,
      revertedCommit: match?.[1] ?? null,
      subject,
      at: Number.isFinite(at) ? at : 0,
    })
  }
  return out
}

/** Detect recent revert commits on HEAD/default branch in `repo`. Never throws. */
export const detectRevertCommits = (repo: string, count = 20): RevertCommit[] => {
  try {
    const raw = execFileSync("git", ["-C", repo, "log", "-n", String(count), "--format=%H%x09%ct%x09%s%x09%b%x00"], {
      encoding: "utf8",
      maxBuffer: 4 << 20,
      stdio: ["ignore", "pipe", "ignore"],
    })
    return parseRevertLog(raw)
  } catch {
    return []
  }
}

/** Capture a bounded diff for `sha` in `repo`. Never throws. */
export const captureGitDiff = (repo: string, sha: string): string => {
  try {
    return execFileSync("git", ["-C", repo, "show", "--stat", "--patch", sha], {
      encoding: "utf8",
      maxBuffer: 8 << 20,
      stdio: ["ignore", "pipe", "ignore"],
    }).slice(0, 12_000)
  } catch {
    return ""
  }
}

export type RevertAttributionThread = {
  id: string
  title?: string
  branch?: string
  mergedSha?: string
  mergedPr?: string
  repoPath?: string
}

export type RevertAttributionScore = {
  threadId: string | null
  at: number
  configId: string | null
  promptsId: string | null
}

export type RevertAttributionSdlc = {
  configId?: string | null
  promptsId?: string | null
  criteria?: readonly string[]
}

export type RevertAttribution = {
  threadId: string | null
  prUrl: string | null
  configId: string | null
  promptsId: string | null
  criteria: string[]
}

const shaMatches = (a: string | undefined, b: string | null): boolean => {
  if (!a || !b) return false
  const left = a.trim().toLowerCase()
  const right = b.trim().toLowerCase()
  if (left.length < 7 || right.length < 7) return false
  return left === right || left.startsWith(right) || right.startsWith(left)
}

const extractPrNumber = (text: string): string | null => {
  const m = text.match(/(?:\/pull\/|#)(\d+)\b/)
  return m?.[1] ?? null
}

const commitHeader = (repo: string, sha: string): string => {
  try {
    return execFileSync("git", ["-C", repo, "log", "-1", "--format=%s%n%b", sha], {
      encoding: "utf8",
      maxBuffer: 1 << 20,
      stdio: ["ignore", "pipe", "ignore"],
    })
  } catch {
    return ""
  }
}

/**
 * Attribute a git revert or red-main commit back to the originating delivery thread and its `(promptsId, configId)`
 * snapshot so R31 regression detection does not silently drop revert escapes.
 */
export const resolveCommitAttribution = (input: {
  repo: string
  targetCommit: string
  subject?: string
  threads: readonly RevertAttributionThread[]
  scores: readonly RevertAttributionScore[]
  sdlcForThread?: (threadId: string) => RevertAttributionSdlc | undefined
}): RevertAttribution => {
  const repoThreads = input.threads.filter((t) => !t.repoPath || t.repoPath === input.repo)
  const commitText = `${input.subject ?? ""}\n${commitHeader(input.repo, input.targetCommit)}`
  const prNum = extractPrNumber(commitText)
  const lowerText = commitText.toLowerCase()

  const matched =
    repoThreads.find((t) => shaMatches(t.mergedSha, input.targetCommit)) ??
    (prNum ? repoThreads.find((t) => t.mergedPr && extractPrNumber(t.mergedPr) === prNum) : undefined) ??
    repoThreads.find((t) => t.branch && lowerText.includes(t.branch.toLowerCase())) ??
    repoThreads.find((t) => t.title && t.title.length >= 12 && lowerText.includes(t.title.toLowerCase()))

  if (!matched) {
    return { threadId: null, prUrl: null, configId: null, promptsId: null, criteria: [] }
  }

  const sdlc = input.sdlcForThread?.(matched.id)
  const latestScore = [...input.scores]
    .filter((s) => s.threadId === matched.id && s.configId && s.promptsId)
    .sort((a, b) => b.at - a.at)[0]

  return {
    threadId: matched.id,
    prUrl: matched.mergedPr ?? null,
    configId: sdlc?.configId ?? latestScore?.configId ?? null,
    promptsId: sdlc?.promptsId ?? latestScore?.promptsId ?? null,
    criteria: [...(sdlc?.criteria ?? [])],
  }
}

export type EscapeReplayResult = {
  kind: "escapes"
  cases: number
  currentCaught: number
  proposedCaught: number
}

/** Replay a lens (`lenses/*`) or gate (`gates/*`) prompt change against recorded escape cases. */
export const replayPromptAgainstEscapes = (
  root: string,
  name: string,
  current: string,
  proposed: string,
  opts: { config?: FactoryConfig; available?: () => boolean; ask?: typeof systemOne } = {},
): Effect.Effect<EscapeReplayResult | { kind: "skipped"; reason: string }, never> =>
  Effect.promise(async () => {
    const c = opts.config ?? factoryConfig()
    const available = opts.available ?? decisionsAvailable
    const ask = opts.ask ?? systemOne
    if (!c.escapes.enabled) return { kind: "skipped", reason: "escape replay disabled in config" }
    if (!available()) return { kind: "skipped", reason: "no decision engine available" }
    const cases = listEscapes(root, { limit: c.escapes.max_cases })
    if (!cases.length) return { kind: "skipped", reason: "no recorded escape cases yet" }

    const isLens = name.startsWith("lenses/")
    const vars = configVars(c)
    let currentCaught = 0
    let proposedCaught = 0
    for (const esc of cases) {
      const state = JSON.stringify({
        kind: esc.kind,
        commit: esc.commit,
        criteria: esc.criteria,
        reviewFindings: esc.reviewFindings,
        evaluatorVerdicts: esc.evaluatorVerdicts,
        ciFailureLog: esc.ciFailureLog.slice(0, 3000),
        diff: esc.diff.slice(0, 6000),
      })
      const curQ = isLens ? loadPrompt("jev/escape-catch", { focus: render(current, vars) }) : render(current, vars)
      const propQ = isLens ? loadPrompt("jev/escape-catch", { focus: render(proposed, vars) }) : render(proposed, vars)
      const res = await ask({
        state,
        questions: { cur: noul(curQ), prop: noul(propQ) },
      })
      const a = res.answers?.cur?.noul
      const b = res.answers?.prop?.noul
      if (typeof a === "number" && a >= 0.5) currentCaught++
      if (typeof b === "number" && b >= 0.5) proposedCaught++
    }
    return { kind: "escapes", cases: cases.length, currentCaught, proposedCaught }
  })
