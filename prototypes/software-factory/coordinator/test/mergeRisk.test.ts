import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { factoryConfig } from "../src/config.ts"
import { r14Blocker } from "../src/cos.ts"
import type { Evaluation } from "../src/evaluate.ts"
import {
  assessMergeRisk,
  buildImpactMap,
  buildRollbackRunbook,
  mergeRiskMatchesHead,
  mergeRiskMarkdown,
  type MergeRiskInput,
} from "../src/mergeRisk.ts"
import { prBody, type Sdlc } from "../src/sdlc.ts"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const passingEval = (): Evaluation => ({
  id: "ev-1",
  scopeId: "s-1",
  threadId: "t-1",
  workdir: "/tmp/wt",
  status: "done",
  round: 1,
  model: "sonnet",
  verdicts: [{ id: "AC-1", verdict: "pass", command: "bun test", output: "ok", note: "" }],
  workerIds: ["w-1"],
  notes: [],
  at: 2,
})

const cleanInput = (): MergeRiskInput => ({
  request: "Add pagination helper",
  criteria: ["returns slices"],
  files: [
    { path: "src/paginate.ts", added: 20, removed: 2 },
    { path: "test/paginate.test.ts", added: 30, removed: 0 },
  ],
  risk: {
    tier: "T1",
    reasons: [],
    files: 2,
    lines: 52,
    docsOnly: false,
    touchesDeps: false,
    touchesDocs: false,
  },
  scopeWarning: null,
  unprovenCriteria: [],
  evaluation: passingEval(),
  diffExcerpt: "+export const paginate = (xs: unknown[]) => xs.slice(0, 10)",
})

describe("5-axis merge-risk vector", () => {
  test("all-low vector allows R14 autonomous grant and renders PR impact/rollback", async () => {
    const cfg = factoryConfig()
    const assessment = await Effect.runPromise(
      assessMergeRisk(cleanInput(), cfg, {
        available: () => true,
        record: () => {},
        ask: (async () => ({
          answers: {
            alignment: { noul: 0.1 },
            impact: { noul: 0.15 },
            verification: { noul: 0.1 },
            rollback: { noul: 0.05 },
            errorDetection: { noul: 0.1 },
          },
        })) as never,
      }),
    )

    expect(assessment.overall).toBe("low")
    expect(assessment.autoMergeAllowed).toBe(true)
    const pinned = { ...assessment, headSha: "abc123" }
    expect(mergeRiskMatchesHead(pinned, "abc123")).toBe(true)
    expect(mergeRiskMatchesHead(pinned, "def456")).toBe(false)
    expect(assessment.deriskAction).toBeNull()
    expect(r14Blocker(passingEval(), assessment, cfg)).toBeNull()

    const md = mergeRiskMarkdown(assessment)
    expect(md).toContain("| alignment | LOW |")
    expect(md).toContain("### Impact map")
    expect(md).toContain("src/paginate.ts")

    const dir = mkdtempSync(path.join(tmpdir(), "sf-mr-"))
    mkdirSync(path.join(dir, ".factory"), { recursive: true })
    writeFileSync(path.join(dir, ".factory", "evidence.md"), "AC-1: PASS — bun test — ok\n")
    const sdlc: Sdlc = {
      scopeId: "s-1",
      threadId: "t-1",
      request: "Add pagination helper",
      criteria: ["returns slices"],
      checks: [],
      risk: cleanInput().risk,
      gates: [],
      implementDoneAt: 1,
      verifyDoneAt: 2,
      startedAt: 1,
      workers: 2,
      findings: { kept: 0, dropped: 0 },
      reviewedCommit: null,
      reviewRounds: 0,
      implementerModel: null,
      firstLines: 52,
      scopeWarning: null,
      mergeRisk: assessment,
    }
    const body = prBody(sdlc, dir, "Added pagination.")
    expect(body).toContain("### Impact map")
    expect(body).toContain("git revert -m 1 <merge-sha>")
  })

  test("high Alignment or Error Detection triggers pre-ship de-risk action and blocks R14", async () => {
    const cfg = factoryConfig()
    const input = {
      ...cleanInput(),
      scopeWarning: "diff grew 3x outside requested area",
      diffExcerpt: "+try { save() } catch {}",
    }
    const assessment = await Effect.runPromise(assessMergeRisk(input, cfg, { available: () => false }))

    expect(assessment.axes.alignment.level).toBe("high")
    expect(assessment.axes.errorDetection.level).toBe("high")
    expect(assessment.autoMergeAllowed).toBe(false)
    expect(assessment.deriskAction).toContain("Alignment risk is high")
    expect(assessment.deriskAction).toContain("Error detection risk is high")

    const blocker = r14Blocker(passingEval(), assessment, cfg)
    expect(blocker).toContain("merge-risk vector requires human review")
    expect(blocker).toContain("alignment=high")
    expect(blocker).toContain("errorDetection=high")
  })

  test("Jev outage or incomplete answers fail closed on a clean diff", async () => {
    const cfg = factoryConfig()
    const unavailable = await Effect.runPromise(assessMergeRisk(cleanInput(), cfg, { available: () => false }))
    expect(unavailable.assessed).toBe(false)
    expect(unavailable.autoMergeAllowed).toBe(false)
    expect(unavailable.assessmentError).toContain("unavailable")
    expect(r14Blocker(passingEval(), unavailable, cfg)).toContain("assessment=unavailable")

    const partial = await Effect.runPromise(
      assessMergeRisk(cleanInput(), cfg, {
        available: () => true,
        ask: (async () => ({ answers: { alignment: { noul: 0.1 } } })) as never,
        record: () => {},
      }),
    )
    expect(partial.assessed).toBe(false)
    expect(partial.autoMergeAllowed).toBe(false)
    expect(partial.assessmentError).toContain("incomplete")

    const empty = await Effect.runPromise(
      assessMergeRisk({ ...cleanInput(), files: [] }, cfg, {
        available: () => true,
        ask: (async () => ({
          answers: Object.fromEntries(
            ["alignment", "impact", "verification", "rollback", "errorDetection"].map((axis) => [axis, { noul: 0.1 }]),
          ),
        })) as never,
        record: () => {},
      }),
    )
    expect(empty.assessed).toBe(false)
    expect(empty.autoMergeAllowed).toBe(false)
    expect(empty.assessmentError).toContain("diff is empty")
  })

  test("impact map and rollback runbook highlight migrations and dependencies", () => {
    const files = [
      { path: "db/migrations/004_users.sql", added: 40, removed: 0 },
      { path: "package.json", added: 3, removed: 1 },
      { path: "src/api/users.ts", added: 15, removed: 4 },
    ]
    const map = buildImpactMap(files)
    expect(map).toContain("db/migrations")
    expect(map).toContain("src/api")

    const rb = buildRollbackRunbook(files)
    expect(rb).toContain("git revert -m 1 <merge-sha>")
    expect(rb).toContain("state/schema compatibility")
    expect(rb).toContain("Reinstall frozen dependencies")
  })
})
