import { afterEach, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { changedSources, runAntiSlop, sourceSnapshot } from "./anti-slop.ts"

const dirs: string[] = []

const savedEnv = { ...process.env }

afterEach(() => {
  process.env = { ...savedEnv }

  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "user.name=Lint Fixture",
      "-c",
      "user.email=lint@example.invalid",
      ...args,
    ],
    { encoding: "utf8" },
  )

const repo = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), "anti-slop-"))

  dirs.push(dir)
  git(dir, "init", "-q", "-b", "main")
  writeFileSync(path.join(dir, "README.md"), "# Fixture\n")
  git(dir, "add", ".")
  git(dir, "commit", "-qm", "initial")

  return dir
}

test("free lint rejects an untracked cast and does not call Jev even with credentials", async () => {
  const dir = repo()

  process.env.TYPESAFE_API_KEY = "fixture-not-a-real-key"
  process.env.TYPESAFE_BASE_URL = "http://127.0.0.1:1"
  writeFileSync(path.join(dir, "new file.ts"), "export const value = {} as Record<string, string>\n")
  await expect(runAntiSlop(dir)).rejects.toThrow("require-safety-comment-for-type-assertion")
  writeFileSync(path.join(dir, "new file.ts"), "export const value = 1\n")
  await runAntiSlop(dir)
})

test("changed-lines lint leaves old violations alone but detects newly committed code", async () => {
  const dir = repo()

  writeFileSync(path.join(dir, "old.ts"), "export const old = {} as Record<string, string>\n")
  git(dir, "add", ".")
  git(dir, "commit", "-qm", "old code")

  const before = sourceSnapshot(dir)

  writeFileSync(path.join(dir, "old.ts"), "export const old = {} as Record<string, string>\n\nexport const added = 1\n")
  git(dir, "add", ".")
  git(dir, "commit", "-qm", "add export")
  expect(changedSources(before, sourceSnapshot(dir))).toEqual(["old.ts"])
  await runAntiSlop(dir, { base: before.base })
})

test("Git hook environment cannot redirect lint or expand changed-line scope", async () => {
  const dir = repo()
  const foreign = repo()

  mkdirSync(path.join(dir, "src"))
  writeFileSync(path.join(dir, "src/old.ts"), "export const old = {} as Record<string, string>\n")
  git(dir, "add", ".")
  git(dir, "commit", "-qm", "old code")
  writeFileSync(path.join(dir, "src/new.ts"), "export const added = {} as Record<string, string>\n")
  process.env.GIT_DIR = path.join(foreign, ".git")
  process.env.GIT_WORK_TREE = foreign
  process.env.GIT_INDEX_FILE = path.join(foreign, ".git/index")
  await expect(runAntiSlop(dir)).rejects.toThrow("require-safety-comment-for-type-assertion")
  writeFileSync(path.join(dir, "src/new.ts"), "export const added = 1\n")
  writeFileSync(
    path.join(dir, "src/old.ts"),
    "export const old = {} as Record<string, string>\n\nexport const added = 1\n",
  )
  process.env.GIT_DIR = ".git"
  process.env.GIT_WORK_TREE = "."
  process.env.GIT_INDEX_FILE = ".git/index"
  await runAntiSlop(dir)
})

test("Factory baselines include branch changes made before a coordinator restart", () => {
  const dir = repo()

  git(dir, "checkout", "-qb", "factory/test")
  writeFileSync(path.join(dir, "code.ts"), "export const value = 1\n")
  git(dir, "add", ".")
  git(dir, "commit", "-qm", "worker code")

  const baseline = sourceSnapshot(dir, true)

  writeFileSync(path.join(dir, "pending.ts"), "export const pending = 1\n")

  const restarted = sourceSnapshot(dir, true)

  expect(changedSources(baseline, sourceSnapshot(dir)).sort()).toEqual(["code.ts", "pending.ts"])
  expect(changedSources(restarted, sourceSnapshot(dir)).sort()).toEqual(["code.ts", "pending.ts"])
})

test("non-Git and new Git workspaces lint new code without requiring a first commit", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "anti-slop-new-"))

  dirs.push(dir)
  writeFileSync(path.join(dir, "code.ts"), "export const value = {} as Record<string, string>\n")
  expect(changedSources(sourceSnapshot(dir, true), sourceSnapshot(dir))).toEqual(["code.ts"])
  await expect(runAntiSlop(dir)).rejects.toThrow("require-safety-comment-for-type-assertion")
  git(dir, "init", "-q")
  await expect(runAntiSlop(dir)).rejects.toThrow("require-safety-comment-for-type-assertion")
})

