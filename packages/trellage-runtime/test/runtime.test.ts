import { stripVTControlCharacters } from "node:util"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import * as fsPromises from "node:fs/promises"
import { bunArguments, bunExecutable, sourceEnvironment, sourceWorkspaceRoot } from "../src/index.ts"
import {
  copySources,
  DependencyScope,
  requireOwnedWorkspace,
  requireReplaceableOwnedWorkspace,
  requireReady,
  requireReadyAsync,
  sourceFingerprint,
  sourceFingerprintAsync,
  validateOwnedTree,
  validateOwnedTreeAsync,
  writeReadiness,
} from "../src/workspace.ts"
import { runtimeTreeHash, socketIsListening } from "../src/native-tools.ts"
import { packageSources } from "../src/source-package.ts"

// unix(...) tests cover the Unix shell router, owned installer, or POSIX signals; Windows launches through trx.cmd.
const unix = test.skipIf(process.platform === "win32")

const fixtures: string[] = []
const workspaceCli = path.join(sourceWorkspaceRoot(), "packages/trellage-runtime/src/workspace-cli.ts")

function fixture(): string {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "trellage-source-test.")))
  fixtures.push(directory)
  return directory
}

function write(root: string, relative: string, value: string): void {
  const destination = path.join(root, relative)
  mkdirSync(path.dirname(destination), { recursive: true })
  writeFileSync(destination, value)
}

test("source archive preserves locked workspace and assets without registry workspace dependencies", () => {
  const { root } = sourceFixture()
  const sourceManifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))
  sourceManifest.workspaces.push("tools/oxlint/oxlint-plugin-jev")
  write(root, "package.json", JSON.stringify(sourceManifest))
  write(root, "README.md", "Source fixture")
  write(root, "LICENSE", "MIT")
  write(root, ".agents/rules.md", "canonical rules")
  write(root, "packages/application/dist/ignored.js", "generated")
  write(root, "tools/oxlint/oxlint-plugin-jev/dist/index.mjs", 'export const upstream = "jev"\n')
  write(
    root,
    "tools/oxlint/oxlint-plugin-jev/package.json",
    JSON.stringify({ name: "oxlint-plugin-jev", version: "0.1.3" }),
  )

  const locked = spawnSync(bunExecutable(), ["--no-env-file", "install", "--lockfile-only"], {
    cwd: root,
    encoding: "utf8",
  })

  expect(locked.status, locked.stderr).toBe(0)

  const prepared = run("prepare", root)

  expect(prepared.status, prepared.stderr).toBe(0)
  const fingerprint = sourceFingerprint(root)
  write(root, "scripts/__pycache__/helper.cpython-314.pyc", "generated Python bytecode")
  expect(sourceFingerprint(root)).toBe(fingerprint)
  expect(() => requireReady(root)).not.toThrow()
  const destination = path.join(fixture(), "source.tgz")
  const manifest = readFileSync(path.join(root, "package.json"), "utf8")
  packageSources(root, destination)
  expect(() => packageSources(root, destination)).toThrow()
  const extracted = fixture()
  const unpack = spawnSync("tar", ["-xzf", "-"], { cwd: extracted, input: readFileSync(destination) })
  expect(unpack.status).toBe(0)
  const packaged = path.join(extracted, "package")
  expect(readFileSync(path.join(packaged, "package.source.json"), "utf8")).toBe(manifest)
  const published = JSON.parse(readFileSync(path.join(packaged, "package.json"), "utf8"))
  expect(published.dependencies).toBeUndefined()
  expect(published.workspaces).toBeUndefined()
  expect(published.scripts.postinstall).toBe("bash scripts/install-source-runtime.sh --package")
  expect(readFileSync(path.join(packaged, ".agents/rules.md"), "utf8")).toBe("canonical rules")
  expect(existsSync(path.join(packaged, "packages/application/dist"))).toBe(false)
  expect(readFileSync(path.join(packaged, "tools/oxlint/oxlint-plugin-jev/dist/index.mjs"), "utf8")).toBe(
    'export const upstream = "jev"\n',
  )
  expect(existsSync(path.join(packaged, "scripts/__pycache__"))).toBe(false)
  expect(sourceFingerprint(packaged)).toBe(sourceFingerprint(root))
})

unix("ignores generated native profile state while retaining source link safety", () => {
  const { root, destination } = sourceFixture(true)
  write(root, "README.md", "Source fixture")
  write(root, "LICENSE", "MIT")
  const generated = path.join(root, "prototypes/trellage-copilot-profiles")
  write(generated, "cache/metadata.json", "cache")
  write(generated, "mise-config/config.toml", "config")
  write(generated, "rust-prefix/bin/tool", "tool")
  write(generated, "installed-version", "0.86.0\n")
  write(generated, "runtime-identity.json", "{}\n")
  write(generated, ".installed-version.temporary", "temporary")
  write(generated, ".rust-prefix-backup.temporary/marker", "temporary")
  write(generated, ".runtime-identity.temporary", "temporary")
  mkdirSync(path.join(generated, "mise/installs/github-example-tool/0.86.0"), { recursive: true })
  symlinkSync("./0.86.0", path.join(generated, "mise/installs/github-example-tool/0"))

  const fingerprint = sourceFingerprint(root)
  const prepared = run("prepare", root)
  expect(prepared.status, prepared.stderr).toBe(0)
  expect(() => requireReady(root)).not.toThrow()
  write(generated, "cache/metadata.json", "changed cache")
  expect(sourceFingerprint(root)).toBe(fingerprint)
  expect(() => requireReady(root)).not.toThrow()
  const launched = spawnSync(
    "/bin/bash",
    [path.join(root, "scripts/run-source.sh"), path.join(root, "packages/application/src/cli.ts")],
    { cwd: root, encoding: "utf8", env: { ...process.env, TRELLAGE_BUN_EXECUTABLE: bunExecutable() } },
  )
  expect(launched.status, launched.stderr).toBe(0)
  expect(JSON.parse(launched.stdout)).toMatchObject({ value: "source" })

  packageSources(root, destination)
  const extracted = fixture()
  expect(spawnSync("tar", ["-xzf", "-"], { cwd: extracted, input: readFileSync(destination) }).status).toBe(0)
  const packaged = path.join(extracted, "package")
  expect(existsSync(path.join(packaged, "prototypes/trellage-copilot-profiles/mise"))).toBe(false)
  expect(existsSync(path.join(packaged, "prototypes/trellage-copilot-profiles/cache"))).toBe(false)

  write(root, "prototypes/example/mise/installs/version.txt", "source")
  const included = sourceFingerprint(root)
  expect(included).not.toBe(fingerprint)
  symlinkSync("version.txt", path.join(root, "prototypes/example/mise/installs/link"))
  expect(() => sourceFingerprint(root)).toThrow("source workspace contains a symlink")
})

test("installed readiness tolerates only a safe empty preparation guard", () => {
  const { root, destination } = sourceFixture()
  const installed = run("install", root, destination)
  expect(installed.status, installed.stderr).toBe(0)
  const guard = path.join(destination, ".trellage-prepare.lock")
  mkdirSync(guard, { mode: 0o700 })
  expect(() => requireReady(destination)).not.toThrow()
  writeFileSync(path.join(guard, "unexpected"), "unrelated data")
  expect(() => requireReady(destination)).toThrow("preparation lock must be empty")
  rmSync(guard, { recursive: true })
  symlinkSync(root, guard)
  expect(() => requireReady(destination)).toThrow("unsafe directory")
  unlinkSync(guard)
  expect(() => requireOwnedWorkspace(destination)).not.toThrow()
})

