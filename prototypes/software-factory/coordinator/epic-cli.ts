// `sf epic ...`: create, inspect, revise, approve, and track version-pinned Task-DAG epics.
import { readFileSync } from "node:fs"
import { Console, Effect } from "effect"
import type { EpicState } from "../shared/epic.ts"
import { formatEpicSummary } from "./src/epics.ts"

const base = process.env.SF_URL ?? "http://127.0.0.1:7700"
const keep = (e: unknown) => (e instanceof Error ? e : new Error(String(e)))

const json = <A = unknown>(endpoint: string, init?: RequestInit) =>
  Effect.tryPromise({
    try: async () => {
      const r = await fetch(`${base}${endpoint}`, {
        ...init,
        headers: { "content-type": "application/json", ...init?.headers },
      })
      if (!r.ok) throw new Error(`${r.status} ${await r.text()}`)
      return (await r.json()) as A
    },
    catch: keep,
  })

const USAGE = `sf epic: version-pinned Task-DAG epics above goal loops
  sf epic list
  sf epic show ID
  sf epic create <plan.json>
  sf epic revise ID <plan.json>
  sf epic request-approval ID
  sf epic dispatch ID`

export const epicCommand = (args: string[]) =>
  Effect.gen(function* () {
    const sub = args[0]
    if (!sub || sub === "-h" || sub === "--help") {
      yield* Console.log(USAGE)
      return
    }

    if (sub === "list") {
      const epics = yield* json<EpicState[]>("/api/epics")
      if (args.includes("--json")) {
        yield* Console.log(JSON.stringify(epics, null, 2))
        return
      }
      if (!epics.length) {
        yield* Console.log("No epics yet.")
        return
      }
      for (const e of epics) {
        const merged = e.nodes.filter((n) => n.status === "merged").length
        yield* Console.log(
          `${e.id}  v${e.planVersion}  ${e.planHash.slice(0, 12)}  ${e.status.padEnd(17)}  ${merged}/${e.nodes.length} merged  ${e.title}`,
        )
      }
      return
    }

    if (sub === "show" || sub === "status") {
      const id = args[1]
      if (!id) throw new Error("sf epic show requires ID")
      const epic = yield* json<EpicState>(`/api/epics/${encodeURIComponent(id)}`)
      yield* Console.log(args.includes("--json") ? JSON.stringify(epic, null, 2) : formatEpicSummary(epic))
      return
    }

    if (sub === "create") {
      const file = args[1]
      if (!file) throw new Error("sf epic create requires <plan.json>")
      const body = readFileSync(file, "utf8")
      const epic = yield* json<EpicState>("/api/epics", { method: "POST", body })
      yield* Console.log(formatEpicSummary(epic))
      return
    }

    if (sub === "revise") {
      const id = args[1]
      const file = args[2]
      if (!id || !file) throw new Error("sf epic revise requires ID <plan.json>")
      const body = readFileSync(file, "utf8")
      const epic = yield* json<EpicState>(`/api/epics/${encodeURIComponent(id)}`, { method: "PATCH", body })
      yield* Console.log(formatEpicSummary(epic))
      return
    }

    if (sub === "request-approval") {
      const id = args[1]
      if (!id) throw new Error("sf epic request-approval requires ID")
      const res = yield* json<{ epic: EpicState; approval: { id: string; title: string } }>(
        `/api/epics/${encodeURIComponent(id)}/request-approval`,
        { method: "POST" },
      )
      yield* Console.log(formatEpicSummary(res.epic))
      yield* Console.log(`Human approval requested: ${res.approval.id} (${res.approval.title})`)
      return
    }

    if (sub === "approve")
      throw new Error("Epic approval must use the human approval card. Run `sf epic request-approval ID` to open one.")

    if (sub === "dispatch") {
      const id = args[1]
      if (!id) throw new Error("sf epic dispatch requires ID")
      const res = yield* json<{ epic: EpicState; dispatched: string[] }>(
        `/api/epics/${encodeURIComponent(id)}/dispatch`,
        { method: "POST" },
      )
      yield* Console.log(formatEpicSummary(res.epic))
      if (res.dispatched.length) yield* Console.log(`Dispatched nodes: ${res.dispatched.join(", ")}`)
      return
    }

    throw new Error(`unknown epic subcommand "${sub}"\n${USAGE}`)
  })
