import { describe, expect, it } from "vitest"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import {
  appendNativeArguments,
  buildGuideLaunchCommand,
  buildHerdrGuideLaunch,
  CommandRunnerError,
  createNodeCommandRunner,
  defaultWorktreeBranch,
  suggestWorktreeBranch,
  getHerdrContext,
  GuideLaunchError,
  handoffToCurrentHerdrWorkspace,
  handoffToNewHerdrTab,
  herdrPaneCommand,
  inspectGitWorktreeIntent,
  isHerdrAvailable,
  launchInHerdrPaneAndPrompt,
  openHerdrWorktree,
  openHerdrWorktreeAndHandoff,
  parseHerdrAgentInfo,
  parseHerdrSplitPaneId,
  parseHerdrTabRootPaneId,
  parseHerdrWorktreeHandle,
  parseSelectedProfile,
  parseGitWorktreeList,
  posixShellEscape,
  probeHerdrAvailability,
  renderCommandPreview,
  runInteractiveCommand,
  createHerdrWorktree,
  createHerdrWorktreeAndHandoff,
  type CommandRunOptions,
  type CommandRunResult,
  type CommandRunner,
  type CommandSpec,
  type TimeController,
} from "../src/guide-launch.ts"
import { goalTransportFixture } from "./fixtures/goal-transport.ts"
import { guideGoalActivationInput, guideGoalApproachBudget } from "../src/guide-goal-execution.ts"

describe("Native argument boundary", () => {
  it("adds the router separator only when forwarding arguments", () => {
    const base = ["run", "copilot", "hve"]
    expect(appendNativeArguments(base, [])).toEqual(base)
    expect(appendNativeArguments(base, ["--agent", "hve-core:rpi-agent"])).toEqual([
      "run",
      "copilot",
      "hve",
      "--",
      "--agent",
      "hve-core:rpi-agent",
    ])
    expect(appendNativeArguments([...base, "--", "--agent", "hve-core:rpi-agent"], ["-i", "--"])).toEqual([
      "run",
      "copilot",
      "hve",
      "--",
      "--agent",
      "hve-core:rpi-agent",
      "-i",
      "--",
    ])
  })

  it.each(["agency", "copilot", "jcode", "omp", "pi", "grok", "uji"])(
    "separates %s prompt flags from router options",
    (launcher) => {
      const selected = parseSelectedProfile({
        surface: "native",
        harness: launcher,
        commandPath: "/fixture/trx",
        profiles: ["default"],
        headlessPrompt: true,
      })
      expect(buildGuideLaunchCommand(selected, { mode: "argv", prompt: "- literal prompt" }).command.args).toEqual([
        "run",
        launcher,
        "default",
        "--",
        launcher === "copilot" ? "-i" : "-p",
        "- literal prompt",
      ])
    },
  )
})

describe("profile worktree suggestions", () => {
  const profile = {
    surface: "native",
    harness: "copilot",
    profiles: ["hve"],
    commandPath: "copilot",
    headlessPrompt: true,
  } as const
  it("uses profile identity and a normalized bounded topic", () => {
    expect(suggestWorktreeBranch("Review my PR", profile)).toBe("wt/copilot-hve-review-my-pr")
    expect(suggestWorktreeBranch("!!!", profile)).toBe("wt/copilot-hve-task")
    expect(suggestWorktreeBranch("Réview / my PR", profile)).toBe("wt/copilot-hve-review-my-pr")
    expect(defaultWorktreeBranch("Review my PR")).toBe("worktree/review-my-pr")
  })
  it("keeps long identity hashes and suffixes within forty ASCII characters", () => {
    const long = { ...profile, profiles: ["abcdefghijklmnopqrstuvwxyz"] }
    const reserved: string[] = []
    for (let i = 1; i <= 12; i += 1) {
      const branch = suggestWorktreeBranch("abcdefghijklmnopqrstuv", long, reserved)
      expect(branch).toHaveLength(40)
      expect(execFileSync("git", ["check-ref-format", "--branch", branch], { encoding: "utf8" }).trim()).toBe(branch)
      expect(branch).toMatch(/^wt\/copilot-abcdefg-[a-f0-9]{6}-[a-z]+(?:-\d+)?$/u)
      expect(branch.endsWith(`-${i}`)).toBe(i > 1)
      reserved.push(branch)
    }
    expect(
      suggestWorktreeBranch(
        "abcdefghijklmnopqrstuv",
        long,
        reserved.filter((_, i) => i !== 1),
      ),
    ).toBe(reserved[1])
  })
  it("distinguishes launchers and long profile identities without truncating the tag", () => {
    expect(suggestWorktreeBranch("review", { ...profile, profiles: ["default"] })).toBe("wt/copilot-default-review")
    expect(suggestWorktreeBranch("review", { ...profile, harness: "codex", profiles: ["default"] })).toBe(
      "wt/codex-default-review",
    )
    const first = suggestWorktreeBranch("x".repeat(100), { ...profile, profiles: ["a".repeat(80)] })
    const second = suggestWorktreeBranch("x".repeat(100), { ...profile, profiles: [`${"a".repeat(79)}b`] })
    expect(first).not.toBe(second)
    expect(first).toMatch(/^wt\/copilot-a{7}-[a-f0-9]{6}-x{14}$/u)
    expect(suggestWorktreeBranch("x".repeat(100), { ...profile, profiles: ["a".repeat(80)] })).toBe(first)
  })
  it("uses word boundaries and accepts trimmed reservations", () => {
    expect(suggestWorktreeBranch("Review the login flow for regressions", profile)).toBe("wt/copilot-hve-review-the")
    expect(suggestWorktreeBranch("", profile)).toBe("wt/copilot-hve-task")
    expect(suggestWorktreeBranch("review", profile, [" wt/copilot-hve-review ", "wt/copilot-hve-review-3"])).toBe(
      "wt/copilot-hve-review-2",
    )
  })
})

interface PlannedCall {
  readonly executable: string
  readonly args: ReadonlyArray<string>
  readonly result?: CommandRunResult
  readonly error?: Error
}

class FakeRunner implements CommandRunner {
  readonly calls: Array<{
    readonly executable: string
    readonly args: ReadonlyArray<string>
    readonly options?: CommandRunOptions
  }> = []

  private readonly plan: Array<PlannedCall>

  constructor(plan: ReadonlyArray<PlannedCall>) {
    this.plan = [...plan]
  }

  async run(executable: string, args: ReadonlyArray<string>, options?: CommandRunOptions): Promise<CommandRunResult> {
    this.calls.push({ executable, args: [...args], ...(options === undefined ? {} : { options }) })
    const next = this.plan.shift()
    if (next === undefined) throw new Error(`unexpected command: ${executable} ${args.join(" ")}`)
    assert.deepEqual(
      { executable, args: [...args] },
      {
        executable: next.executable,
        args: [...next.args],
      },
    )
    if (next.error !== undefined) throw next.error
    return next.result ?? { stdout: "", stderr: "", exitCode: 0 }
  }

