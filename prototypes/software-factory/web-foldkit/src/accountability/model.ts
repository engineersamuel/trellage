import { Schema } from "effect"
import { Dialog } from "@foldkit/ui"
import {
  Bucket,
  CalibrationAsyncData,
  Dimension,
  OutcomeMetricsAsyncData,
  ScorerListAsyncData,
  SeriesAsyncData,
  SnapshotReportAsyncData,
  Tab,
  TableAsyncData,
  WorkerPageAsyncData,
} from "./domain"

export const Model = Schema.Struct({
  dialog: Dialog.Model,
  tab: Tab,
  dimension: Dimension,
  bucket: Bucket,
  /** Date range as YYYY-MM-DD; empty is no bound. */
  from: Schema.String,
  to: Schema.String,
  /** "score" or a control id. */
  control: Schema.String,
  series: SeriesAsyncData.schema,
  table: TableAsyncData.schema,
  /** The lowest-scoring workers in the range. */
  worst: WorkerPageAsyncData.schema,
  calibration: CalibrationAsyncData.schema,
  /** Why the last label was not saved. */
  maybeLabelError: Schema.Option(Schema.String),
  /** Factory health: outcome metrics, waste scorers, and R31 snapshot regressions. */
  outcomes: OutcomeMetricsAsyncData.schema,
  scorers: ScorerListAsyncData.schema,
  snapshots: SnapshotReportAsyncData.schema,
})
export type Model = typeof Model.Type
