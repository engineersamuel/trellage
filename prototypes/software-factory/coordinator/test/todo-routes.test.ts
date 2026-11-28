import { afterEach, expect, test } from "bun:test"
import { removeTempRoot } from "./tempRoot.ts"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer as SdkMcpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { TOOL_INPUTS, toWire, type ToolName } from "./ticktick-wire.ts"
import { Effect } from "effect"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { makeDrafts } from "../src/drafts.ts"
import { makeGoalPage } from "../src/goalPage.ts"
import { makeGoals } from "../src/goals.ts"
import { makeHttpHandler } from "../src/http.ts"
import { Threads, type Thread } from "../src/threads.ts"
import { CosState } from "../src/cos.ts"
import { createTodoDraft } from "../src/todo/draft.ts"
import { makeTodoLifecycle, type PendingTodoRelease, type TodoLifecycleActions } from "../src/todo/lifecycle.ts"
import { makeTodoRoutes } from "../src/todo/routes.ts"
import { makeTodoPrSweep } from "../src/todo/pr-sweep.ts"
import { prEvent, prState, repoPrs, type PrState } from "../src/cos.ts"
import type { TodoTask, TodoTaskWithComments } from "../src/todo/source.ts"
import { inMemoryTokenStore } from "../src/todo/ticktick-auth.ts"
import { makeTickTickTodoSource } from "../src/todo/ticktick.ts"

const roots: string[] = []
const servers: SdkMcpServer[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
  for (const root of roots.splice(0)) removeTempRoot(root)
})

const root = () => {
  const value = mkdtempSync(path.join(tmpdir(), "sf-todo-routes-test-"))
  roots.push(value)
  return value
}

const task: TodoTask = {
  id: "task-1",
  projectId: "list-1",
  title: "Ship AC-3",
  content: "Implement the proof",
}

type ToolCall = { name: string; arguments: Record<string, unknown> }
type ToolReply = { structuredContent: Record<string, unknown> } | { isError: true; text: string } | undefined
type DraftSource = {
  lists(): Promise<{ id: string; name: string }[]>
  task(id: string): Promise<TodoTaskWithComments>
}

const fakeTickTick = async (handle?: (call: ToolCall, index: number) => ToolReply | Promise<ToolReply>) => {
  const calls: ToolCall[] = []
  const postedComments = ["Keep the checklist"]
  const server = new SdkMcpServer({ name: "todo-routes", version: "1" })
  for (const name of Object.keys(TOOL_INPUTS) as ToolName[]) {
    server.registerTool(name, { inputSchema: TOOL_INPUTS[name] }, async (args: Record<string, unknown>) => {
      const call = { name, arguments: args as Record<string, unknown> }
      calls.push(call)
      const handled = await handle?.(call, calls.length - 1)
      const reply = handled ?? {
        structuredContent:
          name === "list_projects"
            ? { projects: [{ id: "list-1", name: "Work" }] }
            : name === "get_task_by_id"
              ? { task }
              : name === "get_comment"
                ? { comments: postedComments.map((content) => ({ content })) }
                : {},
      }
      if (name === "add_comment" && !("isError" in reply)) postedComments.push(String(args.title))
      if ("isError" in reply) {
        return { isError: true as const, content: [{ type: "text" as const, text: reply.text }] }
      }
      const structuredContent = toWire(name, reply.structuredContent)
      return { structuredContent, content: [{ type: "text" as const, text: JSON.stringify(structuredContent) }] }
    })
  }
  const [client, remote] = InMemoryTransport.createLinkedPair()
  await server.connect(remote)
  servers.push(server)
  const store = inMemoryTokenStore()
  await store.set({
    clientId: "client",
    redirectUri: "http://factory.test/callback",
    accessToken: "offline-fixture-token",
  })
  const source = makeTickTickTodoSource({
    accessToken: async () => (await store.get())?.accessToken ?? "",
    transportFactory: () => client,
  })
  return { source, calls }
}

const eventually = async (check: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error("condition was not reached")
}

type HarnessOptions = {
  actions?: Partial<TodoLifecycleActions>
  createDraft?: (folderId: string, link: { source: "ticktick"; listId: string; taskId: string }) => Promise<Thread>
  draftSource?: DraftSource
  discardTimeout?: number
}

