// Lease-based WorkerRunner boundary, git bundle handoff, and RemoteSession SSE client (Move-37 insight #5).
// Decouples worker execution from the coordinator host: local runs stay unchanged when local capacity is available;
// when local slots saturate (or a remote node is selected), workers spill to remote headless worker daemons over
// authenticated HTTP/SSE with git bundle + patch round-trip handoff.
import { execFile, execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { Effect } from "effect"
import { factoryConfig } from "./config.ts"
import { WorkerLeaseStore, type ClaimLeaseInput, type WorkerLease, type WorkerNode } from "./workerLeases.ts"

export type RemoteWorkerEvent = {
  readonly type: string
  readonly data: Record<string, unknown>
}

export type RemoteSessionHandle = {
  send(prompt: string): Promise<unknown>
  abort(): Promise<void>
  disconnect(): Promise<void>
  setModel(model: string, options?: { reasoningEffort?: never }): Promise<void>
}

export type WorktreeBundle = {
  readonly baseSha: string
  readonly branch: string
  readonly bundleBase64: string
  readonly dirtyPatch: string
}

const execFileAsync = promisify(execFile)

/** Pack a local git worktree without blocking the coordinator event loop. */
export const packWorktreeBundle = async (workdir: string): Promise<WorktreeBundle> => {
  const gitOutput = async (...args: string[]) =>
    (await execFileAsync("git", ["-C", workdir, ...args], { encoding: "utf8" })).stdout.trim()
  const baseSha = await gitOutput("rev-parse", "HEAD")
  const branch = (await gitOutput("rev-parse", "--abbrev-ref", "HEAD").catch(() => "")) || "HEAD"
  const tmp = mkdtempSync(path.join(tmpdir(), "sf-bundle-pack-"))
  const bundlePath = path.join(tmp, "repo.bundle")
  try {
    await execFileAsync("git", ["-C", workdir, "bundle", "create", bundlePath, "HEAD"])
    const bundleBase64 = (await readFile(bundlePath)).toString("base64")
    const indexPath = path.join(tmp, "index")
    const env = { ...process.env, GIT_INDEX_FILE: indexPath }
    await execFileAsync("git", ["-C", workdir, "read-tree", "HEAD"], { env })
    await execFileAsync("git", ["-C", workdir, "add", "-A"], { env })
    const { stdout: dirtyPatch } = await execFileAsync("git", ["-C", workdir, "diff", "--binary", "--cached", "HEAD"], {
      encoding: "utf8",
      env,
    })
    return { baseSha, branch, bundleBase64, dirtyPatch }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** Materialize a transferred git bundle + optional dirty patch into a fresh directory on a remote worker host. */
export const unpackWorktreeBundle = (bundle: WorktreeBundle, destDir: string): void => {
  mkdirSync(destDir, { recursive: true })
  const tmp = mkdtempSync(path.join(tmpdir(), "sf-bundle-unpack-"))
  const bundlePath = path.join(tmp, "repo.bundle")
  try {
    writeFileSync(bundlePath, Buffer.from(bundle.bundleBase64, "base64"))
    execFileSync("git", ["clone", bundlePath, destDir], { stdio: ["ignore", "pipe", "pipe"] })
    execFileSync("git", ["-C", destDir, "checkout", bundle.baseSha], {
      stdio: ["ignore", "pipe", "pipe"],
    })
    if (bundle.dirtyPatch.trim()) {
      const res = spawnSync("git", ["-C", destDir, "apply", "--binary", "--whitespace=nowarn", "-"], {
        input: bundle.dirtyPatch,
        encoding: "utf8",
      })
      if (res.status !== 0) throw new Error(`git apply dirtyPatch failed: ${res.stderr}`)
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** Extract all tracked + untracked changes from a remote worktree relative to `baseSha` as a unified patch. */
export const extractWorktreePatch = (workdir: string, baseSha: string): string => {
  execFileSync("git", ["-C", workdir, "add", "-A"], { stdio: ["ignore", "pipe", "pipe"] })
  const diff = execFileSync("git", ["-C", workdir, "diff", "--binary", baseSha], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
  return diff
}

/** Apply a unified patch returned by a remote worker back into the coordinator's local worktree. */
export const applyWorktreePatch = (workdir: string, patch: string): boolean => {
  if (!patch.trim()) return false
  const res = spawnSync("git", ["-C", workdir, "apply", "--whitespace=nowarn", "-"], {
    input: patch,
    encoding: "utf8",
  })
  if (res.status !== 0) throw new Error(`failed to apply remote worker patch: ${res.stderr}`)
  return true
}

const authHeaders = (token?: string): Record<string, string> => ({
  "content-type": "application/json",
  ...(token ? { authorization: `Bearer ${token}` } : {}),
})

export type RemoteFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

/**
 * Session implementation backed by a remote `remote-worker.ts` HTTP/SSE daemon.
 * Implements the exact `Session` contract from `factory.ts`.
 */
export class RemoteSession implements RemoteSessionHandle {
  private readonly abortController = new AbortController()
  private streamDone: Promise<void> | null = null
  private closed = false
  private patchError: string | null = null

  constructor(
    readonly workerId: string,
    private readonly baseUrl: string,
    private readonly localWorkdir: string,
    private readonly token: string | undefined,
    private readonly onEvent: (ev: RemoteWorkerEvent) => void,
    private readonly onHeartbeat?: () => void,
    private readonly fetchFn: RemoteFetch = globalThis.fetch,
  ) {}

  /** Open the SSE event stream from the remote worker node and forward events until done or disconnected. */
  connectEvents(): void {
    this.streamDone = this.readSse().catch((e) => {
      if (!this.closed) {
        this.onEvent({
          type: "session.error",
          data: {
            message: `remote event stream failed: ${e instanceof Error ? e.message : String(e)}`,
          },
        })
      }
    })
  }

  private async readSse(): Promise<void> {
    const res = await this.fetchFn(`${this.baseUrl}/workers/${encodeURIComponent(this.workerId)}/events`, {
      headers: this.token ? { authorization: `Bearer ${this.token}` } : {},
      signal: this.abortController.signal,
    })
    if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`)
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ""
    while (!this.closed) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const frames = buf.split("\n\n")
      buf = frames.pop() ?? ""
      for (const frame of frames) {
        const dataLines = frame
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
        if (!dataLines.length) continue
        let ev: RemoteWorkerEvent
        try {
          ev = JSON.parse(dataLines.join("\n")) as RemoteWorkerEvent
        } catch {
          continue
        }
        this.onHeartbeat?.()
        if (ev.type === "worker.patch" && typeof ev.data.patch === "string" && ev.data.patch.trim()) {
          try {
            if (existsSync(this.localWorkdir)) applyWorktreePatch(this.localWorkdir, ev.data.patch)
          } catch (e) {
            this.patchError = e instanceof Error ? e.message : String(e)
            this.onEvent({
              type: "session.error",
              data: { message: `remote worker patch could not be applied: ${this.patchError}` },
            })
            continue
          }
        }
        if (ev.type === "session.idle" && this.patchError) {
          this.patchError = null
          continue
        }
        this.onEvent(ev)
      }
    }
  }

  async send(prompt: string): Promise<unknown> {
    this.patchError = null
    const r = await this.fetchFn(`${this.baseUrl}/workers/${encodeURIComponent(this.workerId)}/send`, {
      method: "POST",
      headers: authHeaders(this.token),
      body: JSON.stringify({ prompt }),
    })
    if (!r.ok) throw new Error(`remote send ${r.status}: ${await r.text()}`)
    return r.json()
  }

  async abort(): Promise<void> {
    await this.fetchFn(`${this.baseUrl}/workers/${encodeURIComponent(this.workerId)}/abort`, {
      method: "POST",
      headers: authHeaders(this.token),
    }).catch(() => {})
  }

  async setModel(model: string): Promise<void> {
    const r = await this.fetchFn(`${this.baseUrl}/workers/${encodeURIComponent(this.workerId)}/model`, {
      method: "POST",
      headers: authHeaders(this.token),
      body: JSON.stringify({ model }),
    })
    if (!r.ok) throw new Error(`remote setModel ${r.status}: ${await r.text()}`)
  }

  async disconnect(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.abortController.abort()
    await this.fetchFn(`${this.baseUrl}/workers/${encodeURIComponent(this.workerId)}/stop`, {
      method: "POST",
      headers: authHeaders(this.token),
    }).catch(() => {})
    await this.streamDone?.catch(() => {})
  }

  async stop(): Promise<void> {
    await this.disconnect()
  }
}

export type RemoteStartInput = {
  readonly workerId: string
  readonly name: string
  readonly model: string
  readonly workdir: string
  readonly task: string
  readonly onEvent: (ev: RemoteWorkerEvent) => void
  readonly onHeartbeat?: () => void
}

/** Coordinates local/remote node health, lease allocation, and remote session startup. */
export class WorkerRunnerRegistry {
  readonly leases: WorkerLeaseStore
  private readonly explicitLocalMax: boolean
  private readonly fetchFn: RemoteFetch

  constructor(root: string, opts?: { readonly localMaxSlots?: number; readonly fetchFn?: RemoteFetch }) {
    this.explicitLocalMax = opts?.localMaxSlots !== undefined
    this.fetchFn = opts?.fetchFn ?? globalThis.fetch
    this.leases = new WorkerLeaseStore(root, opts)
    this.leases.syncConfiguredRemoteNodes()
  }

  /** Probe a remote node's `/health` endpoint and update its health & maxSlots in SQLite. */
  probeNodeEffect(node: WorkerNode): Effect.Effect<{ readonly healthy: boolean; readonly maxSlots: number }, never> {
    return Effect.promise(async () => {
      if (node.kind === "local" || !node.url) return { healthy: true, maxSlots: node.maxSlots }
      try {
        const r = await this.fetchFn(`${node.url.replace(/\/$/, "")}/health`, {
          headers:
            node.token || process.env.SF_REMOTE_TOKEN
              ? { authorization: `Bearer ${node.token ?? process.env.SF_REMOTE_TOKEN}` }
              : {},
          signal: AbortSignal.timeout(3000),
        })
        if (!r.ok) {
          this.leases.setNodeHealth(node.id, false)
          return { healthy: false, maxSlots: node.maxSlots }
        }
        const body = (await r.json()) as { maxSlots?: number }
        const maxSlots = typeof body.maxSlots === "number" && body.maxSlots > 0 ? body.maxSlots : node.maxSlots
        this.leases.setNodeHealth(node.id, true, maxSlots)
        return { healthy: true, maxSlots }
      } catch {
        this.leases.setNodeHealth(node.id, false)
        return { healthy: false, maxSlots: node.maxSlots }
      }
    })
  }

  /** Claim a node lease for a worker (local first until capped, then least-loaded healthy remote node). */
  allocate(input: ClaimLeaseInput): { ok: true; lease: WorkerLease; node: WorkerNode } | { ok: false; error: string } {
    this.leases.syncConfiguredRemoteNodes()
    if (!this.explicitLocalMax) {
      const localMax = factoryConfig().runner.max_local_workers
      const currentLocal = this.leases.getNode("local")
      if (currentLocal && currentLocal.maxSlots !== localMax && localMax >= 0) {
        this.leases.registerNode({
          id: "local",
          kind: "local",
          url: null,
          maxSlots: localMax,
          healthy: true,
        })
      }
    }
    return this.leases.claimLease(input)
  }

  heartbeat(workerId: string): boolean {
    return this.leases.renewLease(workerId)
  }

  /** Refresh remote health before spillover when local capacity is full. */
  async refreshRemoteHealth(): Promise<void> {
    const remotes = this.leases.listNodes().filter((node) => node.kind === "remote")
    await Promise.all(remotes.map((node) => Effect.runPromise(this.probeNodeEffect(node))))
  }

  release(workerId: string): boolean {
    return this.leases.releaseLease(workerId)
  }

  reapExpired(nowMs?: number, liveWorkerIds?: ReadonlySet<string>): WorkerLease[] {
    return this.leases.expireStaleLeases(nowMs, liveWorkerIds)
  }

  /** Start a worker on a remote node: packs git bundle, calls `POST /workers/start`, and opens the SSE stream. */
  async startRemote(node: WorkerNode, input: RemoteStartInput): Promise<RemoteSession> {
    if (node.kind !== "remote" || !node.url) throw new Error(`node "${node.id}" is not a remote worker node`)
    const baseUrl = node.url.replace(/\/$/, "")
    const token = node.token ?? process.env.SF_REMOTE_TOKEN
    const bundle = await packWorktreeBundle(input.workdir)
    const r = await this.fetchFn(`${baseUrl}/workers/start`, {
      method: "POST",
      headers: authHeaders(token),
      body: JSON.stringify({
        workerId: input.workerId,
        name: input.name,
        model: input.model,
        task: input.task,
        bundle,
      }),
    })
    if (!r.ok) throw new Error(`remote node ${node.id} start failed (${r.status}): ${await r.text()}`)
    const session = new RemoteSession(
      input.workerId,
      baseUrl,
      input.workdir,
      token,
      input.onEvent,
      input.onHeartbeat ?? (() => void this.heartbeat(input.workerId)),
      this.fetchFn,
    )
    session.connectEvents()
    return session
  }
}