test("staged lint reads staged bytes, not a clean unstaged replacement", async () => {
  const dir = repo()

  writeFileSync(path.join(dir, "staged.ts"), "export const value = {} as Record<string, string>\n")
  git(dir, "add", ".")

  const snapshot = mkdtempSync(path.join(tmpdir(), "anti-slop-index-"))

  dirs.push(snapshot)
  writeFileSync(path.join(snapshot, "staged.ts"), git(dir, "show", ":staged.ts"))
  writeFileSync(path.join(dir, "staged.ts"), "export const value = 1\n")
  await expect(
    runAntiSlop(snapshot, {
      files: ["staged.ts"],
      gitDir: git(dir, "rev-parse", "--absolute-git-dir").trim(),
    }),
  ).rejects.toThrow("require-safety-comment-for-type-assertion")
})

test("docs-only work does not require credentials, but paid code lint fails without a key", async () => {
  const dir = repo()

  process.env.TYPESAFE_API_KEY = ""
  process.env.TYPESAFE_AI_API_KEY = ""
  process.env.HOME = dir
  process.env.XDG_CONFIG_HOME = path.join(dir, "config")
  writeFileSync(path.join(dir, "notes.md"), "# Notes\n")
  await expect(runAntiSlop(dir, { jev: true })).resolves.toContain("no changed")
  writeFileSync(path.join(dir, "code.ts"), "export const value = 1\n")
  await expect(runAntiSlop(dir, { jev: true })).rejects.toThrow("no TYPESAFE_API_KEY")
})

test("Effect rules do not leak into plain packages in a mixed workspace", async () => {
  const dir = repo()
  const plain = path.join(dir, "plain")

  mkdirSync(plain)
  writeFileSync(path.join(dir, "package.json"), '{"dependencies":{"effect":"4.1.2"}}\n')
  writeFileSync(path.join(dir, "effect.ts"), "export const value = 1\n")
  writeFileSync(path.join(plain, "package.json"), '{"name":"plain"}\n')
  writeFileSync(path.join(plain, "tag.ts"), 'export type Tag = { readonly _tag: "plain" }\n')
  await runAntiSlop(dir)
})

test("paid lint batches real Jev questions, reports findings and fails on request errors", async () => {
  const dir = repo()
  const control = path.join(dir, "control.json")
  const requests = path.join(dir, "requests.jsonl")

  process.env.CI = "true"
  process.env.GITHUB_ACTIONS = "true"
  process.env.TYPESAFE_API_KEY = "fixture-not-a-real-key"
  process.env.TYPESAFE_BASE_URL = "http://anti-slop.test"
  process.env.ANTI_SLOP_TEST_CONTROL = control
  process.env.ANTI_SLOP_TEST_REQUESTS = requests
  process.env.NODE_OPTIONS =
    `${process.env.NODE_OPTIONS ?? ""} --import=${new URL("../tests/fixtures/anti-slop-model.mjs", import.meta.url).href}`.trim()
  delete process.env.TYPESAFE_AI_BASE_URL
  writeFileSync(control, "{}")
  writeFileSync(path.join(dir, "code.ts"), "export const value = 1\n")

  const findings = await runAntiSlop(dir, { jev: true })

  expect(findings).toContain("anti-slop-jev(")
  expect(findings).toMatch(/Found [1-9]\d* warnings? and 0 errors\./)
  expect(readFileSync(requests, "utf8").trim().split("\n")).toHaveLength(1)
  writeFileSync(control, JSON.stringify({ onlySwitches: true, location: "L3" }))

  const old = "export const first = 1\n\nexport const legacy = 2\n"

  writeFileSync(path.join(dir, "code.ts"), old)
  git(dir, "add", "code.ts")
  git(dir, "commit", "-qm", "old code")
  writeFileSync(path.join(dir, "code.ts"), `${old}\nexport const added = 3\n`)
  await expect(runAntiSlop(dir, { jev: true })).resolves.not.toContain("repeated-switches")
  writeFileSync(path.join(dir, "code.ts"), `${old.replace("legacy = 2", "legacy = 20")}\nexport const added = 3\n`)
  await expect(runAntiSlop(dir, { jev: true })).resolves.toContain("repeated-switches")
  writeFileSync(control, "{}")
  writeFileSync(path.join(dir, "package.json"), '{"dependencies":{"effect":"4.1.2"}}\n')
  writeFileSync(path.join(dir, "code.ts"), "export const value = 3\n")
  await expect(runAntiSlop(dir, { jev: true })).rejects.toThrow("anti-slop-jev(")
  writeFileSync(control, '{"reject":true}')
  writeFileSync(path.join(dir, "code.ts"), "export const value = 2\n")
  await expect(runAntiSlop(dir, { jev: true })).rejects.toThrow("401")
}, 30_000)
