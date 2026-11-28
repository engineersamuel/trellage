// Windows sets USERPROFILE, not HOME, and factory code builds config and state paths from HOME. Import this module
// first, so every later module and every spawned worker sees it.
import { homedir } from "node:os"

if (process.platform === "win32") process.env.HOME ||= homedir()
