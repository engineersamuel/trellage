#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
cd "${ROOT}"

fail() {
  printf 'agent harness contract: FAIL: %s\n' "$1" >&2
  exit 1
}

[[ ! -e biome.json && ! -L biome.json ]] || fail "biome.json must be removed"
[[ ! -e .cursor && ! -L .cursor ]] || fail ".cursor must be removed"
[[ ! -e .mcp.json && ! -L .mcp.json ]] || fail "root .mcp.json must move under .agents"

for required in \
  .agents/hooks/guard-shell.sh \
  .agents/hooks/check-edit.sh \
  .agents/mcp_config.json \
  .eslintrc.json \
  .prettierrc.json \
  bun.lock \
  bunfig.toml \
  scripts/bun-runtime.sh \
  scripts/build-profile-compiler.sh \
  scripts/floating-skills.ts \
  scripts/install-source-runtime.sh \
  scripts/install-floating-skills-runtime.sh \
  scripts/install-native-environment-runtime.sh \
  scripts/native-environment.ts \
  scripts/profile-compiler-fingerprint.sh \
  config.example.toml \
  scripts/install-lefthook-hook.sh \
  scripts/refresh-native-if-stale.sh \
  scripts/upgrade-after-pull.sh; do
  [[ -f "${required}" ]] || fail "missing ${required}"
done

[[ -x .agents/hooks/guard-shell.sh ]] || fail "guard hook is not executable"
[[ -x .agents/hooks/check-edit.sh ]] || fail "edit hook is not executable"
[[ -x scripts/build-profile-compiler.sh ]] || fail "source dependency preparation script is not executable"
[[ -x scripts/floating-skills.ts ]] || fail "floating skills manager is not executable"
[[ -x scripts/install-source-runtime.sh ]] || fail "source runtime installer is not executable"
[[ -x scripts/install-floating-skills-runtime.sh ]] \
  || fail "floating skills runtime installer is not executable"
[[ -x scripts/install-native-environment-runtime.sh ]] \
  || fail "native environment runtime installer is not executable"
[[ -x scripts/native-environment.ts ]] || fail "native environment resolver is not executable"
[[ -x scripts/profile-compiler-fingerprint.sh ]] \
  || fail "profile compiler fingerprint script is not executable"
[[ -x scripts/install-lefthook-hook.sh ]] || fail "Lefthook installer is not executable"
[[ -x scripts/refresh-native-if-stale.sh ]] || fail "native freshness script is not executable"
[[ -x scripts/upgrade-after-pull.sh ]] || fail "pull upgrade script is not executable"
grep -Fxq 'run = "git -c core.hooksPath=/dev/null pull --rebase origin main && ./scripts/upgrade-after-pull.sh"' mise.toml \
  || fail "mise pull must use the shared refresh and upgrade sequence after a successful pull"

jq -e '
  .devDependencies.oxlint and
  .devDependencies.oxfmt and
  (.devDependencies["@biomejs/biome"] | not) and
  .devDependencies.lefthook and
  (.scripts.lint | contains("quality_checks.py --check oxlint --check anti-slop --all")) and
  (.scripts["format:check"] | contains("quality_checks.py --check oxfmt --all"))
' package.json >/dev/null || fail "root package scripts or dependencies do not use Oxc"

jq -e '
  .packageManager == "bun@1.4.4"
  and .workspaces == ["packages/*", "tools/oxlint/oxlint-plugin-jev"]
  and .devDependencies["oxlint-plugin-jev"] == "workspace:*"
  and (.scripts.build | not)
  and (.scripts.prepare | not)
  and (.scripts.check | contains("--workspaces check"))
  and (.scripts.test | contains("--workspaces test"))
' package.json >/dev/null || fail "root workspace does not preserve source-only Bun checks"

jq -e '.mcpServers["codebase-memory"].command == "codebase-memory-mcp"' \
  .agents/mcp_config.json >/dev/null || fail "generic MCP configuration is invalid"


if (
  ci_tool_probe_root="$(mktemp -d "${TMPDIR:-/tmp}/trellage-ci-tool-probe.XXXXXX")"
  trap 'rm -rf -- "${ci_tool_probe_root}"' EXIT
  for tool in jq git make fish rg bun node uv; do
    ln -s /usr/bin/true "${ci_tool_probe_root}/${tool}"
  done
  PATH="${ci_tool_probe_root}" /bin/bash "${ROOT}/scripts/check-quality-prerequisites.sh"
); then
  fail 'CI system-tool probe does not fail when an intermediate tool is missing'
