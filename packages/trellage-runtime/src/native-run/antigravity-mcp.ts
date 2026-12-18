import { createHash, randomBytes } from "node:crypto"
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Predicate } from "effect"
import { resolveNativeRunPaths } from "./paths.ts"

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

type JsonObject = { [key: string]: JsonValue }

export interface AntigravityMcpServer {
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly serverUrl?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly disabled?: boolean
  readonly timeoutSeconds?: number
  readonly enabledTools?: readonly string[]
  readonly disabledTools?: readonly string[]
}

export interface MirrorHostCopilotMcpsOptions {
  readonly environment?: NodeJS.ProcessEnv
  readonly home?: string
  readonly copilotConfigPath?: string
  readonly antigravityConfigPath?: string
  readonly statePath?: string
}

export interface MirrorHostCopilotMcpsResult {
  readonly mirrored: string[]
  readonly removed: string[]
  readonly warnings: string[]
  readonly changed: boolean
}

type MirrorState = {
  readonly mirrored: Readonly<Record<string, string>>
}

const isJsonObject = (value: JsonValue | undefined): value is JsonObject =>
  Predicate.isRecord(value) && !Array.isArray(value)

const isStringArray = (value: JsonValue | undefined): value is string[] =>
  Array.isArray(value) && value.every((entry) => Predicate.isString(entry))

const stringRecord = (value: JsonValue | undefined): Record<string, string> | undefined => {
  if (!isJsonObject(value)) return undefined

  const entries = Object.entries(value)

  if (!entries.every(([, item]) => Predicate.isString(item))) return undefined

  const pairs: Array<[string, string]> = entries.flatMap(([key, item]) =>
    Predicate.isString(item) ? [[key, item]] : [],
  )

  return pairs.length > 0 ? Object.fromEntries(pairs) : undefined
}

const parseJsonValue = (text: string): JsonValue => {
  const parsed: JsonValue = JSON.parse(text)

  return parsed
}

const canonicalJson = (value: JsonValue): string => {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`

  if (isJsonObject(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key]!)}`)

    return `{${entries.join(",")}}`
  }

  return JSON.stringify(value)
}

const toJsonObject = (server: AntigravityMcpServer): JsonObject => {
  const parsed = parseJsonValue(JSON.stringify(server))

  if (!isJsonObject(parsed)) throw new Error("translated Antigravity MCP server must serialize to an object")

  return parsed
}

const digest = (value: JsonValue): string => createHash("sha256").update(canonicalJson(value)).digest("hex")

const readOptionalFile = async (filePath: string): Promise<string | undefined> =>
  readFile(filePath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined

    throw error
  })

const writePrivateFileAtomic = async (filePath: string, content: string): Promise<void> => {
  const directory = path.dirname(filePath)
  await mkdir(directory, { recursive: true, mode: 0o700 })

  const tempPath = path.join(directory, `.${path.basename(filePath)}.${randomBytes(6).toString("hex")}.tmp`)

  try {
    await writeFile(tempPath, content, { mode: 0o600 })

    if (process.platform !== "win32") await chmod(tempPath, 0o600)

    await rename(tempPath, filePath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {})

    throw error
  }
}

/** Antigravity CLI is a Go binary: os.UserHomeDir reads USERPROFILE on Windows and HOME on POSIX. */
export const resolveAntigravityHostHome = (environment: NodeJS.ProcessEnv = process.env): string =>
  process.platform === "win32"
    ? environment.USERPROFILE || environment.HOME || os.homedir()
    : environment.HOME || os.homedir()

type MutableAntigravityMcpServer = {
  -readonly [K in keyof AntigravityMcpServer]: AntigravityMcpServer[K]
}

