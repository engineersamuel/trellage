import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { factoryConfig } from "../src/config.ts"
import type { AgentCost } from "../src/costs.ts"
import type { FeedEvent } from "../src/factory.ts"
import {
  ScorerDb,
  analyzeWorkerWaste,
  computeOutcomeMetrics,
  scoreCompletedWorker,
  shouldSampleWorker,
  type SystemOneFn,
} from "../src/scorers.ts"
import type { Thread } from "../src/threads.ts"

const ev = (seq: number, type: string, data: unknown): FeedEvent => ({
  seq,
  workerId: "w-1",
  type,
  agentId: null,
  timestamp: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
  data,
})

test("analyzeWorkerWaste detects duplicate identical reads, repeated failing commands, and high test-to-code ratio", () => {
  const events: FeedEvent[] = [
    ev(1, "tool.execution_start", {
      toolCallId: "c1",
      toolName: "view",
      arguments: { path: "src/a.ts" },
    }),
    ev(2, "tool.execution_complete", { toolCallId: "c1", success: true }),
    ev(3, "tool.execution_start", {
      toolCallId: "c2",
      toolName: "view",
      arguments: { path: "src/a.ts" },
    }),
    ev(4, "tool.execution_complete", { toolCallId: "c2", success: true }),
    ev(5, "tool.execution_start", {
      toolCallId: "c3",
      toolName: "view",
      arguments: { path: "src/a.ts" },
    }),
    ev(6, "tool.execution_complete", { toolCallId: "c3", success: true }),
    ev(7, "tool.execution_start", {
      toolCallId: "s1",
      toolName: "bash",
      arguments: { command: "bun test" },
    }),
    ev(8, "tool.execution_complete", { toolCallId: "s1", success: false }),
    ev(9, "tool.execution_start", {
      toolCallId: "s2",
      toolName: "bash",
      arguments: { command: "bun  test" },
    }),
    ev(10, "tool.execution_complete", { toolCallId: "s2", exitCode: 1 }),
    ev(11, "tool.execution_start", {
      toolCallId: "s3",
      toolName: "bash",
      arguments: { command: "bun test" },
    }),
    ev(12, "tool.execution_complete", { toolCallId: "s3", isError: true }),
  ]
  const diff = [
    { path: "src/a.ts", added: 8, removed: 2 },
    { path: "test/a.test.ts", added: 60, removed: 0 },
  ]
  const m = analyzeWorkerWaste(events, diff, factoryConfig())
  expect(m.toolCalls).toBe(6)
  expect(m.failedToolCalls).toBe(3)
  expect(m.duplicateReads).toBe(2)
  expect(m.maxDuplicateReads).toBe(3)
  expect(m.repeatedFailingCommands).toBe(2)
  expect(m.maxRepeatedFails).toBe(3)
  expect(m.testLines).toBe(60)
  expect(m.codeLines).toBe(10)
  expect(m.testToCodeRatio).toBe(6)
  expect(m.warnings).toHaveLength(3)
})

test("shouldSampleWorker is deterministic and respects edge rates", () => {
  expect(shouldSampleWorker("w-1", 0)).toBe(false)
  expect(shouldSampleWorker("w-1", 1)).toBe(true)
  expect(shouldSampleWorker("w-stable", 0.5)).toBe(shouldSampleWorker("w-stable", 0.5))
})

