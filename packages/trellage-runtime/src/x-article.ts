import { execFile } from "node:child_process"

export const xPostId = (input: string): string => {
  if (/^\d+$/.test(input)) return input
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new Error("Expected an X post ID or an x.com/twitter.com status URL")
  }
  const id = url.pathname.match(/^\/(?:[^/]+\/status|i\/web\/status)\/(\d+)\/?$/)?.[1]
  if (
    url.protocol !== "https:" ||
    !/^(?:(?:www|mobile)\.)?(?:x|twitter)\.com$/.test(url.hostname) ||
    url.username ||
    url.password ||
    url.port ||
    !id
  ) {
    throw new Error("Expected an X status URL; for /i/article/ links, supply the containing post's ID")
  }
  return id
}

const field = (value: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>(
    (at, key) =>
      typeof at === "object" && at !== null && key in at ? (at as Record<string, unknown>)[key] : undefined,
    value,
  )

const filled = (value: unknown): value is string => typeof value === "string" && value.trim() !== ""

/** The full text: an Article's plain_text, else a long post's note_tweet text, else the post's text. */
export const xArticleBody = (output: string): string => {
  let response: unknown
  try {
    response = JSON.parse(output)
  } catch {
    throw new Error("xurl returned invalid JSON")
  }
  const body = [
    field(response, "data", "article", "plain_text"),
    field(response, "data", "note_tweet", "text"),
    field(response, "data", "text"),
  ].find(filled)
  if (!body) throw new Error("No post or Article body returned by X; check the post ID and app access")
  return body
}

export const xurlAuthSteps = (app: string): string =>
  [
    `X authentication for xurl app "${app}" is missing or expired. Ask the user to run, in their own terminal:`,
    "  1. xurl auth status        (the app must be listed)",
    `  2. xurl auth oauth2 --app ${app}   (add --headless on a machine without a browser)`,
    '  3. xurl auth status        (the app\'s "oauth2:" line must show a user, not "(none)")',
    `If "${app}" is not listed, first register it: xurl auth apps add ${app} --client-id ... --client-secret ...`,
    "On Windows use xurl.cmd. Agents must not run these login commands themselves.",
  ].join("\n")

/** Null when `status` (xurl auth status) shows an OAuth2 user for `app`; otherwise why it does not. */
export const xurlAuthProblem = (status: string, app: string): string | null => {
  const lines = status.replace(/\r/g, "").split("\n")
  const header = (line: string) => /^\s{0,2}(?:▸\s*)?\S/.test(line) && !/^\s{3,}/.test(line)
  const start = lines.findIndex((line) => header(line) && line.replace(/^\s*(?:▸\s*)?/, "").split(/\s+/)[0] === app)
  if (start < 0) return `xurl app "${app}" is not registered`
  const end = lines.findIndex((line, i) => i > start && header(line) && line.trim() !== "")
  const oauth2 = lines
    .slice(start + 1, end < 0 ? undefined : end)
    .find((line) => /^\s*oauth2:/.test(line))
    ?.replace(/^\s*oauth2:\s*/, "")
    .trim()
  return !oauth2 || /^\(none\)|^[–-]$/.test(oauth2) ? `xurl app "${app}" has no OAuth2 user token` : null
}

const plain = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "").trim()

const windowsRequest = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "$a = ($env:TRELLAGE_XURL_ARGS | ConvertFrom-Json)",
  "& xurl.cmd @a",
  "exit $LASTEXITCODE",
].join("; ")

/** Runs the host's xurl (xurl.cmd through PowerShell on Windows) with no stdin, so it cannot prompt. */
const xurl = (args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> => {
  const windows = process.platform === "win32"
  return new Promise((resolve) => {
    const child = execFile(
      windows ? "powershell.exe" : "xurl",
      windows ? ["-NoProfile", "-NonInteractive", "-Command", windowsRequest] : args,
      {
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, TRELLAGE_XURL_ARGS: JSON.stringify(args) },
      },
      (error, stdout, stderr) =>
        resolve({
          ok: !error,
          stdout,
          stderr: plain(stderr) || (error ? plain(error.message) : ""),
        }),
    )
    child.stdin?.end()
  })
}

/**
 * Uses the host's xurl credentials, never an agent's isolated HOME or a copied token. Fails before the request
 * when the app has no OAuth2 token (xurl would otherwise start a browser login), with steps for the user.
 */
export const readXArticle = async (input: string, app = process.env.XURL_APP ?? "engineersamwell"): Promise<string> => {
  const id = xPostId(input)
  if (!app.trim()) throw new Error("xurl app must not be empty")
  const status = await xurl(["auth", "status"])
  if (!status.ok)
    throw new Error(`xurl is not usable: ${status.stderr}\nInstall xurl and authenticate it.\n${xurlAuthSteps(app)}`)
  const problem = xurlAuthProblem(status.stdout, app)
  if (problem) throw new Error(`${problem}.\n${xurlAuthSteps(app)}`)
  const r = await xurl(["--app", app, "--auth", "oauth2", `/2/tweets/${id}?tweet.fields=article,note_tweet`])
  const authFailed = /\b401\b|unauthori[sz]ed|auth error|token/i
  if (!r.ok) {
    throw new Error(`xurl request failed: ${r.stderr}${authFailed.test(r.stderr) ? `\n${xurlAuthSteps(app)}` : ""}`)
  }
  if (authFailed.test(r.stdout) && !r.stdout.includes('"data"')) {
    throw new Error(`X rejected the request: ${plain(r.stdout).slice(0, 300)}\n${xurlAuthSteps(app)}`)
  }
  return xArticleBody(r.stdout)
}

const STATUS_URL =
  /https:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/(?:[A-Za-z0-9_]+\/status|i\/web\/status)\/\d+\/?/g

/** The distinct X status URLs cited in `text`. */
export const xStatusUrls = (text: string): string[] => [...new Set(text.match(STATUS_URL) ?? [])]