  expectComplete(): void {
    assert.equal(this.plan.length, 0)
  }
}

const ok = (stdout = "", stderr = ""): CommandRunResult => ({ stdout, stderr, exitCode: 0 })

const commandFailure = (
  kind: "spawn-failed" | "exited" | "aborted" | "timed-out" | "output-limit",
  executable: string,
  args: ReadonlyArray<string>,
  options?: {
    readonly exitCode?: number | null
    readonly stderr?: string
    readonly stdout?: string
  },
): CommandRunnerError =>
  new CommandRunnerError({
    kind,
    executable,
    args,
    message: `${kind}: ${executable}`,
    ...(options?.exitCode === undefined ? {} : { exitCode: options.exitCode }),
    ...(options?.stderr === undefined ? {} : { stderr: options.stderr }),
    ...(options?.stdout === undefined ? {} : { stdout: options.stdout }),
  })

const clock = (): { readonly time: TimeController; readonly advance: (ms: number) => void } => {
  let now = 0
  return {
    time: {
      now: () => now,
      sleep: async (milliseconds) => {
        now += milliseconds
      },
    },
    advance: (milliseconds) => {
      now += milliseconds
    },
  }
}

const nativeProfile = parseSelectedProfile({
  surface: "native",
  harness: "copilot",
  commandPath: "/opt/trellage/bin/trx",
  profiles: ["hve-core"],
  headlessPrompt: true,
})

const codexProfile = parseSelectedProfile({
  surface: "native",
  harness: "codex",
  commandPath: "/opt/trellage/bin/trx",
  profiles: ["pstack"],
  headlessPrompt: true,
})

const bareCommand: CommandSpec = {
  executable: "/opt/trellage/bin/trx",
  args: ["run", "copilot", "hve-core"],
}
const automatedBareCommandPreview = "env TRELLAGE_AUTOMATION=1 /opt/trellage/bin/trx run copilot hve-core"

const linkedHead = "1111111111111111111111111111111111111111"
const primaryHead = "2222222222222222222222222222222222222222"

describe("guide launch command building", () => {
  it("keeps Codex goal text out of both interactive startup and exec argv", () => {
    const { profile, candidate } = goalTransportFixture()
    expect(
      buildGuideLaunchCommand(profile, { mode: "argv", prompt: candidate.prompt }, candidate.goalExecution),
    ).toEqual({
      command: { executable: profile.commandPath, args: ["run", "codex", "superpowers"] },
      promptHandling: "manual-paste",
    })
    expect(buildHerdrGuideLaunch(profile, candidate.prompt, candidate.goalExecution)).toEqual({
      command: { executable: profile.commandPath, args: ["run", "codex", "superpowers"] },
      promptDelivery: "manual",
    })
  })

  it("uses Claude print goal dispatch but does not change an interactive Herdr session to print mode", () => {
    const { profile, candidate } = goalTransportFixture("claude-goal")
    expect(
      buildGuideLaunchCommand(profile, { mode: "argv", prompt: candidate.prompt }, candidate.goalExecution),
    ).toEqual({
      command: { executable: profile.commandPath, args: ["run", "claude", "default", "--", "-p", candidate.prompt] },
      promptHandling: "argv",
    })
    expect(buildHerdrGuideLaunch(profile, candidate.prompt, candidate.goalExecution)).toEqual({
      command: { executable: profile.commandPath, args: ["run", "claude", "default"] },
      promptDelivery: "manual",
    })
    const migratedProfile = { ...profile, profiles: ["social-media"] }
    expect(buildHerdrGuideLaunch(migratedProfile, candidate.prompt, candidate.goalExecution)).toEqual({
      command: { executable: profile.commandPath, args: ["run", "claude", "social-media"] },
      promptDelivery: "manual",
    })
    const interactive = { ...profile, headlessPrompt: false }
    expect(
      buildGuideLaunchCommand(interactive, { mode: "argv", prompt: candidate.prompt }, candidate.goalExecution)
        .promptHandling,
    ).toBe("manual-paste")
  })

  it("enforces Claude's condition bound even when delivery is manual", () => {
    const { execution } = goalTransportFixture("claude-goal")
    const budget = guideGoalApproachBudget(execution)
    const atLimit = goalTransportFixture("claude-goal", { approach: "\u{1f333}".repeat(budget) })
    expect([...guideGoalActivationInput(atLimit.execution, atLimit.candidate.prompt).body]).toHaveLength(4000)
    expect(
      buildHerdrGuideLaunch(atLimit.profile, atLimit.candidate.prompt, atLimit.candidate.goalExecution).promptDelivery,
    ).toBe("manual")
    expect(() => goalTransportFixture("claude-goal", { approach: "\u{1f333}".repeat(budget + 1) })).toThrow(/at most/u)
  })

  it("rejects changed goal composition, undeclared workflows, and unsupported profile/controller pairings", () => {
    const { profile, candidate } = goalTransportFixture()
    expect(() => buildHerdrGuideLaunch(profile, "Unprotected approach", candidate.goalExecution)).toThrow(
      /no longer matches/u,
    )
    expect(() =>
      buildHerdrGuideLaunch(
        { ...profile, goalExecutionPolicy: { controller: "codex-goal", workflowIds: ["other"] } },
        candidate.prompt,
        candidate.goalExecution,
      ),
    ).toThrow(/does not declare/u)
    expect(() =>
      buildHerdrGuideLaunch(
        parseSelectedProfile({ ...profile, harness: "copilot", commandPath: "/opt/trellage/bin/trx" }),
        candidate.prompt,
        candidate.goalExecution,
      ),
    ).toThrow(/supported launch path/u)
  })

  it("builds native argv without command text injection", () => {
    expect(buildGuideLaunchCommand(nativeProfile).command).toEqual({
      executable: "/opt/trellage/bin/trx",
      args: ["run", "copilot", "hve-core"],
    })
  })

  it("builds trusted Herdr prompt delivery for native profiles", () => {
    expect(buildHerdrGuideLaunch(nativeProfile, "Run /council now")).toEqual({
      command: {
        executable: "/opt/trellage/bin/trx",
        args: ["run", "copilot", "hve-core", "--", "-i", "Run /council now"],
      },
      promptDelivery: "command",
    })
  })

  it("uses native headless delivery", () => {
    const prompt = "say '$HOME'\nnext line"
    const nativeResult = buildGuideLaunchCommand(nativeProfile, { mode: "argv", prompt })

    expect(nativeResult.promptHandling).toBe("argv")
    expect(nativeResult.command.executable).toBe("/opt/trellage/bin/trx")
    expect(nativeResult.command.args).toEqual(["run", "copilot", "hve-core", "--", "-i", prompt])
    expect(nativeResult.command.args[5]).toBe(prompt)
  })

  it("protects positional Codex prompts with an end-of-options marker", () => {
    const prompt = "- [ ] Review the queue"

    expect(buildGuideLaunchCommand(codexProfile, { mode: "argv", prompt })).toEqual({
      command: {
        executable: "/opt/trellage/bin/trx",
        args: ["run", "codex", "pstack", "--", prompt],
      },
      promptHandling: "argv",
    })
    expect(buildHerdrGuideLaunch(codexProfile, prompt)).toEqual({
      command: {
        executable: "/opt/trellage/bin/trx",
        args: ["run", "codex", "pstack", "--", prompt],
      },
      promptDelivery: "command",
    })
  })

  it("chooses each launcher's own argv prompt shape, and keeps jcode on the paste path", () => {
    const prompt = "Compare the designs"
    const launch = (harness: string, commandPath: string) =>
      buildHerdrGuideLaunch(
        parseSelectedProfile({ surface: "native", harness, commandPath, profiles: ["default"], headlessPrompt: true }),
        prompt,
      )

    for (const launcher of ["claude", "omp", "pi"]) {
      expect(launch(launcher, "/opt/trellage/bin/trx")).toEqual({
        command: { executable: "/opt/trellage/bin/trx", args: ["run", launcher, "default", "--", prompt] },
        promptDelivery: "command",
      })
    }
    expect(launch("jcode", "/opt/trellage/bin/trx")).toEqual({
      command: { executable: "/opt/trellage/bin/trx", args: ["run", "jcode", "default"] },
      promptDelivery: "agent",
    })
  })

  it("places a validated Copilot agent override before the interactive prompt", () => {
    const profile = parseSelectedProfile({
      surface: "native",
      harness: "copilot",
      commandPath: "/opt/trellage/bin/trx",
      profiles: ["hve"],
      headlessPrompt: true,
      agent: "hve-core:rpi-agent",
    })
    const result = buildGuideLaunchCommand(profile, { mode: "argv", prompt: "Run the complete RPI cycle." })

    expect(result.promptHandling).toBe("argv")
    expect(result.command.args).toEqual([
      "run",
      "copilot",
      "hve",
      "--",
      "--agent",
      "hve-core:rpi-agent",
      "-i",
      "Run the complete RPI cycle.",
    ])
  })

  it("preserves a workflow agent when native prompt delivery requires manual paste", () => {
    const selected = parseSelectedProfile({
      ...nativeProfile,
      headlessPrompt: false,
      agent: "hve-core:dt-coach",
    })
    expect(buildGuideLaunchCommand(selected, { mode: "argv", prompt: "Discover the customer problem." })).toEqual({
      command: {
        executable: nativeProfile.commandPath,
        args: ["run", "copilot", "hve-core", "--", "--agent", "hve-core:dt-coach"],
      },
      promptHandling: "manual-paste",
    })
  })

  it("rejects an unsafe agent instead of dropping it during queue validation", () => {
    expect(() => parseSelectedProfile({ ...nativeProfile, agent: "--unsafe" })).toThrow(/simple agent identifier/)
  })

  it("keeps harness identity and validates absolute command paths", () => {
    expect(nativeProfile).toMatchObject({
      surface: "native",
      harness: "copilot",
      commandPath: "/opt/trellage/bin/trx",
    })
    expect(() =>
      parseSelectedProfile({
        surface: "native",
        harness: "copilot",
        commandPath: "copilot",
        profiles: ["hve-core"],
        headlessPrompt: true,
      }),
    ).toThrow(/absolute path/)
    expect(() =>
      parseSelectedProfile({
        surface: "native",
        harness: "codex",
        commandPath: "/opt/trellage/bin/trx",
        profiles: ["hve"],
        headlessPrompt: true,
        agent: "hve-core:rpi-agent",
      }),
    ).toThrow(/only by the Copilot harness/)
    expect(() =>
      parseSelectedProfile({
        surface: "native",
        harness: "copilot",
        commandPath: "/opt/trellage/bin/trx",
        profiles: ["hve"],
        headlessPrompt: true,
        agent: "--unsafe",
      }),
    ).toThrow(/simple agent identifier/)
  })
})

