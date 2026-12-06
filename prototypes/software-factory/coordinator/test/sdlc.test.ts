import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  addLessons,
  inHistory,
  rebaseChangedLines,
  artifact,
  classify,
  chooseTopology,
  criteriaMarkdown,
  decide,
  ensureFactoryDir,
  implementAddendum,
  isTestPath,
  newSdlc,
  parseCriteria,
  factoryThreadUrl,
  prBody,
  readLedger,
  readLessons,
  recordLessonRunSuccess,
  recordLessons,
  screenshotsMarkdown,
  repoChecks,
  settleGates,
  shipBlockers,
  unprovenCriteria,
  waiveGate,
  withGates,
  type Sdlc,
} from "../src/sdlc.ts"
import {
  attachFamilies,
  lensPermissions,
  parseReproduction,
  parseReviewFindings,
  pickLenses,
  score,
} from "../src/review.ts"

const f = (p: string, added = 10, removed = 0) => ({ path: p, added, removed })

describe("risk tier", () => {
  test("T0 small docs, T1 normal code, T2 size, deps or sensitive paths", () => {
    expect(classify([f("README.md", 5)]).tier).toBe("T0")
    expect(classify([f("coordinator/defaults/prompts/x.md", 5)])).toMatchObject({
      tier: "T0",
      docsOnly: true,
      touchesDocs: true,
    })
    for (const added of [21, 401]) {
      const risk = classify([f("coordinator/defaults/prompts/x.md", added)])
      expect(risk).toMatchObject({
        tier: added === 21 ? "T1" : "T2",
        docsOnly: true,
        touchesDocs: true,
      })
    }
    expect(classify([f("src/a.ts", 50)]).tier).toBe("T1")
    expect(classify([f("src/a.ts", 401)]).reasons).toEqual(["401 changed lines (> 400)"])
    expect(classify([f("Cargo.lock", 2)]).touchesDeps).toBe(true)
    expect(classify([f("src/auth/token.rs", 2)]).tier).toBe("T2")
    expect(classify([f("mise.toml", 2)]).tier).toBe("T2")
  })
})

describe("gate decisions", () => {
  test("Jev probability against thresholds; floors; no Jev runs every gate", () => {
    const t1 = classify([f("src/a.ts")])
    const d = decide("diff", { codeReview: 0.3, supplyChain: 0.9, docs: 0.1, postMerge: 0.5 }, t1)
    expect(d.map((g) => [g.id, g.chosen])).toEqual([
      ["codeReview", false],
      ["supplyChain", true],
      ["docs", false],
      ["postMerge", true],
    ])
    const t2 = classify([f("Cargo.lock")])
    const floored = decide("diff", { codeReview: 0.1, supplyChain: 0.1, docs: 0.1, postMerge: 0.1 }, t2)
    expect(floored.filter((g) => g.chosen).map((g) => g.id)).toEqual(["codeReview", "supplyChain"])
    expect(floored[0]!.reason).toStartWith("floor: tier T2")
    expect(
      decide("plan", null, null, "down").every((g) => g.chosen && g.reason.includes("Jev unavailable (down)")),
    ).toBe(true)
  })
})

describe("criteria and evidence", () => {
  test("markdown round-trip and unproven list", () => {
    const md = criteriaMarkdown(["one", " two "])
    expect(parseCriteria(md)).toEqual(["one", "two"])
    expect(
      unprovenCriteria(["one", "two", "three"], "AC-1: PASS — x\\nAC-2: FAIL — y\\n".replace(/\\\\n/g, "\n")),
    ).toEqual(["AC-2", "AC-3"])
    expect(unprovenCriteria(["one"], null)).toEqual(["AC-1"])
  })

  test("vacuous 0-test PASS evidence is treated as unproven fail", () => {
    const ev = [
      "AC-1: PASS — bun test -t missing — Ran 0 tests (0 pass, 0 fail)",
      "AC-2: PASS — pytest -k nope — collected 0 items, no tests ran",
      "AC-3: PASS — curl :8080 — 0 cases checked",
      "AC-4: PASS — bun test — 5 pass, 0 fail",
    ].join("\n")
    expect(unprovenCriteria(["a", "b", "c", "d"], ev)).toEqual(["AC-1", "AC-2", "AC-3"])
  })
})

