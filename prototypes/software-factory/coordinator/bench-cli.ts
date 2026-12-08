// CLI subcommands for `sf bench`: curate tasks, capture from historical threads, and inspect counterfactual runs.
import { Console, Effect } from "effect"
import { formatBenchTable, type BenchRun, type BenchTask } from "./src/bench.ts"

type JsonFn = <A = unknown>(path: string, init?: RequestInit) => Effect.Effect<A, Error>

export const benchCommand = (json: JsonFn, args: string[]): Effect.Effect<void, Error> => {
  const [sub, ...rest] = args
  switch (sub) {
    case "tasks":
      return json<BenchTask[]>("/api/bench/tasks").pipe(
        Effect.flatMap((tasks) =>
          Console.log(
            tasks.length === 0
              ? "no benchmark tasks saved (capture one with `sf bench capture <threadId>`)"
              : tasks.map((t) => `${t.id}  [${t.slice}]  ${t.title}  (${t.repo}@${t.baseSha.slice(0, 8)})`).join("\n"),
          ),
        ),
      )
    case "capture": {
      const threadId = rest[0]
      if (!threadId) return Effect.fail(new Error("usage: sf bench capture <threadId> [taskId]"))
      return json<BenchTask>("/api/bench/tasks", {
        method: "POST",
        body: JSON.stringify({ threadId, ...(rest[1] ? { id: rest[1] } : {}) }),
      }).pipe(Effect.flatMap((t) => Console.log(`captured ${t.id} [${t.slice}] (${t.baseSha.slice(0, 8)})`)))
    }
    case "runs":
      return json<BenchRun[]>("/api/bench/runs").pipe(
        Effect.flatMap((runs) =>
          Console.log(
            runs.length === 0
              ? "no benchmark runs yet"
              : runs
                  .map(
                    (r) =>
                      `${r.id}  ${new Date(r.startedAt).toISOString()}  tasks=${r.tasks.length} variants=${r.variants.length}\n${formatBenchTable(r.summary)}`,
                  )
                  .join("\n\n"),
          ),
        ),
      )
    case "run":
      return json<BenchRun>("/api/bench/runs", {
        method: "POST",
        body: JSON.stringify(rest.length ? { taskIds: rest } : {}),
      }).pipe(
        Effect.flatMap((run) =>
          Console.log(
            `benchmark ${run.id}  tasks=${run.tasks.length} variants=${run.variants.length}\n${formatBenchTable(run.summary)}`,
          ),
        ),
      )
    default:
      return Effect.fail(
        new Error(
          "usage: sf bench tasks | sf bench capture <threadId> [taskId] | sf bench run [taskId...] | sf bench runs",
        ),
      )
  }
}
