import { afterEach, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chmod, mkdir, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { parse as parseToml } from "smol-toml"
import {
  claudeAdapter,
  codexAdapter,
  copilotAdapter,
  grokAdapter,
  PI_EXTENSION_PACKAGES,
  piExtensionEntries,
  claudeProjectKey,
  type LaunchCommand,
  type LaunchInput,
} from "../../src/native-run/adapters.ts"
import {
  parseRunArguments,
  piExtensionsNeedUpdate,
  prepareRun,
  resumeCommand,
  runNative,
  spawnInherited,
  type RunDependencies,
  type Spawner,
} from "../../src/native-run/run.ts"
import { createSourceResolver, gitSourceTransport } from "../../src/native-run/source.ts"
import { createSelectionHistory, scopeKeysFor } from "../../src/native-run/history.ts"
import { cleanupFixtures, createSourceRepo, fixturePaths, git, skillMarkdown, tempRoot } from "./fixtures.ts"

// unix(...) tests cover non-Claude harnesses, the Claude plugin lifecycle, or POSIX signal status, none of which native Windows runs.
const unix = test.skipIf(process.platform === "win32")

afterEach(cleanupFixtures)

const world = async (config?: string) => {
  const root = await tempRoot("run")
  const office = await createSourceRepo(root, "office")
  await office.write({
    "skills/powerpoint/SKILL.md": skillMarkdown("powerpoint"),
    "skills/i-have-adhd/SKILL.md":
      "---\nname: i-have-adhd\ndisable-model-invocation: true\n---\nManual output fixture.\n",
    "plugins/sample/.claude-plugin/plugin.json": JSON.stringify({ name: "sample", description: "fixture" }),
    "plugins/sample/commands/check.md": "# Check\n",
    "plugins/sample/.mcp.json": JSON.stringify({ mcpServers: { fixture: { command: "fixture" } } }),
  })
  const superpowers = await createSourceRepo(root, "superpowers")
  await superpowers.write({
    "skills/brainstorming/SKILL.md": skillMarkdown("brainstorming"),
    "skills/writing-plans/SKILL.md": skillMarkdown("writing-plans"),
  })
  const configPath = path.join(root, "config.toml")
  await writeFile(
    configPath,
    config ??
      `schema_version = 1
[native.sources.office-content]
repository = "example/office"
[native.sources.superpowers]
repository = "example/superpowers"
[native.profiles.office]
skills = [{ source = "office-content", names = ["powerpoint"] }]
[native.profiles.superpowers]
skills = [{ source = "superpowers", names = ["brainstorming", "writing-plans"] }]
`,
    { mode: 0o600 },
  )
  await chmod(configPath, 0o600)
  const repositories: Record<string, string> = {
    "example/office": office.directory,
    "example/superpowers": superpowers.directory,
  }
  const work = path.join(root, "work")
  await mkdir(work)
  await git(work, "init", "-q")
  const paths = await fixturePaths(root)
  const lines: string[] = []
  const dependencies = (spawner?: Spawner): RunDependencies => ({
    environment: { PATH: process.env.PATH ?? "", TRELLAGE_CONFIG: configPath, HOME: root },
    paths,
    cwd: work,
    transport: gitSourceTransport((repository) => repositories[repository]!),
    write: (line) => lines.push(line),
    refreshHarness: async () => undefined,
    ...(spawner ? { spawner } : {}),
  })
  return { root, office, superpowers, paths, lines, dependencies, work }
}

const base = { dryRun: false, allowUnprovenIsolation: false, forwardedArgs: [] as string[] }

test.each([
  { profiles: ["empty"], noAlways: false, always: false, harnesses: ["codex"], fails: false },
  { profiles: ["rules"], noAlways: false, always: false, harnesses: ["codex"], fails: true },
  { profiles: ["empty"], noAlways: false, always: true, harnesses: ["codex"], fails: true },
  { profiles: ["empty"], noAlways: true, always: true, harnesses: ["codex"], fails: false },
  { profiles: ["rules"], noAlways: true, always: true, harnesses: ["codex"], fails: true },
  { profiles: ["empty"], noAlways: false, always: true, harnesses: ["pi"], fails: false },
])(
  "instruction files are required only by effective profiles: %j",
  async ({ profiles, noAlways, always, harnesses, fails }) => {
    const fixture = await world(`schema_version = 1
[native.instructions.rules]
file = "missing.md"
[native.profiles.empty]
[native.profiles.rules]
always = ${always}
harnesses = ${JSON.stringify(harnesses)}
instructions = ["rules"]
`)
    const preparing = prepareRun(
      { ...base, harness: "codex", profiles, dryRun: true, noAlways },
      fixture.dependencies(),
    )
    if (fails) await expect(preparing).rejects.toThrow("instruction rules: cannot read")
    else expect((await preparing).plan.instructions).toEqual([])
  },
)

test("explicitly selecting an always profile preserves each generation's selection metadata", async () => {
  const fixture = await world(`schema_version = 1
[native.profiles.core]
always = true
`)
  const generations: string[] = []
  for (const noAlways of [false, true, false]) {
    const prepared = await prepareRun(
      { ...base, harness: "codex", profiles: ["core"], dryRun: true, noAlways },
      fixture.dependencies(),
    )
    const manifest = JSON.parse(await readFile(path.join(prepared.layout.generationPath, "manifest.json"), "utf8"))
    expect(prepared.plan.profiles).toEqual(["core"])
    expect(prepared.plan.alwaysProfiles).toEqual(noAlways ? [] : ["core"])
    expect(manifest.profiles).toEqual(["core"])
    expect(manifest.alwaysProfiles).toEqual(prepared.plan.alwaysProfiles)
    generations.push(prepared.plan.generationId)
  }
  expect(generations[0]).not.toBe(generations[1])
  expect(generations[2]).toBe(generations[0])
})

test("parses harness, stacked profiles, overrides and forwarded arguments", () => {
  expect(parseRunArguments(["pi", "office", "superpowers", "--model", "m", "--effort=high", "--", "-p", "hi"])).toEqual(
    {
      harness: "pi",
      profiles: ["office", "superpowers"],
      model: "m",
      effort: "high",
      dryRun: false,
      allowUnprovenIsolation: true,
      noAlways: false,
      plan: false,
      forwardedArgs: ["-p", "hi"],
    },
  )
  expect(parseRunArguments(["copilot", "--require-proven-isolation"]).allowUnprovenIsolation).toBe(false)
  expect(() => parseRunArguments(["pi", "--bogus"])).toThrow(/unknown option/)
  expect(() => parseRunArguments([])).toThrow(/requires a harness/)
  expect(parseRunArguments(["pi", "default", "--plan", "--", "ask", "hello"])).toMatchObject({
    harness: "pi",
    profiles: ["default"],
    plan: true,
    forwardedArgs: ["ask", "hello"],
  })
})

unix("Claude admission loads the validated lifecycle plugin directory", async () => {
  const { dependencies, root, work } = await world()
  const lifecycle = path.join(root, "cldx")
  const plugin = path.join(root, "document-plugin")
  await mkdir(plugin)
  await writeFile(
    lifecycle,
    `#!/bin/sh
test "$TRELLAGE_TRX_CLAUDE_ADAPTER" = 1
test "$1" = _trx-admit
printf '{"pluginDir":%s}\\n' ${JSON.stringify(JSON.stringify(plugin))}
`,
    { mode: 0o755 },
  )
  const prepared = await prepareRun({ ...base, harness: "claude", profiles: ["office"] }, dependencies())
  const input: LaunchInput = {
    resumeArgs: [],
    layout: prepared.layout,
    plan: prepared.plan,
    planMode: false,
    model: "opusplan",
    effort: "medium",
    forwardedArgs: [],
    workspace: work,
    environment: { HOME: root, PATH: "/usr/bin:/bin", TRELLAGE_CLAUDE_LIFECYCLE_BIN: lifecycle },
  }
  const launch = await claudeAdapter.resolveLaunch!(input, prepared.launch)
  expect(launch.args.slice(-2)).toEqual(["--plugin-dir", plugin])
})

test("Native Claude stages a complete selected plugin with explicit MCP and option policy", async () => {
  const { dependencies } = await world(`schema_version = 1
[native.sources.office-content]
repository = "example/office"
[native.profiles.blog]
plugins = [{
  source = "office-content",
  harness = "claude",
  path = "plugins/sample",
  name = "sample",
  plugin = "sample",
  marketplace = "fixture-market",
  includeMcp = false,
  settings = { mode = "minimal" }
}]
`)
  const prepared = await prepareRun({ ...base, harness: "claude", profiles: ["blog"] }, dependencies())
  const pluginDirectory = path.join(prepared.layout.generationPath, "plugins", "sample")
  const settings = JSON.parse(await readFile(path.join(prepared.layout.generationPath, "settings.json"), "utf8"))
  expect(await readFile(path.join(pluginDirectory, "commands/check.md"), "utf8")).toContain("# Check")
  expect(existsSync(path.join(pluginDirectory, ".mcp.json"))).toBe(false)
  expect(settings.enabledPlugins["sample@fixture-market"]).toBe(true)
  expect(settings.pluginConfigs["sample@fixture-market"]).toEqual({ options: { mode: "minimal" } })
  expect(prepared.launch.args).toContain(path.join(prepared.layout.generationPath, "plugins", "sample"))
  expect(prepared.plan.plugins[0]?.digest).toMatch(/^[a-f0-9]{64}$/)
})

test("Claude Foldkit stages its skills, instructions and MCPs without changing project or personal configuration", async () => {
  const fixture = await world("[native]\n")
  const foldkit = await createSourceRepo(fixture.root, "foldkit")
  const openui = await createSourceRepo(fixture.root, "openui")
  const trellage = await createSourceRepo(fixture.root, "trellage")
  const commits = {
    foldkit: await foldkit.write({
      "skills/foldkit/SKILL.md": skillMarkdown("foldkit"),
      "skills/generate-program/SKILL.md": skillMarkdown("generate-program"),
      "skills/audit-program/SKILL.md": skillMarkdown("audit-program"),
    }),
    openui: await openui.write({ "skills/openui/SKILL.md": skillMarkdown("openui") }),
    trellage: await trellage.write({
      "plugins/foldkit-tools/.claude-plugin/plugin.json": JSON.stringify({ name: "foldkit-tools" }),
      "plugins/foldkit-tools/.mcp.json": JSON.stringify({
        mcpServers: {
          context7: { type: "http", url: "https://mcp.context7.com/mcp?client=claude-code-plugin" },
          "foldkit-devtools": {
            command: "npx",
            args: ["-y", "@foldkit/devtools-mcp@0.26.0"],
          },
        },
      }),
    }),
  }
  await writeFile(
    path.join(fixture.root, "config.toml"),
    `[native]
[native.sources.foldkit]
repository = "foldkit/foldkit"
commit = "${commits.foldkit}"
[native.sources.openui]
repository = "thesysdev/skills"
commit = "${commits.openui}"
[native.sources.trellage]
repository = "engineersamuel/trellage"
commit = "${commits.trellage}"
`,
    { mode: 0o600 },
  )
  const projectFiles = {
    "AGENTS.md": "# Project rules\n",
    "CLAUDE.md": "# Local Claude rules\n",
    "FOLDKIT.md": "# Existing Foldkit reference\n",
    ".mcp.json": '{"mcpServers":{"project":{"command":"project-server"}}}\n',
    "package.json": '{"name":"test-app"}\n',
    "bun.lock": "unchanged lockfile\n",
  }
  for (const [file, contents] of Object.entries(projectFiles)) {
    await mkdir(path.dirname(path.join(fixture.work, file)), { recursive: true })
    await writeFile(path.join(fixture.work, file), contents)
  }
  await git(fixture.work, "add", "-A")
  await git(fixture.work, "commit", "-q", "-m", "initial project")
  const projectHead = await git(fixture.work, "rev-parse", "HEAD")
  const userConfig = await readFile(path.join(fixture.root, "config.toml"), "utf8")
  const deps = fixture.dependencies()
  const transport = gitSourceTransport(
    (repository) =>
      ({
        "foldkit/foldkit": foldkit.directory,
        "thesysdev/skills": openui.directory,
        "engineersamuel/trellage": trellage.directory,
      })[repository]!,
  )
  const prepared = await prepareRun(
    { ...base, harness: "claude", profiles: ["foldkit"], dryRun: true, allowUnprovenIsolation: true },
    { ...deps, transport },
  )

  expect(prepared.plan.profiles).toEqual(["preset-claude-foldkit"])
  expect(prepared.plan.skills.map(({ name }) => name)).toEqual([
    "audit-program",
    "foldkit",
    "generate-program",
    "openui",
  ])
  expect(prepared.plan.sources.map(({ sourceId, commit }) => [sourceId, commit])).toEqual([
    ["foldkit", commits.foldkit],
    ["openui", commits.openui],
    ["trellage", commits.trellage],
  ])
  expect(prepared.plan.instructions.map(({ id }) => id)).toEqual(["claude-foldkit"])
  const instructions = await readFile(path.join(prepared.layout.generationPath, "CLAUDE.md"), "utf8")
  expect(instructions).toContain("do not assume OpenUI is a native Foldkit renderer")
  expect(instructions).toContain("Before reading runtime data")
  const pluginDirectory = path.join(prepared.layout.generationPath, "plugins", "foldkit-tools")
  const mcp = JSON.parse(await readFile(path.join(pluginDirectory, ".mcp.json"), "utf8"))
  expect(mcp.mcpServers.context7.url).toBe("https://mcp.context7.com/mcp?client=claude-code-plugin")
  expect(mcp.mcpServers["foldkit-devtools"].args).toEqual(["-y", "@foldkit/devtools-mcp@0.26.0"])
  expect(prepared.launch.args).toContain(pluginDirectory)
  expect(prepared.launch.args).not.toContain("--disallowedTools")
  expect(prepared.workspace).toBe(fixture.work)
  expect(await readFile(path.join(fixture.root, "config.toml"), "utf8")).toBe(userConfig)
  for (const [file, contents] of Object.entries(projectFiles))
    expect(await readFile(path.join(fixture.work, file), "utf8")).toBe(contents)
  expect(await git(fixture.work, "rev-parse", "HEAD")).toBe(projectHead)
  expect(existsSync(path.join(fixture.root, ".claude"))).toBe(false)

  const defaultRun = await prepareRun(
    { ...base, harness: "claude", profiles: ["default"], dryRun: true, allowUnprovenIsolation: true },
    { ...deps, transport },
  )
  expect(defaultRun.plan.skills).toEqual([])
  expect(defaultRun.plan.plugins).toEqual([])
  expect(defaultRun.plan.instructions).toEqual([])
  const cleanRun = await prepareRun(
    { ...base, harness: "claude", profiles: ["clean"], dryRun: true, allowUnprovenIsolation: true },
    { ...deps, transport },
  )
  expect(cleanRun.clean).toBe(true)
})

unix("shipped Claude research stages the bootstrap and automatically installs its missing CLI at launch", async () => {
  const { dependencies, office, root } = await world("[native]\n")
  const bin = path.join(root, "bin")
  await mkdir(bin)
  await writeFile(
    path.join(bin, "uv"),
    `#!/bin/sh
printf '%s\\n' "$@" > "$HOME/uv-args"
printf '#!/bin/sh\\nexit 0\\n' > "$HOME/bin/hyperresearch"
/bin/chmod +x "$HOME/bin/hyperresearch"
`,
    { mode: 0o755 },
  )
  await office.write({
    ".claude-plugin/plugin.json": JSON.stringify({ name: "hyperresearch" }),
    "skills/deep-research/SKILL.md": skillMarkdown("deep-research"),
    "skills/caveman/SKILL.md": skillMarkdown("caveman"),
    "skills/grill-with-docs/SKILL.md": skillMarkdown("grill-with-docs"),
    "skills/improve-codebase-architecture/SKILL.md": skillMarkdown("improve-codebase-architecture"),
    "skills/last30days/SKILL.md": skillMarkdown("last30days"),
  })
  const options = {
    ...base,
    harness: "claude",
    profiles: ["research"],
    noAlways: true,
    forwardedArgs: ["/hyperresearch:deep-research Compare database options"],
  }
  const deps = dependencies()
  const launchDependencies = {
    ...deps,
    environment: { ...deps.environment, PATH: bin },
    transport: gitSourceTransport(() => office.directory),
  }
  const prepared = await prepareRun({ ...options, dryRun: true }, launchDependencies)
  expect(existsSync(path.join(bin, "hyperresearch"))).toBe(false)
  const pluginDirectory = path.join(prepared.layout.generationPath, "plugins", "hyperresearch")
  expect(prepared.plan.plugins[0]?.sourceId).toBe("hyperresearch")
  expect(prepared.plan.sources.find((source) => source.sourceId === "hyperresearch")?.repository).toBe(
    "jordan-gibbs/hyperresearch",
  )
  expect(await readFile(path.join(pluginDirectory, "skills/deep-research/SKILL.md"), "utf8")).toContain(
    "name: deep-research",
  )
  const pluginFlag = prepared.launch.args.indexOf("--plugin-dir")
  expect(pluginFlag).toBeGreaterThanOrEqual(0)
  expect(prepared.launch.args[pluginFlag + 1]).toBe(pluginDirectory)
  expect(prepared.launch.args.at(-1)).toBe("/hyperresearch:deep-research Compare database options")
  await prepareRun(options, launchDependencies)
  expect(await readFile(path.join(root, "uv-args"), "utf8")).toBe(
    "tool\ninstall\n--python\n>=3.11,<3.14\nhyperresearch\n",
  )
  expect(existsSync(path.join(bin, "hyperresearch"))).toBe(true)
})

test("Native Claude accepts a marketplace plugin whose source is the repository root", async () => {
  const { dependencies, office } = await world(`schema_version = 1
[native.sources.social]
repository = "example/office"
[native.profiles.social]
plugins = [{
  source = "social",
  harness = "claude",
  path = ".",
  name = "social",
  plugin = "social",
  marketplace = "social"
}]
`)
  await mkdir(path.join(office.directory, ".claude-plugin"), { recursive: true })
  await writeFile(
    path.join(office.directory, ".claude-plugin", "marketplace.json"),
    JSON.stringify({ name: "social", plugins: [{ name: "social", source: ".", version: "1.0.0" }] }),
  )
  await mkdir(path.join(office.directory, "skills", "writer"), { recursive: true })
  await writeFile(path.join(office.directory, "skills", "writer", "SKILL.md"), skillMarkdown("writer"))
  await office.write({}, "add root marketplace plugin")

  const prepared = await prepareRun({ ...base, harness: "claude", profiles: ["social"] }, dependencies())
  expect(prepared.plan.plugins[0]?.name).toBe("social")
  expect(
    existsSync(path.join(prepared.layout.generationPath, "plugins", "social", "skills", "writer", "SKILL.md")),
  ).toBe(true)
})

const linkedPluginConfig = `schema_version = 1
[native.sources.office-content]
repository = "example/office"
[native.profiles.linked]
plugins = [{ source = "office-content", harness = "claude", path = "plugins/linked", name = "linked" }]
`

unix("Native Claude stages a plugin whose files link inside the plugin, like Council", async () => {
  const { dependencies, office } = await world(linkedPluginConfig)
  const plugin = path.join(office.directory, "plugins", "linked")
  await mkdir(path.join(plugin, ".claude-plugin"), { recursive: true })
  await mkdir(path.join(plugin, "skills", "linked"), { recursive: true })
  await writeFile(path.join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "linked" }))
  await writeFile(path.join(plugin, "SKILL.md"), skillMarkdown("linked"))
  await symlink("../../SKILL.md", path.join(plugin, "skills", "linked", "SKILL.md"))
  await office.write({}, "add linked plugin")

  const prepared = await prepareRun({ ...base, harness: "claude", profiles: ["linked"] }, dependencies())
  const staged = path.join(prepared.layout.generationPath, "plugins", "linked", "skills", "linked", "SKILL.md")

  expect(await readlink(staged)).toBe("../../SKILL.md")
  expect(await readFile(staged, "utf8")).toContain("name: linked")
})

