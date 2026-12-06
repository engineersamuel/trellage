// Evidence-gated hypothesis ledger for repository lessons (anti-superstitious learning).
// Agent-reported lessons enter as candidates and promote to active only after recurring across distinct runs.
// Active lessons that keep recurring without preventing failure auto-retire so stale rules do not poison prompts.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Effect, Schema } from "effect"
import { factoryConfig, type FactoryConfig } from "./config.ts"

export const LessonStatus = Schema.Literals(["candidate", "active", "retired"])
export type LessonStatus = typeof LessonStatus.Type

export const LessonSource = Schema.Literals(["report_up", "r31", "human", "manual"])
export type LessonSource = typeof LessonSource.Type

export const LessonEntrySchema = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  source: LessonSource,
  status: LessonStatus,
  occurrences: Schema.Int,
  runs: Schema.Array(Schema.String),
  misses: Schema.Int,
  updatedAt: Schema.Number,
})
export type LessonEntry = typeof LessonEntrySchema.Type

const LedgerSchema = Schema.Array(LessonEntrySchema)
const decodeLedger = Schema.decodeUnknownSync(LedgerSchema)

export const lessonsFile = (root: string, folderId: string) => path.join(root, "lessons", `${folderId}.md`)
export const ledgerFile = (root: string, folderId: string) => path.join(root, "lessons", `${folderId}.ledger.json`)

/** Canonical key so minor rephrasing or punctuation differences map to one hypothesis. */
export const lessonKey = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 160)

const readMarkdownLessons = (root: string, folderId: string): string[] => {
  const file = lessonsFile(root, folderId)
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.startsWith("- "))
    .map((l) => l.slice(2))
}

/** Read active lessons injected into sub-coordinator prompts. */
export const readLessons = (root: string, folderId: string): string[] => readMarkdownLessons(root, folderId)

/** Read the full hypothesis ledger; migrates existing markdown lessons as active entries if no ledger exists yet. */
export const readLedger = (root: string, folderId: string): LessonEntry[] => {
  const file = ledgerFile(root, folderId)
  if (existsSync(file)) {
    return Effect.runSync(
      Effect.try(() => [...decodeLedger(JSON.parse(readFileSync(file, "utf8")))]).pipe(
        Effect.catch(() => Effect.succeed([] as LessonEntry[])),
      ),
    )
  }
  const existing = readMarkdownLessons(root, folderId)
  return existing
    .map((raw) => raw.trim())
    .filter(Boolean)
    .map((text, idx) => ({
      id: lessonKey(text),
      text,
      source: "manual" as const,
      status: "active" as const,
      occurrences: 2,
      runs: [`legacy-${idx}`],
      misses: 0,
      updatedAt: idx,
    }))
}

const writeAtomic = (file: string, content: string): void => {
  mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, content)
  renameSync(tmp, file)
}

const writeLedgerAndMarkdown = (
  root: string,
  folderId: string,
  entries: readonly LessonEntry[],
  maxActive: number,
): string[] => {
  const active = entries
    .filter((e) => e.status === "active")
    .slice(-maxActive)
    .map((e) => e.text)
  mkdirSync(path.dirname(lessonsFile(root, folderId)), { recursive: true })
  // Write markdown directly to the target path (without rename over directories) so filesystem failures surface cleanly.
  writeFileSync(lessonsFile(root, folderId), active.length ? `${active.map((l) => `- ${l}`).join("\n")}\n` : "")
  writeAtomic(ledgerFile(root, folderId), `${JSON.stringify(entries, null, 2)}\n`)
  return active
}

export type RecordLessonsOptions = {
  source?: LessonSource
  /** Verified sources (R31 calibrated controls, human input, direct callers) promote immediately; unverified agent hypotheses require recurrence. */
  verified?: boolean
  runId?: string
  now?: number
  config?: FactoryConfig
}

export type RecordLessonsResult = {
  active: string[]
  promoted: string[]
  candidates: string[]
  retired: string[]
}

/**
 * Record lessons into the hypothesis ledger.
 * - Verified entries promote immediately and refresh their position (newest maxActive kept).
 * - Unverified agent hypotheses start as candidates and promote only after recurring across `lesson_min_occurrences`
 *   distinct runs.
 * - An already-active lesson reported again as a recurring issue increments its miss count and auto-retires at
 *   `lesson_expire_after_misses`.
 */