fi
if grep -Eq -- 'git config --local user\.(name|email)|PUBLICATION_CONTRACT_ARGS|publication-history-audit|--sanitized-history' \
  .github/workflows/ci.yml; then
  fail 'CI invokes contributor-specific or point-in-time publication assertions'
fi
if grep -Eq -- 'PROFILE_MATRIX_ARGS=--live|make compare|docker compose (build|up|run)' \
  .github/workflows/ci.yml; then
  fail 'CI invokes a paid or live Docker verification surface'
fi

probe_failures=()

for risky_command in \
  "rm -rf target" \
  "rm -fr target" \
  "git reset --hard HEAD" \
  "git clean -f" \
  "git push --force origin main" \
  "docker volume rm trellage-data" \
  "rm -r -f target" \
  "rm --recursive --force target" \
  "git push -f origin main" \
  "git -C /tmp reset --hard HEAD" \
  "git clean -d -f" \
  "/bin/rm -rf target" \
  "/usr/bin/git reset --hard HEAD" \
  "rm -Rf target" \
  "git push --force-with-lease origin main" \
  "(rm -rf target)" \
  "sh -c 'rm -rf target'"; do
  risky_output="$(jq -nc --arg command "${risky_command}" '{
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: {command: $command}
  }' | .agents/hooks/guard-shell.sh)"
  if ! jq -e '.hookSpecificOutput.permissionDecision == "ask"' <<<"${risky_output}" >/dev/null; then
    probe_failures+=("guard allowed: ${risky_command}")
  fi
done

# shellcheck disable=SC2016 # literal commands the guard must classify
for uncertain_command in \
  '`rm -rf target`' \
  '\rm -rf target' \
  '"rm" -rf target' \
  "'/bin/rm' -rf target"; do
  uncertain_output="$(jq -nc --arg command "${uncertain_command}" '{
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: {command: $command}
  }' | .agents/hooks/guard-shell.sh)"
  if jq -e '.hookSpecificOutput.permissionDecision == "allow"' <<<"${uncertain_output}" >/dev/null; then
    probe_failures+=("guard auto-allowed uncertain syntax: ${uncertain_command}")
  fi
done

safe_output="$(printf '%s' '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"npm test"}}' | .agents/hooks/guard-shell.sh)"
jq -e '.hookSpecificOutput.permissionDecision == "allow"' <<<"${safe_output}" >/dev/null \
  || fail "guard hook did not allow safe command"

unmatched_output="$(printf '%s' '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"echo hello"}}' | .agents/hooks/guard-shell.sh)"
jq -e 'type == "object" and length == 0' <<<"${unmatched_output}" >/dev/null \
  || probe_failures+=("guard did not return neutral output for unmatched command: echo hello")

# Keep the failing fixture outside production fingerprints and normal lint roots.
probe_tests_root="packages/trellage-launcher/tests"
created_probe_tests_root=0
if [[ ! -d "$probe_tests_root" ]]; then
  mkdir "$probe_tests_root"
  created_probe_tests_root=1
fi
temp_ts="$probe_tests_root/.agent-harness-debugger-${BASHPID:-$$}-${RANDOM}.ts"
[[ ! -e "${temp_ts}" && ! -L "${temp_ts}" ]] || fail "temporary TypeScript probe path already exists"
lefthook_regression_root="$(mktemp -d "${TMPDIR:-/tmp}/trellage-lefthook-contract.XXXXXX")"
cleanup() {
  rm -f -- "${temp_ts}"
  if ((created_probe_tests_root)); then rmdir "$probe_tests_root"; fi
  rm -rf -- "${lefthook_regression_root}"
}
trap cleanup EXIT HUP INT TERM
printf 'debugger;\n' >"${temp_ts}"
temp_abs="${ROOT}/${temp_ts}"