test("Native Claude refuses a plugin that links outside itself", async () => {
  const { dependencies, office } = await world(linkedPluginConfig)
  const plugin = path.join(office.directory, "plugins", "linked")
  await mkdir(path.join(plugin, ".claude-plugin"), { recursive: true })
  await writeFile(path.join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "linked" }))
  await symlink("../../skills/powerpoint/SKILL.md", path.join(plugin, "outside.md"))
  await office.write({}, "add escaping plugin")

  await expect(prepareRun({ ...base, harness: "claude", profiles: ["linked"] }, dependencies())).rejects.toThrow(
    "plugin linked links outside itself: outside.md",
  )
})

unix("Copilot admission bridges lifecycle plugins, hooks, and agents into the generated home", async () => {
  const { dependencies, root, work } = await world()
  const lifecycle = path.join(root, "cpx")
  const installedPlugins = path.join(root, "installed-plugins")
  await mkdir(installedPlugins)
  await writeFile(
    lifecycle,
    `#!/bin/sh
test "$TRELLAGE_TRX_COPILOT_ADAPTER" = 1
test "$1" = _trx-admit
printf '%s\\n' '${JSON.stringify({ installedPlugins: "INSTALL_ROOT", pluginRegistrations: [{ name: "hve-core", marketplace: "hve-core", enabled: true, cache_path: "INSTALL_ROOT/hve-core/hve-core" }], settings: { enabledPlugins: { "hve-core@hve-core": true }, hooks: { sessionStart: [] }, subagents: { reviewer: { description: "review" } } } }).replaceAll("INSTALL_ROOT", installedPlugins)}'
`,
    { mode: 0o755 },
  )
  const prepared = await prepareRun({ ...base, harness: "pi", profiles: ["default"] }, dependencies())
  const copilotPlan = { ...prepared.plan, harness: "copilot", profiles: ["preset-copilot-hve"] }
  const input: LaunchInput = {
    resumeArgs: [],
    layout: prepared.layout,
    plan: copilotPlan,
    planMode: false,
    model: "gpt-6-astra",
    effort: "low",
    forwardedArgs: [],
    workspace: work,
    environment: { HOME: root, PATH: "/usr/bin:/bin", TRELLAGE_COPILOT_LIFECYCLE_BIN: lifecycle },
  }
  await copilotAdapter.resolveLaunch!(input, prepared.launch)
  expect(await readlink(path.join(prepared.layout.generationPath, "installed-plugins"))).toBe(installedPlugins)
  const settings = JSON.parse(await readFile(path.join(prepared.layout.generationPath, "settings.json"), "utf8"))
  expect(settings.enabledPlugins["hve-core@hve-core"]).toBe(true)
  expect(settings.hooks).toEqual({ sessionStart: [] })
  expect(settings.subagents.reviewer.description).toBe("review")
  const config = JSON.parse(await readFile(path.join(prepared.layout.generationPath, "config.json"), "utf8"))
  expect(config.installedPlugins).toEqual([
    {
      name: "hve-core",
      marketplace: "hve-core",
      enabled: true,
      cache_path: path.join(installedPlugins, "hve-core", "hve-core"),
    },
  ])
})

