#!/usr/bin/env bash
# The software factory's mise tasks (repository mise.toml, factory:*): process-compose runs the services detached
# (process-compose.yaml). Its API is a unix socket because copilot-proxy-rs uses port 8080. Native Windows runs this
# under Git Bash (scripts/git-bash.cmd); process-compose, bun and npx are the Windows builds.
# Every process-compose call prints two "config home" debug lines when ~/.config/process-compose is absent; they are
# dropped from stderr.
set -euo pipefail

factory_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
repo_root="$(cd "$factory_dir/../.." && pwd -P)"
. "$repo_root/scripts/native-windows.sh"
# Which instance (ports, state dir) this checkout runs: the main checkout or its own git worktree instance.
. "$factory_dir/instance.sh"
proxy="${SF_PROXY_URL:-http://localhost:8080/v1}"
if trellage_native_windows; then
  # process-compose's Windows build has no unix socket API and no detached mode: its API is TCP on loopback, behind a
  # token (any local process could otherwise drive it), and `up` starts it hidden through PowerShell. The main
  # instance uses 7701; a worktree instance uses its coordinator port + 4000, outside every instance's 20000-23999.
  unset PC_SOCKET_PATH
  export PC_ADDRESS=127.0.0.1 PC_API_TOKEN_PATH="$SF_STATE_DIR/pc.token"
  export PC_PORT_NUM="${SF_PC_PORT:-$([[ $SF_INSTANCE == main ]] && echo 7701 || echo $((SF_COORD_PORT + 4000)))}"
fi

pc_quiet() { process-compose "$@" 2> >(grep -v 'process compose config home' >&2); }

# PowerShell single-quoted string.
ps_quote() { printf "'%s'" "${1//\'/\'\'}"; }

# Start process-compose without a TUI, outliving this shell, and wait for its API.
pc_up_detached() {
  local log="$1" exe tries
  if ! trellage_native_windows; then
    pc_quiet up -D -L "$log" -f process-compose.yaml
    return
  fi
  mkdir -p "$SF_STATE_DIR"
  if [[ ! -s "$PC_API_TOKEN_PATH" ]]; then
    (umask 077 && od -An -N32 -tx1 /dev/urandom | tr -d ' \n' >"$PC_API_TOKEN_PATH")
  fi
  exe="$(cygpath -w "$(command -v process-compose)")"
  powershell -NoProfile -Command "Start-Process -WindowStyle Hidden -WorkingDirectory $(ps_quote "$(cygpath -w "$PWD")") \
    -FilePath $(ps_quote "$exe") -ArgumentList 'up','-t=false','-L',$(ps_quote "\"$(cygpath -w "$log")\""),'-f','process-compose.yaml'"
  for ((tries = 0; tries < 30; tries++)); do
    pc_quiet process list >/dev/null 2>&1 && return
    sleep 1
  done
  echo "process-compose did not start; see $log" >&2
  exit 1
}

up() {
  export PC_DISABLE_DOTENV=1
  export SF_MODEL="${SF_MODEL:-claude-sonnet-5.5}"
  cd "$factory_dir"
  # Copilot SDK workers use gh auth token; Claude, Pi, routing, decisions and other model calls need copilot-proxy-rs.
  if ! curl -fsS -o /dev/null "$proxy/models"; then
    echo "copilot-proxy-rs is not reachable at $proxy" >&2
    exit 1
  fi
  # The coordinator imports packages/trellage-runtime, which needs the root workspace deps.
  [[ -d ../../node_modules ]] || (cd ../.. && bun install --frozen-lockfile)
  [[ -d coordinator/node_modules ]] || (cd coordinator && bun install --frozen-lockfile)
  [[ -d web-foldkit/node_modules ]] || (cd web-foldkit && npm ci -q --legacy-peer-deps)
  # Move an old $TMPDIR/software-factory here once (before anything creates the new folder).
  [[ "$SF_INSTANCE" != main || "$SF_STATE_DIR" != "${XDG_STATE_HOME:-$HOME/.local/state}/trellage/factory" ]] ||
    (cd coordinator && bun src/statedir.ts)
  # Coordinator reload on save (stops running workers): only with SF_WATCH=1.
  SF_BUN_WATCH=$([[ "${SF_WATCH:-0}" == 1 ]] && echo --watch || true)
  export SF_BUN_WATCH
  mkdir -p "$SF_LOGS"
  if pc_quiet process list >/dev/null 2>&1; then
    pc_quiet down
    sleep 2
  fi
  rm -f "${PC_SOCKET_PATH:-}"
  pc_up_detached "$SF_LOGS/process-compose.log"
  echo "copilot=gh-token other=$proxy model=$SF_MODEL watch=${SF_WATCH:-0}  (mise run factory:tui | factory:logs | factory:down)"
  echo "  Instance           : $SF_INSTANCE (state $SF_STATE_DIR)"
  echo "  Factory UI         : $SF_UI_URL"
  echo "  Coordinator API     : $SF_URL/"
}

down() {
  if pc_quiet process list >/dev/null 2>&1; then
    pc_quiet down && echo stopped
  else
    echo "not running"
  fi
}

restart() {
  local s
  for s in ${1:-coordinator foldkit}; do pc_quiet process restart "$s"; done
}

status() {
  pc_quiet process list -o wide 2>/dev/null || echo "not running"
  echo "instance $SF_INSTANCE  state $SF_STATE_DIR"
  local u
  for u in "$SF_URL/api/info" "$SF_UI_URL" "$proxy/models"; do
    printf '%-42s %s\n' "$u" "$(curl -s -o /dev/null -m 3 -w '%{http_code}' "$u" || true)"
  done
}

logs() { exec tail -n 30 -F "$SF_LOGS"/{coordinator,foldkit}.log; }

# Link the factory-loop skill into ~/.claude/skills and ~/.agents/skills. Windows links folders with a junction:
# a symlink needs Developer Mode or an elevated shell, and Git Bash's ln would copy the folder instead. PowerShell
# makes it, because Git Bash rewrites mklink's /J switch as a path.
skill() {
  local d link target="$factory_dir/skills/factory-loop"
  for d in "$HOME/.claude/skills" "$HOME/.agents/skills"; do
    mkdir -p "$d"
    link="$d/factory-loop"
    if trellage_native_windows; then
      [[ ! -e "$link" && ! -L "$link" ]] || rm -f "$link" 2>/dev/null || rmdir "$link"
      powershell -NoProfile -Command "New-Item -ItemType Junction -Path $(ps_quote "$(cygpath -w "$link")") \
        -Target $(ps_quote "$(cygpath -w "$target")") | Out-Null"
    else
      ln -sfn "$target" "$link"
    fi
    echo "linked $link"
  done
}

case "${1-}" in
  up) up ;;
  down) down ;;
  restart) restart "${2-}" ;;
  status) status ;;
  tui)
    # attach takes its server address from -a only (PC_ADDRESS is the server's listen address).
    exec process-compose attach ${PC_ADDRESS:+-a "$PC_ADDRESS"} 2> >(grep -v 'process compose config home' >&2)
    ;;
  logs) logs ;;
  skill) skill ;;
  *)
    echo "usage: factory.sh up|down|restart [service]|status|tui|logs|skill" >&2
    exit 2
    ;;
esac
