import { expect, test } from "bun:test"
import { forbiddenCommand } from "../src/guard.ts"

test("forbiddenCommand blocks merge, push, branch delete, worktree remove, hard reset and rm -rf", () => {
  for (const cmd of [
    "git merge main",
    "git push origin HEAD",
    "git -C /repo push",
    "cd /repo && git -c user.name=x merge feat",
    "git branch -d feat",
    "git branch -D feat",
    "git branch --delete feat",
    "git worktree remove /wt",
    "git reset --hard HEAD~1",
    "/usr/bin/git push",
    "bash -c 'git push --force'",
    "echo $(git push)",
    "rm -rf /repo",
    "rm -fr .",
    "sudo rm -r -f /repo",
    "rm --recursive --force x",
    'git -C "/tmp/repo with spaces" push origin HEAD',
    'git -c user.name="First Last" merge feature',
    "git -C '/tmp/repo with spaces' branch -D feat",
    "git -C /tmp/repo\\ with\\ spaces worktree remove /wt",
    'git --git-dir "/a b/.git" --work-tree=/w reset --hard',
    'bash -c "git status; git push"',
    'sh -c "echo \\"x\\"; git merge main"',
    "git pu\\sh origin",
  ])
    expect([cmd, forbiddenCommand(cmd)]).toEqual([cmd, true])
})

test("forbiddenCommand allows read-only and ordinary commands", () => {
  for (const cmd of [
    "git status",
    "git log --oneline",
    "git merge-base main HEAD",
    "git branch -a",
    "git worktree list",
    "git reset HEAD file",
    "rm file.txt",
    "rm -r dir",
    "ls -rf",
    "bun test",
    'git -C "/tmp/repo with spaces" status',
    "git -c 'user.name=First Last' log",
    'git commit -m "do not push; merge later"',
    "git --version",
    "echo git; merge main",
  ])
    expect([cmd, forbiddenCommand(cmd)]).toEqual([cmd, false])
})

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { PermissionHandler } from "@github/copilot-sdk"
import { Factory } from "../src/factory.ts"

type Request = Parameters<PermissionHandler>[0]
type Invocation = Parameters<PermissionHandler>[1]

test("the global coordinator's permissions reject forbidden shell commands and keep the settings gate", async () => {
  const f = new Factory({ SF_STATE_DIR: mkdtempSync(path.join(tmpdir(), "sf-g-")) })
  const ask = (request: object) => f.globalPermissions(request as Request, { sessionId: "s" } as Invocation)
  expect(await ask({ kind: "shell", fullCommandText: "git push origin main" })).toMatchObject({ kind: "reject" })
  expect(await ask({ kind: "shell", fullCommandText: "git status" })).toEqual({ kind: "approve-once" })
  // It runs in ~/projects beside the main checkouts: reading only, changes go through a conversation's worktree.
  expect(await ask({ kind: "shell", fullCommandText: "git -C trellage log -1 && cat skills/AGENTS.md" })).toEqual({
    kind: "approve-once",
  })
  expect(await ask({ kind: "write", fileName: "trellage/README.md" })).toMatchObject({ kind: "reject" })
  expect(await ask({ kind: "shell", fullCommandText: "echo x > weavekit/a.txt" })).toMatchObject({ kind: "reject" })
  expect(await ask({ kind: "shell", fullCommandText: "git -C trellage commit -am x" })).toMatchObject({
    kind: "reject",
  })
  await f.updateSettings({ agent: { disabledTools: ["shell"] } })
  expect(await ask({ kind: "shell", fullCommandText: "git status" })).toMatchObject({ kind: "reject" })
})

test("sub-coordinator permissions reject forbidden shell commands and keep the settings gate", async () => {
  const f = new Factory({ SF_STATE_DIR: mkdtempSync(path.join(tmpdir(), "sf-g-")) })
  const ask = (request: object) => f.subPermissions(request as Request, { sessionId: "s" } as Invocation)
  expect(await ask({ kind: "shell", fullCommandText: "git push -u origin factory/x" })).toMatchObject({
    kind: "reject",
  })
  expect(await ask({ kind: "shell", fullCommandText: "git worktree remove ../wt" })).toMatchObject({ kind: "reject" })
  // Coordinate, do not do: writes and non-read-only shell go to workers; reading stays allowed.
  expect(await ask({ kind: "shell", fullCommandText: "git commit -m x" })).toMatchObject({ kind: "reject" })
  expect(await ask({ kind: "write", fileName: "mise.toml" })).toMatchObject({ kind: "reject" })
  expect(await ask({ kind: "shell", fullCommandText: "git status && cat README.md" })).toEqual({ kind: "approve-once" })
  await f.updateSettings({ agent: { disabledTools: ["shell"] } })
  expect(await ask({ kind: "shell", fullCommandText: "git status" })).toMatchObject({ kind: "reject" })
})

test("forbiddenCommand blocks gh merge, branch delete and repo delete; allows other gh commands and gh api", () => {
  for (const cmd of ["gh pr merge 12 --squash", "gh pr close 12 -d", "gh repo delete x/y"])
    expect([cmd, forbiddenCommand(cmd)]).toEqual([cmd, true])
  for (const cmd of [
    "gh pr create --fill",
    "gh pr checks --watch",
    "gh pr view --json url",
    "gh run view 1 --log-failed",
    "gh api repos/x/y/pulls/1",
    "gh api -X POST repos/x/y/issues/1/comments -f body=x",
    "gh pr close 12",
  ])
    expect([cmd, forbiddenCommand(cmd)]).toEqual([cmd, false])
})