const makeHarness = (options: HarnessOptions = {}) => {
  const stateRoot = root()
  const threads = new Threads(stateRoot)
  const folder = threads.addFolder(process.cwd())
  const calls: string[] = []
  const pending = new CosState(stateRoot).map<PendingTodoRelease>("todo-release")
  const actions: TodoLifecycleActions = {
    task: async () => task,
    claim: async (_task, url) => void calls.push(`claim ${url}`),
    note: async (_task, text) => void calls.push(text),
    release: async (_task, reason) => void calls.push(`release ${reason}`),
    complete: async (_task, url) => void calls.push(`complete ${url}`),
    ...options.actions,
  }
  const lifecycle = makeTodoLifecycle({
    threads,
    pending,
    actions,
    threadUrl: (id) => `http://factory.test/?thread=${id}`,
    changed: () => undefined,
    onError: (_id, message) => void calls.push(message),
  })
  const drafts = makeDrafts({
    threads,
    createThread: (prompt, folderId) => {
      void prompt
      return threads.create("Todo draft", folderId, () => ({
        worktree: "/repo",
        branch: "topic",
        base: "main",
      }))
    },
    spawn: async () => ({ id: "worker" }),
    isRunning: () => false,
    stopOwned: async () => undefined,
    discard: async (thread) => void threads.delete(thread.id),
    deliver: async () => undefined,
    enhance: async () => [],
    changed: () => undefined,
    onRun: (id) => lifecycle.run(id),
    beforeDiscard: (thread) => lifecycle.discard(thread, "draft discarded"),
  })
  const routes = makeTodoRoutes({
    enabled: () => true,
    threads,
    drafts,
    createTodoDraft: (folderId, link) =>
      options.createDraft?.(folderId, link) ??
      createTodoDraft(
        {
          threads,
          drafts,
          source: options.draftSource ?? {
            lists: async () => [{ id: "list-1", name: "Work" }],
            task: async () => ({ task, comments: [{ content: "Keep the checklist" }] }),
          },
          claim: (id) => lifecycle.claim(id),
        },
        folderId,
        link,
      ),
    discard: (thread, reason) => lifecycle.discard(thread, reason, options.discardTimeout),
    deleteThread: async (id) => void threads.delete(id),
  })
  const goalPage = makeGoalPage({
    proxyUrl: () => "http://127.0.0.1:1/v1",
    folders: () => threads.folders(),
    knownSteps: () => [],
    goals: makeGoals(path.join(stateRoot, "goals"), []),
    startResearch: async () => {
      throw new Error("not in this test")
    },
    workerState: () => undefined,
    removeDraft: (id) => drafts.remove(id),
    startRun: async () => {
      throw new Error("not in this test")
    },
  })
  const handle = makeHttpHandler(
    [
      ["GET", /^\/api\/threads\/get$/, () => Response.json({ threads: threads.list(), folders: threads.folders() })],
      ["POST", /^\/api\/drafts$/, (req) => routes.create(req)],
      ["POST", /^\/api\/drafts\/([^/]+)\/run$/, (_req, _url, [id]) => routes.run(id!)],
      ["DELETE", /^\/api\/drafts\/([^/]+)$/, (_req, _url, [id]) => routes.discardDraft(id!)],
      ["DELETE", /^\/api\/threads\/delete\/([^/]+)$/, (_req, _url, [id]) => routes.deleteThread(id!)],
      ["POST", /^\/api\/goal-page\/([a-z]+(?:\/[a-z]+)?)$/, (req, _url, [name]) => goalPage.handle(req, name!)],
    ],
    "http://localhost:5174/",
    "127.0.0.1:7700",
  )
  return { stateRoot, threads, folder, calls, pending, lifecycle, drafts, routes, handle }
}

test("thread-list reads protect imported TickTick content while preserving trusted reads", async () => {
  const { folder, handle } = makeHarness()
  const created = await handle(
    new Request("http://127.0.0.1:7700/api/drafts", {
      method: "POST",
      headers: { Origin: "http://localhost:5174" },
      body: JSON.stringify({
        folderId: folder.id,
        todo: { source: "ticktick", listId: task.projectId, taskId: task.id },
      }),
    }),
  )
  expect(created.status).toBe(200)
  const thread = (await created.json()) as Thread
  const prompt = thread.draft!.versions[0]!.prompt
  expect(prompt).toContain(task.title)
  expect(prompt).toContain(task.content!)
  expect(prompt).toContain("Keep the checklist")

  const request = (headers: Record<string, string>, method = "GET") =>
    handle(new Request("http://127.0.0.1:7700/api/threads/get", { method, headers }))
  const provenances: Record<string, string>[] = [
    { Origin: "https://attacker.test" },
    { Origin: "null" },
    { Origin: "http://localhost:5174", "Sec-Fetch-Site": "cross-site" },
    { "Sec-Fetch-Site": "cross-site" },
  ]
  for (const provenance of provenances) {
    for (const method of ["GET", "OPTIONS"]) {
      const response = await request(provenance, method)
      expect(response.status).toBe(403)
      expect(response.headers.has("access-control-allow-origin")).toBe(false)
      expect(await response.text()).toBe("")
    }
  }
  for (const origin of [undefined, "http://localhost:5174", "http://127.0.0.1:7700", "http://localhost:7700"]) {
    const headers: Record<string, string> = origin ? { Origin: origin } : {}
    const response = await request(headers)
    expect(response.status).toBe(200)
    expect(response.headers.has("access-control-allow-origin")).toBe(false)
    const listing = (await response.json()) as { threads: Thread[] }
    const imported = listing.threads.find((item) => item.id === thread.id)
    expect(imported?.draft?.versions[0]?.prompt).toBe(prompt)
    expect(imported?.todo?.title).toBe(task.title)
    const preflight = await request(headers, "OPTIONS")
    expect(preflight.status).toBe(204)
    expect(preflight.headers.has("access-control-allow-origin")).toBe(false)
  }
})

test("goal-page cancellation guards TickTick release while preserving trusted cancellation", async () => {
  for (const origin of [undefined, "http://localhost:5174", "http://127.0.0.1:7700", "http://localhost:7700"]) {
    const fake = await fakeTickTick((call) =>
      call.name === "get_task_by_id"
        ? { structuredContent: { task: { ...task, tags: ["keep", "factory"] } } }
        : undefined,
    )
    const { threads, folder, drafts, handle } = makeHarness({
      actions: {
        task: (id) => Effect.runPromise(fake.source.task(id)).then((value) => value.task),
        release: (value, reason) => Effect.runPromise(fake.source.release(value, reason)),
      },
    })
    // This linked draft is not a goal-page deep run.
    const thread = drafts.create(folder.id, "Linked task")
    threads.setTodo(thread.id, {
      source: "ticktick",
      listId: task.projectId,
      taskId: task.id,
      title: task.title,
      state: "claimed",
      done: ["claim"],
    })
    const before = JSON.stringify(threads.list())
    const request = (headers: Record<string, string>, method = "POST") =>
      handle(
        new Request("http://127.0.0.1:7700/api/goal-page/deep/cancel", {
          method,
          headers: { ...headers, "Content-Type": "text/plain" },
          ...(method === "POST" ? { body: JSON.stringify({ threadId: thread.id }) } : {}),
        }),
      )
    const provenances: Record<string, string>[] = [
      { Origin: "https://attacker.test" },
      { Origin: "null" },
      { Origin: "http://localhost:5174", "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Site": "cross-site" },
    ]
    for (const provenance of provenances) {
      for (const method of ["POST", "OPTIONS"]) {
        const response = await request(provenance, method)
        expect(response.status).toBe(403)
        expect(response.headers.has("access-control-allow-origin")).toBe(false)
        expect(JSON.stringify(threads.list())).toBe(before)
        expect(fake.calls).toEqual([])
      }
    }
    const headers: Record<string, string> = origin ? { Origin: origin } : {}
    const preflight = await request(headers, "OPTIONS")
    expect(preflight.status).toBe(204)
    expect(preflight.headers.has("access-control-allow-origin")).toBe(false)
    const cancelled = await request(headers)
    expect(cancelled.status).toBe(200)
    expect(await cancelled.json()).toEqual({ ok: true })
    expect(cancelled.headers.has("access-control-allow-origin")).toBe(false)
    expect(threads.get(thread.id)).toBeUndefined()
    expect(fake.calls.find((call) => call.name === "update_task")?.arguments.task).toMatchObject({ tags: ["keep"] })
    expect(fake.calls.find((call) => call.name === "add_comment")?.arguments.title).toContain("draft discarded")
  }
})

