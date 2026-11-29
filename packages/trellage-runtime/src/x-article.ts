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

export const xArticleBody = (output: string): string => {
  let response: unknown
  try {
    response = JSON.parse(output)
  } catch {
    throw new Error("xurl returned invalid JSON")
  }
  const body =
    typeof response === "object" &&
    response !== null &&
    "data" in response &&
    typeof response.data === "object" &&
    response.data !== null &&
    "article" in response.data &&
    typeof response.data.article === "object" &&
    response.data.article !== null &&
    "plain_text" in response.data.article
      ? response.data.article.plain_text
      : undefined
  if (typeof body !== "string" || !body.trim()) {
    throw new Error("No Article body returned by X; check the post ID, app access and OAuth2 authentication")
  }
  return body
}

const windowsRequest = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  '& xurl.cmd --app $env:TRELLAGE_XURL_APP --auth oauth2 ("/2/tweets/" + $env:TRELLAGE_XURL_POST_ID + "?tweet.fields=article")',
  "exit $LASTEXITCODE",
].join("; ")

/** Uses the host's xurl credentials, never an agent's isolated HOME or a copied token. */
export const readXArticle = (input: string, app = process.env.XURL_APP ?? "engineersamwell"): Promise<string> => {
  const id = xPostId(input)
  if (!app.trim()) throw new Error("xurl app must not be empty")
  const windows = process.platform === "win32"
  return new Promise((resolve, reject) => {
    execFile(
      windows ? "powershell.exe" : "xurl",
      windows
        ? ["-NoProfile", "-NonInteractive", "-Command", windowsRequest]
        : ["--app", app, "--auth", "oauth2", `/2/tweets/${id}?tweet.fields=article`],
      {
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, TRELLAGE_XURL_APP: app, TRELLAGE_XURL_POST_ID: id },
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`xurl request failed: ${stderr.trim() || error.message}`))
          return
        }
        try {
          resolve(xArticleBody(stdout))
        } catch (parseError) {
          reject(parseError)
        }
      },
    )
  })
}
