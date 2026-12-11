import { lstatSync, readFileSync } from "node:fs"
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
      const st = lstatSync(file)

      if (!st.isFile()) continue

      if (!ownerOnly(file, st.mode)) {
        console.warn(`trellage: ignoring environment file without owner-only access: ${file}`)

        continue
      }

      const value = parseEnv(readFileSync(file, "utf8"))[name]?.trim()

      if (value) return value
    } catch (cause) {
      const error = fileError(cause)

      if (Option.isNone(error) || error.value.code !== "ENOENT")
        console.warn(`trellage: could not read private environment file: ${file}`)
    }
  }

  return undefined
}