test("HTTP draft mutations reject foreign origins before creating, claiming, running, or releasing", async () => {
  const { threads, folder, calls, handle } = makeHarness()
  const thread = threads.create("Linked draft", folder.id)
  threads.setTodo(thread.id, {
    source: "ticktick",
    listId: task.projectId,
    taskId: task.id,
    title: task.title,
    state: "claimed",
    done: ["claim"],
  })
  const before = JSON.stringify(threads.list())
  const provenances: Record<string, string>[] = [
    { Origin: "https://attacker.test" },
    { Origin: "null" },
    { Origin: "http://localhost:5174", "Sec-Fetch-Site": "cross-site" },
    { "Sec-Fetch-Site": "cross-site" },
  ]
  for (const provenance of provenances) {
    for (const [method, pathname] of [
      ["POST", "/api/drafts"],
      ["POST", `/api/drafts/${thread.id}/run`],
      ["DELETE", `/api/drafts/${thread.id}`],
      ["DELETE", `/api/threads/delete/${thread.id}`],
      ["OPTIONS", "/api/drafts"],
      ["OPTIONS", `/api/threads/delete/${thread.id}`],
    ]) {
      const response = await handle(
        new Request(`http://127.0.0.1:7700${pathname}`, {
          method,
          headers: { ...provenance, "Content-Type": "text/plain" },
          ...(method === "POST"
            ? {
                body: JSON.stringify({
                  folderId: folder.id,
                  todo: { source: "ticktick", listId: task.projectId, taskId: task.id },
                }),
              }
            : {}),
        }),
      )
      expect(response.status).toBe(403)
      expect(response.headers.has("access-control-allow-origin")).toBe(false)
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(JSON.stringify(threads.list())).toBe(before)
  expect(calls).toEqual([])
})

test("HTTP draft mutations preserve trusted UI and no-Origin CLI calls without wildcard CORS", async () => {
  for (const origin of [undefined, "http://localhost:5174", "http://127.0.0.1:7700", "http://localhost:7700"]) {
    const { threads, folder, calls, handle } = makeHarness()
    const headers = origin ? { Origin: origin } : undefined
    const created = await handle(
      new Request("http://127.0.0.1:7700/api/drafts", {
        method: "POST",
        headers,
        body: JSON.stringify({
          folderId: folder.id,
          todo: { source: "ticktick", listId: task.projectId, taskId: task.id },
        }),
      }),
    )
    expect(created.status).toBe(200)
    expect(created.headers.has("access-control-allow-origin")).toBe(false)
    const thread = (await created.json()) as Thread
    await eventually(() => threads.get(thread.id)?.todo?.state === "claimed")
    expect(calls.some((call) => call.startsWith("claim "))).toBe(true)
    const deleted = await handle(
      new Request(`http://127.0.0.1:7700/api/drafts/${thread.id}`, {
        method: "DELETE",
        headers,
      }),
    )
    expect(deleted.status).toBe(204)
    expect(threads.get(thread.id)).toBeUndefined()
    expect(calls).toContain("release draft discarded")
    const preflight = await handle(
      new Request("http://127.0.0.1:7700/api/drafts", {
        method: "OPTIONS",
        headers,
      }),
    )
    expect(preflight.status).toBe(204)
    expect(preflight.headers.has("access-control-allow-origin")).toBe(false)
  }
})

for (const state of ["started", "pr-opened"] as const) {
  // gh is faked as a /bin/sh script on PATH, which native Windows cannot run (it would reach the real gh).
  test.skipIf(process.platform === "win32")(
    `PR sweep ignores foreign and unknown head repositories for ${state} Todo tasks`,
    async () => {
      const { stateRoot, threads, folder, calls, lifecycle } = makeHarness()
      const thread = threads.create("Active task", folder.id, () => ({
        worktree: folder.path,
        branch: "topic",
        base: "main",
      }))
      threads.setTodo(thread.id, {
        source: "ticktick",
        listId: task.projectId,
        taskId: task.id,
        title: task.title,
        state,
        done: ["claim", "run"],
      })
      const row = (number: number, headRefName: string, isCrossRepository?: boolean | null) => ({
        number,
        headRefName,
        isCrossRepository,
        url: `https://github.test/owner/repo/pull/${number}`,
        state: number === 1 ? "OPEN" : "CLOSED",
        statusCheckRollup: null,
      })
      const listing = [
        row(2, "topic", true),
        row(1, "topic", false),
        row(3, "topic", true),
        row(4, "topic"),
        row(5, "topic", null),
        row(6, "foreign-only", true),
        row(7, "unknown-only"),
      ]
      writeFileSync(
        path.join(stateRoot, "gh"),
        `#!/bin/sh\nprintf '%s\\n' "$@" > '${stateRoot}/args'\ncat '${stateRoot}/prs.json'\n`,
        { mode: 0o700 },
      )
      writeFileSync(path.join(stateRoot, "prs.json"), JSON.stringify(listing))
      const originalPath = process.env.PATH
      const events: string[] = []
      const sweep = makeTodoPrSweep({
        threads,
        prStates: new Map(),
        repoPrs,
        onPr: (_thread, pr) => void events.push(pr.state),
        todoEnabled: () => true,
        todoSweep: (prs) => lifecycle.sweep(prs),
        onError: (_id, error) => {
          throw error
        },
      })
      try {
        process.env.PATH = `${stateRoot}:${originalPath}`
        await sweep()
        expect(threads.get(thread.id)?.todo?.state).toBe("pr-opened")
        expect(calls.some((call) => call.startsWith("release "))).toBe(false)
        expect(events).toEqual(["OPEN"])
        const prs = await repoPrs(folder.path)
        expect([...prs!.keys()]).toEqual(["topic"])
        expect(prs!.get("topic")?.number).toBe(1)
        expect(readFileSync(path.join(stateRoot, "args"), "utf8")).toContain("isCrossRepository")
        writeFileSync(
          path.join(stateRoot, "prs.json"),
          JSON.stringify([...listing, { ...row(8, "topic", false), statusCheckRollup: [] }]),
        )
        await sweep()
        expect(threads.get(thread.id)?.todo?.state).toBe("released")
        expect(calls).toContain("release PR closed without merge")
      } finally {
        if (originalPath === undefined) delete process.env.PATH
        else process.env.PATH = originalPath
      }
    },
  )
}

for (const terminal of ["completed", "released"] as const) {
  test(`stale pending release is cleared without TickTick writes after ${terminal}`, async () => {
    const fake = await fakeTickTick()
    const { threads, folder, pending, lifecycle } = makeHarness({
      actions: {
        task: async (id) => (await Effect.runPromise(fake.source.task(id))).task,
        release: (value, reason, checkpoint, marker) =>
          Effect.runPromise(fake.source.release(value, reason, checkpoint, marker)),
      },
    })
    const thread = threads.create("Stale release", folder.id)
    const todo = {
      source: "ticktick" as const,
      listId: task.projectId,
      taskId: task.id,
      title: task.title,
      state: terminal,
      done: ["claim"],
    }
    threads.setTodo(thread.id, todo)
    pending.set(thread.id, { ...todo, state: "claimed", reason: "prior failed deletion" })

    await lifecycle.retryReleases()

    expect(pending.get(thread.id)).toBeUndefined()
    expect(fake.calls.filter((call) => ["update_task", "add_comment", "complete_task"].includes(call.name))).toEqual([])
  })
}

test("DELETE queued behind completion starts no release after the terminal transition", async () => {
  let finishComplete!: () => void
  const completion = new Promise<void>((resolve) => void (finishComplete = resolve))
  let completeStarted!: () => void
  const started = new Promise<void>((resolve) => void (completeStarted = resolve))
  const fake = await fakeTickTick(async (call) => {
    if (call.name === "complete_task") {
      completeStarted()
      await completion
    }
    return undefined
  })
  const { threads, folder, pending, lifecycle, routes } = makeHarness({
    actions: {
      task: async (id) => (await Effect.runPromise(fake.source.task(id))).task,
      note: (value, text, marker) => Effect.runPromise(fake.source.note(value, text, marker)),
      release: (value, reason, checkpoint, marker) =>
        Effect.runPromise(fake.source.release(value, reason, checkpoint, marker)),
      complete: (value, prUrl, onCommented, commentPosted, marker) =>
        Effect.runPromise(fake.source.complete(value, prUrl, { onCommented, commentPosted, marker })),
    },
  })
  const thread = threads.create("Queued delete", folder.id, () => ({
    worktree: "/repo",
    branch: "topic",
    base: "main",
  }))
  const url = "https://github.test/pull/queued"
  threads.setTodo(thread.id, {
    source: "ticktick",
    listId: task.projectId,
    taskId: task.id,
    title: task.title,
    state: "pr-opened",
    done: ["claim", "run", `pr:${url}`],
  })
  const prs = new Map([[folder.path, new Map([["topic", { number: 1, url, state: "MERGED", checks: "SUCCESS" }]])]])
  const sweeping = lifecycle.sweep(prs)
  await started
  const deleting = routes.deleteThread(thread.id)
  finishComplete()

  await Promise.all([sweeping, deleting])

  expect(threads.get(thread.id)).toBeUndefined()
  expect(pending.get(thread.id)).toBeUndefined()
  expect(fake.calls.filter((call) => call.name === "update_task")).toHaveLength(0)
  expect(fake.calls.filter((call) => call.name === "add_comment")).toHaveLength(1)
  expect(fake.calls.filter((call) => call.name === "complete_task")).toHaveLength(1)
})

test("Todo draft route redacts upstream credential failures from its response", async () => {
  const token = "distinctive-draft-route-token"
  const { routes, folder } = makeHarness({
    createDraft: async () => {
      throw new Error(`upstream Authorization: Bearer ${token}`)
    },
  })
  const response = await routes.create(
    new Request("http://factory.test/api/drafts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        folderId: folder.id,
        todo: { source: "ticktick", listId: "list-1", taskId: task.id },
      }),
    }),
  )
  const body = await response.text()
  expect(response.status).toBe(500)
  expect(JSON.parse(body)).toEqual({ error: "Draft request failed" })
  expect(body).not.toContain(token)
  expect(body.toLowerCase()).not.toContain("bearer")
})

