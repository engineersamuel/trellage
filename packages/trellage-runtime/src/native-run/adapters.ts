import { existsSync, readFileSync, readdirSync } from "node:fs"
import { execFile, spawn } from "node:child_process"
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises"
import { randomUUID } from "node:crypto"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { parse as parseToml, stringify as stringifyToml } from "smol-toml"
import { NativeRunError } from "./paths.ts"
import type { GenerationLayout, CompositionPlan } from "./compose.ts"
import { lifecycleRuntime, lifecycleRuntimeCommand } from "./lifecycle-runtime.ts"
import { nativePresetProfiles } from "./presets.ts"
import { pickCopilotSession } from "./session-picker.ts"
import { resolveNativeBinary } from "./requirements.ts"
import { admitWindowsClaude } from "./windows-claude.ts"
import { bunExecutable } from "../index.ts"

const execFileAsync = promisify(execFile)

export interface IsolationStatus {
  readonly status: "proven" | "unproven"
  readonly evidence: string
}

export interface EffectivePolicy {
  readonly normal: string
  readonly plan: string
}

export type ResumeRequest = { readonly kind: "continue" } | { readonly kind: "pick"; readonly id?: string | undefined }

export interface LaunchInput {
  /** Arguments that reopen a previous conversation, already translated for this harness. */
  readonly resumeArgs: ReadonlyArray<string>
  readonly layout: GenerationLayout
  readonly plan: CompositionPlan
  readonly planMode?: boolean
  readonly model?: string | undefined
  readonly effort?: string | undefined
  readonly forwardedArgs: ReadonlyArray<string>
  readonly environment: NodeJS.ProcessEnv
  /** Directory the harness starts in. */
  readonly workspace: string
  /** Guard that owns launch-time admission and child processes, when applicable. */
  readonly guard?: LaunchGuard
}

export interface LaunchGuard {
  readonly attachChild: (pid: number, processGroup?: boolean) => void
  readonly signalTree: (pid: number, signal: NodeJS.Signals) => void
  readonly waitForTree?: (pid: number, timeout?: number) => Promise<boolean>
}

export interface LaunchCommand {
  readonly command: string
  readonly args: ReadonlyArray<string>
  /** A string sets the variable; null removes it from the child environment. */
  readonly env: Readonly<Record<string, string | null>>
  /** Release launch-scoped resources after the child settles or a spawn fails. */
  readonly cleanup?: () => void | Promise<void>
}

export interface NativeAdapter {
  readonly id: string
  readonly sandbox: boolean
  readonly label: string
  readonly isolation: IsolationStatus
  readonly skillsSubdirectory: string
  readonly instructionsFile: string
  /** Line placed before composed instructions so the harness still reads the host's own instruction file. */
  readonly hostInstructionsImport?: string
  readonly efforts: ReadonlyArray<string>
  readonly planDefaults?: Readonly<{ model: string; effort: string }>
  /** Extensions installed and loaded on every launch. */
  readonly extensions?: ReadonlyArray<string>
  /** Bump when launch behavior or generated configuration changes. */
  readonly policyVersion: string
  readonly providerPolicy: (model: string | undefined) => string
  readonly effectivePolicy: (model: string | undefined, effort: string | undefined) => EffectivePolicy
  readonly writeAdapterFiles: (
    stage: string,
    model: string | undefined,
    layout: GenerationLayout,
    plan?: CompositionPlan,
  ) => Promise<void>
  /** Marks the workspace as trusted in the generation so the harness starts without a trust prompt. */
  readonly trustWorkspace?: (layout: GenerationLayout, workspace: string) => Promise<void>
  /** Generation-relative directories holding conversations, kept across generations. */
  readonly persistentState: ReadonlyArray<string>
  /** Harness arguments that reopen a previous conversation. */
  readonly resumeArgs: (resume: ResumeRequest) => ReadonlyArray<string>
  /** Selects a session for a bare --resume before any harness process starts. Undefined cancels the launch. */
  readonly pickResumeSession?: (input: {
    readonly ownerHome: string
    readonly workspace: string
  }) => Promise<string | undefined>
  readonly launch: (input: LaunchInput) => LaunchCommand
  /** Final launch-only environment, prepared after dry-run handling and lease acquisition. */
  readonly beforeLaunch?: (input: LaunchInput) => Promise<Readonly<Record<string, string | null>>>
  readonly resolveLaunch?: (input: LaunchInput, planned: LaunchCommand) => Promise<LaunchCommand>
  /** Flags the adapter owns; forwarding them would undo the prepared boundary. */
  readonly managedFlags: ReadonlyArray<string>
  readonly clean: CleanLaunch
}

export interface HostDefaults {
  readonly model: string | undefined
  readonly effort: string | undefined
}

export type CleanLaunch =
  | {
      readonly supported: true
      /** Probe that proved no repository or host content loads. */
      readonly evidence: string
      /** Model and effort used when the caller names none; never read from host harness settings. */
      readonly defaults: HostDefaults
      readonly writeAdapterFiles: (stage: string, model: string | undefined, layout: GenerationLayout) => Promise<void>
      readonly launch: (input: LaunchInput) => LaunchCommand
      /** Repository paths that would still load despite the clean flags, and what loading them does. */
      readonly blockers?: {
        readonly find: (workspace: string) => Promise<ReadonlyArray<string>>
        readonly effect: string
      }
      /** Harness flags that would reopen what the clean flags close; refused after `--`. */
      readonly managedFlags?: ReadonlyArray<string>
      /** Launch-time discovery of harness content that only a listing can name. */
      readonly resolveLaunch?: (input: LaunchInput, planned: LaunchCommand) => Promise<LaunchCommand>
    }
  | { readonly supported: false; readonly reason: string }

