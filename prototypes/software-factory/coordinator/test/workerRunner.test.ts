import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { createRemoteWorkerApp, type RemoteWorkerApp } from "../remote-worker.ts"
import { WorkerLeaseStore } from "../src/workerLeases.ts"
import { WorkerRunnerRegistry, type RemoteFetch, type RemoteWorkerEvent } from "../src/workerRunner.ts"

const dirs: string[] = []
const apps: RemoteWorkerApp[] = []

const tmpDir = (prefix = "sf-runner-") => {
  const d = mkdtempSync(path.join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

afterEach(() => {
  while (apps.length) apps.pop()!.stop()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()

const initRepo = () => {
  const repo = tmpDir("sf-runner-repo-")
  git(repo, "init")
  git(repo, "config", "user.email", "test@example.com")
  git(repo, "config", "user.name", "Test")
  writeFileSync(path.join(repo, "hello.txt"), "before\n")
  git(repo, "add", ".")
  git(repo, "commit", "-m", "init")
  return repo
}

describe("WorkerLeaseStore SQLite leases and capacity spillover", () => {
  test("enforces local slot cap, spills overflow to least-loaded remote node, renews, and expires stale leases", () => {
    const root = tmpDir()
    const store = new WorkerLeaseStore(root, { localMaxSlots: 1 })
    store.registerNode({
      id: "remote-a",
      kind: "remote",
      url: "http://100.64.0.10:7790",
      maxSlots: 2,
      healthy: true,
    })
    store.registerNode({
      id: "remote-b",
      kind: "remote",
      url: "http://100.64.0.11:7790",
      maxSlots: 2,
      healthy: true,
    })

    const t0 = 1_700_000_000_000
    const l1 = store.claimLease({
      workerId: "w-1",
      ownerId: "sub-1",
      workdir: "/wt1",
      ttlSeconds: 60,
      nowMs: t0,
    })
    expect(l1.ok).toBe(true)
    if (l1.ok) expect(l1.node.id).toBe("local")

    // Second worker exceeds local cap (1) -> spills to remote-a.
    const l2 = store.claimLease({
      workerId: "w-2",
      ownerId: "sub-1",
      workdir: "/wt2",
      ttlSeconds: 60,
      nowMs: t0,
    })
    expect(l2.ok).toBe(true)
    if (l2.ok) expect(l2.node.id).toBe("remote-a")

    // Third worker picks least-loaded remote-b.
    const l3 = store.claimLease({
      workerId: "w-3",
      ownerId: "sub-1",
      workdir: "/wt3",
      ttlSeconds: 60,
      nowMs: t0,
    })
    expect(l3.ok).toBe(true)
    if (l3.ok) expect(l3.node.id).toBe("remote-b")

    // Heartbeat extends w-1 past t0 + 90s; w-2 and w-3 expire at t0 + 61s.
    expect(store.renewLease("w-1", 120, t0 + 30_000)).toBe(true)
    const expired = store.expireStaleLeases(t0 + 61_000)
    expect(expired.map((l) => l.workerId).sort()).toEqual(["w-2", "w-3"])
    expect(store.getLease("w-1")?.status).toBe("active")

    // Releasing w-1 frees local slot again.
    expect(store.releaseLease("w-1")).toBe(true)
    const l4 = store.claimLease({
      workerId: "w-4",
      ownerId: "sub-1",
      workdir: "/wt4",
      ttlSeconds: 60,
      nowMs: t0 + 70_000,
    })
    expect(l4.ok).toBe(true)
    if (l4.ok) expect(l4.node.id).toBe("local")
  })
})

describe("RemoteWorkerRunner end-to-end HTTP/SSE and git bundle round-trip", () => {
  test("transfers tracked, untracked, and binary changes, supports multiple turns, and enforces bearer auth", async () => {
    const repo = initRepo()
    writeFileSync(path.join(repo, "existing-untracked.txt"), "before remote\n")
    writeFileSync(path.join(repo, "existing-binary.bin"), Buffer.from([0, 1, 2]))
    const state = tmpDir("sf-runner-state-")
    const token = "secret-test-token"

    const app = createRemoteWorkerApp({
      token,
      maxSlots: 2,
      executor: async ({ workdir, prompt, emit }) => {
        expect(readFileSync(path.join(workdir, "existing-untracked.txt"), "utf8")).toBe("before remote\n")
        if (prompt === "first turn") {
          writeFileSync(path.join(workdir, "hello.txt"), "after-first-turn\n")
          writeFileSync(path.join(workdir, "remote-added.txt"), "created remotely\n")
          writeFileSync(path.join(workdir, "new-binary.bin"), Buffer.from([255, 0, 13, 10]))
          writeFileSync(path.join(workdir, "existing-binary.bin"), Buffer.from([255, 0, 13, 10]))
        } else {
          writeFileSync(path.join(workdir, "hello.txt"), "after-second-turn\n")
          writeFileSync(path.join(workdir, "second-turn.txt"), "second turn change\n")
        }
        emit({ type: "assistant.message_delta", data: { deltaContent: `Working on ${prompt}` } })
        emit({ type: "assistant.message", data: { content: `Done: ${prompt}` } })
      },
    })
    apps.push(app)

    // In-process Web Fetch bridge so this test runs inside offline sandboxes that forbid TCP sockets.
    const inProcessFetch: RemoteFetch = (input, init) => app.fetch(new Request(input, init))
    const remoteUrl = "http://tailnet-box.internal:7790"

    // Unauthenticated mutating request is rejected.
    const unauth = await inProcessFetch(`${remoteUrl}/workers/start`, {
      method: "POST",
      body: "{}",
    })
    expect(unauth.status).toBe(401)
    expect(() => createRemoteWorkerApp({ executor: async () => {} })).toThrow(/requires SF_REMOTE_TOKEN/)

    // Register remote node with bearer token and cap local slots to 1 so the 2nd worker spills over.
    const registry = new WorkerRunnerRegistry(state, { localMaxSlots: 1, fetchFn: inProcessFetch })
    const remoteNode = registry.leases.registerNode({
      id: "tailnet-box",
      kind: "remote",
      url: remoteUrl,
      maxSlots: 2,
      healthy: false,
      token,
    })

    await registry.refreshRemoteHealth()
    const health = await Effect.runPromise(registry.probeNodeEffect(remoteNode))
    expect(health).toEqual({ healthy: true, maxSlots: 2 })

    // Occupy the single local slot so w-remote spills to tailnet-box.
    const localClaim = registry.allocate({ workerId: "w-local", ownerId: "sub-1", workdir: repo })
    expect(localClaim.ok).toBe(true)
    if (localClaim.ok) expect(localClaim.node.id).toBe("local")

    const remoteClaim = registry.allocate({
      workerId: "w-remote",
      ownerId: "sub-1",
      workdir: repo,
    })
    expect(remoteClaim.ok).toBe(true)
    if (!remoteClaim.ok) return
    expect(remoteClaim.node.id).toBe("tailnet-box")

    const events: RemoteWorkerEvent[] = []
    let idleCount = 0
    const idleWaiters = new Map<number, () => void>()
    const waitForIdle = (target: number) =>
      new Promise<void>((resolve) => {
        if (idleCount >= target) resolve()
        else idleWaiters.set(target, resolve)
      })
    const firstIdle = waitForIdle(1)

    const session = await registry.startRemote(remoteClaim.node, {
      workerId: "w-remote",
      name: "remote-implementer",
      model: "gpt-6-astra",
      workdir: repo,
      task: "first turn",
      onEvent: (ev) => {
        events.push(ev)
        if (ev.type === "session.idle") {
          idleCount++
          for (const [target, resolve] of idleWaiters) {
            if (idleCount >= target) {
              idleWaiters.delete(target)
              resolve()
            }
          }
        }
      },
    })

    await Promise.race([
      firstIdle,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timed out waiting for remote idle")), 5000)),
    ])

    expect(events.some((e) => e.type === "assistant.message_delta")).toBe(true)
    expect(events.some((e) => e.type === "assistant.message" && e.data.content === "Done: first turn")).toBe(true)
    expect(events.some((e) => e.type === "worker.patch")).toBe(true)
    expect(events.some((e) => e.type === "session.error")).toBe(false)

    // Remote edits were automatically patched back into the coordinator's local worktree!
    expect(readFileSync(path.join(repo, "hello.txt"), "utf8")).toBe("after-first-turn\n")
    expect(readFileSync(path.join(repo, "remote-added.txt"), "utf8")).toBe("created remotely\n")
    expect(readFileSync(path.join(repo, "existing-binary.bin"))).toEqual(Buffer.from([255, 0, 13, 10]))
    expect(readFileSync(path.join(repo, "new-binary.bin"))).toEqual(Buffer.from([255, 0, 13, 10]))

    const secondIdle = waitForIdle(2)
    await session.send("second turn")
    await Promise.race([
      secondIdle,
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("timed out waiting for second remote idle")), 5000),
      ),
    ])
    expect(readFileSync(path.join(repo, "hello.txt"), "utf8")).toBe("after-second-turn\n")
    expect(readFileSync(path.join(repo, "second-turn.txt"), "utf8")).toBe("second turn change\n")

    await session.disconnect()
    registry.release("w-remote")
    expect(app.activeCount()).toBe(0)
  })

  test("requires valid worker ids and reserves capacity before parsing concurrent starts", async () => {
    const repo = initRepo()
    const token = "start-test-token"
    const app = createRemoteWorkerApp({ token, maxSlots: 1, executor: async () => {} })
    apps.push(app)
    const bundle = await (await import("../src/workerRunner.ts")).packWorktreeBundle(repo)
    const base = "http://remote.test"
    const request = (workerId: string) =>
      new Request(`${base}/workers/start`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ workerId, bundle }),
      })

    const invalid = await app.fetch(request("../outside"))
    expect(invalid.status).toBe(400)

    const first = app.fetch(request("worker-1"))
    const second = app.fetch(request("worker-2"))
    const [firstResponse, secondResponse] = await Promise.all([first, second])
    expect(firstResponse.status).toBe(201)
    expect(secondResponse.status).toBe(503)
  })
})