describe("test paths", () => {
  test.each([
    "test.sh",
    "scripts/test.sh",
    "tests.sh",
    "test_api.py",
    "pkg/test_util.py",
    "cli_test.ts",
    "tests/a.rs",
    "src/a.test.ts",
    "a_test.go",
    "__tests__/x.js",
    "spec/x.rb",
  ])("isTestPath true for %s", (p) => expect(isTestPath(p)).toBe(true))

  test.each(["src/testing.ts", "src/latest.ts", "contest.py", "src/attest.rs", "README.md"])(
    "isTestPath false for %s",
    (p) => expect(isTestPath(p)).toBe(false),
  )
})

const repo = () => {
  const r = mkdtempSync(path.join(tmpdir(), "sf-sdlc-"))
  const git = (...a: string[]) =>
    execFileSync("git", ["-C", r, "-c", "user.email=t@t", "-c", "user.name=t", ...a], {
      encoding: "utf8",
    }).trim()
  git("init", "-q")
  git("commit", "-q", "--allow-empty", "-m", "base")
  return { r, git, base: git("rev-parse", "HEAD") }
}

describe("worktree artifacts", () => {
  test(".factory is git-excluded; CI and AGENTS.md checks are read", () => {
    const { r, git } = repo()
    ensureFactoryDir(r)
    writeFileSync(artifact(r, "x.md"), "x")
    expect(git("status", "--porcelain")).toBe("")
    mkdirSync(path.join(r, ".github", "workflows"), { recursive: true })
    writeFileSync(
      path.join(r, ".github/workflows/ci.yml"),
      "jobs:\n  a:\n    steps:\n      - run: cargo fmt --check\n      - run: |\n          cargo clippy --all-targets -- -D warnings\n          echo done\n      - run: cargo test --locked\n",
    )
    writeFileSync(path.join(r, "AGENTS.md"), "Run `npm run lint` and `cargo test --locked`.")
    expect(repoChecks(r)).toEqual([
      "cargo fmt --check",
      "cargo clippy --all-targets -- -D warnings",
      "cargo test --locked",
      "npm run lint",
    ])
  })

  test("ship blockers: criteria, evidence, verify after implement, security, chosen gates", () => {
    const { r, git, base } = repo()
    ensureFactoryDir(r)
    expect(shipBlockers(undefined, r, base, true, true)).toEqual([
      "no SDLC plan: call sdlc_plan with the acceptance criteria first",
    ])
    let s: Sdlc = {
      ...newSdlc("sub", "t"),
      criteria: ["works"],
      implementDoneAt: 2,
      verifyDoneAt: 1,
    }
    s = withGates(s, decide("plan", { design: 0.9 }, null))
    s = withGates(
      s,
      decide("diff", { codeReview: 0.9, supplyChain: 0.1, docs: 0.9, postMerge: 0.1 }, classify([f("src/a.ts")])),
    )
    expect(shipBlockers(s, r, base, false, false)).toEqual([
      "no PASS evidence in .factory/evidence.md for AC-1",
      "no verify step after the last implement",
      "security review not done (it runs last, when everything else is ready)",
      "design gate: .factory/design.md missing",
      "code review gate not done",
      "docs gate: the diff changes no user documentation",
    ])
    writeFileSync(artifact(r, "evidence.md"), "AC-1: PASS — cargo test — ok\n")
    writeFileSync(artifact(r, "design.md"), "# Design\n## Rollback\nRevert and restart.\n")
    mkdirSync(path.join(r, "tests"))
    writeFileSync(path.join(r, "tests/a.test.ts"), "t")
    git("add", "tests")
    git("commit", "-q", "-m", "test: a")
    writeFileSync(path.join(r, "a.ts"), "a")
    writeFileSync(path.join(r, "README.md"), "r")
    git("add", "a.ts", "README.md")
    git("commit", "-q", "-m", "feat: a")
    expect(shipBlockers({ ...s, verifyDoneAt: 3 }, r, base, true, true)).toEqual([])
    const body = prBody({ ...s, risk: classify([f("src/a.ts")]) }, r, "Adds a.")
    expect(body).toContain("- [x] AC-1: works")
    expect(body).toContain("Tier T1")
    expect(body).toContain("Revert and restart.")
    expect(body).not.toContain("## Factory")
    const id = "11111111-2222-3333-4444-555555555555"
    const linked = prBody(s, r, "Adds a.", undefined, id)
    expect(linked).toContain(`## Factory\nthread=${id}\nhttp://localhost:5174/?thread=${id}`)
    expect(factoryThreadUrl(id, "http://factory.test:9000/ui")).toBe(`http://factory.test:9000/ui?thread=${id}`)
  })

  // About 15 real git repos: process start is slow on Windows, where 5 s is not enough.
  test("ship docs gate blocks only for non-user-documentation diffs", () => {
    const nonDocs = ["coordinator/defaults/prompts/x.md", "skills/a/SKILL.md", "notes.txt", "src/a.ts"]
    const userDocs = [
      "README.md",
      "prototypes/x/README.md",
      "CHANGELOG.md",
      "docs/guide.md",
      "doc/a.md",
      "site/page.mdx",
      "manual.rst",
      "CONTRIBUTING.md",
      "nested/CONTRIBUTING-guide.md",
      "nested/CHANGELOG.md",
    ]
    for (const changed of nonDocs) {
      const { r, git, base } = repo()
      ensureFactoryDir(r)
      mkdirSync(path.dirname(path.join(r, changed)), { recursive: true })
      writeFileSync(path.join(r, changed), "changed")
      git("add", "--", changed)
      const s: Sdlc = {
        ...newSdlc("sub", null),
        criteria: ["works"],
        implementDoneAt: 2,
        verifyDoneAt: 3,
        gates: withGates(newSdlc("sub", null), decide("diff", { docs: 0.9 }, null)).gates,
      }
      writeFileSync(artifact(r, "evidence.md"), "AC-1: PASS\n")
      const blockers = shipBlockers(s, r, base, true, true)
      expect(blockers.filter((b) => b.startsWith("docs gate:"))).toHaveLength(1)
      for (const userDoc of userDocs) {
        const paired = repo()
        ensureFactoryDir(paired.r)
        mkdirSync(path.dirname(path.join(paired.r, changed)), { recursive: true })
        mkdirSync(path.dirname(path.join(paired.r, userDoc)), { recursive: true })
        writeFileSync(path.join(paired.r, changed), "changed")
        writeFileSync(path.join(paired.r, userDoc), "docs")
        paired.git("add", "--", changed, userDoc)
        const pairedSdlc: Sdlc = {
          ...newSdlc("sub", null),
          criteria: ["works"],
          implementDoneAt: 2,
          verifyDoneAt: 3,
          gates: withGates(newSdlc("sub", null), decide("diff", { docs: 0.9 }, null)).gates,
        }
        writeFileSync(artifact(paired.r, "evidence.md"), "AC-1: PASS\n")
        expect(
          shipBlockers(pairedSdlc, paired.r, paired.base, true, true).filter((b) => b.startsWith("docs gate:")),
        ).toHaveLength(0)
      }
    }
  }, 60_000)

  test("waiveGate marks only a chosen docs gate done and removes its blocker", () => {
    const { r, git, base } = repo()
    ensureFactoryDir(r)
    writeFileSync(path.join(r, "src.ts"), "base")
    git("add", "src.ts")
    git("commit", "-q", "-m", "base")
    writeFileSync(path.join(r, "src.ts"), "changed")
    writeFileSync(path.join(r, "src.test.ts"), "test")
    git("add", "src.ts", "src.test.ts")
    let s: Sdlc = {
      ...newSdlc("sub", null),
      request: "Keep the change minimal: the regex and its tests",
      criteria: ["works"],
      implementDoneAt: 2,
      verifyDoneAt: 3,
    }
    s = withGates(s, decide("diff", { docs: 0.9 }, null))
    writeFileSync(artifact(r, "evidence.md"), "AC-1: PASS — bun test — ok\n")
    const before = shipBlockers(s, r, base, true, true)
    expect(before.some((b) => b.startsWith("docs gate:"))).toBe(true)
    const result = waiveGate(s, "docs", "the regex and its tests")
    expect("error" in result).toBe(false)
    if ("error" in result) throw new Error(result.error)
    const docs = result.sdlc.gates.find((g) => g.id === "docs")!
    expect(docs.status).toBe("done")
    expect(docs.detail?.startsWith("waived:")).toBe(true)
    expect(shipBlockers(result.sdlc, r, base, true, true).some((b) => b.startsWith("docs gate:"))).toBe(false)
  })

  test("waiveGate rejects other gates and unquoted reasons without changing state", () => {
    const { r, base } = repo()
    ensureFactoryDir(r)
    writeFileSync(path.join(r, "src.ts"), "base")
    writeFileSync(path.join(r, "src.test.ts"), "test")
    let s: Sdlc = withGates(
      {
        ...newSdlc("sub", null),
        request: "Keep the change minimal: code and tests only",
        criteria: ["works"],
        implementDoneAt: 2,
        verifyDoneAt: 1,
      },
      decide("diff", { docs: 0.9, codeReview: 0.9, supplyChain: 0.9 }, null),
    )
    writeFileSync(artifact(r, "evidence.md"), "AC-1: PASS — bun test — ok\n")
    for (const id of ["design", "codeReview", "supplyChain", "postMerge", "security", "verify", "unknown"]) {
      const before = structuredClone(s)
      const blockersBefore = shipBlockers(s, r, base, false, false)
      expect(blockersBefore.some((b) => b.startsWith("docs gate:"))).toBe(true)
      expect(blockersBefore.some((b) => b.startsWith("security review not done"))).toBe(true)
      expect(blockersBefore).toContain("no verify step after the last implement")
      const result = waiveGate(s, id, "code and tests only")
      expect("error" in result).toBe(true)
      if (!("error" in result)) throw new Error("expected refusal")
      expect(result.error).toContain("only the docs gate")
      expect(result.error).toContain("floors")
      expect(result.error).toContain("never be waived")
      expect(s).toEqual(before)
      expect(shipBlockers(s, r, base, false, false)).toEqual(blockersBefore)
      expect(shipBlockers(s, r, base, false, false).some((b) => b.startsWith("docs gate:"))).toBe(true)
    }
    for (const reason of ["", " documentation updates ", "Fix a defect in the software factory"]) {
      const before = structuredClone(s)
      const blockersBefore = shipBlockers(s, r, base, false, false)
      expect(blockersBefore.some((b) => b.startsWith("docs gate:"))).toBe(true)
      const result = waiveGate(s, "docs", reason)
      expect("error" in result).toBe(true)
      expect(s).toEqual(before)
      if (!("error" in result)) throw new Error("expected refusal")
      expect(result.error).toMatch(/reason.*request|request.*reason|words of the request/i)
      expect(shipBlockers(s, r, base, false, false)).toEqual(blockersBefore)
      expect(shipBlockers(s, r, base, false, false).some((b) => b.startsWith("docs gate:"))).toBe(true)
    }
  })

  test("prBody includes the waived docs reason in the Gates section", () => {
    let s: Sdlc = withGates(
      { ...newSdlc("sub", null), request: "code and tests only", criteria: ["works"] },
      decide("diff", { docs: 0.9 }, null),
    )
    const waived = waiveGate(s, "docs", "code and tests only")
    if ("error" in waived) throw new Error(waived.error)
    s = waived.sdlc
    const body = prBody(s, tmpdir(), "Adds a.")
    expect(body).toContain("## Gates")
    expect(body).toMatch(/- docs: done \([^)]*\) — waived: code and tests only/)
  })

  test("implement rules follow the chosen gates", () => {
    const s = withGates({ ...newSdlc("sub", null), criteria: ["c"] }, decide("plan", { design: 0.1 }, null))
    const t = implementAddendum(s)
    expect(t).toContain("AC-1: c")
    expect(t).not.toContain("Tests first")
    expect(t).not.toContain("design note")
  })
})

