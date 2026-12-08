import assert, { deepStrictEqual } from "node:assert/strict"
import { appendFile, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import React from "react"
import { render } from "ink"

import { parseProfileGuide } from "@trellage/guide-core"
import { defaultGuideModelRouting, guidePromptTarget } from "../../src/guide-api.ts"
import type { CompositionCatalog } from "../../src/composition-catalog.ts"
import { executeGuideUiResult } from "../../src/guide-interactive-execution.ts"
import type { CommandRunner } from "../../src/guide-launch.ts"
import { checkSelectedProfileReadiness } from "../../src/guide-preflight.ts"
import { GuideWorkflowBodyError } from "../../src/guide-workflow-prompt.ts"
import type { GuideProvider } from "../../src/guide-provider.ts"
import { createInitialGuideRenderHandler } from "../../src/guide-terminal.ts"
import { GuideApp, type GuideUiResult } from "../../src/guide-ui.tsx"
import {
  FixtureMode,
  codebaseIntent,
  fixtureBodyBudget,
  fixtureProfile,
  fixtureProfilesForMode,
  fixtureMatchProfiles,
  generatedCandidates,
  generatedGoalApproaches,
  goalRecommendationIds,
  guideSource,
  recommendationIds,
  repositoryPack,
  type FixtureEvent,
} from "./guide-integration-data.ts"
import { createFixtureGoalReadinessServices, createFixtureRunner } from "./guide-integration-runner.ts"
import { createFixtureGoalProvider } from "./guide-goal-provider.ts"
import { createFixtureGoalModelProvider } from "./guide-goal-model.ts"
import { createFixtureOptimizeServices } from "./guide-optimize-services.ts"
import { GuideReviewApp } from "../../src/review-flow-ui.tsx"

assert(process.versions.bun, "Guide integration fixtures must execute with Bun")
const root = process.argv[2]
if (root === undefined) throw new Error("guide integration fixture requires a workspace")
const mode = Object.values(FixtureMode).find((value) => value === process.argv[3])
if (mode === undefined) throw new Error("guide integration fixture requires a known mode")
const fixtureProfiles = fixtureProfilesForMode(mode)
const events: FixtureEvent[] = []
const eventPath = path.join(root, "events.jsonl")
await writeFile(eventPath, "", { mode: 0o600 })
const record = async (event: FixtureEvent): Promise<void> => {
  events.push(event)
  await appendFile(eventPath, `${JSON.stringify(event)}\n`)
}
let releaseReadiness!: () => void
const readinessGate = new Promise<void>((resolve) => {
  releaseReadiness = resolve
})
// Acknowledge consumed keys even when they intentionally produce no redraw.
const recordInput = (input: Buffer | string): void => {
  if (mode === FixtureMode.ParkedReadiness && input.toString() === "\u0012") releaseReadiness()
  void record({ kind: "input", input: input.toString() }).catch((error: unknown) => {
    console.error(error)
    process.exit(1)
  })
}
process.stdin.on("data", recordInput)
const headless = {
  schemaVersion: 1,
  prompt: true,
  outputFormats: ["json"],
  eventContract: null,
  trellageEventContract: null,
  sessionId: "native",
  resume: false,
  resumeWithPrompt: false,
  questionToolControl: "hard-deny",
  changedFiles: "native",
  usage: true,
  cost: true,
  modelOverride: false,
  effortOverride: false,
  testedHarnessVersion: null,
} as const
const guideRoot = path.join(root, "guides")
const parsedGuides = new Map(
  fixtureProfiles.map((profile) => [
    profile.ref,
    parseProfileGuide(`native/${profile.harness}/${profile.name}.md`, guideSource(profile)),
  ]),
)
const catalog: CompositionCatalog = {
  schemaVersion: 2 as const,
  entries: fixtureProfiles.map((profile) => ({
    ref: profile.ref,
    harness: profile.harness,
    profiles: [profile.name],
    kind: "preset" as const,
    description: `${profile.name} integration fixture`,
    commandPath: path.join(root, "bin", "trx"),
    guide: parsedGuides.get(profile.ref)?.guide ?? null,
    herdrCompatibility: { status: "supported" },
    headless,
    lifecycle: null,
  })),
}
for (const profile of fixtureProfiles) {
  const directory = path.join(guideRoot, "native", profile.harness)
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, `${profile.name}.md`), guideSource(profile))
}