describe("Herdr typed commands", () => {
  it("types a short command as is", () => {
    expect(herdrPaneCommand("env TRELLAGE_AUTOMATION=1 trx run claude council -- 'hi'")).toBe(
      "env TRELLAGE_AUTOMATION=1 trx run claude council -- 'hi'",
    )
  })

  it("runs a command with a line over the terminal input limit from a self-deleting script", () => {
    const prompt = `Decide: ${"evidence ".repeat(150)}it's\n\nRun every hat.`
    const preview = renderCommandPreview({ executable: "printf", args: ["%s", prompt] })
    const typed = herdrPaneCommand(preview)
    expect(typed).toMatch(/^sh \S+launch\.sh$/u)
    const script = typed.slice(3)
    expect(execFileSync("sh", [script], { encoding: "utf8" })).toBe(prompt)
    expect(existsSync(path.dirname(script))).toBe(false)
  })
})

describe("shell preview escaping", () => {
  it("keeps source router settings when a new terminal has a fresh environment", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "guide-handoff-"))
    const sourceRoot = path.join(directory, "worktree ' $() `literal`", "trellage-router")
    mkdirSync(path.join(sourceRoot, "bin"), { recursive: true })
    const executable = path.join(sourceRoot, "bin", "trx")
    writeFileSync(
      executable,
      `#!/bin/sh
printf '%s\\0' "$TRELLAGE_TRX_SOURCE_ROOT" "$TRELLAGE_TRX_NATIVE_SOURCE" "$TRELLAGE_TRX_GUIDE_ROOT" "$TRELLAGE_DEV_SOURCES" "$UNRELATED_SECRET" "$@"
`,
      { mode: 0o755 },
    )
    const settings = {
      TRELLAGE_TRX_SOURCE_ROOT: sourceRoot,
      TRELLAGE_TRX_NATIVE_SOURCE: "1",
      TRELLAGE_TRX_GUIDE_ROOT: path.join(directory, "profile guides"),
      TRELLAGE_DEV_SOURCES: `https://example.com/repo.git=${directory}`,
      UNRELATED_SECRET: "must not be forwarded",
    }
    try {
      const args = ["run", "codex", "superpowers"]
      const preview = renderCommandPreview({ executable, args }, settings)
      expect(
        execFileSync("sh", ["-c", `env TRELLAGE_AUTOMATION=1 ${preview}`], {
          encoding: "utf8",
          env: { PATH: process.env.PATH },
        }),
      ).toBe(
        [sourceRoot, "1", settings.TRELLAGE_TRX_GUIDE_ROOT, settings.TRELLAGE_DEV_SOURCES, "", ...args]
          .map((value) => `${value}\0`)
          .join(""),
      )
      expect(renderCommandPreview({ executable: "/installed/bin/trx", args }, settings)).toBe(
        "/installed/bin/trx run codex superpowers",
      )
      expect(renderCommandPreview({ executable, args }, {})).toBe([executable, ...args].map(posixShellEscape).join(" "))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("escapes empty, quoted, spaced, dollar, and newline text for display", () => {
    expect(posixShellEscape("")).toBe("''")
    expect(posixShellEscape("simple")).toBe("simple")
    expect(posixShellEscape("two words")).toBe("'two words'")
    expect(posixShellEscape("$HOME")).toBe("'$HOME'")
    expect(posixShellEscape("a'b")).toBe("'a'\"'\"'b'")
    expect(posixShellEscape("line1\nline2")).toBe("'line1\nline2'")
    expect(
      renderCommandPreview({
        executable: "trellage",
        args: ["--profile", "prime-agent", "-p", "say '$HOME'\nnext line", ""],
      }),
    ).toBe("trellage --profile prime-agent -p 'say '\"'\"'$HOME'\"'\"'\nnext line' ''")
  })

  for (const shell of [
    { executable: "sh", args: [] },
    { executable: "bash", args: ["--noprofile", "--norc"] },
    { executable: "zsh", args: ["-f"] },
    { executable: "fish", args: ["--no-config"] },
  ]) {
    it.skipIf(Bun.which(shell.executable) === null)(`preserves prompt arguments through ${shell.executable}`, () => {
      const args = [
        "",
        "two words",
        "$HOME",
        "$(printf unexpected)",
        "`printf unexpected`",
        "a'b",
        "line1\nline2\n",
        "\u00e9",
        JSON.stringify({ quote: 'const lines = source.content.split("\\n")\nreturn lines.join("\\n\\n")' }),
        "\\",
        "\\'",
        "'\\",
        "end\\",
        "two\\\\slashes",
      ]
      const command = renderCommandPreview({ executable: "printf", args: ["%s\\0", ...args] })
      expect(
        execFileSync(shell.executable, [...shell.args, "-c", command], {
          encoding: "utf8",
          timeout: 5000,
          env: { PATH: process.env.PATH },
        }),
      ).toBe(args.map((arg) => `${arg}\0`).join(""))
    })
  }
})

