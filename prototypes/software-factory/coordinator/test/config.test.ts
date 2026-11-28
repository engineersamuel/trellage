import { posix } from "./posix.ts"
import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { steps } from "../src/steps.ts"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  ConfigStore,
  FactoryConfigSchema,
  defaultsPath,
  loadFactoryConfig,
  missingProfiles,
  pinnedConfig,
  setConfigStore,
  setTomlKey,
  snapshotConfig,
  userConfigPath,
} from "../src/config.ts"

const dir = () => mkdtempSync(path.join(tmpdir(), "sf-config-"))
const stores: ConfigStore[] = []
afterEach(() => stores.splice(0).forEach((s) => s.close()))

test("shipped defaults are valid and match the current code values", () => {
  const c = loadFactoryConfig("/nonexistent/config.toml")
  expect(c.review.rereview_lines).toBe(100)
  expect(c.review.lens_threshold).toBe(0.6)
  expect(c.sdlc.done_below).toBe(0.3)
  expect(c.sdlc.max_fix_rounds).toBe(5)
  expect(c.fanout.max_workers).toBe(4)
  expect(c.models.review).toEqual({ claude: "claude-opus-5.5", gpt: "gpt-6-astra", gemini: "gemini-4-argon" })
  expect(c.accountability).toEqual({
    enabled: true,
    pass_threshold: 0.5,
    extract_max_chars: 15000,
    args_chars: 160,
    max_parallel: 2,
    calibration_min_labels: 20,
    calibration_min_agreement: 0.8,
    worker_usd: {
      default: 5,
      implement: 4,
      verify: 3,
      review: 1.5,
      evaluate: 2.5,
      security: 25,
      research: 10.5,
      finish: 1,
      synthesis: 0.5,
      plan: 1.5,
      debug: 4,
    },
  })
})

test("accountability worker budgets require a default", () => {
  const c = loadFactoryConfig("/nonexistent/config.toml")
  const { default: _, ...workerUsd } = c.accountability.worker_usd
  expect(() =>
    FactoryConfigSchema.make({
      ...c,
      accountability: { ...c.accountability, worker_usd: workerUsd },
    } as never),
  ).toThrow()
  expect(FactoryConfigSchema.make(c)).toEqual(c)
})

test("user file wins key by key; arrays replace", () => {
  const f = path.join(dir(), "config.toml")
  writeFileSync(f, '[review]\nlens_threshold = 0.5\nmin_severity = ["critical"]\n[models.review]\ngpt = "gpt-x"\n')
  const c = loadFactoryConfig(f)
  expect(c.review.lens_threshold).toBe(0.5)
  expect(c.review.max_lenses).toBe(3)
  expect(c.review.min_severity).toEqual(["critical"])
  expect(c.models.review.gpt).toBe("gpt-x")
  expect(c.models.review.claude).toBe("claude-opus-5.5")
})

test("invalid user files are rejected with the file name", () => {
  const f = path.join(dir(), "config.toml")
  for (const bad of [
    "[review\n",
    "[review]\nlens_threshold = 2\n",
    "[review]\nlens_treshold = 0.5\n",
    '[models]\nworker = ""\n',
    "[sdlc]\nmax_fix_rounds = 1.5\n",
  ]) {
    writeFileSync(f, bad)
    expect(() => loadFactoryConfig(f)).toThrow(f)
  }
})

test("store keeps the last good config on an invalid edit and recovers", () => {
  const f = path.join(dir(), "config.toml")
  writeFileSync(f, "[fanout]\nmax_workers = 2\n")
  const s = new ConfigStore(f)
  stores.push(s)
  expect(s.current.fanout.max_workers).toBe(2)
  writeFileSync(f, "[fanout]\nmax_workers = 0\n")
  expect(s.reload()).toBe(false)
  expect(s.current.fanout.max_workers).toBe(2)
  expect(s.error).toContain(f)
  writeFileSync(f, "[fanout]\nmax_workers = 3\n")
  expect(s.reload()).toBe(true)
  expect(s.current.fanout.max_workers).toBe(3)
  expect(s.error).toBeNull()
})

test("a bad user file at start falls back to the defaults and reports the error", () => {
  const f = path.join(dir(), "config.toml")
  writeFileSync(f, "nope = 1\n")
  const s = new ConfigStore(f)
  stores.push(s)
  expect(s.current.fanout.max_workers).toBe(4)
  expect(s.error).toContain("nope")
})

test("watch reloads after an atomic replace", async () => {
  const d = dir()
  const f = path.join(d, "config.toml")
  writeFileSync(f, "[fanout]\nmax_workers = 2\n")
  const s = new ConfigStore(f)
  stores.push(s)
  const changed = new Promise<ConfigStore>((resolve) =>
    s.watch((x) => x.current.fanout.max_workers === 7 && resolve(x), 20),
  )
  // macOS file events can miss a change made right after the watch starts: replace the file until one lands.
  for (let i = 0; i < 20 && s.current.fanout.max_workers !== 7; i++) {
    writeFileSync(path.join(d, "tmp"), "[fanout]\nmax_workers = 7\n")
    renameSync(path.join(d, "tmp"), f)
    await Bun.sleep(100)
  }
  expect((await changed).current.fanout.max_workers).toBe(7)
})

