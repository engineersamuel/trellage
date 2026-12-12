import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { Effect, Schema } from "effect"
import { userEnv } from "@trellage/runtime/user-env"
import { maxJevSnippetChars } from "../tools/oxlint/limits.ts"

const root = fileURLToPath(new URL("../", import.meta.url))

const excluded =
  /(^|\/)(node_modules|dist|coverage|\.git|\.factory)(\/|$)|^tools\/oxlint\/(anti-slop|oxlint-plugin-jev)\/|^prototypes\/software-factory\/web-foldkit\/repos\/|^reports\//

const lintable = /\.(?:[cm]?[jt]s|[jt]sx)$/

const gitLocalVariables = execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" })
  .trim()
  .split(/\r?\n/)

const gitEnvironment = (): NodeJS.ProcessEnv => {
  const env = { ...process.env }

  for (const name of gitLocalVariables) delete env[name]

  return env
}

const git = (cwd: string, args: string[], env = gitEnvironment()): string =>
  execFileSync("git", ["-C", cwd, ...args], { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })

export type SourceSnapshot = { base: string | null; files: Map<string, string> }

const isGit = (cwd: string, env = gitEnvironment()): boolean =>
  spawnSync("git", ["-C", cwd, "rev-parse", "--git-dir"], { env, stdio: "ignore" }).status === 0

const hasHead = (cwd: string, env = gitEnvironment()): boolean =>
  spawnSync("git", ["-C", cwd, "rev-parse", "--verify", "HEAD"], { env, stdio: "ignore" }).status === 0

const sourceFile = (cwd: string, file: string): boolean =>
  lintable.test(file) &&
  !excluded.test(file) &&
  existsSync(path.join(cwd, file)) &&
  lstatSync(path.join(cwd, file)).isFile()

export const sourceSnapshot = (cwd: string, fromBranch = false): SourceSnapshot => {
  const tracked = isGit(cwd)

  const base =
    tracked && hasHead(cwd)
      ? fromBranch
        ? mergeBaseFor(cwd, undefined, gitEnvironment())
        : git(cwd, ["rev-parse", "HEAD"]).trim()
      : null

  const branchChanges = new Set(
    fromBranch && base
      ? [
          ...git(cwd, ["diff", "--relative", "--name-only", "-z", "--diff-filter=ACMR", base]).split("\0"),
          ...git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0"),
        ]
      : [],
  )

  const paths = tracked
    ? git(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0")
    : [...new Bun.Glob("**/*").scanSync({ cwd, onlyFiles: true, followSymlinks: false })]

  const files = new Map(
    [...new Set(paths)].flatMap((file) =>
      (!fromBranch || base !== null) && !branchChanges.has(file) && sourceFile(cwd, file)
        ? [
            [
              file,
              createHash("sha256")
                .update(readFileSync(path.join(cwd, file)))
                .digest("hex"),
            ] as const,
          ]
        : [],
    ),
  )

  return { base, files }
}

export const changedSources = (before: SourceSnapshot, after: SourceSnapshot): string[] =>
  [...after.files].flatMap(([file, hash]) => (before.files.get(file) === hash ? [] : [file]))

type LintOptions = {
  base?: string | null | undefined
  files?: string[] | undefined
  jev?: boolean | undefined
  gitDir?: string | undefined
}

const mergeBaseFor = (cwd: string, base: LintOptions["base"], env: NodeJS.ProcessEnv): string | null => {
  if (!isGit(cwd, env) || !hasHead(cwd, env)) return null

  const selected =
    base ||
    process.env.ANTI_SLOP_BASE ||
    ["origin/main", "origin/master", "main", "master", "HEAD"].find(
      (ref) =>
        spawnSync("git", ["-C", cwd, "rev-parse", "--verify", `${ref}^{commit}`], { env, stdio: "ignore" }).status ===
        0,
    )

  if (!selected) throw new Error("anti-slop: no base commit; create an initial commit or pass --base")

  return git(cwd, ["merge-base", selected, "HEAD"], env).trim()
}

const Package = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
})

const usesEffect = (cwd: string, file: string): boolean => {
  let dir = path.dirname(path.resolve(cwd, file))

  while (dir === path.resolve(cwd) || dir.startsWith(`${path.resolve(cwd)}${path.sep}`)) {
    const manifest = path.join(dir, "package.json")

    if (existsSync(manifest)) {
      const pkg = Schema.decodeUnknownSync(Package)(JSON.parse(readFileSync(manifest, "utf8")))

      return Boolean(pkg.dependencies?.effect || pkg.devDependencies?.effect)
    }

    const parent = path.dirname(dir)

    if (parent === dir) break

    dir = parent
  }

  return false
}

type LintMode = "ast" | "jev"

type LintEnvironment = { cwd: string; files: string[]; base: string | null; mode: LintMode; env: NodeJS.ProcessEnv }

