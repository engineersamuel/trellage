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
  loadScorerCatalog,
  scoreCompletedThread,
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

test("computeOutcomeMetrics excludes abandoned cleaned worktrees when mergedThreadIds is given and separates deliveryUsd", () => {
  const threads: Thread[] = [
    {
      id: "t-merged",
      title: "Verified merge",
      createdAt: 0,
      mergedAt: 15 * 60_000,
      cleanedAt: 20 * 60_000,
      folderId: "f1",
      worktree: "/wt/1",
    },
    {
      id: "t-abandoned",
      title: "Cleaned but abandoned",
      createdAt: 0,
      cleanedAt: 10 * 60_000,
      folderId: "f1",
      worktree: "/wt/2",
    },
  ]
  const zero = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    calls: 0,
    aicReported: 0,
    aicEstimated: 0,
    aic: 0,
    usd: 0,
    unpricedCalls: 0,
  }
  const costs = new Map<string, AgentCost>([
    [
      "desk",
      {
        id: "desk",
        name: "desk",
        role: "coordinator",
        owner: "",
        step: "",
        harness: "copilot",
        own: { ...zero, usd: 8, calls: 4 },
        total: { ...zero, usd: 8, calls: 4 },
        byModel: {},
        children: [],
      },
    ],
    [
      "sub-t-merged",
      {
        id: "sub-t-merged",
        name: "sub",
        role: "sub-coordinator",
        owner: "desk",
        step: "",
        harness: "copilot",
        own: { ...zero, usd: 1, calls: 2 },
        total: { ...zero, usd: 3, calls: 4 },
        byModel: {},
        children: [],
      },
    ],
    [
      "w-1",
      {
        id: "w-1",
        name: "w-1",
        role: "worker",
        owner: "sub-t-merged",
        step: "implement",
        harness: "copilot",
        own: { ...zero, usd: 2, calls: 2 },
        total: { ...zero, usd: 2, calls: 2 },
        byModel: {},
        children: [],
      },
    ],
  ])

  const out = computeOutcomeMetrics({
    threads,
    costs,
    records: [],
    coordinatorTurns: 6,
    workerCount: 1,
    mergedThreadIds: new Set(["t-merged"]),
  })
  expect(out.mergedPrCount).toBe(1)
  expect(out.totalUsd).toBe(11)
  expect(out.costPerMergedPr).toBe(11)
  expect(out.deliveryUsd).toBe(3)
  expect(out.deliveryCostPerMergedPr).toBe(3)
  expect(out.medianCycleMinutes).toBe(15)
})

test("scorer catalog loads TOML metadata, gates N/A steps/no-diff, saves rationales, and scores threads", async () => {
  const workerSpecs = loadScorerCatalog("worker")
  const threadSpecs = loadScorerCatalog("thread")
  expect(workerSpecs.map((s) => s.id)).toEqual(["redundant-tests", "tool-efficiency", "silent-workaround"])
  expect(threadSpecs.map((s) => s.id)).toContain("stage-efficiency")

  const dir = mkdtempSync(path.join(tmpdir(), "sf-scorer-cat-"))
  const db = new ScorerDb(path.join(dir, "scorers.db"))
  const cfg = { ...factoryConfig(), scorers: { ...factoryConfig().scorers, sample_rate: 1 } }
  const askedQuestions: string[][] = []
  const fakeAsk: SystemOneFn = (async (req: { questions: Record<string, unknown> }) => {
    askedQuestions.push(Object.keys(req.questions))
    return {
      answers: {
        "tool-efficiency": { noul: 0.15 },
        "silent-workaround": { noul: 0.9 },
        "stage-efficiency": { noul: 0.25 },
      },
    }
  }) as unknown as SystemOneFn

  const workerRec = await Effect.runPromise(
    scoreCompletedWorker(
      {
        workerId: "w-plan-1",
        threadId: "t-1",
        folderId: "f1",
        step: "plan",
        task: "Plan feature",
        lastMessage: "Plan ready",
        configId: "cfg-1",
        promptsId: "p-1",
        store: {
          load: () => [
            ev(1, "tool.execution_start", { toolName: "view", arguments: { path: "a.ts" } }),
            ev(2, "tool.execution_start", { toolName: "view", arguments: { path: "a.ts" } }),
          ],
        },
        db,
        diff: [],
        at: 100,
      },
      cfg,
      { available: () => true, ask: fakeAsk, record: () => {} },
    ),
  )
  // redundant-tests is skipped (N/A) on plan step / no diff.
  expect(askedQuestions[0]).toEqual(["tool-efficiency", "silent-workaround"])
  expect(workerRec?.skippedScorers).toEqual(["redundant-tests"])
  expect(workerRec?.rationales?.["tool-efficiency"]).toContain("tool-efficiency failed")
  expect(db.get("w-plan-1")?.rationales?.["tool-efficiency"]).toContain("duplicate reads=1")

  const threadRec = await Effect.runPromise(
    scoreCompletedThread(
      {
        threadId: "t-1",
        folderId: "f1",
        title: "Add feature",
        configId: "cfg-1",
        promptsId: "p-1",
        workerRecords: workerRec ? [workerRec] : [],
        reviewRounds: 3,
        humanEscalations: 2,
        cycleMinutes: 45,
        merged: true,
        db,
        at: 200,
      },
      cfg,
      { available: () => true, ask: fakeAsk, record: () => {} },
    ),
  )
  expect(threadRec?.scope).toBe("thread")
  expect(threadRec?.scores).toEqual([{ id: "stage-efficiency", probability: 0.25, passed: false }])
  expect(threadRec?.metrics.warnings.some((w) => w.includes("review-fix loops"))).toBe(true)
  expect(db.get("thread:t-1")?.rationales?.["stage-efficiency"]).toContain("reviewRounds=3")
  db.close()
})