test("user path follows SF_CONFIG, then XDG_CONFIG_HOME, then HOME", () => {
  expect(userConfigPath({ SF_CONFIG: "/x/c.toml" })).toBe("/x/c.toml")
  expect(posix(userConfigPath({ XDG_CONFIG_HOME: "/x" }))).toBe("/x/trellage/factory/config.toml")
  expect(posix(userConfigPath({ HOME: "/h" }))).toBe("/h/.config/trellage/factory/config.toml")
})

test("a gate threshold is config; a gate question, lens or step is a prompt file the user can add or replace", async () => {
  const f = path.join(dir(), "config.toml")
  writeFileSync(f, "[gates]\ndocs = 0.9\n")
  const c = loadFactoryConfig(f)
  const prompts = path.join(path.dirname(process.env.SF_CONFIG!), "prompts")
  mkdirSync(path.join(prompts, "lenses"), { recursive: true })
  mkdirSync(path.join(prompts, "gates"), { recursive: true })
  mkdirSync(path.join(prompts, "steps"), { recursive: true })
  writeFileSync(path.join(prompts, "lenses", "security-ux.md"), "+++\norder = 9\n+++\nconfusing security prompts\n")
  writeFileSync(path.join(prompts, "gates", "docs.md"), "Docs?\n")
  writeFileSync(
    path.join(prompts, "steps", "plan.md"),
    '+++\nbest_for = ["x"]\navoid_for = ["y"]\nskills = []\n+++\nPlan it.\n',
  )
  try {
    const { lenses } = await import("../src/review.ts")
    const { gateDefs } = await import("../src/sdlc.ts")
    const { stepById } = await import("../src/steps.ts")
    expect(lenses().map((l) => l.id)).toEqual([
      "correctness",
      "tests",
      "design",
      "performance",
      "operability",
      "security-ux",
    ])
    expect(gateDefs(c).find((g) => g.id === "docs")).toEqual({
      id: "docs",
      phase: "diff",
      threshold: 0.9,
      question: "Docs?",
    })
    expect(stepById("plan")).toMatchObject({ description: "Plan it.", bestFor: ["x"], avoidFor: ["y"] })
    expect(stepById("implement").skills).toEqual(["ub-mode"])
  } finally {
    rmSync(prompts, { recursive: true, force: true })
  }
})

test("catalog text in config.toml is refused: it belongs in a prompt file", () => {
  const f = path.join(dir(), "config.toml")
  writeFileSync(f, '[steps.plan]\ndescription = "Plan it."\n')
  expect(() => loadFactoryConfig(f)).toThrow(f)
})

test("a step whose trx profile does not exist is refused; presets and declared profiles pass", () => {
  const d = dir()
  const env = { HOME: d, TRELLAGE_CONFIG: path.join(d, "trellage.toml") }
  writeFileSync(env.TRELLAGE_CONFIG, '[native.profiles.mine]\nlabel = "x"\nharnesses = ["claude"]\n')
  for (const s of steps()) expect(missingProfiles(s.id, s.harness, env)).toEqual([])
  expect(missingProfiles("council", { kind: "claude", profiles: ["mine", "nope"] }, env)).toEqual([
    `step council: profile 'nope' is not a claude profile; add [native.profiles.nope] to ${env.TRELLAGE_CONFIG}`,
  ])
  expect(missingProfiles("council", { kind: "pi", profiles: ["mine"] }, env)).toHaveLength(1)
  writeFileSync(env.TRELLAGE_CONFIG, "[native\n")
  expect(missingProfiles("council", { kind: "claude", profiles: ["nope"] }, env)).toEqual([])
})

test("a pre-change run snapshot on disk keeps its values and gets empty defaults for new fields", () => {
  const root = dir()
  const current = JSON.parse(JSON.stringify(loadFactoryConfig("/nonexistent/config.toml")))
  delete current.models.security
  delete current.routing.implement_model
  delete current.routing.implement_small_model
  delete current.todo
  current.sdlc.max_fix_rounds = 41
  mkdirSync(path.join(root, "config-snapshots"), { recursive: true })
  writeFileSync(path.join(root, "config-snapshots", "old0000000001.json"), JSON.stringify(current))
  const pinned = pinnedConfig(root, "old0000000001")
  expect(pinned.sdlc.max_fix_rounds).toBe(41)
  expect(pinned.models.security).toBe("")
  expect(pinned.routing.implement_model).toBe("")
  expect(pinned.routing.implement_small_model).toBe("")
  expect(pinned.todo).toEqual({ enabled: true, tag: "factory" })
  expect(pinned.routing.small_threshold).toBe(current.routing.small_threshold)
})