describe("node command runner regression coverage", () => {
  it("writes exact bounded stdin without placing request text in argv or a shell", async () => {
    const runner = createNodeCommandRunner()
    const stdin = JSON.stringify({ intent: "  Keep quotes, $(literal text), and Unicode: \u00e9.\n  " })
    const script =
      'process.stdin.setEncoding("utf8"); let data = ""; process.stdin.on("data", value => data += value); process.stdin.on("end", () => process.stdout.write(data))'
    const result = await runner.run(process.execPath, ["-e", script], { stdin, timeoutMs: 5000 })
    expect(result.stdout).toBe(stdin)
    expect(result.stderr).toBe("")
  })

  it("preserves structured stdout after stdin delivery and a nonzero child exit", async () => {
    const runner = createNodeCommandRunner()
    const script =
      'process.stdin.resume(); process.stdin.on("end", () => { process.stdout.write(\'{"state":"saved"}\'); process.stderr.write("wake failed"); process.exitCode = 23 })'
    await expect(
      runner.run(process.execPath, ["-e", script], { stdin: "private request", timeoutMs: 5000 }),
    ).rejects.toMatchObject({
      kind: "exited",
      exitCode: 23,
      stdout: '{"state":"saved"}',
      stderr: "wake failed",
      args: ["-e", script],
    })
  })

  it("rejects over-limit UTF-8 stdin before starting the child", async () => {
    const runner = createNodeCommandRunner()
    await expect(
      runner.run(process.execPath, ["-e", 'process.stdout.write("must not run")'], {
        stdin: "\u00e9".repeat(262145),
        timeoutMs: 5000,
      }),
    ).rejects.toMatchObject({ stdout: "", message: expect.stringContaining("not started") })
  })

  it("rejects timed-out children that ignore SIGTERM without hanging", async () => {
    const runner = createNodeCommandRunner()
    const startedAt = Date.now()
    const error = await runner
      .run(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], {
        timeoutMs: 50,
      })
      .then(
        () => new Error("expected timed-out runner error"),
        (rejected: unknown) => rejected,
      )
    const elapsedMs = Date.now() - startedAt

    expect(error).toBeInstanceOf(CommandRunnerError)
    expect(error).toMatchObject({
      kind: "timed-out",
      executable: process.execPath,
      args: ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
    })
    expect(elapsedMs).toBeGreaterThanOrEqual(50)
    expect(elapsedMs).toBeLessThan(2_500)
  })

  it("rejects output past the capture cap with bounded stdout", async () => {
    const runner = createNodeCommandRunner()
    const script = [
      'process.on("SIGTERM", () => {})',
      'const chunk = "x".repeat(65536)',
      "const write = () => {",
      "  while (process.stdout.write(chunk)) {}",
      '  process.stdout.once("drain", write)',
      "}",
      "write()",
      "setInterval(() => {}, 1000)",
    ].join("\n")
    const error = await runner.run(process.execPath, ["-e", script]).then(
      () => new Error("expected output-limit runner error"),
      (rejected: unknown) => rejected,
    )

    expect(error).toBeInstanceOf(CommandRunnerError)
    expect(error).toMatchObject({
      kind: "output-limit",
      executable: process.execPath,
    })
    if (!(error instanceof CommandRunnerError)) throw error
    expect(Buffer.byteLength(error.stdout, "utf8")).toBeLessThanOrEqual(1024 * 1024)
    expect(Buffer.byteLength(error.stdout, "utf8")).toBeGreaterThanOrEqual(65536)
    expect(error.stderr).toBe("")
  })

  it("keeps the latest bounded output without terminating when truncation is requested", async () => {
    const runner = createNodeCommandRunner()
    const marker = "build-complete"
    const result = await runner.run(
      process.execPath,
      ["-e", `process.stdout.write("x".repeat(2 * 1024 * 1024)); process.stdout.write("${marker}")`],
      { outputOverflow: "truncate" },
    )

    expect(Buffer.byteLength(result.stdout, "utf8")).toBeLessThanOrEqual(1024 * 1024)
    expect(result.stdout.endsWith(marker)).toBe(true)
  })

  it("uses an explicit capture bound without changing the default and validates it before spawn", async () => {
    const runner = createNodeCommandRunner()
    const args = ["-e", 'process.stdout.write("x".repeat(1_100_000))']
    expect((await runner.run(process.execPath, args, { outputLimitBytes: 1_200_000 })).stdout.length).toBe(1_100_000)
    await expect(runner.run(process.execPath, args, { outputLimitBytes: 1000 })).rejects.toMatchObject({
      kind: "output-limit",
    })
    for (const outputLimitBytes of [0, -1, 1.5, 32_000_001, Infinity])
      await expect(runner.run("must-not-start", [], { outputLimitBytes })).rejects.toBeInstanceOf(CommandRunnerError)
    const result = await runner.run(process.execPath, ["-e", 'process.stdout.write("x".repeat(20_000) + "END")'], {
      outputOverflow: "truncate",
      outputLimitBytes: 1000,
    })
    expect(result.stdout.length).toBeLessThanOrEqual(1000)
    expect(result.stdout.endsWith("END")).toBe(true)
  })

  it("runs interactive commands without a shell and reports non-zero exits", async () => {
    await expect(
      runInteractiveCommand({
        executable: process.execPath,
        args: ["-e", "process.exit(0)"],
      }),
    ).resolves.toBeUndefined()

    await expect(
      runInteractiveCommand({
        executable: process.execPath,
        args: ["-e", "process.exit(7)"],
      }),
    ).rejects.toMatchObject({
      kind: "exited",
      exitCode: 7,
    })
  })
})

