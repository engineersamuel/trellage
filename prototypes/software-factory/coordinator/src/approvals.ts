// Decisions the human must make before the factory continues: approvals (plan, review findings)
// and questions (missing context). The coordinator opens one with request_approval or ask_user;
// any UI or the sf CLI answers it.
import { Database } from "bun:sqlite"
import { existsSync, readFileSync, renameSync } from "node:fs"
import path from "node:path"
import { Exit } from "effect"
import { ATTENTION_KINDS, decodeDecision, type AttentionKind } from "../../shared/approvals.ts"
import type { Shadow } from "./shadow.ts"

export { ATTENTION_KINDS, type AttentionKind }

export type Approval = {
  id: string
  /** approval: pick one option. question: pick an option or answer in free text. */
  kind: "approval" | "question"
  /** Conversation the request belongs to, so a UI can open it. */
  threadId: string | null
  title: string
  /** Markdown body: what was done and what happens on each choice. */
  summary: string
  options: string[]
  /** Optional one-line consequence per option ("what happens next"), same order as options. */
  optionDetails: string[]
  /** Free-text answers are allowed (always true for questions). */
  allowText: boolean
  /** Short label of who asks and why, e.g. "coordinator · review of b39040eb". */
  context: string
  status: "pending" | "answered"
  answer: string | null
  note: string | null
  createdAt: number
  answeredAt: number | null
  /** Who answered when it was not the human (a goal runner); null for the human. */
  answeredBy: string | null
  /** Conversation whose report this decision answers; the answer is relayed to it. */
  reportThreadId?: string
  /** What is decided; goal runs answer by topic. */
  topic?: "plan" | "findings" | "ship" | "other" | "budget" | "goal"
  /** Bottleneck category: hands-on ops setup, subjective taste choice, or irreversible accountability sign-off. */
  attentionKind?: AttentionKind
  /** Only the human answers it: no rule (Chief of Staff R1) may. */
  humanOnly?: boolean
  /** Human-only escalation class verified at intake. */
  escalationClass?: string
  /** Version-pinned epic plan hash bound to this approval card. */
  planHash?: string
  /** Shadow mode: what Jev predicted the human would answer. */
  shadow?: Shadow | null
}

const ACCOUNTABILITY_TEXT =
  /\b(ship|merge|push|delete|remove|drop|force|reset|release|deploy|publish|budget|cost|spend|billing|config|prompt|instructions\.md|goal|promote|secret)\b/i
const OPS_TEXT =
  /\b(auth|login|oauth|token|credential|ssh|gpg|vpn|proxy|port|daemon|service|docker|container|kube|install|upgrade|brew|path|env|permission|chmod|disk|quota|rate[\s-]?limit|health|restart|stuck|blocked|host|cert|tls|firewall|tailscale|gh auth|az login|missing tool|credential|env var)\b/i

/**
 * Deterministic human-attention bucket for a decision:
 * - accountability: irreversible or authority-bearing approvals (ship, merge, delete, budget, config, goal, humanOnly)
 * - ops: hands-on host, auth, credential, tooling, or environment setup
 * - taste: subjective product, design, architecture, plan, or findings choices
 */
export const classifyAttentionKind = (
  a: Pick<Approval, "title" | "summary" | "options" | "topic" | "humanOnly">,
): AttentionKind => {
  if (a.topic === "ship" || a.topic === "budget" || a.topic === "goal" || a.humanOnly) return "accountability"
  const optionsText = a.options.join(" ")
  if (ACCOUNTABILITY_TEXT.test(optionsText)) return "accountability"
  if (OPS_TEXT.test(a.title)) return "ops"
  if (ACCOUNTABILITY_TEXT.test(a.title)) return "accountability"
  if (OPS_TEXT.test(a.summary.slice(0, 600))) return "ops"
  return "taste"
}

/**
 * Decode stored rows with the same Schema the UIs use. Older rows get defaults (kind, context, ...);
 * a row that cannot be decoded is dropped with a warning instead of losing the whole file.
 */
export const decodeStored = (rows: unknown): Approval[] => {
  if (!Array.isArray(rows)) return []
  const out: Approval[] = []
  for (const row of rows) {
    const exit = decodeDecision(row)
    if (Exit.isSuccess(exit)) out.push(exit.value as Approval)
    else
      console.warn(
        `approvals: dropped a stored row that does not match the schema: ${JSON.stringify(row).slice(0, 200)}`,
      )
  }
  return out
}

/** An accepted ship approval: the branch a finish worker may push, and the pushes made under it so far. */
export type ShipGrant = { id: string; scopeId: string; branch: string; pushes: number }