export const recordLessons = (
  root: string,
  folderId: string,
  lessons: readonly string[],
  opts: RecordLessonsOptions = {},
): RecordLessonsResult => {
  const c = opts.config ?? factoryConfig()
  const verified = opts.verified ?? true
  const source: LessonSource = opts.source ?? (verified ? "manual" : "report_up")
  const at = opts.now ?? Date.now()
  const runId = opts.runId ?? `run-${at}`
  const minOccurrences = c.learning.lesson_min_occurrences
  const maxActive = c.learning.lesson_max_active
  const maxMisses = c.learning.lesson_expire_after_misses

  const entries = [...readLedger(root, folderId)]
  const promoted: string[] = []
  const candidates: string[] = []
  const retired: string[] = []

  const cleaned = lessons.map((l) => l.trim()).filter(Boolean)
  for (const text of cleaned) {
    const id = lessonKey(text)
    if (!id) continue
    const idx = entries.findIndex((e) => e.id === id)
    if (idx === -1) {
      const shouldActivate = verified || minOccurrences <= 1
      const entry: LessonEntry = {
        id,
        text,
        source,
        status: shouldActivate ? "active" : "candidate",
        occurrences: shouldActivate ? Math.max(1, minOccurrences) : 1,
        runs: [runId],
        misses: 0,
        updatedAt: at,
      }
      entries.push(entry)
      if (shouldActivate) promoted.push(text)
      else candidates.push(text)
      continue
    }

    const existing = entries[idx]!
    const isNewRun = !existing.runs.includes(runId)
    const runs = isNewRun ? [...existing.runs, runId] : [...existing.runs]

    if (verified) {
      const updated: LessonEntry = {
        ...existing,
        text,
        source,
        status: "active",
        occurrences: Math.max(existing.occurrences + (isNewRun ? 1 : 0), minOccurrences),
        runs,
        misses: 0,
        updatedAt: at,
      }
      entries.splice(idx, 1)
      entries.push(updated)
      promoted.push(text)
      continue
    }

    if (existing.status === "retired") continue

    if (existing.status === "candidate") {
      const occurrences = existing.occurrences + (isNewRun ? 1 : 0)
      const nowActive = occurrences >= minOccurrences
      const updated: LessonEntry = {
        ...existing,
        text,
        occurrences,
        runs,
        status: nowActive ? "active" : "candidate",
        updatedAt: at,
      }
      entries.splice(idx, 1)
      entries.push(updated)
      if (nowActive) promoted.push(text)
      else candidates.push(text)
      continue
    }

    // Active lesson reported again in a distinct run: it failed to prevent recurrence.
    if (isNewRun) {
      const misses = existing.misses + 1
      const nowRetired = misses >= maxMisses
      entries[idx] = {
        ...existing,
        runs,
        misses,
        status: nowRetired ? "retired" : "active",
        updatedAt: at,
      }
      if (nowRetired) retired.push(existing.text)
    }
  }

  const active = writeLedgerAndMarkdown(root, folderId, entries, maxActive)
  return { active, promoted, candidates, retired }
}

/** On a clean done run, reset consecutive misses on active lessons that did not recur. */
export const recordLessonRunSuccess = (
  root: string,
  folderId: string,
  reportedLessons: readonly string[],
  config: FactoryConfig = factoryConfig(),
): void => {
  const entries = readLedger(root, folderId)
  if (!entries.length) return
  const reportedKeys = new Set(reportedLessons.map(lessonKey).filter(Boolean))
  let changed = false
  const next = entries.map((e) => {
    if (e.status === "active" && e.misses > 0 && !reportedKeys.has(e.id)) {
      changed = true
      return { ...e, misses: 0 }
    }
    return e
  })
  if (changed) writeLedgerAndMarkdown(root, folderId, next, config.learning.lesson_max_active)
}

/** Add verified lessons (deduplicated, newest maxActive kept); delegates to the hypothesis ledger. */
export const addLessons = (
  root: string,
  folderId: string,
  lessons: string[],
  opts: RecordLessonsOptions = {},
): string[] => recordLessons(root, folderId, lessons, { verified: true, ...opts }).active
