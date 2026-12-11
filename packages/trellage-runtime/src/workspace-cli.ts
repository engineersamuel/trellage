import {
  closeSync,
  constants,
  copyFileSync,
  cpSync,
  fstatSync,
  mkdirSync,
  lstatSync,
  openSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { lstat } from "node:fs/promises"
import { execFile, spawn } from "node:child_process"
import { promisify, stripVTControlCharacters } from "node:util"
import path from "node:path"
import { bunExecutable } from "./index.ts"
import { acquirePreparationLock } from "./preparation-lock.ts"
import { swapPaths } from "./swap.ts"
import { withRegistryTransport } from "./lock-transport.ts"
import {
  copySources,
  DependencyScope,
  dependencyDirectory,
  normalizeDependencyPermissions,
  preparationLockName,
  readinessDependencyScope,
  requireOwnedWorkspace,
  requireReplaceableOwnedWorkspace,
  requireReadyAsync,
  requireReadyQuickAsync,
  requirePublishedSourceIdentity,
  safeDirectory,
  safePath,
  sourceFingerprint,
  sourceFingerprintAsync,
  sourceMarker,
  sourceOwnership,
  validateWorkspaceBinaries,
  validateOwnedTreeAsync,
  writeReadiness,
} from "./workspace.ts"

async function present(candidate: string): Promise<boolean> {
  try {
    await lstat(candidate)
    return true
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false
    throw error
  }
}

const cancellation = new AbortController()
const signalStatus = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const
let cancelledStatus: number | undefined
const signalHandlers = Object.entries(signalStatus).map(([signal, status]) => {
  const handler = () => {
    cancelledStatus = status
    cancellation.abort(new Error(`source installation cancelled by ${signal}`))
  }
  process.on(signal, handler)
  return { signal, handler }
})

// Worktrees of one repository share a Bun download cache in the Git common
// directory, so a new worktree does not download every package again. Bun
// verifies each cached package against the frozen lockfile integrity. Roots that
// are not a Git worktree top level keep a temporary per-install cache.
async function sharedBunCache(owner: string): Promise<string | undefined> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")))
  try {
    const { stdout } = await promisify(execFile)(
      "git",
      ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
      { cwd: owner, env, signal: cancellation.signal, timeout: 10_000 },
    )
    const [topLevel, commonDirectory] = stdout.trim().split("\n")
    if (topLevel === undefined || commonDirectory === undefined) return undefined
    if (realpathSync(topLevel) !== realpathSync(owner)) return undefined
    const cache = path.join(commonDirectory, "trellage", "bun-install-cache")
    mkdirSync(cache, { recursive: true, mode: 0o700 })
    return cache
  } catch {
    cancellation.signal.throwIfAborted()
    return undefined
  }
}

async function installDependencies(root: string, scope: DependencyScope, cacheOwner: string = root): Promise<void> {
  cancellation.signal.throwIfAborted()
  validateWorkspaceBinaries(root)
  const sharedCache = process.env.BUN_INSTALL_CACHE_DIR ?? (await sharedBunCache(cacheOwner))
  const cache = mkdtempSync(path.join(root, ".trellage-package-cache."))
  const installHome = path.join(cache, "home")
  mkdirSync(installHome, { mode: 0o700 })
  try {
    await installFrozenDependencies(
      root,
      {
        ...process.env,
        BUN_INSTALL_CACHE_DIR: sharedCache ?? path.join(cache, "bun"),
        npm_config_cache: process.env.npm_config_cache ?? process.env.NPM_CONFIG_CACHE ?? path.join(cache, "npm"),
        XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? path.join(cache, "xdg"),
      },
      installHome,
      scope,
    )
  } finally {
    rmSync(cache, { recursive: true, force: true })
  }
  cancellation.signal.throwIfAborted()
  normalizeDependencyPermissions(root)
  writeReadiness(root, scope)
}

async function preparationIsReady(root: string, explicit: boolean, scope: DependencyScope): Promise<boolean> {
  try {
    if (explicit) await requireReadyAsync(root, scope)
    else await requireReadyQuickAsync(root, scope)
    return true
  } catch (error) {
    if (!explicit || (await present(path.join(root, ".trellage-source-ready.json")))) {
      process.stderr.write(`trellage source runtime: ${error instanceof Error ? error.message : String(error)}\n`)
    }
    return false
  }
}

