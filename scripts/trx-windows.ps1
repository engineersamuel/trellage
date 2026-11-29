[CmdletBinding(PositionalBinding = $false)]
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$TrxArgs = @())

# Run trx from this checkout on native Windows, independent of which checkout trx.cmd points at.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'windows-bun.ps1')
$sourceRoot = Split-Path $PSScriptRoot -Parent
if (-not $env:HOME) { $env:HOME = $env:USERPROFILE }
$env:BUN_RUNTIME_TRANSPILER_CACHE_PATH = '0'
$bunPath = Resolve-TrellageBun
& $bunPath @(Get-TrellageRuntimeArgs $sourceRoot) (Join-Path $sourceRoot 'bin\trx.ts') @TrxArgs
exit $LASTEXITCODE