test("POST /api/drafts invokes the production handler and claims a stored Todo prompt", async () => {
  let finishClaim!: () => void
  const blocked = new Promise<void>((resolve) => void (finishClaim = resolve))
  const claims: string[] = []
  const { routes, threads, folder } = makeHarness({
    actions: {
      claim: async (_task, url) => {
        claims.push(`claim ${url}`)
        await blocked
      },
    },
  })
  const response = await routes.create(
    new Request("http://factory.test/api/drafts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        folderId: folder.id,
        todo: { source: "ticktick", listId: "list-1", taskId: task.id },
      }),
    }),
  )
  expect(response.status).toBe(200)
  const created = (await response.json()) as { id: string }
  expect(threads.get(created.id)?.draft?.versions[0]?.prompt).toContain("Keep the checklist")
  expect(threads.get(created.id)?.todo).toMatchObject({
    taskId: task.id,
    state: "drafted",
    done: [],
  })
  await Promise.resolve()
  expect(claims[0]).toBe(`claim http://factory.test/?thread=${created.id}`)
  finishClaim()
})

test("draft discard and thread DELETE both release before deletion through production handlers", async () => {
  let tags = ["owner", "factory", "other"]
  const fake = await fakeTickTick((call) => {
    if (call.name === "get_task_by_id")
      return { structuredContent: { task: { ...task, tags: [...tags], etag: "etag-1" } } }
    if (call.name === "update_task") {
      tags = (call.arguments.task as { tags?: string[] }).tags ?? []
      return { structuredContent: {} }
    }
    return undefined
  })
  const { source, calls } = fake
  const { routes, threads, folder } = makeHarness({
    actions: {
      task: async (id) => (await Effect.runPromise(source.task(id))).task,
      claim: (value, url) => Effect.runPromise(source.claim(value, url)),
      release: (value, reason) => Effect.runPromise(source.release(value, reason)),
    },
  })
  const first = await routes.create(
    new Request("http://factory.test/api/drafts", {
      method: "POST",
      body: JSON.stringify({
        folderId: folder.id,
        todo: { source: "ticktick", listId: "list-1", taskId: task.id },
      }),
    }),
  )
  const draft = (await first.json()) as { id: string }
  await Promise.resolve()
  await routes.discardDraft(draft.id)
  expect(threads.get(draft.id)).toBeUndefined()
  expect(calls.filter((call) => call.name === "add_comment")).toContainEqual({
    name: "add_comment",
    arguments: {
      project_id: "list-1",
      task_id: "task-1",
      title: expect.stringContaining("Factory stopped: draft discarded"),
    },
  })
  expect(calls.filter((call) => call.name === "update_task").at(-1)?.arguments.task).toMatchObject({
    tags: ["owner", "other"],
  })

  const second = await routes.create(
    new Request("http://factory.test/api/drafts", {
      method: "POST",
      body: JSON.stringify({
        folderId: folder.id,
        todo: { source: "ticktick", listId: "list-1", taskId: task.id },
      }),
    }),
  )
  const conversation = (await second.json()) as { id: string }
  await Promise.resolve()
  const deleted = await routes.deleteThread(conversation.id)
  expect(deleted.status).toBe(204)
  expect(threads.get(conversation.id)).toBeUndefined()
  expect(calls.filter((call) => call.name === "add_comment")).toContainEqual({
    name: "add_comment",
    arguments: {
      project_id: "list-1",
      task_id: "task-1",
      title: expect.stringContaining("Factory stopped: conversation deleted"),
    },
  })
  expect(calls.filter((call) => call.name === "update_task").at(-1)?.arguments.task).toMatchObject({
    tags: ["owner", "other"],
  })
})

