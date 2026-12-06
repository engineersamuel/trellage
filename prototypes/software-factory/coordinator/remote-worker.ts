// Standalone headless remote worker daemon (Move-37 insight #5).
// Runs on any tailnet/LAN host or container:
//   bun prototypes/software-factory/coordinator/remote-worker.ts --port 7790 --max-slots 4
// Accepts git-bundle worker launches from the coordinator, runs an isolated task in a temp worktree, streams
// normalized SSE events back, and emits `worker.patch` so the coordinator applies resulting diffs cleanly.
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  extractWorktreePatch,
  unpackWorktreeBundle,
  type RemoteWorkerEvent,
  type WorktreeBundle,
} from "./src/workerRunner.ts"

export type RemoteWorkerExecutor = (ctx: {
  readonly workerId: string
  readonly name: string
  readonly model: string
  readonly workdir: string
  readonly prompt: string
  readonly emit: (ev: RemoteWorkerEvent) => void
  readonly signal: AbortSignal
}) => Promise<void>

type LiveRemoteWorker = {
  readonly id: string
  readonly name: string
  model: string
  baseSha: string
  readonly workdir: string
  readonly events: RemoteWorkerEvent[]
  readonly listeners: Set<(ev: RemoteWorkerEvent) => void>
  abortController: AbortController
  stopped: boolean
  busy: boolean
}

/** Default executor runs `SF_REMOTE_WORKER_CMD` (or emits a clear diagnostic if unset). */
const defaultExecutor: RemoteWorkerExecutor = async ({ workdir, prompt, model, emit, signal }) => {
  const cmd = process.env.SF_REMOTE_WORKER_CMD
  if (!cmd) {
    emit({
      type: "assistant.message",
      data: {
        content: `Remote worker ready (${model}) in ${workdir}. Set SF_REMOTE_WORKER_CMD to execute prompts.`,
      },
    })
    return
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn("sh", ["-lc", cmd], {
      cwd: workdir,
      env: { ...process.env, SF_WORKER_PROMPT: prompt, SF_WORKER_MODEL: model },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let out = ""
    const onAbort = () => child.kill("SIGTERM")
    signal.addEventListener("abort", onAbort, { once: true })
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8")
      out += text
      emit({ type: "assistant.message_delta", data: { deltaContent: text } })
    })
    child.stderr.on("data", (chunk) => {
      out += chunk.toString("utf8")
    })
    child.on("error", (err) => {
      signal.removeEventListener("abort", onAbort)
      reject(err)
    })
    child.on("close", (code) => {
      signal.removeEventListener("abort", onAbort)
      if (code === 0) {
        emit({ type: "assistant.message", data: { content: out.trim() } })
        resolve()
      } else {
        reject(new Error(`remote worker command exited with code ${code}: ${out.slice(-500)}`))
      }
    })
  })
}

const commitSnapshot = (workdir: string, baseSha: string): string => {
  const add = spawnSync("git", ["-C", workdir, "add", "-A"], { stdio: "ignore" })
  if (add.status !== 0)
    throw new Error(`git add failed while saving remote worker state: ${add.stderr?.toString("utf8")}`)
  const changed = spawnSync("git", ["-C", workdir, "diff", "--cached", "--quiet", baseSha], {
    stdio: "ignore",
  })
  if (changed.status === 0) return baseSha
  if (changed.status !== 1) throw new Error("git diff failed while saving remote worker state")
  const commit = spawnSync(
    "git",
    [
      "-C",
      workdir,
      "-c",
      "user.name=Trellage Remote Worker",
      "-c",
      "user.email=trellage-remote-worker@localhost",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "Save remote worker snapshot",
    ],
    { stdio: "ignore" },
  )
  if (commit.status !== 0)
    throw new Error(`git commit failed while saving remote worker state: ${commit.stderr?.toString("utf8")}`)
  const head = spawnSync("git", ["-C", workdir, "rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  })
  if (head.status !== 0) throw new Error("git rev-parse failed after saving remote worker state")
  return head.stdout.trim()
}

export type RemoteWorkerServerOptions = {
  readonly port?: number
  readonly host?: string
  readonly root?: string
  readonly token?: string
  readonly maxSlots?: number
  readonly executor?: RemoteWorkerExecutor
}

export type RunningRemoteWorkerServer = {
  readonly url: string
  readonly port: number
  readonly stop: () => void
  readonly activeCount: () => number
}

export type RemoteWorkerApp = {
  readonly fetch: (req: Request) => Promise<Response>
  readonly activeCount: () => number
  readonly stop: () => void
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } })

/** Create the transport-agnostic HTTP/SSE handler for a remote worker node (used by both `Bun.serve` and offline tests). */
export const createRemoteWorkerApp = (opts: RemoteWorkerServerOptions = {}): RemoteWorkerApp => {
  const maxSlots = opts.maxSlots ?? 4
  const token = opts.token ?? process.env.SF_REMOTE_TOKEN
  if (!token?.trim()) throw new Error("remote worker requires SF_REMOTE_TOKEN or an explicit token")
  if (!Number.isSafeInteger(maxSlots) || maxSlots < 1)
    throw new Error("remote worker maxSlots must be a positive integer")
  if (!opts.executor && !process.env.SF_REMOTE_WORKER_CMD?.trim())
    throw new Error("remote worker requires an executor or SF_REMOTE_WORKER_CMD")
  const root = opts.root ?? mkdtempSync(path.join(tmpdir(), "sf-remote-node-"))
  const executor = opts.executor ?? defaultExecutor
  mkdirSync(root, { recursive: true })

  const workers = new Map<string, LiveRemoteWorker>()
  const streams = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>()
  let startingWorkers = 0

  const closeStreams = (workerId: string) => {
    const set = streams.get(workerId)
    if (!set) return
    for (const c of set) {
      try {
        c.close()
      } catch {
        // Already closed.
      }
    }
    streams.delete(workerId)
  }

  const authorized = (req: Request): boolean => {
    return req.headers.get("authorization") === `Bearer ${token}`
  }

  const pushEvent = (w: LiveRemoteWorker, ev: RemoteWorkerEvent) => {
    w.events.push(ev)
    for (const fn of w.listeners) fn(ev)
  }

  const runPrompt = (w: LiveRemoteWorker, prompt: string) => {
    if (w.busy) return false
    w.busy = true
    w.abortController = new AbortController()
    void (async () => {
      try {
        await executor({
          workerId: w.id,
          name: w.name,
          model: w.model,
          workdir: w.workdir,
          prompt,
          emit: (ev) => pushEvent(w, ev),
          signal: w.abortController.signal,
        })
        if (!w.stopped) {
          const patch = extractWorktreePatch(w.workdir, w.baseSha)
          if (patch.trim()) pushEvent(w, { type: "worker.patch", data: { patch } })
          w.baseSha = commitSnapshot(w.workdir, w.baseSha)
          pushEvent(w, { type: "session.idle", data: {} })
        }
      } catch (e) {
        if (!w.stopped) {
          pushEvent(w, {
            type: "session.error",
            data: { message: e instanceof Error ? e.message : String(e) },
          })
        }
      } finally {
        w.busy = false
      }
    })()
    return true
  }

  const fetchHandler = async (req: Request): Promise<Response> => {
    const url = new URL(req.url)
    if (req.method === "GET" && url.pathname === "/health") {
      return json({
        ok: true,
        maxSlots,
        activeWorkers: workers.size,
        availableSlots: Math.max(0, maxSlots - workers.size),
      })
    }

    if (!authorized(req)) return json({ error: "unauthorized" }, 401)

    if (req.method === "POST" && url.pathname === "/workers/start") {
      if (workers.size + startingWorkers >= maxSlots) return json({ error: "node at maxSlots capacity" }, 503)
      startingWorkers++
      try {
        const body = (await req.json()) as {
          workerId: string
          name?: string
          model?: string
          task?: string
          bundle: WorktreeBundle
        }
        if (!body.workerId || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(body.workerId))
          return json({ error: "workerId must contain 1-64 letters, digits, underscores, or hyphens" }, 400)
        if (workers.has(body.workerId)) return json({ error: `worker ${body.workerId} already exists` }, 409)
        if (!body.bundle?.bundleBase64) return json({ error: "workerId and bundle required" }, 400)
        const workdir = path.join(root, body.workerId)
        const relative = path.relative(path.resolve(root), path.resolve(workdir))
        if (relative.startsWith("..") || path.isAbsolute(relative)) return json({ error: "invalid worker path" }, 400)
        rmSync(workdir, { recursive: true, force: true })
        unpackWorktreeBundle(body.bundle, workdir)
        const baseSha = commitSnapshot(workdir, body.bundle.baseSha)
        const worker: LiveRemoteWorker = {
          id: body.workerId,
          name: body.name ?? body.workerId,
          model: body.model ?? "default",
          baseSha,
          workdir,
          events: [],
          listeners: new Set(),
          abortController: new AbortController(),
          stopped: false,
          busy: false,
        }
        workers.set(worker.id, worker)
        if (body.task) runPrompt(worker, body.task)
        return json({ id: worker.id, status: "running" }, 201)
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400)
      } finally {
        startingWorkers--
      }
    }

    const m = url.pathname.match(/^\/workers\/([^/]+)\/(events|send|abort|model|stop)$/)
    if (!m) return json({ error: "not found" }, 404)
    const [, workerId, action] = m
    const w = workers.get(decodeURIComponent(workerId!))
    if (!w) return json({ error: `unknown worker ${workerId}` }, 404)

    if (req.method === "GET" && action === "events") {
      const encoder = new TextEncoder()
      let onEv: ((ev: RemoteWorkerEvent) => void) | null = null
      let ctrlRef: ReadableStreamDefaultController<Uint8Array> | null = null
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          ctrlRef = controller
          const set = streams.get(w.id) ?? new Set()
          set.add(controller)
          streams.set(w.id, set)
          const write = (ev: RemoteWorkerEvent) => {
            try {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`))
            } catch {
              // Stream closed.
            }
          }
          for (const past of w.events) write(past)
          onEv = write
          w.listeners.add(write)
        },
        cancel() {
          if (onEv) w.listeners.delete(onEv)
          if (ctrlRef) streams.get(w.id)?.delete(ctrlRef)
        },
      })
      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        },
      })
    }

    if (req.method === "POST" && action === "send") {
      const body = (await req.json()) as { prompt?: string }
      if (!body.prompt) return json({ error: "prompt required" }, 400)
      if (!runPrompt(w, body.prompt)) return json({ error: "worker is already running a turn" }, 409)
      return json({ ok: true })
    }

    if (req.method === "POST" && action === "abort") {
      w.abortController.abort()
      return json({ ok: true })
    }

    if (req.method === "POST" && action === "model") {
      const body = (await req.json()) as { model?: string }
      if (body.model) w.model = body.model
      return json({ ok: true, model: w.model })
    }

    if (req.method === "POST" && action === "stop") {
      w.stopped = true
      w.abortController.abort()
      w.listeners.clear()
      closeStreams(w.id)
      workers.delete(w.id)
      rmSync(w.workdir, { recursive: true, force: true })
      return json({ ok: true })
    }

    return json({ error: "method not allowed" }, 405)
  }

  return {
    fetch: fetchHandler,
    activeCount: () => workers.size,
    stop: () => {
      for (const w of workers.values()) {
        w.stopped = true
        w.abortController.abort()
        closeStreams(w.id)
        rmSync(w.workdir, { recursive: true, force: true })
      }
      workers.clear()
      if (!opts.root) rmSync(root, { recursive: true, force: true })
    },
  }
}

/** Start a remote worker HTTP/SSE server bound to a TCP port. */
export const startRemoteWorkerServer = (opts: RemoteWorkerServerOptions = {}): RunningRemoteWorkerServer => {
  const host = opts.host ?? "127.0.0.1"
  const port = opts.port ?? 7790
  const app = createRemoteWorkerApp(opts)

  const server = Bun.serve({
    hostname: host,
    port,
    idleTimeout: 255,
    fetch: app.fetch,
  })

  return {
    url: `http://${host}:${server.port}`,
    port: server.port ?? port,
    stop: () => {
      app.stop()
      server.stop(true)
    },
    activeCount: app.activeCount,
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const flag = (name: string, fallback: string) => {
    const i = args.indexOf(name)
    return i >= 0 && args[i + 1] ? args[i + 1]! : fallback
  }
  const srv = startRemoteWorkerServer({
    host: flag("--host", "0.0.0.0"),
    port: Number(flag("--port", "7790")),
    maxSlots: Number(flag("--max-slots", "4")),
    ...(args.includes("--root") ? { root: flag("--root", "") } : {}),
  })
  console.log(`remote-worker listening on ${srv.url}`)
}
