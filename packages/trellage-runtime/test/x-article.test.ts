import { afterEach, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { readXArticle, xArticleBody, xPostId } from "../src/x-article.ts"

const roots: string[] = []
const originalPath = process.env.PATH
const originalApp = process.env.XURL_APP
afterEach(() => {
  process.env.PATH = originalPath
  if (originalApp === undefined) delete process.env.XURL_APP
  else process.env.XURL_APP = originalApp
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("resolves containing post IDs without treating article IDs or other hosts as posts", () => {
  for (const input of [
    "2118818552765436398",
    "https://x.com/user/status/2118818552765436398?s=20",
    "https://twitter.com/i/web/status/2118818552765436398",
    "https://mobile.twitter.com/user/status/2118818552765436398/",
  ]) {
    expect(xPostId(input)).toBe("2118818552765436398")
  }
  for (const input of [
    "https://x.com/i/article/2118818552765436398",
    "https://x.com.evil.test/user/status/123",
    "https://user@x.com/user/status/123",
    "https://x.com/user/status/123/extra",
    "123; xurl token",
  ]) {
    expect(() => xPostId(input)).toThrow()
  }
})

test("requires the full article body and preserves its text rather than a post preview", () => {
  const body = "Full article.\n\nSecond paragraph."
  expect(xArticleBody(JSON.stringify({ data: { text: "Preview", article: { plain_text: body } } }))).toBe(body)
  expect(() => xArticleBody("<html>login</html>")).toThrow("invalid JSON")
  for (const response of [
    null,
    { errors: [{ message: "Unauthorized" }] },
    { data: { text: "Preview only" } },
    { data: { article: { plain_text: " \n " } } },
    { data: { article: { plain_text: 42 } } },
  ]) {
    expect(() => xArticleBody(JSON.stringify(response))).toThrow("No Article body returned")
  }
})

const fakeXurl = (fail = false): void => {
  const root = mkdtempSync(path.join(tmpdir(), "trellage-xurl-"))
  roots.push(root)
  const windows = process.platform === "win32"
  const file = path.join(root, windows ? "xurl.cmd" : "xurl")
  const body = windows
    ? [
        "@echo off",
        'if not "%~1"=="--app" exit /b 2',
        'if not "%~2"=="fixture-app" exit /b 3',
        'if not "%~3"=="--auth" exit /b 4',
        'if not "%~4"=="oauth2" exit /b 5',
        'if not "%~5"=="/2/tweets/123?tweet.fields" exit /b 6',
        'if not "%~6"=="article" exit /b 6',
        ...(fail
          ? ["echo fixture authentication failed 1>&2", "exit /b 7"]
          : ['echo {"data":{"text":"preview","article":{"plain_text":"full body"}}}']),
      ].join("\r\n")
    : [
        "#!/bin/sh",
        '[ "$1" = "--app" ] && [ "$2" = "fixture-app" ] && [ "$3" = "--auth" ] && [ "$4" = "oauth2" ] &&',
        '[ "$5" = "/2/tweets/123?tweet.fields=article" ] || exit 2',
        ...(fail
          ? ["echo 'fixture authentication failed' >&2", "exit 7"]
          : ['printf \'%s\\n\' \'{"data":{"text":"preview","article":{"plain_text":"full body"}}}\'']),
      ].join("\n")
  writeFileSync(file, `${body}\n`)
  chmodSync(file, 0o755)
  process.env.PATH = `${root}${path.delimiter}${originalPath ?? ""}`
}

test("invokes the host xurl wrapper with explicit app, OAuth2 and article fields", async () => {
  fakeXurl()
  process.env.XURL_APP = "fixture-app"
  expect(await readXArticle("https://x.com/user/status/123")).toBe("full body")
  process.env.XURL_APP = "wrong-app"
  expect(await readXArticle("123", "fixture-app")).toBe("full body")
})

test("surfaces a failed authenticated request instead of returning a preview or empty success", async () => {
  fakeXurl(true)
  await expect(readXArticle("123", "fixture-app")).rejects.toThrow("fixture authentication failed")
})