const mergeJson = async (
  file: string,
  update: (current: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> => {
  let current: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"))
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed as Record<string, unknown>
  } catch {
    // A missing or unreadable file starts from an empty object.
  }
  await writeFile(file, `${JSON.stringify(update(current), null, 2)}\n`, { mode: 0o600 })
}

const DEFAULT_EFFORT = "medium"
const flagName = (argument: string): string => argument.split("=", 1)[0]!

export const assertForwardedArgs = (adapter: NativeAdapter, args: ReadonlyArray<string>): void => {
  for (const argument of args) {
    if (adapter.managedFlags.includes(flagName(argument)))
      throw new NativeRunError(
        "usage",
        `${flagName(argument)} is managed by the ${adapter.label} adapter and cannot be forwarded`,
      )
  }
}

export const assertEffort = (adapter: NativeAdapter, effort: string | undefined): void => {
  if (effort !== undefined && !adapter.efforts.includes(effort))
    throw new NativeRunError(
      "usage",
      `${adapter.label} does not support effort ${effort}; supported: ${adapter.efforts.join(", ")}`,
    )
}

const binary = resolveNativeBinary

const unprovenEvidence = (detail: string): IsolationStatus => ({
  status: "unproven",
  evidence: detail,
})

const selectedPreset = (plan: CompositionPlan, harness: string, fallback: string): string => {
  const prefix = `preset-${harness}-`
  return plan.profiles.find((profile) => profile.startsWith(prefix))?.slice(prefix.length) ?? fallback
}

const lifecycleProfile = (plan: CompositionPlan, harness: string, fallback: string): string => {
  const preset = selectedPreset(plan, harness, "")
  if (preset) return preset
  const profiles = nativePresetProfiles(harness)
  return plan.profiles.find((profile) => profiles.includes(profile as never)) ?? fallback
}

const privateAdmission = async (
  harness: string,
  variable: string,
  guard: string,
  profile: string,
  environment: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> => {
  const runtime = lifecycleRuntime(harness)!
  const command = binary(environment, variable, lifecycleRuntimeCommand(runtime, environment.HOME))
  const { stdout } = await execFileAsync(command, ["_trx-admit", profile], {
    env: { ...environment, [guard]: "1" },
    encoding: "utf8",
  })
  try {
    const value: unknown = JSON.parse(stdout)
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected an object")
    return value as Record<string, unknown>
  } catch {
    throw new NativeRunError("launch", `${harness} admission returned invalid JSON`)
  }
}

const ensureManagedSymlink = async (link: string, target: string): Promise<void> => {
  const status = await lstat(link).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (status) {
    if (!status.isSymbolicLink() || (await realpath(link)) !== (await realpath(target)))
      throw new NativeRunError("launch", `managed plugin path conflicts with generated content: ${link}`)
    return
  }
  await symlink(target, link)
}

/** Always-available Pi extensions, installed unpinned (latest) into a shared directory outside any generation. */
export const PI_EXTENSION_PACKAGES: ReadonlyArray<string> = [
  "@narumitw/pi-plan-mode",
  "@narumitw/pi-goal",
  "pi-emphasis",
]

export const PI_EXTENSION_PACKAGE_SOURCES: Readonly<Record<string, string>> = {
  "pi-emphasis": "github:johnlindquist/pi-emphasis",
}

export const piExtensionsHome = (environment: NodeJS.ProcessEnv): string =>
  environment.TRELLAGE_PI_EXTENSIONS_HOME ??
  path.join(environment.HOME ?? os.homedir(), ".local/share/trellage/pi-extensions")

/** Entry files declared by each installed extension package's `pi.extensions` manifest. */
export const piExtensionEntries = (environment: NodeJS.ProcessEnv): string[] =>
  PI_EXTENSION_PACKAGES.flatMap((name) => {
    const root = path.join(piExtensionsHome(environment), "node_modules", name)
    try {
      const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
        pi?: { extensions?: string[] }
      }
      return (manifest.pi?.extensions ?? []).map((entry) => path.join(root, entry))
    } catch {
      return []
    }
  })

/** The working directory's own Pi extensions and skills, loaded explicitly so the rest of the isolation stays. */
export const piProjectResources = (workspace: string): string[] => {
  const entries = (directory: string) => {
    try {
      return readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))
    } catch {
      return []
    }
  }
  const extensions = path.join(workspace, ".pi", "extensions")
  const skills = path.join(workspace, ".agents", "skills")
  return [
    ...entries(extensions)
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .flatMap((entry) => ["--extension", path.join(extensions, entry.name)]),
    ...entries(skills)
      .filter((entry) => entry.isDirectory() && existsSync(path.join(skills, entry.name, "SKILL.md")))
      .flatMap((entry) => ["--skill", path.join(skills, entry.name)]),
  ]
}

const PI_DEFAULT_MODEL = "gpt-6-astra"
const PI_PROVIDER = "copilot-proxy-rs"
const PI_CLAUDE_PROVIDER = "copilot-proxy-rs-claude"

// The proxy's Responses translation rejects Claude tool calls that follow text (the upstream tool index is not 0),
// so Claude models use the native Messages wire API instead.
const piProviderFor = (model: string | undefined): string =>
  model?.startsWith("claude-") ? PI_CLAUDE_PROVIDER : PI_PROVIDER

const piModelEntries = (ids: string[]) =>
  ids.map((id) => ({
    id,
    name: id,
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1050000,
    maxTokens: 128000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }))

const piModelsJson = (model: string | undefined): string => {
  const ids = [...new Set([PI_DEFAULT_MODEL, ...(model ? [model] : [])])]
  const claudeIds = ids.filter((id) => id.startsWith("claude-"))
  return `${JSON.stringify(
    {
      providers: {
        [PI_PROVIDER]: {
          api: "openai-responses",
          apiKey: "none",
          authHeader: false,
          baseUrl: "http://127.0.0.1:8080/v1",
          models: piModelEntries(ids.filter((id) => !id.startsWith("claude-"))),
        },
        ...(claudeIds.length > 0
          ? {
              [PI_CLAUDE_PROVIDER]: {
                api: "anthropic-messages",
                apiKey: "none",
                authHeader: false,
                baseUrl: "http://127.0.0.1:8080",
                models: piModelEntries(claudeIds),
              },
            }
          : {}),
      },
    },
    null,
    2,
  )}\n`
}

const writePiSettings = async (
  stage: string,
  model: string | undefined,
  extra: Readonly<Record<string, unknown>>,
): Promise<void> => {
  await mkdir(stage, { recursive: true })
  await writeFile(
    path.join(stage, "settings.json"),
    `${JSON.stringify(
      {
        defaultProvider: piProviderFor(model),
        defaultModel: model ?? PI_DEFAULT_MODEL,
        defaultThinkingLevel: "medium",
        ...extra,
        defaultProjectTrust: "never",
        enableInstallTelemetry: false,
        packages: [],
      },
      null,
      2,
    )}\n`,
  )
  await writeFile(path.join(stage, "models.json"), piModelsJson(model))
}

const piLaunch = (
  loading: ReadonlyArray<string>,
  { layout, model, effort, forwardedArgs, resumeArgs, environment }: LaunchInput,
): LaunchCommand => ({
  command: binary(environment, "TRELLAGE_PI_BIN", "pi"),
  args: [
    ...loading,
    "--session-dir",
    layout.sessionsPath,
    "--provider",
    piProviderFor(model),
    "--model",
    model ?? PI_DEFAULT_MODEL,
    "--thinking",
    effort ?? "medium",
    ...resumeArgs,
    ...forwardedArgs,
  ],
  env: {
    PI_CODING_AGENT_DIR: layout.generationPath,
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    NODE_OPTIONS: null,
    NODE_PATH: null,
    NODE_COMPILE_CACHE: null,
  },
})