describe("Herdr parsing helpers", () => {
  it("extracts pane and worktree ids from exact JSON paths", () => {
    expect(parseHerdrSplitPaneId('{"result":{"pane":{"pane_id":"wCN:p2"}}}')).toBe("wCN:p2")
    expect(
      parseHerdrWorktreeHandle(
        '{"result":{"workspace":{"workspace_id":"wD1"},"root_pane":{"pane_id":"wD1:p1"},"worktree":{"path":"/repo/.worktrees/fix-add-json-guide"}}}',
        "Herdr worktree create",
      ),
    ).toEqual({
      workspaceId: "wD1",
      rootPaneId: "wD1:p1",
      checkoutPath: "/repo/.worktrees/fix-add-json-guide",
    })
    expect(parseHerdrTabRootPaneId('{"result":{"root_pane":{"pane_id":"w40:p7"}}}')).toBe("w40:p7")
    expect(parseHerdrAgentInfo('{"result":{"agent":{"agent_status":"idle"}}}')).toBe("idle")
  })

  it("rejects malformed Herdr JSON", () => {
    expect(() => parseHerdrSplitPaneId('{"result":{}}')).toThrow(/pane/)
    expect(() => parseHerdrWorktreeHandle('{"result":{"workspace":{}}}', "Herdr worktree open")).toThrow(/root_pane/)
    expect(() =>
      parseHerdrWorktreeHandle(
        '{"result":{"workspace":{"workspace_id":"wD1"},"root_pane":{"pane_id":"wD1:p1"}}}',
        "Herdr worktree open",
      ),
    ).toThrow(/worktree/)
    expect(() => parseHerdrAgentInfo('{"result":{"agent":{"agent_status":"sleeping"}}}')).toThrow(/invalid/)
  })
})

describe("Herdr availability helpers", () => {
  it("requires env ids and a successful probe", async () => {
    const runner = new FakeRunner([{ executable: "herdr", args: ["--help"], result: ok("usage") }])
    const env = { HERDR_ENV: "1", HERDR_WORKSPACE_ID: "w1", HERDR_PANE_ID: "w1:p1" }

    await expect(probeHerdrAvailability(runner)).resolves.toBe(true)
    expect(getHerdrContext(env)).toEqual({ workspaceId: "w1", paneId: "w1:p1", surface: "pane" })
    expect(isHerdrAvailable(env, true)).toBe(true)
    expect(isHerdrAvailable({ HERDR_ENV: "1", HERDR_WORKSPACE_ID: "w1" }, true)).toBe(false)
    expect(isHerdrAvailable(env, false)).toBe(false)
    runner.expectComplete()
  })

  it("uses validated popup source metadata when the popup has no pane id", () => {
    const env = {
      HERDR_ENV: "1",
      TRELLAGE_GUIDE_HERDR_CONTEXT_JSON: JSON.stringify({
        schemaVersion: 1,
        surface: "popup",
        workspaceId: "w1",
        paneId: "w1:p1",
        cwd: "/repo",
        capture: {
          source: "terminal",
          confidence: "snapshot",
          agent: "copilot",
        },
      }),
    }

    expect(getHerdrContext(env)).toEqual({
      workspaceId: "w1",
      paneId: "w1:p1",
      surface: "popup",
      cwd: "/repo",
      capture: {
        source: "terminal",
        confidence: "snapshot",
        agent: "copilot",
      },
    })
    expect(isHerdrAvailable(env, true)).toBe(true)
    expect(
      getHerdrContext({
        HERDR_ENV: "1",
        TRELLAGE_GUIDE_HERDR_CONTEXT_JSON: JSON.stringify({
          schemaVersion: 1,
          surface: "popup",
          workspaceId: "w1",
          paneId: "w1:p1",
          cwd: "/repo",
          capture: { source: "capture-queue", confidence: "user-curated" },
        }),
      }),
    ).toMatchObject({ capture: { source: "capture-queue", confidence: "user-curated" } })
  })

  it("accepts the exact conversation transcript source emitted by conversation capture", () => {
    expect(
      getHerdrContext({
        HERDR_ENV: "1",
        TRELLAGE_GUIDE_HERDR_CONTEXT_JSON: JSON.stringify({
          schemaVersion: 1,
          surface: "popup",
          workspaceId: "w1",
          paneId: "w1:p1",
          cwd: "/repo",
          capture: {
            source: "conversation-transcript",
            confidence: "exact",
            agent: "copilot",
            sessionId: "session-123",
          },
        }),
      }),
    ).toMatchObject({
      surface: "popup",
      capture: {
        source: "conversation-transcript",
        confidence: "exact",
        agent: "copilot",
        sessionId: "session-123",
      },
    })
    expect(() =>
      getHerdrContext({
        HERDR_ENV: "1",
        TRELLAGE_GUIDE_HERDR_CONTEXT_JSON: JSON.stringify({
          schemaVersion: 1,
          surface: "popup",
          workspaceId: "w1",
          paneId: "w1:p1",
          cwd: "/repo",
          capture: { source: "conversation-transcript", confidence: "snapshot" },
        }),
      }),
    ).toThrow(/source and confidence do not match/u)
  })

  it("rejects malformed or incomplete popup source metadata", () => {
    expect(() =>
      getHerdrContext({
        HERDR_ENV: "1",
        TRELLAGE_GUIDE_HERDR_CONTEXT_JSON: JSON.stringify({
          schemaVersion: 1,
          surface: "popup",
          workspaceId: "w1",
          paneId: "w1:p1",
          cwd: "relative",
        }),
      }),
    ).toThrow(GuideLaunchError)
    expect(() =>
      getHerdrContext({
        HERDR_ENV: "1",
        TRELLAGE_GUIDE_HERDR_CONTEXT_JSON: JSON.stringify({
          schemaVersion: 1,
          surface: "popup",
          workspaceId: "w1",
          paneId: "w1:p1",
        }),
      }),
    ).toThrow(GuideLaunchError)
    expect(() =>
      getHerdrContext({
        HERDR_ENV: "1",
        TRELLAGE_GUIDE_HERDR_CONTEXT_JSON: JSON.stringify({
          schemaVersion: 1,
          surface: "popup",
          workspaceId: "w1",
          paneId: "w1:p1",
          cwd: "/repo",
          capture: {
            source: "guessed",
            confidence: "exact",
          },
        }),
      }),
    ).toThrow(GuideLaunchError)
  })

  it("prefers direct pane context over popup metadata", () => {
    expect(
      getHerdrContext({
        HERDR_ENV: "1",
        HERDR_WORKSPACE_ID: "w1",
        HERDR_PANE_ID: "w1:p2",
        TRELLAGE_GUIDE_HERDR_CONTEXT_JSON: "{not-json",
      }),
    ).toEqual({ workspaceId: "w1", paneId: "w1:p2", surface: "pane" })
  })
})