const translateTransport = (raw: JsonObject): AntigravityMcpServer | undefined => {
  const type = Predicate.isString(raw.type) ? raw.type : undefined

  const isStdio =
    type === "local" ||
    type === "stdio" ||
    (type === undefined && Predicate.isString(raw.command) && raw.command !== "")

  if (isStdio) {
    if (!Predicate.isString(raw.command) || !raw.command) return undefined

    const server: MutableAntigravityMcpServer = { command: raw.command }

    if (isStringArray(raw.args) && raw.args.length > 0) server.args = [...raw.args]

    const env = stringRecord(raw.env)

    if (env) server.env = env

    if (Predicate.isString(raw.cwd) && raw.cwd) server.cwd = raw.cwd

    return server
  }

  const remoteUrl =
    Predicate.isString(raw.serverUrl) && raw.serverUrl
      ? raw.serverUrl
      : Predicate.isString(raw.url) && raw.url
        ? raw.url
        : undefined

  const isRemote = type === "http" || type === "sse" || (type === undefined && remoteUrl !== undefined)

  if (!isRemote || !remoteUrl) return undefined

  const server: MutableAntigravityMcpServer = { serverUrl: remoteUrl }
  const headers = stringRecord(raw.headers)

  if (headers) server.headers = headers

  return server
}

const translateOptions = (raw: JsonObject): Partial<AntigravityMcpServer> => {
  const options: MutableAntigravityMcpServer = {}

  if (Predicate.isBoolean(raw.disabled)) options.disabled = raw.disabled
  else if (raw.enabled === false) options.disabled = true

  if (Predicate.isNumber(raw.timeoutSeconds) && Number.isFinite(raw.timeoutSeconds)) {
    options.timeoutSeconds = Math.trunc(raw.timeoutSeconds)
  } else if (Predicate.isNumber(raw.timeout) && Number.isFinite(raw.timeout) && raw.timeout > 0) {
    options.timeoutSeconds = Math.max(1, Math.ceil(raw.timeout / 1000))
  }

  if (isStringArray(raw.enabledTools) && raw.enabledTools.length > 0) {
    options.enabledTools = [...raw.enabledTools]
  } else if (isStringArray(raw.tools) && raw.tools.length > 0 && !raw.tools.includes("*")) {
    options.enabledTools = [...raw.tools]
  }

  if (isStringArray(raw.disabledTools) && raw.disabledTools.length > 0) {
    options.disabledTools = [...raw.disabledTools]
  }

  return options
}

export const translateCopilotMcpServer = (raw: JsonValue): AntigravityMcpServer | undefined => {
  if (!isJsonObject(raw)) return undefined

  const transport = translateTransport(raw)

  if (!transport) return undefined

  return { ...transport, ...translateOptions(raw) }
}

const loadMirrorState = async (statePath: string): Promise<MirrorState> => {
  const raw = await readOptionalFile(statePath)

  if (!raw) return { mirrored: {} }

  try {
    const parsed = parseJsonValue(raw)

    if (!isJsonObject(parsed) || !isJsonObject(parsed.mirrored)) return { mirrored: {} }

    return { mirrored: stringRecord(parsed.mirrored) ?? {} }
  } catch {
    return { mirrored: {} }
  }
}

const loadDesiredCopilotMcps = async (
  copilotConfigPath: string,
): Promise<{
  readonly desired: Readonly<Record<string, JsonObject>>
  readonly warnings: string[]
  readonly abort: boolean
}> => {
  const copilotText = await readOptionalFile(copilotConfigPath)

  if (copilotText === undefined) return { desired: {}, warnings: [], abort: false }

  let parsed: JsonValue

  try {
    parsed = parseJsonValue(copilotText)
  } catch (error) {
    return {
      desired: {},
      warnings: [`could not parse host Copilot MCP config ${copilotConfigPath}: ${String(error)}`],
      abort: true,
    }
  }

  if (!isJsonObject(parsed) || (parsed.mcpServers !== undefined && !isJsonObject(parsed.mcpServers))) {
    return {
      desired: {},
      warnings: [`host Copilot MCP config ${copilotConfigPath} has invalid mcpServers`],
      abort: true,
    }
  }

  const sourceServers = isJsonObject(parsed.mcpServers) ? parsed.mcpServers : {}
  const sorted = Object.entries(sourceServers).sort(([a], [b]) => a.localeCompare(b))
  const translated = sorted.map(([name, raw]) => [name, translateCopilotMcpServer(raw)] as const)

  const warnings = translated
    .filter(([, server]) => server === undefined)
    .map(([name]) => `skipped unsupported host Copilot MCP server "${name}"`)

  const desired = Object.fromEntries(
    translated.flatMap(([name, server]) => (server !== undefined ? [[name, toJsonObject(server)]] : [])),
  )

  return { desired, warnings, abort: false }
}