test("production PR sweep shares repo reads, emits closed, and reconciles archived Todo threads", async () => {
  const fake = await fakeTickTick((call) => {
    if (call.name === "get_task_by_id")
      return {
        structuredContent: {
          task: { ...task, tags: ["owner", "factory", "other"], etag: "etag-1" },
        },
      }
    return undefined
  })
  const { source, calls } = fake
  const { threads, folder, lifecycle } = makeHarness({
    actions: {
      task: async (id) => (await Effect.runPromise(source.task(id))).task,
      release: (value, reason) => Effect.runPromise(source.release(value, reason)),
    },
  })
  const thread = threads.create("Task", folder.id, () => ({
    worktree: "/repo",
    branch: "closed",
    base: "main",
  }))
  threads.setTodo(thread.id, {
    source: "ticktick",
    listId: "list-1",
    taskId: task.id,
    title: task.title,
    state: "claimed",
    done: [],
  })
  threads.update(thread.id, { archivedAt: 1, cleanedAt: 1 })
  const live = threads.create("Live", folder.id, () => ({
    worktree: "/repo",
    branch: "live",
    base: "main",
  }))
  const states = new Map<string, PrState>([
    [thread.id, "pending"],
    [live.id, "pending"],
  ])
  const reads: string[] = []
  const events: string[] = []
  const sweep = makeTodoPrSweep({
    threads,
    prStates: states,
    repoPrs: async (repo) => {
      reads.push(repo)
      return new Map([
        ["closed", { number: 7, url: "https://github.test/pull/7", state: "CLOSED", checks: "NONE" }],
        ["live", { number: 8, url: "https://github.test/pull/8", state: "CLOSED", checks: "NONE" }],
      ])
    },
    onPr: (value, pr) => {
      const before = states.get(value.id)
      const now = prState(pr.state, pr.checks)
      states.set(value.id, now)
      events.push(prEvent(before, now) ?? "none")
    },
    todoEnabled: () => true,
    todoSweep: (prs) => lifecycle.sweep(prs),
    onError: (_id, error) => {
      throw error
    },
  })

  await sweep()
  expect(reads).toEqual([folder.path])
  expect(events).toEqual(["closed"])
  expect(threads.get(thread.id)?.todo?.state).toBe("released")
  expect(calls.filter((call) => call.name === "update_task").at(-1)?.arguments.task).toMatchObject({
    tags: ["owner", "other"],
  })
  expect(calls.filter((call) => call.name === "add_comment")).toContainEqual({
    name: "add_comment",
    arguments: {
      project_id: "list-1",
      task_id: "task-1",
      title: expect.stringContaining("Factory stopped: PR closed without merge"),
    },
  })
})