lefthook_primary="${lefthook_regression_root}/primary"
lefthook_linked="${lefthook_regression_root}/linked"
lefthook_custom_hooks="${lefthook_regression_root}/custom-hooks"
mkdir -p "${lefthook_custom_hooks}"
lefthook_custom_hooks="$(cd "${lefthook_custom_hooks}" && pwd -P)"
# Git for Windows reports C:/ paths where Git Bash reports /tmp; compare in Git's form.
if command -v cygpath >/dev/null 2>&1; then lefthook_custom_hooks="$(cygpath -m "${lefthook_custom_hooks}")"; fi
mkdir -p "${lefthook_primary}/packages/trellage-launcher"
lefthook_primary="$(cd "${lefthook_primary}" && pwd -P)"
git -C "${lefthook_primary}" init -q
git -C "${lefthook_primary}" config user.name "Trellage Contract"
git -C "${lefthook_primary}" config user.email "trellage-contract@example.invalid"
git -C "${lefthook_primary}" config core.hooksPath "${lefthook_custom_hooks}"
touch "${lefthook_primary}/packages/trellage-launcher/.keep"
git -C "${lefthook_primary}" add packages/trellage-launcher/.keep
git -C "${lefthook_primary}" commit -qm "contract fixture"
git -C "${lefthook_primary}" branch -M main
git -C "${lefthook_primary}" worktree add -q "${lefthook_linked}"
mkdir -p "${lefthook_linked}/packages/trellage-launcher"
lefthook_hook="$(git -C "${lefthook_linked}" rev-parse --path-format=absolute --git-path hooks/pre-commit)"
pre_push_hook="$(git -C "${lefthook_linked}" rev-parse --path-format=absolute --git-path hooks/pre-push)"
post_commit_hook="$(git -C "${lefthook_linked}" rev-parse --path-format=absolute --git-path hooks/post-commit)"
post_merge_hook="$(git -C "${lefthook_linked}" rev-parse --path-format=absolute --git-path hooks/post-merge)"
post_rewrite_hook="$(git -C "${lefthook_linked}" rev-parse --path-format=absolute --git-path hooks/post-rewrite)"
[[ "${lefthook_hook}" == "${lefthook_custom_hooks}/pre-commit" ]] \
  || fail "Git did not resolve configured hooks path"
(
  cd "${lefthook_linked}/packages/trellage-launcher"
  bash "${ROOT}/scripts/install-lefthook-hook.sh"
)

[[ -x "${lefthook_hook}" ]] || fail "installer did not create executable effective pre-commit hook"
[[ -x "${pre_push_hook}" ]] || fail "installer did not create executable pre-push hook"
[[ -x "${post_commit_hook}" ]] || fail "installer did not create executable post-commit hook"
[[ -x "${post_merge_hook}" ]] || fail "installer did not create executable post-merge hook"
[[ -x "${post_rewrite_hook}" ]] || fail "installer did not create executable post-rewrite hook"
for installed_hook in "${lefthook_hook}" "${pre_push_hook}" "${post_commit_hook}" "${post_merge_hook}" "${post_rewrite_hook}"; do
  if grep -Fq -- "${lefthook_linked}" "${installed_hook}"; then
    fail "installed Git hook embeds linked-worktree path: ${installed_hook}"
  fi
done

git -C "${lefthook_primary}" worktree remove "${lefthook_linked}"
lefthook_fake_dir="${lefthook_primary}/node_modules/.bin"
lefthook_args="${lefthook_regression_root}/lefthook-args"
mkdir -p "${lefthook_fake_dir}"
cat >"${lefthook_fake_dir}/lefthook" <<'EOF'
#!/bin/sh
printf '%s\n' "$@" >"${LEFTHOOK_CONTRACT_ARGS:?}"
if [ "$2" = pre-push ]; then
  printf '%s\n%s\n' "$TRELLAGE_PUSH_REMOTE" "$TRELLAGE_PUSH_REFS" >"${LEFTHOOK_CONTRACT_ARGS}.refs"
fi
EOF
chmod +x "${lefthook_fake_dir}/lefthook"
(
  cd "${lefthook_primary}"
  LEFTHOOK_CONTRACT_ARGS="${lefthook_args}" \
    "${lefthook_hook}" "forwarded" "two words"
)
printf 'run\npre-commit\n--no-auto-install\nforwarded\ntwo words\n' \
  >"${lefthook_regression_root}/expected-args"
cmp -s "${lefthook_regression_root}/expected-args" "${lefthook_args}" \
  || fail "installed pre-commit hook did not forward Lefthook command and arguments"