test("with a push branch, only a plain push of that branch to origin is allowed", () => {
  const b = { branch: "factory/x-1", forceWithLease: false }
  for (const cmd of [
    `git push -u origin ${b.branch}`,
    `git push origin ${b.branch}`,
    `git push --set-upstream origin HEAD:${b.branch}`,
    `git push origin HEAD:refs/heads/${b.branch}`,
    // A merged stream (PowerShell agents add it) is not part of the push.
    `git push -u origin ${b.branch} 2>&1`,
    `git push -u origin ${b.branch} 2>&1 | Out-String`,
    `git push -u origin ${b.branch} 1>&2; git status`,
  ])
    expect([cmd, forbiddenCommand(cmd, b)]).toEqual([cmd, false])
  for (const cmd of [
    `git push -u origin ${b.branch} 2>&1; git merge main`,
    `git push -u origin main 2>&1`,
    `git push -u origin ${b.branch} > out.txt`,
    `git push -u origin ${b.branch} 2>&1 && git push origin --delete main`,
  ])
    expect([cmd, forbiddenCommand(cmd, b)]).toEqual([cmd, true])
  for (const cmd of [
    `git push --force origin ${b.branch}`,
    `git push -f origin ${b.branch}`,
    `git push origin +${b.branch}`,
    `git push --force-with-lease origin ${b.branch}`,
    "git push origin main",
    `git push origin ${b.branch}:main`,
    `git push origin :${b.branch}`,
    `git push --delete origin ${b.branch}`,
    `git push upstream ${b.branch}`,
    "git push",
    `git push origin ${b.branch} main`,
    `git push -u origin ${b.branch} && git merge main`,
    `gh pr merge --auto`,
  ])
    expect([cmd, forbiddenCommand(cmd, b)]).toEqual([cmd, true])
  expect(forbiddenCommand(`git push -u origin ${b.branch}`)).toBe(true)
})

test("with forceWithLease, --force-with-lease of the own branch is allowed; --force and other refs never", () => {
  const b = { branch: "factory/x-1", forceWithLease: true }
  for (const cmd of [
    "git push --force-with-lease -u origin factory/x-1",
    "git push --force-with-lease=factory/x-1 origin factory/x-1",
    "git push --force-with-lease=factory/x-1:abc123 origin HEAD:factory/x-1",
    "git push -u origin factory/x-1",
  ])
    expect([cmd, forbiddenCommand(cmd, b)]).toEqual([cmd, false])
  for (const cmd of [
    "git push --force origin factory/x-1",
    "git push -f origin factory/x-1",
    "git push --force-with-lease --force origin factory/x-1",
    "git push origin +factory/x-1",
    "git push --force-with-lease=main origin factory/x-1",
    "git push --force-with-lease origin main",
    "git push --force-with-lease origin factory/x-1 main",
  ])
    expect([cmd, forbiddenCommand(cmd, b)]).toEqual([cmd, true])
})

test("agents never copy or move credential files; reading them in place is fine", () => {
  for (const cmd of [
    "cp ~/.config/copilot-proxy-rs/github_token /tmp/x/github_token",
    'mkdir -p "$D" && cp ~/.config/copilot-proxy-rs/github_token "$D/github_token"',
    "rsync -a ~/.config/gh/hosts.yml /tmp/",
    "ln -s ~/.netrc /tmp/n",
  ])
    expect([cmd, forbiddenCommand(cmd)]).toEqual([cmd, true])
  for (const cmd of [
    "COPILOT_PROXY_RS_CONFIG_DIR=$HOME/.config/copilot-proxy-rs ./target/release/copilot-proxy-rs",
    "ls ~/.config/copilot-proxy-rs/",
    "cp README.md /tmp/x",
  ])
    expect([cmd, forbiddenCommand(cmd)]).toEqual([cmd, false])
})

test("forbiddenCommand blocks git config writes and pointing git at another repository; config reads stay open", () => {
  for (const cmd of [
    "git config core.bare true",
    "git -C /r config user.name x",
    "git config --unset core.bare",
    "git config --global user.email a@b",
    "git config --file /r/.git/config core.bare false",
    "GIT_DIR=/r/.git bun test",
    "cd x && GIT_DIR=/r/.git GIT_WORK_TREE=/r git status",
    "export GIT_DIR=/r/.git",
    "env GIT_COMMON_DIR=/r/.git bun test",
    "bash -c 'GIT_DIR=/r/.git bun test'",
  ])
    expect({ cmd, forbidden: forbiddenCommand(cmd) }).toEqual({ cmd, forbidden: true })
  for (const cmd of [
    "git config core.bare",
    "git config --get remote.origin.url",
    "git config --list --show-origin",
    "git config get user.name",
    "echo GIT_DIR is unset",
    "env -u GIT_DIR bun test",
    "bun test",
  ])
    expect({ cmd, forbidden: forbiddenCommand(cmd) }).toEqual({ cmd, forbidden: false })
})