async function prepareDependencies(root: string, explicit: boolean, scope: DependencyScope): Promise<void> {
  const preparation = await acquirePreparationLock(path.join(root, preparationLockName), {
    signal: cancellation.signal,
  })
  try {
    if (await preparationIsReady(root, explicit, scope)) return
    if (!explicit) {
      const readiness = path.join(root, ".trellage-source-ready.json")
      if (await present(readiness)) safePath(readiness, "file")
      if (await present(path.join(root, "node_modules"))) normalizeDependencyPermissions(root)
      if (await present(path.join(root, sourceMarker))) {
        requireReplaceableOwnedWorkspace(root)
        requirePublishedSourceIdentity(root)
      } else {
        await validateOwnedTreeAsync(root, true)
      }
      process.stderr.write("trellage source runtime: preparing worktree dependencies automatically\n")
    }
    await installDependencies(root, scope)
    await requireReadyAsync(root, scope)
  } finally {
    await preparation.release()
  }
}

async function installFrozenDependencies(
  root: string,
  env: NodeJS.ProcessEnv,
  installHome: string,
  scope: DependencyScope,
): Promise<void> {
  // An empty setting or empty npm output means "no override"; keep the lockfile's registry URLs.
  const configured = (value: string | undefined): string | undefined => value?.trim() || undefined
  let registry = configured(env.npm_config_registry) ?? configured(env.NPM_CONFIG_REGISTRY)
  if (registry === undefined) {
    try {
      registry = configured(
        (
          await promisify(execFile)(
            process.platform === "win32" ? (env.ComSpec ?? "cmd.exe") : "npm",
            process.platform === "win32"
              ? ["/d", "/s", "/c", "npm config get registry --workspaces=false"]
              : ["config", "get", "registry", "--workspaces=false"],
            {
              cwd: root,
              env,
              signal: cancellation.signal,
              timeout: 10_000,
            },
          )
        ).stdout,
      )
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
    }
  }
  await withRegistryTransport(root, registry, async () => {
    let backend = process.platform === "darwin" ? "clonefile" : "copyfile"
    while (true) {
      cancellation.signal.throwIfAborted()
      let diagnostics = ""
      let normalFailure = false
      const child = spawn(
        bunExecutable(),
        [
          "--no-env-file",
          "install",
          "--frozen-lockfile",
          "--ignore-scripts",
          "--no-progress",
          ...(scope === DependencyScope.Runtime ? ["--production"] : []),
          `--backend=${backend}`,
          `--config=${path.join(root, "bunfig.toml")}`,
        ],
        { cwd: root, env: { ...env, HOME: installHome }, stdio: ["ignore", 2, "pipe"], signal: cancellation.signal },
      )
      child.stderr!.on("data", (data: Buffer) => {
        diagnostics += data.toString()
        process.stderr.write(data)
      })
      try {
        await new Promise<void>((resolve, reject) => {
          let failure: Error | undefined
          child.once("error", (error) => {
            failure = error
          })
          child.once("close", (code, signal) => {
            normalFailure = failure === undefined && signal === null && code !== null && code !== 0
            if (failure !== undefined) reject(failure)
            else if (code !== 0) reject(new Error(`frozen source dependency installation failed (${code ?? signal})`))
            else resolve()
          })
        })
        return
      } catch (cause) {
        cancellation.signal.throwIfAborted()
        const unsupported = /^(?:ENOTSUP|EXDEV):[^\n]*failed to link package:[^\n]*\(clonefile\)/mu
        if (backend !== "clonefile" || !normalFailure || !unsupported.test(stripVTControlCharacters(diagnostics)))
          throw cause
        process.stderr.write(
          "trellage source runtime: cloning unsupported; retrying frozen install with independent copies\n",
        )
        backend = "copyfile"
      }
    }
  })
}

// cpSync picks a Windows symlink's type from its target inside the copy, so a link copied before its target
// (as in Bun's node_modules\.bun store) becomes a file symlink that cannot be opened. Take the type from the source.
function copyDependencies(source: string, destination: string): void {
  if (process.platform !== "win32") {
    cpSync(source, destination, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false })
    return
  }
  mkdirSync(destination)
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name)
    const to = path.join(destination, entry.name)
    if (entry.isSymbolicLink()) {
      let directory = false
      try {
        directory = statSync(from).isDirectory()
      } catch {}
      symlinkSync(readlinkSync(from), to, directory ? "dir" : "file")
    } else if (entry.isDirectory()) copyDependencies(from, to)
    else copyFileSync(from, to, constants.COPYFILE_EXCL)
  }
}