test("timed-out release survives deletion, retries once, and ignores the late answer", async () => {
  let finishFirstUpdate!: () => void
  const firstUpdate = new Promise<void>((resolve) => void (finishFirstUpdate = resolve))
  let firstUpdateStarted!: () => void
  const started = new Promise<void>((resolve) => void (firstUpdateStarted = resolve))
  let updateAttempts = 0
  const fake = await fakeTickTick(async (call) => {
    if (call.name === "get_task_by_id")
      return {
        structuredContent: {
          task: { ...task, tags: ["owner", "factory", "other"], etag: "etag-1" },
        },
      }
    if (call.name === "update_task" && updateAttempts++ === 0) {
      firstUpdateStarted()
      await firstUpdate
    }
    return undefined
  })
  const { source, calls } = fake
  const { routes, threads, folder, pending, lifecycle } = makeHarness({
    actions: {
      task: async (id) => (await Effect.runPromise(source.task(id))).task,
      release: (value, reason, checkpoint) => Effect.runPromise(source.release(value, reason, checkpoint)),
    },
    discardTimeout: 5,
  })
  const thread = threads.create("Task", folder.id)
  threads.setTodo(thread.id, {
    source: "ticktick",
    listId: task.projectId,
    taskId: task.id,
    title: task.title,
    state: "claimed",
    done: ["claim"],
  })
  const beforeDelete = performance.now()
  const deleted = await routes.deleteThread(thread.id)
  expect(performance.now() - beforeDelete).toBeLessThan(100)
  expect(deleted.status).toBe(204)
  expect(pending.get(thread.id)).toMatchObject({ taskId: task.id, reason: "conversation deleted" })
  expect(threads.get(thread.id)).toBeUndefined()
  await started
  expect(calls.filter((call) => call.name === "update_task")).toHaveLength(1)
  expect(calls.filter((call) => call.name === "add_comment")).toHaveLength(0)

  const sweep = makeTodoPrSweep({
    threads,
    prStates: new Map(),
    repoPrs: async () => new Map(),
    onPr: () => undefined,
    todoEnabled: () => true,
    todoSweep: (prs) => lifecycle.sweep(prs),
    onError: (_id, error) => {
      throw error
    },
  })
  finishFirstUpdate()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await sweep()
  expect(pending.get(thread.id)).toBeUndefined()
  expect(calls.filter((call) => call.name === "update_task")).toHaveLength(2)
  for (const update of calls.filter((call) => call.name === "update_task")) {
    expect(update.arguments.task).toMatchObject({ tags: ["owner", "other"] })
  }
  expect(calls.filter((call) => call.name === "add_comment")).toEqual([
    {
      name: "add_comment",
      arguments: {
        project_id: "list-1",
        task_id: "task-1",
        title: expect.stringContaining("Factory stopped: conversation deleted"),
      },
    },
  ])
  await sweep()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(calls.filter((call) => call.name === "add_comment")).toHaveLength(1)
})

test("sweep waits for an outstanding late release response without posting another comment", async () => {
  let finishComment!: () => void
  const firstComment = new Promise<void>((resolve) => void (finishComment = resolve))
  let firstCommentStarted!: () => void
  const started = new Promise<void>((resolve) => void (firstCommentStarted = resolve))
  const fake = await fakeTickTick(async (call) => {
    if (call.name === "get_task_by_id")
      return {
        structuredContent: {
          task: { ...task, tags: ["owner", "factory", "other"], etag: "etag-1" },
        },
      }
    if (call.name === "add_comment") {
      firstCommentStarted()
      await firstComment
    }
    return undefined
  })
  const { source, calls } = fake
  const { routes, threads, folder, pending, lifecycle } = makeHarness({
    actions: {
      task: async (id) => (await Effect.runPromise(source.task(id))).task,
      release: (value, reason, checkpoint) => Effect.runPromise(source.release(value, reason, checkpoint)),
    },
    discardTimeout: 5,
  })
  const thread = threads.create("Task", folder.id)
  threads.setTodo(thread.id, {
    source: "ticktick",
    listId: task.projectId,
    taskId: task.id,
    title: task.title,
    state: "claimed",
    done: ["claim"],
  })

  expect((await routes.deleteThread(thread.id)).status).toBe(204)
  await started
  expect(pending.get(thread.id)).toMatchObject({ taskId: task.id, reason: "conversation deleted" })

  const retry = lifecycle.sweep(new Map())
  try {
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls.filter((call) => call.name === "add_comment")).toHaveLength(1)
  } finally {
    finishComment()
    await retry
  }
  await eventually(() => pending.get(thread.id) === undefined)

  expect(calls.filter((call) => call.name === "update_task")).toHaveLength(1)
  expect(calls.filter((call) => call.name === "add_comment")).toEqual([
    {
      name: "add_comment",
      arguments: {
        project_id: "list-1",
        task_id: "task-1",
        title: expect.stringContaining("Factory stopped: conversation deleted"),
      },
    },
  ])
})

test("a failed claim keeps its state so later stages cannot start", async () => {
  const { threads, folder, lifecycle } = makeHarness({
    actions: {
      claim: async () => {
        throw new Error("TickTick unavailable")
      },
    },
  })
  const thread = threads.create("Task", folder.id)
  threads.setDraft(thread.id, { versions: [], current: "", reports: [], startedAt: 1 })
  threads.setTodo(thread.id, {
    source: "ticktick",
    listId: task.projectId,
    taskId: task.id,
    title: task.title,
    state: "drafted",
    done: [],
  })
  await lifecycle.sweep(new Map())
  expect(threads.get(thread.id)?.todo).toMatchObject({
    state: "drafted",
    done: [],
    error: "TickTick action failed",
  })
})

