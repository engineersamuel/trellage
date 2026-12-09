# Factory goals

One file per goal: `<id>.json`. A goal is one objective in one target repo (ADR 0007). Start it with
`sf goal run <id>` or the guided goal page; the factory runs its loops until every acceptance criterion passes and the
PR is green, or its cost limit (`limits.usd`, all loops together) asks you. Its live state is
`$SF_STATE_DIR/goal-state/<id>.json` (`GET /api/goals/<id>/state`). `<id>.runs.jsonl` keeps one grade per loop.

The earlier benchmark-style specs (cpr-*, trellage-factory-run-grading) were removed on 2026-11-12; see git history.

## Metric goals

A spec with `metric: { command, epsilon }` is a goal that lowers a number. The factory runs `command` in the goal's
worktree before loop 1 and after every loop; its last output line is the value (lower is better). A loop that lowers
the value by at least `epsilon` below its best earlier value is progress. The goal is done when every AC passes, the PR
is green and a loop no longer lowers the value. Keep the metric command outside the repo so a loop cannot edit it.

`metrics/factory-entropy.sh` (with `metrics/knip.coordinator.json`) is the entropy metric of `factory-entropy-metric`:
knip unused files, exports and types, duplicate exports, jscpd clone lines, and a penalty for knip-ignore tags. Copy both
to a folder outside the repo, run `bun add knip@6.44.1 jscpd@4` there, and point `metric.command` at the copy.