async function stage(root: string, destination: string): Promise<void> {
  mkdirSync(destination, { mode: 0o755 })
  copySources(root, destination)
  writeFileSync(path.join(destination, sourceMarker), `${sourceOwnership}\n`, { flag: "wx", mode: 0o644 })
  let ready = false
  try {
    await requireReadyAsync(root)
    ready = readinessDependencyScope(root) === DependencyScope.Runtime
  } catch (error) {
    process.stderr.write(
      `trellage source runtime: cannot reuse workspace dependencies: ${error instanceof Error ? error.message : String(error)}\n`,
    )
  }
  if (ready) {
    const directories = [
      "",
      ...readdirSync(path.join(root, "packages"), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join("packages", entry.name)),
    ]
    for (const directory of directories) {
      cancellation.signal.throwIfAborted()
      const relative = path.join(directory, "node_modules")
      const source = path.join(root, relative)
      if (!(await present(source))) continue
      // Keep relative workspace links and independent files in each published runtime.
      copyDependencies(source, path.join(destination, relative))
    }
    await requireReadyAsync(root)
    writeReadiness(destination, DependencyScope.Runtime)
  } else {
    await installDependencies(destination, DependencyScope.Runtime, root)
  }
  requireOwnedWorkspace(destination)
}

type LegacyRuntime = "floating" | "environment" | undefined

async function requireReplaceable(destination: string, legacy: LegacyRuntime): Promise<boolean> {
  if (await present(path.join(destination, sourceMarker))) {
    requireReplaceableOwnedWorkspace(destination)
    return true
  }
  safeDirectory(destination)
  const entries = readdirSync(destination).sort()
  if (legacy === "floating" && entries.join(",") === "floating-skills.mjs,skills.json") {
    for (const entry of entries) safePath(path.join(destination, entry), "file")
    return false
  }
  if (legacy === "environment" && entries.join(",") === ".managed-by-trellage,native-environment.mjs,node_modules") {
    safePath(path.join(destination, ".managed-by-trellage"), "file")
    if (
      readFileSync(path.join(destination, ".managed-by-trellage"), "utf8") !==
      "trellage-native-environment-runtime-v1\n"
    ) {
      throw new Error(`refusing unowned native environment runtime: ${destination}`)
    }
    safePath(path.join(destination, "native-environment.mjs"), "file")
    safePath(path.join(destination, "node_modules"), "directory")
    if (readdirSync(path.join(destination, "node_modules")).sort().join(",") !== "smol-toml,varlock") {
      throw new Error(`refusing unrelated native environment dependency: ${destination}`)
    }
    const inspect = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const candidate = path.join(directory, entry.name)
        safePath(candidate, entry.isDirectory() ? "directory" : "file")
        if (entry.isDirectory()) inspect(candidate)
      }
    }
    inspect(path.join(destination, "node_modules"))
    return false
  }
  throw new Error(`refusing unowned source runtime: ${destination}`)
}

interface Publication {
  readonly destination: string
  readonly temporary: string
  oldMoved: boolean
  newMoved: boolean
}

async function publicationCheckpoint(point: string): Promise<void> {
  if (process.env.TRELLAGE_SOURCE_INSTALL_TEST_FAIL_AT === point) throw new Error(`injected failure ${point}`)
  if (process.env.TRELLAGE_SOURCE_INSTALL_TEST_FAIL_AT === `signal-${point}`) {
    process.kill(process.pid, "SIGTERM")
    await new Promise((resolve) => setImmediate(resolve))
  }
  cancellation.signal.throwIfAborted()
}

async function rollback(publication: Publication): Promise<void> {
  const { destination, temporary } = publication
  if (publication.newMoved) {
    requireOwnedWorkspace(destination)
    renameSync(destination, path.join(temporary, "failed"))
  }
  if (publication.oldMoved) {
    if (await present(destination)) throw new Error(`rollback destination is occupied: ${destination}`)
    renameSync(path.join(temporary, "old"), destination)
  }
}

async function publish(root: string, publication: Publication, legacy: LegacyRuntime): Promise<void> {
  const { destination, temporary } = publication
  const staged = path.join(temporary, "new")
  await stage(root, staged)
  cancellation.signal.throwIfAborted()
  await publicationCheckpoint("after-staging")
  if (await present(destination)) {
    await requireReplaceable(destination, legacy)
    cancellation.signal.throwIfAborted()
    renameSync(destination, path.join(temporary, "old"))
    publication.oldMoved = true
  }
  await publicationCheckpoint("during-publication")
  if (await present(destination)) throw new Error(`source destination changed during publication: ${destination}`)
  cancellation.signal.throwIfAborted()
  renameSync(staged, destination)
  publication.newMoved = true
  await publicationCheckpoint("after-publication")
}

