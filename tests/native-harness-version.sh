#!/usr/bin/env bash
set -euo pipefail
root="$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)"
fixture="$(mktemp -d)"
trap 'rm -rf -- "$fixture"' EXIT
mkdir -p "$fixture/fake-bin"
export PATH="$fixture/fake-bin:$PATH"
mkdir -p "$fixture/omp/bin" "$fixture/host-omp"
cp "$root/prototypes/trellage-omp-profiles/bin/omp" "$fixture/omp/bin/omp"
cp "$root/prototypes/trellage-omp-profiles/catalog.json" "$fixture/omp/catalog.json"
cat > "$fixture/host-omp/omp" <<'OMP'
#!/usr/bin/env bash
[[ "$1" == --version ]] || exit 99
printf 'omp/1.2.2\n'
OMP
cat > "$fixture/fake-bin/mise" <<'MISE_OMP'
#!/usr/bin/env bash
case "$*" in
  'which omp') printf '%s/host-omp/omp\n' "$TEST_OMP_FIXTURE" ;;
  'ls --json github:can1357/oh-my-pi') printf '[{"version":"1.2.2","installed":true,"active":true}]\n' ;;
  'latest github:can1357/oh-my-pi')
    [[ "${TEST_LATEST_FAIL:-0}" == 0 ]] || exit 1
    printf '1.2.3\n'
    ;;
  *) exit 99 ;;
esac
MISE_OMP
chmod +x "$fixture/host-omp/omp" "$fixture/fake-bin/mise"
export TEST_OMP_FIXTURE="$fixture"
export PATH="$fixture/host-omp:$PATH"
"$fixture/omp/bin/omp" harness-version > "$fixture/result.json"
jq -e '.installed == "1.2.2" and .latest == "1.2.3" and .latestKnown == true' "$fixture/result.json" >/dev/null
TEST_LATEST_FAIL=1 "$fixture/omp/bin/omp" harness-version > "$fixture/result.json"
jq -e '.installed == "1.2.2" and .latest == null and .latestKnown == false and (.latestDiagnostic | length > 0)' "$fixture/result.json" >/dev/null
[[ ! -e "$fixture/omp/installed-version" ]]
printf 'omp host version reporting: OK\n'

mkdir -p "$fixture/agx/bin"
cp "$root/prototypes/trellage-agency-profiles/bin/agx" "$fixture/agx/bin/agx"
cp "$root/prototypes/trellage-agency-profiles/catalog.json" "$fixture/agx/catalog.json"
cat > "$fixture/fake-bin/agency" <<'AGENCY'
#!/usr/bin/env bash
[[ "$1" == --version ]] || exit 99
printf 'agency 1.2.3\n'
AGENCY
chmod +x "$fixture/fake-bin/agency"
"$fixture/agx/bin/agx" harness-version > "$fixture/result.json"
jq -e '.installed == "1.2.3" and .latest == null and .latestKnown == false' "$fixture/result.json" >/dev/null
printf 'agx version reporting: OK\n'