/** A human ship decision only covers the exact risk assessment shown before that decision. */
export const humanShipApprovalIsCurrent = (approval: Approval | undefined, evaluatedAt: number): boolean =>
  approval !== undefined &&
  approval.topic === "ship" &&
  approval.status === "answered" &&
  approval.answer === approval.options[0] &&
  approval.answeredBy === null &&
  approval.answeredAt !== null &&
  approval.answeredAt >= evaluatedAt

const KEEP = 200

/** Decisions and ship grants in SQLite (approvals.db), so both survive a restart. */
export class Approvals {
  private items: Approval[] = []
  private readonly db: Database

  constructor(root: string) {
    this.db = new Database(path.join(root, "approvals.db"), { create: true })
    this.db.run("PRAGMA journal_mode = WAL")
    this.db.run(
      "CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, data TEXT NOT NULL)",
    )
    this.db.run(
      "CREATE TABLE IF NOT EXISTS ship_grants (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, branch TEXT NOT NULL, pushes INTEGER NOT NULL DEFAULT 0)",
    )
    this.db.run(
      "CREATE TABLE IF NOT EXISTS decision_ledger (id TEXT PRIMARY KEY, workdir TEXT NOT NULL, created_at INTEGER NOT NULL, data TEXT NOT NULL)",
    )
    this.importJson(path.join(root, "approvals.json"))
    const rows = this.db.query("SELECT data FROM approvals ORDER BY created_at, rowid").all() as {
      data: string
    }[]
    this.items = decodeStored(rows.map((r) => JSON.parse(r.data)))
  }

  /** Move an approvals.json from before SQLite into the table once, then rename it. */
  private importJson(file: string) {
    if (!existsSync(file)) return
    try {
      const rows = decodeStored(JSON.parse(readFileSync(file, "utf8")))
      const insert = this.db.prepare("INSERT OR IGNORE INTO approvals (id, created_at, data) VALUES (?, ?, ?)")
      this.db.transaction(() => rows.forEach((a) => insert.run(a.id, a.createdAt, JSON.stringify(a))))()
    } catch (e) {
      console.warn(`approvals: ${file} is not valid JSON, not imported: ${e}`)
    }
    renameSync(file, `${file}.imported`)
  }

  private save(a: Approval) {
    this.db.run("INSERT OR REPLACE INTO approvals (id, created_at, data) VALUES (?, ?, ?)", [
      a.id,
      a.createdAt,
      JSON.stringify(a),
    ])
  }

  /** Keep the newest KEEP decisions; an older one's ship grant goes with it. */
  private prune() {
    if (this.items.length <= KEEP) return
    const old = this.items.splice(0, this.items.length - KEEP).map((a) => a.id)
    const marks = old.map(() => "?").join(",")
    this.db.run(`DELETE FROM approvals WHERE id IN (${marks})`, old)
    this.db.run(`DELETE FROM ship_grants WHERE id IN (${marks})`, old)
  }

  /** Mark approval `id` as a request to ship `branch` from conversation `scopeId`. */
  addShip(id: string, scopeId: string, branch: string): void {
    this.db.run("INSERT OR IGNORE INTO ship_grants (id, scope_id, branch) VALUES (?, ?, ?)", [id, scopeId, branch])
  }

  /** Ship grants whose approval the human answered with the first option, oldest first. */
  acceptedShips(scopeId: string, branch: string): ShipGrant[] {
    const rows = this.db
      .query(
        "SELECT id, scope_id AS scopeId, branch, pushes FROM ship_grants WHERE scope_id = ? AND branch = ? ORDER BY rowid",
      )
      .all(scopeId, branch) as ShipGrant[]
    return rows.filter((g) => {
      const a = this.get(g.id)
      return a?.status === "answered" && a.answer === a.options[0]
    })
  }

  /** The conversation (scope id) a ship approval was requested from, or null when `id` is not a ship request. */
  shipScope(id: string): string | null {
    const r = this.db.query("SELECT scope_id AS scopeId FROM ship_grants WHERE id = ?").get(id) as {
      scopeId: string
    } | null
    return r?.scopeId ?? null
  }

  /** Save a grant's push count. */
  setPushes(g: ShipGrant): void {
    this.db.run("UPDATE ship_grants SET pushes = ? WHERE id = ?", [g.pushes, g.id])
  }

  list(): Approval[] {
    return this.items
  }

  /** Persist an answered decision as coordinator-owned provenance, separate from the editable worktree copy. */
  recordDecision(workdir: string, a: Approval): void {
    if (!workdir || a.status !== "answered" || !a.answer) return
    const data = {
      id: a.id,
      title: a.title,
      answer: a.answer,
      note: a.note,
      escalationClass: a.escalationClass ?? null,
      answeredBy: a.answeredBy ?? "human",
      at: a.answeredAt ?? Date.now(),
    }
    this.db.run("INSERT OR IGNORE INTO decision_ledger (id, workdir, created_at, data) VALUES (?, ?, ?, ?)", [
      a.id,
      path.resolve(workdir),
      data.at,
      JSON.stringify(data),
    ])
  }