(
  cd "${lefthook_primary}"
  printf 'refs/heads/topic local-sha refs/heads/topic remote-sha\n' | LEFTHOOK_CONTRACT_ARGS="${lefthook_args}" \
    "${pre_push_hook}" "origin" "git@example.invalid:trellage.git"
)
printf 'run\npre-push\n--no-auto-install\norigin\ngit@example.invalid:trellage.git\n' \
  >"${lefthook_regression_root}/expected-args"
cmp -s "${lefthook_regression_root}/expected-args" "${lefthook_args}" \
  || fail "installed pre-push hook did not forward Lefthook command and arguments"
printf 'origin\nrefs/heads/topic local-sha refs/heads/topic remote-sha\n' \
  >"${lefthook_regression_root}/expected-refs"
cmp -s "${lefthook_regression_root}/expected-refs" "${lefthook_args}.refs" \
  || fail "installed pre-push hook lost the remote or pushed ref input"

refresh_args="${lefthook_regression_root}/refresh-args"
mkdir -p "${lefthook_primary}/scripts"
cat >"${lefthook_primary}/scripts/refresh-native-if-stale.sh" <<'EOF'
#!/bin/sh
printf '%s\n' "$PWD" "$@" >"${REFRESH_CONTRACT_ARGS:?}"
exit "${REFRESH_CONTRACT_STATUS:-0}"
EOF
chmod +x "${lefthook_primary}/scripts/refresh-native-if-stale.sh"
pull_upgrade_log="${lefthook_regression_root}/pull-upgrade-log"
cp "${ROOT}/scripts/upgrade-after-pull.sh" "${lefthook_primary}/scripts/upgrade-after-pull.sh"
cp "${ROOT}/scripts/native-windows.sh" "${lefthook_primary}/scripts/native-windows.sh"
mkdir -p "${lefthook_primary}/prototypes/trellage-router/bin"
cat >"${lefthook_primary}/prototypes/trellage-router/bin/trx" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"${PULL_UPGRADE_LOG:?}"
case "$*" in
  'upgrade all --yes') exit "${HARNESS_CONTRACT_STATUS:-0}" ;;
  'upgrade copilot --all') exit "${PLUGIN_CONTRACT_STATUS:-0}" ;;
  *) exit 99 ;;
esac
EOF
chmod +x "${lefthook_primary}/prototypes/trellage-router/bin/trx"
for rebuild_hook in "${post_commit_hook}" "${post_merge_hook}" "${post_rewrite_hook}"; do
  (
    cd "${lefthook_primary}"
    env -u GIT_REFLOG_ACTION REFRESH_CONTRACT_ARGS="${refresh_args}" PULL_UPGRADE_LOG="${pull_upgrade_log}" \
      "${rebuild_hook}"
  )
  printf '%s\n' "${lefthook_primary}" >"${lefthook_regression_root}/expected-refresh-args"
  cmp -s "${lefthook_regression_root}/expected-refresh-args" "${refresh_args}" \
    || fail "installed rebuild hook did not refresh from the active worktree"
done
[[ ! -e "${pull_upgrade_log}" ]] || fail "a non-pull hook ran the pull upgrade"

# The pull and refresh checks below cover the Unix paths, so pin uname: under Git Bash on Windows these
# scripts take their native Windows branches instead, which the end of this section checks separately.
unix_uname_bin="${lefthook_regression_root}/unix-uname"
mkdir -p "${unix_uname_bin}"
printf '#!/bin/sh\necho Linux\n' >"${unix_uname_bin}/uname"
chmod +x "${unix_uname_bin}/uname"
path_before_unix_uname="$PATH"
export PATH="${unix_uname_bin}:$PATH"

# git pull fast-forwards through post-merge and rebases through post-rewrite (plus post-commit per commit).
for pull_hook in "${post_commit_hook}" "${post_merge_hook}" "${post_rewrite_hook}"; do
  rm -f -- "${refresh_args}"
  (
    cd "${lefthook_primary}"
    GIT_REFLOG_ACTION='pull --rebase origin main' REFRESH_CONTRACT_ARGS="${refresh_args}" \
      PULL_UPGRADE_LOG="${pull_upgrade_log}" "${pull_hook}"
  )
  [[ -e "${refresh_args}" ]] || fail "pull hook skipped the Native refresh before upgrading"