test("readiness survives a preparation guard released after directory enumeration", async () => {
  const { root } = sourceFixture()
  expect(run("prepare", root).status).toBe(0)
  const guard = path.join(root, ".trellage-prepare.lock")
  mkdirSync(guard, { mode: 0o700 })
  const readdir = fsPromises.readdir
  const enumerate = spyOn(fsPromises, "readdir").mockImplementation(async (...args) => {
    const names = await Reflect.apply(readdir, fsPromises, args)
    if (args[0] === root && existsSync(guard)) rmSync(guard, { recursive: true })
    return names
  })
  try {
    await expect(requireReadyAsync(root)).resolves.toBeUndefined()
  } finally {
    enumerate.mockRestore()
  }
})

function hostileBunEnvironment(cwd: string): NodeJS.ProcessEnv {
  const preload = path.join(cwd, "must-not-load.ts")
  const configuration = `preload = [${JSON.stringify(preload)}]\n`
  write(cwd, ".env", "SOURCE_TEST_ENV=wrong\n")
  writeFileSync(preload, 'throw new Error("foreign preload");')
  for (const relative of ["bunfig.toml", "home/.bunfig.toml", "config/.bunfig.toml", "config/bunfig.toml"]) {
    write(cwd, relative, configuration)
  }
  return {
    ...process.env,
    HOME: path.join(cwd, "home"),
    XDG_CONFIG_HOME: path.join(cwd, "config"),
    SOURCE_TEST_ENV: undefined,
  }
}

unix("source copies preserve sibling files and executable modes without sharing mutable state", () => {
  const { root } = sourceFixture()
  write(root, "scripts/nested/first.sh", "#!/bin/sh\necho first\n")
  write(root, "scripts/nested/second.txt", "second")
  chmodSync(path.join(root, "scripts/nested/first.sh"), 0o755)
  const first = fixture()
  const second = fixture()
  copySources(root, first)
  copySources(root, second)
  expect(readFileSync(path.join(first, "scripts/nested/second.txt"), "utf8")).toBe("second")
  expect(statSync(path.join(first, "scripts/nested/first.sh")).mode & 0o777).toBe(0o755)
  expect(sourceFingerprint(first)).toBe(sourceFingerprint(root))
  write(first, "scripts/nested/second.txt", "changed")
  expect(readFileSync(path.join(second, "scripts/nested/second.txt"), "utf8")).toBe("second")
  expect(readFileSync(path.join(root, "scripts/nested/second.txt"), "utf8")).toBe("second")
  expect(() => copySources(root, first)).toThrow("source stage must be empty")
  symlinkSync(path.join(root, "scripts/nested/second.txt"), path.join(root, "scripts/linked"))
  expect(() => copySources(root, fixture())).toThrow("source workspace contains a symlink")
})

test("native profile state is excluded from source fingerprints and staging", async () => {
  const { root } = sourceFixture()
  const profile = "prototypes/trellage-copilot-profiles"
  write(root, `${profile}/bin/cpx`, "#!/bin/sh\n")
  const fingerprint = sourceFingerprint(root)
  const prepared = run("prepare", root)
  expect(prepared.status, prepared.stderr).toBe(0)
  for (const directory of ["cache", "mise", "mise-config", "rust-prefix"]) {
    write(root, `${profile}/${directory}/generated`, "local runtime state")
    symlinkSync(fixture(), path.join(root, profile, directory, "0"))
  }
  for (const name of ["installed-version", "runtime-identity.json", "version"]) {
    write(root, `${profile}/${name}`, "local runtime state")
  }
  expect(sourceFingerprint(root)).toBe(fingerprint)
  expect(await sourceFingerprintAsync(root)).toBe(fingerprint)
  await requireReadyAsync(root)
  const staged = fixture()
  copySources(root, staged)
  expect(readdirSync(path.join(staged, profile))).toEqual(["bin"])
  expect(sourceFingerprint(staged)).toBe(fingerprint)
  write(root, `${profile}/bin/cpx`, "#!/bin/sh\nexit 1\n")
  expect(sourceFingerprint(root)).not.toBe(fingerprint)
  symlinkSync(fixture(), path.join(root, profile, "bin", "mise"))
  expect(() => sourceFingerprint(root)).toThrow("source workspace contains a symlink")
  await expect(sourceFingerprintAsync(root)).rejects.toThrow("source workspace contains a symlink")
})

unix("source execution automatically prepares safe workspace drift", () => {
  const { root } = sourceFixture(true)
  expect(run("prepare", root).status).toBe(0)
  write(root, "packages/library/src/index.ts", 'export const value: string = "changed";')
  expect(() => requireReady(root)).toThrow("stale")

  const launched = spawnSync(
    "/bin/bash",
    [path.join(root, "scripts/run-source.sh"), path.join(root, "packages/application/src/cli.ts")],
    { cwd: root, encoding: "utf8", env: { ...process.env, TRELLAGE_BUN_EXECUTABLE: bunExecutable() } },
  )

  expect(launched.status, launched.stderr).toBe(0)
  expect(launched.stderr).toContain("preparing worktree dependencies automatically")
  expect(JSON.parse(launched.stdout)).toMatchObject({ value: "changed" })
  expect(() => requireReady(root)).not.toThrow()
})

unix("installed source execution heals a removed or previously pinned readiness record", () => {
  const { root, destination, home } = sourceFixture(true)
  expect(run("install", root, destination, { HOME: home }).status).toBe(0)
  const runner = path.join(destination, "scripts/run-source.sh")
  const entrypoint = path.join(destination, "packages/application/src/cli.ts")
  const environment = { ...process.env, HOME: home, TRELLAGE_BUN_EXECUTABLE: bunExecutable() }
  const readiness = path.join(destination, ".trellage-source-ready.json")

  rmSync(readiness)
  const restored = spawnSync("/bin/bash", [runner, entrypoint], {
    cwd: destination,
    encoding: "utf8",
    env: environment,
  })

  expect(restored.status, restored.stderr).toBe(0)
  expect(restored.stderr).toContain("preparing worktree dependencies automatically")
  expect(() => requireReady(destination)).not.toThrow()

  const recorded: Record<string, unknown> = JSON.parse(readFileSync(readiness, "utf8"))
  writeFileSync(readiness, `${JSON.stringify({ ...recorded, bun: "previous-version" })}\n`)
  const repinned = spawnSync("/bin/bash", [runner, entrypoint], {
    cwd: destination,
    encoding: "utf8",
    env: environment,
  })

  expect(repinned.status, repinned.stderr).toBe(0)
  expect(repinned.stderr).toContain("preparing worktree dependencies automatically")
  expect(() => requireReady(destination)).not.toThrow()
})

