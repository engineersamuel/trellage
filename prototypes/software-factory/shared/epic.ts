// Shared Effect schemas for version-pinned Task-DAG Epics (Move-37 insight #4).
import { Schema } from "effect"

export const TaskNodeStatusSchema = Schema.Literals(["pending", "running", "pr_open", "merged", "failed", "blocked"])
export type TaskNodeStatus = typeof TaskNodeStatusSchema.Type

export const TaskNodeSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  prompt: Schema.String,
  dependsOn: Schema.Array(Schema.String),
  baseBranch: Schema.optionalKey(Schema.String),
  status: TaskNodeStatusSchema,
  threadId: Schema.optionalKey(Schema.String),
  prUrl: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  startedAt: Schema.optionalKey(Schema.Number),
  finishedAt: Schema.optionalKey(Schema.Number),
})
export type TaskNode = typeof TaskNodeSchema.Type

export const EpicStatusSchema = Schema.Literals(["draft", "awaiting_approval", "running", "done", "paused", "failed"])
export type EpicStatus = typeof EpicStatusSchema.Type

export const EpicStateSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  folderId: Schema.String,
  maxParallel: Schema.Int,
  planVersion: Schema.Int,
  planHash: Schema.String,
  approvedHash: Schema.NullOr(Schema.String),
  approvalId: Schema.NullOr(Schema.String),
  status: EpicStatusSchema,
  nodes: Schema.Array(TaskNodeSchema),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
})
export type EpicState = typeof EpicStateSchema.Type

export const decodeEpicState = Schema.decodeUnknownExit(EpicStateSchema)