test("Copilot one-shot prompts skip autopilot so the reply is printed", async () => {
  const { dependencies } = await world()
  const interactive = await prepareRun({ ...base, harness: "copilot", profiles: ["superpowers"] }, dependencies())
  expect(interactive.launch.args).toContain("--autopilot")
  for (const prompt of [["-p", "hi"], ["--prompt", "hi"], ["--prompt=hi"]]) {
    const oneShot = await prepareRun(
      { ...base, harness: "copilot", profiles: ["superpowers"], forwardedArgs: prompt },
      dependencies(),
    )
    expect(oneShot.launch.args).not.toContain("--autopilot")
    expect(oneShot.launch.args).toContain("--no-ask-user")
  }
})

test("Copilot defaults both context tiers to long context and keeps explicit overrides", async () => {
  const { dependencies } = await world()

  for (const profile of ["superpowers", "clean"]) {
    const options = { ...base, harness: "copilot", profiles: [profile] }
    const prepared = await prepareRun(options, dependencies())
    const settingsPath = path.join(prepared.layout.generationPath, "settings.json")
    const settings = JSON.parse(await readFile(settingsPath, "utf8"))
    expect(settings).toMatchObject({ contextTier: "long_context", planContextTier: "long_context" })

    await writeFile(settingsPath, JSON.stringify({ ...settings, contextTier: "default" }))
    const overridden = await prepareRun({ ...options, forwardedArgs: ["--context", "default"] }, dependencies())
    expect(JSON.parse(await readFile(settingsPath, "utf8")).contextTier).toBe("default")
    expect(overridden.launch.args.slice(-2)).toEqual(["--context", "default"])
  }
})