unix("installed source execution heals inventory drift without accepting source or top-level changes", () => {
  const { root, destination, home } = sourceFixture(true)
  expect(run("install", root, destination, { HOME: home }).status).toBe(0)
  const runner = path.join(destination, "scripts/run-source.sh")
  const entrypoint = path.join(destination, "packages/application/src/cli.ts")
  const environment = { ...process.env, HOME: home, TRELLAGE_BUN_EXECUTABLE: bunExecutable() }
  write(destination, "node_modules/inventory-drift", "managed drift")

  const healed = spawnSync("/bin/bash", [runner, entrypoint], {
    cwd: destination,
    encoding: "utf8",
    env: environment,
  })

  expect(healed.status, healed.stderr).toBe(0)
  expect(healed.stderr).toContain("preparing worktree dependencies automatically")
  expect(() => requireReady(destination)).not.toThrow()

  const source = path.join(destination, "packages/library/src/index.ts")
  writeFileSync(source, 'export const value = "changed";')
  const changedSource = spawnSync("/bin/bash", [runner, entrypoint], {
    cwd: destination,
    encoding: "utf8",
    env: environment,
  })
  expect(changedSource.status).toBe(1)
  expect(changedSource.stderr).toContain("source runtime is stale")

  cpSync(path.join(root, "packages/library/src/index.ts"), source)
  write(destination, "unrelated", "keep")
  const unrelated = spawnSync("/bin/bash", [runner, entrypoint], {
    cwd: destination,
    encoding: "utf8",
    env: environment,
  })
  expect(unrelated.status).toBe(1)
  expect(unrelated.stderr).toContain("refusing unrelated source runtime path")
})

test("upgrades an owned legacy skills.json snapshot without accepting changed legacy policy", () => {
  const { root, destination, home } = sourceFixture(true)
  expect(run("install", root, destination, { HOME: home }).status).toBe(0)
  rmSync(path.join(destination, "config.example.toml"))
  write(destination, "skills.json", "{}")
  writeReadiness(destination)
  expect(run("validate-replaceable-owned", destination).status).toBe(0)

  write(destination, "skills.json", '{"changed":true}')
  expect(run("validate-replaceable-owned", destination).status).toBe(1)
  write(destination, "skills.json", "{}")
  const upgraded = run("install", root, destination, { HOME: home })
  expect(upgraded.status, upgraded.stderr).toBe(0)
  expect(existsSync(path.join(destination, "skills.json"))).toBe(false)
  expect(readFileSync(path.join(destination, "config.example.toml"), "utf8")).toBe("{}")
  expect(() => requireOwnedWorkspace(destination)).not.toThrow()
})

test("upgrades an owned legacy config.toml snapshot without changing user config", () => {
  const { root, destination, home } = sourceFixture(true)
  const userConfig = path.join(home, ".config/trellage/config.toml")
  const userConfigContents = "user = true\n"
  write(home, ".config/trellage/config.toml", userConfigContents)
  expect(run("install", root, destination, { HOME: home }).status).toBe(0)
  rmSync(path.join(destination, "config.example.toml"))
  write(destination, "config.toml", "{}")
  writeReadiness(destination)
  expect(run("validate-replaceable-owned", destination).status).toBe(0)

  const upgraded = run("install", root, destination, { HOME: home })
  expect(upgraded.status, upgraded.stderr).toBe(0)
  expect(existsSync(path.join(destination, "config.toml"))).toBe(false)
  expect(readFileSync(path.join(destination, "config.example.toml"), "utf8")).toBe("{}")
  expect(readFileSync(userConfig, "utf8")).toBe(userConfigContents)
  expect(() => requireOwnedWorkspace(destination)).not.toThrow()
})

unix("replaceable owned validation accepts a previous Bun pin but rejects changed contents", () => {
  const { root, destination, home } = sourceFixture(true)
  expect(run("install", root, destination, { HOME: home }).status).toBe(0)
  const readiness = path.join(destination, ".trellage-source-ready.json")
  const published: Record<string, unknown> = JSON.parse(readFileSync(readiness, "utf8"))
  writeFileSync(readiness, `${JSON.stringify({ ...published, bun: "previous-version" })}\n`)

  expect(() => requireReplaceableOwnedWorkspace(destination)).not.toThrow()
  expect(run("validate-replaceable-owned", destination).status).toBe(0)
  expect(() => requireOwnedWorkspace(destination)).toThrow("source runtime is stale")
  expect(run("validate-owned", destination).status).toBe(1)

  const guard = path.join(destination, "packages/library/src/index.ts")
  const preserved = readFileSync(guard)
  chmodSync(guard, 0o666)
  expect(run("validate-replaceable-owned", destination).status).toBe(1)
  chmodSync(guard, 0o444)
  rmSync(guard)
  mkdirSync(guard)
  expect(run("validate-replaceable-owned", destination).status).toBe(1)
  rmdirSync(guard)
  writeFileSync(guard, preserved, { mode: 0o444 })

  write(destination, "unrelated", "keep")
  expect(() => requireReplaceableOwnedWorkspace(destination)).toThrow("refusing unrelated source runtime path")
  expect(run("validate-replaceable-owned", destination).status).toBe(1)
})

test.each(["metadata", "dependencies"])(
  "replacement validation accepts %s inventory drift without blessing it for execution",
  (drift) => {
    const { root, destination, home } = sourceFixture(true)
    expect(run("install", root, destination, { HOME: home }).status).toBe(0)
    const readiness = path.join(destination, ".trellage-source-ready.json")
    const published = readFileSync(readiness, "utf8")
    if (drift === "metadata") {
      const source = path.join(destination, "packages/library/src/index.ts")
      utimesSync(source, new Date(0), new Date(0))
    } else {
      write(destination, "node_modules/inventory-drift", "managed drift")
    }

    expect(run("validate-owned", destination).status).toBe(1)
    const replaceable = run("validate-replaceable-owned", destination)
    expect(replaceable.status, replaceable.stderr).toBe(0)
    expect(readFileSync(readiness, "utf8")).toBe(published)
    expect(run("validate-owned", destination).status).toBe(1)
  },
)

test.each(["packages/library/src/index.ts", "packages/library/package.json", "bun.lock", "config.example.toml"])(
  "replacement validation refuses changed published %s without rewriting readiness",
  (relative) => {
    const { root, destination, home } = sourceFixture(true)
    expect(run("install", root, destination, { HOME: home }).status).toBe(0)
    const readiness = path.join(destination, ".trellage-source-ready.json")
    const published = readFileSync(readiness, "utf8")
    const changed = path.join(destination, relative)
    writeFileSync(changed, `${readFileSync(changed, "utf8")}\n`)

    const replaceable = run("validate-replaceable-owned", destination)
    expect(replaceable.status).toBe(1)
    expect(replaceable.stderr).toContain("source runtime is stale")
    expect(readFileSync(readiness, "utf8")).toBe(published)
  },
)

function run(action: string, root: string, destination?: string, env: NodeJS.ProcessEnv = {}) {
  return spawnSync(
    bunExecutable(),
    bunArguments(workspaceCli, [action, root, ...(destination === undefined ? [] : [destination])]),
    { encoding: "utf8", env: sourceEnvironment({ ...process.env, ...env }) },
  )
}

