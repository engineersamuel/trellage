import { constants } from "node:fs"
import { access, lstat, realpath } from "node:fs/promises"
import path from "node:path"

export const nativeBinaryNames: Readonly<Record<string, string>> = {
  claude: "claude",
  codex: "codex",
  copilot: "copilot",
  pi: "pi",
  grok: "grok",
}

export const resolveNativeBinary = (environment: NodeJS.ProcessEnv, variable: string, fallback: string): string => {
  const override = environment[variable]
  if (override && path.isAbsolute(override)) return override
  const local = environment.LOCALAPPDATA
  if (process.platform === "win32" && variable === "TRELLAGE_CODEX_BIN" && local && path.isAbsolute(local)) {
    // Already-running shells don't inherit the PATH change made by the standalone installer.
    const installed = path.join(local, "Programs", "OpenAI", "Codex", "bin")
    const searchPath = [environment.PATH ?? environment.Path, installed].filter(Boolean).join(path.delimiter)
    return Bun.which(fallback, { PATH: searchPath }) ?? fallback
  }
  return fallback
}

export const executableOnPath = async (
  command: string,
  environment: NodeJS.ProcessEnv,
): Promise<string | undefined> => {
  const names =
    process.platform === "win32" && path.extname(command) === ""
      ? [command, ...[".exe", ".com", ".cmd", ".bat"].map((extension) => command + extension)]
      : [command]
  const candidates = path.isAbsolute(command)
    ? names
    : (environment.PATH ?? environment.Path ?? "")
        .split(path.delimiter)
        .filter(Boolean)
        .flatMap((directory) => names.map((name) => path.resolve(directory, name)))
  for (const candidate of candidates) {
    try {
      const file = await realpath(candidate)
      if (!(await lstat(file)).isFile()) continue
      await access(file, constants.X_OK)
      return file
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EACCES", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
    }
  }
  return undefined
}

export const harnessBinaryAvailable = async (harness: string, environment: NodeJS.ProcessEnv): Promise<boolean> => {
  const name = nativeBinaryNames[harness]
  if (!name) return false
  const command = resolveNativeBinary(environment, `TRELLAGE_${harness.toUpperCase()}_BIN`, name)
  return !!(await executableOnPath(command, environment))
}
