// Small coordinator helpers with no factory state: folder and base of a conversation, UI format, repo root.
import { execFileSync } from "node:child_process"
import { currentBase, GENERAL } from "./folders.ts"
import { loadPrompt } from "./prompt.ts"
import { subId, type Thread } from "./threads.ts"

// Both UIs share one coordinator session, so every turn says which format the
// current UI renders. Without this the agent copies the format of earlier turns.
export const uiFormat = (p: string, answer: string | null) =>
  `${p}\n\n${loadPrompt(answer === "openui" ? "ui-format-openui" : "ui-format-markdown")}`

/** Folder a browser picked for new conversations (cookie sf_folder), so both UIs need no API change. */
export const cookieFolder = (req: Request): string =>
  req.headers.get("cookie")?.match(/(?:^|;\s*)sf_folder=([\w-]+)/)?.[1] ?? GENERAL.id

/** The conversation's base now: it follows the branch after a rebase (gates, reviews and diffs use it). */
export const baseOf = (t: Thread): string | undefined =>
  t.base && t.worktree ? currentBase(t.worktree, t.base, t.prBase) : t.base

export const repoRoot = (dir: string) => {
  try {
    return execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
    }).trim()
  } catch {
    return dir
  }
}

/** The sub-coordinator that runs a tournament: the agent of its conversation. */
export const tournamentOwner = (t: { threadId?: string; id: string }) =>
  t.threadId ? subId(t.threadId) : `tournament-${t.id}`