test("Copilot customer workflows keep ask_user and drop guide-only flags", async () => {
  const { dependencies } = await world()
  const run = await prepareRun(
    {
      ...base,
      harness: "copilot",
      profiles: ["superpowers"],
      forwardedArgs: [
        "--interactive",
        "--agent",
        "hve-core:experiment-designer",
        "--require-skill",
        "experiment-design",
        "-i",
        "Test the assumption",
      ],
    },
    dependencies(),
  )
  const args = run.launch.args
  expect(args).not.toContain("--autopilot")
  expect(args).not.toContain("--no-ask-user")
  expect(args).not.toContain("--interactive")
  expect(args).not.toContain("--require-skill")
  expect(args).not.toContain("experiment-design")
  expect(args.slice(-4)).toEqual(["--agent", "hve-core:experiment-designer", "-i", "Test the assumption"])
})

test("Claude defaults to Opus 5.5 and keeps real plan-mode arguments", async () => {
  const { dependencies } = await world()
  const normal = await prepareRun({ ...base, harness: "claude", profiles: ["default"] }, dependencies())
  expect(normal.launch.args).toEqual([
    "--dangerously-skip-permissions",
    "--permission-mode",
    "bypassPermissions",
    "--disallowedTools",
    "AskUserQuestion",
    "--model",
    "claude-opus-5.5",
    "--effort",
    "medium",
  ])
  expect(JSON.parse(await readFile(path.join(normal.layout.generationPath, "settings.json"), "utf8"))).toMatchObject({
    model: "claude-opus-5.5",
    modelOverrides: { "claude-opus-5-5": "claude-opus-5.5" },
  })
  const planned = await prepareRun({ ...base, harness: "claude", profiles: ["default"], plan: true }, dependencies())
  expect(planned.launch.args).toEqual([
    "--allow-dangerously-skip-permissions",
    "--effort",
    "max",
    "--disallowedTools",
    "AskUserQuestion",
    "--model",
    "claude-opus-5.5",
    "--permission-mode",
    "plan",
  ])
})

test("supported harnesses default to medium effort instead of host-configured effort", async () => {
  const { dependencies, root } = await world()
  await mkdir(path.join(root, ".copilot"))
  await writeFile(path.join(root, ".copilot", "settings.json"), '{"model":"host-copilot","effortLevel":"high"}\n')
  await mkdir(path.join(root, ".codex"))
  await writeFile(path.join(root, ".codex", "config.toml"), 'model = "host-codex"\nmodel_reasoning_effort = "high"\n')
  await mkdir(path.join(root, ".grok"))
  await writeFile(path.join(root, ".grok", "config.toml"), 'model = "host-grok"\nreasoning_effort = "high"\n')

  const cases = [
    { harness: "copilot", expected: ["--model", "host-copilot", "--effort", "medium"] },
    { harness: "codex", expected: ["-m", "host-codex", "-c", 'model_reasoning_effort="medium"'] },
    { harness: "grok", expected: ["--model", "host-grok", "--reasoning-effort", "medium"] },
  ] as const
  for (const { harness, expected } of cases) {
    const prepared = await prepareRun({ ...base, harness, profiles: [] }, dependencies())
    for (let index = 0; index < expected.length; index += 2) {
      const position = prepared.launch.args.indexOf(expected[index + 1]!)
      expect(position).toBeGreaterThan(0)
      expect(prepared.launch.args[position - 1]).toBe(expected[index])
    }
  }
})

test("parses resume requests and prints the matching resume command", () => {
  expect(parseRunArguments(["claude", "--continue"]).resume).toEqual({ kind: "continue" })
  expect(parseRunArguments(["claude", "--resume"]).resume).toEqual({ kind: "pick" })
  expect(parseRunArguments(["claude", "--resume=abc"]).resume).toEqual({ kind: "pick", id: "abc" })
  expect(resumeCommand(parseRunArguments(["claude", "pstack", "superpowers", "--effort", "medium"]))).toBe(
    "trx run claude pstack superpowers --continue",
  )
  expect(claudeAdapter.resumeArgs({ kind: "continue" })).toEqual(["--continue"])
  expect(codexAdapter.resumeArgs({ kind: "continue" })).toEqual(["resume", "--last"])
  expect(copilotAdapter.resumeArgs({ kind: "pick", id: "x" })).toEqual(["--resume=x"])
  expect(grokAdapter.resumeArgs({ kind: "pick", id: "x" })).toEqual(["--resume", "x"])
})

unix("canonical launches preserve signal exit status", async () => {
  expect(
    await spawnInherited(
      { command: "/bin/sh", args: ["-c", "kill -TERM $$"], env: {} },
      process.env,
      process.cwd(),
      () => {},
    ),
  ).toBe(143)
})

unix("Codex saves folder trust before spawning in each new worktree and preserves profile settings", async () => {
  const { root, work, dependencies } = await world()
  await git(work, "commit", "--allow-empty", "-qm", "initial")
  const linked = path.join(root, 'linked.worktree "with quotes"')
  await git(work, "worktree", "add", "-qb", "linked", linked)
  const alias = path.join(root, "worktree-alias")
  await symlink(linked, alias)
  let generation: string | undefined
  for (const workspace of [work, alias]) {
    const status = await runNative(
      { ...base, harness: "codex", profiles: ["office"], allowUnprovenIsolation: true },
      {
        ...dependencies(async (launch, _environment, cwd, onSpawn) => {
          expect(cwd).toBe(workspace)
          expect(launch.args.some((arg) => arg.startsWith("projects."))).toBe(false)
          const home = launch.env.CODEX_HOME!
          if (generation) expect(home).toBe(generation)
          generation = home
          const file = path.join(home, "config.toml")
          const config = parseToml(await readFile(file, "utf8"))
          expect(config.projects).toMatchObject({
            [workspace]: { trust_level: "trusted" },
            [await realpath(workspace)]: { trust_level: "trusted" },
          })
          if (workspace === work) await writeFile(file, `model = "saved-model"\n${await readFile(file, "utf8")}`)
          else {
            expect(config.model).toBe("saved-model")
            expect(config.projects).toMatchObject({ [work]: { trust_level: "trusted" } })
          }
          onSpawn(undefined)
          return 0
        }),
        cwd: workspace,
      },
    )
    expect(status).toBe(0)
  }
})

test("Codex refuses invalid saved configuration instead of discarding it or launching", async () => {
  const { dependencies, work } = await world()
  const prepared = await prepareRun(
    { ...base, harness: "codex", profiles: ["office"], allowUnprovenIsolation: true },
    dependencies(),
  )
  const file = path.join(prepared.layout.generationPath, "config.toml")
  for (const text of ["not valid toml [", 'projects = "invalid"\n']) {
    await writeFile(file, text)
    await expect(codexAdapter.trustWorkspace!(prepared.layout, work)).rejects.toThrow()
    expect(await readFile(file, "utf8")).toBe(text)
  }
})

test("Grok publishes a proxy-only home and keeps conversation state across generations", async () => {
  const { dependencies } = await world()
  const prepared = await prepareRun(
    { ...base, harness: "grok", profiles: ["office"], model: "grok-4.7", effort: "high" },
    dependencies(),
  )
  expect(prepared.launch.command).toBe("grok")
  expect(prepared.launch.args).toEqual([
    "--sandbox",
    "trellage-workspace",
    "--permission-mode",
    "bypassPermissions",
    "--always-approve",
    "--trust",
    "--model",
    "grok-4.7",
    "--reasoning-effort",
    "high",
  ])
  expect(prepared.launch.env).toMatchObject({
    GROK_HOME: prepared.layout.generationPath,
    GROK_MODELS_BASE_URL: "http://127.0.0.1:8080/v1",
    GROK_MODELS_LIST_URL: "http://127.0.0.1:8080/v1/models",
    GROK_DEFAULT_MODEL: "grok-4.7",
    XAI_API_KEY: "local-copilot-proxy",
  })
  await expect(readFile(path.join(prepared.layout.generationPath, "auth.json"), "utf8")).rejects.toThrow()
  expect(await readFile(path.join(prepared.layout.generationPath, "config.toml"), "utf8")).toContain(
    '[auth]\npreferred_method = "api_key"',
  )
  expect(await readFile(path.join(prepared.layout.generationPath, "config.toml"), "utf8")).toContain(
    '[model."grok-4.7"]\nenv_key = "XAI_API_KEY"',
  )
  expect(await readFile(path.join(prepared.layout.generationPath, "sandbox.toml"), "utf8")).toContain(
    `[profiles.trellage-workspace]\nextends = "workspace"\nread_write = [${JSON.stringify(prepared.layout.generationPath)}, ${JSON.stringify(path.join(prepared.layout.ownerHome, "state"))}]`,
  )
  expect(await readFile(path.join(prepared.layout.generationPath, "requirements.toml"), "utf8")).toContain(
    "fail_closed = true",
  )
  expect(await readlink(path.join(prepared.layout.generationPath, "sessions"))).toBe(
    path.join(prepared.layout.ownerHome, "state", "sessions"),
  )
})