done
printf 'upgrade all --yes\nupgrade copilot --all\nupgrade all --yes\nupgrade copilot --all\n' \
  >"${lefthook_regression_root}/expected-pull-upgrades"
cmp -s "${lefthook_regression_root}/expected-pull-upgrades" "${pull_upgrade_log}" \
  || fail "git pull did not upgrade exactly once from post-merge and once from post-rewrite"

# All independent stages run, but any failed stage must leave a failing result.
for pull_hook in "${post_merge_hook}" "${post_rewrite_hook}" \
  "${lefthook_primary}/scripts/upgrade-after-pull.sh"; do
  for failure_stage in refresh harness plugin all missing-refresh; do
    refresh_status=0 harness_status=0 plugin_status=0
    case "$failure_stage" in
      refresh) refresh_status=17 ;;
      harness) harness_status=18 ;;
      plugin) plugin_status=19 ;;
      all) refresh_status=17 harness_status=18 plugin_status=19 ;;
      # NTFS has no execute bit to clear (Git Bash infers it), so Windows removes the script instead.
      missing-refresh)
        if [[ "$OSTYPE" == msys* || "$OSTYPE" == cygwin* ]]; then
          mv -- "${lefthook_primary}/scripts/refresh-native-if-stale.sh" "${lefthook_regression_root}/refresh-native-if-stale.sh"
        else
          chmod -x "${lefthook_primary}/scripts/refresh-native-if-stale.sh"
        fi
        ;;
    esac
    rm -f -- "${refresh_args}" "${pull_upgrade_log}"
    if (
      cd "${lefthook_primary}"
      GIT_REFLOG_ACTION='pull --rebase origin main' REFRESH_CONTRACT_ARGS="${refresh_args}" \
        PULL_UPGRADE_LOG="${pull_upgrade_log}" REFRESH_CONTRACT_STATUS="$refresh_status" \
        HARNESS_CONTRACT_STATUS="$harness_status" PLUGIN_CONTRACT_STATUS="$plugin_status" \
        "$pull_hook"
    ); then
      fail "pull maintenance hid the ${failure_stage} failure: ${pull_hook}"
    fi
    if [[ -e "${lefthook_regression_root}/refresh-native-if-stale.sh" ]]; then
      mv -- "${lefthook_regression_root}/refresh-native-if-stale.sh" "${lefthook_primary}/scripts/"
    fi
    chmod +x "${lefthook_primary}/scripts/refresh-native-if-stale.sh"
    if [[ "$failure_stage" != missing-refresh ]]; then
      [[ -e "${refresh_args}" ]] || fail "pull maintenance skipped runtime refresh"
    fi
    printf 'upgrade all --yes\nupgrade copilot --all\n' \
      >"${lefthook_regression_root}/expected-pull-upgrades"
    cmp -s "${lefthook_regression_root}/expected-pull-upgrades" "${pull_upgrade_log}" \
      || fail "pull maintenance stopped after the ${failure_stage} failure: ${pull_hook}"
  done
done

refresh_fixture="${lefthook_regression_root}/refresh-fixture"
refresh_home="${lefthook_regression_root}/refresh-home"
source_args="${lefthook_regression_root}/source-args"
native_args="${lefthook_regression_root}/native-args"
mkdir -p "${refresh_fixture}/scripts" "${refresh_home}/.local/share/trellage"
cp "${ROOT}/scripts/refresh-native-if-stale.sh" "${refresh_fixture}/scripts/refresh-native-if-stale.sh"
cp "${ROOT}/scripts/native-windows.sh" "${refresh_fixture}/scripts/native-windows.sh"
cat >"${refresh_fixture}/scripts/build-profile-compiler.sh" <<'EOF'
#!/bin/sh
printf '%s\n' "$PWD" "$@" >"${SOURCE_CONTRACT_ARGS:?}"
EOF
cat >"${refresh_fixture}/scripts/rebuild-profile-images.sh" <<'EOF'
#!/bin/sh
printf '%s\n' "$@" >"${NATIVE_CONTRACT_ARGS:?}"
EOF
chmod +x "${refresh_fixture}/scripts/"*.sh
printf '%s\n' '{"schema":1,"sources":"worktree"}' >"${refresh_fixture}/.trellage-source-ready.json"
printf '%s\n' 'installed' >"${refresh_home}/.local/share/trellage/.native-stack-sources"
HOME="${refresh_home}" SOURCE_CONTRACT_ARGS="${source_args}" NATIVE_CONTRACT_ARGS="${native_args}" \
  "${refresh_fixture}/scripts/refresh-native-if-stale.sh"