describe("current workspace handoff", () => {
  it("splits from the caller pane, retries recognition, accepts done, and prompts", async () => {
    const testClock = clock()
    const prompt = "Build this safely"
    const runner = new FakeRunner([
      {
        executable: "herdr",
        args: ["pane", "split", "--pane", "wCN:p1", "--cwd", "/repo", "--direction", "right", "--no-focus"],
        result: ok('{"result":{"pane":{"pane_id":"wCN:p2"}}}'),
      },
      {
        executable: "herdr",
        args: ["pane", "run", "wCN:p2", automatedBareCommandPreview],
        result: ok(),
      },
      {
        executable: "herdr",
        args: ["agent", "get", "wCN:p2"],
        error: commandFailure("exited", "herdr", ["agent", "get", "wCN:p2"], {
          exitCode: 1,
          stderr: "agent_not_found",
        }),
      },
      {
        executable: "herdr",
        args: ["agent", "get", "wCN:p2"],
        result: ok('{"result":{"agent":{"agent_status":"done"}}}'),
      },
      {
        executable: "herdr",
        args: ["agent", "prompt", "wCN:p2", prompt, "--wait", "--timeout", "5000"],
        result: ok(),
      },
    ])

    const result = await handoffToCurrentHerdrWorkspace(runner, {
      callerPaneId: "wCN:p1",
      cwd: "/repo",
      direction: "right",
      command: bareCommand,
      prompt,
      promptDelivery: "agent",
      promptTimeoutMs: 5_000,
      timeoutMs: 20,
      pollIntervalMs: 10,
      time: testClock.time,
    })

    expect(result).toEqual({
      paneId: "wCN:p2",
      commandPreview: automatedBareCommandPreview,
      status: "launched",
    })
    expect(runner.calls[4]?.options?.timeoutMs).toBe(6_000)
    expect(runner.calls.map((call) => call.args.join(" ")).join("\n")).not.toMatch(/close|--force/)
    runner.expectComplete()
  })

  it("creates an unfocused tab in this workspace and runs the profile in its root pane", async () => {
    const runner = new FakeRunner([
      {
        executable: "herdr",
        args: ["tab", "create", "--workspace", "w40", "--cwd", "/repo", "--no-focus"],
        result: ok('{"result":{"root_pane":{"pane_id":"w40:p7"}}}'),
      },
      {
        executable: "herdr",
        args: ["pane", "run", "w40:p7", automatedBareCommandPreview],
        result: ok(),
      },
    ])

    const result = await handoffToNewHerdrTab(runner, {
      workspaceId: "w40",
      cwd: "/repo",
      command: bareCommand,
      prompt: "queued in the command",
      promptDelivery: "command",
      promptTimeoutMs: 5_000,
    })

    expect(result).toEqual({ paneId: "w40:p7", commandPreview: automatedBareCommandPreview, status: "launched" })
    runner.expectComplete()
  })

  it("surfaces blocked startup state", async () => {
    const runner = new FakeRunner([
      {
        executable: "herdr",
        args: ["pane", "split", "--pane", "wCN:p1", "--cwd", "/repo", "--direction", "down", "--no-focus"],
        result: ok('{"result":{"pane":{"pane_id":"wCN:p3"}}}'),
      },
      {
        executable: "herdr",
        args: ["pane", "run", "wCN:p3", automatedBareCommandPreview],
        result: ok(),
      },
      {
        executable: "herdr",
        args: ["agent", "get", "wCN:p3"],
        result: ok('{"result":{"agent":{"agent_status":"blocked"}}}'),
      },
    ])

    await expect(
      handoffToCurrentHerdrWorkspace(runner, {
        callerPaneId: "wCN:p1",
        cwd: "/repo",
        direction: "down",
        command: bareCommand,
        prompt: "ignored",
        promptDelivery: "agent",
        promptTimeoutMs: 5_000,
        timeoutMs: 20,
        pollIntervalMs: 10,
        time: clock().time,
      }),
    ).rejects.toMatchObject({ kind: "blocked", paneId: "wCN:p3" })
    runner.expectComplete()
  })
})

describe("direct pane prompt delivery", () => {
  it("returns a manual-needed outcome immediately after starting, without polling or terminal injection", async () => {
    const { profile, candidate } = goalTransportFixture()
    const built = buildHerdrGuideLaunch(profile, candidate.prompt, candidate.goalExecution)
    const preview = "env TRELLAGE_AUTOMATION=1 /opt/trellage/bin/trx run codex superpowers"
    const runner = new FakeRunner([{ executable: "herdr", args: ["pane", "run", "w1:p2", preview] }])
    const phases: string[] = []
    await expect(
      launchInHerdrPaneAndPrompt(runner, {
        paneId: "w1:p2",
        cwd: "/repo",
        command: built.command,
        prompt: candidate.prompt,
        promptDelivery: built.promptDelivery,
        promptTimeoutMs: 1000,
        onPhase: (phase) => phases.push(phase),
      }),
    ).resolves.toEqual({ paneId: "w1:p2", commandPreview: preview, status: "needs-input" })
    expect(phases).toEqual(["starting"])
    runner.expectComplete()
  })

  it("maps Herdr blocked and timeout prompt failures", async () => {
    const blockedRunner = new FakeRunner([
      {
        executable: "herdr",
        args: ["pane", "run", "w1:p2", automatedBareCommandPreview],
        result: ok(),
      },
      {
        executable: "herdr",
        args: ["agent", "get", "w1:p2"],
        result: ok('{"result":{"agent":{"agent_status":"idle"}}}'),
      },
      {
        executable: "herdr",
        args: ["agent", "prompt", "w1:p2", "prompt", "--wait", "--timeout", "1000"],
        error: commandFailure(
          "exited",
          "herdr",
          ["agent", "prompt", "w1:p2", "prompt", "--wait", "--timeout", "1000"],
          {
            exitCode: 1,
            stderr: "agent_blocked",
          },
        ),
      },
    ])

    await expect(
      launchInHerdrPaneAndPrompt(blockedRunner, {
        paneId: "w1:p2",
        cwd: "/repo",
        command: bareCommand,
        prompt: "prompt",
        promptDelivery: "agent",
        promptTimeoutMs: 1_000,
        timeoutMs: 5,
        pollIntervalMs: 0,
        time: clock().time,
      }),
    ).rejects.toMatchObject({ kind: "blocked", paneId: "w1:p2" })
    blockedRunner.expectComplete()

    const timeoutRunner = new FakeRunner([
      {
        executable: "herdr",
        args: ["pane", "run", "w1:p3", automatedBareCommandPreview],
        result: ok(),
      },
      {
        executable: "herdr",
        args: ["agent", "get", "w1:p3"],
        result: ok('{"result":{"agent":{"agent_status":"idle"}}}'),
      },
      {
        executable: "herdr",
        args: ["agent", "prompt", "w1:p3", "prompt", "--wait", "--timeout", "1000"],
        error: commandFailure(
          "timed-out",
          "herdr",
          ["agent", "prompt", "w1:p3", "prompt", "--wait", "--timeout", "1000"],
          {
            stderr: "timeout",
          },
        ),
      },
    ])

    await expect(
      launchInHerdrPaneAndPrompt(timeoutRunner, {
        paneId: "w1:p3",
        cwd: "/repo",
        command: bareCommand,
        prompt: "prompt",
        promptDelivery: "agent",
        promptTimeoutMs: 1_000,
        timeoutMs: 5,
        pollIntervalMs: 0,
        time: clock().time,
      }),
    ).rejects.toMatchObject({ kind: "timeout", paneId: "w1:p3" })
    timeoutRunner.expectComplete()
  })
})