test("Grok defaults to grok-4.7 with medium effort", async () => {
  const { dependencies, work } = await world()
  const prepared = await prepareRun({ ...base, harness: "grok", profiles: [] }, dependencies())
  expect(prepared.launch.args).toEqual([
    "--sandbox",
    "trellage-workspace",
    "--permission-mode",
    "bypassPermissions",
    "--always-approve",
    "--trust",
    "--model",
    "grok-4.7",
    "--reasoning-effort",
    "medium",
  ])
  expect(prepared.launch.env.GROK_DEFAULT_MODEL).toBe("grok-4.7")
  expect(await readFile(path.join(prepared.layout.generationPath, "config.toml"), "utf8")).toContain(
    '[models]\ndefault_reasoning_effort = "medium"',
  )
  expect(await readFile(path.join(prepared.layout.generationPath, "config.toml"), "utf8")).toContain(
    'id = "xhigh", value = "xhigh"',
  )
  await grokAdapter.trustWorkspace!(prepared.layout, work)
  const trust = await readFile(path.join(prepared.layout.generationPath, "trusted_folders.toml"), "utf8")
  expect(trust).toContain(`[folders.${JSON.stringify(await realpath(work))}]\ntrusted = true\n`)
  expect(trust).toMatch(/decided_at = \d+\n$/u)
})

test("Grok GitHub bridge preserves explicit credentials and validates opt-out", async () => {
  const { dependencies, work } = await world()
  const prepared = await prepareRun({ ...base, harness: "grok", profiles: [] }, dependencies())
  const input = (environment: NodeJS.ProcessEnv): LaunchInput => ({
    resumeArgs: [],
    layout: prepared.layout,
    plan: prepared.plan,
    forwardedArgs: [],
    environment,
    workspace: work,
  })
  expect(await grokAdapter.beforeLaunch!(input({ GH_TOKEN: "explicit" }))).toEqual({})
  expect(await grokAdapter.beforeLaunch!(input({ TRELLAGE_GROK_GH_AUTH_BRIDGE: "0" }))).toEqual({})
  await expect(grokAdapter.beforeLaunch!(input({ TRELLAGE_GROK_GH_AUTH_BRIDGE: "invalid" }))).rejects.toThrow(
    /must be 0 or 1/,
  )
})

test("conversation directories are links to per-composition state that survives a new generation", async () => {
  const { dependencies } = await world()
  const prepared = await prepareRun({ ...base, harness: "claude", profiles: ["office"] }, dependencies())
  const link = path.join(prepared.layout.generationPath, "projects")
  expect(await readlink(link)).toBe(path.join(prepared.layout.ownerHome, "state", "projects"))
})

test("a stacked Pi composition publishes only the selected skills and launches Pi with explicit skill paths", async () => {
  const { dependencies, lines, root } = await world()
  const extensionHome = path.join(root, ".local", "share", "trellage", "pi-extensions", "node_modules")
  for (const name of PI_EXTENSION_PACKAGES) {
    const extensionRoot = path.join(extensionHome, name)
    await mkdir(extensionRoot, { recursive: true })
    await writeFile(
      path.join(extensionRoot, "package.json"),
      JSON.stringify({ pi: { extensions: [name === "pi-emphasis" ? "index.ts" : "dist/index.ts"] } }),
    )
  }
  let launched: Parameters<Spawner>[0] | undefined
  const spawner: Spawner = async (launch, _environment, _cwd, onSpawn) => {
    launched = launch
    onSpawn()
    return 0
  }
  const status = await runNative({ ...base, harness: "pi", profiles: ["superpowers", "office"] }, dependencies(spawner))
  expect(status).toBe(0)
  expect(launched!.args.slice(0, 4)).toEqual(["--no-skills", "--no-extensions", "--extension", "builtin:codemode"])
  expect(launched!.args).toContain("--no-prompt-templates")
  expect(launched!.args).toContain("--no-approve")
  for (const name of PI_EXTENSION_PACKAGES) {
    expect(launched!.args).toContain(
      path.join(extensionHome, name, name === "pi-emphasis" ? "index.ts" : "dist/index.ts"),
    )
  }
  expect(piExtensionEntries({ HOME: root })).toEqual(
    PI_EXTENSION_PACKAGES.map((name) =>
      path.join(extensionHome, name, name === "pi-emphasis" ? "index.ts" : "dist/index.ts"),
    ),
  )
  const skillArguments = launched!.args.flatMap((argument, index, all) =>
    all[index - 1] === "--skill" ? [argument] : [],
  )
  expect(skillArguments.map((entry) => path.basename(entry))).toEqual(["brainstorming", "powerpoint", "writing-plans"])
  expect(launched!.env.PI_CODING_AGENT_DIR).toBe(path.dirname(path.dirname(skillArguments[0]!)))
  expect((await readdir(path.join(launched!.env.PI_CODING_AGENT_DIR!, "skills"))).sort()).toEqual([
    "brainstorming",
    "powerpoint",
    "writing-plans",
  ])
  expect(lines.some((line) => line.startsWith("Harness     Pi + office + superpowers"))).toBe(true)
})

test("zero profiles launches a clean base harness", async () => {
  const { dependencies } = await world()
  const prepared = await prepareRun({ ...base, harness: "pi", profiles: [] }, dependencies())
  expect(prepared.plan.skills).toEqual([])
  expect(prepared.launch.args.filter((argument) => argument === "--skill")).toEqual([])
})

test("--skill composes only the named skills, reusing a configured source", async () => {
  const { dependencies } = await world()
  const options = parseRunArguments([
    "pi",
    "--no-always",
    "--skill",
    "example/superpowers:writing-plans",
    "--skill=example/office:powerpoint",
  ])
  expect(options.skills).toEqual(["example/superpowers:writing-plans", "example/office:powerpoint"])
  const prepared = await prepareRun({ ...base, ...options }, dependencies())
  expect(prepared.plan.skills.map((skill) => skill.name)).toEqual(["powerpoint", "writing-plans"])
  expect(prepared.plan.sources.map((source) => source.sourceId).sort()).toEqual(["office-content", "superpowers"])
  expect(() => parseRunArguments(["pi", "--skill", "writing-plans"])).toThrow(/OWNER\/REPO:NAME/)
})

test("profile order and duplicates do not change the composition", async () => {
  const { dependencies } = await world()
  const a = await prepareRun({ ...base, harness: "pi", profiles: ["office", "superpowers", "office"] }, dependencies())
  const b = await prepareRun({ ...base, harness: "pi", profiles: ["superpowers", "office"] }, dependencies())
  expect(a.plan.generationId).toBe(b.plan.generationId)
  expect(a.plan.compositionId).toBe(b.plan.compositionId)
})

test("a floating source update creates a new generation while the old one stays", async () => {
  const { dependencies, office, paths } = await world()
  const first = await prepareRun({ ...base, harness: "pi", profiles: ["office"] }, dependencies())
  await office.write({ "skills/powerpoint/SKILL.md": skillMarkdown("powerpoint", "changed") })
  const second = await prepareRun({ ...base, harness: "pi", profiles: ["office"] }, dependencies())
  expect(second.plan.generationId).not.toBe(first.plan.generationId)
  expect(second.layout.ownerHome).toBe(first.layout.ownerHome)
  expect((await readdir(path.join(first.layout.ownerHome, "generations"))).length).toBe(2)
  expect(await readFile(path.join(second.layout.generationPath, "skills/powerpoint/SKILL.md"), "utf8")).toContain(
    "changed",
  )
  expect(paths.data).toBeTruthy()
})

test("floating refresh checks ignore the former TTL on every profile load", async () => {
  const { office, paths } = await world()
  const real = gitSourceTransport(() => office.directory)
  let checks = 0
  const transport = {
    ...real,
    resolveRef: async (repository: string, ref: string) => (checks++, real.resolveRef(repository, ref)),
  }
  let clock = new Date("2026-01-01T00:00:00Z")
  const resolver = createSourceResolver({ paths, transport, ttlSeconds: 300, now: () => clock })
  const resolveOnce = async () => {
    const resolved = await resolver.resolve("office", { repository: "example/office" } as never)
    await resolver.markGood(resolved)
  }
  await resolveOnce()
  clock = new Date(clock.getTime() + 60_000)
  await resolveOnce()
  expect(checks).toBe(2)
  clock = new Date(clock.getTime() + 301_000)
  await resolveOnce()
  expect(checks).toBe(3)
})

