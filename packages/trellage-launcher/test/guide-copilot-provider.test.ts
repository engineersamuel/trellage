import type { GuideModelSelector } from "../src/guide-model-selector.ts"
import { describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { ModelInfo, SessionConfig, CopilotClientOptions } from "@github/copilot-sdk"
import {
  CopilotGuideProvider,
  GuideModelCapabilityError,
  GuideModelCleanupError,
  GuideModelResponseError,
  type GuideModelClient,
  type GuideModelMessage,
  type GuideModelSession,
} from "../src/copilot-guide-provider.ts"
import type { GuideMatchCatalogEntry } from "../src/guide-catalog.ts"
import {
  composeGuideGoalCandidate,
  guideGoalApproachBudget,
  prepareGuideGoal,
  resolveGuideGoalExecution,
  type PreparedGuideGoal,
} from "../src/guide-goal-execution.ts"
import { validateGuideGenerateResult } from "../src/guide-provider.ts"
import { record } from "../src/guide-text.ts"
import { goalDraft } from "./fixtures/goal-me-skill.ts"
import type {
  GuideGenerateInput,
  GuideMatchInput,
  GuideModelObserver,
  GuideOptimizeInput,
  GuideRefineInput,
} from "../src/guide-provider.ts"

type GuideClientFactory = (options: CopilotClientOptions) => GuideModelClient

const prompts = {
  match: "MATCH SYSTEM PROMPT",
  generate: "GENERATE SYSTEM PROMPT",
  refine: "REFINE SYSTEM PROMPT",
  optimize: "OPTIMIZE SYSTEM PROMPT",
  enrich: "ENRICH SYSTEM PROMPT",
}

const workingModel: ModelInfo = {
  id: "gpt-5.6-sol",
  name: "GPT-5.6 Sol",
  capabilities: { supports: { vision: true, reasoningEffort: true }, limits: { max_context_window_tokens: 1_050_000 } },
  supportedReasoningEfforts: ["low", "medium", "high"],
}

const lunaModel: ModelInfo = {
  ...workingModel,
  id: "gpt-5.6-luna",
  name: "GPT-5.6 Luna",
}

const selectFixtureModel: GuideModelSelector = async ({ systemPrompt }) =>
  systemPrompt === prompts.generate ? lunaModel.id : workingModel.id

const message = (content: string): GuideModelMessage => ({ data: { content } })

/** A queued response: an assistant message, `undefined` (idle with no message), or an Error to throw. */
type QueuedResponse = GuideModelMessage | undefined | Error

class FakeSession implements GuideModelSession {
  readonly sessionId = "fake-session-1"
  readonly prompts: string[] = []
  disconnectCalls = 0
  private index = 0

  constructor(
    private readonly responses: ReadonlyArray<QueuedResponse>,
    private readonly disconnectError?: Error,
  ) {}

  async sendAndWait(options: { readonly prompt: string }): Promise<GuideModelMessage | undefined> {
    this.prompts.push(options.prompt)
    const response = this.responses[this.index]
    this.index += 1
    if (response instanceof Error) throw response
    return response
  }

  async disconnect(): Promise<void> {
    this.disconnectCalls += 1
    if (this.disconnectError !== undefined) throw this.disconnectError
  }
}

class FakeClient implements GuideModelClient {
  readonly createSessionCalls: SessionConfig[] = []
  readonly deleteSessionCalls: string[] = []
  startCalls = 0
  stopCalls = 0
  session: FakeSession | undefined

  constructor(
    private readonly models: ReadonlyArray<ModelInfo>,
    private readonly responses: ReadonlyArray<QueuedResponse>,
    private readonly failures: {
      readonly disconnect?: Error
      readonly deleteSession?: Error
      readonly stop?: Error
      readonly stopResults?: ReadonlyArray<Error>
    } = {},
  ) {}

  async start(): Promise<void> {
    this.startCalls += 1
  }

  async listModels(): Promise<ReadonlyArray<ModelInfo>> {
    return this.models
  }

  async createSession(config: SessionConfig): Promise<FakeSession> {
    this.createSessionCalls.push(config)
    this.session = new FakeSession(this.responses, this.failures.disconnect)
    return this.session
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.deleteSessionCalls.push(sessionId)
    if (this.failures.deleteSession !== undefined) throw this.failures.deleteSession
  }

  async stop(): Promise<ReadonlyArray<Error>> {
    this.stopCalls += 1
    if (this.failures.stop !== undefined) throw this.failures.stop
    return this.failures.stopResults ?? []
  }
}

const submittedModelInput = (client: FakeClient): unknown => {
  const prompt = client.session?.prompts[0] ?? ""
  const encoded = /<untrusted-data>\n(.*)\n<\/untrusted-data>/u.exec(prompt)?.[1]
  if (encoded === undefined) throw new Error("The model request did not contain its JSON input.")
  return JSON.parse(encoded)
}

const matchHeadless: GuideMatchCatalogEntry["headless"] = {
  schemaVersion: 1,
  prompt: true,
  outputFormats: ["json"],
  eventContract: null,
  trellageEventContract: null,
  sessionId: "native",
  resume: false,
  resumeWithPrompt: false,
  questionToolControl: "none",
  changedFiles: "none",
  usage: false,
  cost: false,
  modelOverride: false,
  effortOverride: false,
  testedHarnessVersion: null,
}

const matchEntries: ReadonlyArray<GuideMatchCatalogEntry> = [
  {
    ref: "native:codex/pstack",
    harness: "codex",
    profiles: ["pstack"],
    kind: "preset",
    headless: matchHeadless,
    description: "Codex host-native launcher.",
    guide: {
      schemaVersion: 1,
      capabilities: ["code-review"],
      bestFor: ["Reviewing diffs"],
      avoidFor: ["Long jobs"],
      prerequisites: [],
      workflows: [{ id: "review", description: "Review a diff.", examples: ["Review my PR"] }],
    },
  },
  {
    ref: "native:x/lead-agent",
    harness: "x",
    profiles: ["lead-agent"],
    kind: "preset",
    headless: matchHeadless,
    description: "Lead agent.",
    guide: {
      schemaVersion: 1,
      capabilities: ["code-review"],
      bestFor: ["Reviewing diffs"],
      avoidFor: ["Long jobs"],
      prerequisites: [],
      workflows: [{ id: "review", description: "Review a diff.", examples: ["Review my PR"] }],
    },
  },
  {
    ref: "native:x/other",
    harness: "x",
    profiles: ["other"],
    kind: "preset",
    headless: matchHeadless,
    description: "Another profile.",
    guide: {
      schemaVersion: 1,
      capabilities: ["build"],
      bestFor: ["Building projects"],
      avoidFor: ["Reviews"],
      prerequisites: [],
      workflows: [{ id: "build", description: "Build the project.", examples: ["Build it"] }],
    },
  },
]

const matchInput: GuideMatchInput = { intent: "Review my pull request", entries: matchEntries }

const validMatchResponse = JSON.stringify({
  candidates: [
    {
      harness: "codex",
      profiles: ["pstack"],
      workflowId: "review",
      confidence: 0.9,
      reason: "Best fit.",
      tradeoff: "Needs a git checkout.",
    },
    {
      harness: "x",
      profiles: ["lead-agent"],
      workflowId: "review",
      confidence: 0.6,
      reason: "Good fit.",
      tradeoff: "Restricted access only.",
    },
    {
      harness: "x",
      profiles: ["other"],
      workflowId: "build",
      confidence: 0.3,
      reason: "Weak fit.",
      tradeoff: "Not for review.",
    },
  ],
})

const generateInput: GuideGenerateInput = {
  intent: "Review my pull request",
  profileRef: "native:codex/pstack",
  workflowId: "review",
  bodyBudget: 4352,
  guide: {
    schemaVersion: 1,
    capabilities: ["code-review"],
    bestFor: ["Reviewing diffs"],
    avoidFor: ["Long jobs"],
    prerequisites: [],
    workflows: [
      { id: "review", description: "Review a diff.", examples: ["Review my PR"], promptTemplate: "Review {{ref}}." },
    ],
  },
  guideBody: "# pstack\n\nThis guide describes how to review a pull request using the pstack profile.",
}

const validGenerateResponse = JSON.stringify({
  candidates: [
    { title: "Quick pass", prompt: "Review this diff for obvious bugs.", notes: "Fast, shallow." },
    { title: "Deep review", prompt: "Review this diff in depth, including tests.", notes: "Slower, thorough." },
    { title: "Security focus", prompt: "Review this diff for security issues only.", notes: "Narrow scope." },
  ],
})

const refineInput: GuideRefineInput = {
  ...generateInput,
  candidate: { title: "Quick pass", prompt: "Review this diff for obvious bugs.", notes: "Fast, shallow." },
  feedback: "Make it also check for missing tests.",
}

const validRefineResponse = JSON.stringify({
  candidate: {
    title: "Quick pass, with tests",
    prompt: "Review this diff for bugs and missing tests.",
    notes: "Adds test coverage check.",
  },
})

const optimizeInput: GuideOptimizeInput = {
  targetTool: "codex",
  profileRef: "native:codex/hve",
  bodyBudget: 4352,
  candidates: JSON.parse(validGenerateResponse).candidates,
  fixedFrame: {
    beforeBody: "/ce-compound mode:non-interactive ",
    afterBody: "",
  },
}

const goalGenerateInput = (
  controller: "codex-goal" | "claude-goal" = "codex-goal",
  task = goalDraft.task,
): GuideGenerateInput & { readonly goal: PreparedGuideGoal } => ({
  ...generateInput,
  profileRef: controller === "codex-goal" ? "native:codex/pstack" : "native:claude/default",
  goal: prepareGuideGoal({
    draft: { ...goalDraft, task },
    prompt: "Original authoring document. SCOREBOARD and LOOP PROTOCOL remain review text.",
  }),
  guide: {
    ...generateInput.guide,
    goalExecution: { controller, workflowIds: ["review"] },
    workflows: [
      { ...generateInput.guide.workflows[0]!, promptTemplate: "Use the trusted review discipline for {{intent}}." },
    ],
  },
})

const sentPayload = (client: FakeClient): Record<string, unknown> => {
  const source = client.session?.prompts[0]?.match(/<untrusted-data>\n([\s\S]+)\n<\/untrusted-data>/u)?.[1]
  if (source === undefined) throw new Error("The fake session received no model input.")
  return record(JSON.parse(source), "model input")
}

describe("CopilotGuideProvider — match/generate/refine happy paths", () => {
  it("selects afresh for each prompt and reports the actual session model", async () => {
    const first = new FakeClient([workingModel, lunaModel], [message(validGenerateResponse)])
    const second = new FakeClient([workingModel, lunaModel], [message(validGenerateResponse)])
    const selectModel = vi
      .fn<GuideModelSelector>()
      .mockResolvedValueOnce(workingModel.id)
      .mockResolvedValueOnce(lunaModel.id)
    const observe = vi.fn<GuideModelObserver>()
    const provider = new CopilotGuideProvider({
      prompts,
      selectModel,
      clientFactory: vi.fn<GuideClientFactory>().mockReturnValueOnce(first).mockReturnValueOnce(second),
    }).withModelObserver(observe)
    await provider.generate(generateInput)
    await provider.generate({ ...generateInput, intent: "Explain the concurrency tradeoffs." })
    expect(selectModel).toHaveBeenCalledTimes(2)
    expect(selectModel.mock.calls[0]![0].systemPrompt).toBe(prompts.generate)
    expect(selectModel.mock.calls[1]![0].prompt).toContain("Explain the concurrency tradeoffs.")
    expect(first.createSessionCalls[0]).toMatchObject({ model: workingModel.id, reasoningEffort: "medium" })
    expect(second.createSessionCalls[0]).toMatchObject({ model: lunaModel.id, reasoningEffort: "medium" })
    expect(observe.mock.calls).toEqual([
      ["generate", { model: workingModel.id, effort: "medium" }],
      ["generate", { model: lunaModel.id, effort: "medium" }],
    ])
  })

  it("does not start an execution client when automatic model selection fails", async () => {
    const clientFactory = vi.fn<GuideClientFactory>()
    const provider = new CopilotGuideProvider({
      prompts,
      clientFactory,
      selectModel: async () => {
        throw new Error("Router unavailable")
      },
    })
    await expect(provider.generate(generateInput)).rejects.toThrow("Router unavailable")
    expect(clientFactory).not.toHaveBeenCalled()
  })

  it("matches, validates against the entries' workflow index, and cleans up", async () => {
    let capturedClientOptions: CopilotClientOptions | undefined
    const client = new FakeClient([workingModel], [message(validMatchResponse)])
    const provider = new CopilotGuideProvider({
      selectModel: selectFixtureModel,
      prompts,
      copilotCliPath: "/opt/bin/copilot",
      clientFactory: (options) => {
        capturedClientOptions = options
        return client
      },
    })

    const result = await provider.match(matchInput)

    expect(result.candidates).toHaveLength(3)
    expect(result.candidates).toMatchObject([
      { harness: "codex", profiles: ["pstack"] },
      { harness: "x", profiles: ["lead-agent"] },
      { harness: "x", profiles: ["other"] },
    ])
    expect(client.createSessionCalls).toHaveLength(1)
    expect(client.startCalls).toBe(1)
    const config = client.createSessionCalls[0]
    expect(config).toBeDefined()
    expect(config).toMatchObject({
      model: "gpt-5.6-sol",
      reasoningEffort: "medium",
      enableConfigDiscovery: false,
      tools: [],
      availableTools: [],
      mcpServers: {},
      customAgents: [],
      skillDirectories: [],
      pluginDirectories: [],
      instructionDirectories: [],
      requestExtensions: false,
      requestCanvasRenderer: false,
      manageScheduleEnabled: false,
      skipCustomInstructions: true,
      enableOnDemandInstructionDiscovery: false,
      enableFileHooks: false,
      enableHostGitOperations: false,
      enableSessionStore: false,
      enableSkills: false,
      infiniteSessions: { enabled: false },
      memory: { enabled: false },
      skipEmbeddingRetrieval: true,
      embeddingCacheStorage: "in-memory",
      enableFileChangeTracking: false,
      enableSessionTelemetry: false,
      remoteSession: "off",
      systemMessage: { mode: "append", content: "MATCH SYSTEM PROMPT" },
    })
    const decision = await config?.onPermissionRequest?.({} as never, { sessionId: "fake-session-1" })
    expect(decision).toEqual({ kind: "reject" })
    expect(client.session?.disconnectCalls).toBe(1)
    expect(client.deleteSessionCalls).toEqual(["fake-session-1"])
    expect(client.stopCalls).toBe(1)
    expect(client.session?.prompts).toHaveLength(1)

    // Item 5: client and session working directories are outside the repository.
    expect(capturedClientOptions?.workingDirectory).toBeDefined()
    expect(capturedClientOptions?.connection).toMatchObject({ kind: "stdio", path: "/opt/bin/copilot" })
    const workingDirectory = capturedClientOptions?.workingDirectory as string
    expect(path.isAbsolute(workingDirectory)).toBe(true)
    expect(workingDirectory.startsWith(process.cwd())).toBe(false)
    expect(workingDirectory.startsWith(os.tmpdir())).toBe(true)
    expect(config?.workingDirectory).toBe(workingDirectory)
  })

  it("generates exactly three candidates using the generate prompt", async () => {
    const client = new FakeClient([workingModel, lunaModel], [message(validGenerateResponse)])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    const result = await provider.generate(generateInput)

    expect(result.candidates).toHaveLength(3)
    expect(submittedModelInput(client)).toMatchObject({ bodyBudget: generateInput.bodyBudget })
    expect(client.createSessionCalls[0]).toMatchObject({
      model: "gpt-5.6-luna",
      reasoningEffort: "medium",
      systemMessage: { mode: "append", content: "GENERATE SYSTEM PROMPT" },
    })
    expect(client.session?.disconnectCalls).toBe(1)
    expect(client.stopCalls).toBe(1)
  })

  it("refines to exactly one candidate using the refine prompt", async () => {
    const client = new FakeClient([workingModel], [message(validRefineResponse)])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    const result = await provider.refine(refineInput)

    expect(result.candidate.title).toBe("Quick pass, with tests")
    expect(submittedModelInput(client)).toMatchObject({ bodyBudget: refineInput.bodyBudget })
    expect(client.createSessionCalls[0]).toMatchObject({
      model: "gpt-5.6-sol",
      reasoningEffort: "medium",
      systemMessage: { mode: "append", content: "REFINE SYSTEM PROMPT" },
    })
    expect(client.session?.disconnectCalls).toBe(1)
    expect(client.stopCalls).toBe(1)
  })

  it.each([0, 1.5, 8001, NaN, Infinity])(
    "rejects an invalid body budget before model activity: %s",
    async (bodyBudget) => {
      const client = new FakeClient([workingModel, lunaModel], [])
      const provider = new CopilotGuideProvider({
        selectModel: selectFixtureModel,
        prompts,
        clientFactory: () => client,
      })
      await expect(provider.generate({ ...generateInput, bodyBudget })).rejects.toThrow("bodyBudget")
      await expect(provider.refine({ ...refineInput, bodyBudget })).rejects.toThrow("bodyBudget")
      await expect(provider.optimize({ ...optimizeInput, bodyBudget })).rejects.toThrow("bodyBudget")
      expect(client.startCalls).toBe(0)
      expect(client.createSessionCalls).toEqual([])
    },
  )

  it("enriches a thin intent with the packed repository as untrusted reference", async () => {
    const client = new FakeClient([workingModel], [message('{"intent":"Fix the flaky retry test in src/retry.ts"}')])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    const result = await provider.enrich({ intent: "fix the flaky test", pack: "# Repository\n\nsrc/retry.ts" })

    expect(result.intent).toBe("Fix the flaky retry test in src/retry.ts")
    expect(client.createSessionCalls[0]).toMatchObject({
      model: "gpt-5.6-sol",
      reasoningEffort: "medium",
      tools: [],
      availableTools: [],
      systemMessage: { mode: "append", content: "ENRICH SYSTEM PROMPT" },
    })
    expect(client.session?.prompts[0]).toContain("<untrusted-data>")
    expect(client.session?.prompts[0]).toContain('"pack":"# Repository')
    expect(client.session?.disconnectCalls).toBe(1)
    expect(client.stopCalls).toBe(1)
  })

  it("reports session activity to the caller without leaking event content", async () => {
    const client = new FakeClient([workingModel], [message('{"intent":"Fix it"}')])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })
    const activity: string[] = []

    await provider.enrich({ intent: "fix the flaky test", pack: "pack" }, (line) => activity.push(line))

    const config = client.createSessionCalls[0] as { readonly onEvent?: (event: { readonly type: string }) => void }
    expect(config.onEvent).toBeTypeOf("function")
    config.onEvent?.({ type: "assistant.message" })
    expect(activity).toEqual(["enrich: assistant.message"])
  })

  it("does not subscribe to session events when no activity callback is given", async () => {
    const client = new FakeClient([workingModel], [message('{"intent":"Fix it"}')])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    await provider.enrich({ intent: "fix the flaky test", pack: "pack" })

    expect(client.createSessionCalls[0]).not.toHaveProperty("onEvent")
  })

  it("reports session activity to the caller without leaking event content", async () => {
    const client = new FakeClient([workingModel], [message('{"intent":"Fix it"}')])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })
    const activity: string[] = []

    await provider.enrich({ intent: "fix the flaky test", pack: "pack" }, (line) => activity.push(line))

    const config = client.createSessionCalls[0] as { readonly onEvent?: (event: { readonly type: string }) => void }
    expect(config.onEvent).toBeTypeOf("function")
    config.onEvent?.({ type: "assistant.message" })
    expect(activity).toEqual(["enrich: assistant.message"])
  })

  it("does not subscribe to session events when no activity callback is given", async () => {
    const client = new FakeClient([workingModel], [message('{"intent":"Fix it"}')])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    await provider.enrich({ intent: "fix the flaky test", pack: "pack" })

    expect(client.createSessionCalls[0]).not.toHaveProperty("onEvent")
  })

  it("rejects an enrich response that carries any key but intent", async () => {
    const client = new FakeClient([workingModel], [message('{"intent":"Fix it","notes":"extra"}')])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    await expect(provider.enrich({ intent: "fix the flaky test", pack: "pack" })).rejects.toThrow(
      GuideModelResponseError,
    )
    expect(client.stopCalls).toBe(1)
  })

  it("invokes Prompt Master with only the approved skill enabled", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trellage-prompt-master-test-"))
    const skillDirectory = path.join(root, "prompt-master")
    try {
      await mkdir(skillDirectory)
      await writeFile(path.join(skillDirectory, "SKILL.md"), "---\nname: prompt-master\n---\n")
      const client = new FakeClient([workingModel], [message(validGenerateResponse)])
      const provider = new CopilotGuideProvider({
        selectModel: selectFixtureModel,
        prompts,
        promptMasterSkillDirectory: skillDirectory,
        clientFactory: () => client,
      })

      const result = await provider.optimize(optimizeInput)

      expect(result.candidates).toHaveLength(3)
      expect(submittedModelInput(client)).toMatchObject({ bodyBudget: optimizeInput.bodyBudget })
      expect(client.createSessionCalls[0]).toMatchObject({
        model: "gpt-5.6-sol",
        reasoningEffort: "medium",
        tools: [],
        availableTools: [],
        skillDirectories: [skillDirectory],
        enableSkills: true,
        systemMessage: { mode: "append", content: "OPTIMIZE SYSTEM PROMPT" },
      })
      expect(client.session?.prompts[0]).toMatch(/^\/prompt-master Optimize these prompts/u)
      expect(client.session?.prompts[0]).toContain('"targetTool":"codex"')
      expect(client.session?.prompts[0]).toContain(
        '"fixedFrame":{"beforeBody":"/ce-compound mode:non-interactive ","afterBody":""}',
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("omits fixedFrame when Prompt Master receives complete prompts", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trellage-complete-prompt-master-test-"))
    const skillDirectory = path.join(root, "prompt-master")
    try {
      await mkdir(skillDirectory)
      await writeFile(path.join(skillDirectory, "SKILL.md"), "---\nname: prompt-master\n---\n")
      const client = new FakeClient([workingModel], [message(validGenerateResponse)])
      const provider = new CopilotGuideProvider({
        selectModel: selectFixtureModel,
        prompts,
        promptMasterSkillDirectory: skillDirectory,
        clientFactory: () => client,
      })
      const completePromptInput: GuideOptimizeInput = {
        targetTool: "grok",
        profileRef: "native:grok/foo",
        candidates: JSON.parse(validGenerateResponse).candidates,
      }

      await provider.optimize(completePromptInput)

      expect(client.session?.prompts[0]).toContain('"targetTool":"grok"')
      expect(client.session?.prompts[0]).toContain('"prompt":"Review this diff for obvious bugs."')
      expect(client.session?.prompts[0]).not.toContain('"fixedFrame"')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("honors a configured replace system message mode", async () => {
    const client = new FakeClient([workingModel], [message(validMatchResponse)])
    const provider = new CopilotGuideProvider({
      selectModel: selectFixtureModel,
      prompts,
      systemMessageMode: "replace",
      clientFactory: () => client,
    })

    await provider.match(matchInput)

    expect(client.createSessionCalls[0]).toMatchObject({
      systemMessage: { mode: "replace", content: "MATCH SYSTEM PROMPT" },
    })
  })

  it("honors global model and effort options for a non-Match phase", async () => {
    const customModel: ModelInfo = { ...workingModel, id: "custom-model", supportedReasoningEfforts: ["high"] }
    const client = new FakeClient([customModel], [message(validGenerateResponse)])
    const provider = new CopilotGuideProvider({
      selectModel: selectFixtureModel,
      prompts,
      model: "custom-model",
      effort: "high",
      clientFactory: () => client,
    })

    await provider.generate(generateInput)

    expect(client.createSessionCalls[0]).toMatchObject({ model: "custom-model", reasoningEffort: "high" })
  })
})

describe("CopilotGuideProvider goal boundaries", () => {
  it("ranks a single eligible goal entry and repairs an unsupported model workflow", async () => {
    const input = goalGenerateInput()
    const candidate = {
      harness: "codex",
      profiles: ["pstack"],
      workflowId: "review",
      confidence: 1,
      reason: "Matches the approved objective.",
      tradeoff: "Requires a checkout.",
    }
    const client = new FakeClient(
      [workingModel],
      [
        message(JSON.stringify({ candidates: [{ ...candidate, workflowId: "unknown" }] })),
        message(JSON.stringify({ candidates: [candidate] })),
      ],
    )
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })
    const result = await provider.match({
      intent: input.goal.prompt,
      goal: input.goal,
      preferredProfileRefs: ["native:codex/pstack"],
      entries: [{ ...matchEntries[0]!, goalExecution: { controller: "codex-goal", workflowIds: ["review"] } }],
    })
    expect(result.candidates).toHaveLength(1)
    expect(client.session?.prompts).toHaveLength(2)
    expect(sentPayload(client).goal).toEqual({ ...input.goal.draft, minimumScore: 8 })
    expect(sentPayload(client).intent).toBe(input.goal.draft.task)
    expect(sentPayload(client).preferredProfileRefs).toEqual(["native:codex/pstack"])
    expect(client.session?.prompts[0]).not.toContain("LOOP PROTOCOL")
  })

  it("keeps host metadata out of generated results and projects only the protected objective", async () => {
    const input = goalGenerateInput()
    const bodies = validateGuideGenerateResult(JSON.parse(validGenerateResponse))
    const client = new FakeClient(
      [lunaModel],
      [
        message(
          JSON.stringify({
            candidates: bodies.candidates.map((candidate) => ({
              ...candidate,
              goalExecution: { controller: "invented" },
            })),
          }),
        ),
        message(validGenerateResponse),
      ],
    )
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })
    const result = await provider.generate(input)
    expect(result).toEqual(bodies)
    expect(client.session?.prompts).toHaveLength(2)
    expect(sentPayload(client)).toMatchObject({
      goal: { ...input.goal.draft, minimumScore: 8 },
      goalController: "codex-goal",
      approachMaximumLength: 8000,
      fixedFrame: { beforeBody: "Use the trusted review discipline for ", afterBody: "." },
    })
    expect(client.session?.prompts[0]).not.toContain(input.goal.prompt)
  })

  it("sends only a stored approach when refining a long composed candidate", async () => {
    const input = goalGenerateInput("codex-goal", `Inspect this evidence:\n${"finding\n".repeat(2000)}`)
    const body = validateGuideGenerateResult(JSON.parse(validGenerateResponse)).candidates[0]!
    const candidate = composeGuideGoalCandidate(
      resolveGuideGoalExecution(input.goal, input.guide, input.workflowId),
      body,
    )
    expect([...candidate.prompt].length).toBeGreaterThan(8000)
    const client = new FakeClient([workingModel], [message(validRefineResponse)])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })
    await provider.refine({ ...input, candidate, feedback: "Use direct evidence." })
    expect(sentPayload(client).candidate).toEqual(body)
    expect(sentPayload(client).goal).toEqual({ ...input.goal.draft, minimumScore: 8 })
    expect(client.session?.prompts[0]).not.toContain(input.goal.prompt)
  })

  it("repairs a Claude approach that exceeds the remaining condition budget", async () => {
    const input = goalGenerateInput("claude-goal")
    const execution = resolveGuideGoalExecution(input.goal, input.guide, input.workflowId)
    const budget = guideGoalApproachBudget(execution)
    const bodies = validateGuideGenerateResult(JSON.parse(validGenerateResponse))
    const oversized = {
      candidates: bodies.candidates.map((candidate, index) => ({
        ...candidate,
        prompt: `${index}${"x".repeat(budget)}`,
      })),
    }
    const client = new FakeClient([lunaModel], [message(JSON.stringify(oversized)), message(validGenerateResponse)])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })
    expect(await provider.generate(input)).toEqual(bodies)
    expect(sentPayload(client).approachMaximumLength).toBe(budget)
    expect(client.session?.prompts[1]).toContain(`at most ${budget} characters`)
  })

  it("gives Prompt Master bounded bodies and a protected objective without another protocol", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "trellage-goal-prompt-master-test-"))
    try {
      await writeFile(path.join(root, "SKILL.md"), "---\nname: prompt-master\n---\n")
      const input = goalGenerateInput()
      const execution = resolveGuideGoalExecution(input.goal, input.guide, input.workflowId)
      const bodies = validateGuideGenerateResult(JSON.parse(validGenerateResponse))
      const client = new FakeClient([workingModel], [message(validGenerateResponse)])
      const provider = new CopilotGuideProvider({
        selectModel: selectFixtureModel,
        prompts,
        promptMasterSkillDirectory: root,
        clientFactory: () => client,
      })
      await provider.optimize({
        targetTool: "codex",
        profileRef: input.profileRef,
        candidates: bodies.candidates,
        goal: input.goal,
        goalExecution: execution,
      })
      expect(sentPayload(client).candidates).toEqual(bodies.candidates)
      expect(sentPayload(client).goal).toEqual({ ...input.goal.draft, minimumScore: 8 })
      expect(sentPayload(client).goalController).toBe("codex-goal")
      expect(sentPayload(client)).not.toHaveProperty("goalExecution")
      expect(client.session?.prompts[0]).not.toContain(input.goal.prompt)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("CopilotGuideProvider — repair semantics", () => {
  it("sends exactly one repair request when the completed response is schema-invalid, then succeeds", async () => {
    const invalidResponse = message(JSON.stringify({ candidates: [] }))
    const client = new FakeClient([workingModel], [invalidResponse, message(validMatchResponse)])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    const result = await provider.match(matchInput)

    expect(result.candidates).toHaveLength(3)
    expect(client.session?.prompts).toHaveLength(2)
    expect(client.session?.disconnectCalls).toBe(1)
    expect(client.stopCalls).toBe(1)
  })

  it("sends exactly one repair request when the completed response is not valid JSON, then succeeds", async () => {
    const invalidResponse = message("not json at all")
    const client = new FakeClient([workingModel], [invalidResponse, message(validMatchResponse)])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    const result = await provider.match(matchInput)

    expect(result.candidates).toHaveLength(3)
    expect(client.session?.prompts).toHaveLength(2)
  })

  it("fails without a second repair when the repair response is again invalid", async () => {
    const invalidResponse = message(JSON.stringify({ candidates: [] }))
    const client = new FakeClient([workingModel], [invalidResponse, invalidResponse])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    await expect(provider.match(matchInput)).rejects.toThrow(/match result\.candidates/u)
    expect(client.session?.prompts).toHaveLength(2)
    expect(client.session?.disconnectCalls).toBe(1)
    expect(client.stopCalls).toBe(1)
  })

  it("does not attempt a repair when sendAndWait throws (transport failure)", async () => {
    const transportError = new Error("network unreachable")
    const client = new FakeClient([workingModel], [transportError])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    await expect(provider.match(matchInput)).rejects.toThrow("network unreachable")
    expect(client.session?.prompts).toHaveLength(1)
    expect(client.session?.disconnectCalls).toBe(1)
    expect(client.stopCalls).toBe(1)
  })

  it("does not attempt a repair when sendAndWait resolves undefined (timeout/no message)", async () => {
    const client = new FakeClient([workingModel], [undefined])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    await expect(provider.match(matchInput)).rejects.toThrow(GuideModelResponseError)
    expect(client.session?.prompts).toHaveLength(1)
    expect(client.session?.disconnectCalls).toBe(1)
    expect(client.stopCalls).toBe(1)
  })
})

describe("CopilotGuideProvider — model capability rejection", () => {
  it("rejects before creating a session when the configured model is not listed", async () => {
    const client = new FakeClient([], [message(validMatchResponse)])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    await expect(provider.match(matchInput)).rejects.toThrow(GuideModelCapabilityError)
    expect(client.createSessionCalls).toHaveLength(0)
    expect(client.stopCalls).toBe(1)
  })

  it("rejects before creating a session when the model does not support reasoning effort", async () => {
    const noEffortModel: ModelInfo = {
      ...workingModel,
      capabilities: { ...workingModel.capabilities, supports: { vision: false, reasoningEffort: false } },
    }
    const client = new FakeClient([noEffortModel], [message(validMatchResponse)])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    await expect(provider.match(matchInput)).rejects.toThrow(GuideModelCapabilityError)
    expect(client.createSessionCalls).toHaveLength(0)
    expect(client.stopCalls).toBe(1)
  })

  it("rejects before creating a session when the configured effort is unsupported, naming the supported efforts", async () => {
    const lowOnlyModel: ModelInfo = { ...workingModel, supportedReasoningEfforts: ["low"] }
    const client = new FakeClient([lowOnlyModel], [message(validMatchResponse)])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    await expect(provider.match(matchInput)).rejects.toThrow(GuideModelCapabilityError)
    await expect(provider.match(matchInput)).rejects.toThrow(/supports: low/u)
    expect(client.createSessionCalls).toHaveLength(0)
  })
})

describe("CopilotGuideProvider — session/client boundary hardening", () => {
  it("defaults both client and session working directories to a path under os.tmpdir()", async () => {
    let capturedClientOptions: CopilotClientOptions | undefined
    const client = new FakeClient([workingModel], [message(validMatchResponse)])
    const provider = new CopilotGuideProvider({
      selectModel: selectFixtureModel,
      prompts,
      clientFactory: (options) => {
        capturedClientOptions = options
        return client
      },
    })

    await provider.match(matchInput)

    expect(capturedClientOptions?.workingDirectory?.startsWith(os.tmpdir())).toBe(true)
    expect(client.createSessionCalls[0]?.workingDirectory).toBe(capturedClientOptions?.workingDirectory)
  })

  it("honors a configured workingDirectory for both the client and the session", async () => {
    let capturedClientOptions: CopilotClientOptions | undefined
    const client = new FakeClient([workingModel], [message(validMatchResponse)])
    const customDirectory = path.join(os.tmpdir(), "custom-trx-guide-dir")
    const provider = new CopilotGuideProvider({
      selectModel: selectFixtureModel,
      prompts,
      workingDirectory: customDirectory,
      clientFactory: (options) => {
        capturedClientOptions = options
        return client
      },
    })

    await provider.match(matchInput)

    expect(capturedClientOptions?.workingDirectory).toBe(customDirectory)
    expect(client.createSessionCalls[0]?.workingDirectory).toBe(customDirectory)
  })
})

describe("CopilotGuideProvider — cleanup failure handling", () => {
  it("still attempts deleteSession and stop when disconnect throws, and surfaces the cleanup error", async () => {
    const client = new FakeClient([workingModel], [message(validMatchResponse)], {
      disconnect: new Error("disconnect failed"),
    })
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    await expect(provider.match(matchInput)).rejects.toThrow(GuideModelCleanupError)
    expect(client.session?.disconnectCalls).toBe(1)
    expect(client.deleteSessionCalls).toEqual(["fake-session-1"])
    expect(client.stopCalls).toBe(1)
  })

  it("still attempts stop when deleteSession throws, and surfaces the cleanup error", async () => {
    const client = new FakeClient([workingModel], [message(validMatchResponse)], {
      deleteSession: new Error("deleteSession failed"),
    })
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    await expect(provider.match(matchInput)).rejects.toThrow(GuideModelCleanupError)
    expect(client.session?.disconnectCalls).toBe(1)
    expect(client.deleteSessionCalls).toEqual(["fake-session-1"])
    expect(client.stopCalls).toBe(1)
  })

  it("surfaces cleanup errors returned by client.stop", async () => {
    const stopError = new Error("child process did not stop")
    const client = new FakeClient([workingModel], [message(validMatchResponse)], {
      stopResults: [stopError],
    })
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    await expect(provider.match(matchInput)).rejects.toMatchObject({
      name: "GuideModelCleanupError",
      causes: [stopError],
    })
    expect(client.session?.disconnectCalls).toBe(1)
    expect(client.deleteSessionCalls).toEqual(["fake-session-1"])
    expect(client.stopCalls).toBe(1)
  })

  it("attempts every cleanup step even when disconnect, deleteSession, and stop all throw", async () => {
    const client = new FakeClient([workingModel], [message(validMatchResponse)], {
      disconnect: new Error("disconnect failed"),
      deleteSession: new Error("deleteSession failed"),
      stop: new Error("stop failed"),
    })
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    await expect(provider.match(matchInput)).rejects.toThrow(GuideModelCleanupError)
    expect(client.session?.disconnectCalls).toBe(1)
    expect(client.deleteSessionCalls).toEqual(["fake-session-1"])
    expect(client.stopCalls).toBe(1)
  })

  it("does not mask a primary validation error with a cleanup failure", async () => {
    const invalidResponse = message(JSON.stringify({ candidates: [] }))
    const client = new FakeClient([workingModel], [invalidResponse, invalidResponse], {
      disconnect: new Error("disconnect failed"),
      stop: new Error("stop failed"),
    })
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    // The primary schema-validation error must win over any cleanup error.
    await expect(provider.match(matchInput)).rejects.toThrow(/match result\.candidates/u)
    expect(client.session?.disconnectCalls).toBe(1)
    expect(client.deleteSessionCalls).toEqual(["fake-session-1"])
    expect(client.stopCalls).toBe(1)
  })

  it("does not mask a primary transport error with a cleanup failure", async () => {
    const transportError = new Error("network unreachable")
    const client = new FakeClient([workingModel], [transportError], {
      disconnect: new Error("disconnect failed"),
      deleteSession: new Error("deleteSession failed"),
      stop: new Error("stop failed"),
    })
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    await expect(provider.match(matchInput)).rejects.toThrow("network unreachable")
    expect(client.session?.disconnectCalls).toBe(1)
    expect(client.deleteSessionCalls).toEqual(["fake-session-1"])
    expect(client.stopCalls).toBe(1)
  })

  it("succeeds without a cleanup error when every cleanup step succeeds", async () => {
    const client = new FakeClient([workingModel], [message(validMatchResponse)])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    await expect(provider.match(matchInput)).resolves.toMatchObject({ candidates: expect.any(Array) as unknown })
  })
})

describe("CopilotGuideProvider — bounded response parsing", () => {
  it("rejects a completed response exceeding the response size bound without hanging, and still repairs once", async () => {
    const oversized = message("x".repeat(64 * 1024 + 1))
    const client = new FakeClient([workingModel], [oversized, message(validMatchResponse)])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    const result = await provider.match(matchInput)

    expect(result.candidates).toHaveLength(3)
    expect(client.session?.prompts).toHaveLength(2)
  })

  it("fails with GuideModelResponseError when both the first response and the repair are oversized", async () => {
    const oversized = message("x".repeat(64 * 1024 + 1))
    const client = new FakeClient([workingModel], [oversized, oversized])
    const provider = new CopilotGuideProvider({ selectModel: selectFixtureModel, prompts, clientFactory: () => client })

    await expect(provider.match(matchInput)).rejects.toThrow(GuideModelResponseError)
    expect(client.session?.prompts).toHaveLength(2)
  })
})