const goalModelProvider = await createFixtureGoalModelProvider(root, record)
const provider: GuideProvider = {
  async match(input) {
    if (input.goal === undefined) {
      deepStrictEqual(
        input.entries.map((entry) => entry.ref).sort(),
        fixtureMatchProfiles(fixtureProfiles)
          .map((profile) => profile.ref)
          .sort(),
      )
    } else {
      assert(input.entries.length > 0, "Goal matching must supply eligible profiles")
      for (const entry of input.entries) {
        assert(
          fixtureProfiles.find((profile) => profile.ref === entry.ref)?.goalExecution !== undefined,
          `Unsupported profile supplied for goal matching: ${entry.ref}`,
        )
      }
    }
    const ids =
      input.goal === undefined
        ? recommendationIds
        : goalRecommendationIds.filter((id) => input.entries.some((entry) => entry.ref === fixtureProfile(id).ref))
    const candidates = ids.map((id, index) => {
      const profile = fixtureProfile(id)
      return {
        harness: profile.harness,
        profiles: [profile.name],
        workflowId: profile.workflowId,
        confidence: 0.95 - index * 0.1,
        reason: `Use the ${profile.name} profile.`,
        tradeoff: "Fixture response; no model call.",
      }
    })
    await record({
      kind: "match",
      intent: input.intent,
      ...(input.goal === undefined ? {} : { goal: input.goal }),
      profileRefs: input.entries.map((entry) => entry.ref),
      recommendations: candidates.map((candidate) => `native:${candidate.harness}/${candidate.profiles.join("+")}`),
    })
    return input.goal === undefined ? { candidates } : goalModelProvider("match", { candidates }).match(input)
  },
  async generate(input) {
    const profile = fixtureProfiles.find((entry) => entry.ref === input.profileRef)
    assert(profile !== undefined, `Unexpected generated profile: ${input.profileRef}`)
    deepStrictEqual(input.workflowId, profile.workflowId)
    deepStrictEqual(input.guide, parsedGuides.get(profile.ref)?.guide)
    deepStrictEqual(input.guideBody, parsedGuides.get(profile.ref)?.body)
    if (input.goal === undefined) {
      assert(typeof input.bodyBudget === "number")
      if (input.customerContext === undefined) deepStrictEqual(input.bodyBudget, fixtureBodyBudget(profile))
      else assert(input.bodyBudget > 0 && input.bodyBudget < fixtureBodyBudget(profile))
    }
    const candidates =
      input.goal === undefined ? generatedCandidates(profile, input.intent) : generatedGoalApproaches(profile)
    await record({
      kind: "generate",
      input: {
        intent: input.intent,
        profileRef: input.profileRef,
        workflowId: input.workflowId,
        ...(input.bodyBudget === undefined ? {} : { bodyBudget: input.bodyBudget }),
        ...(input.goal === undefined ? {} : { goal: input.goal }),
        ...(input.customerContext === undefined
          ? {}
          : {
              customerContext: input.customerContext,
              originalIntent: input.originalIntent,
            }),
      },
      candidates,
    })
    if (mode === FixtureMode.GenerationInvalid) {
      throw new GuideWorkflowBodyError("generation", input.workflowId, "changed required workflow text")
    }
    if (mode === FixtureMode.GenerationUnavailable) throw new Error("Fixture provider unavailable")
    return input.goal === undefined ? { candidates } : goalModelProvider("generate", { candidates }).generate(input)
  },
  async optimize(input) {
    const profile = fixtureProfiles.find((entry) => entry.ref === input.profileRef)
    assert(profile !== undefined, `Unexpected optimized profile: ${input.profileRef}`)
    deepStrictEqual(input.targetTool, guidePromptTarget(profile.harness))
    if (input.goalExecution === undefined) {
      if (input.customerContext === undefined) deepStrictEqual(input.bodyBudget, fixtureBodyBudget(profile))
      else
        assert(input.bodyBudget !== undefined && input.bodyBudget > 0 && input.bodyBudget < fixtureBodyBudget(profile))
      deepStrictEqual(
        input.fixedFrame,
        profile.skill === undefined ? undefined : { beforeBody: profile.beforeBody, afterBody: profile.afterBody },
      )
    } else {
      deepStrictEqual(input.candidates, generatedGoalApproaches(profile))
      deepStrictEqual(input.goal, input.goalExecution.goal)
      deepStrictEqual(input.fixedFrame, { beforeBody: profile.beforeBody, afterBody: profile.afterBody })
      deepStrictEqual(input.goalExecution.controller, profile.goalExecution?.controller)
      deepStrictEqual(
        input.goalExecution.workflow,
        parsedGuides.get(profile.ref)?.guide.workflows.find((workflow) => workflow.id === profile.workflowId),
      )
    }
    const candidates = input.candidates.map((candidate) => ({
      ...candidate,
      prompt: `${candidate.prompt}\nReport the findings.`,
    }))
    await record({ kind: "optimize", input, candidates })
    return input.goalExecution === undefined
      ? { candidates }
      : goalModelProvider("optimize", { candidates }).optimize(input)
  },
  async refine() {
    throw new Error("Unexpected refinement in the integration matrix")
  },
  async enrich(input) {
    deepStrictEqual(input.pack, repositoryPack)
    const intent = codebaseIntent(input.intent)
    await record({ kind: "enrich", input, intent })
    return { intent }
  },
}

