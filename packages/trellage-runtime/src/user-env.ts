import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs"
import path from "node:path"
import { parseEnv } from "node:util"
import { Option, Schema } from "effect"
import { assertWindowsPermissions } from "./windows-permissions.ts"

const ownerOnly = (file: string, mode: number): boolean => {
  if (process.platform !== "win32") return (mode & 0o077) === 0

  try {
    assertWindowsPermissions(file, true)

    return true
  } catch {
    console.warn(`trellage: private environment ACL check failed: ${file}`)

    return false
  }
}

const fileError = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }))

/** Process environment, then owner-only ~/.config/trellage/.env.local and .env. Never log values. */
export const userEnv = (name: string, env = process.env): string | undefined => {
  const inherited = env[name]?.trim()

  if (inherited) return inherited

  const dir = env.XDG_CONFIG_HOME
    ? path.join(env.XDG_CONFIG_HOME, "trellage")
    : path.join(env.HOME ?? "", ".config", "trellage")

  for (const file of [".env.local", ".env"].map((entry) => path.join(dir, entry))) {
    try {
      const descriptor = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))

      try {
        const st = fstatSync(descriptor)
        const entry = process.platform === "win32" ? lstatSync(file) : st

        if (!entry.isFile() || entry.dev !== st.dev || entry.ino !== st.ino) {
          console.warn(`trellage: ignoring replaced or nonregular private environment file: ${file}`)

          continue
        }

        if (!ownerOnly(file, st.mode)) {
          console.warn(`trellage: ignoring environment file without owner-only access: ${file}`)

          continue
        }

        const value = parseEnv(readFileSync(descriptor, "utf8"))[name]?.trim()

        if (value) return value
      } finally {
        closeSync(descriptor)
      }
    } catch (cause) {
      const error = fileError(cause)

      if (Option.isNone(error) || error.value.code !== "ENOENT")
        console.warn(`trellage: could not read private environment file: ${file}`)
    }
  }

  return undefined
}