const lintEnvironment = ({ cwd, files, base, mode, env }: LintEnvironment): NodeJS.ProcessEnv => {
  env.ANTI_SLOP_BASE = base ?? ""
  env.JEV_CHANGED_BASE = base ?? ""
  delete env.ANTI_SLOP_MODE
  delete env.JEV_MODE

  if (!base) {
    env.ANTI_SLOP_MODE = "all"
    env.JEV_MODE = "all"
  }

  env.ANTI_SLOP_JEV = mode === "jev" ? "1" : "0"

  if (mode === "jev") {
    const oversized = files.find((file) => readFileSync(path.join(cwd, file), "utf8").length > maxJevSnippetChars)

    if (oversized)
      throw new Error(
        `anti-slop: ${oversized} exceeds the Jev source limit (${maxJevSnippetChars} characters); split the file before review`,
      )

    const key = userEnv("TYPESAFE_API_KEY") ?? userEnv("TYPESAFE_AI_API_KEY")

    if (!key)
      throw new Error("anti-slop: no TYPESAFE_API_KEY in the environment or private ~/.config/trellage/.env.local")

    env.TYPESAFE_API_KEY = key
    env.CI = "true"
  }

  return env
}

const executeLint = async (cwd: string, files: string[], env: NodeJS.ProcessEnv): Promise<string> => {
  const bin = path.join(root, "node_modules", ".bin", process.platform === "win32" ? "oxlint.exe" : "oxlint")

  try {
    const dependencies = [import.meta.resolve("@oxlint/plugins")]

    if (env.ANTI_SLOP_JEV === "1") dependencies.push(import.meta.resolve("oxlint-plugin-jev"))

    if (!existsSync(bin) || dependencies.some((entry) => !existsSync(fileURLToPath(entry))))
      throw new Error("lint dependency is missing")
  } catch (cause) {
    throw new Error("anti-slop: lint dependencies are missing; run mise run quality:setup in Trellage", { cause })
  }

  const proc = Bun.spawn(
    [
      bin,
      "--threads",
      "1",
      // Other formatters can omit Jev request error details.
      "--format",
      "default",
      "--config",
      path.join(root, "tools/oxlint/config.mjs"),
      "--disable-nested-config",
      "--",
      ...files.map((file) => `./${file}`),
    ],
    { cwd, env, stdout: "pipe", stderr: "pipe", timeout: 300_000 },
  )

  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])

  if (code !== 0) throw new Error(`anti-slop exited ${code}\n${stdout}${stderr}`)

  if (stderr.includes("matches exceeded maxMatchesPerFile="))
    throw new Error(`anti-slop: Jev did not review every match\n${stdout}${stderr}`)

  return stdout + stderr
}

export const runAntiSlop = (cwd: string, options: LintOptions = {}): Promise<string> =>
  Effect.runPromise(
    Effect.tryPromise({
      try: async () => {
        const env = gitEnvironment()

        if (options.gitDir) {
          env.GIT_DIR = options.gitDir
          env.GIT_WORK_TREE = cwd
        }

        const base = mergeBaseFor(cwd, options.base, env)

        const changed = base
          ? [
              ...git(cwd, ["diff", "--relative", "--name-only", "-z", "--diff-filter=ACMR", base], env).split("\0"),
              ...git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"], env).split("\0"),
            ]
          : [...sourceSnapshot(cwd).files.keys()]

        const changedSet = new Set(changed)

        const selected = options.files ? options.files.filter((file) => !base || changedSet.has(file)) : changed

        const files = [...new Set(selected)].filter((file) => sourceFile(cwd, file))

        if (!files.length) return "anti-slop: no changed JavaScript or TypeScript files."

        const environment = lintEnvironment({ cwd, files, base, mode: options.jev ? "jev" : "ast", env })

        const effectFiles = files.filter((file) => usesEffect(cwd, file))

        const effectSet = new Set(effectFiles)

        const groups = [
          { files: effectFiles, effect: "1" },
          { files: files.filter((file) => !effectSet.has(file)), effect: "0" },
        ]

        const diagnostics = await Promise.all(
          groups.flatMap((group) =>
            group.files.length
              ? [executeLint(cwd, group.files, { ...environment, ANTI_SLOP_EFFECT: group.effect })]
              : [],
          ),
        )

        return diagnostics.join("\n")
      },
      catch: (error) => error,
    }),
  )

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      args: process.argv.slice(2),
      options: {
        repo: { type: "string" },
        base: { type: "string" },
        jev: { type: "boolean" },
        "git-dir": { type: "string" },
      },
      allowPositionals: true,
    })

    console.log(
      await runAntiSlop(path.resolve(values.repo ?? "."), {
        base: values.base,
        jev: values.jev,
        files: positionals.length ? positionals : undefined,
        gitDir: values["git-dir"],
      }),
    )
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  }
}