printf '%s\n' "$(cd "${refresh_fixture}" && pwd -P)" >"${lefthook_regression_root}/expected-source-args"
cmp -s "${lefthook_regression_root}/expected-source-args" "${source_args}" \
  || fail "native freshness check did not prepare the active source worktree"
printf '\n' >"${lefthook_regression_root}/expected-native-args"
cmp -s "${lefthook_regression_root}/expected-native-args" "${native_args}" \
  || fail "native freshness check did not refresh a stale installation"
[[ "$(<"${refresh_home}/.local/share/trellage/.native-stack-sources")" == worktree ]] \
  || fail "native freshness check did not record the complete successful refresh"
rm -f "${native_args}"
HOME="${refresh_home}" SOURCE_CONTRACT_ARGS="${source_args}" NATIVE_CONTRACT_ARGS="${native_args}" \
  "${refresh_fixture}/scripts/refresh-native-if-stale.sh"
[[ ! -e "${native_args}" ]] || fail "native freshness check rebuilt an installation that was already current"

# Two refreshes at once: the lock runs them one at a time and the second sees the first's receipt.
rebuild_count="${lefthook_regression_root}/rebuild-count"
cat >"${refresh_fixture}/scripts/rebuild-profile-images.sh" <<'REBUILD'
#!/bin/sh
mkdir "${NATIVE_CONTRACT_BUSY:?}" || exit 1
printf 'x\n' >>"${NATIVE_CONTRACT_COUNT:?}"
sleep 2
rmdir "${NATIVE_CONTRACT_BUSY}"
REBUILD
printf '%s\n' 'installed' >"${refresh_home}/.local/share/trellage/.native-stack-sources"
concurrent_refresh() {
  HOME="${refresh_home}" SOURCE_CONTRACT_ARGS="${source_args}" NATIVE_CONTRACT_COUNT="${rebuild_count}" \
    NATIVE_CONTRACT_BUSY="${lefthook_regression_root}/rebuild-busy" "${refresh_fixture}/scripts/refresh-native-if-stale.sh"
}
concurrent_refresh_failed() {
  printf '%s\n' "--- first refresh:" >&2; cat "${lefthook_regression_root}/refresh-first.err" >&2
  printf '%s\n' "--- second refresh:" >&2; cat "${lefthook_regression_root}/refresh-second.err" >&2
  fail "concurrent native refresh failed"
}
concurrent_refresh 2>"${lefthook_regression_root}/refresh-first.err" &
first_refresh=$!
concurrent_refresh 2>"${lefthook_regression_root}/refresh-second.err" || concurrent_refresh_failed
wait "${first_refresh}" || concurrent_refresh_failed
[[ "$(wc -l <"${rebuild_count}" | tr -d ' ')" == 1 ]] || fail "concurrent native refreshes rebuilt more than once"
[[ ! -e "${refresh_home}/.local/share/trellage/.native-refresh.lock" ]] || fail "native refresh left its lock behind"
export PATH="${path_before_unix_uname}"

# Native Windows: hooks do not republish trx.cmd's source copy; pulls upgrade through the
# checkout's PowerShell trx wrapper, and Windows has no Copilot plugins to update.
if [[ "$OSTYPE" == msys* || "$OSTYPE" == cygwin* ]]; then
  rm -f -- "${source_args}" "${native_args}"
  windows_output="$(HOME="${refresh_home}" SOURCE_CONTRACT_ARGS="${source_args}" NATIVE_CONTRACT_ARGS="${native_args}" \
    "${refresh_fixture}/scripts/refresh-native-if-stale.sh" 2>&1)" || fail "native Windows refresh failed: ${windows_output}"
  [[ "${windows_output}" == *'native Windows refreshes trx only through mise run rebuild-profiles'* ]] \
    || fail "native Windows refresh did not explain the skip"
  [[ ! -e "${source_args}" && ! -e "${native_args}" ]] || fail "native Windows refresh prepared or rebuilt"
  cat >"${lefthook_primary}/scripts/trx-windows.ps1" <<'EOF'
