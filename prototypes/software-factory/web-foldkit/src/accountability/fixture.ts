// Payloads shaped like the coordinator's real /api/accountability/* replies: field names and types come from
// shared/accountability.ts (the schemas the routes in coordinator/src/accountability.ts serialize).
import {
  CONTROLS,
  type Calibration,
  type Grade,
  type OutcomeMetrics,
  type ScorerList,
  type SeriesPoint,
  type SnapshotReport,
} from "./domain"

export const NOW = Date.parse("2026-11-24T12:00:00.000Z")

export const series: ReadonlyArray<SeriesPoint> = [
  { bucket: "2026-11-20", value: "gpt", score: 0.5, n: 2 },
  { bucket: "2026-11-21", value: "gpt", score: 0.75, n: 4 },
  { bucket: "2026-11-20", value: "opus", score: 1, n: 1 },
  { bucket: "2026-11-21", value: "opus", score: 0.25, n: 4 },
]

const pass = { result: "pass" } as const
const controls: Grade["controls"] = {
  "3.1": pass,
  "3.5": { result: "fail", value: 2.5 },
  "4.2": pass,
  "4.6": { result: "pass", p: 0.9 },
  "4.7": { result: "pass", p: 0.8 },
  "4.8": pass,
  "4.9": pass,
  "5.2/6.3": { result: "unknown" },
  "5.5": { result: "n/a" },
}

export const grade = (worker: string, score: number, step = "implement"): Grade => ({
  worker,
  owner: "coordinator",
  thread: "t1",
  goal: null,
  folderId: "trellage",
  repo: "trellage",
  step,
  model: "gpt",
  harness: "claude",
  modelSource: "proxy",
  roleCardSha256: null,
  startedAt: NOW - 3_600_000,
  stoppedAt: NOW - 60_000,
  costUsd: 1.25,
  budgetUsd: 2,
  controls,
  score,
  engine: "jev",
  graderVersion: "1",
  gradedAt: NOW,
  extract: "",
})

export const calibration: ReadonlyArray<Calibration> = CONTROLS.map(({ id }) =>
  id === "3.5"
    ? { control: id, labels: 20, agree: 16, agreement: 0.8, calibrated: true }
    : { control: id, labels: 3, agree: 2, agreement: 2 / 3, calibrated: false },
)

export const outcomeMetrics: OutcomeMetrics = {
  mergedPrCount: 6,
  totalUsd: 42.5,
  costPerMergedPr: 7.08,
  deliveryUsd: 18.0,
  deliveryCostPerMergedPr: 3.0,
  medianCycleMinutes: 18,
  p90CycleMinutes: 44,
  coordinatorTurns: 17,
  workerCount: 12,
  coordinatorTurnsPerWorker: 1.4,
  workersScored: 12,
  workersWithWasteWarnings: 3,
  scorerPassRates: {
    "redundant-tests": { passed: 10, total: 12, rate: 10 / 12 },
    "tool-efficiency": { passed: 9, total: 12, rate: 0.75 },
    "silent-workaround": { passed: 12, total: 12, rate: 1 },
    "stage-efficiency": { passed: 5, total: 6, rate: 5 / 6 },
  },
}

const emptyWasteMetrics = {
  toolCalls: 12,
  failedToolCalls: 1,
  duplicateReads: 0,
  maxDuplicateReads: 1,
  duplicateReadPaths: [],
  repeatedFailingCommands: 0,
  maxRepeatedFails: 0,
  repeatedFailCommands: [],
  testLines: 140,
  codeLines: 40,
  testToCodeRatio: 3.5,
  warnings: ["test-to-code ratio 3.5x"],
}

export const scorerRecords: ScorerList = [
  {
    worker: "sub-t1-w2",
    threadId: "t1",
    folderId: "trellage",
    step: "implement",
    configId: "c-v1",
    promptsId: "p-v2",
    at: NOW - 120_000,
    metrics: emptyWasteMetrics,
    sampled: true,
    scope: "worker",
    scores: [
      { id: "redundant-tests", probability: 0.35, passed: false },
      { id: "tool-efficiency", probability: 0.88, passed: true },
    ],
    rationales: {
      "redundant-tests": "Added three overlapping unit tests for the same parser branch.",
    },
    skippedScorers: ["silent-workaround"],
  },
  {
    worker: "thread:t1",
    threadId: "t1",
    folderId: "trellage",
    step: "thread",
    configId: "c-v1",
    promptsId: "p-v2",
    at: NOW - 60_000,
    metrics: { ...emptyWasteMetrics, warnings: [] },
    sampled: true,
    scope: "thread",
    scores: [{ id: "stage-efficiency", probability: 0.41, passed: false }],
    rationales: {
      "stage-efficiency": "Review bounced twice due to missing lint check before PR.",
    },
  },
]

const currentSnapshot = {
  promptsId: "p-v2",
  configId: "c-v1",
  key: "p-v2/c-v1",
  workers: 10,
  failures: 4,
  passRate: 0.6,
  wasteWarnings: 3,
  escapes: 1,
  firstSeenAt: NOW - 86_400_000,
  lastSeenAt: NOW,
}

const previousSnapshot = {
  promptsId: "p-v1",
  configId: "c-v1",
  key: "p-v1/c-v1",
  workers: 12,
  failures: 1,
  passRate: 0.92,
  wasteWarnings: 0,
  escapes: 0,
  firstSeenAt: NOW - 172_800_000,
  lastSeenAt: NOW - 86_400_000,
}

export const snapshotReport: SnapshotReport = {
  snapshots: [currentSnapshot, previousSnapshot],
  regressions: [
    {
      current: currentSnapshot,
      previous: previousSnapshot,
      passRateDrop: 0.32,
      newEscapes: 1,
      recommendation: "Consider rolling back p-v2/c-v1 to p-v1/c-v1: pass rate dropped 32%.",
    },
  ],
}