describe("worktree intent helpers", () => {
  it("sanitizes intent to a slug and default branch name", () => {
    expect(defaultWorktreeBranch("  Fix: Add JSON / Guide  ")).toBe("worktree/fix-add-json-guide")
    expect(defaultWorktreeBranch("***")).toBe("worktree/worktree")
  })

  it("parses linked-checkout state, returns primary checkout data, and uses SHA base", async () => {
    const runner = new FakeRunner([
      {
        executable: "git",
        args: ["--no-pager", "-C", "/repo-linked/src", "check-ref-format", "--branch", "worktree/fix-add-json-guide"],
        result: ok("worktree/fix-add-json-guide\n"),
      },
      {
        executable: "git",
        args: ["--no-pager", "-C", "/repo-linked/src", "rev-parse", "--show-toplevel"],
        result: ok("/repo-linked\n"),
      },
      {
        executable: "git",
        args: ["--no-pager", "-C", "/repo-linked", "status", "--porcelain"],
        result: ok(" M src/file.ts\n"),
      },
      {
        executable: "git",
        args: ["--no-pager", "-C", "/repo-linked", "rev-parse", "HEAD"],
        result: ok(`${linkedHead}\n`),
      },
      {
        executable: "git",
        args: [
          "--no-pager",
          "-C",
          "/repo-linked",
          "show-ref",
          "--verify",
          "--quiet",
          "refs/heads/worktree/fix-add-json-guide",
        ],
        result: ok(),
      },
      {
        executable: "git",
        args: ["--no-pager", "-C", "/repo-linked", "worktree", "list", "--porcelain"],
        result: ok(
          [
            "worktree /repo-primary",
            `HEAD ${primaryHead}`,
            "branch refs/heads/main",
            "",
            "worktree /repo-linked",
            `HEAD ${linkedHead}`,
            "branch refs/heads/worktree/current-task",
            "",
            "worktree /Users/example/.herdr/worktrees/trellage/worktree-fix-add-json-guide",
            `HEAD ${primaryHead}`,
            "branch refs/heads/worktree/fix-add-json-guide",
            "",
          ].join("\n"),
        ),
      },
    ])

    const result = await inspectGitWorktreeIntent(runner, {
      cwd: "/repo-linked/src",
      branch: "worktree/fix-add-json-guide",
      targetPath: "/Users/example/.herdr/worktrees/trellage/worktree-fix-add-json-guide",
    })

    expect(result).toMatchObject({
      kind: "collision",
      currentCheckoutRoot: "/repo-linked",
      primaryCheckoutPath: "/repo-primary",
      currentHeadSha: linkedHead,
      baseRef: linkedHead,
      dirty: true,
      branchExists: true,
      collision: {
        kind: "path-active",
        path: "/Users/example/.herdr/worktrees/trellage/worktree-fix-add-json-guide",
      },
    })
    runner.expectComplete()
  })

  it("returns branch-exists collision when the branch exists without an active worktree", async () => {
    const runner = new FakeRunner([
      {
        executable: "git",
        args: ["--no-pager", "-C", "/repo", "check-ref-format", "--branch", "worktree/fix-add-json-guide"],
        result: ok("worktree/fix-add-json-guide\n"),
      },
      {
        executable: "git",
        args: ["--no-pager", "-C", "/repo", "rev-parse", "--show-toplevel"],
        result: ok("/repo\n"),
      },
      {
        executable: "git",
        args: ["--no-pager", "-C", "/repo", "status", "--porcelain"],
        result: ok(),
      },
      {
        executable: "git",
        args: ["--no-pager", "-C", "/repo", "rev-parse", "HEAD"],
        result: ok(`${primaryHead}\n`),
      },
      {
        executable: "git",
        args: [
          "--no-pager",
          "-C",
          "/repo",
          "show-ref",
          "--verify",
          "--quiet",
          "refs/heads/worktree/fix-add-json-guide",
        ],
        result: ok(),
      },
      {
        executable: "git",
        args: ["--no-pager", "-C", "/repo", "worktree", "list", "--porcelain"],
        result: ok(["worktree /repo", `HEAD ${primaryHead}`, "branch refs/heads/main", ""].join("\n")),
      },
    ])

    const result = await inspectGitWorktreeIntent(runner, {
      cwd: "/repo",
      branch: "worktree/fix-add-json-guide",
    })

    expect(result).toMatchObject({
      kind: "collision",
      currentCheckoutRoot: "/repo",
      primaryCheckoutPath: "/repo",
      currentHeadSha: primaryHead,
      baseRef: "HEAD",
      collision: { kind: "branch-exists" },
      branchExists: true,
      dirty: false,
    })
    runner.expectComplete()
  })

  it("returns a typed invalid-branch result for explicit invalid edits", async () => {
    const runner = new FakeRunner([
      {
        executable: "git",
        args: ["--no-pager", "-C", "/repo", "check-ref-format", "--branch", "bad..branch"],
        error: commandFailure(
          "exited",
          "git",
          ["--no-pager", "-C", "/repo", "check-ref-format", "--branch", "bad..branch"],
          {
            exitCode: 128,
            stderr: "fatal: 'bad..branch' is not a valid branch name",
          },
        ),
      },
    ])

    await expect(
      inspectGitWorktreeIntent(runner, {
        cwd: "/repo",
        branch: "bad..branch",
      }),
    ).resolves.toEqual({
      kind: "invalid-branch",
      branch: "bad..branch",
    })
    runner.expectComplete()
  })
})

