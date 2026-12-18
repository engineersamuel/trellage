import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import path from "node:path"
import { Predicate } from "effect"
import { mirrorHostCopilotMcps, resolveAntigravityHostHome } from "./antigravity-mcp.ts"
import { startAntigravityProxy } from "./antigravity-proxy.ts"
import { executableOnPath } from "./requirements.ts"

const ANTIGRAVITY_DEFAULT_MODEL = "gemini-4-neon"

const ANTIGRAVITY_DEFAULT_EFFORT = "high"

const ANTIGRAVITY_USAGE = [
  "Usage: trx run antigravity [--model MODEL] [--effort LEVEL] [-- AGY_ARGS...]",
  "Uses host Antigravity configuration (mirroring host Copilot MCPs); Trellage profiles and isolation are not supported.",
].join("\n")

export type AntigravityParsedArguments =
  | { readonly kind: "help" }
  | {
      readonly kind: "run"
      readonly model: string
      readonly effort: string
      readonly forwarded: readonly string[]
    }

const isOptionValue = (value: string | undefined): value is string =>
  value !== undefined && value !== "" && !value.startsWith("-")

const validateForwardedArguments = (forwarded: readonly string[]): readonly string[] => {
  for (const argument of forwarded) {
    if (
      argument === "--model" ||
      argument.startsWith("--model=") ||
      argument === "--effort" ||
      argument.startsWith("--effort=")
    ) {
      throw new Error("set --model and --effort before -- for antigravity")
    }

    if (
      argument === "--settings" ||
      argument.startsWith("--settings=") ||
      argument === "--server" ||
      argument === "--no-server"
    ) {
      throw new Error(`antigravity manages ${argument} for the local proxy`)
    }
  }

  return forwarded
}

const readNamedOption = (
  args: readonly string[],
  index: number,
  name: "--model" | "--effort",
): { readonly value: string; readonly consumed: number } | undefined => {
  const current = args[index]!

  if (current === name) {
    const value = args[index + 1]

    if (!isOptionValue(value)) throw new Error(`${name} requires a value`)

    return { value, consumed: 2 }
  }

  if (current.startsWith(`${name}=`)) {
    const value = current.slice(name.length + 1)

    if (!value) throw new Error(`${name} requires a value`)

    return { value, consumed: 1 }
  }

  return undefined
}

export const parseAntigravityArguments = (args: readonly string[]): AntigravityParsedArguments => {
  let model = ANTIGRAVITY_DEFAULT_MODEL
  let effort = ANTIGRAVITY_DEFAULT_EFFORT
  let index = 0

  while (index < args.length) {
    const current = args[index]!

    if (current === "-h" || current === "--help") return { kind: "help" }

    if (current === "--") {
      return { kind: "run", model, effort, forwarded: validateForwardedArguments(args.slice(index + 1)) }
    }

    const modelOption = readNamedOption(args, index, "--model")

    if (modelOption) {
      model = modelOption.value
      index += modelOption.consumed
      continue
    }

    const effortOption = readNamedOption(args, index, "--effort")

    if (effortOption) {
      effort = effortOption.value
      index += effortOption.consumed
      continue
    }

    throw new Error(`antigravity does not support profiles or option ${current}; pass agy arguments after --`)
  }

  return { kind: "run", model, effort, forwarded: [] }
}

export const resolveAntigravityBinary = async (
  environment: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> => {
  const override = environment.TRELLAGE_ANTIGRAVITY_BIN

  if (override && path.isAbsolute(override)) {
    return executableOnPath(override, environment)
  }

  const extraDirs: string[] = []

  if (process.platform === "win32") {
    // Already-running terminals don't inherit the PATH entry added by Antigravity's Windows installer.
    const local = environment.LOCALAPPDATA

    if (local && path.isAbsolute(local)) extraDirs.push(path.join(local, "agy", "bin"))
  } else {
    const home = environment.HOME

    if (home && path.isAbsolute(home)) extraDirs.push(path.join(home, ".local", "bin"))
  }

  const searchPath = [environment.PATH ?? environment.Path, ...extraDirs].filter(Boolean).join(path.delimiter)

  return executableOnPath("agy", { ...environment, PATH: searchPath, Path: searchPath })
}

const signalExitCode = (signal: NodeJS.Signals | null): number => {
  if (signal === "SIGINT") return 130

  if (signal === "SIGTERM") return 143

  return 1
}

const startLaunchProxy = (environment: NodeJS.ProcessEnv, effort: string) => {
  // Offline contract suites deny AF_INET sockets via seccomp/Seatbelt; allow a test-only stub base there.
  if (environment.TRELLAGE_TEST_OFFLINE === "1" && environment.TRELLAGE_ANTIGRAVITY_TEST_PROXY_BASE) {
    const token = randomBytes(32).toString("hex")
    const base = environment.TRELLAGE_ANTIGRAVITY_TEST_PROXY_BASE.replace(/\/+$/, "")

    return { token, baseUrl: `${base}/${token}`, stop: () => {} }
  }

  const upstreamBase = environment.TRELLAGE_ANTIGRAVITY_UPSTREAM_BASE || undefined
  const { server, token, baseUrl } = startAntigravityProxy(upstreamBase, effort)

  return { token, baseUrl, stop: () => server.stop(true) }
}

const runAntigravityCli = async (
  args: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
): Promise<number> => {
  const parsed = parseAntigravityArguments(args)

  if (parsed.kind === "help") {
    console.log(ANTIGRAVITY_USAGE)

    return 0
  }

  const binary = await resolveAntigravityBinary(environment)

  if (!binary) {
    throw new Error("Antigravity CLI (agy) not found on PATH; see https://antigravity.google/download/")
  }

  const mirror = await mirrorHostCopilotMcps({
    environment,
    home: resolveAntigravityHostHome(environment),
  })

  for (const warning of mirror.warnings) {
    console.error(`trx: warning: ${warning}`)
  }

  const { token, baseUrl, stop } = startLaunchProxy(environment, parsed.effort)

  const childEnv: NodeJS.ProcessEnv = {
    ...environment,
    GEMINI_API_KEY: token,
    GOOGLE_GEMINI_BASE_URL: baseUrl,
  }

  delete childEnv.GOOGLE_API_KEY
  delete childEnv.AGY_ADC_AUTH

  return await new Promise<number>((resolve) => {
    const child = spawn(
      binary,
      [
        "--no-server",
        "--settings",
        '{"modelProvider":"gemini"}',
        "--model",
        parsed.model,
        "--effort",
        parsed.effort,
        ...parsed.forwarded,
      ],
      { stdio: "inherit", env: childEnv },
    )

    const onSigint = () => {}

    const onSigterm = () => {
      child.kill("SIGTERM")
    }

    const cleanup = () => {
      process.off("SIGINT", onSigint)
      process.off("SIGTERM", onSigterm)
      stop()
    }

    process.on("SIGINT", onSigint)
    process.on("SIGTERM", onSigterm)

    child.once("error", (error) => {
      console.error(`trx: could not start Antigravity: ${error.message}`)
      cleanup()
      resolve(1)
    })

    child.once("exit", (code, signal) => {
      cleanup()
      resolve(code ?? signalExitCode(signal))
    })
  })
}

if (import.meta.main) {
  try {
    process.exitCode = await runAntigravityCli(process.argv.slice(2))
  } catch (error) {
    console.error(`trx: ${Predicate.isError(error) ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