function sourceFixture(withShellRunner = false) {
  const parent = fixture()
  const root = path.join(parent, "source")
  const home = path.join(parent, "home")
  mkdirSync(home)
  mkdirSync(root)
  for (const directory of ["bin", "packages", "prototypes", "scripts", "profile-guides"]) {
    mkdirSync(path.join(root, directory))
  }
  write(
    root,
    "package.json",
    JSON.stringify({
      name: "source-fixture",
      version: "1.0.0",
      private: true,
      workspaces: ["packages/*"],
    }),
  )
  write(root, "bunfig.toml", '[install]\nauto = "disable"\nlinker = "isolated"\n')
  write(root, "tsconfig.base.json", '{"compilerOptions":{"strict":true,"noEmit":true}}')
  write(root, "config.example.toml", "{}")
  write(
    root,
    "packages/library/package.json",
    JSON.stringify({
      name: "@fixture/library",
      version: "1.0.0",
      type: "module",
      exports: "./src/index.ts",
    }),
  )
  write(root, "packages/library/src/index.ts", 'export const value: string = "source";')
  write(
    root,
    "packages/application/package.json",
    JSON.stringify({
      name: "@fixture/application",
      version: "1.0.0",
      type: "module",
      bin: { "fixture-tool": "src/cli.ts" },
      dependencies: { "@fixture/library": "workspace:*" },
    }),
  )
  write(
    root,
    "packages/application/src/cli.ts",
    [
      "#!/usr/bin/env bun",
      'import {value} from "@fixture/library";',
      "console.log(JSON.stringify({value,cwd:process.cwd(),args:process.argv.slice(2),env:process.env.SOURCE_TEST_ENV ?? null}));",
    ].join("\n"),
  )
  if (withShellRunner) {
    write(root, "packages/trellage-runtime/package.json", '{"name":"@fixture/runtime","version":"1.0.0"}')
    for (const relative of [
      "scripts/run-source.sh",
      "scripts/bun-runtime.sh",
      "packages/trellage-runtime/bunfig.toml",
      "packages/trellage-runtime/src",
    ]) {
      cpSync(path.join(sourceWorkspaceRoot(), relative), path.join(root, relative), { recursive: true })
    }
  }
  const locked = spawnSync(
    bunExecutable(),
    ["--no-env-file", "install", "--lockfile-only", "--ignore-scripts", `--config=${path.join(root, "bunfig.toml")}`],
    { cwd: root, encoding: "utf8", env: { ...process.env, HOME: home } },
  )
  expect(locked.status, locked.stderr).toBe(0)
  return { root, home, parent, destination: path.join(parent, "installed") }
}

test("repeated explicit preparation reuses validated dependencies", () => {
  const { root } = sourceFixture()
  const first = run("prepare", root)
  expect(first.status, first.stderr).toBe(0)
  const readiness = readFileSync(path.join(root, ".trellage-source-ready.json"), "utf8")
  const repeated = run("prepare", root)
  expect(repeated.status, repeated.stderr).toBe(0)
  expect(repeated.stderr).not.toContain("bun install v")
  expect(readFileSync(path.join(root, ".trellage-source-ready.json"), "utf8")).toBe(readiness)

  rmSync(path.join(root, "node_modules"), { recursive: true })
  const repaired = run("prepare", root)
  expect(repaired.status, repaired.stderr).toBe(0)
  expect(repaired.stderr).toContain("bun install v")
  expect(() => requireReady(root)).not.toThrow()
})

test("staging reuses ready dependencies with independent files and relative workspace links", () => {
  const { root, parent } = sourceFixture()
  expect(run("prepare-runtime", root).status).toBe(0)
  mkdirSync(path.join(root, "node_modules/.bin"), { recursive: true })
  symlinkSync("../../packages/application/src/cli.ts", path.join(root, "node_modules/.bin/fixture-tool"))
  write(root, "node_modules/reuse-probe", "original")
  write(root, "node_modules/z-target/marker", "target")
  symlinkSync("z-target", path.join(root, "node_modules/a-link"), "dir")
  writeReadiness(root, DependencyScope.Runtime)
  for (const name of ["environment", "floating", "router"]) {
    const destination = path.join(parent, name)
    const staged = run("stage", root, destination)
    expect(staged.status, staged.stderr).toBe(0)
    expect(staged.stderr).not.toContain("bun install v")
    expect(() => requireOwnedWorkspace(destination)).not.toThrow()
    const binary = path.join(destination, "node_modules/.bin/fixture-tool")
    expect(realpathSync(binary)).toBe(path.join(destination, "packages/application/src/cli.ts"))
    const library = path.join(destination, "packages/application/node_modules/@fixture/library")
    expect(realpathSync(library)).toBe(path.join(destination, "packages/library"))
    expect(readFileSync(path.join(destination, "node_modules/a-link/marker"), "utf8")).toBe("target")

    const copied = path.join(destination, "node_modules/reuse-probe")
    const original = path.join(root, "node_modules/reuse-probe")
    expect(statSync(copied).ino).not.toBe(statSync(original).ino)
    writeFileSync(copied, "changed copy")
    expect(readFileSync(original, "utf8")).toBe("original")
  }
  expect(() => requireReady(root)).not.toThrow()
})

function developmentFixture() {
  const f = sourceFixture()
  const tool = path.join(f.parent, "dev-tool")
  write(tool, "package.json", '{"name":"fixture-dev-tool","version":"1.0.0"}')
  write(tool, "index.js", "module.exports = true;\n")
  const archive = path.join(f.parent, "dev-tool.tgz")
  const packed = spawnSync("tar", ["-czf", path.basename(archive), "dev-tool"], { cwd: f.parent, encoding: "utf8" })
  expect(packed.status, packed.stderr).toBe(0)
  const manifestPath = path.join(f.root, "package.json")
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  writeFileSync(
    manifestPath,
    JSON.stringify({
      ...manifest,
      workspaces: [...manifest.workspaces, "tools/oxlint/oxlint-plugin-jev"],
      devDependencies: { "fixture-dev-tool": "file:../dev-tool.tgz", "oxlint-plugin-jev": "workspace:*" },
    }),
  )
  write(
    f.root,
    "tools/oxlint/oxlint-plugin-jev/package.json",
    JSON.stringify({
      name: "oxlint-plugin-jev",
      version: "0.1.3",
      dependencies: { "fixture-dev-tool": "file:../../../../dev-tool.tgz" },
    }),
  )
  const locked = spawnSync(
    bunExecutable(),
    ["--no-env-file", "install", "--lockfile-only", "--ignore-scripts", `--config=${path.join(f.root, "bunfig.toml")}`],
    { cwd: f.root, encoding: "utf8", env: { ...process.env, HOME: f.home } },
  )
  expect(locked.status, locked.stderr).toBe(0)
  return { ...f, archive }
}

test.each(["ensure", "prepare-runtime", "install"])(
  "%s works without an available development package and preserves the shared lock",
  (action) => {
    const { root, destination, archive } = developmentFixture()
    const lock = readFileSync(path.join(root, "bun.lock"), "utf8")
    rmSync(archive)
    const result = run(action, root, action === "install" ? destination : undefined, {
      BUN_INSTALL_CACHE_DIR: path.join(fixture(), "empty-cache"),
    })
    expect(result.status, result.stderr).toBe(0)
    const prepared = action === "install" ? destination : root
    expect(existsSync(path.join(prepared, "node_modules/fixture-dev-tool"))).toBe(false)
    expect(readFileSync(path.join(prepared, "bun.lock"), "utf8")).toBe(lock)
    expect(() => requireReady(prepared)).not.toThrow()
    expect(() => requireReady(prepared, DependencyScope.Development)).toThrow("development dependencies")
    write(prepared, "packages/library/package.json", '{"name":"@fixture/library","dependencies":{"missing":"1.0.0"}}')
    expect(() => requireReady(prepared)).toThrow()
  },
)

test("development prepare upgrades a runtime-only receipt instead of treating it as ready", () => {
  const { root, home } = developmentFixture()
  const runtime = run("prepare-runtime", root)
  expect(runtime.status, runtime.stderr).toBe(0)
  const prepared = run("prepare", root, undefined, { HOME: home })
  expect(prepared.status, prepared.stderr).toBe(0)
  expect(existsSync(path.join(root, "node_modules/fixture-dev-tool/package.json"))).toBe(true)
  expect(() => requireReady(root, DependencyScope.Development)).not.toThrow()
})