test("production routes and PR sweep reconcile TickTick through an in-memory MCP server", async () => {
  let completeAttempts = 0
  const fake = await fakeTickTick((call) => {
    if (call.name === "complete_task" && completeAttempts++ === 0)
      return { isError: true, text: "completion failed once" }
    return undefined
  })
  const { source, calls } = fake
  const draftSource = {
    lists: async () => [...(await Effect.runPromise(source.lists()))],
    task: async (id: string) => Effect.runPromise(source.task(id)),
  }
  const { routes, threads, folder, lifecycle } = makeHarness({
    draftSource,
    actions: {
      task: async (id) => (await Effect.runPromise(source.task(id))).task,
      claim: (value, url) => Effect.runPromise(source.claim(value, url)),
      note: (value, text) => Effect.runPromise(source.note(value, text)),
      release: (value, reason) => Effect.runPromise(source.release(value, reason)),
      complete: (value, url, onCommented, commentPosted) =>
        Effect.runPromise(source.complete(value, url, { commentPosted, onCommented })),
    },
  })
  const response = await routes.create(
    new Request("http://factory.test/api/drafts", {
      method: "POST",
      body: JSON.stringify({
        folderId: folder.id,
        todo: { source: "ticktick", listId: "list-1", taskId: task.id },
      }),
    }),
  )
  expect(response.status).toBe(200)
  const created = (await response.json()) as { id: string }
  await eventually(() =>
    calls.some(
      (call) =>
        call.name === "add_comment" &&
        String(call.arguments.title).startsWith(`🏭 Factory draft: http://factory.test/?thread=${created.id}`),
    ),
  )

  expect((await routes.run(created.id)).status).toBe(200)
  await eventually(() =>
    calls.some(
      (call) => call.name === "add_comment" && String(call.arguments.title).startsWith("🏭 Factory started work."),
    ),
  )

  const pr = {
    number: 7,
    url: "https://github.test/pull/7",
    state: "OPEN",
    checks: "SUCCESS",
  }
  const states = new Map<string, PrState>()
  const sweep = makeTodoPrSweep({
    threads,
    prStates: states,
    repoPrs: async () => new Map([["topic", pr]]),
    onPr: (thread, value) => void states.set(thread.id, prState(value.state, value.checks)),
    todoEnabled: () => true,
    todoSweep: (prs) => lifecycle.sweep(prs),
    onError: (_id, error) => {
      throw error
    },
  })
  await sweep()
  expect(
    calls.filter(
      (call) =>
        call.name === "add_comment" && String(call.arguments.title).startsWith("🏭 PR: https://github.test/pull/7"),
    ),
  ).toHaveLength(1)

  pr.state = "MERGED"
  await sweep()
  expect(threads.get(created.id)?.todo?.state).toBe("pr-opened")
  await sweep()
  expect(threads.get(created.id)?.todo?.state).toBe("completed")
  expect(
    calls.filter(
      (call) =>
        call.name === "add_comment" && String(call.arguments.title).startsWith("🏭 Merged: https://github.test/pull/7"),
    ),
  ).toHaveLength(1)
})

test("run delivery succeeds when the started comment fails and the next sweep posts it once", async () => {
  let startedAttempts = 0
  let startedSucceeded = 0
  const fake = await fakeTickTick((call) => {
    const isStarted = call.name === "add_comment" && String(call.arguments.title).startsWith("🏭 Factory started work.")
    if (isStarted && startedAttempts++ === 0) return { isError: true, text: "TickTick unavailable" }
    if (isStarted) startedSucceeded++
    return undefined
  })
  const { source, calls } = fake
  const draftSource = {
    lists: async () => [...(await Effect.runPromise(source.lists()))],
    task: async (id: string) => Effect.runPromise(source.task(id)),
  }
  const { routes, threads, folder, lifecycle } = makeHarness({
    draftSource,
    actions: {
      task: async (id) => (await Effect.runPromise(source.task(id))).task,
      claim: (value, url) => Effect.runPromise(source.claim(value, url)),
      note: (value, text) => Effect.runPromise(source.note(value, text)),
      release: (value, reason) => Effect.runPromise(source.release(value, reason)),
      complete: (value, url, onCommented, commentPosted) =>
        Effect.runPromise(source.complete(value, url, { commentPosted, onCommented })),
    },
  })
  const response = await routes.create(
    new Request("http://factory.test/api/drafts", {
      method: "POST",
      body: JSON.stringify({
        folderId: folder.id,
        todo: { source: "ticktick", listId: "list-1", taskId: task.id },
      }),
    }),
  )
  expect(response.status).toBe(200)
  const created = (await response.json()) as { id: string }
  expect((await routes.run(created.id)).status).toBe(200)
  await eventually(() => threads.get(created.id)?.todo?.error === "TickTick action failed")

  const sweep = makeTodoPrSweep({
    threads,
    prStates: new Map(),
    repoPrs: async () => new Map(),
    onPr: () => undefined,
    todoEnabled: () => true,
    todoSweep: (prs) => lifecycle.sweep(prs),
    onError: (_id, error) => {
      throw error
    },
  })
  await sweep()
  expect(startedSucceeded).toBe(1)
  expect(
    calls.filter(
      (call) => call.name === "add_comment" && String(call.arguments.title).startsWith("🏭 Factory started work."),
    ),
  ).toHaveLength(2)
  expect(threads.get(created.id)?.todo).toMatchObject({ state: "started", error: undefined })
  await sweep()
  expect(startedSucceeded).toBe(1)
  expect(
    calls.filter(
      (call) => call.name === "add_comment" && String(call.arguments.title).startsWith("🏭 Factory started work."),
    ),
  ).toHaveLength(2)
})