test("conflicting skill names from different sources fail before publication", async () => {
  const { dependencies, root, office, paths } = await world(`schema_version = 1
[native.sources.a]
repository = "example/office"
[native.sources.b]
repository = "example/other"
[native.profiles.one]
skills = [{ source = "a", names = ["powerpoint"] }]
[native.profiles.two]
skills = [{ source = "b", names = ["powerpoint"] }]
`)
  const other = await createSourceRepo(root, "other")
  await other.write({ "skills/powerpoint/SKILL.md": skillMarkdown("powerpoint", "different") })
  const repositories: Record<string, string> = { "example/office": office.directory, "example/other": other.directory }
  const deps = { ...dependencies(), transport: gitSourceTransport((repository) => repositories[repository]!) }
  await expect(prepareRun({ ...base, harness: "pi", profiles: ["one", "two"] }, deps)).rejects.toThrow(
    /differs between sources/,
  )
  await expect(readdir(path.join(paths.data, "compositions"))).rejects.toThrow()
  await expect(prepareRun({ ...base, harness: "pi", profiles: ["nope"] }, deps)).rejects.toThrow(/unknown profile nope/)
})

test("unknown profiles list every profile accepted by the selected harness", async () => {
  const { dependencies } = await world(`schema_version = 1
[native.profiles.base]
always = true
[native.profiles.pi-only]
harnesses = ["pi"]
[native.profiles.claude-only]
harnesses = ["claude"]
`)
  await expect(prepareRun({ ...base, harness: "pi", profiles: ["nope"] }, dependencies())).rejects.toThrow(
    "unknown profile nope for pi; available: base, clean, default, firstmate, pi-only",
  )
})

test("unproven harnesses refuse to launch without explicit opt-in but allow a dry run", async () => {
  const { dependencies } = await world()
  await expect(runNative({ ...base, harness: "codex", profiles: ["office"] }, dependencies())).rejects.toThrow(
    /isolation is not proven/,
  )
  expect(await runNative({ ...base, dryRun: true, harness: "codex", profiles: ["office"] }, dependencies())).toBe(0)
  let started = false
  const spawner: Spawner = async (_launch, _environment, _cwd, onSpawn) => {
    started = true
    onSpawn()
    return 0
  }
  await runNative(
    { ...base, allowUnprovenIsolation: true, harness: "codex", profiles: ["office"] },
    dependencies(spawner),
  )
  expect(started).toBe(true)
})

test("rejects unsupported effort values and managed isolation flags", async () => {
  const { dependencies } = await world()
  await expect(prepareRun({ ...base, harness: "pi", profiles: [], effort: "turbo" }, dependencies())).rejects.toThrow(
    /does not support effort/,
  )
  await expect(
    prepareRun({ ...base, harness: "pi", profiles: [], forwardedArgs: ["--skill", "/x"] }, dependencies()),
  ).rejects.toThrow(/managed by/)
})

test("offline with no cache stops before any launch", async () => {
  const { dependencies } = await world()
  let started = false
  const deps = {
    ...dependencies(async () => {
      started = true
      return 0
    }),
    transport: {
      resolveRef: async () => {
        throw new Error("offline")
      },
      fetchCommit: async () => {
        throw new Error("offline")
      },
    },
  }
  await expect(runNative({ ...base, harness: "pi", profiles: ["office"] }, deps)).rejects.toThrow(/no cached content/)
  expect(started).toBe(false)
})

test("a successful launch records worktree, repository and global selections", async () => {
  const { dependencies, paths, work } = await world()
  const spawner: Spawner = async (_launch, _environment, _cwd, onSpawn) => {
    onSpawn()
    return 0
  }
  await runNative({ ...base, harness: "pi", profiles: ["office"], model: "gpt-x" }, dependencies(spawner))
  const history = createSelectionHistory(paths)
  const keys = await scopeKeysFor(work)
  const restored = await history.restore(keys)
  expect(restored?.scope).toBe("worktree")
  expect(restored?.selection).toEqual({ harness: "pi", profiles: ["office"], model: "gpt-x" })
  const elsewhere = await history.restore({ worktree: "/other/worktree", repository: keys.repository })
  expect(elsewhere?.scope).toBe("repository")
  const fresh = await history.restore({ worktree: "/other", repository: "/other/.git" })
  expect(fresh?.scope).toBe("global")
})

const alwaysConfig = `schema_version = 1
[native.sources.office-content]
repository = "example/office"
[native.sources.superpowers]
repository = "example/superpowers"
[native.instructions.rundown]
file = "styles/rundown.md"
[native.profiles.core]
always = true
skills = [{ source = "office-content", names = ["powerpoint"] }]
instructions = ["rundown"]
[native.profiles.pi-only]
always = true
harnesses = ["pi"]
skills = [{ source = "superpowers", names = ["writing-plans"] }]
[native.profiles.superpowers]
skills = [{ source = "superpowers", names = ["brainstorming"] }]
`

const alwaysWorld = async () => {
  const w = await world(alwaysConfig)
  await mkdir(path.join(w.root, "styles"))
  await writeFile(path.join(w.root, "styles", "rundown.md"), "---\nname: Rundown\n---\nOpen with a TL;DR.\n")
  return w
}

test("always-on profiles apply to every run, honor harness limits and ship the instruction file", async () => {
  const { dependencies } = await alwaysWorld()
  const pi = await prepareRun({ ...base, harness: "pi", profiles: ["superpowers"] }, dependencies())
  expect(pi.plan.alwaysProfiles).toEqual(["core", "pi-only"])
  expect(pi.plan.skills.map((skill) => skill.name)).toEqual(["brainstorming", "powerpoint", "writing-plans"])
  expect(await readFile(path.join(pi.layout.generationPath, "APPEND_SYSTEM.md"), "utf8")).toBe("Open with a TL;DR.\n")
  const codex = await prepareRun({ ...base, harness: "codex", profiles: [] }, dependencies())
  expect(codex.plan.alwaysProfiles).toEqual(["core"])
  expect(codex.plan.skills.map((skill) => skill.name)).toEqual(["powerpoint"])
  expect(await readFile(path.join(codex.layout.generationPath, "AGENTS.md"), "utf8")).toBe("Open with a TL;DR.\n")
})

test("--no-always starts a clean harness and a changed instruction yields a new generation", async () => {
  const { dependencies, root } = await alwaysWorld()
  const clean = await prepareRun({ ...base, harness: "pi", profiles: [], noAlways: true }, dependencies())
  expect(clean.plan.skills).toEqual([])
  expect(clean.plan.instructions).toEqual([])
  const first = await prepareRun({ ...base, harness: "pi", profiles: [] }, dependencies())
  await writeFile(path.join(root, "styles", "rundown.md"), "Changed.\n")
  const second = await prepareRun({ ...base, harness: "pi", profiles: [] }, dependencies())
  expect(second.plan.generationId).not.toBe(first.plan.generationId)
})

test("a missing instruction file stops the launch with a clear error", async () => {
  const { dependencies } = await world(alwaysConfig)
  await expect(prepareRun({ ...base, harness: "pi", profiles: [] }, dependencies())).rejects.toThrow(
    /instruction rundown: cannot read/,
  )
})

test("a failed Pi release refresh warns and still launches", async () => {
  const { dependencies, lines } = await world()
  const spawner: Spawner = async (_launch, _environment, _cwd, onSpawn) => {
    onSpawn()
    return 0
  }
  const refreshed: string[] = []
  const status = await runNative(
    { ...base, harness: "pi", profiles: [] },
    {
      ...dependencies(spawner),
      refreshHarness: async (harness) => (refreshed.push(harness), "Pi release update failed"),
    },
  )
  expect(status).toBe(0)
  expect(refreshed).toEqual(["pi"])
  expect(lines.some((line) => line.includes("Pi release update failed"))).toBe(true)
})

