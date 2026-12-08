import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { access, mkdtemp, rm, unlink } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseRunArguments, runNative } from "@trellage/runtime/native-run"
import { createRuntimeAdmission } from "./exhaustive-runtime-admission.ts"
import { createCleanRunWorld } from "./exhaustive-clean-run-world.ts"

test("runtime mocks reject model commands, missing guards, and incorrect lifecycle state", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "trellage-runtime-admission-"))
  try {
    const fixture = await createRuntimeAdmission(root, root, path.join(root, "inert-model"))
    const environment = { HOME: root, TRELLAGE_TEST_OFFLINE: "1", TRELLAGE_TRX_OMP_ADAPTER: "1" }
    for (const binary of Object.values(fixture.binaries)) {
      for (const args of [[], ["exec", "fixture prompt"], ["_trx-admit", "unknown"], ["setup", "default", "extra"]]) {
        const result = spawnSync(binary, args, { env: environment, encoding: "utf8" })
        expect(result.status).toBe(97)
        expect(result.stdout).toBe("")
      }
      expect(spawnSync(binary, [], { env: { HOME: root }, encoding: "utf8" }).status).toBe(97)
      for (const key of ["HOME", "TRELLAGE_TEST_OFFLINE"]) {
        const missing: NodeJS.ProcessEnv = { ...environment }
        delete missing[key]
        const args = binary === fixture.binaries.omp ? ["_trx-admit", "local"] : ["setup", "default"]
        const result = spawnSync(binary, args, { env: missing, encoding: "utf8" })
        expect(result.status).toBe(97)
        expect(result.stdout).toBe("")
      }
    }
    expect(
      spawnSync(fixture.binaries.omp!, ["_trx-admit", "default"], {
        env: { ...environment, TRELLAGE_TRX_OMP_ADAPTER: "0" },
      }).status,
    ).toBe(97)
    expect(await fixture.calls()).toEqual([])
    for (const profile of ["default", "local"]) {
      const result = spawnSync(fixture.binaries.omp!, ["_trx-admit", profile], { env: environment, encoding: "utf8" })
      expect(result.status).toBe(0)
      const metadata = JSON.parse(result.stdout)
      expect(metadata.ompProfile).toBe(profile === "default" ? "trellage-copilot-native" : "trellage-qwen-local")
      expect(metadata.copilotCredentialFile).toBe(profile === "default" ? fixture.credential : null)
      if (profile === "default") await unlink(fixture.credential)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test(`omp uses real admission/runtime validation and an inert final spawner`, async () => {
  const world = await createCleanRunWorld()
  try {
    const fixture = await createRuntimeAdmission(
      world.root,
      world.home,
      world.dependencies.environment!.TRELLAGE_CODEX_BIN!,
    )
    const environment = {
      ...world.dependencies.environment,
      ...fixture.environment,
      TRELLAGE_CONFIG: fileURLToPath(new URL("../config.example.toml", import.meta.url)),
    }
    for (let turn = 0; turn < 2; turn++) {
      expect(
        await runNative(parseRunArguments(["omp", "--no-always", "--", "fixture prompt"]), {
          ...world.dependencies,
          environment,
          refreshHarness: async () => undefined,
        }),
      ).toBe(23)
      const launch = world.launches.at(-1)!.launch
      expect(launch.args.at(-1)).toBe("fixture prompt")
      expect(launch.command).toBe(fixture.executable)
      expect(launch.env.COPILOT_GITHUB_TOKEN).toBe("fixture-copilot-token")
      expect(launch.env.GH_TOKEN).toBeNull()
      await expect(access(fixture.credential)).rejects.toMatchObject({ code: "ENOENT" })
    }
    expect(world.launches).toHaveLength(2)
    expect(world.unexpected).toEqual([])
    expect(await world.discoveries()).toEqual([])
    expect(await fixture.calls()).toEqual([
      { role: "omp", args: ["_trx-admit", "default"] },
      { role: "omp", args: ["_trx-admit", "default"] },
    ])
  } finally {
    await world.close()
  }
})
