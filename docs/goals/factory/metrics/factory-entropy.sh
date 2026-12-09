#!/usr/bin/env bash
# Architecture-entropy metric for prototypes/software-factory (lower is better). Prints one integer on the last line.
# Lives outside the repo so a goal loop cannot edit it.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(git rev-parse --show-toplevel)"
cd "$root"
sf=prototypes/software-factory
knip_json="$("$here/node_modules/.bin/knip" --config "$here/knip.coordinator.json" --reporter json --no-progress --no-exit-code 2>/dev/null || true)"
out="$(mktemp -d)"
"$here/node_modules/.bin/jscpd" "$sf/coordinator/src" "$sf/coordinator" "$sf/shared" "$sf/web-foldkit/src" --format typescript \
  --min-tokens 60 --reporters json --output "$out" --silent --ignore "**/*.test.ts,**/test/**,**/node_modules/**,**/repos/**" >/dev/null 2>&1 || true
# knip ignores exports tagged like this; count them so suppression cannot lower the score.
tags="$({ grep -rEo --include='*.ts' '@(public|internal|beta|alpha|knipignore)\b|knip-ignore' "$sf/coordinator" "$sf/shared" "$sf/web-foldkit/src" 2>/dev/null || true; } | { grep -v -e node_modules -e /repos/ || true; } | wc -l | tr -d ' ')"
KNIP="$knip_json" TAGS="$tags" CPD="$out/jscpd-report.json" SF="$sf" python3 - <<'PY'
import json, os
sf = os.environ["SF"]
d = json.loads(os.environ["KNIP"] or "{}")
n = {"files": 0, "exports": 0, "types": 0, "duplicates": 0}
for i in d.get("issues", []):
    if not i.get("file", "").startswith(sf): continue
    for k in n:
        v = i.get(k) or []
        n[k] += len(v) if not isinstance(v, dict) else len(v)
try: cpd = json.load(open(os.environ["CPD"]))["statistics"]["total"]["duplicatedLines"]
except Exception: cpd = 0
tags = int(os.environ["TAGS"])
score = 10 * n["files"] + n["exports"] + n["types"] + 2 * n["duplicates"] + cpd // 2 + 5 * tags
print(json.dumps({**n, "cloneLines": cpd, "suppressTags": tags}))
print(score)
PY
rm -rf "$out"
