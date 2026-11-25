# shellcheck shell=bash
# Sourced by repository scripts. True under Git Bash, MSYS2, or Cygwin on Windows, where Trellage runs natively
# (trx.cmd, PowerShell). WSL reports Linux and stays on the Unix path.
trellage_native_windows() {
  case "$(uname -s)" in
    MINGW* | MSYS* | CYGWIN*) return 0 ;;
  esac
  return 1
}

# Run a repository PowerShell script from bash on native Windows, replacing the shell.
trellage_exec_powershell() {
  local script="$1"
  shift
  exec powershell -NoProfile -ExecutionPolicy Bypass -File "$(cygpath -w "$script")" "$@"
}