export const piAdapter: NativeAdapter = {
  id: "pi",
  sandbox: false,
  label: "Pi",
  isolation: {
    status: "proven",
    evidence:
      "Pi 1.0.4 resource loader: --no-skills plus explicit --skill kept only selected skills and retained AGENTS.md",
  },
  skillsSubdirectory: "skills",
  instructionsFile: "APPEND_SYSTEM.md",
  efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  extensions: PI_EXTENSION_PACKAGES,
  policyVersion: "pi-7",
  providerPolicy: (model) => `${piProviderFor(model)}:${model ?? PI_DEFAULT_MODEL}`,
  effectivePolicy: (model, effort) => ({
    normal: `${model ?? `${PI_DEFAULT_MODEL} (default)`} · effort ${effort ?? "medium (default)"}`,
    plan: "same model: /plan (pi-plan-mode) has no separate planning model",
  }),
  managedFlags: [
    "--skill",
    "--no-skills",
    "-ns",
    "--extension",
    "-e",
    "--no-extensions",
    "-ne",
    "--approve",
    "-a",
    "--no-approve",
    "-na",
    "--session-dir",
    "--prompt-template",
    "--theme",
  ],
  writeAdapterFiles: (stage, model) => writePiSettings(stage, model, { defaultTools: ["+codemode"] }),
  persistentState: [],
  resumeArgs: (resume) =>
    resume.kind === "continue" ? ["--continue"] : resume.id ? ["--resume", resume.id] : ["--resume"],
  launch: (input) =>
    piLaunch(
      [
        "--no-skills",
        "--no-extensions",
        "--extension",
        "builtin:codemode",
        ...piExtensionEntries(input.environment).flatMap((entry) => ["--extension", entry]),
        "--no-prompt-templates",
        "--no-approve",
        ...input.plan.skills.flatMap((skill) => [
          "--skill",
          path.join(input.layout.generationPath, "skills", skill.name),
        ]),
        ...(input.plan.projectResources ? piProjectResources(input.workspace) : []),
      ],
      input,
    ),
  clean: {
    supported: true,
    evidence:
      "Pi 1.2.0: --no-skills, --no-extensions, --no-prompt-templates, --no-context-files, --no-mcp and --no-themes load no repository or host instructions, skills, extensions or MCP servers",
    defaults: { model: PI_DEFAULT_MODEL, effort: "medium" },
    writeAdapterFiles: (stage, model) => writePiSettings(stage, model, {}),
    launch: (input) =>
      piLaunch(
        [
          "--no-skills",
          "--no-extensions",
          "--no-prompt-templates",
          "--no-context-files",
          "--no-mcp",
          "--no-themes",
          "--no-approve",
        ],
        input,
      ),
  },
}

/**
 * Copilot hides skills marked `disable-model-invocation: true` from the model
 * instead of offering them as user-only commands, so a composed skill would be
 * unreachable. The generation copy drops that front-matter line; sources are unchanged.
 */
export const allowCopilotModelInvocation = async (skillsDirectory: string): Promise<void> => {
  let entries: string[]
  try {
    entries = await readdir(skillsDirectory)
  } catch {
    return
  }
  for (const name of entries) {
    const file = path.join(skillsDirectory, name, "SKILL.md")
    let text: string
    try {
      text = await readFile(file, "utf8")
    } catch {
      continue
    }
    const updated = text.replace(/^(---\r?\n[\s\S]*?)^disable-model-invocation:\s*true\s*\r?\n([\s\S]*?^---)/m, "$1$2")
    if (updated !== text) await writeFile(file, updated)
  }
}

const exists = (file: string): Promise<boolean> =>
  lstat(file).then(
    () => true,
    () => false,
  )

/** Entries with the given relative names from the workspace up to and including the repository root, nearest first. */
const repositoryEntries =
  (names: ReadonlyArray<string>) =>
  async (workspace: string): Promise<ReadonlyArray<string>> => {
    const found: string[] = []
    for (let directory = path.resolve(workspace); ; directory = path.dirname(directory)) {
      for (const name of names) {
        const entry = path.join(directory, name)
        if (await exists(entry)) found.push(entry)
      }
      if ((await exists(path.join(directory, ".git"))) || path.dirname(directory) === directory) return found
    }
  }

const LISTING_TIMEOUT_MS = 20_000

/** Insert launch arguments right after the clean flags, before any subcommand or forwarded argument. */
const afterCleanArgs = (
  planned: LaunchCommand,
  cleanArgs: ReadonlyArray<string>,
  extra: ReadonlyArray<string>,
): LaunchCommand => ({
  ...planned,
  args: [...cleanArgs, ...extra, ...planned.args.slice(cleanArgs.length)],
})

const copilotLaunch = ({
  layout,
  model,
  effort,
  forwardedArgs,
  resumeArgs,
  environment,
  planMode,
}: LaunchInput): LaunchCommand => {
  const planning = planMode === true || forwardedArgs.includes("--plan")
  // Autopilot makes the model finish through task_complete, whose summary `-p` never prints.
  const oneShot = forwardedArgs.some(
    (argument) => argument === "-p" || argument === "--prompt" || argument.startsWith("--prompt="),
  )
  // A guide customer workflow (`--interactive`) asks the human questions, so it keeps ask_user
  // and skips autopilot. The guide already checked its `--require-skill` values with workflow-check.
  const humanInTheLoop = forwardedArgs.includes("--interactive")
  const harnessArgs = humanInTheLoop
    ? forwardedArgs.filter(
        (argument, index) =>
          argument !== "--interactive" &&
          argument !== "--require-skill" &&
          forwardedArgs[index - 1] !== "--require-skill",
      )
    : forwardedArgs
  return {
    command: binary(environment, "TRELLAGE_COPILOT_BIN", "copilot"),
    args: [
      ...(planning
        ? ["--plan"]
        : humanInTheLoop
          ? ["--allow-all"]
          : [...(oneShot ? [] : ["--autopilot"]), "--allow-all", "--no-ask-user"]),
      "--model",
      model ?? "gpt-6-astra",
      "--effort",
      effort ?? DEFAULT_EFFORT,
      ...resumeArgs,
      ...harnessArgs.filter((argument) => argument !== "--plan"),
    ],
    env: { COPILOT_HOME: layout.generationPath },
  }
}

const COPILOT_CLEAN_ARGS: ReadonlyArray<string> = [
  "--no-auto-update",
  "--no-custom-instructions",
  "--disable-builtin-mcps",
  "--excluded-tools=task,read_agent,list_agents,write_agent",
]