test("unavailable development tools do not invalidate an installed runtime", () => {
  const { root, destination, archive } = developmentFixture()
  rmSync(archive)
  const environment = { BUN_INSTALL_CACHE_DIR: path.join(fixture(), "empty-cache") }
  const runtime = run("install", root, destination, environment)
  expect(runtime.status, runtime.stderr).toBe(0)
  const receipt = readFileSync(path.join(destination, ".trellage-source-ready.json"), "utf8")
  const development = run("prepare", root, undefined, environment)
  expect(development.status).toBe(1)
  expect(development.stderr).toContain("frozen source dependency installation failed")
  expect(readFileSync(path.join(destination, ".trellage-source-ready.json"), "utf8")).toBe(receipt)
  const launched = run("ensure", destination, undefined, environment)
  expect(launched.status, launched.stderr).toBe(0)
  expect(launched.stderr).not.toContain("bun install v")
})

test("staging from a development workspace excludes tools without changing the source workspace", () => {
  const { root, destination, home } = developmentFixture()
  const prepared = run("prepare", root, undefined, { HOME: home })
  expect(prepared.status, prepared.stderr).toBe(0)
  const receipt = readFileSync(path.join(root, ".trellage-source-ready.json"), "utf8")
  const staged = run("stage", root, destination)
  expect(staged.status, staged.stderr).toBe(0)
  expect(existsSync(path.join(destination, "node_modules/fixture-dev-tool"))).toBe(false)
  expect(existsSync(path.join(root, "node_modules/fixture-dev-tool/package.json"))).toBe(true)
  expect(readFileSync(path.join(root, ".trellage-source-ready.json"), "utf8")).toBe(receipt)
  expect(() => requireOwnedWorkspace(destination)).not.toThrow()
  expect(() => requireReady(root, DependencyScope.Development)).not.toThrow()
})

test("legacy full-dependency receipts remain valid and invalid scopes fail closed", () => {
  const { root } = sourceFixture()
  expect(run("prepare", root).status).toBe(0)
  const receiptPath = path.join(root, ".trellage-source-ready.json")
  const { scope: _scope, ...legacy } = JSON.parse(readFileSync(receiptPath, "utf8"))
  writeFileSync(receiptPath, JSON.stringify(legacy))
  expect(() => requireReady(root, DependencyScope.Development)).not.toThrow()
  writeFileSync(receiptPath, JSON.stringify({ ...legacy, scope: "unknown" }))
  expect(() => requireReady(root)).toThrow("invalid source dependency scope")
})

test("staging installs dependencies when workspace readiness cannot be reused", () => {
  const { root, destination } = sourceFixture()
  expect(run("prepare", root).status).toBe(0)
  write(root, "node_modules/inventory-drift", "not validated")
  const staged = run("stage", root, destination)
  expect(staged.status, staged.stderr).toBe(0)
  expect(staged.stderr).toContain("cannot reuse workspace dependencies")
  expect(staged.stderr).toContain("bun install v")
  expect(existsSync(path.join(destination, "node_modules/inventory-drift"))).toBe(false)
  expect(() => requireOwnedWorkspace(destination)).not.toThrow()
})

afterEach(() => {
  for (const directory of fixtures.splice(0)) rmSync(directory, { recursive: true })
})

unix.each([undefined, "after-staging"])("contains default installer caches without changing HOME (%s)", (failure) => {
  const { root, home, parent, destination } = sourceFixture()
  const before = readdirSync(home)
  const probe = path.join(parent, "cache-paths")
  const fakeBin = path.join(parent, "fake-bin")
  write(
    parent,
    "fake-bin/npm",
    [
      "#!/bin/sh",
      "set -eu",
      'test "$*" = "config get registry --workspaces=false"',
      'printf "%s\\n" "$BUN_INSTALL_CACHE_DIR" "$npm_config_cache" "$XDG_CACHE_HOME" > "$CACHE_PROBE"',
      'mkdir -p "$BUN_INSTALL_CACHE_DIR" "$npm_config_cache" "$XDG_CACHE_HOME"',
      'printf "%s\\n" "https://registry.npmjs.org/"',
    ].join("\n"),
  )
  chmodSync(path.join(fakeBin, "npm"), 0o755)
  const result = run("install", root, destination, {
    HOME: home,
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
    CACHE_PROBE: probe,
    BUN_INSTALL_CACHE_DIR: undefined,
    npm_config_cache: undefined,
    NPM_CONFIG_CACHE: undefined,
    XDG_CACHE_HOME: undefined,
    npm_config_registry: undefined,
    NPM_CONFIG_REGISTRY: undefined,
    TRELLAGE_SOURCE_INSTALL_TEST_FAIL_AT: failure,
  })
  expect(result.status, result.stderr).toBe(failure === undefined ? 0 : 1)
  expect(result.stdout).toBe("")
  expect(stripVTControlCharacters(result.stderr)).toContain("bun install v")
  if (failure !== undefined) expect(result.stderr).toContain(`injected failure ${failure}`)
  const cachePaths = readFileSync(probe, "utf8").trim().split("\n")
  expect(cachePaths).toHaveLength(3)
  for (const cache of cachePaths) {
    expect(path.basename(path.dirname(cache))).toStartWith(".trellage-package-cache.")
    expect(existsSync(cache)).toBe(false)
  }
  expect(readdirSync(home), JSON.stringify(readdirSync(home, { recursive: true }))).toEqual(before)
})

unix("shares the Bun download cache through the Git common directory", () => {
  const { root, home, parent, destination } = sourceFixture()
  // Git hooks export GIT_DIR; it must not redirect the fixture to the enclosing repository.
  const gitLocation = { GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined }
  const initialized = spawnSync("git", ["init", "--quiet", root], {
    encoding: "utf8",
    env: { ...process.env, ...gitLocation },
  })
  expect(initialized.status, initialized.stderr).toBe(0)
  const before = readdirSync(home)
  const probe = path.join(parent, "cache-paths")
  const fakeBin = path.join(parent, "fake-bin")
  write(
    parent,
    "fake-bin/npm",
    [
      "#!/bin/sh",
      "set -eu",
      'printf "%s\\n" "$BUN_INSTALL_CACHE_DIR" > "$CACHE_PROBE"',
      'printf "%s\\n" "https://registry.npmjs.org/"',
    ].join("\n"),
  )
  chmodSync(path.join(fakeBin, "npm"), 0o755)
  const result = run("install", root, destination, {
    HOME: home,
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
    ...gitLocation,
    CACHE_PROBE: probe,
    BUN_INSTALL_CACHE_DIR: undefined,
    npm_config_registry: undefined,
    NPM_CONFIG_REGISTRY: undefined,
  })
  expect(result.status, result.stderr).toBe(0)
  const shared = readFileSync(probe, "utf8").trim()
  expect(realpathSync(shared)).toBe(realpathSync(path.join(root, ".git/trellage/bun-install-cache")))
  expect(statSync(shared).mode & 0o777).toBe(0o700)
  expect(readdirSync(home)).toEqual(before)
})

test.each([
  ["empty npm output", undefined],
  ["empty environment override", ""],
])("treats an empty registry as no override (%s)", (_label, override) => {
  const { root, home, parent } = sourceFixture()
  const fakeBin = path.join(parent, "fake-bin")
  write(
    parent,
    "fake-bin/npm",
    ["#!/bin/sh", "set -eu", 'test "$*" = "config get registry --workspaces=false"'].join("\n"),
  )
  chmodSync(path.join(fakeBin, "npm"), 0o755)
  const canonical = readFileSync(path.join(root, "bun.lock"), "utf8")
  const result = run("prepare", root, undefined, {
    HOME: home,
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
    npm_config_registry: override,
    NPM_CONFIG_REGISTRY: override,
  })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stderr).not.toContain("Invalid URL")
  expect(readFileSync(path.join(root, "bun.lock"), "utf8")).toBe(canonical)
})