test("a failed started comment blocks merge until the next valid transition", async () => {
  let startedAvailable = false
  const fake = await fakeTickTick((call) => {
    const isStarted = call.name === "add_comment" && String(call.arguments.title).startsWith("🏭 Factory started work.")
    if (isStarted && !startedAvailable) return { isError: true, text: "TickTick unavailable" }
    return undefined
  })
  const { source, calls } = fake
  const { routes, threads, folder, lifecycle } = makeHarness({
    draftSource: {
      lists: async () => [...(await Effect.runPromise(source.lists()))],
      task: async (id: string) => Effect.runPromise(source.task(id)),
    },
    actions: {
      task: async (id) => (await Effect.runPromise(source.task(id))).task,
      claim: (value, url) => Effect.runPromise(source.claim(value, url)),
      note: (value, text) => Effect.runPromise(source.note(value, text)),
      release: (value, reason) => Effect.runPromise(source.release(value, reason)),
      complete: (value, url, onCommented, commentPosted) =>
        Effect.runPromise(source.complete(value, url, { commentPosted, onCommented })),
    },
  })
  const response = await routes.create(
    new Request("http://factory.test/api/drafts", {
      method: "POST",
      body: JSON.stringify({
        folderId: folder.id,
        todo: { source: "ticktick", listId: "list-1", taskId: task.id },
      }),
    }),
  )
  expect(response.status).toBe(200)
  const created = (await response.json()) as { id: string }
  expect((await routes.run(created.id)).status).toBe(200)
  await eventually(() => threads.get(created.id)?.todo?.error === "TickTick action failed")

  const pr = {
    number: 1,
    url: "https://github.test/pull/1",
    state: "MERGED",
    checks: "SUCCESS",
  }
  const sweep = makeTodoPrSweep({
    threads,
    prStates: new Map(),
    repoPrs: async () => new Map([["topic", pr]]),
    onPr: () => undefined,
    todoEnabled: () => true,
    todoSweep: (prs) => lifecycle.sweep(prs),
    onError: (_id, error) => {
      throw error
    },
  })

  await sweep()
  expect(threads.get(created.id)?.todo).toMatchObject({
    state: "claimed",
    error: "TickTick action failed",
  })
  expect(threads.get(created.id)?.todo?.done).not.toContain("run")
  expect(calls.filter((call) => call.name === "complete_task")).toHaveLength(0)

  startedAvailable = true
  await sweep()
  expect(threads.get(created.id)?.todo).toMatchObject({ state: "completed", error: undefined })
  expect(calls.filter((call) => call.name === "complete_task")).toHaveLength(1)
  expect(
    calls.filter(
      (call) => call.name === "add_comment" && String(call.arguments.title).startsWith("🏭 Factory started work."),
    ),
  ).toHaveLength(4)
  await sweep()
  expect(calls.filter((call) => call.name === "complete_task")).toHaveLength(1)
})

test("a failed claim does not reject creation and is posted by the next production sweep", async () => {
  let claimAttempts = 0
  const { source, calls } = await fakeTickTick((call) => {
    if (call.name === "add_comment" && String(call.arguments.title).includes("Factory draft:") && claimAttempts++ === 0)
      return { isError: true, text: "TickTick unavailable" }
    return undefined
  })
  const draftSource = {
    lists: async () => [...(await Effect.runPromise(source.lists()))],
    task: async (id: string) => Effect.runPromise(source.task(id)),
  }
  const { routes, threads, folder, lifecycle } = makeHarness({
    draftSource,
    actions: {
      task: async (id) => (await Effect.runPromise(source.task(id))).task,
      claim: (value, url) => Effect.runPromise(source.claim(value, url)),
      note: (value, text) => Effect.runPromise(source.note(value, text)),
      release: (value, reason) => Effect.runPromise(source.release(value, reason)),
      complete: (value, url, onCommented, commentPosted) =>
        Effect.runPromise(source.complete(value, url, { commentPosted, onCommented })),
    },
  })
  const response = await routes.create(
    new Request("http://factory.test/api/drafts", {
      method: "POST",
      body: JSON.stringify({
        folderId: folder.id,
        todo: { source: "ticktick", listId: "list-1", taskId: task.id },
      }),
    }),
  )
  expect(response.status).toBe(200)
  const created = (await response.json()) as { id: string }
  await eventually(() => threads.get(created.id)?.todo?.error === "TickTick action failed")

  const sweep = makeTodoPrSweep({
    threads,
    prStates: new Map(),
    repoPrs: async () => new Map(),
    onPr: () => undefined,
    todoEnabled: () => true,
    todoSweep: (prs) => lifecycle.sweep(prs),
    onError: (_id, error) => {
      throw error
    },
  })
  await sweep()
  expect(
    calls.filter((call) => call.name === "add_comment" && String(call.arguments.title).includes("Factory draft:")),
  ).toHaveLength(2)
  expect(threads.get(created.id)?.todo).toMatchObject({ state: "claimed", error: undefined })
})

for (const terminal of ["completed", "released"] as const) {
  test(`production draft discard cannot start TickTick work from ${terminal}`, async () => {
    const { routes, threads, folder, calls } = makeHarness()
    const thread = threads.create("Terminal task", folder.id)
    threads.setDraft(thread.id, {
      versions: [{ id: "current", prompt: "Terminal task", source: "human", at: 1 }],
      current: "current",
      reports: [],
    })
    threads.setTodo(thread.id, {
      source: "ticktick",
      listId: task.projectId,
      taskId: task.id,
      title: task.title,
      state: terminal,
      done: [],
    })

    expect((await routes.discardDraft(thread.id)).status).toBe(204)
    expect(calls).toEqual([])
  })

  test(`production thread DELETE cannot start TickTick work from ${terminal}`, async () => {
    const { routes, threads, folder, calls } = makeHarness()
    const thread = threads.create("Terminal task", folder.id)
    threads.setTodo(thread.id, {
      source: "ticktick",
      listId: task.projectId,
      taskId: task.id,
      title: task.title,
      state: terminal,
      done: [],
    })

    expect((await routes.deleteThread(thread.id)).status).toBe(204)
    expect(calls).toEqual([])
  })
}