[CmdletBinding(PositionalBinding = $false)]
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$TrxArgs = @())
$line = $TrxArgs -join ' '
Add-Content -LiteralPath $env:PULL_UPGRADE_LOG -Value $line
if ($line -eq 'upgrade all --yes') { exit [int]$env:HARNESS_CONTRACT_STATUS }
exit 99
EOF
  printf 'upgrade all --yes\n' >"${lefthook_regression_root}/expected-windows-upgrades"
  rm -f -- "${refresh_args}" "${pull_upgrade_log}"
  windows_output="$(
    cd "${lefthook_primary}"
    GIT_REFLOG_ACTION='pull --rebase origin main' REFRESH_CONTRACT_ARGS="${refresh_args}" \
      PULL_UPGRADE_LOG="$(cygpath -w "${pull_upgrade_log}")" HARNESS_CONTRACT_STATUS=0 "${post_merge_hook}" 2>&1
  )" || fail "native Windows pull maintenance failed: ${windows_output}"
  [[ -e "${refresh_args}" ]] || fail "native Windows pull skipped the refresh step"
  diff <(tr -d '\r' <"${pull_upgrade_log}") "${lefthook_regression_root}/expected-windows-upgrades" >/dev/null \
    || fail "native Windows pull did not run exactly the Windows trx upgrade"
  [[ "${windows_output}" == *'no Copilot plugins to update'* ]] || fail "native Windows pull did not explain the plugin skip"
  for windows_failure in REFRESH_CONTRACT_STATUS HARNESS_CONTRACT_STATUS; do
    rm -f -- "${pull_upgrade_log}"
    if (
      cd "${lefthook_primary}"
      env REFRESH_CONTRACT_STATUS=0 HARNESS_CONTRACT_STATUS=0 "${windows_failure}=17" \
        GIT_REFLOG_ACTION='pull --rebase origin main' REFRESH_CONTRACT_ARGS="${refresh_args}" \
        PULL_UPGRADE_LOG="$(cygpath -w "${pull_upgrade_log}")" "${post_merge_hook}" 2>/dev/null
    ); then
      fail "native Windows pull maintenance hid a ${windows_failure} failure"
    fi
    diff <(tr -d '\r' <"${pull_upgrade_log}") "${lefthook_regression_root}/expected-windows-upgrades" >/dev/null \
      || fail "native Windows pull stopped after a ${windows_failure} failure"
  done
fi

rm -f -- "${lefthook_fake_dir}/lefthook"
set +e
lefthook_missing_output="$(cd "${lefthook_primary}" && "${lefthook_hook}" 2>&1)"
lefthook_missing_status=$?
set -e
((lefthook_missing_status != 0)) || fail "installed pre-commit hook did not fail closed"
if [[ "${lefthook_missing_output}" != *"scripts/install-source-runtime.sh --prepare"* ]] || \
  [[ "${lefthook_missing_output}" != *"/node_modules/.bin/lefthook"* ]]; then
  fail "installed pre-commit hook missing actionable dependency diagnostic"
fi

assert_edit_blocks() {
  local label="$1"
  local cwd="$2"
  local payload_path="$3"
  local output

  output="$(
    cd "${cwd}"
    jq -nc --arg file_path "${payload_path}" '{tool_input: {file_path: $file_path}}' \
      | "${ROOT}/.agents/hooks/check-edit.sh"
  )"
  if ! jq -e '
    .decision == "block" and
    (.reason | contains("no-debugger"))
  ' <<<"${output}" >/dev/null; then
    probe_failures+=("check-edit did not run Oxlint: ${label}")
  fi
}

assert_edit_blocks "root-relative path" "${ROOT}" "${temp_ts}"
assert_edit_blocks "dot-relative path" "${ROOT}" "./${temp_ts}"
assert_edit_blocks "absolute path" "${ROOT}" "${temp_abs}"
assert_edit_blocks "root-relative path from package directory" "${ROOT}/packages/trellage-launcher" "${temp_ts}"
assert_edit_blocks "dot-relative path from package directory" "${ROOT}/packages/trellage-launcher" "./${temp_ts}"
assert_edit_blocks "absolute path from package directory" "${ROOT}/packages/trellage-launcher" "${temp_abs}"

((${#probe_failures[@]} == 0)) \
  || fail "$(printf '%s; ' "${probe_failures[@]}")"

printf 'agent harness contract: PASS\n'
