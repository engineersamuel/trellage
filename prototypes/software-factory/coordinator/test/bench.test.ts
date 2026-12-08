import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  addBenchTask,
  classifyTaskSlice,
  formatBenchTable,
  listBenchRuns,
  loadBenchTasks,
  runBenchSuite,
  sliceThreshold,
  summarizeBenchRun,
  type BenchVariant,
} from "../src/bench.ts"
import { factoryConfig } from "../src/config.ts"

describe("Feature #1: per-slice Jev routing and counterfactual bench", () => {
  test("classifyTaskSlice and sliceThreshold map slices to distinct thresholds", () => {
    const cfg = factoryConfig()
    expect(classifyTaskSlice("Update README installation docs")).toBe("docs")
    expect(classifyTaskSlice("Add unit tests for parser")).toBe("tests")
    expect(classifyTaskSlice("Fix OAuth token validation vulnerability")).toBe("security")
    expect(classifyTaskSlice("Fix sidebar CSS layout", "ui")).toBe("frontend")
    expect(classifyTaskSlice("Refactor helper extraction")).toBe("refactor")
    expect(classifyTaskSlice("Add retry backoff to worker pool")).toBe("backend")

    expect(sliceThreshold("docs", cfg)).toBeLessThan(sliceThreshold("backend", cfg))
    expect(sliceThreshold("security", cfg)).toBeGreaterThan(sliceThreshold("backend", cfg))
  })

  test("runBenchSuite replays variants in isolated git worktrees and computes Pareto frontier", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "sf-bench-state-"))
    const repo = mkdtempSync(path.join(tmpdir(), "sf-bench-repo-"))
    execFileSync("git", ["init", "-q"], { cwd: repo })
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo })
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo })
    writeFileSync(path.join(repo, "app.txt"), "v1\n")
    execFileSync("git", ["add", "app.txt"], { cwd: repo })
    execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: repo })
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repo,
      encoding: "utf8",
    }).trim()
    // Advance main so counterfactual replay proves checkout at baseSha
    writeFileSync(path.join(repo, "app.txt"), "v2\n")
    execFileSync("git", ["commit", "-q", "-am", "later"], { cwd: repo })

    const task = addBenchTask(root, {
      id: "task-1",
      title: "Fix README",
      repo,
      baseSha,
      request: "Update README docs",
      criteria: ["doc updated"],
    })
    expect(task.slice).toBe("docs")
    expect(loadBenchTasks(root).length).toBe(1)

    const variants: BenchVariant[] = [
      { id: "fast", label: "Small model", model: "haiku" },
      { id: "big", label: "Large model", model: "opus" },
      { id: "dominated", label: "Slow expensive", model: "slow-opus" },
    ]

    const seenContents: string[] = []
    const run = await Effect.runPromise(
      runBenchSuite({
        root,
        tasks: [task],
        variants,
        concurrency: 2,
        runs: 1,
        timeoutMs: 30_000,
        execute: async ({ variant, workdir }) => {
          seenContents.push(readFileSync(path.join(workdir, "app.txt"), "utf8").trim())
          expect(workdir).not.toBe(repo)
          if (variant.id === "fast")
            return {
              passed: true,
              criteriaPassed: 1,
              criteriaTotal: 1,
              usd: 0.1,
              durationMs: 1000,
              wasteWarnings: 0,
            }
          if (variant.id === "big")
            return {
              passed: true,
              criteriaPassed: 1,
              criteriaTotal: 1,
              usd: 0.8,
              durationMs: 2500,
              wasteWarnings: 0,
            }
          return {
            passed: false,
            criteriaPassed: 0,
            criteriaTotal: 1,
            usd: 1.2,
            durationMs: 5000,
            wasteWarnings: 2,
          }
        },
      }),
    )

    expect(seenContents).toEqual(["v1", "v1", "v1"])
    expect(run.results.length).toBe(3)
    const fast = run.summary.find((s) => s.variantId === "fast")!
    const big = run.summary.find((s) => s.variantId === "big")!
    const dom = run.summary.find((s) => s.variantId === "dominated")!
    expect(fast.paretoOptimal).toBe(true)
    expect(fast.costPerPassedTask).toBe(0.1)
    expect(big.paretoOptimal).toBe(false)
    expect(dom.paretoOptimal).toBe(false)

    const table = formatBenchTable(run.summary)
    expect(table).toContain("Small model (fast)")
    expect(table).toContain("YES")

    expect(listBenchRuns(root).length).toBe(1)
    expect(existsSync(path.join(repo, "app.txt"))).toBe(true)
    expect(readFileSync(path.join(repo, "app.txt"), "utf8").trim()).toBe("v2")
  })

  test("invalid repository paths fail closed and failed runs do not improve cost or time metrics", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "sf-bench-invalid-state-"))
    const repo = mkdtempSync(path.join(tmpdir(), "sf-bench-not-git-"))
    const task = addBenchTask(root, {
      id: "invalid-base",
      title: "Invalid repository",
      repo,
      baseSha: "a".repeat(40),
      request: "Change a file",
      criteria: ["the file changes"],
    })
    let executed = false
    const run = await Effect.runPromise(
      runBenchSuite({
        root,
        tasks: [task],
        variants: [{ id: "candidate", label: "Candidate" }],
        runs: 1,
        timeoutMs: 1000,
        execute: async () => {
          executed = true
          return { passed: true, criteriaPassed: 1, criteriaTotal: 1, usd: 0, durationMs: 1 }
        },
      }),
    )
    expect(executed).toBe(false)
    expect(run.results[0]?.error).toContain("not a Git worktree")
    expect(run.summary[0]).toMatchObject({
      tasks: 1,
      completed: 0,
      errors: 1,
      totalUsd: 0,
      avgUsd: 0,
      avgDurationMs: 0,
      paretoOptimal: false,
    })

    const summary = summarizeBenchRun(
      [{ id: "bad", label: "Bad" }],
      [
        {
          taskId: task.id,
          slice: task.slice,
          variantId: "bad",
          repetition: 0,
          ranAt: Date.now(),
          passed: false,
          criteriaPassed: 0,
          criteriaTotal: 1,
          usd: 0,
          durationMs: 100,
          error: "executor crashed",
        },
      ],
    )
    expect(summary[0]).toMatchObject({
      errors: 1,
      completed: 0,
      avgUsd: 0,
      avgDurationMs: 0,
      paretoOptimal: false,
    })
  })
})