describe("worktree Herdr helpers", () => {
  it("creates and opens worktrees from exact JSON ids", async () => {
    const createRunner = new FakeRunner([
      {
        executable: "git",
        args: ["--no-pager", "-C", "/repo-primary", "check-ref-format", "--branch", "worktree/fix-add-json-guide"],
        result: ok("worktree/fix-add-json-guide\n"),
      },
      {
        executable: "herdr",
        args: [
          "worktree",
          "create",
          "--cwd",
          "/repo-primary",
          "--branch",
          "worktree/fix-add-json-guide",
          "--base",
          primaryHead,
          "--no-focus",
        ],
        result: ok(
          '{"result":{"workspace":{"workspace_id":"wD1"},"root_pane":{"pane_id":"wD1:p1"},"worktree":{"path":"/repo-primary/.worktrees/fix-add-json-guide"}}}',
        ),
      },
    ])
    await expect(
      createHerdrWorktree(createRunner, {
        primaryCheckoutPath: "/repo-primary",
        branch: "worktree/fix-add-json-guide",
        baseRef: primaryHead,
      }),
    ).resolves.toEqual({
      workspaceId: "wD1",
      rootPaneId: "wD1:p1",
      checkoutPath: "/repo-primary/.worktrees/fix-add-json-guide",
    })
    createRunner.expectComplete()

    const openRunner = new FakeRunner([
      {
        executable: "herdr",
        args: [
          "worktree",
          "open",
          "--cwd",
          "/repo-primary",
          "--path",
          "/repo/.worktrees/fix-add-json-guide",
          "--no-focus",
        ],
        result: ok(
          '{"result":{"workspace":{"workspace_id":"wD2"},"root_pane":{"pane_id":"wD2:p1"},"worktree":{"path":"/repo/.worktrees/fix-add-json-guide"}}}',
        ),
      },
    ])
    await expect(
      openHerdrWorktree(openRunner, {
        primaryCheckoutPath: "/repo-primary",
        path: "/repo/.worktrees/fix-add-json-guide",
      }),
    ).resolves.toEqual({
      workspaceId: "wD2",
      rootPaneId: "wD2:p1",
      checkoutPath: "/repo/.worktrees/fix-add-json-guide",
    })
    openRunner.expectComplete()
  })

  it("creates or opens a worktree then launches without close or force commands", async () => {
    const createRunner = new FakeRunner([
      {
        executable: "git",
        args: ["--no-pager", "-C", "/repo-primary", "check-ref-format", "--branch", "worktree/fix-add-json-guide"],
        result: ok("worktree/fix-add-json-guide\n"),
      },
      {
        executable: "herdr",
        args: [
          "worktree",
          "create",
          "--cwd",
          "/repo-primary",
          "--branch",
          "worktree/fix-add-json-guide",
          "--base",
          primaryHead,
          "--no-focus",
        ],
        result: ok(
          '{"result":{"workspace":{"workspace_id":"wD3"},"root_pane":{"pane_id":"wD3:p1"},"worktree":{"path":"/actual/worktree-created"}}}',
        ),
      },
      {
        executable: "herdr",
        args: ["pane", "run", "wD3:p1", automatedBareCommandPreview],
        result: ok(),
      },
      {
        executable: "herdr",
        args: ["agent", "get", "wD3:p1"],
        result: ok('{"result":{"agent":{"agent_status":"idle"}}}'),
      },
      {
        executable: "herdr",
        args: ["agent", "prompt", "wD3:p1", "prompt", "--wait", "--timeout", "2000"],
        result: ok(),
      },
    ])

    await expect(
      createHerdrWorktreeAndHandoff(createRunner, {
        primaryCheckoutPath: "/repo-primary",
        branch: "worktree/fix-add-json-guide",
        baseRef: primaryHead,
        command: bareCommand,
        prompt: "prompt",
        promptDelivery: "agent",
        promptTimeoutMs: 2_000,
        timeoutMs: 5,
        pollIntervalMs: 0,
        time: clock().time,
      }),
    ).resolves.toEqual({
      workspaceId: "wD3",
      rootPaneId: "wD3:p1",
      checkoutPath: "/actual/worktree-created",
      paneId: "wD3:p1",
      commandPreview: automatedBareCommandPreview,
      status: "launched",
    })
    expect(createRunner.calls[2]?.options?.cwd).toBe("/actual/worktree-created")
    expect(createRunner.calls[4]?.options?.cwd).toBe("/actual/worktree-created")
    expect(createRunner.calls.map((call) => call.args.join(" ")).join("\n")).not.toMatch(/close|--force/)
    createRunner.expectComplete()

    const openRunner = new FakeRunner([
      {
        executable: "herdr",
        args: [
          "worktree",
          "open",
          "--cwd",
          "/repo-primary",
          "--path",
          "/repo/.worktrees/fix-add-json-guide",
          "--no-focus",
        ],
        result: ok(
          '{"result":{"workspace":{"workspace_id":"wD4"},"root_pane":{"pane_id":"wD4:p1"},"worktree":{"path":"/actual/worktree-opened"}}}',
        ),
      },
      {
        executable: "herdr",
        args: ["pane", "run", "wD4:p1", automatedBareCommandPreview],
        result: ok(),
      },
      {
        executable: "herdr",
        args: ["agent", "get", "wD4:p1"],
        result: ok('{"result":{"agent":{"agent_status":"idle"}}}'),
      },
      {
        executable: "herdr",
        args: ["agent", "prompt", "wD4:p1", "prompt", "--wait", "--timeout", "2000"],
        result: ok(),
      },
    ])

    await expect(
      openHerdrWorktreeAndHandoff(openRunner, {
        primaryCheckoutPath: "/repo-primary",
        path: "/repo/.worktrees/fix-add-json-guide",
        command: bareCommand,
        prompt: "prompt",
        promptDelivery: "agent",
        promptTimeoutMs: 2_000,
        timeoutMs: 5,
        pollIntervalMs: 0,
        time: clock().time,
      }),
    ).resolves.toEqual({
      workspaceId: "wD4",
      rootPaneId: "wD4:p1",
      checkoutPath: "/actual/worktree-opened",
      paneId: "wD4:p1",
      commandPreview: automatedBareCommandPreview,
      status: "launched",
    })
    expect(openRunner.calls[1]?.options?.cwd).toBe("/actual/worktree-opened")
    expect(openRunner.calls[3]?.options?.cwd).toBe("/actual/worktree-opened")
    expect(openRunner.calls.map((call) => call.args.join(" ")).join("\n")).not.toMatch(/close|--force/)
    openRunner.expectComplete()
  })

  it("throws a typed invalid-branch error before worktree create", async () => {
    const runner = new FakeRunner([
      {
        executable: "git",
        args: ["--no-pager", "-C", "/repo-primary", "check-ref-format", "--branch", "bad..branch"],
        error: commandFailure(
          "exited",
          "git",
          ["--no-pager", "-C", "/repo-primary", "check-ref-format", "--branch", "bad..branch"],
          {
            exitCode: 128,
            stderr: "fatal: 'bad..branch' is not a valid branch name",
          },
        ),
      },
    ])

    await expect(
      createHerdrWorktree(runner, {
        primaryCheckoutPath: "/repo-primary",
        branch: "bad..branch",
        baseRef: primaryHead,
      }),
    ).rejects.toMatchObject({
      kind: "invalid-branch",
      branch: "bad..branch",
    })
    runner.expectComplete()
  })

  it("parses plain git worktree porcelain blocks", () => {
    expect(parseGitWorktreeList(["worktree /repo", "HEAD abc", "branch refs/heads/main", ""].join("\n"))).toEqual([
      { path: "/repo", branch: "refs/heads/main", head: "abc" },
    ])
  })
})