test("scoreCompletedWorker persists deterministic metrics and sampled single-axis Jev scores with snapshot attribution", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "sf-scorers-"))
  const db = new ScorerDb(path.join(dir, "scorers.db"))
  const recorded: string[] = []
  const ask: SystemOneFn = async () =>
    ({
      answers: {
        "redundant-tests": { noul: 0.2 },
        "tool-efficiency": { noul: 0.8 },
        "silent-workaround": { noul: 0.9 },
      },
    }) as never
  const cfg = { ...factoryConfig(), scorers: { ...factoryConfig().scorers, sample_rate: 1 } }
  const rec = await Effect.runPromise(
    scoreCompletedWorker(
      {
        workerId: "w-42",
        threadId: "t-1",
        folderId: "f-1",
        step: "implement",
        task: "Fix bug",
        lastMessage: "Done",
        configId: "cfg-1",
        promptsId: "prm-1",
        store: {
          load: () => [
            ev(1, "tool.execution_start", {
              toolCallId: "a",
              toolName: "view",
              arguments: { path: "x.ts" },
            }),
          ],
        },
        db,
        diff: [{ path: "src/x.ts", added: 5, removed: 1 }],
        at: 1000,
      },
      cfg,
      { available: () => true, ask, record: (c) => recorded.push(c.prompt) },
    ),
  )
  expect(rec).not.toBeNull()
  expect(rec!.sampled).toBe(true)
  expect(rec!.scores).toEqual([
    { id: "redundant-tests", probability: 0.2, passed: false },
    { id: "tool-efficiency", probability: 0.8, passed: true },
    { id: "silent-workaround", probability: 0.9, passed: true },
  ])
  expect(recorded).toEqual([
    "jev/scorers/redundant-tests",
    "jev/scorers/tool-efficiency",
    "jev/scorers/silent-workaround",
  ])
  const stored = db.get("w-42")
  expect(stored?.promptsId).toBe("prm-1")
  expect(stored?.configId).toBe("cfg-1")
  expect(db.list({ promptsId: "prm-1" })).toHaveLength(1)
  db.close()
})

test("computeOutcomeMetrics normalizes cost per merged PR, cycle time, coordinator turns per worker, and pass rates", () => {
  const zero = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    calls: 1,
    aicReported: 0,
    aicEstimated: 0,
    aic: 0,
    usd: 0,
    unpricedCalls: 0,
  }
  const costs = new Map<string, AgentCost>([
    [
      "a",
      {
        id: "a",
        name: "a",
        role: "worker",
        owner: "",
        step: "implement",
        harness: "copilot",
        own: { ...zero, usd: 4 },
        total: { ...zero, usd: 4 },
        byModel: {},
        children: [],
      },
    ],
    [
      "b",
      {
        id: "b",
        name: "b",
        role: "worker",
        owner: "",
        step: "implement",
        harness: "copilot",
        own: { ...zero, usd: 6 },
        total: { ...zero, usd: 6 },
        byModel: {},
        children: [],
      },
    ],
  ])
  const threads: Thread[] = [
    { id: "t1", folderId: "f1", title: "one", worktree: "/wt/1", createdAt: 0, cleanedAt: 600_000 },
    {
      id: "t2",
      folderId: "f1",
      title: "two",
      worktree: "/wt/2",
      createdAt: 0,
      cleanedAt: 1_800_000,
    },
    { id: "t3", folderId: "f1", title: "open", worktree: "/wt/3", createdAt: 0 },
  ]
  const out = computeOutcomeMetrics({
    threads,
    costs,
    coordinatorTurns: 20,
    workerCount: 5,
    records: [
      {
        worker: "w1",
        threadId: "t1",
        folderId: "f1",
        step: "implement",
        configId: null,
        promptsId: null,
        at: 1,
        sampled: true,
        metrics: analyzeWorkerWaste([], []),
        scores: [
          { id: "redundant-tests", probability: 0.9, passed: true },
          { id: "tool-efficiency", probability: 0.2, passed: false },
          { id: "silent-workaround", probability: 0.8, passed: true },
        ],
      },
    ],
  })
  expect(out.mergedPrCount).toBe(2)
  expect(out.totalUsd).toBe(10)
  expect(out.costPerMergedPr).toBe(5)
  expect(out.medianCycleMinutes).toBe(10)
  expect(out.p90CycleMinutes).toBe(30)
  expect(out.coordinatorTurnsPerWorker).toBe(4)
  expect(out.scorerPassRates["redundant-tests"].rate).toBe(1)
  expect(out.scorerPassRates["tool-efficiency"].rate).toBe(0)
})