describe("lessons", () => {
  test("deduplicated, newest 20", () => {
    const root = mkdtempSync(path.join(tmpdir(), "sf-lessons-"))
    addLessons(root, "cpr", ["a", "b"])
    addLessons(root, "cpr", ["a", ...Array.from({ length: 21 }, (_, i) => `x${i}`)])
    const l = readLessons(root, "cpr")
    expect(l.length).toBe(20)
    expect(l.at(-1)).toBe("x20")
    expect(l.filter((x) => x === "a").length).toBeLessThanOrEqual(1)
    expect(readFileSync(path.join(root, "lessons", "cpr.md"), "utf8").startsWith("- ")).toBe(true)
  })
})

describe("code review", () => {
  test("lens pick: threshold, cap, at least one, default without Jev", () => {
    expect(pickLenses(null)).toEqual(["correctness", "tests"])
    expect(
      pickLenses({
        correctness: 0.9,
        tests: 0.7,
        design: 0.65,
        performance: 0.8,
        operability: 0.1,
      }),
    ).toEqual(["correctness", "performance", "tests"])
    expect(pickLenses({ correctness: 0.1, tests: 0.2, design: 0.1, performance: 0.1, operability: 0.3 })).toEqual([
      "operability",
    ])
    // T2 always gets at least 2 reviewers; the bar is 0.6.
    expect(pickLenses({ correctness: 0.7, tests: 0.2, design: 0.1, performance: 0.1, operability: 0.4 }, "T2")).toEqual(
      ["correctness", "operability"],
    )
    expect(
      pickLenses({ correctness: 0.7, tests: 0.55, design: 0.1, performance: 0.1, operability: 0.4 }, "T1"),
    ).toEqual(["correctness"])
  })
  test("findings parse and score", () => {
    const fs = parseReviewFindings(JSON.stringify([{ title: "t", problem: "p", severity: "high" }, { nope: 1 }]))
    expect(fs).toEqual([
      {
        id: "cr1",
        title: "t",
        file: "unknown",
        severity: "high",
        problem: "p",
        fix: "",
        lenses: [],
      },
    ])
    expect(parseReviewFindings("not json")).toEqual([])
    expect(score(fs[0]!, 0.8, 0.7).keep).toBe(true)
    expect(score(fs[0]!, 0.8, 0.65).keep).toBe(false)
    // Low severity is never fixed in the change, however Jev scores it.
    expect(score({ ...fs[0]!, severity: "low" }, 0.95, 0.95).keep).toBe(false)
    expect(score(fs[0]!, undefined, undefined).keep).toBe(true)
    expect(score({ ...fs[0]!, severity: "low" }, undefined, undefined).keep).toBe(false)
  })
})