test("parallel directory inventory preserves validation and rejects escaping links", async () => {
  const { root } = sourceFixture()
  const prepared = run("prepare", root)
  expect(prepared.status, prepared.stderr).toBe(0)
  expect(await validateOwnedTreeAsync(root, true)).toBe(validateOwnedTree(root, true))
  await requireReadyAsync(root)
  write(root, "packages/library/src/index.ts", 'export const value = "changed";')
  await expect(requireReadyAsync(root)).rejects.toThrow("stale")
  symlinkSync(fixture(), path.join(root, "node_modules", "escaping"))
  await expect(validateOwnedTreeAsync(root, true)).rejects.toThrow("link")
})

describe("Bun invocation", () => {
  test("uses the validated Bun process and an absolute owned configuration", () => {
    expect(bunExecutable()).toBe(realpathSync(process.execPath))
    const script = new URL("../src/index.ts", import.meta.url)
    const args = ["--", "spaces and\nnewlines", ""]
    const result = bunArguments(script, args)
    expect(result[0]).toBe("--no-install")
    expect(result[1]).toBe("--no-env-file")
    expect(result[2]).toBe(`--config=${path.join(sourceWorkspaceRoot(), "packages/trellage-runtime/bunfig.toml")}`)
    expect(result[4]).toBe("--")
    expect(result.slice(5)).toEqual(args)
    expect(() => bunArguments("relative.ts")).toThrow("must be absolute")
  })

  test("does not read caller environment files or cwd and user Bun preloads", () => {
    const cwd = fixture()
    const env = hostileBunEnvironment(cwd)
    const script = path.join(cwd, "main.ts")
    writeFileSync(script, "console.log(process.env.SOURCE_TEST_ENV ?? 'clean')")
    const child = spawnSync(bunExecutable(), bunArguments(script), { cwd, encoding: "utf8", env })
    expect(child.status, child.stderr).toBe(0)
    expect(child.stdout.trim()).toBe("clean")
  })

  unix("retains shell exit status and arguments through a thin bridge", () => {
    const cwd = fixture()
    const command = path.join(cwd, "command.sh")
    writeFileSync(command, '#!/usr/bin/env bash\nprintf "%s\\n" "$PWD" "$@"\nexit 37\n')
    chmodSync(command, 0o755)
    const bridge = path.join(cwd, "bridge.ts")
    writeFileSync(
      bridge,
      `import {runShellBridge} from ${JSON.stringify(path.join(sourceWorkspaceRoot(), "packages/trellage-runtime/src/index.ts"))}; runShellBridge(${JSON.stringify(command)},process.argv.slice(2),process.env);`,
    )
    const child = spawnSync(bunExecutable(), bunArguments(bridge, ["spaces here", "--flag", ""]), {
      cwd,
      encoding: "utf8",
    })
    expect(child.status).toBe(37)
    expect(child.stdout).toBe(`${cwd}\nspaces here\n--flag\n\n`)
  })

  unix("retains the terminating shell signal", () => {
    const cwd = fixture()
    const command = path.join(cwd, "command.sh")
    writeFileSync(command, '#!/usr/bin/env bash\nkill -TERM "$$"\n')
    chmodSync(command, 0o755)
    const bridge = path.join(cwd, "bridge.ts")
    writeFileSync(
      bridge,
      `import {runShellBridge} from ${JSON.stringify(path.join(sourceWorkspaceRoot(), "packages/trellage-runtime/src/index.ts"))}; runShellBridge(${JSON.stringify(command)},[],process.env);`,
    )
    const child = spawnSync(bunExecutable(), bunArguments(bridge), { cwd, encoding: "utf8" })
    expect(child.status).toBeNull()
    expect(child.signal).toBe("SIGTERM")
  })

  unix("requires an explicit Bun executable when controlled by Node", () => {
    const node = Bun.which("node")
    expect(node).not.toBeNull()
    if (node === null) throw new Error("Node is required for the controller contract")
    const module = path.join(sourceWorkspaceRoot(), "packages/trellage-runtime/src/index.ts")
    const script = `import(${JSON.stringify(module)}).then(({bunExecutable})=>{try {console.log(bunExecutable())} catch(error) {console.error(error.message);process.exitCode=1}})`
    const rejected = spawnSync(node, ["--no-warnings", "--eval", script], {
      encoding: "utf8",
      env: { ...process.env, TRELLAGE_BUN_EXECUTABLE: undefined },
    })
    expect(rejected.status).toBe(1)
    expect(rejected.stderr).toContain("set TRELLAGE_BUN_EXECUTABLE")
    const accepted = spawnSync(node, ["--no-warnings", "--eval", script], {
      encoding: "utf8",
      env: { ...process.env, TRELLAGE_BUN_EXECUTABLE: bunExecutable() },
    })
    expect(accepted.status, accepted.stderr).toBe(0)
    expect(accepted.stdout.trim()).toBe(bunExecutable())
    const wrong = spawnSync(node, ["--no-warnings", "--eval", script], {
      encoding: "utf8",
      env: { ...process.env, TRELLAGE_BUN_EXECUTABLE: node },
    })
    expect(wrong.status).toBe(1)
    expect(wrong.stderr).toContain("is not Bun 1.4.4")
  })

  unix.each(["trx"])("preserves every public %s argument from a symlink and foreign cwd", (name) => {
    const root = fixture()
    const cwd = path.join(root, "foreign")
    mkdirSync(cwd)
    for (const relative of [
      `bin/${name}`,
      `bin/${name}.ts`,
      "bin/source-workspace.ts",
      "scripts/bun-runtime.sh",
      "packages/trellage-runtime/bunfig.toml",
      "packages/trellage-runtime/src/index.ts",
      "packages/trellage-runtime/src/workspace.ts",
      "packages/trellage-runtime/src/windows-permissions.ts",
    ]) {
      mkdirSync(path.dirname(path.join(root, relative)), { recursive: true })
      cpSync(path.join(sourceWorkspaceRoot(), relative), path.join(root, relative))
    }
    const entrypoint = path.join(root, "bin", name)
    write(root, "package.json", '{"name":"bridge-fixture"}')
    chmodSync(entrypoint, 0o755)
    const shell = "prototypes/trellage-router/bin/trx"
    write(root, shell, '#!/usr/bin/env bash\nprintf "%s\\0" "$PWD" "${SOURCE_TEST_ENV-clean}" "$@"\nexit 37\n')
    chmodSync(path.join(root, shell), 0o755)
    const env = hostileBunEnvironment(cwd)
    const command = path.join(root, "public-command")
    symlinkSync(entrypoint, command)
    const args = ["--", "a b", "", "line\nbreak"]
    const child = spawnSync(command, args, { cwd, encoding: "utf8", env })
    expect(child.status, child.stderr).toBe(37)
    expect(child.stdout).toBe([cwd, "clean", ...args, ""].join("\0"))
  })
})