async function install(root: string, destination: string, legacy?: LegacyRuntime): Promise<void> {
  const parent = safeDirectory(path.dirname(destination))
  const lock = `${destination}.lock`
  mkdirSync(lock, { mode: 0o700 })
  let publication: Publication | undefined
  let preserveRecovery = false
  try {
    if (await present(destination)) {
      const current = await requireReplaceable(destination, legacy)
      if (current && sourceFingerprint(root) === sourceFingerprint(destination)) return
    }
    publication = {
      destination,
      temporary: mkdtempSync(path.join(parent, ".trellage-source-install.")),
      oldMoved: false,
      newMoved: false,
    }
    await publish(root, publication, legacy)
  } catch (error) {
    if (publication !== undefined) {
      try {
        await rollback(publication)
      } catch (rollbackError) {
        preserveRecovery = true
        throw new AggregateError(
          [error, rollbackError],
          `source rollback failed; retain recovery directory: ${publication.temporary}`,
          { cause: rollbackError },
        )
      }
    }
    throw error
  } finally {
    if (publication !== undefined && !preserveRecovery) rmSync(publication.temporary, { recursive: true })
    rmdirSync(lock)
  }
}

const [action, suppliedRoot, suppliedDestination, ...extra] = process.argv.slice(2)
try {
  bunExecutable()
  if (suppliedRoot === undefined || !path.isAbsolute(suppliedRoot) || extra.length !== 0) {
    throw new Error(
      "usage: workspace-cli.ts check|fingerprint|prepare|prepare-runtime|ensure|validate-owned|validate-replaceable-owned ROOT; stage|install ROOT DESTINATION",
    )
  }
  const root = safeDirectory(suppliedRoot)
  switch (action) {
    case "check":
      await requireReadyAsync(root)
      break
    case "validate-command-directory": {
      for (const [name, marker] of [
        ["trx.ps1", "# Managed by Trellage Windows installer."],
        ["trx.cmd", "@rem Managed by Trellage Windows installer."],
      ] as const) {
        const launcher = path.join(root, name)
        // Open first, then confirm the path still names that file: no check runs before the use.
        let handle: number
        try {
          handle = openSync(launcher, "r")
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
          throw error
        }
        try {
          const opened = fstatSync(handle)
          const firstLine = readFileSync(handle, "utf8").split(/\r?\n/, 1)[0]
          safePath(launcher, "file")
          const named = lstatSync(launcher)
          if (
            named.dev !== opened.dev ||
            named.ino !== opened.ino ||
            !opened.isFile() ||
            opened.nlink !== 1 ||
            firstLine !== marker
          )
            throw new Error(`refusing unmanaged Windows launcher: ${launcher}`)
        } finally {
          closeSync(handle)
        }
      }
      break
    }
    case "fingerprint": {
      const digest = await sourceFingerprintAsync(root)
      cancellation.signal.throwIfAborted()
      process.stdout.write(`${digest}\n`)
      break
    }
    case "prepare":
      await prepareDependencies(root, true, DependencyScope.Development)
      break
    case "prepare-runtime":
      await prepareDependencies(root, true, DependencyScope.Runtime)
      break
    case "ensure":
      await prepareDependencies(root, false, DependencyScope.Runtime)
      break
    case "validate-owned":
      requireOwnedWorkspace(root)
      break
    case "validate-replaceable-owned":
      requireReplaceableOwnedWorkspace(root)
      requirePublishedSourceIdentity(root)
      break
    case "validate-floating":
      await requireReplaceable(root, "floating")
      break
    case "validate-environment":
      await requireReplaceable(root, "environment")
      break
    case "ensure-common": {
      let directory = root
      for (const component of [".local", "share", "trellage", "common"]) {
        directory = path.join(directory, component)
        if (!(await present(directory))) mkdirSync(directory, { mode: 0o755 })
        safeDirectory(directory)
      }
      process.stdout.write(`${directory}\n`)
      break
    }
    case "swap":
      if (suppliedDestination === undefined || !path.isAbsolute(suppliedDestination))
        throw new Error("swap destination must be absolute")
      swapPaths(root, safeDirectory(suppliedDestination))
      break
    case "dependency":
      if (suppliedDestination === undefined) throw new Error("dependency name is required")
      process.stdout.write(`${dependencyDirectory(root, suppliedDestination)}\n`)
      break
    case "stage":
    case "install-floating":
    case "install-environment":
    case "install": {
      if (suppliedDestination === undefined || !path.isAbsolute(suppliedDestination)) {
        throw new Error("source destination must be absolute")
      }
      const destination = path.resolve(suppliedDestination)
      if (destination === root || destination === path.parse(destination).root)
        throw new Error("unsafe source destination")
      safeDirectory(path.dirname(destination))
      if (action === "stage") await stage(root, destination)
      else
        await install(
          root,
          destination,
          action === "install-floating" ? "floating" : action === "install-environment" ? "environment" : undefined,
        )
      break
    }
    default:
      throw new Error(`unknown source runtime action: ${action ?? ""}`)
  }
} catch (error) {
  process.stderr.write(`trellage source runtime: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = cancelledStatus ?? 1
} finally {
  for (const { signal, handler } of signalHandlers) process.off(signal, handler)
}
