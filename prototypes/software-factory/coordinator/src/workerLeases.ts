// SQLite-backed worker node registry and lease store (Move-37 insight #5).
// Tracks local and remote worker nodes, enforces local slot caps, claims leases atomically, renews heartbeats, and
// expires stale leases when a node or worker disappears.
import { Database } from "bun:sqlite"
import path from "node:path"
import { Data, Effect, Exit, Schema } from "effect"
import { factoryConfig } from "./config.ts"

export const NodeKindSchema = Schema.Literals(["local", "remote"])
export type NodeKind = typeof NodeKindSchema.Type

export const WorkerNodeSchema = Schema.Struct({
  id: Schema.String,
  kind: NodeKindSchema,
  url: Schema.NullOr(Schema.String),
  maxSlots: Schema.Int,
  healthy: Schema.Boolean,
  lastSeenAt: Schema.Number,
  token: Schema.optionalKey(Schema.String),
})
export type WorkerNode = typeof WorkerNodeSchema.Type

export const LeaseStatusSchema = Schema.Literals(["active", "released", "expired"])
export type LeaseStatus = typeof LeaseStatusSchema.Type

export const WorkerLeaseSchema = Schema.Struct({
  workerId: Schema.String,
  nodeId: Schema.String,
  ownerId: Schema.String,
  workdir: Schema.String,
  status: LeaseStatusSchema,
  claimedAt: Schema.Number,
  heartbeatAt: Schema.Number,
  expiresAt: Schema.Number,
})
export type WorkerLease = typeof WorkerLeaseSchema.Type

export class NoAvailableNodeError extends Data.TaggedError("NoAvailableNodeError")<{
  readonly reason: string
}> {}

export type ClaimLeaseInput = {
  readonly workerId: string
  readonly ownerId: string
  readonly workdir: string
  readonly preferNodeId?: string
  readonly ttlSeconds?: number
  readonly nowMs?: number
  readonly liveWorkerIds?: readonly string[]
}

type NodeRow = {
  id: string
  kind: NodeKind
  url: string | null
  max_slots: number
  healthy: number
  last_seen_at: number
  token: string | null
}

type LeaseRow = {
  worker_id: string
  node_id: string
  owner_id: string
  workdir: string
  status: LeaseStatus
  claimed_at: number
  heartbeat_at: number
  expires_at: number
}

const toNode = (r: NodeRow): WorkerNode => ({
  id: r.id,
  kind: r.kind,
  url: r.url,
  maxSlots: r.max_slots,
  healthy: r.healthy !== 0,
  lastSeenAt: r.last_seen_at,
  ...(r.token ? { token: r.token } : {}),
})

const toLease = (r: LeaseRow): WorkerLease => ({
  workerId: r.worker_id,
  nodeId: r.node_id,
  ownerId: r.owner_id,
  workdir: r.workdir,
  status: r.status,
  claimedAt: r.claimed_at,
  heartbeatAt: r.heartbeat_at,
  expiresAt: r.expires_at,
})

/** Persistent SQLite lease and node registry (`leases.db`). */
export class WorkerLeaseStore {
  private readonly db: Database

  constructor(root: string, opts?: { readonly localMaxSlots?: number }) {
    this.db = new Database(path.join(root, "leases.db"), { create: true })
    this.db.run("PRAGMA journal_mode = WAL")
    this.db.run(`
      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        url TEXT,
        max_slots INTEGER NOT NULL,
        healthy INTEGER NOT NULL DEFAULT 1,
        last_seen_at INTEGER NOT NULL,
        token TEXT
      )
    `)
    this.db.run(`
      CREATE TABLE IF NOT EXISTS leases (
        worker_id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        workdir TEXT NOT NULL,
        status TEXT NOT NULL,
        claimed_at INTEGER NOT NULL,
        heartbeat_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      )
    `)
    const maxSlots = opts?.localMaxSlots ?? factoryConfig().runner.max_local_workers
    this.registerNode({
      id: "local",
      kind: "local",
      url: null,
      maxSlots,
      healthy: true,
      lastSeenAt: Date.now(),
    })
  }

