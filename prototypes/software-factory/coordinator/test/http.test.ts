import { expect, test } from "bun:test"
import { makeHttpHandler } from "../src/http.ts"

test("HTTP dispatcher preserves routing and CORS outside the protected Todo routes", async () => {
  const handle = makeHttpHandler(
    [
      ["GET", /^\/api\/info$/, () => Response.json({ ready: true })],
      ["POST", /^\/api\/draftsmanship\/([^/]+)$/, (_req, _url, [id]) => Response.json({ id })],
    ],
    "http://localhost:5174/",
    "127.0.0.1:7700",
  )
  const request = (pathname: string, method = "GET") =>
    handle(
      new Request(`http://127.0.0.1:7700${pathname}`, {
        method,
        headers: { Origin: "https://other.test" },
      }),
    )
  const info = await request("/api/info")
  expect(await info.json()).toEqual({ ready: true })
  expect(info.headers.get("access-control-allow-origin")).toBe("*")
  const decoded = await request("/api/draftsmanship/a%20b", "POST")
  expect(await decoded.json()).toEqual({ id: "a b" })
  const preflight = await request("/api/info", "OPTIONS")
  expect(preflight.status).toBe(204)
  expect(preflight.headers.get("access-control-allow-methods")).toBe("*")
  expect((await request("/api/info", "POST")).status).toBe(404)
  expect((await request("/unknown")).status).toBe(404)
})

test("HTTP dispatcher guards Todo and thread reads and permits the OAuth return navigation", async () => {
  let calls = 0
  const handle = makeHttpHandler(
    [
      [
        "GET",
        /^\/api\/(?:todo\/.*|threads\/get(?:\/.*)?)$/,
        () => {
          calls++
          return Response.json({ ok: true })
        },
      ],
    ],
    "http://localhost:5174/",
    "127.0.0.1:7700",
  )
  for (const pathname of [
    "/api/todo",
    "/api/todo/status",
    "/api/todo/ticktick/callback?code=c&state=s",
    "/api/threads/get",
    "/api/threads/get/imported",
  ]) {
    const denied = await handle(
      new Request(`http://127.0.0.1:7700${pathname}`, {
        headers: { Origin: "https://foreign.test" },
      }),
    )
    expect(denied.status).toBe(403)
  }
  expect(calls).toBe(0)
  const callback = await handle(
    new Request("http://127.0.0.1:7700/api/todo/ticktick/callback?code=c&state=s", {
      headers: { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate" },
    }),
  )
  expect(await callback.json()).toEqual({ ok: true })
  expect(callback.headers.has("access-control-allow-origin")).toBe(false)
  expect(calls).toBe(1)
})

test("cost endpoints keep their payloads and first-match precedence", async () => {
  let shadowed = 0
  const totals = { conversations: 2, usd: 1.25 }
  const run = { id: "thread-1", usd: 0.75 }
  const handle = makeHttpHandler(
    [
      ["GET", /^\/api\/costs$/, () => Response.json(totals)],
      [
        "GET",
        /^\/api\/costs\/([^/]+)$/,
        (_req, _url, [id]) =>
          id === run.id ? Response.json(run) : Response.json({ error: `no repo conversation ${id}` }, { status: 404 }),
      ],
      [
        "GET",
        /^\/api\/costs$/,
        () => {
          shadowed++
          return Response.json({ shadowed: true })
        },
      ],
      [
        "GET",
        /^\/api\/costs\/([^/]+)$/,
        () => {
          shadowed++
          return Response.json({ shadowed: true })
        },
      ],
    ],
    "http://localhost:5174/",
    "127.0.0.1:7700",
  )

  const request = (pathname: string) => handle(new Request(`http://127.0.0.1:7700${pathname}`))
  expect(await (await request("/api/costs")).json()).toEqual(totals)
  expect(await (await request("/api/costs/thread-1")).json()).toEqual(run)
  const missing = await request("/api/costs/missing")
  expect(missing.status).toBe(404)
  expect(await missing.json()).toEqual({ error: "no repo conversation missing" })
  expect(shadowed).toBe(0)
})