describe("gate settling", () => {
  test("unblocked on-diff gates become done; postMerge waits for the merge; blocked ones stay", () => {
    const s = withGates(
      withGates(newSdlc("sub", null), decide("plan", { design: 0.9 }, null)),
      decide("diff", { codeReview: 0.1, supplyChain: 0.1, docs: 0.9, postMerge: 0.9 }, classify([f("src/a.ts")])),
    )
    const settled = settleGates(s, ["docs gate: the diff changes no README, docs or CHANGELOG"])
    expect(Object.fromEntries(settled.gates.map((g) => [g.id, g.status]))).toEqual({
      design: "done",
      codeReview: "skipped",
      supplyChain: "skipped",
      docs: "pending",
      postMerge: "pending",
    })
    expect(settled.gates.find((g) => g.id === "postMerge")?.detail).toBe("runs after the human merges")
  })
  test("implement rules carry the minimal-change rule and a scope warning", () => {
    const t = implementAddendum({
      ...newSdlc("sub", null),
      criteria: ["c"],
      scopeWarning: "diff grew from 100 to 600 lines",
    })
    expect(t).toContain("smallest change")
    expect(t).toContain("Scope warning: diff grew from 100 to 600 lines")
  })
})

describe("reviewer model", () => {
  test("the other family than the implementer; an env pin wins", async () => {
    const { reviewModelFor, lensModel, reviewModels, geminiReachable } = await import("../src/review.ts")
    // Three frontier families; reviewers come from the two the implementer is not in.
    expect(reviewModels("claude-opus-5.5")).toEqual(["gpt-6-astra", "gemini-4-argon"])
    expect(reviewModels("gpt-6-astra")).toEqual(["claude-opus-5.5", "gemini-4-argon"])
    expect(reviewModels("gemini-4-argon")).toEqual(["gpt-6-astra", "claude-opus-5.5"])
    expect(reviewModels("claude-opus-5.5", false)).toEqual(["gpt-6-astra"])
    // Two lenses read with two different models; a third wraps around.
    expect([0, 1, 2].map((i) => lensModel("claude-opus-5.5", i, true, ""))).toEqual([
      "gpt-6-astra",
      "gemini-4-argon",
      "gpt-6-astra",
    ])
    expect(
      geminiReachable("auto") && geminiReachable("claude") && geminiReachable("copilot") && geminiReachable("pi"),
    ).toBe(true)
    const { reviewerRoute } = await import("../src/review.ts")
    expect(reviewerRoute("gemini-4-argon", "copilot")).toEqual({ auth: "proxy" })
    expect(reviewerRoute("gemini-4-argon", "auto")).toEqual({ auth: "proxy" })
    expect(reviewerRoute("gemini-4-argon", "claude")).toEqual({
      harness: { kind: "claude", profiles: ["default"] },
    })
    expect(reviewerRoute("gpt-6-astra", "copilot")).toEqual({})
    expect(reviewerRoute("gemini-4-argon", "pi")).toEqual({})
    expect(reviewModelFor("gpt-6-astra", "")).toBe("claude-opus-5.5")
    expect(reviewModelFor("gpt-6.1-sol", undefined)).toBe("claude-opus-5.5")
    expect(reviewModelFor("claude-opus-5.5", undefined)).toBe("gpt-6-astra")
    expect(reviewModelFor(null, undefined)).toBe("gpt-6-astra")
    expect(reviewModelFor("gpt-6-astra", "claude-sonnet-5.5")).toBe("claude-sonnet-5.5")
  })
})