  /** Upsert a worker node (local or remote). */
  registerNode(node: Omit<WorkerNode, "lastSeenAt"> & { readonly lastSeenAt?: number }): WorkerNode {
    const seen = node.lastSeenAt ?? Date.now()
    this.db.run(
      `INSERT INTO nodes (id, kind, url, max_slots, healthy, last_seen_at, token)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         kind = excluded.kind,
         url = excluded.url,
         max_slots = excluded.max_slots,
         healthy = excluded.healthy,
         last_seen_at = excluded.last_seen_at,
         token = COALESCE(excluded.token, nodes.token)`,
      [node.id, node.kind, node.url, node.maxSlots, node.healthy ? 1 : 0, seen, node.token ?? null],
    )
    return this.getNode(node.id)!
  }

  /** Sync configured remote node URLs from `[runner].remote_nodes` without wiping explicit health/slot updates. */
  syncConfiguredRemoteNodes(urls: readonly string[] = factoryConfig().runner.remote_nodes, defaultSlots = 4): void {
    const nowMs = Date.now()
    for (const raw of urls) {
      const url = raw.trim().replace(/\/$/, "")
      if (!url) continue
      const id = `remote-${url.replace(/^https?:\/\//, "").replace(/[^a-zA-Z0-9._-]+/g, "_")}`
      const existing = this.getNode(id)
      if (!existing) {
        this.registerNode({
          id,
          kind: "remote",
          url,
          maxSlots: defaultSlots,
          healthy: true,
          lastSeenAt: nowMs,
        })
      }
    }
  }

  setNodeHealth(nodeId: string, healthy: boolean, maxSlots?: number): WorkerNode | undefined {
    const existing = this.getNode(nodeId)
    if (!existing) return undefined
    this.db.run("UPDATE nodes SET healthy = ?, max_slots = ?, last_seen_at = ? WHERE id = ?", [
      healthy ? 1 : 0,
      maxSlots ?? existing.maxSlots,
      Date.now(),
      nodeId,
    ])
    return this.getNode(nodeId)
  }

  getNode(id: string): WorkerNode | undefined {
    const r = this.db.query("SELECT * FROM nodes WHERE id = ?").get(id) as NodeRow | null
    return r ? toNode(r) : undefined
  }

  listNodes(): (WorkerNode & { readonly activeLeases: number })[] {
    const nodes = (this.db.query("SELECT * FROM nodes ORDER BY kind ASC, id ASC").all() as NodeRow[]).map(toNode)
    const counts = this.activeCountByNode()
    return nodes.map((n) => ({ ...n, activeLeases: counts.get(n.id) ?? 0 }))
  }

  private activeCountByNode(): Map<string, number> {
    const rows = this.db
      .query("SELECT node_id, COUNT(*) AS cnt FROM leases WHERE status = 'active' GROUP BY node_id")
      .all() as { node_id: string; cnt: number }[]
    return new Map(rows.map((r) => [r.node_id, r.cnt]))
  }

  getLease(workerId: string): WorkerLease | undefined {
    const r = this.db.query("SELECT * FROM leases WHERE worker_id = ?").get(workerId) as LeaseRow | null
    return r ? toLease(r) : undefined
  }

  listLeases(status?: LeaseStatus): WorkerLease[] {
    const rows = status
      ? (this.db
          .query("SELECT * FROM leases WHERE status = ? ORDER BY claimed_at DESC LIMIT 200")
          .all(status) as LeaseRow[])
      : (this.db.query("SELECT * FROM leases ORDER BY claimed_at DESC LIMIT 200").all() as LeaseRow[])
    return rows.map(toLease)
  }

  /** Expire active leases whose `expires_at <= nowMs`. Returns all newly expired leases. */
  expireStaleLeases(nowMs = Date.now(), liveWorkerIds: ReadonlySet<string> = new Set()): WorkerLease[] {
    return this.db.transaction(() => {
      const stale = (
        this.db.query("SELECT * FROM leases WHERE status = 'active' AND expires_at <= ?").all(nowMs) as LeaseRow[]
      )
        .filter((l) => !liveWorkerIds.has(l.worker_id))
        .map(toLease)
      for (const l of stale) {
        this.db.run("UPDATE leases SET status = 'expired' WHERE worker_id = ? AND status = 'active'", [l.workerId])
      }
      return stale.map((l) => ({ ...l, status: "expired" as const }))
    })()
  }

