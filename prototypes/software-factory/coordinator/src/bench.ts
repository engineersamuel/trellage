// Feature #1: Counterfactual replay benchmarking (`sf bench`) + per-slice Jev routing (`[routing.slices]`).
// Evaluates single-variable changes (model, harness, prompt, routing threshold) on the same historical base commit
// inside isolated detached git worktrees, then ranks variants by outcome-normalized cost and Pareto frontier.
import { execFile } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { factoryConfig, type FactoryConfig } from "./config.ts"

export const TASK_SLICES = ["docs", "tests", "refactor", "backend", "frontend", "security"] as const
export type TaskSlice = (typeof TASK_SLICES)[number]

/** Classify a worker task into a routing slice so Jev thresholds apply per domain instead of one global number. */
export const classifyTaskSlice = (task: string, step?: string): TaskSlice => {
  const t = task.toLowerCase()
  if (step === "security" || /\b(security|auth|oauth|token|secret|cve|xss|csrf|vuln|permission|rbac|sanitiz)\b/.test(t))
    return "security"
  if (
    step === "verify" ||
    /\b(unit tests?|add tests?|write tests?|test suite|regression tests?|spec\b|coverage)\b/.test(t)
  )
    return "tests"
  if (
    /\b(readme|changelog|documentation|docs?\b|markdown|docstring|comment only)\b/.test(t) &&
    !/\b(api|endpoint|schema|database)\b/.test(t)
  )
    return "docs"
  if (
    step === "ui" ||
    /\b(frontend|css|tailwind|react|foldkit|component|button|modal|layout|sidebar|theme|viewport)\b/.test(t)
  )
    return "frontend"
  if (/\b(refactor|rename|extract|deduplicat|clean ?up|simplif)\b/.test(t)) return "refactor"
  return "backend"
}

/** Threshold for routing to the small model on this slice (`[routing.slices]`, fallback to `routing.small_threshold`). */
export const sliceThreshold = (slice: TaskSlice, c: FactoryConfig = factoryConfig()): number => {
  const v = c.routing.slices[slice]
  const raw = typeof v === "number" && Number.isFinite(v) ? v : c.routing.small_threshold
  return Math.max(0, Math.min(1, raw))
}

// ---------- Curated task & counterfactual replay types ----------

export type BenchTask = {
  id: string
  title: string
  repo: string
  baseSha: string
  request: string
  criteria: string[]
  checks?: string[]
  slice: TaskSlice
  capturedFromThread?: string | null
  createdAt: number
}

export type BenchVariant = {
  id: string
  label: string
  harness?: "claude" | "pi"
  model?: string
}

export type BenchCellOutcome = {
  passed: boolean
  criteriaPassed: number
  criteriaTotal: number
  usd: number
  durationMs: number
  wasteWarnings?: number
  error?: string
}

export type BenchCellResult = BenchCellOutcome & {
  taskId: string
  slice: TaskSlice
  variantId: string
  repetition: number
  ranAt: number
}

export type BenchVariantSummary = {
  variantId: string
  label: string
  tasks: number
  completed: number
  errors: number
  passed: number
  passRate: number
  totalUsd: number
  avgUsd: number
  costPerPassedTask: number | null
  avgDurationMs: number
  totalWasteWarnings: number
  paretoOptimal: boolean
  bySlice: Partial<Record<TaskSlice, { tasks: number; passed: number; passRate: number; avgUsd: number }>>
}

export type BenchRun = {
  id: string
  startedAt: number
  finishedAt: number
  tasks: BenchTask[]
  variants: BenchVariant[]
  results: BenchCellResult[]
  summary: BenchVariantSummary[]
}

export type BenchExecutor = (input: {
  task: BenchTask
  variant: BenchVariant
  workdir: string
  signal: AbortSignal
}) => Promise<BenchCellOutcome>

// ---------- Storage under $SF_STATE_DIR/bench/ ----------

const benchDir = (root: string): string => path.join(root, "bench")
const tasksFile = (root: string): string => path.join(benchDir(root), "tasks.json")
const runsDir = (root: string): string => path.join(benchDir(root), "runs")

export const loadBenchTasks = (root: string): BenchTask[] => {
  const file = tasksFile(root)
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    return Array.isArray(parsed) ? (parsed as BenchTask[]) : []
  } catch {
    return []
  }
}

export const saveBenchTasks = (root: string, tasks: readonly BenchTask[]): void => {
  mkdirSync(benchDir(root), { recursive: true })
  writeFileSync(tasksFile(root), `${JSON.stringify(tasks, null, 2)}\n`)
}

export const addBenchTask = (
  root: string,
  input: Omit<BenchTask, "slice" | "createdAt"> & { slice?: TaskSlice; createdAt?: number },
): BenchTask => {
  const tasks = loadBenchTasks(root)
  const task: BenchTask = {
    ...input,
    slice: input.slice ?? classifyTaskSlice(input.request),
    createdAt: input.createdAt ?? Date.now(),
  }
  const idx = tasks.findIndex((t) => t.id === task.id)
  if (idx >= 0) tasks[idx] = task
  else tasks.push(task)
  saveBenchTasks(root, tasks)
  return task
}

