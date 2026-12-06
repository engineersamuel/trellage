import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  EpicStore,
  failEpicNodeForDeletedThread,
  formatEpicSummary,
  hashEpicPlan,
  nextReadyNodes,
  recoverInterruptedEpicNodes,
  validateDag,
} from "../src/epics.ts"

const dirs: string[] = []
const tmpDir = () => {
  const d = mkdtempSync(path.join(tmpdir(), "sf-epic-"))
  dirs.push(d)
  return d
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe("Task-DAG validation and hashing", () => {
  test("validates acyclic DAG and returns topological order", () => {
    const order = validateDag([
      { id: "c", title: "Wire UI", prompt: "Build UI", dependsOn: ["a", "b"] },
      { id: "a", title: "Schema", prompt: "Add schema" },
      { id: "b", title: "API", prompt: "Add API", dependsOn: ["a"] },
    ])
    expect(order.indexOf("a")).toBeLessThan(order.indexOf("b"))
    expect(order.indexOf("b")).toBeLessThan(order.indexOf("c"))
  })

  test("rejects cycles, self-dependencies, duplicates, and unknown dependencies", () => {
    expect(() =>
      validateDag([
        { id: "a", title: "A", prompt: "p", dependsOn: ["b"] },
        { id: "b", title: "B", prompt: "p", dependsOn: ["a"] },
      ]),
    ).toThrow(/cycle/i)

    expect(() => validateDag([{ id: "a", title: "A", prompt: "p", dependsOn: ["a"] }])).toThrow(/itself/i)
    expect(() => validateDag([{ id: "a", title: "A", prompt: "p", dependsOn: ["missing"] }])).toThrow(/unknown task/i)
    expect(() =>
      validateDag([
        { id: "a", title: "A", prompt: "p" },
        { id: "a", title: "A2", prompt: "p2" },
      ]),
    ).toThrow(/duplicate/i)
  })

  test("hashEpicPlan is deterministic regardless of node/dependency ordering and changes on edit", () => {
    const h1 = hashEpicPlan({
      title: "Migrate auth",
      folderId: "repo-1",
      nodes: [
        { id: "b", title: "B", prompt: "Do B", dependsOn: ["a"] },
        { id: "a", title: "A", prompt: "Do A" },
      ],
    })
    const h2 = hashEpicPlan({
      title: "Migrate auth",
      folderId: "repo-1",
      nodes: [
        { id: "a", title: "A", prompt: "Do A", dependsOn: [] },
        { id: "b", title: "B", prompt: "Do B", dependsOn: ["a"] },
      ],
    })
    const h3 = hashEpicPlan({
      title: "Migrate auth",
      folderId: "repo-1",
      nodes: [
        { id: "a", title: "A", prompt: "Do A differently" },
        { id: "b", title: "B", prompt: "Do B", dependsOn: ["a"] },
      ],
    })
    expect(h1).toBe(h2)
    expect(h1).not.toBe(h3)
  })
})

describe("EpicStore version-pinned approval and parallel DAG scheduling", () => {
  test("rejects stale plan approval after revision and accepts fresh planHash", () => {
    const root = tmpDir()
    const store = new EpicStore(root)

    const v1 = store.create({
      id: "epic-auth",
      title: "Auth migration",
      folderId: "repo-1",
      maxParallel: 2,
      nodes: [
        { id: "schema", title: "Add schema", prompt: "Create tables" },
        { id: "api", title: "Add API", prompt: "Create routes", dependsOn: ["schema"] },
      ],
    })

    expect(v1.planVersion).toBe(1)
    expect(v1.status).toBe("draft")
    expect(nextReadyNodes(v1)).toEqual([])

    store.bindApproval(v1.id, "appr-1")

    // Revising the plan bumps version, changes planHash, and invalidates approval.
    const v2 = store.revise(v1.id, {
      nodes: [
        { id: "schema", title: "Add schema v2", prompt: "Create tables with indexes" },
        { id: "api", title: "Add API", prompt: "Create routes", dependsOn: ["schema"] },
      ],
    })
    expect(v2.planVersion).toBe(2)
    expect(v2.planHash).not.toBe(v1.planHash)
    expect(v2.approvedHash).toBeNull()
    expect(v2.status).toBe("draft")

    // Answering the stale v1 approval card must be rejected!
    const stale = store.approve(v1.id, v1.planHash)
    expect(stale.ok).toBe(false)
    if (!stale.ok) {
      expect(stale.stale).toBe(true)
      expect(stale.error).toContain("Stale approval")
    }

    // Approving with the current v2 hash succeeds and moves epic to running.
    const fresh = store.approve(v1.id, v2.planHash)
    expect(fresh.ok).toBe(true)
    if (fresh.ok) {
      expect(fresh.epic.status).toBe("running")
      expect(fresh.epic.approvedHash).toBe(v2.planHash)
    }

    // Reload from SQLite persists exact version, hash, and approval.
    const reloaded = new EpicStore(root).get(v1.id)!
    expect(reloaded.planVersion).toBe(2)
    expect(reloaded.approvedHash).toBe(v2.planHash)
  })

  test("normalizes DAG ids, refuses edits to live task definitions, and resets stale threads", () => {
    const root = tmpDir()
    const store = new EpicStore(root)
    const epic = store.create({
      id: "revise",
      title: "Recovery",
      folderId: "repo",
      nodes: [
        { id: " root ", title: "Root", prompt: "Do root" },
        { id: "child", title: "Child", prompt: "Do child", dependsOn: [" root "] },
      ],
    })
    expect(epic.nodes[0]?.id).toBe("root")
    expect(epic.nodes[1]?.dependsOn).toEqual(["root"])
    expect(() =>
      store.create({
        id: "duplicate-after-trim",
        title: "Invalid",
        folderId: "repo",
        nodes: [
          { id: "node", title: "One", prompt: "Do one" },
          { id: " node ", title: "Two", prompt: "Do two" },
        ],
      }),
    ).toThrow(/duplicate task node id/)

    store.markNode(epic.id, "root", "running", { threadId: "live-thread" })
    expect(() =>
      store.revise(
        epic.id,
        { nodes: [{ id: "root", title: "Root", prompt: "Changed prompt" }] },
        new Set(["live-thread"]),
      ),
    ).toThrow(/while task workers are active/)

    const reset = store.revise(epic.id, { nodes: [{ id: "root", title: "Root", prompt: "Changed prompt" }] }, new Set())
    expect(reset.nodes[0]).toMatchObject({
      id: "root",
      status: "pending",
      prompt: "Changed prompt",
    })
  })

  test("keeps a merged node's approved work definition immutable", () => {
    const store = new EpicStore(tmpDir())
    const epic = store.create({
      id: "merged",
      title: "Merged task",
      folderId: "repo",
      nodes: [
        { id: "root", title: "Root", prompt: "Do root" },
        { id: "next", title: "Next", prompt: "Do next", dependsOn: ["root"] },
      ],
    })
    store.markNode(epic.id, "root", "running", { threadId: "t-root" })
    store.markNode(epic.id, "root", "merged")
    expect(() => store.revise(epic.id, { nodes: [{ id: "root", title: "Root", prompt: "Rewrite history" }] })).toThrow(
      /after it has merged/,
    )
  })

  test("recovers interrupted and deleted-thread tasks, then permits an explicit retry", () => {
    const store = new EpicStore(tmpDir())
    const epic = store.create({
      id: "recover",
      title: "Recover work",
      folderId: "repo",
      nodes: [
        { id: "root", title: "Root", prompt: "Do root" },
        { id: "child", title: "Child", prompt: "Do child", dependsOn: ["root"] },
      ],
    })
    const approved = store.approve(epic.id, epic.planHash)
    expect(approved.ok).toBe(true)
    store.markNode(epic.id, "root", "running", { threadId: "restart-thread" })
    expect(recoverInterruptedEpicNodes(store)).toHaveLength(1)
    expect(store.get(epic.id)?.nodes[0]).toMatchObject({
      status: "failed",
      error: "coordinator restarted while this task was running; retry after reviewing its work",
    })
    expect(store.retryNode(epic.id, "root").nodes[0]?.status).toBe("pending")

    store.markNode(epic.id, "root", "running", { threadId: "deleted-thread" })
    const deleted = failEpicNodeForDeletedThread(store, "deleted-thread")
    expect(deleted?.nodes[0]).toMatchObject({
      status: "failed",
      error: "conversation deleted; retry this task after reviewing its work",
    })
    expect(failEpicNodeForDeletedThread(store, "missing-thread")).toBeNull()
    expect(store.retryNode(epic.id, "root").nodes[0]?.status).toBe("pending")
  })

  test("schedules parallel root nodes up to maxParallel and unlocks children on merge", () => {
    const store = new EpicStore(tmpDir())
    const epic = store.create({
      id: "epic-par",
      title: "Parallel rollout",
      folderId: "repo-1",
      maxParallel: 2,
      nodes: [
        { id: "r1", title: "Root 1", prompt: "p1" },
        { id: "r2", title: "Root 2", prompt: "p2" },
        { id: "r3", title: "Root 3", prompt: "p3" },
        { id: "join", title: "Join", prompt: "join", dependsOn: ["r1", "r2"] },
      ],
    })
    const approved = store.approve(epic.id, epic.planHash)
    expect(approved.ok).toBe(true)
    if (!approved.ok) return

    // Only 2 of the 3 roots are scheduled because maxParallel = 2.
    const batch1 = nextReadyNodes(approved.epic)
    expect(batch1.map((n) => n.id)).toEqual(["r1", "r2"])

    store.markNode(epic.id, "r1", "running", { threadId: "t-r1" })
    store.markNode(epic.id, "r2", "running", { threadId: "t-r2" })
    expect(nextReadyNodes(store.get(epic.id)!)).toEqual([])

    // Merging r1 frees one slot -> r3 starts; join still waits on r2.
    store.markNode(epic.id, "r1", "merged", { prUrl: "https://github.com/org/repo/pull/1" })
    expect(nextReadyNodes(store.get(epic.id)!).map((n) => n.id)).toEqual(["r3"])
    store.markNode(epic.id, "r3", "running", { threadId: "t-r3" })

    // Merging r2 unlocks join!
    store.markNode(epic.id, "r2", "merged", { prUrl: "https://github.com/org/repo/pull/2" })
    expect(nextReadyNodes(store.get(epic.id)!).map((n) => n.id)).toEqual(["join"])
    expect(store.byThread("t-r3")?.node.id).toBe("r3")

    // Completing r3 and join transitions the entire epic to done.
    store.markNode(epic.id, "r3", "merged")
    store.markNode(epic.id, "join", "running", { threadId: "t-join" })
    const done = store.markNode(epic.id, "join", "merged")
    expect(done.status).toBe("done")
    expect(formatEpicSummary(done)).toContain("status: **done**")
  })
})