  /**
   * Atomically claim a lease for `workerId`:
   * 1. Expires stale leases first.
   * 2. Picks `preferNodeId` if specified and has capacity; else picks `local` if under `maxSlots` (0 = unlimited);
   *    else picks the least-loaded healthy `remote` node with available slots.
   */
  claimLeaseEffect(
    input: ClaimLeaseInput,
  ): Effect.Effect<{ readonly lease: WorkerLease; readonly node: WorkerNode }, NoAvailableNodeError> {
    return Effect.suspend(() => {
      const nowMs = input.nowMs ?? Date.now()
      const ttlMs = (input.ttlSeconds ?? factoryConfig().runner.lease_ttl_seconds) * 1000
      const result = this.db.transaction((): { lease: WorkerLease; node: WorkerNode } | { error: string } => {
        const liveWorkerIds = input.liveWorkerIds ?? []
        if (liveWorkerIds.length) {
          const marks = liveWorkerIds.map(() => "?").join(", ")
          this.db.run(
            `UPDATE leases SET status = 'expired'
             WHERE status = 'active' AND expires_at <= ? AND worker_id NOT IN (${marks})`,
            [nowMs, ...liveWorkerIds],
          )
        } else {
          this.db.run("UPDATE leases SET status = 'expired' WHERE status = 'active' AND expires_at <= ?", [nowMs])
        }
        const counts = this.activeCountByNode()
        const nodes = (this.db.query("SELECT * FROM nodes WHERE healthy = 1").all() as NodeRow[]).map(toNode)
        const hasCapacity = (n: WorkerNode) => n.maxSlots === 0 || (counts.get(n.id) ?? 0) < n.maxSlots

        let chosen: WorkerNode | undefined
        if (input.preferNodeId) {
          const pref = nodes.find((n) => n.id === input.preferNodeId)
          if (pref && hasCapacity(pref)) chosen = pref
        }
        if (!chosen) {
          const local = nodes.find((n) => n.id === "local")
          if (local && hasCapacity(local)) {
            chosen = local
          } else {
            const remotes = nodes
              .filter((n) => n.kind === "remote" && hasCapacity(n))
              .sort((a, b) => (counts.get(a.id) ?? 0) - (counts.get(b.id) ?? 0))
            chosen = remotes[0]
          }
        }
        if (!chosen) {
          return {
            error: `no worker node with free capacity (${nodes.map((n) => `${n.id}:${counts.get(n.id) ?? 0}/${n.maxSlots || "∞"}`).join(", ") || "none"})`,
          }
        }

        const expiresAt = nowMs + ttlMs
        this.db.run(
          `INSERT OR REPLACE INTO leases (worker_id, node_id, owner_id, workdir, status, claimed_at, heartbeat_at, expires_at)
           VALUES (?, ?, ?, ?, 'active', ?, ?, ?)`,
          [input.workerId, chosen.id, input.ownerId, input.workdir, nowMs, nowMs, expiresAt],
        )
        const lease: WorkerLease = {
          workerId: input.workerId,
          nodeId: chosen.id,
          ownerId: input.ownerId,
          workdir: input.workdir,
          status: "active",
          claimedAt: nowMs,
          heartbeatAt: nowMs,
          expiresAt,
        }
        return { lease, node: chosen }
      })()

      if ("error" in result) return Effect.fail(new NoAvailableNodeError({ reason: result.error }))
      return Effect.succeed(result)
    })
  }

  claimLease(
    input: ClaimLeaseInput,
  ): { ok: true; lease: WorkerLease; node: WorkerNode } | { ok: false; error: string } {
    const exit = Effect.runSyncExit(this.claimLeaseEffect(input))
    if (Exit.isSuccess(exit)) return { ok: true, ...exit.value }
    const fail = exit.cause.reasons.find((r) => "error" in r)
    const reason = fail && "error" in fail ? (fail.error as NoAvailableNodeError).reason : String(exit.cause)
    return { ok: false, error: reason }
  }

  /** Renew an active lease's TTL. Returns false if the lease does not exist or is no longer active. */
  renewLease(workerId: string, ttlSeconds = factoryConfig().runner.lease_ttl_seconds, nowMs = Date.now()): boolean {
    const res = this.db.run(
      "UPDATE leases SET heartbeat_at = ?, expires_at = ? WHERE worker_id = ? AND status = 'active'",
      [nowMs, nowMs + ttlSeconds * 1000, workerId],
    )
    return res.changes > 0
  }

  /** Release a lease when a worker finishes or stops. */
  releaseLease(workerId: string): boolean {
    const res = this.db.run("UPDATE leases SET status = 'released' WHERE worker_id = ? AND status = 'active'", [
      workerId,
    ])
    return res.changes > 0
  }
}
