import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { userEnv } from "../src/user-env.ts"

test.skipIf(process.platform === "win32")("private environment reads the checked file if its path is replaced", () => {
  const root = fs.mkdtempSync(path.join(tmpdir(), "trellage-env-race-"))
  const dir = path.join(root, "trellage")

  fs.mkdirSync(dir)

  const file = path.join(dir, ".env.local")
  const replacement = path.join(dir, "replacement")

  fs.writeFileSync(file, "TEST_KEY=checked\n", { mode: 0o600 })
  fs.writeFileSync(replacement, "TEST_KEY=unchecked\n", { mode: 0o644 })

  const read = fs.readFileSync

  const replaceAndRead = (...args: Parameters<typeof read>): ReturnType<typeof read> => {
    fs.renameSync(replacement, file)

    return read(...args)
  }

  // SAFETY: Forwarding the original arguments and result preserves every readFileSync overload.
  const reading = spyOn(fs, "readFileSync").mockImplementationOnce(replaceAndRead as typeof fs.readFileSync)

  try {
    expect(userEnv("TEST_KEY", { XDG_CONFIG_HOME: root })).toBe("checked")
  } finally {
    reading.mockRestore()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