test("a run keeps its pinned config after the config changes", () => {
  const root = dir()
  const f = path.join(root, "config.toml")
  writeFileSync(f, "[sdlc]\nmax_fix_rounds = 2\n")
  const s = new ConfigStore(f)
  stores.push(s)
  setConfigStore(s)
  const id = snapshotConfig(root)
  writeFileSync(f, "[sdlc]\nmax_fix_rounds = 9\n")
  s.reload()
  expect(pinnedConfig(root, id).sdlc.max_fix_rounds).toBe(2)
  expect(pinnedConfig(root, undefined).sdlc.max_fix_rounds).toBe(9)
  expect(snapshotConfig(root, pinnedConfig(root, id))).toBe(id)
})

test("setTomlKey keeps comments and order, adds missing keys and tables, refuses forms it cannot edit", () => {
  const text = "# mine\n[review]\n# keep this\nlens_threshold = 0.5 # old\nmax_lenses = 2\n\n[sdlc]\ndone_below = 0.2\n"
  expect(setTomlKey(text, "review.lens_threshold", 0.4)).toBe(
    "# mine\n[review]\n# keep this\nlens_threshold = 0.4\nmax_lenses = 2\n\n[sdlc]\ndone_below = 0.2\n",
  )
  expect(setTomlKey(text, "review.max_rounds", 3)).toContain("max_lenses = 2\nmax_rounds = 3\n\n[sdlc]")
  expect(setTomlKey(text, "models.review.gpt", "gpt-x")).toEndWith('[models.review]\ngpt = "gpt-x"\n')
  expect(setTomlKey("", "fanout.max_workers", 2)).toBe("[fanout]\nmax_workers = 2\n")
  expect(setTomlKey(text, "review.min_severity", ["high"])).toContain('min_severity = ["high"]')
  expect(() => setTomlKey("review = { lens_threshold = 0.5 }\n", "review.lens_threshold", 0.4)).toThrow(
    "cannot safely edit",
  )
})

test("values report default, file and override sources; overrides persist, validate and promote", () => {
  const d = dir()
  const f = path.join(d, "config.toml")
  const o = path.join(d, "overrides.json")
  writeFileSync(f, "# my settings\n[sdlc]\ndone_below = 0.2\n")
  const s = new ConfigStore(f, undefined, o)
  stores.push(s)
  const src = (k: string) => s.values().find((v) => v.key === k)
  expect(src("sdlc.done_below")).toEqual({ key: "sdlc.done_below", value: 0.2, source: "file", reload: "run" })
  expect(src("fanout.max_workers")).toMatchObject({ reload: "live" })
  expect(src("review.lens_threshold")).toMatchObject({ source: "default", reload: "run" })
  expect(s.values().some((v) => v.key.startsWith("steps."))).toBe(false)

  s.setOverride("review.lens_threshold", 0.45)
  expect(src("review.lens_threshold")).toMatchObject({ value: 0.45, source: "override" })
  expect(() => s.setOverride("review.lens_threshold", 3)).toThrow()
  expect(() => s.setOverride("nope.key", 1)).toThrow("unknown config key")
  expect(s.current.review.lens_threshold).toBe(0.45)

  const again = new ConfigStore(f, undefined, o)
  stores.push(again)
  expect(again.current.review.lens_threshold).toBe(0.45)

  s.promote("review.lens_threshold")
  expect(readFileSync(f, "utf8")).toBe("# my settings\n[sdlc]\ndone_below = 0.2\n\n[review]\nlens_threshold = 0.45\n")
  expect(src("review.lens_threshold")).toMatchObject({ value: 0.45, source: "file" })
  s.setOverride("sdlc.done_below", null)
  expect(src("sdlc.done_below")).toMatchObject({ value: 0.2, source: "file" })
})

test("implement routing and the security audit model parse from TOML and default to empty", () => {
  const f = path.join(dir(), "config.toml")
  writeFileSync(
    f,
    '[routing]\nimplement_model = "impl-x"\nimplement_small_model = "impl-small-x"\n[models]\nsecurity = "sec-x"\n',
  )
  const c = loadFactoryConfig(f)
  expect([c.routing.implement_model, c.routing.implement_small_model, c.models.security]).toEqual([
    "impl-x",
    "impl-small-x",
    "sec-x",
  ])
  const shipped = loadFactoryConfig("/nonexistent/config.toml")
  expect([shipped.routing.implement_model, shipped.routing.implement_small_model, shipped.models.security]).toEqual([
    "",
    "",
    "",
  ])
  const text = readFileSync(defaultsPath, "utf8")
  for (const line of ['implement_model = ""', 'implement_small_model = ""', 'security = ""']) {
    expect(text).toContain(line)
  }
})
