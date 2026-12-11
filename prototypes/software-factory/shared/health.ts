import { Schema } from "effect"

export const ScorerScope = Schema.Literals(["worker", "thread"])
export type ScorerScope = typeof ScorerScope.Type

export const SingleAxisScore = Schema.Struct({
  id: Schema.String,
  probability: Schema.Number,
  passed: Schema.Boolean,
})
export type SingleAxisScore = typeof SingleAxisScore.Type

export const WorkerWasteMetrics = Schema.Struct({
  toolCalls: Schema.Number,
  failedToolCalls: Schema.Number,
  duplicateReads: Schema.Number,
  maxDuplicateReads: Schema.Number,
  duplicateReadPaths: Schema.Array(Schema.String),
  repeatedFailingCommands: Schema.Number,
  maxRepeatedFails: Schema.Number,
  repeatedFailCommands: Schema.Array(Schema.String),
  testLines: Schema.Number,
  codeLines: Schema.Number,
  testToCodeRatio: Schema.NullOr(Schema.Number),
  warnings: Schema.Array(Schema.String),
})
export type WorkerWasteMetrics = typeof WorkerWasteMetrics.Type

export const WorkerWasteRecord = Schema.Struct({
  worker: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  folderId: Schema.NullOr(Schema.String),
  step: Schema.NullOr(Schema.String),
  configId: Schema.NullOr(Schema.String),
  promptsId: Schema.NullOr(Schema.String),
  at: Schema.Number,
  metrics: WorkerWasteMetrics,
  sampled: Schema.Boolean,
  scores: Schema.Array(SingleAxisScore),
  scope: Schema.optionalKey(ScorerScope),
  rationales: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  skippedScorers: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type WorkerWasteRecord = typeof WorkerWasteRecord.Type

export const ScorerPassRate = Schema.Struct({
  total: Schema.Number,
  passed: Schema.Number,
  rate: Schema.NullOr(Schema.Number),
})
export type ScorerPassRate = typeof ScorerPassRate.Type

export const OutcomeMetrics = Schema.Struct({
  mergedPrCount: Schema.Number,
  totalUsd: Schema.Number,
  costPerMergedPr: Schema.NullOr(Schema.Number),
  deliveryUsd: Schema.Number,
  deliveryCostPerMergedPr: Schema.NullOr(Schema.Number),
  medianCycleMinutes: Schema.NullOr(Schema.Number),
  p90CycleMinutes: Schema.NullOr(Schema.Number),
  coordinatorTurns: Schema.Number,
  workerCount: Schema.Number,
  coordinatorTurnsPerWorker: Schema.NullOr(Schema.Number),
  workersScored: Schema.Number,
  workersWithWasteWarnings: Schema.Number,
  scorerPassRates: Schema.Record(Schema.String, ScorerPassRate),
})
export type OutcomeMetrics = typeof OutcomeMetrics.Type

export const SnapshotMetrics = Schema.Struct({
  key: Schema.String,
  promptsId: Schema.NullOr(Schema.String),
  configId: Schema.NullOr(Schema.String),
  firstSeenAt: Schema.Number,
  lastSeenAt: Schema.Number,
  workers: Schema.Number,
  failures: Schema.Number,
  passRate: Schema.Number,
  wasteWarnings: Schema.Number,
  escapes: Schema.Number,
})
export type SnapshotMetrics = typeof SnapshotMetrics.Type

export const SnapshotRegression = Schema.Struct({
  current: SnapshotMetrics,
  previous: SnapshotMetrics,
  passRateDrop: Schema.Number,
  newEscapes: Schema.Number,
  recommendation: Schema.String,
})
export type SnapshotRegression = typeof SnapshotRegression.Type

export const SnapshotReport = Schema.Struct({
  snapshots: Schema.Array(SnapshotMetrics),
  regressions: Schema.Array(SnapshotRegression),
})
export type SnapshotReport = typeof SnapshotReport.Type
