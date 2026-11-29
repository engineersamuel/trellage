import { spawn } from "node:child_process"
import path from "node:path"
import { bunArguments, bunExecutable, sourceEnvironment } from "../index.ts"
import { executableOnPath } from "./requirements.ts"
import { parseRunArguments, prepareRun } from "./run.ts"

export interface WindowsUpgradePlan {
  readonly harness: boolean
  readonly skills: boolean
  readonly mode: "yes" | "dry-run" | "preview"
}

const usage =
  "usage: trx upgrade all [--yes | --dry-run] | trx upgrade claude [default] [--harness-only | --skills-only]"

/** Native Windows supports only Claude, so `upgrade all` covers its harness and the shared skill cache. */
export const windowsUpgradePlan = (args: readonly string[]): WindowsUpgradePlan => {
  const [target, ...rest] = args
  if (target === "all") {
    if (rest.length === 0) return { harness: true, skills: true, mode: "preview" }
    if (rest.length === 1 && rest[0] === "--yes") return { harness: true, skills: true, mode: "yes" }
    if (rest.length === 1 && rest[0] === "--dry-run") return { harness: true, skills: true, mode: "dry-run" }
    throw new Error(usage)
  }
  if (target !== "claude") throw new Error(`native Windows upgrades only claude; ${usage}`)
  const options = rest[0] === "default" ? rest.slice(1) : rest
  if (options.length === 0) return { harness: true, skills: true, mode: "yes" }
  if (options.length === 1 && options[0] === "--harness-only") return { harness: true, skills: false, mode: "yes" }
  if (options.length === 1 && options[0] === "--skills-only") return { harness: false, skills: true, mode: "yes" }
  throw new Error(usage)
}

const run = (command: string, args: readonly string[]): Promise<number> =>
  new Promise((resolve) => {
    const child = spawn(command, [...args], {
      env: sourceEnvironment(process.env),
      stdio: "inherit",
    })
    child.once("error", (error) => {
      console.error(`trx: ${command}: ${error.message}`)
      resolve(1)
    })
    child.once("exit", (status) => resolve(status ?? 1))
  })

const claudeBinary = async (): Promise<string> => {
  const prepared = await prepareRun(parseRunArguments(["claude", "default", "--dry-run"]))
  const binary = await executableOnPath(prepared.launch.command, process.env)
  if (!binary || !/\.(exe|com)$/i.test(binary))
    throw new Error("native Windows Claude requires a Claude Code .exe on PATH or TRELLAGE_CLAUDE_BIN")
  return binary
}

const upgrade = async (plan: WindowsUpgradePlan, root: string): Promise<number> => {
  const steps = [
    ...(plan.harness ? ["Update Claude Code: claude update"] : []),
    ...(plan.skills ? ["Refresh Native skills: trx skills update"] : []),
  ]
  if (plan.mode !== "yes") {
    console.log(["Native Windows upgrade plan:", ...steps.map((step) => `  ${step}`)].join("\n"))
    if (plan.mode === "preview") console.log("Rerun with --yes to apply.")
    return 0
  }
  let status = 0
  if (plan.harness) {
    console.error("trx: updating Claude Code")
    try {
      if ((await run(await claudeBinary(), ["update"])) !== 0) status = 1
    } catch (cause) {
      console.error(`trx: ${cause instanceof Error ? cause.message : String(cause)}`)
      status = 1
    }
  }
  if (plan.skills) {
    console.error("trx: refreshing Native skills")
    if ((await run(bunExecutable(), bunArguments(path.join(root, "scripts", "skills-update.ts")))) !== 0) status = 1
  }
  if (status !== 0) console.error("trx: some upgrade steps failed")
  return status
}

if (import.meta.main) {
  try {
    const root = process.env.TRELLAGE_RUN_SOURCE_ROOT
    if (!root) throw new Error("TRELLAGE_RUN_SOURCE_ROOT is required")
    process.exitCode = await upgrade(windowsUpgradePlan(process.argv.slice(2)), root)
  } catch (cause) {
    console.error(`trx: ${cause instanceof Error ? cause.message : String(cause)}`)
    process.exitCode = 1
  }
}