  /** Read every coordinator-recorded decision for this exact worktree path. */
  decisionEntries(workdir: string): {
    id: string
    title: string
    answer: string
    note?: string | null
    escalationClass?: string | null
    answeredBy?: string | null
    at?: number
  }[] {
    const rows = this.db
      .query("SELECT data FROM decision_ledger WHERE workdir = ? ORDER BY created_at, rowid")
      .all(path.resolve(workdir)) as { data: string }[]
    return rows.flatMap(({ data }) => {
      try {
        return [JSON.parse(data) as ReturnType<Approvals["decisionEntries"]>[number]]
      } catch {
        console.warn("approvals: ignored invalid coordinator decision-ledger record")
        return []
      }
    })
  }

  pending(): Approval[] {
    return this.items.filter((a) => a.status === "pending")
  }

  get(id: string): Approval | undefined {
    return this.items.find((x) => x.id === id)
  }

  open(
    a: Pick<Approval, "threadId" | "title" | "summary" | "options"> &
      Partial<
        Pick<
          Approval,
          | "kind"
          | "allowText"
          | "context"
          | "optionDetails"
          | "reportThreadId"
          | "topic"
          | "humanOnly"
          | "attentionKind"
          | "escalationClass"
          | "planHash"
        >
      >,
  ): Approval {
    const kind = a.kind ?? "approval"
    if (a.optionDetails && a.optionDetails.length && a.optionDetails.length !== a.options.length)
      throw new Error("optionDetails must have one entry per option")
    const item: Approval = {
      kind,
      allowText: kind === "question" || (a.allowText ?? false),
      context: a.context ?? "coordinator",
      ...a,
      attentionKind: a.attentionKind ?? classifyAttentionKind(a),
      optionDetails: a.optionDetails ?? [],
      id: crypto.randomUUID().slice(0, 8),
      status: "pending",
      answer: null,
      note: null,
      createdAt: Date.now(),
      answeredAt: null,
      answeredBy: null,
    }
    this.items.push(item)
    this.save(item)
    this.prune()
    return item
  }

  setShadow(id: string, shadow: Shadow | null): Approval | undefined {
    const a = this.get(id)
    if (a) {
      a.shadow = shadow
      // Refine heuristic kind with Jev only when the decision is not locked to accountability by topic/humanOnly.
      if (shadow?.attentionKind && a.topic !== "ship" && a.topic !== "budget" && a.topic !== "goal" && !a.humanOnly) {
        a.attentionKind = shadow.attentionKind
      }
      this.save(a)
    }
    return a
  }

  /** Record the answer. Throws on an unknown id, a closed approval, or an option that was not offered. */
  answer(id: string, answer: string, note: string | null, by: string | null = null): Approval {
    const a = this.items.find((x) => x.id === id)
    if (!a) throw new Error(`unknown approval ${id}`)
    if (a.status !== "pending") throw new Error(`approval ${id} is already answered: ${a.answer}`)
    if (!answer.trim()) throw new Error("answer is empty")
    if (!a.allowText && !a.options.includes(answer))
      throw new Error(`answer must be one of ${JSON.stringify(a.options)}`)
    Object.assign(a, { status: "answered", answer, note, answeredAt: Date.now(), answeredBy: by })
    this.save(a)
    return a
  }
}

/** The prompt the coordinator gets when the user answers, so it continues the delivery loop. */
export const answerPrompt = (a: Approval): string => {
  const relayTo = a.reportThreadId?.replace(/[^\w-]/g, "")
  return `[${a.kind} ${a.id} answered] "${a.title}": ${a.answer}${a.note ? `\nUser note: ${a.note}` : ""}\nContinue the delivery loop accordingly.${relayTo ? `\nRelay this answer to conversation ${relayTo} with message_conversation.` : ""}`
}

/**
 * One lesson line from the human's judgment: an answer other than the recommended first option, or a note.
 * Null for a rule's answer (by is set) or a plain default pick. Sub-coordinators read these with the repo's lessons.
 */
export const judgmentLesson = (a: Approval): string | null => {
  if (a.answeredBy || a.answer === null) return null
  const recommended = a.options[0]
  const differs = a.answer !== recommended
  if (!differs && !a.note) return null
  const pick = differs && recommended ? `chose "${a.answer}" over "${recommended}"` : `chose "${a.answer}"`
  return `Owner on "${a.title}": ${pick}${a.note ? `; note: ${a.note}` : ""}`.replace(/\s+/g, " ").slice(0, 300)
}