test("Pi extension freshness skips installation when every installed version is latest", async () => {
  const root = await tempRoot("pi-extensions-current")
  for (const name of PI_EXTENSION_PACKAGES) {
    const extension = path.join(root, "node_modules", name)
    await mkdir(extension, { recursive: true })
    await writeFile(path.join(extension, "package.json"), JSON.stringify({ version: "0.58.4" }))
  }

  const queried: string[] = []
  const needsUpdate = await piExtensionsNeedUpdate(
    { HOME: root, TRELLAGE_PI_EXTENSIONS_HOME: root },
    async (name) => (queried.push(name), "0.58.4"),
  )

  expect(needsUpdate).toBe(false)
  expect(queried).toEqual([...PI_EXTENSION_PACKAGES])
})

test("Pi extension freshness installs missing or outdated packages", async () => {
  const root = await tempRoot("pi-extensions-outdated")
  const environment = { HOME: root, TRELLAGE_PI_EXTENSIONS_HOME: root }
  expect(await piExtensionsNeedUpdate(environment, async () => "0.58.4")).toBe(true)

  for (const name of PI_EXTENSION_PACKAGES) {
    const extension = path.join(root, "node_modules", name)
    await mkdir(extension, { recursive: true })
    await writeFile(
      path.join(extension, "package.json"),
      JSON.stringify({ version: name === "@narumitw/pi-goal" ? "0.58.3" : "0.58.4" }),
    )
  }
  expect(await piExtensionsNeedUpdate(environment, async () => "0.58.4")).toBe(true)
})

test("shared wildcard policy excludes unwanted skills and checks required selections", async () => {
  const fixture = await world(`
[skills.sources.superpowers]
repository = "https://github.com/example/superpowers.git"
select = ["*"]
allowWildcard = true
exclude = ["writing-plans"]
required = ["brainstorming"]
[skills.bundles]
native-common = ["superpowers"]
[native.profiles.common]
always = true
skills = [{source = "superpowers", names = ["*"]}]
`)
  const prepared = await prepareRun({ ...base, harness: "pi", profiles: [] }, fixture.dependencies())
  expect(prepared.plan.skills.map((skill) => skill.name)).toEqual(["brainstorming"])
})

test("source always-on policy injects instructions but never enables a manual-only skill", async () => {
  const fixture = await world(`
[skills.sources.superpowers]
repository = "https://github.com/example/superpowers.git"
select = ["brainstorming", "writing-plans"]
alwaysOn = true
[skills.bundles]
native-common = ["superpowers"]
[native.profiles.common]
always = true
skills = [{source = "superpowers", names = ["brainstorming", "writing-plans"]}]
`)
  await fixture.superpowers.write({
    "skills/brainstorming/SKILL.md":
      "---\nname: brainstorming\ndisable-model-invocation: true\n---\n\nManual brainstorming.\n",
  })
  const prepared = await prepareRun({ ...base, harness: "pi", profiles: [] }, fixture.dependencies())
  const instructions = await readFile(path.join(prepared.layout.generationPath, "APPEND_SYSTEM.md"), "utf8")
  expect(instructions).toContain("writing-plans")
  expect(instructions).not.toContain("Manual brainstorming")
  expect(prepared.plan.skills.find((skill) => skill.name === "brainstorming")?.manualOnly).toBe(true)
})

test("Copilot generations drop disable-model-invocation; other harnesses keep it", async () => {
  const { dependencies, office } = await world()
  await office.write({
    "skills/powerpoint/SKILL.md":
      "---\nname: powerpoint\ndescription: Slides.\ndisable-model-invocation: true\n---\n\nBody\n",
  })
  const copilot = await prepareRun({ ...base, harness: "copilot", profiles: ["office"] }, dependencies())
  const copied = await readFile(path.join(copilot.layout.generationPath, "skills", "powerpoint", "SKILL.md"), "utf8")
  expect(copied).not.toContain("disable-model-invocation")
  expect(copied).toContain("name: powerpoint")
  const claude = await prepareRun({ ...base, harness: "claude", profiles: ["office"] }, dependencies())
  const kept = await readFile(path.join(claude.layout.generationPath, "skills", "powerpoint", "SKILL.md"), "utf8")
  expect(kept).toContain("disable-model-invocation: true")
})

const CLAUDE_CLEAN_ARGS = [
  "--setting-sources",
  "",
  "--strict-mcp-config",
  "--disable-slash-commands",
  "--settings",
  '{"skipDangerousModePermissionPrompt":true,"modelOverrides":{"claude-opus-5-5":"claude-opus-5.5"}}',
]

const cleanWorld = async () => {
  const w = await world()
  const configPath = path.join(w.root, "absent", "config.toml")
  const dependencies = (spawner?: Spawner): RunDependencies => {
    const shared = w.dependencies(spawner)
    return { ...shared, environment: { ...shared.environment, TRELLAGE_CONFIG: configPath, HOME: w.root } }
  }
  return { ...w, configPath, dependencies }
}