const fixtureRunner = createFixtureRunner(root, mode, record)
// Ctrl-R releases held inventory responses in the parked-readiness scenario.
const runner: CommandRunner =
  mode === FixtureMode.ParkedReadiness
    ? {
        async run(executable, args, options) {
          const result = await fixtureRunner.run(executable, args, options)
          if (args[0] === "inventory") await readinessGate
          return result
        },
      }
    : fixtureRunner
const goalReadinessServices = createFixtureGoalReadinessServices(root, record)
const writes: string[] = []
const optimizeServices = createFixtureOptimizeServices(root, mode, catalog, record)
const directOptimize = [
  FixtureMode.OptimizeDirect,
  FixtureMode.OptimizeIncomplete,
  FixtureMode.OptimizeNoChange,
  FixtureMode.OptimizeCancel,
].includes(mode)
const instance = render(
  directOptimize ? (
    <GuideReviewApp services={optimizeServices} />
  ) : (
    <GuideApp
      catalog={{
        ...catalog,
        entries: catalog.entries.map((entry) =>
          entry.harness === "copilot"
            ? { ...entry, headless: { ...entry.headless, prompt: false, testedHarnessVersion: null } }
            : entry,
        ),
      }}
      resolveCatalog={async (signal) => {
        await Promise.resolve()
        signal?.throwIfAborted()
        return { ...catalog, entries: [...catalog.entries] }
      }}
      guideRoot={guideRoot}
      provider={provider}
      goalProvider={createFixtureGoalProvider(mode, record)}
      goalReadinessServices={goalReadinessServices}
      routing={defaultGuideModelRouting}
      runner={runner}
      cwd={root}
      herdrEnv={
        mode === FixtureMode.Terminal || mode === FixtureMode.Customer
          ? {}
          : { HERDR_ENV: "1", HERDR_WORKSPACE_ID: "9", HERDR_PANE_ID: "9-0" }
      }
      herdrAvailabilityProbe={mode !== FixtureMode.Terminal && mode !== FixtureMode.Customer}
      reviewServices={optimizeServices}
      ensureOptimizeSkills={async (_runner, skillIds) => {
        await record({ kind: "optimize-skills", skillIds })
        return skillIds.includes("improve-codebase-architecture") ? path.join(root, "optimize-skills") : undefined
      }}
      runOptimizeSdk={async ({ prompt, cwd, model, skillDirectory, onActivity }) => {
        await record({
          kind: "optimize-sdk",
          prompt,
          cwd,
          model: model.model,
          ...(skillDirectory === undefined ? {} : { skillDirectory }),
        })
        onActivity({
          kind: "tool",
          id: "read",
          text: 'view\n{"path": "src/example.ts"}',
          output: "",
          status: "running",
        })
        await new Promise((resolve) => setTimeout(resolve, 400))
        const output = [
          "Repository instructions loaded.",
          ...Array.from({ length: 18 }, (_, index) => `Output line ${index + 1}`),
        ].join("\n")
        onActivity({ kind: "tool", id: "read", text: 'view\n{"path": "src/example.ts"}', output, status: "done" })
        onActivity({ kind: "assistant", id: "reply", text: "Fixture optimization ", append: true })
        onActivity({ kind: "assistant", id: "reply", text: "finished.", append: true })
        onActivity({ kind: "assistant", id: "reply", text: "Fixture optimization finished." })
      }}
    />
  ),
  {
    stdin: process.stdin,
    stdout: process.stderr,
    interactive: true,
    exitOnCtrlC: false,
    kittyKeyboard: { mode: "disabled" },
    alternateScreen: true,
    onRender: createInitialGuideRenderHandler((text) => process.stderr.write(text), true),
    maxFps: 30,
  },
)
try {
  const result = (await instance.waitUntilExit()) as GuideUiResult
  const exitCode =
    result.action === "review"
      ? 0
      : await executeGuideUiResult(result, {
          runner,
          checkReadiness: (readinessRunner, profile, cwd, signal, goal) =>
            checkSelectedProfileReadiness(readinessRunner, profile, cwd, signal, goal, goalReadinessServices),
          write: (text) => writes.push(text),
          runInteractive: async (command, options) => {
            await record({
              kind: "interactive-launch",
              command,
              cwd: options.cwd,
              automation: options.env.TRELLAGE_AUTOMATION,
            })
          },
        })
  await writeFile(path.join(root, "result.json"), JSON.stringify({ result, events, writes }), { mode: 0o600 })
  if (exitCode === 1) console.error(writes.join(""))
  process.exitCode = exitCode
} finally {
  process.stdin.off("data", recordInput)
  instance.cleanup()
}
