import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Approvals } from "../src/approvals.ts"
import { factoryConfig } from "../src/config.ts"
import {
  appendDecisionLedger,
  checkEscalation,
  DECISIONS_FILE,
  decisionsAddendum,
  ESCALATION_CLASSES,
  readDecisionLedger,
  recordApprovalDecision,
} from "../src/escalation.ts"
import { coordinatorTools } from "../src/tools.ts"

const dirs: string[] = []
const tmpDir = () => {
  const d = mkdtempSync(path.join(tmpdir(), "sf-esc-"))
  dirs.push(d)
  return d
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe("escalation allowlist intake gate", () => {
  test("rejects missing or unknown escalationClass fail-closed", async () => {
    const missing = await checkEscalation({
      title: "Pick a variable name",
      summary: "foo or bar?",
    })
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing.error).toContain("Escalation rejected")
      expect(missing.error).toContain(DECISIONS_FILE)
    }

    const bad = await checkEscalation({
      title: "Refactor style",
      summary: "Should I split this helper?",
      escalationClass: "style_preference",
    })
    expect(bad.ok).toBe(false)
  })

  test("accepts allowed classes and ship requests, but only verified epic plans bypass Jev", async () => {
    const allowScorer = async () => 0.9
    for (const cls of ESCALATION_CLASSES) {
      const res = await checkEscalation(
        { title: `Need ${cls}`, summary: "details", escalationClass: cls },
        factoryConfig(),
        allowScorer,
      )
      expect(res.ok).toBe(true)
      if (res.ok) {
        expect(res.escalationClass).toBe(cls)
        expect(res.probability).toBe(0.9)
      }
    }
    const ship = await checkEscalation(
      { title: "Ship branch?", summary: "ready", ship: true },
      factoryConfig(),
      allowScorer,
    )
    expect(ship).toMatchObject({ ok: true, escalationClass: "live_infra" })

    const unverifiedPlan = await checkEscalation(
      { title: "Approve plan", summary: "plan", topic: "plan" },
      factoryConfig(),
      allowScorer,
    )
    expect(unverifiedPlan.ok).toBe(false)
    const verifiedPlan = await checkEscalation(
      { title: "Approve plan", summary: "plan", topic: "plan", verifiedPlanApproval: true },
      factoryConfig(),
      async () => {
        throw new Error("verified epic plan must not need a scorer")
      },
    )
    expect(verifiedPlan).toMatchObject({ ok: true, escalationClass: "explicit_signoff" })
  })

  test("rejects a declared class when Jev scores must-ask-human below threshold", async () => {
    const rejectScorer = async () => 0.15
    const res = await checkEscalation(
      {
        title: "Rename local helper?",
        summary: "Minor refactor",
        escalationClass: "product_decision",
      },
      factoryConfig(),
      rejectScorer,
    )
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.probability).toBe(0.15)
      expect(res.error).toContain("0.15")
      expect(res.error).toContain(DECISIONS_FILE)
    }
  })

  test("rejects a valid class when Jev is unavailable (scorer returns null)", async () => {
    const res = await checkEscalation(
      { title: "Need prod DB password", summary: "Not in env", escalationClass: "credentials" },
      factoryConfig(),
      async () => null,
    )
    expect(res).toMatchObject({ ok: false, escalationClass: "credentials", probability: null })
  })

  test("respects escalation.enforce = false when explicitly disabled", async () => {
    const cfg = { ...factoryConfig(), escalation: { enforce: false, jev_threshold: 0.5 } }
    const res = await checkEscalation({ title: "Any question", summary: "details" }, cfg, async () => 0)
    expect(res.ok).toBe(true)
  })

  test("ask_user and request_approval reject disallowed questions and publish factory.escalation_rejected", async () => {
    const opened: unknown[] = []
    const events: { type: string; data: unknown }[] = []
    const f = {
      approvals: { open: (a: unknown) => (opened.push(a), { id: "a1", ...(a as object) }) },
      publish: (_id: string, type: string, _w: unknown, _t: number, data: unknown) => events.push({ type, data }),
      currentThread: "t-1",
      escalationScorer: async () => 0.95,
    } as never
    const tools = coordinatorTools(f, { id: "sub-1", threadId: "t-1", workdir: tmpDir() })
    const askUser = tools.find((t) => t.name === "ask_user")!.handler as (a: Record<string, unknown>) => Promise<string>

    const rejected = JSON.parse(await askUser({ title: "Tabs or spaces?", summary: "Style choice", options: [] }))
    expect(rejected.error).toContain("Escalation rejected")
    expect(opened).toHaveLength(0)
    expect(events.some((e) => e.type === "factory.escalation_rejected")).toBe(true)

    const accepted = JSON.parse(
      await askUser({
        title: "Need AWS key",
        summary: "Missing credentials",
        options: [],
        escalationClass: "credentials",
      }),
    )
    expect(accepted.id).toBe("a1")
    expect(opened).toHaveLength(1)
  })
})

describe("durable decision ledger (.factory/decisions.md)", () => {
  test("persists answered approvals idempotently and injects them into worker prompt addenda", () => {
    const root = tmpDir()
    const wt = tmpDir()
    const approvals = new Approvals(root)
    const item = approvals.open({
      threadId: "t-1",
      title: "Use PostgreSQL or SQLite?",
      summary: "Choose storage backend",
      options: ["SQLite", "PostgreSQL"],
      escalationClass: "product_decision",
    })
    const answered = approvals.answer(item.id, "SQLite", "Keep local-first deployment")
    approvals.recordDecision(wt, answered)

    expect(recordApprovalDecision(wt, answered)).toBe(true)
    // Idempotent second write does not duplicate the entry.
    expect(recordApprovalDecision(wt, answered)).toBe(false)

    const ledger = readDecisionLedger(wt)
    expect(ledger).toContain(item.id)
    expect(ledger).toContain("Use PostgreSQL or SQLite?")
    expect(ledger).toContain("SQLite")
    expect(ledger).toContain("Keep local-first deployment")
    expect(ledger).toContain("product_decision")

    const addendum = decisionsAddendum(wt, approvals.decisionEntries(wt))
    expect(addendum).toContain("Prior decisions (verified by the coordinator")
    expect(addendum).toContain("Keep local-first deployment")

    // Additional entry appends cleanly after the first.
    expect(
      appendDecisionLedger(wt, {
        id: "local-2",
        title: "Retry backoff",
        answer: "Exponential with jitter",
        answeredBy: "worker",
      }),
    ).toBe(true)
    const raw = readFileSync(path.join(wt, ".factory", DECISIONS_FILE), "utf8")
    expect(raw.match(/<!-- decision:/g)?.length).toBe(2)
  })
})