describe("Owned source installation", () => {
  test.each([["trellage-copilot-profiles", "cpx"]])(
    "does not publish %s when source dependency preparation fails",
    (prototype, command) => {
      const root = fixture()
      const home = path.join(root, "home")
      mkdirSync(home)
      const installer = path.join(root, "prototypes", prototype, "install.sh")
      mkdirSync(path.dirname(installer), { recursive: true })
      cpSync(path.join(sourceWorkspaceRoot(), "prototypes", prototype, "install.sh"), installer)
      write(root, "scripts/copilot-model-settings.py", "fixture")
      write(root, "scripts/trellage-session-bridge.py", "fixture")
      write(root, "scripts/trellage-statusline.sh", "fixture")
      write(root, `prototypes/${prototype}/assets/extensions/ask-user.ts`, "fixture")
      const preparation = path.join(root, "scripts/install-floating-skills-runtime.sh")
      writeFileSync(preparation, '#!/usr/bin/env bash\nprintf "fixture dependency failure\\n" >&2\nexit 37\n')
      chmodSync(preparation, 0o755)
      const child = spawnSync("bash", [installer], { encoding: "utf8", env: { ...process.env, HOME: home } })
      expect(child.status, child.stderr).toBe(37)
      expect(child.stderr).toContain("fixture dependency failure")
      expect(child.stdout).not.toContain("Installed")
      expect(existsSync(path.join(home, ".local/share/trellage", command))).toBe(false)
      expect(existsSync(path.join(home, ".local/bin", command))).toBe(false)
    },
  )

  test("restores the locked workspace manifest only inside an explicit source installation", () => {
    const { root, destination, home } = sourceFixture()
    const workspaceManifest = JSON.stringify({
      ...JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")),
      scripts: { postinstall: "exit 99" },
    })
    write(root, "package.source.json", workspaceManifest)
    write(
      root,
      "package.json",
      JSON.stringify({
        name: "source-fixture",
        version: "1.0.0",
        type: "module",
        trellageSourceManifest: "package.source.json",
        scripts: { postinstall: "exit 99" },
      }),
    )
    const publishedManifest = readFileSync(path.join(root, "package.json"), "utf8")
    const installed = run("install", root, destination, { HOME: home })
    expect(installed.status, installed.stderr).toBe(0)
    expect(readFileSync(path.join(destination, "package.json"), "utf8")).toBe(workspaceManifest)
    expect(readFileSync(path.join(root, "package.json"), "utf8")).toBe(publishedManifest)
    expect(existsSync(path.join(destination, "package.source.json"))).toBe(false)
    expect(() => requireOwnedWorkspace(destination)).not.toThrow()
  })

  test("refuses a redirected public source manifest", () => {
    const { root, destination, home } = sourceFixture()
    write(
      root,
      "package.json",
      JSON.stringify({
        name: "source-fixture",
        trellageSourceManifest: "../package.json",
      }),
    )
    const failed = run("install", root, destination, { HOME: home })
    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain("unpermitted source distribution manifest")
    expect(existsSync(destination)).toBe(false)
  })

  unix("installs a frozen source workspace and preserves shell runner arguments from another cwd without dist", () => {
    const { root, destination, home, parent } = sourceFixture(true)
    write(root, "packages/application/dist/cli.js", 'throw new Error("must not use emitted output")')
    const installed = run("install", root, destination, { HOME: home })
    expect(installed.status, installed.stderr).toBe(0)
    expect(() => requireOwnedWorkspace(destination)).not.toThrow()
    expect(existsSync(path.join(destination, "packages/application/dist"))).toBe(false)
    expect(readFileSync(path.join(destination, "bun.lock"), "utf8")).toBe(
      readFileSync(path.join(root, "bun.lock"), "utf8"),
    )
    const cwd = path.join(parent, "foreign")
    mkdirSync(cwd)
    const env = { ...hostileBunEnvironment(cwd), TRELLAGE_BUN_EXECUTABLE: bunExecutable() }
    for (const args of [[], ["command", "--", "--literal"], ["--", "a b", "", "line\nbreak"]]) {
      const child = spawnSync(
        "/bin/bash",
        [
          path.join(destination, "scripts/run-source.sh"),
          path.join(destination, "packages/application/src/cli.ts"),
          ...args,
        ],
        { cwd, encoding: "utf8", env },
      )
      expect(child.status, child.stderr).toBe(0)
      expect(JSON.parse(child.stdout)).toEqual({ value: "source", cwd, args, env: null })
    }
  })

  test("rejects stale source and missing dependencies without an implicit install", () => {
    const { root, destination, home } = sourceFixture()
    expect(run("install", root, destination, { HOME: home }).status).toBe(0)
    const entrypoint = path.join(destination, "packages/library/src/index.ts")
    writeFileSync(entrypoint, 'export const value = "changed";')
    expect(() => requireReady(destination)).toThrow("stale")
    cpSync(path.join(root, "packages/library/src/index.ts"), entrypoint)
    const dependency = path.join(destination, "packages/application/node_modules/@fixture/library")
    unlinkSync(dependency)
    expect(() => requireReady(destination)).toThrow("missing source dependency")
    expect(existsSync(dependency)).toBe(false)
  })

  test("batched fingerprints preserve the byte hash and reject unsafe source entries", async () => {
    const { root, home, parent } = sourceFixture()
    for (let index = 0; index < 37; index += 1) {
      write(root, `packages/application/src/input-${index}.ts`, `export const value = "${"x".repeat(index * 137)}";`)
    }
    const expected = sourceFingerprint(root)
    expect(await sourceFingerprintAsync(root)).toBe(expected)
    const result = run("fingerprint", root, undefined, { HOME: home })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe(`${expected}\n`)

    const input = path.join(root, "packages/application/src/input-1.ts")
    utimesSync(input, 1000000000, 1000000000)
    const contents = readFileSync(input, "utf8")
    writeFileSync(input, contents.replace("x", "y"))
    utimesSync(input, 1000000000, 1000000000)
    const changed = await sourceFingerprintAsync(root)
    expect(changed).not.toBe(expected)
    expect(changed).toBe(sourceFingerprint(root))

    const external = path.join(parent, "external.ts")
    writeFileSync(external, contents)
    unlinkSync(input)
    symlinkSync(external, input)
    await expect(sourceFingerprintAsync(root)).rejects.toThrow("source workspace contains a symlink")
  })

  test("batched fingerprints use the original locked source manifest in public distributions", async () => {
    const { root } = sourceFixture()
    const expected = sourceFingerprint(root)
    cpSync(path.join(root, "package.json"), path.join(root, "package.source.json"))
    write(root, "package.json", '{"name":"source-fixture","trellageSourceManifest":"package.source.json"}')
    expect(await sourceFingerprintAsync(root)).toBe(expected)
  })

  test.each(["after-staging", "during-publication", "after-publication"])(
    "rolls back publication failure at %s",
    (point) => {
      const { root, destination, home } = sourceFixture()
      expect(run("install", root, destination, { HOME: home }).status).toBe(0)
      const before = sourceFingerprint(destination)
      write(root, "packages/library/src/index.ts", 'export const value: string = "next";')
      const failed = run("install", root, destination, { HOME: home, TRELLAGE_SOURCE_INSTALL_TEST_FAIL_AT: point })
      expect(failed.status).toBe(1)
      expect(failed.stderr).toContain(`injected failure ${point}`)
      expect(sourceFingerprint(destination)).toBe(before)
      expect(() => requireOwnedWorkspace(destination)).not.toThrow()
      expect(existsSync(`${destination}.lock`)).toBe(false)
    },
  )

  unix.each(["after-staging", "during-publication", "after-publication"])("rolls back termination at %s", (point) => {
    const { root, destination, home } = sourceFixture()
    expect(run("install", root, destination, { HOME: home }).status).toBe(0)
    const before = sourceFingerprint(destination)
    write(root, "packages/library/src/index.ts", 'export const value: string = "next";')
    const failed = run("install", root, destination, {
      HOME: home,
      TRELLAGE_SOURCE_INSTALL_TEST_FAIL_AT: `signal-${point}`,
    })
    expect(failed.status, failed.stderr).toBe(143)
    expect(failed.stderr).toContain("cancelled by SIGTERM")
    expect(sourceFingerprint(destination)).toBe(before)
    expect(() => requireOwnedWorkspace(destination)).not.toThrow()
    expect(existsSync(`${destination}.lock`)).toBe(false)
  })

  test("checks dependency content, not just file sizes and package manifests", () => {
    const { root, destination, home } = sourceFixture()
    expect(run("install", root, destination, { HOME: home }).status).toBe(0)
    const artifact = path.join(destination, "node_modules", "artifact")
    writeFileSync(artifact, "original")
    utimesSync(artifact, 1000000000, 1000000000)
    writeReadiness(destination)
    writeFileSync(artifact, "modified")
    utimesSync(artifact, 1000000000, 1000000000)
    expect(() => requireReady(destination)).toThrow("changed or unrelated")
    unlinkSync(artifact)
    expect(() => requireReady(destination)).toThrow("changed or unrelated")
  })

  test("prepares development sources without reading unrelated checkout paths", () => {
    const { root, home, parent } = sourceFixture()
    symlinkSync(parent, path.join(root, ".git"))
    write(root, "prototypes/example/tests/ignored.ts", "unrelated test")
    const prepared = run("prepare", root, undefined, { HOME: home })
    expect(prepared.status, prepared.stderr).toBe(0)
    expect(() => requireReady(root)).not.toThrow()
    write(root, "prototypes/example/tests/ignored.ts", "changed test")
    expect(() => requireReady(root)).not.toThrow()
  })

  test("copies declared hidden source assets but not local environment values", () => {
    const { root, destination, home } = sourceFixture()
    write(root, ".agents/rules.md", "source rules")
    write(root, "prototypes/example/.env.schema", "EXAMPLE=\n")
    write(root, "prototypes/example/.env.local", "EXAMPLE=local-fixture\n")
    expect(run("install", root, destination, { HOME: home }).status).toBe(0)
    expect(readFileSync(path.join(destination, ".agents/rules.md"), "utf8")).toBe("source rules")
    expect(readFileSync(path.join(destination, "prototypes/example/.env.schema"), "utf8")).toBe("EXAMPLE=\n")
    expect(existsSync(path.join(destination, "prototypes/example/.env.local"))).toBe(false)
  })

  test.each(["floating", "environment"] as const)("migrates only the exact legacy %s layout", (legacy) => {
    const { root, destination, home } = sourceFixture()
    mkdirSync(destination)
    if (legacy === "floating") {
      write(destination, "floating-skills.mjs", "legacy helper")
      write(destination, "skills.json", "{}")
    } else {
      write(destination, ".managed-by-trellage", "trellage-native-environment-runtime-v1\n")
      write(destination, "native-environment.mjs", "legacy helper")
      write(destination, "node_modules/varlock/package.json", "{}")
      write(destination, "node_modules/smol-toml/package.json", "{}")
    }
    write(destination, "unrelated", "keep")
    expect(run(`install-${legacy}`, root, destination, { HOME: home }).status).toBe(1)
    expect(readFileSync(path.join(destination, "unrelated"), "utf8")).toBe("keep")
    unlinkSync(path.join(destination, "unrelated"))
    const migrated = run(`install-${legacy}`, root, destination, { HOME: home })
    expect(migrated.status, migrated.stderr).toBe(0)
    expect(() => requireOwnedWorkspace(destination)).not.toThrow()
  })

  test("replaces a drifted owned floating runtime", () => {
    const { root, destination, home } = sourceFixture()
    expect(run("install-floating", root, destination, { HOME: home }).status).toBe(0)
    const entrypoint = path.join(destination, "packages/library/src/index.ts")
    writeFileSync(entrypoint, 'export const value = "drifted";')
    write(root, "packages/library/src/index.ts", 'export const value: string = "next";')

    const repaired = run("install-floating", root, destination, { HOME: home })

    expect(repaired.status, repaired.stderr).toBe(0)
    expect(readFileSync(entrypoint, "utf8")).toBe('export const value: string = "next";')
    expect(() => requireOwnedWorkspace(destination)).not.toThrow()
  })

  test("refuses an unowned target and a symlinked parent", () => {
    const { root, destination, home, parent } = sourceFixture()
    mkdirSync(destination)
    write(destination, "keep", "unrelated")
    const unowned = run("install", root, destination, { HOME: home })
    expect(unowned.status).toBe(1)
    expect(unowned.stderr).toContain("unowned")
    expect(readFileSync(path.join(destination, "keep"), "utf8")).toBe("unrelated")
    const redirected = path.join(parent, "link")
    symlinkSync(destination, redirected)
    expect(run("install", root, path.join(redirected, "child"), { HOME: home }).status).toBe(1)
    expect(existsSync(path.join(destination, "child"))).toBe(false)
  })

  describe("Native runtime tools", () => {
    test("hashes names and bytes deterministically and refuses links", () => {
      const first = fixture()
      const second = fixture()
      write(first, "directory/z", "data")
      write(first, "a", "text")
      write(second, "a", "text")
      write(second, "directory/z", "data")
      expect(runtimeTreeHash(first)).toBe(runtimeTreeHash(second))
      write(second, "a", "edit")
      expect(runtimeTreeHash(first)).not.toBe(runtimeTreeHash(second))
      symlinkSync("a", path.join(second, "link"))
      expect(() => runtimeTreeHash(second)).toThrow("symlink")
    })

    test("reports a missing daemon socket as unavailable", async () => {
      expect(await socketIsListening(path.join(fixture(), "absent.sock"))).toBe(false)
    })
  })

  test("refuses unexpected nested content and links outside dependencies", () => {
    const { root, destination, home } = sourceFixture()
    expect(run("install", root, destination, { HOME: home }).status).toBe(0)
    mkdirSync(path.join(destination, "scripts", "unrelated"))
    expect(() => requireOwnedWorkspace(destination)).toThrow("unrelated")
    rmSync(path.join(destination, "scripts", "unrelated"), { recursive: true })
    symlinkSync("../package.json", path.join(destination, "scripts", "escape"))
    expect(() => validateOwnedTree(destination)).toThrow("unpermitted runtime link")
  })

  unix("refuses escaping dependency links but accepts workspace links", () => {
    const { root, destination, home } = sourceFixture()
    expect(run("install", root, destination, { HOME: home }).status).toBe(0)
    expect(() => validateOwnedTree(destination)).not.toThrow()
    symlinkSync(home, path.join(destination, "node_modules", "escape"))
    expect(() => validateOwnedTree(destination)).toThrow("unpermitted runtime link")
  })

  test("refuses a lock mismatch without publishing a runtime", () => {
    const { root, destination, home } = sourceFixture()
    write(
      root,
      "packages/application/package.json",
      JSON.stringify({
        name: "@fixture/application",
        version: "2.0.0",
        dependencies: { "@fixture/missing": "workspace:*" },
      }),
    )
    const result = run("install", root, destination, { HOME: home })
    expect(result.status).toBe(1)
    expect(existsSync(destination)).toBe(false)
    expect(existsSync(`${destination}.lock`)).toBe(false)
  })
})