test("osv flags: advisories and license violations per package", () => {
  const { osvFlagsFrom } = require("../src/sdlc.ts")
  const report = {
    results: [
      {
        packages: [
          {
            package: { name: "tokio", version: "1.0.0" },
            vulnerabilities: [{ id: "RUSTSEC-1" }],
            license_violations: [],
          },
          {
            package: { name: "subtle", version: "2.6.1" },
            vulnerabilities: [],
            license_violations: ["BSD-3-Clause"],
          },
          { package: { name: "toml", version: "1.2.1" } },
        ],
      },
    ],
  }
  expect([...osvFlagsFrom(report)]).toEqual(["tokio@1.0.0: RUSTSEC-1", "subtle@2.6.1: license BSD-3-Clause"])
})

test("rebaseChangedLines: 0 for a clean rebase, conflict resolutions count", () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "sf-rebase-")))
  const g = (...a: string[]) =>
    execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", ...a], {
      encoding: "utf8",
    }).trim()
  g("init", "-q", "-b", "main")
  writeFileSync(path.join(dir, "f.txt"), "1\n2\n3\n")
  g("add", ".")
  g("commit", "-q", "-m", "init")
  g("checkout", "-q", "-b", "feat")
  writeFileSync(path.join(dir, "f.txt"), "1\n2\n3\nfeat\n")
  g("commit", "-q", "-am", "feat")
  const reviewed = g("rev-parse", "HEAD")
  g("checkout", "-q", "main")
  writeFileSync(path.join(dir, "m.txt"), "main\n")
  g("add", ".")
  g("commit", "-q", "-m", "main")
  const main1 = g("rev-parse", "HEAD")
  g("checkout", "-q", "feat")
  g("rebase", "-q", "main")
  expect(inHistory(dir, reviewed)).toBe(false)
  expect(rebaseChangedLines(dir, reviewed, main1)).toBe(0)

  // A conflict: main edits the same spot; the resolution rewrites the branch line.
  const reviewed2 = g("rev-parse", "HEAD")
  g("checkout", "-q", "main")
  writeFileSync(path.join(dir, "f.txt"), "1\n2\n3\nmain\n")
  g("commit", "-q", "-am", "main2")
  const main2 = g("rev-parse", "HEAD")
  g("checkout", "-q", "feat")
  g("checkout", "-q", "-b", "tmp", main2)
  writeFileSync(path.join(dir, "f.txt"), "1\n2\n3\nmain feat\n")
  g("commit", "-q", "-am", "feat resolved")
  expect(rebaseChangedLines(dir, reviewed2, main2)).toBeGreaterThan(0)
  expect(inHistory(dir, main2)).toBe(true)
})