export const copilotAdapter: NativeAdapter = {
  id: "copilot",
  sandbox: false,
  label: "Copilot",
  isolation: unprovenEvidence(
    "Copilot CLI 1.0.93-1 still discovers trusted repository skills with a dedicated COPILOT_HOME (scripts/probe-native-isolation.ts)",
  ),
  skillsSubdirectory: "skills",
  instructionsFile: "copilot-instructions.md",
  efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  policyVersion: "copilot-7",
  providerPolicy: () => "copilot-native",
  effectivePolicy: (model, effort) => ({
    normal: `${model ?? "gpt-6-astra"} · effort ${effort ?? DEFAULT_EFFORT}`,
    plan: "harness default planModel",
  }),
  managedFlags: ["--config-dir", "--no-custom-instructions"],
  clean: {
    supported: true,
    evidence:
      "Copilot 1.0.98: no custom instructions, every discovered skill and MCP server disabled by name, built-in MCP servers and agent tools off; refuses when the repository defines hooks or agents because a trusted folder always runs them",
    defaults: { model: "gpt-6-astra", effort: DEFAULT_EFFORT },
    managedFlags: [
      "--enable-mcp-server",
      "--additional-mcp-config",
      "--enable-all-github-mcp-tools",
      "--add-github-mcp-toolset",
      "--add-github-mcp-tool",
      "--plugin-dir",
      "--add-dir",
      "--agent",
      "--available-tools",
      "--excluded-tools",
    ],
    writeAdapterFiles: async (stage) => {
      await mkdir(stage, { recursive: true })
    },
    launch: (input) => {
      const base = copilotLaunch(input)
      return { ...base, args: [...COPILOT_CLEAN_ARGS, ...base.args] }
    },
    blockers: {
      find: repositoryEntries([
        ".github/hooks",
        ".github/copilot",
        ".github/agents",
        ".claude/settings.json",
        ".claude/settings.local.json",
        ".claude/agents",
      ]),
      effect:
        "loads repository hooks or agents in every trusted Copilot folder. Run from a directory without it, or use claude, codex or pi clean.",
    },
    resolveLaunch: async (input, planned) => {
      const list = async (args: ReadonlyArray<string>): Promise<unknown> => {
        try {
          const { stdout } = await execFileAsync(
            binary(input.environment, "TRELLAGE_COPILOT_BIN", "copilot"),
            ["--no-auto-update", ...args, "--json"],
            {
              cwd: input.workspace,
              env: { ...input.environment, COPILOT_HOME: input.layout.generationPath },
              encoding: "utf8",
              timeout: LISTING_TIMEOUT_MS,
            },
          )
          return JSON.parse(stdout)
        } catch (error) {
          throw new NativeRunError(
            "launch",
            `could not list Copilot ${args[0]}s: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
      const skills = await list(["skill", "list"])
      const servers = ((await list(["mcp", "list"])) as { mcpServers?: unknown } | null)?.mcpServers
      if (!Array.isArray(skills) || !servers || typeof servers !== "object")
        throw new NativeRunError("launch", "Copilot returned an invalid skill or MCP server list")
      const disabledSkills = skills.flatMap((skill: { name?: unknown }) =>
        typeof skill.name === "string" ? [skill.name] : [],
      )
      await mergeJson(path.join(input.layout.generationPath, "settings.json"), (current) => ({
        ...current,
        disabledSkills,
        memory: false,
      }))
      return afterCleanArgs(
        planned,
        COPILOT_CLEAN_ARGS,
        Object.keys(servers).flatMap((name) => ["--disable-mcp-server", name]),
      )
    },
  },
  writeAdapterFiles: (stage) => allowCopilotModelInvocation(path.join(stage, "skills")),
  trustWorkspace: async (layout, workspace) => {
    await mergeJson(path.join(layout.generationPath, "config.json"), (current) => {
      const folders = Array.isArray(current.trustedFolders) ? (current.trustedFolders as unknown[]) : []
      return {
        ...current,
        trustedFolders: folders.includes(workspace) ? folders : [...folders, workspace],
      }
    })
  },
  persistentState: ["session-state"],
  resumeArgs: (resume) =>
    resume.kind === "continue" ? ["--continue"] : resume.id ? [`--resume=${resume.id}`] : ["--resume"],
  pickResumeSession: ({ ownerHome, workspace }) => pickCopilotSession(ownerHome, workspace),
  launch: copilotLaunch,
  resolveLaunch: async (input, planned) => {
    const profile = lifecycleProfile(input.plan, "copilot", "hve")
    // Only lifecycle presets have a plugin to admit; `preset-copilot-clean` selected by name has none.
    if (!nativePresetProfiles("copilot").includes(profile)) return planned
    const admitted = await privateAdmission(
      "copilot",
      "TRELLAGE_COPILOT_LIFECYCLE_BIN",
      "TRELLAGE_TRX_COPILOT_ADAPTER",
      profile,
      input.environment,
    )
    if (typeof admitted.installedPlugins !== "string" || !path.isAbsolute(admitted.installedPlugins))
      throw new NativeRunError("launch", "Copilot admission returned an invalid plugin root")
    if (!admitted.settings || typeof admitted.settings !== "object" || Array.isArray(admitted.settings))
      throw new NativeRunError("launch", "Copilot admission returned invalid plugin settings")
    const registrations = admitted.pluginRegistrations
    if (
      !Array.isArray(registrations) ||
      registrations.length === 0 ||
      !registrations.every(
        (entry: unknown) => !!entry && typeof entry === "object" && !Array.isArray(entry) && "cache_path" in entry,
      )
    )
      throw new NativeRunError("launch", "Copilot admission returned invalid plugin registrations")
    await ensureManagedSymlink(path.join(input.layout.generationPath, "installed-plugins"), admitted.installedPlugins)
    await mergeJson(path.join(input.layout.generationPath, "settings.json"), (current) => ({
      ...current,
      ...(admitted.settings as Record<string, unknown>),
    }))
    // Copilot discovers plugins only from config.json installedPlugins; settings and the plugin root alone load nothing.
    await mergeJson(path.join(input.layout.generationPath, "config.json"), (current) => ({
      ...current,
      installedPlugins: registrations,
    }))
    return planned
  },
}

// Keep provider routing launch-scoped; config.toml only records workspace trust and Codex's own settings.
const CODEX_PROXY_OVERRIDES: ReadonlyArray<string> = [
  'model_provider="copilotproxy"',
  'model_providers.copilotproxy.name="copilot-proxy-rs"',
  'model_providers.copilotproxy.base_url="http://127.0.0.1:8080/v1"',
  'model_providers.copilotproxy.wire_api="responses"',
  "model_providers.copilotproxy.requires_openai_auth=false",
  "features.context_management.experimental_mode=true",
]

const CODEX_CLEAN_ARGS: ReadonlyArray<string> = [
  "-c",
  "project_doc_max_bytes=0",
  "-c",
  "skills.include_instructions=false",
  "-c",
  "skills.bundled.enabled=false",
  "--enable",
  "skip_host_skill_discovery",
  "--disable",
  "apps",
  "--disable",
  "plugins",
  "--disable",
  "hooks",
  "--disable",
  "memories",
  "-c",
  "check_for_update_on_startup=false",
]

/** Paths of the skills a clean Codex would still list, read from its app server. */
const codexEnabledSkills = (input: LaunchInput): Promise<ReadonlyArray<string>> =>
  new Promise((resolve, reject) => {
    const child = spawn(binary(input.environment, "TRELLAGE_CODEX_BIN", "codex"), [...CODEX_CLEAN_ARGS, "app-server"], {
      cwd: input.workspace,
      env: { ...input.environment, CODEX_HOME: input.layout.generationPath },
      stdio: ["pipe", "pipe", "ignore"],
    })
    const settle = (finish: () => void) => {
      clearTimeout(timer)
      child.kill()
      finish()
    }
    const fail = (message: string) => settle(() => reject(new NativeRunError("launch", message)))
    const timer = setTimeout(() => fail("Codex skill listing timed out after 20s"), LISTING_TIMEOUT_MS)
    const send = (message: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(message)}\n`)
    child.stdin.on("error", () => undefined)
    child.once("error", (error) => fail(`could not list Codex skills: ${error.message}`))
    child.once("exit", (code) => fail(`Codex app-server exited ${code ?? "by signal"} before listing skills`))
    let buffer = ""
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk
      for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
        const line = buffer.slice(0, end).trim()
        buffer = buffer.slice(end + 1)
        if (!line) continue
        let message: { id?: unknown; error?: { message?: unknown }; result?: unknown }
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (message.error) return fail(`Codex skill listing failed: ${String(message.error.message)}`)
        if (message.id === 1) {
          send({ method: "initialized" })
          send({ id: 2, method: "skills/list", params: { cwds: [input.workspace], forceReload: true } })
        }
        if (message.id === 2) {
          const skills = (message.result as { data?: Array<{ skills?: unknown }> } | undefined)?.data?.[0]?.skills
          if (!Array.isArray(skills)) return fail("Codex skill listing returned no skill list")
          const enabled = skills.flatMap((skill: { path?: unknown; enabled?: unknown }) =>
            skill.enabled === true && typeof skill.path === "string" ? [skill.path] : [],
          )
          return settle(() => resolve(enabled))
        }
      }
    })
    send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "trellage", version: "1" }, capabilities: { experimentalApi: true } },
    })
  })