const loadTargetAntigravityDoc = async (
  antigravityConfigPath: string,
): Promise<{ readonly doc: JsonObject; readonly rawText: string | undefined; readonly warning?: string }> => {
  const rawText = await readOptionalFile(antigravityConfigPath)

  if (rawText === undefined || rawText.trim() === "") return { doc: {}, rawText }

  try {
    const parsed = parseJsonValue(rawText)

    if (!isJsonObject(parsed) || (parsed.mcpServers !== undefined && !isJsonObject(parsed.mcpServers))) {
      return {
        doc: {},
        rawText,
        warning: `Antigravity MCP config ${antigravityConfigPath} is invalid; leaving it unchanged`,
      }
    }

    return { doc: parsed, rawText }
  } catch (error) {
    return {
      doc: {},
      rawText,
      warning: `could not parse Antigravity MCP config ${antigravityConfigPath}; leaving it unchanged: ${String(error)}`,
    }
  }
}

/** Mirror host Copilot MCP servers (~/.copilot/mcp-config.json) into Antigravity (~/.gemini/config/mcp_config.json). */
export const mirrorHostCopilotMcps = async (
  options: MirrorHostCopilotMcpsOptions = {},
): Promise<MirrorHostCopilotMcpsResult> => {
  const environment = options.environment ?? process.env
  const home = options.home ?? resolveAntigravityHostHome(environment)
  const copilotConfigPath = options.copilotConfigPath ?? path.join(home, ".copilot", "mcp-config.json")
  const antigravityConfigPath = options.antigravityConfigPath ?? path.join(home, ".gemini", "config", "mcp_config.json")

  const statePath =
    options.statePath ??
    path.join(resolveNativeRunPaths({ environment, home }).state, "antigravity-copilot-mcp-mirror.json")

  const previousState = await loadMirrorState(statePath)
  const loaded = await loadDesiredCopilotMcps(copilotConfigPath)

  if (loaded.abort) return { mirrored: [], removed: [], warnings: loaded.warnings, changed: false }

  const desiredNames = Object.keys(loaded.desired)
  const previousNames = Object.keys(previousState.mirrored)

  if (desiredNames.length === 0 && previousNames.length === 0) {
    return { mirrored: [], removed: [], warnings: loaded.warnings, changed: false }
  }

  const target = await loadTargetAntigravityDoc(antigravityConfigPath)

  if (target.warning) {
    return { mirrored: [], removed: [], warnings: [...loaded.warnings, target.warning], changed: false }
  }

  const existingServers = isJsonObject(target.doc.mcpServers) ? target.doc.mcpServers : {}

  const removed = Object.entries(previousState.mirrored)
    .filter(
      ([name, previousHash]) =>
        !Object.hasOwn(loaded.desired, name) &&
        Object.hasOwn(existingServers, name) &&
        digest(existingServers[name]!) === previousHash,
    )
    .map(([name]) => name)

  const removedSet = new Set(removed)
  const keptEntries = Object.entries(existingServers).filter(([name]) => !removedSet.has(name))
  const nextServers: JsonObject = Object.fromEntries([...keptEntries, ...Object.entries(loaded.desired)])

  const nextMirrored: Record<string, string> = Object.fromEntries(
    Object.entries(loaded.desired).map(([name, server]) => [name, digest(server)]),
  )

  const serialized = `${JSON.stringify({ ...target.doc, mcpServers: nextServers }, null, 2)}\n`

  const changed =
    target.rawText === undefined ? desiredNames.length > 0 || removed.length > 0 : target.rawText !== serialized

  if (changed) await writePrivateFileAtomic(antigravityConfigPath, serialized)

  if (canonicalJson({ ...previousState.mirrored }) !== canonicalJson(nextMirrored)) {
    await writePrivateFileAtomic(statePath, `${JSON.stringify({ mirrored: nextMirrored }, null, 2)}\n`)
  }

  return { mirrored: desiredNames, removed, warnings: loaded.warnings, changed }
}
