+++
inputs = ["base", "finding", "out"]
+++
Reviewers from different model families disagreed on this finding in `git diff {{base}}`:

{{finding}}

Run a minimal, read-only executable check or reproduction command against this worktree to falsify or confirm the bug.
- Do not edit tracked files or change git state.
- Do not read .factory/design.md, .factory/pr.md, .factory/evidence.md, or commit messages.
- Write a JSON object to {{out}}: `{"reproduced": true | false, "command": "what you ran", "evidence": "concise output or why it could not be reproduced"}`.
Reply with {{out}} only.