const codexLaunch = ({
  layout,
  model,
  effort,
  forwardedArgs,
  resumeArgs,
  environment,
}: LaunchInput): LaunchCommand => ({
  command: binary(environment, "TRELLAGE_CODEX_BIN", "codex"),
  args: [
    "--dangerously-bypass-approvals-and-sandbox",
    ...CODEX_PROXY_OVERRIDES.flatMap((override) => ["-c", override]),
    ...(model ? ["-m", model] : []),
    ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []),
    ...(resumeArgs.length > 0 && forwardedArgs[0] === "exec"
      ? ["exec", ...resumeArgs, ...forwardedArgs.slice(1)]
      : [...resumeArgs, ...forwardedArgs]),
  ],
  env: { CODEX_HOME: layout.generationPath },
})

export const codexAdapter: NativeAdapter = {
  id: "codex",
  sandbox: false,
  label: "Codex",
  isolation: unprovenEvidence(
    "Codex 0.160.1 skills/list still returns repository skills despite skip_host_skill_discovery and extra-root controls (scripts/probe-native-isolation.ts)",
  ),
  skillsSubdirectory: "skills",
  instructionsFile: "AGENTS.md",
  efforts: ["minimal", "low", "medium", "high", "xhigh"],
  policyVersion: "codex-9",
  providerPolicy: () => "codex-native",
  effectivePolicy: (model, effort) => ({
    normal: `${model ?? "harness default"} · effort ${effort ?? DEFAULT_EFFORT}`,
    plan: "harness default",
  }),
  managedFlags: [
    "--profile",
    "-p",
    "--dangerously-bypass-approvals-and-sandbox",
    "--ask-for-approval",
    "-a",
    "--sandbox",
    "-s",
    "--full-auto",
  ],
  writeAdapterFiles: async () => {},
  trustWorkspace: async (layout, workspace) => {
    const file = path.join(layout.generationPath, "config.toml")
    const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return ""
      throw error
    })
    const config = parseToml(text)
    const projects = config.projects ?? {}
    if (!projects || typeof projects !== "object" || Array.isArray(projects) || projects instanceof Date)
      throw new NativeRunError("launch", `invalid Codex projects configuration: ${file}`)
    const nextProjects = { ...projects }
    for (const directory of new Set([workspace, await realpath(workspace)]))
      nextProjects[directory] = { trust_level: "trusted" }
    const temporary = path.join(layout.generationPath, `.config-${randomUUID()}.toml`)
    try {
      // Store path keys in TOML: Codex splits dotted -c keys even when the path is quoted.
      await writeFile(temporary, stringifyToml({ ...config, projects: nextProjects }), { flag: "wx", mode: 0o600 })
      await rename(temporary, file)
    } finally {
      await rm(temporary, { force: true })
    }
  },
  persistentState: ["sessions", "archived_sessions"],
  resumeArgs: (resume) =>
    resume.kind === "continue" ? ["resume", "--last"] : resume.id ? ["resume", resume.id] : ["resume"],
  launch: codexLaunch,
  clean: {
    supported: true,
    evidence:
      "Codex 0.160.0: zero project-doc bytes and disabled skill instructions, bundled skills, host skill discovery, apps, plugins, hooks and memories load no repository or host instructions or skills; refuses when a repository .codex directory is present because Codex loads it in every writable sandbox",
    defaults: { model: undefined, effort: DEFAULT_EFFORT },
    writeAdapterFiles: async () => {},
    launch: (input) => {
      const base = codexLaunch(input)
      return { ...base, args: [...CODEX_CLEAN_ARGS, ...base.args] }
    },
    blockers: {
      find: repositoryEntries([".codex"]),
      effect:
        "loads repository MCP servers, instructions and hooks in every writable Codex sandbox. Run from a directory without it, or use claude or pi clean.",
    },
    resolveLaunch: async (input, planned) => {
      const skills = await codexEnabledSkills(input)
      if (skills.length === 0) return planned
      const entries = skills.map((skill) => `{path=${JSON.stringify(skill)},enabled=false}`)
      return afterCleanArgs(planned, CODEX_CLEAN_ARGS, ["-c", `skills.config=[${entries.join(",")}]`])
    },
  },
}

const STATUSLINE_SOURCE = fileURLToPath(new URL("../../../../scripts/trellage-statusline.sh", import.meta.url))