export const listBenchRuns = (root: string, limit = 20): BenchRun[] => {
  const dir = runsDir(root)
  if (!existsSync(dir)) return []
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse()
    .slice(0, limit)
  const out: BenchRun[] = []
  for (const f of files) {
    try {
      out.push(JSON.parse(readFileSync(path.join(dir, f), "utf8")) as BenchRun)
    } catch {}
  }
  return out
}

const saveBenchRun = (root: string, run: BenchRun): void => {
  mkdirSync(runsDir(root), { recursive: true })
  writeFileSync(path.join(runsDir(root), `${run.id}.json`), `${JSON.stringify(run, null, 2)}\n`)
}

// ---------- Isolated detached git worktree helper ----------

const execGit = (args: string[], cwd: string): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) =>
    execFile("git", args, { cwd, timeout: 60_000, maxBuffer: 8 << 20 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: (err ? stderr || err.message : stdout).trim() }),
    ),
  )

/** Resolve a full commit SHA only after checking that the path is a Git repository. */
export const resolveBenchBaseSha = async (repo: string, baseSha: string): Promise<string> => {
  if (!existsSync(repo) || !statSync(repo).isDirectory()) throw new Error(`benchmark repo is not a directory: ${repo}`)
  if (!/^[0-9a-f]{40,64}$/i.test(baseSha)) throw new Error("benchmark baseSha must be a full Git object id")
  const top = await execGit(["rev-parse", "--show-toplevel"], repo)
  if (!top.ok) throw new Error(`benchmark repo is not a Git worktree: ${top.out}`)
  const resolved = await execGit(["rev-parse", "--verify", `${baseSha}^{commit}`], repo)
  if (!resolved.ok || !/^[0-9a-f]{40,64}$/i.test(resolved.out))
    throw new Error(`benchmark baseSha is not a commit in ${repo}: ${baseSha}`)
  return resolved.out
}

const withDetachedWorktree = async <T>(
  repo: string,
  baseSha: string,
  fn: (workdir: string) => Promise<T>,
): Promise<T> => {
  const resolvedSha = await resolveBenchBaseSha(repo, baseSha)
  const dir = mkdtempSync(path.join(tmpdir(), "sf-bench-"))
  const add = await execGit(["worktree", "add", "--detach", dir, resolvedSha], repo)
  if (!add.ok) {
    rmSync(dir, { recursive: true, force: true })
    throw new Error(`git worktree add failed for ${repo}@${resolvedSha}: ${add.out}`)
  }
  try {
    return await fn(dir)
  } finally {
    await execGit(["worktree", "remove", "--force", dir], repo)
    rmSync(dir, { recursive: true, force: true })
  }
}

// ---------- Pareto frontier & aggregation ----------

/** Mark variants that are not dominated on (higher passRate, lower avgUsd, lower avgDurationMs). */
export const paretoFrontier = (summaries: readonly BenchVariantSummary[]): BenchVariantSummary[] =>
  summaries.map((v) => {
    if (v.completed === 0) return { ...v, paretoOptimal: false }
    const dominated = summaries.some(
      (o) =>
        o.completed > 0 &&
        o.variantId !== v.variantId &&
        o.passRate >= v.passRate &&
        o.avgUsd <= v.avgUsd &&
        o.avgDurationMs <= v.avgDurationMs &&
        (o.passRate > v.passRate || o.avgUsd < v.avgUsd || o.avgDurationMs < v.avgDurationMs),
    )
    return { ...v, paretoOptimal: !dominated }
  })

export const summarizeBenchRun = (
  variants: readonly BenchVariant[],
  results: readonly BenchCellResult[],
): BenchVariantSummary[] => {
  const raw: BenchVariantSummary[] = variants.map((v) => {
    const cells = results.filter((r) => r.variantId === v.id)
    const tasks = cells.length
    const completed = cells.filter((c) => c.error === undefined)
    const errors = tasks - completed.length
    const passed = cells.filter((c) => c.passed).length
    const totalUsd = Number(completed.reduce((s, c) => s + c.usd, 0).toFixed(4))
    const avgUsd = completed.length > 0 ? Number((totalUsd / completed.length).toFixed(4)) : 0
    const avgDurationMs =
      completed.length > 0 ? Math.round(completed.reduce((s, c) => s + c.durationMs, 0) / completed.length) : 0
    const totalWasteWarnings = cells.reduce((s, c) => s + (c.wasteWarnings ?? 0), 0)
    const bySlice: BenchVariantSummary["bySlice"] = {}
    for (const slice of TASK_SLICES) {
      const sc = cells.filter((c) => c.slice === slice)
      if (!sc.length) continue
      const sp = sc.filter((c) => c.passed).length
      bySlice[slice] = {
        tasks: sc.length,
        passed: sp,
        passRate: Number((sp / sc.length).toFixed(4)),
        avgUsd:
          sc.filter((c) => c.error === undefined).length > 0
            ? Number(
                (
                  sc.filter((c) => c.error === undefined).reduce((s, c) => s + c.usd, 0) /
                  sc.filter((c) => c.error === undefined).length
                ).toFixed(4),
              )
            : 0,
      }
    }
    return {
      variantId: v.id,
      label: v.label,
      tasks,
      completed: completed.length,
      errors,
      passed,
      passRate: tasks > 0 ? Number((passed / tasks).toFixed(4)) : 0,
      totalUsd,
      avgUsd,
      costPerPassedTask: passed > 0 ? Number((totalUsd / passed).toFixed(4)) : null,
      avgDurationMs,
      totalWasteWarnings,
      paretoOptimal: true,
      bySlice,
    }
  })
  return paretoFrontier(raw).sort((a, b) => b.passRate - a.passRate || a.avgUsd - b.avgUsd)
}

