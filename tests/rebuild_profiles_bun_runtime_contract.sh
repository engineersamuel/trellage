#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
rebuild_script="$repo_root/scripts/rebuild-profile-images.sh"
fixture_root="$(mktemp -d "${TMPDIR:-/tmp}/trellage-rebuild-bun.XXXXXX")"
old_bin="$fixture_root/old-bin"
new_bin="$fixture_root/new-bin"
call_log="$fixture_root/mise-calls"
probe="$fixture_root/probe.sh"

cleanup() {
  rm -rf -- "$fixture_root"
}
trap cleanup EXIT

fail() {
  printf 'rebuild profiles Bun runtime contract: FAIL: %s\n' "$1" >&2
  exit 1
}

grep -Fq 'trellage_ensure_bun_runtime' "$rebuild_script" \
  || fail 'rebuild entrypoint does not ensure the pinned Bun runtime'

mkdir -p -- "$old_bin" "$new_bin"

cat >"$old_bin/bun" <<'EOF'
#!/usr/bin/env bash
printf '1.3.3\n'
EOF

cat >"$new_bin/bun" <<'EOF'
#!/usr/bin/env bash
printf '1.4.4\n'
EOF

cat >"$old_bin/mise" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\n' "$*" >>"${TRELLAGE_TEST_MISE_CALL_LOG:?}"
case "${1-}" in
  install)
    [[ "${2-}" == bun@1.4.4 && "$#" == 2 ]]
    ;;
  exec)
    [[ "${2-}" == bun@1.4.4 && "${3-}" == -- ]]
    shift 3
    PATH="${TRELLAGE_TEST_NEW_BIN:?}:$PATH" exec "$@"
    ;;
  *)
    exit 2
    ;;
esac
EOF

cat >"$probe" <<EOF
#!/usr/bin/env bash
set -Eeuo pipefail
source "$repo_root/scripts/bun-runtime.sh"
trellage_ensure_bun_runtime "$repo_root" "\$0"
bun --version
EOF

chmod 0755 "$old_bin/bun" "$new_bin/bun" "$old_bin/mise" "$probe"

output="$(
  env \
    -u TRELLAGE_BUN_EXECUTABLE \
    PATH="$old_bin:/usr/bin:/bin" \
    TRELLAGE_TEST_MISE_CALL_LOG="$call_log" \
    TRELLAGE_TEST_NEW_BIN="$new_bin" \
    "$probe"
)" || fail 'old Bun was not upgraded'

[[ "$output" == 1.4.4 ]] || fail "expected Bun 1.4.4 after re-exec, found: $output"
call_count="$(wc -l <"$call_log" | tr -d ' ')"
install_call="$(sed -n '1p' "$call_log")"
exec_call="$(sed -n '2p' "$call_log")"
[[ "$call_count" == 2 ]] || fail "expected two Mise calls, found $call_count"
[[ "$install_call" == 'install bun@1.4.4' ]] || fail "unexpected install call: $install_call"
[[ "$exec_call" == "exec bun@1.4.4 -- $probe" ]] \
  || fail "unexpected exec call: $exec_call"

: >"$call_log"
output="$(
  env \
    -u TRELLAGE_BUN_EXECUTABLE \
    PATH="$new_bin:$old_bin:/usr/bin:/bin" \
    TRELLAGE_TEST_MISE_CALL_LOG="$call_log" \
    TRELLAGE_TEST_NEW_BIN="$new_bin" \
    "$probe"
)" || fail 'current Bun was rejected'

[[ "$output" == 1.4.4 ]] || fail "current Bun returned unexpected output: $output"
[[ ! -s "$call_log" ]] || fail 'current Bun invoked Mise'

workspace="$fixture_root/worktree"
mkdir -p "$workspace/scripts"
workspace="$(cd "$workspace" && pwd -P)"
cp "$rebuild_script" "$workspace/scripts/rebuild-profile-images.sh"
cp "$repo_root/scripts/native-windows.sh" "$workspace/scripts/native-windows.sh"

cat >"$workspace/scripts/bun-runtime.sh" <<'EOF'
trellage_ensure_bun_runtime() {
  printf 'bun\n' >>"${TRELLAGE_TEST_REBUILD_LOG:?}"
}
EOF
export TRELLAGE_TEST_REBUILD_LOG="$fixture_root/rebuild-calls"

: >"$TRELLAGE_TEST_REBUILD_LOG"
if output="$(bash "$workspace/scripts/rebuild-profile-images.sh" --native-only 2>&1)"; then
  fail 'removed compatibility option was accepted: --native-only'
fi
[[ "$output" == *'unknown argument: --native-only'* ]] \
  || fail 'removed compatibility option did not use the ordinary unknown-argument diagnostic'
[[ ! -s "$TRELLAGE_TEST_REBUILD_LOG" ]] || fail 'invalid option started work'

native_home="$fixture_root/native-home"
native_bin="$fixture_root/native-bin"
mkdir -p "$native_home" "$native_bin" "$workspace/prototypes/trellage-router"
printf '#!/bin/sh\nexit 0\n' >"$workspace/prototypes/trellage-router/install.sh"
printf '#!/bin/sh\nexit 0\n' >"$native_bin/trx"
# The Unix backend path under test; Git Bash on Windows would otherwise take the PowerShell handoff.
printf '#!/bin/sh\necho Linux\n' >"$native_bin/uname"
chmod +x "$workspace/prototypes/trellage-router/install.sh" "$native_bin/trx" "$native_bin/uname"
for record in 'cpx copilot v1' 'agx agency v1' 'cldx claude v1' \
  'jcx jcode v1' 'omp omp v2' 'prx prime v1'; do
  read -r backend package version <<<"$record"
  package_root="$workspace/prototypes/trellage-$package-profiles"
  runtime_root="$native_home/.local/share/trellage/$backend"
  mkdir -p "$package_root" "$runtime_root/bin"
  printf '#!/bin/sh\nexit 0\n' >"$package_root/install.sh"
  printf '#!/bin/sh\nexit 0\n' >"$runtime_root/bin/$backend"
  chmod +x "$package_root/install.sh" "$runtime_root/bin/$backend"
  marker="trellage-$package-profiles"
  [[ "$backend" != cpx ]] || marker=trellage-profiles
  printf '%s-%s\n' "$marker" "$version" >"$runtime_root/.managed-by-$marker"
done
native_rebuild() {
  HOME="$native_home" PATH="$native_bin:/usr/bin:/bin" bash "$workspace/scripts/rebuild-profile-images.sh"
}
output="$(native_rebuild 2>&1)" || fail "native rebuild required retired public aliases: $output"
[[ "$output" == *'trx --help ok'* && "$output" == *'private backend prx'* ]] \
  || fail 'native rebuild did not verify public router and private backends'

rm "$native_home/.local/share/trellage/prx/bin/prx"
if output="$(native_rebuild 2>&1)"; then fail 'missing private backend was accepted'; fi
[[ "$output" == *'missing or unsafe private backend: prx'* ]] || fail 'missing backend diagnostic was lost'
printf '#!/bin/sh\nexit 0\n' >"$native_home/.local/share/trellage/prx/bin/prx"
chmod +x "$native_home/.local/share/trellage/prx/bin/prx"
printf 'unowned\n' >"$native_home/.local/share/trellage/prx/.managed-by-trellage-prime-profiles"
if output="$(native_rebuild 2>&1)"; then fail 'unowned private backend was accepted'; fi
[[ "$output" == *'invalid private backend ownership: prx'* ]] || fail 'ownership diagnostic was lost'

printf 'rebuild profiles Bun runtime contract: PASS\n'