// Route Claude Code through copilot-proxy-rs; drop host credentials for other backends.
const CLAUDE_FOREIGN_AUTH: Readonly<Record<string, null>> = Object.fromEntries(
  [
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
    "ANTHROPIC_CUSTOM_HEADERS",
    "ANTHROPIC_FOUNDRY_API_KEY",
    "ANTHROPIC_FOUNDRY_BASE_URL",
    "ANTHROPIC_FOUNDRY_RESOURCE",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "ANTHROPIC_VERTEX_BASE_URL",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_PROFILE",
    "AWS_BEARER_TOKEN_BEDROCK",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "AWS_ROLE_ARN",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_SHARED_CREDENTIALS_FILE",
    "AWS_CONFIG_FILE",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "ANTHROPIC_VERTEX_PROJECT_ID",
    "CLOUD_ML_REGION",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_QUOTA_PROJECT",
    "GOOGLE_CLOUD_REGION",
    "VERTEX_PROJECT",
    "VERTEX_REGION",
    "AZURE_CLIENT_ID",
    "AZURE_CLIENT_SECRET",
    "AZURE_TENANT_ID",
    "OPENAI_API_KEY",
    "AZURE_API_KEY",
    "AZURE_OPENAI_API_KEY",
    "AZURE_OPENAI_ENDPOINT",
    "OPENAI_BASE_URL",
    "COPILOT_GITHUB_TOKEN",
    "COPILOT_PROXY_GITHUB_TOKEN",
    "COPILOT_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
  ].map((name) => [name, null]),
)

/** Context window of a model from the host Copilot model list, if it is listed. */
export const modelContextWindow = (model: string | undefined, home: string | undefined): number | undefined => {
  if (!model || !home) return undefined
  const models = readStructured(path.join(home, ".copilot", "models.json"), "json").models
  if (!Array.isArray(models)) return undefined
  const entry = models.find(
    (candidate) => candidate && typeof candidate === "object" && (candidate as { id?: unknown }).id === model,
  ) as { context_window?: unknown } | undefined
  return typeof entry?.context_window === "number" && entry.context_window > 0 ? entry.context_window : undefined
}

const claudePluginSettings = (plan: CompositionPlan | undefined): Record<string, unknown> => {
  if (!plan || plan.plugins.length === 0) return {}
  const enabledPlugins = Object.fromEntries(
    plan.plugins
      .filter((plugin) => plugin.plugin && plugin.marketplace)
      .map((plugin) => [`${plugin.plugin}@${plugin.marketplace}`, true]),
  )
  const pluginConfigs = Object.fromEntries(
    plan.plugins
      .filter((plugin) => plugin.plugin && plugin.marketplace && Object.keys(plugin.settings ?? {}).length > 0)
      .map((plugin) => [`${plugin.plugin}@${plugin.marketplace}`, { options: plugin.settings }]),
  )
  return { enabledPlugins, pluginConfigs }
}

const claudeInteractiveProfiles = new Set([
  "preset-claude-blog",
  "preset-claude-council",
  "preset-claude-ecc",
  "preset-claude-foldkit",
  "preset-claude-frontend-design",
  "preset-claude-research",
  "preset-claude-social-media",
])