test("screenshotsMarkdown lists the newest 4 UI screenshots, or nothing", () => {
  const wt = mkdtempSync(path.join(tmpdir(), "sf-shots-"))
  expect(screenshotsMarkdown(wt)).toBe("")
  mkdirSync(artifact(wt, "screenshots"), { recursive: true })
  for (const n of ["1.png", "2.png", "3.jpg", "4.png", "5.png", "notes.txt"])
    writeFileSync(artifact(wt, `screenshots/${n}`), "")
  const md = screenshotsMarkdown(wt)
  expect(md.match(/!\[[^\]]+\]/g)).toEqual(["![2.png]", "![3.jpg]", "![4.png]", "![5.png]"])
})

describe("AMS improvements", () => {
  test("hypothesis ledger: unverified lessons require recurrence across distinct runs and auto-retire on repeated misses", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sf-ledger-"))
    // Unverified report_up enters as candidate (not injected on first occurrence or same-run duplicate).
    recordLessons(dir, "repo-1", ["Run bun install before bun test"], {
      source: "report_up",
      verified: false,
      runId: "run-1",
    })
    recordLessons(dir, "repo-1", ["Run bun install before bun test"], {
      source: "report_up",
      verified: false,
      runId: "run-1",
    })
    expect(readLessons(dir, "repo-1")).toEqual([])
    expect(readLedger(dir, "repo-1")[0]?.status).toBe("candidate")

    // Second distinct run promotes to active.
    recordLessons(dir, "repo-1", ["Run bun install before bun test"], {
      source: "report_up",
      verified: false,
      runId: "run-2",
    })
    expect(readLessons(dir, "repo-1")).toEqual(["Run bun install before bun test"])
    expect(readLedger(dir, "repo-1")[0]?.status).toBe("active")

    // Recurring across 3 consecutive distinct runs after promotion auto-retires the ineffective lesson.
    for (const runId of ["run-3", "run-4", "run-5"])
      recordLessons(dir, "repo-1", ["Run bun install before bun test"], {
        source: "report_up",
        verified: false,
        runId,
      })
    expect(readLessons(dir, "repo-1")).toEqual([])
    expect(readLedger(dir, "repo-1")[0]?.status).toBe("retired")

    // Verified lessons (e.g. R31/human) promote immediately, and clean done runs reset miss streaks.
    addLessons(dir, "repo-1", ["Always pass --frozen-lockfile"])
    expect(readLessons(dir, "repo-1")).toEqual(["Always pass --frozen-lockfile"])
    recordLessons(dir, "repo-1", ["Always pass --frozen-lockfile"], {
      source: "report_up",
      verified: false,
      runId: "r6",
    })
    recordLessonRunSuccess(dir, "repo-1", [])
    expect(readLedger(dir, "repo-1").find((e) => e.text.includes("frozen-lockfile"))?.misses).toBe(0)
  })

  test("lensPermissions enforces narrative-blind and peer-blind firewalls", () => {
    const gate = lensPermissions("/state/cr-1/correctness.json", "/state/cr-1")
    const ask = (r: object) => gate(r as never, {} as never) as { kind: string }
    expect(ask({ kind: "write", fileName: "/state/cr-1/correctness.json" }).kind).not.toBe("reject")
    expect(ask({ kind: "write", fileName: "/state/cr-1/security.json" }).kind).toBe("reject")
    expect(ask({ kind: "read", fileName: "/state/cr-1/security.json" }).kind).toBe("reject")
    expect(ask({ kind: "read", fileName: "/repo/.factory/design.md" }).kind).toBe("reject")
    expect(ask({ kind: "read", fileName: "/repo/src/app.ts" }).kind).not.toBe("reject")
    expect(ask({ kind: "shell", fullCommandText: "cat /state/cr-1/security.json" }).kind).toBe("reject")
    expect(ask({ kind: "shell", fullCommandText: "git log -n 5" }).kind).toBe("reject")
    expect(ask({ kind: "shell", fullCommandText: "git diff main" }).kind).not.toBe("reject")
  })

  test("cross-family blind convergence auto-keeps severe findings; disagreement and reproducer parse cleanly", () => {
    const raw = parseReviewFindings(
      JSON.stringify([
        {
          title: "Race on cache write",
          file: "src/cache.ts:12",
          severity: "medium",
          problem: "Concurrent writes clobber state",
          fix: "Serialize writes",
          lenses: ["correctness", "reliability"],
          disagreement: "correctness flagged medium, reliability called it low",
        },
      ]),
    )
    expect(raw[0]?.disagreement).toContain("correctness flagged")
    const withFamilies = attachFamilies(raw, { correctness: "gpt", reliability: "gemini" })
    expect(withFamilies[0]?.families).toEqual(["gpt", "gemini"])
    // Even with borderline Jev scores, 2+ distinct blind families on medium+ severity auto-keeps.
    const kept = score(withFamilies[0]!, 0.5, 0.5)
    expect(kept.keep).toBe(true)
    expect(kept.reason).toContain("blind cross-family convergence")
    // Single-family finding still respects Jev thresholds.
    const single = score({ ...withFamilies[0]!, families: ["gpt"] }, 0.5, 0.5)
    expect(single.keep).toBe(false)
    expect(parseReproduction(JSON.stringify({ reproduced: true, command: "bun test", evidence: "failed" }))).toEqual({
      reproduced: true,
      command: "bun test",
      evidence: "failed",
    })
    expect(parseReproduction("not json")).toBeNull()
  })

  test("chooseTopology routes flat, decoupled, and coupled with coupling precedence and fail-safe default", () => {
    expect(chooseTopology(null).kind).toBe("coupled")
    expect(chooseTopology({ flat: 0.9, decoupled: 0.2, coupling: 0.8 }).kind).toBe("coupled")
    expect(chooseTopology({ flat: 0.85, decoupled: 0.8, coupling: 0.2 }).kind).toBe("decoupled")
    expect(chooseTopology({ flat: 0.85, decoupled: 0.3, coupling: 0.2 }).kind).toBe("flat")
    expect(chooseTopology({ flat: 0.4, decoupled: 0.4, coupling: 0.4 }).kind).toBe("coupled")
    const flatAddendum = implementAddendum({
      ...newSdlc("sub", null),
      criteria: ["c1"],
      topology: chooseTopology({ flat: 0.9, decoupled: 0.1, coupling: 0.1 }),
    })
    expect(flatAddendum).toContain("flat fast loop")
  })
})