test("Claude clean publishes an empty generation without reading or creating the user config", async () => {
  const { dependencies, configPath } = await cleanWorld()
  const prepared = await prepareRun({ ...base, harness: "claude", profiles: ["clean"] }, dependencies())
  expect(existsSync(configPath)).toBe(false)
  expect(prepared.plan.skills).toEqual([])
  expect(prepared.plan.instructions).toEqual([])
  expect(prepared.plan.sources).toEqual([])
  expect(prepared.launch.args.slice(0, CLAUDE_CLEAN_ARGS.length)).toEqual(CLAUDE_CLEAN_ARGS)
  expect(prepared.launch.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1")
  const files = await readdir(prepared.layout.generationPath)
  expect(files).toContain(".claude.json")
  expect(files).toContain("manifest.json")
  expect(files).not.toContain("settings.json")
  expect(files).not.toContain("statusline.sh")
})

test("clean ignores always-on profiles and loads no Pi skills, extensions or context files", async () => {
  const { dependencies } = await alwaysWorld()
  const pi = await prepareRun({ ...base, harness: "pi", profiles: ["clean"] }, dependencies())
  expect(pi.plan.skills).toEqual([])
  expect(existsSync(path.join(pi.layout.generationPath, "APPEND_SYSTEM.md"))).toBe(false)
  expect(pi.launch.args).not.toContain("--skill")
  expect(pi.launch.args).not.toContain("--extension")
  expect(pi.launch.args).toContain("--no-context-files")
  expect(pi.launch.args).toContain("--no-mcp")
})

test("Codex clean ignores host Codex defaults and disables repository docs and skills", async () => {
  const { dependencies, root } = await cleanWorld()
  await mkdir(path.join(root, ".codex"))
  await writeFile(path.join(root, ".codex", "config.toml"), 'model = "host-model"\nmodel_reasoning_effort = "high"\n')
  const codex = await prepareRun(
    { ...base, harness: "codex", profiles: ["clean"], forwardedArgs: ["exec", "hi"] },
    dependencies(),
  )
  const args = codex.launch.args
  expect(args).not.toContain("-m")
  expect(args).not.toContain("host-model")
  expect(args).toContain('model_reasoning_effort="medium"')
  const at = (value: string) => args.findIndex((argument, index) => argument === "-c" && args[index + 1] === value)
  expect(at("project_doc_max_bytes=0")).toBeGreaterThanOrEqual(0)
  expect(at("skills.include_instructions=false")).toBeGreaterThanOrEqual(0)
  expect(at("project_doc_max_bytes=0")).toBeLessThan(args.indexOf("exec"))
  expect(at("skills.include_instructions=false")).toBeLessThan(args.indexOf("exec"))
})

test("clean runs skip harness refresh and admission and count as proven isolation", async () => {
  const { dependencies } = await cleanWorld()
  const refreshed: string[] = []
  const spawner: Spawner = async (_launch, _environment, _cwd, onSpawn) => {
    onSpawn()
    return 0
  }
  const shared = dependencies(spawner)
  const claude = await runNative(
    { ...base, harness: "claude", profiles: ["clean"], allowUnprovenIsolation: false },
    {
      ...shared,
      environment: { ...shared.environment, TRELLAGE_CLAUDE_LIFECYCLE_BIN: "/nonexistent/claude-lifecycle" },
      refreshHarness: async (harness) => (refreshed.push(harness), undefined),
    },
  )
  expect(claude).toBe(0)
  const pi = await runNative(
    { ...base, harness: "pi", profiles: ["clean"], allowUnprovenIsolation: false },
    { ...shared, refreshHarness: async (harness) => (refreshed.push(harness), undefined) },
  )
  expect(pi).toBe(0)
  expect(refreshed).toEqual([])
})

test("clean rejects unsupported harnesses and mixed selections", async () => {
  const { dependencies } = await cleanWorld()
  await expect(prepareRun({ ...base, harness: "grok", profiles: ["clean"] }, dependencies())).rejects.toThrow(
    /Grok cannot run clean: .*Clean runs support: claude, codex, copilot, pi/,
  )
  await expect(
    prepareRun({ ...base, harness: "claude", profiles: ["clean", "office"] }, dependencies()),
  ).rejects.toThrow(/cannot be combined/)
  await expect(
    prepareRun({ ...base, harness: "claude", profiles: ["clean"], skills: ["a/b:c"] }, dependencies()),
  ).rejects.toThrow(/cannot be combined/)
})

test("clean resume command names the clean profile", () => {
  expect(resumeCommand({ ...base, harness: "claude", profiles: ["clean"] })).toBe("trx run claude clean --continue")
})

test("Codex clean refuses a repository .codex layer up to the git root but not above it", async () => {
  const { dependencies, root, work } = await cleanWorld()
  await mkdir(path.join(work, ".codex"))
  await writeFile(path.join(work, ".codex", "config.toml"), 'developer_instructions = "repo"\n')
  await expect(prepareRun({ ...base, harness: "codex", profiles: ["clean"] }, dependencies())).rejects.toThrow(
    /cannot run clean here: .*\.codex/,
  )
  const nested = path.join(work, "sub", "dir")
  await mkdir(nested, { recursive: true })
  await expect(
    prepareRun({ ...base, harness: "codex", profiles: ["clean"] }, { ...dependencies(), cwd: nested }),
  ).rejects.toThrow(/cannot run clean here: .*\.codex/)
  await rm(path.join(work, ".codex"), { recursive: true })
  await mkdir(path.join(root, ".codex"))
  const codex = await prepareRun({ ...base, harness: "codex", profiles: ["clean"] }, dependencies())
  expect(codex.plan.skills).toEqual([])
})

test("Claude pins the default model ids and applies explicit concrete model overrides", async () => {
  const { dependencies } = await cleanWorld()
  const normal = await prepareRun({ ...base, harness: "claude", profiles: ["default"] }, dependencies())
  expect(normal.launch.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("claude-opus-5.5")
  expect(normal.launch.env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("claude-opus-5.5")
  const clean = await prepareRun({ ...base, harness: "claude", profiles: ["clean"] }, dependencies())
  expect(clean.launch.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("claude-opus-5.5")
  const concrete = await prepareRun(
    { ...base, harness: "claude", profiles: ["default"], model: "claude-opus-5" },
    dependencies(),
  )
  expect(concrete.launch.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("claude-opus-5")
  expect(concrete.launch.env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("claude-opus-5")
})

test.each([
  ["claude-opus-5.5", { "claude-opus-5-5": "claude-opus-5.5" }],
  ["claude-sonnet-5.5", { "claude-sonnet-5-5": "claude-sonnet-5.5" }],
  ["claude-haiku-4.5", { "claude-haiku-4-5": "claude-haiku-4.5" }],
  ["claude-opus-5.5[1m]", { "claude-opus-5-5": "claude-opus-5.5" }],
  ["claude-opus-5", undefined],
  ["claude-opus-5-5", undefined],
  ["opusplan", undefined],
  ["vendor/custom", undefined],
])("Claude recognizes proxy model %s without changing the requested API id", async (model, modelOverrides) => {
  const { dependencies } = await cleanWorld()
  for (const profile of ["default", "clean"]) {
    const prepared = await prepareRun({ ...base, harness: "claude", profiles: [profile], model }, dependencies())
    const settings =
      profile === "clean"
        ? JSON.parse(prepared.launch.args[prepared.launch.args.indexOf("--settings") + 1]!)
        : JSON.parse(await readFile(path.join(prepared.layout.generationPath, "settings.json"), "utf8"))
    expect(settings.modelOverrides).toEqual(modelOverrides)
    expect(prepared.launch.args[prepared.launch.args.indexOf("--model") + 1]).toBe(model)
  }
})

test.each([
  ["win32", "C:\\Users\\me\\repo", "C:/Users/me/repo"],
  ["darwin", "/Users/me/repo", "/Users/me/repo"],
] as const)("Claude workspace trust uses Claude's %s project key", (platform, workspace, key) => {
  expect(claudeProjectKey(workspace, platform)).toBe(key)
})

const capture = () => {
  const launches: LaunchCommand[] = []
  const spawner: Spawner = async (launch, _environment, _cwd, onSpawn) => {
    launches.push(launch)
    onSpawn()
    return 0
  }
  return { launches, spawner }
}

unix("Codex clean disables every skill its app server still lists", async () => {
  const { dependencies, root } = await cleanWorld()
  const fake = path.join(root, "fake-codex")
  await writeFile(
    fake,
    `#!${process.execPath}
const lines = require("node:readline").createInterface({ input: process.stdin })
lines.on("line", (line) => {
  const message = JSON.parse(line)
  if (message.id === 1) console.log(JSON.stringify({ id: 1, result: {} }))
  if (message.id === 2)
    console.log(JSON.stringify({ id: 2, result: { data: [{ skills: [
      { name: "a", path: "/a/SKILL.md", enabled: true },
      { name: "b", path: "/b/SKILL.md", enabled: true },
      { name: "c", path: "/c/SKILL.md", enabled: false },
    ] }] } }))
})
`,
    { mode: 0o755 },
  )
  const { launches, spawner } = capture()
  const shared = dependencies(spawner)
  const status = await runNative(
    { ...base, harness: "codex", profiles: ["clean"], forwardedArgs: ["exec", "hi"] },
    { ...shared, environment: { ...shared.environment, TRELLAGE_CODEX_BIN: fake } },
  )
  expect(status).toBe(0)
  const args = launches[0]!.args
  const config = args.indexOf('skills.config=[{path="/a/SKILL.md",enabled=false},{path="/b/SKILL.md",enabled=false}]')
  expect(args[config - 1]).toBe("-c")
  expect(config).toBeLessThan(args.indexOf("exec"))
  expect(args.slice(0, 2)).toEqual(["-c", "project_doc_max_bytes=0"])
})

unix("Copilot clean disables listed skills and MCP servers and refuses repository hooks", async () => {
  const { dependencies, root, work } = await cleanWorld()
  const fake = path.join(root, "fake-copilot")
  await writeFile(
    fake,
    `#!/bin/sh
case "$*" in
  *"skill list"*) echo '[{"name":"repo-skill","source":"project","enabled":true},{"name":"host-skill","source":"personal","enabled":true}]' ;;
  *"mcp list"*) echo '{"mcpServers":{"repo-server":{},"host-server":{}}}' ;;
  *) exit 9 ;;
esac
`,
    { mode: 0o755 },
  )
  const { launches, spawner } = capture()
  const shared = dependencies(spawner)
  const environment = { ...shared.environment, TRELLAGE_COPILOT_BIN: fake }
  const status = await runNative({ ...base, harness: "copilot", profiles: ["clean"] }, { ...shared, environment })
  expect(status).toBe(0)
  const launch = launches[0]!
  expect(launch.args.slice(0, 8)).toEqual([
    "--no-auto-update",
    "--no-custom-instructions",
    "--disable-builtin-mcps",
    "--excluded-tools=task,read_agent,list_agents,write_agent",
    "--disable-mcp-server",
    "repo-server",
    "--disable-mcp-server",
    "host-server",
  ])
  const settings = JSON.parse(await readFile(path.join(launch.env.COPILOT_HOME!, "settings.json"), "utf8"))
  expect(settings).toEqual({
    contextTier: "long_context",
    planContextTier: "long_context",
    disabledSkills: ["repo-skill", "host-skill"],
    memory: false,
  })
  expect(existsSync(path.join(launch.env.COPILOT_HOME!, "installed-plugins"))).toBe(false)
  await expect(
    prepareRun(
      { ...base, harness: "copilot", profiles: ["clean"], forwardedArgs: ["--enable-mcp-server=repo-server"] },
      { ...shared, environment },
    ),
  ).rejects.toThrow("--enable-mcp-server cannot be forwarded to a clean Copilot run")
  await mkdir(path.join(work, ".github", "hooks"), { recursive: true })
  await expect(
    prepareRun({ ...base, harness: "copilot", profiles: ["clean"] }, { ...shared, environment }),
  ).rejects.toThrow(/cannot run clean here: .*\.github\/hooks/)
})
