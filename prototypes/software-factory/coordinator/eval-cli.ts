// `sf eval ...`: inspect frozen-finding fixtures and replay candidate model/prompt arms.
import { readFileSync } from "node:fs"
import { Console, Effect } from "effect"
import { formatArmTable, type ArmEvalRun, type EvalArm, type FrozenFinding } from "./src/armEval.ts"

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

const USAGE = `sf eval: frozen-finding fixture store and arm-replay evaluation
  sf eval fixtures [--source code-review|security|evaluate] [--limit N]
  sf eval history [--limit N]
  sf eval run --arms <json-or-file> [--source ...] [--limit N]`

const flagValue = (args: string[], flag: string): string | undefined => {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : undefined
}

const parseArms = (raw: string): EvalArm[] => {
  const text = raw.trim().startsWith("[") ? raw : readFileSync(raw, "utf8")
  const parsed = JSON.parse(text)
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("--arms must be a non-empty JSON array of arms")
  return parsed as EvalArm[]
}

export const evalCommand = (args: string[]) =>
  Effect.gen(function* () {
    const sub = args[0]
    if (!sub || sub === "-h" || sub === "--help") {
      yield* Console.log(USAGE)
      return
    }

    if (sub === "fixtures") {
      const source = flagValue(args, "--source")
      const limit = flagValue(args, "--limit")
      const q = new URLSearchParams()
      if (source) q.set("source", source)
      if (limit) q.set("limit", limit)
      const list = yield* json<FrozenFinding[]>(`/api/eval/fixtures${q.size ? `?${q}` : ""}`)
      if (args.includes("--json")) {
        yield* Console.log(JSON.stringify(list, null, 2))
        return
      }
      if (!list.length) {
        yield* Console.log("No frozen findings recorded yet.")
        return
      }
      for (const f of list) {
        yield* Console.log(
          `${f.id}  ${f.source.padEnd(11)}  ${f.severity.padEnd(8)}  ${f.expectedAction.padEnd(7)}  ${f.baseSha.slice(0, 8)}  ${f.finding.title}`,
        )
      }
      return
    }

    if (sub === "history") {
      const limit = flagValue(args, "--limit")
      const runs = yield* json<ArmEvalRun[]>(`/api/eval/runs${limit ? `?limit=${limit}` : ""}`)
      if (args.includes("--json")) {
        yield* Console.log(JSON.stringify(runs, null, 2))
        return
      }
      if (!runs.length) {
        yield* Console.log("No arm-eval runs recorded yet.")
        return
      }
      for (const r of runs) {
        yield* Console.log(`\n## ${r.id} (${r.at}, ${r.fixtureCount} fixtures)`)
        yield* Console.log(formatArmTable(r.summaries))
      }
      return
    }

    if (sub === "run") {
      const armsArg = flagValue(args, "--arms")
      if (!armsArg) throw new Error("sf eval run requires --arms <json-or-file>")
      const arms = parseArms(armsArg)
      const source = flagValue(args, "--source")
      const limit = flagValue(args, "--limit")
      const run = yield* json<ArmEvalRun>("/api/eval/run", {
        method: "POST",
        body: JSON.stringify({
          arms,
          ...(source ? { source } : {}),
          ...(limit ? { limit: Number(limit) } : {}),
        }),
      })
      if (args.includes("--json")) {
        yield* Console.log(JSON.stringify(run, null, 2))
        return
      }
      yield* Console.log(`Run ${run.id} (${run.fixtureCount} fixtures):`)
      yield* Console.log(formatArmTable(run.summaries))
      return
    }

    throw new Error(`unknown eval subcommand "${sub}"\n${USAGE}`)
  })