// Skip first-run onboarding (theme picker) and the bypass-permissions confirmation in a fresh config directory.
// Claude Code 2.1.352 warns once per config directory that ~/.claude/CLAUDE.md no longer loads under
// CLAUDE_CONFIG_DIR; trx composes instructions into the generation on purpose, so mark it seen.
const writeClaudeState = async (stage: string): Promise<void> => {
  await mkdir(stage, { recursive: true })
  await writeFile(
    path.join(stage, ".claude.json"),
    `${JSON.stringify(
      {
        hasCompletedOnboarding: true,
        shiftEnterKeyBindingInstalled: true,
        seenNotifications: { "home-instructions-not-loaded": 1 },
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  )
}

const CLAUDE_MODEL_ALIASES: ReadonlySet<string> = new Set(["opusplan", "opus", "sonnet", "haiku", "default", "best"])

// Claude Code resolves its aliases itself; pinning an alias as the default model id sends it to the proxy verbatim.
const isClaudeAlias = (model: string): boolean => CLAUDE_MODEL_ALIASES.has(model.replace(/\[1m\]$/, ""))

const claudeModelSettings = (model: string | undefined): Record<string, unknown> => {
  const proxyId = model?.replace(/\[1m\]$/, "")
  const version = proxyId?.match(/^(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)$/)
  // Claude uses hyphenated minor versions; the proxy uses dotted versions.
  return version ? { modelOverrides: { [`${version[1]}-${version[2]}`]: proxyId } } : {}
}

// Claude Code keys `.claude.json` projects with forward slashes on Windows; a backslash key
// never matches, so Claude would stop at its workspace trust dialog.
export const claudeProjectKey = (workspace: string, platform: NodeJS.Platform = process.platform): string =>
  platform === "win32" ? workspace.replaceAll("\\", "/") : workspace

const claudeLaunch = ({
  layout,
  plan,
  model,
  effort,
  forwardedArgs,
  resumeArgs,
  environment,
  planMode,
}: LaunchInput): LaunchCommand => {
  // Claude Code does not know proxy model ids, so state the window it should assume.
  const window = modelContextWindow(model, environment.HOME)
  return {
    command: binary(environment, "TRELLAGE_CLAUDE_BIN", "claude"),
    args: [
      ...plan.plugins.flatMap((plugin) => ["--plugin-dir", path.join(layout.generationPath, "plugins", plugin.name)]),
      ...(planMode
        ? ["--allow-dangerously-skip-permissions"]
        : ["--dangerously-skip-permissions", "--permission-mode", "bypassPermissions"]),
      ...(planMode && effort ? ["--effort", effort] : []),
      ...(plan.profiles.some((profile) => claudeInteractiveProfiles.has(profile))
        ? []
        : ["--disallowedTools", "AskUserQuestion"]),
      ...(model ? ["--model", model] : []),
      ...(planMode ? ["--permission-mode", "plan"] : effort ? ["--effort", effort] : []),
      ...resumeArgs,
      ...forwardedArgs,
    ],
    env: {
      CLAUDE_CONFIG_DIR: layout.generationPath,
      ...CLAUDE_FOREIGN_AUTH,
      ANTHROPIC_BASE_URL: "http://127.0.0.1:8080",
      ANTHROPIC_AUTH_TOKEN: "trellage-local-proxy",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: process.platform === "win32" ? "claude-haiku-5.5" : "claude-haiku-4.5",
      // Copilot's Opus endpoint rejects Claude Code's first-party billing attribution block.
      ...(process.platform === "win32" ? { CLAUDE_CODE_ATTRIBUTION_HEADER: "0" } : {}),
      ...(model && !isClaudeAlias(model)
        ? { ANTHROPIC_DEFAULT_OPUS_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model }
        : {}),
      ...(window
        ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(window) }
        : { CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1" }),
    },
  }
}

const CLAUDE_CLEAN_ARGS: ReadonlyArray<string> = [
  "--setting-sources",
  "",
  "--strict-mcp-config",
  "--disable-slash-commands",
]

export const claudeAdapter: NativeAdapter = {
  id: "claude",
  sandbox: false,
  label: "Claude",
  isolation: unprovenEvidence("no model-free native proof exists for Claude Code discovery yet"),
  skillsSubdirectory: "skills",
  instructionsFile: "CLAUDE.md",
  // CLAUDE_CONFIG_DIR stops Claude Code from reading ~/.claude/CLAUDE.md; import it back.
  hostInstructionsImport: "@~/.claude/CLAUDE.md",
  efforts: ["low", "medium", "high", "xhigh", "max"],
  planDefaults: { model: "claude-opus-5.5", effort: "max" },
  policyVersion: process.platform === "win32" ? "claude-12-windows" : "claude-11",
  providerPolicy: () => "claude-native",
  effectivePolicy: (model, effort) => ({
    normal: `${model ?? "claude-opus-5.5"} · effort ${effort ?? DEFAULT_EFFORT}`,
    plan: "claude-opus-5.5 · effort max · permission mode plan",
  }),
  managedFlags: [
    "--setting-sources",
    "--plugin-dir",
    "--bare",
    "--dangerously-skip-permissions",
    "--permission-mode",
    "--disallowedTools",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--settings",
    "--mcp-config",
  ],
  writeAdapterFiles: async (stage, model, _layout, plan) => {
    await writeClaudeState(stage)
    const statusline = path.join(stage, "statusline.sh")
    await copyFile(STATUSLINE_SOURCE, statusline)
    await chmod(statusline, 0o755)
    if (process.platform === "win32") {
      await copyFile(
        fileURLToPath(new URL("../../../../scripts/trellage-statusline.ts", import.meta.url)),
        path.join(stage, "statusline.ts"),
      )
      await mkdir(path.join(stage, "output-styles"), { recursive: true })
      await copyFile(
        fileURLToPath(
          new URL("../../../../prototypes/trellage-claude-profiles/assets/rundown/rundown.md", import.meta.url),
        ),
        path.join(stage, "output-styles", "rundown.md"),
      )
    }
    await writeFile(
      path.join(stage, "settings.json"),
      `${JSON.stringify(
        {
          theme: "dark",
          outputStyle: "Rundown",
          model: "claude-opus-5.5",
          ...claudeModelSettings(model ?? "claude-opus-5.5"),
          effortLevel: DEFAULT_EFFORT,
          skipDangerousModePermissionPrompt: true,
          ...claudePluginSettings(plan),
          statusLine: {
            type: "command",
            command:
              process.platform === "win32"
                ? `"${bunExecutable()}" --no-install --no-env-file --config="${fileURLToPath(new URL("../../bunfig.toml", import.meta.url))}" "${path.join(_layout.generationPath, "statusline.ts")}"`
                : 'bash "$CLAUDE_CONFIG_DIR/statusline.sh"',
            refreshInterval: 15,
          },
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    )
  },
  trustWorkspace: async (layout, workspace) => {
    await mergeJson(path.join(layout.generationPath, ".claude.json"), (current) => {
      const projects = (current.projects && typeof current.projects === "object" ? current.projects : {}) as Record<
        string,
        object
      >
      const key = claudeProjectKey(workspace)
      return {
        ...current,
        projects: {
          ...projects,
          [key]: {
            ...projects[key],
            hasTrustDialogAccepted: true,
            hasCompletedProjectOnboarding: true,
          },
        },
      }
    })
  },
  persistentState: ["projects", "sessions", "file-history", "todos"],
  resumeArgs: (resume) =>
    resume.kind === "continue" ? ["--continue"] : resume.id ? ["--resume", resume.id] : ["--resume"],
  launch: claudeLaunch,
  clean: {
    supported: true,
    evidence:
      "Claude Code 2.1.300: no setting sources, strict empty MCP config and disabled slash commands load no repository or host instructions, skills, agents, MCP servers or hooks",
    defaults: { model: "claude-opus-5.5", effort: DEFAULT_EFFORT },
    writeAdapterFiles: (stage) => writeClaudeState(stage),
    launch: (input) => {
      const base = claudeLaunch(input)
      return {
        ...base,
        args: [
          ...CLAUDE_CLEAN_ARGS,
          "--settings",
          JSON.stringify({ skipDangerousModePermissionPrompt: true, ...claudeModelSettings(input.model) }),
          ...base.args,
        ],
        env: { ...base.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
      }
    },
  },
  resolveLaunch: async (input, planned) => {
    const profile = lifecycleProfile(input.plan, "claude", "default")
    if (process.platform === "win32") {
      if (["office", "office-charts"].includes(profile))
        throw new NativeRunError(
          "unsupported",
          `Claude ${profile} requires the Unix plugin lifecycle; native Windows currently supports composed profiles and default`,
        )
      return admitWindowsClaude(input.environment, planned)
    }
    if (!["default", "office", "office-charts"].includes(profile)) return planned
    const admitted = await privateAdmission(
      "claude",
      "TRELLAGE_CLAUDE_LIFECYCLE_BIN",
      "TRELLAGE_TRX_CLAUDE_ADAPTER",
      profile,
      input.environment,
    )
    if (admitted.pluginDir === null) return planned
    if (typeof admitted.pluginDir !== "string" || !path.isAbsolute(admitted.pluginDir))
      throw new NativeRunError("launch", "Claude admission returned an invalid plugin directory")
    return { ...planned, args: [...planned.args, "--plugin-dir", admitted.pluginDir] }
  },
}

const GROK_REQUIREMENTS = `fail_closed = true

[compat.claude]
skills = false
rules = false
agents = false
mcps = false
hooks = false
sessions = false

[compat.cursor]
skills = false
rules = false
agents = false
mcps = false
hooks = false
sessions = false

[compat.codex]
sessions = false

[skills]
ignore = ["~/.agents/skills", "~/.agents/commands"]
`
const GROK_DEFAULT_MODEL = "grok-4.7"
const GROK_DEFAULT_EFFORT = DEFAULT_EFFORT
const GROK_PLAN_EFFORT = "xhigh"
const GROK_REASONING_EFFORTS = `[
  { id = "xhigh", value = "xhigh", label = "Extra High", description = "Maximum reasoning for the hardest tasks.", default = false },
  { id = "high", value = "high", label = "High", description = "Thorough reasoning and quality.", default = false },
  { id = "medium", value = "medium", label = "Medium", description = "Strong quality with a faster turnaround.", default = true },
  { id = "low", value = "low", label = "Low", description = "Fastest responses for simple tasks.", default = false },
]`

const grokGithubEnvironment = async (
  environment: NodeJS.ProcessEnv,
): Promise<Readonly<Record<string, string | null>>> => {
  const bridge = environment.TRELLAGE_GROK_GH_AUTH_BRIDGE ?? "1"
  if (bridge !== "0" && bridge !== "1")
    throw new NativeRunError("launch", "TRELLAGE_GROK_GH_AUTH_BRIDGE must be 0 or 1")
  if (bridge === "0" || environment.GH_TOKEN || environment.GITHUB_TOKEN) return {}
  if (environment.GH_HOST && environment.GH_HOST !== "github.com")
    throw new NativeRunError("launch", "Grok GitHub auth bridge supports only github.com")
  const child = Bun.spawn(["gh", "auth", "token", "--hostname", "github.com"], {
    env: { ...environment, GH_PROMPT_DISABLED: "1" },
    stdout: "pipe",
    stderr: "ignore",
  })
  const output = await new Response(child.stdout).text()
  const status = await child.exited
  const token = output.endsWith("\n") ? output.slice(0, -1) : output
  if (status !== 0) throw new NativeRunError("launch", `host GitHub credential lookup failed (exit ${status})`)
  if (!token || /[\s\u0000-\u001f\u007f]/u.test(token))
    throw new NativeRunError("launch", "host GitHub credential lookup returned an unusable value")
  return { GH_TOKEN: token }
}

export const grokAdapter: NativeAdapter = {
  id: "grok",
  sandbox: true,
  label: "Grok",
  isolation: unprovenEvidence(
    "generated GROK_HOME disables host Claude/Cursor compatibility, but Grok still discovers repository-native instructions and skills",
  ),
  skillsSubdirectory: "skills",
  instructionsFile: "Agents.md",
  efforts: ["low", "medium", "high", "xhigh"],
  extensions: ["terminal-browser"],
  policyVersion: "grok-8",
  providerPolicy: (model) => `copilot-proxy-rs:${model ?? GROK_DEFAULT_MODEL}`,
  effectivePolicy: (model, effort) => ({
    normal: `${model ?? `${GROK_DEFAULT_MODEL} (default)`} · effort ${effort ?? `${GROK_DEFAULT_EFFORT} (default)`}`,
    plan: `${model ?? GROK_DEFAULT_MODEL} · effort ${GROK_PLAN_EFFORT} after /effort xhigh`,
  }),
  managedFlags: ["--sandbox", "--permission-mode", "--always-approve", "--trust"],
  clean: {
    supported: false,
    reason:
      "Grok 1.0.46 loads repository AGENTS.md, skills, agents and MCP servers in a trusted folder, and an untrusted folder blocks on a trust prompt",
  },
  writeAdapterFiles: async (stage, selectedModel, layout) => {
    const model = selectedModel ?? GROK_DEFAULT_MODEL
    await mkdir(stage, { recursive: true })
    await writeFile(path.join(stage, "requirements.toml"), GROK_REQUIREMENTS, { mode: 0o644 })
    const statusline = path.join(stage, "statusline.sh")
    await copyFile(STATUSLINE_SOURCE, statusline)
    await chmod(statusline, 0o755)
    await writeFile(
      path.join(stage, "config.toml"),
      `[auth]
preferred_method = "api_key"

[endpoints]
models_base_url = "http://127.0.0.1:8080/v1"

[models]
default_reasoning_effort = ${JSON.stringify(GROK_DEFAULT_EFFORT)}

[model.${JSON.stringify(model)}]
env_key = "XAI_API_KEY"
reasoning_efforts = ${GROK_REASONING_EFFORTS}

[ui.status_line]
type = "command"
command = "bash \\"$GROK_HOME/statusline.sh\\""
refresh_interval = 15
`,
      { mode: 0o600 },
    )
    await writeFile(
      path.join(stage, "sandbox.toml"),
      `[profiles.trellage-workspace]
extends = "workspace"
read_write = [${JSON.stringify(layout.generationPath)}, ${JSON.stringify(path.join(layout.ownerHome, "state"))}]
`,
      { mode: 0o600 },
    )
  },
  trustWorkspace: async (layout, workspace) => {
    const trusted = await realpath(workspace)
    await writeFile(
      path.join(layout.generationPath, "trusted_folders.toml"),
      `[folders.${JSON.stringify(trusted)}]
trusted = true
decided_at = ${Math.floor(Date.now() / 1000)}
`,
      { mode: 0o600 },
    )
  },
  persistentState: ["sessions", "memory", "permissions"],
  resumeArgs: (resume) =>
    resume.kind === "continue" ? ["--continue"] : resume.id ? ["--resume", resume.id] : ["--resume"],
  launch: ({ layout, model, effort, forwardedArgs, resumeArgs, environment }) => ({
    command: binary(environment, "TRELLAGE_GROK_BIN", "grok"),
    args: [
      "--sandbox",
      "trellage-workspace",
      "--permission-mode",
      "bypassPermissions",
      "--always-approve",
      "--trust",
      ...(model ? ["--model", model] : []),
      ...(effort ? ["--reasoning-effort", effort] : []),
      ...resumeArgs,
      ...forwardedArgs,
    ],
    env: {
      GROK_HOME: layout.generationPath,
      GROK_MODELS_BASE_URL: "http://127.0.0.1:8080/v1",
      GROK_MODELS_LIST_URL: "http://127.0.0.1:8080/v1/models",
      GROK_DEFAULT_MODEL: model ?? GROK_DEFAULT_MODEL,
      XAI_API_KEY: "local-copilot-proxy",
    },
  }),
  beforeLaunch: ({ environment }) => grokGithubEnvironment(environment),
}

const readStructured = (file: string, format: "json" | "toml"): Record<string, unknown> => {
  try {
    const text = readFileSync(file, "utf8")
    const parsed: unknown = format === "json" ? JSON.parse(text) : parseToml(text)
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined)

/** The model a launch uses when the caller names none; effort defaults to medium when supported. */
export const hostDefaults = (harness: string, home: string = process.env.HOME || os.homedir()): HostDefaults => {
  const adapter = adapterFor(harness)
  const effort = adapter.efforts.includes(DEFAULT_EFFORT) ? DEFAULT_EFFORT : undefined
  if (harness === "pi") return { model: PI_DEFAULT_MODEL, effort }
  if (harness === "copilot") {
    const settings = readStructured(path.join(home, ".copilot", "settings.json"), "json")
    return { model: text(settings.model), effort }
  }
  if (harness === "claude") return { model: "claude-opus-5.5", effort }
  if (harness === "grok") {
    const settings = readStructured(path.join(home, ".grok", "config.toml"), "toml")
    return { model: text(settings.model) ?? GROK_DEFAULT_MODEL, effort }
  }
  const settings = readStructured(path.join(home, ".codex", "config.toml"), "toml")
  return { model: text(settings.model), effort }
}

export const adapters: Readonly<Record<string, NativeAdapter>> = {
  pi: piAdapter,
  copilot: copilotAdapter,
  claude: claudeAdapter,
  codex: codexAdapter,
  grok: grokAdapter,
}

export const adapterFor = (harness: string): NativeAdapter => {
  const adapter = Object.hasOwn(adapters, harness) ? adapters[harness] : undefined
  if (!adapter)
    throw new NativeRunError("usage", `unknown harness ${harness}; supported: ${Object.keys(adapters).join(", ")}`)
  return adapter
}
