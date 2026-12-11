[CmdletBinding()]
param()

# Native Windows counterpart of scripts/rebuild-profile-images.sh (mise run rebuild-profiles).
# Windows has no private backends: trx.cmd runs harnesses from this checkout in place. Reinstall it,
# then prove the installed command routes and that the default Claude profile is ready to launch.
$ErrorActionPreference = 'Stop'
# For the child processes: Trellage runtime code reads HOME, which Windows does not set.
if (-not $env:HOME) { $env:HOME = $env:USERPROFILE }

function Invoke-Step([string]$Label, [scriptblock]$Step) {
    Write-Host "rebuild-profiles: $Label"
    & $Step
    if ($LASTEXITCODE -ne 0) { throw "rebuild-profiles: $Label failed (exit $LASTEXITCODE)" }
}

Invoke-Step 'install trx.cmd from this checkout' { & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'install-windows.ps1') }
$trx = Join-Path $env:USERPROFILE '.local\bin\trx.cmd'
Invoke-Step 'trx list' { & $trx list | Out-Null }
Invoke-Step 'trx doctor claude default' { & $trx doctor claude default }
Write-Host 'rebuild-profiles: ok'