/** Run counterfactual replay of tasks × variants inside isolated worktrees with bounded concurrency. */
export const runBenchSuite = (input: {
  root: string
  tasks: readonly BenchTask[]
  variants: readonly BenchVariant[]
  execute: BenchExecutor
  concurrency?: number
  runs?: number
  timeoutMs?: number
  persist?: boolean
}): Effect.Effect<BenchRun, never> =>
  Effect.promise(async () => {
    const startedAt = Date.now()
    const id = `bench-${startedAt}-${Math.random().toString(36).slice(2, 6)}`
    const queue: Array<{ task: BenchTask; variant: BenchVariant; repetition: number }> = []
    for (const task of input.tasks) {
      for (const variant of input.variants)
        for (
          let repetition = 0;
          repetition < Math.max(1, input.runs ?? factoryConfig().bench.default_runs);
          repetition++
        )
          queue.push({ task, variant, repetition })
    }

    const limit = Math.max(1, input.concurrency ?? factoryConfig().bench.max_parallel)
    const results: BenchCellResult[] = []
    let cursor = 0

    const worker = async () => {
      while (cursor < queue.length) {
        const job = queue[cursor++]!
        const t0 = Date.now()
        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          const execution = withDetachedWorktree(job.task.repo, job.task.baseSha, (workdir) =>
            input.execute({
              task: job.task,
              variant: job.variant,
              workdir,
              signal: controller.signal,
            }),
          )
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => {
                controller.abort()
                reject(
                  new Error(
                    `benchmark cell exceeded ${input.timeoutMs ?? factoryConfig().bench.timeout_minutes * 60_000}ms`,
                  ),
                )
              },
              input.timeoutMs ?? factoryConfig().bench.timeout_minutes * 60_000,
            )
          })
          const outcome = await Promise.race([execution, timeout])
          results.push({
            ...outcome,
            taskId: job.task.id,
            slice: job.task.slice,
            variantId: job.variant.id,
            repetition: job.repetition,
            ranAt: Date.now(),
          })
        } catch (err) {
          results.push({
            taskId: job.task.id,
            slice: job.task.slice,
            variantId: job.variant.id,
            repetition: job.repetition,
            passed: false,
            criteriaPassed: 0,
            criteriaTotal: job.task.criteria.length,
            usd: 0,
            durationMs: Date.now() - t0,
            wasteWarnings: 0,
            error: err instanceof Error ? err.message : String(err),
            ranAt: Date.now(),
          })
        } finally {
          if (timer) clearTimeout(timer)
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, () => worker()))
    const summary = summarizeBenchRun(input.variants, results)
    const run: BenchRun = {
      id,
      startedAt,
      finishedAt: Date.now(),
      tasks: [...input.tasks],
      variants: [...input.variants],
      results,
      summary,
    }
    if (input.persist !== false) saveBenchRun(input.root, run)
    return run
  })

/** Render a compact Markdown/CLI comparison table for a BenchRun. */
export const formatBenchTable = (summary: readonly BenchVariantSummary[]): string => {
  const header = [
    "| Variant | Pass rate | Errors | Avg USD | USD / Pass | Avg Time | Waste | Pareto |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ]
  const rows = summary.map((s) => {
    const pct = `${(s.passRate * 100).toFixed(1)}% (${s.passed}/${s.tasks})`
    const cpp = s.costPerPassedTask === null ? "—" : `$${s.costPerPassedTask.toFixed(3)}`
    const sec = `${(s.avgDurationMs / 1000).toFixed(1)}s`
    return `| ${s.label} (${s.variantId}) | ${pct} | ${s.errors} | $${s.avgUsd.toFixed(3)} | ${cpp} | ${sec} | ${s.totalWasteWarnings} | ${s.paretoOptimal ? "YES" : "no"} |`
  })
  return [...header, ...rows].join("\n")
}
