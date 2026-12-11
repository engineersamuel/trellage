[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$sourceRoot = Split-Path $PSScriptRoot -Parent
if (-not $env:HOME) { $env:HOME = $env:USERPROFILE }
. (Join-Path $PSScriptRoot 'windows-bun.ps1')
$bunPath = Resolve-TrellageBun
$env:BUN_RUNTIME_TRANSPILER_CACHE_PATH = '0'
$runtimeArgs = Get-TrellageRuntimeArgs $sourceRoot
$workspaceCli = Join-Path $sourceRoot 'packages\trellage-runtime\src\workspace-cli.ts'
Protect-TrellageCheckout $sourceRoot
& $bunPath @runtimeArgs $workspaceCli prepare-runtime $sourceRoot
if ($LASTEXITCODE -ne 0) { throw 'Source preparation failed.' }
$commandDirectory = Join-Path $env:USERPROFILE '.local\bin'
[System.IO.Directory]::CreateDirectory($commandDirectory) | Out-Null
& $bunPath @runtimeArgs $workspaceCli validate-command-directory $commandDirectory
if ($LASTEXITCODE -ne 0) { throw 'Native Windows command directory is unsafe.' }
# Publish a private copy, as the Unix router does, so trx.cmd survives deleting or moving this checkout.
$runtimeParent = Join-Path $env:USERPROFILE '.local\share\trellage'
$installRoot = Join-Path $runtimeParent 'trx'
$installedSource = Join-Path $installRoot 'source'
[System.IO.Directory]::CreateDirectory($installRoot) | Out-Null
& $bunPath @runtimeArgs $workspaceCli install $sourceRoot $installedSource
if ($LASTEXITCODE -ne 0) { throw "Publishing the trx source runtime failed: $installedSource" }
$launcher = Join-Path $commandDirectory 'trx.cmd'
$entrypoint = Join-Path $installedSource 'bin\trx.ts'
$configuration = Join-Path $installedSource 'packages\trellage-runtime\bunfig.toml'
# A .ps1 shim consumes the user's bare -- separator before Bun can see it.
$oldLauncher = Join-Path $commandDirectory 'trx.ps1'
if (Test-Path $oldLauncher) { Remove-Item -LiteralPath $oldLauncher -Force }
$batch = @(
    '@rem Managed by Trellage Windows installer.'
    '@echo off'
    'setlocal'
    'set "BUN_RUNTIME_TRANSPILER_CACHE_PATH=0"'
    'if not defined HOME set "HOME=%USERPROFILE%"'
    'set "TRELLAGE_TRX_COMMAND_PATH=%~f0"'
    ('"' + $bunPath.Replace('%', '%%') + '" --no-install --no-env-file "--config=' + $configuration.Replace('%', '%%') + '" "' + $entrypoint.Replace('%', '%%') + '" -- %*')
    'exit /b %errorlevel%'
) -join "`r`n"
[System.IO.File]::WriteAllText($launcher, $batch + "`r`n", [System.Text.UTF8Encoding]::new($false))
& $bunPath @runtimeArgs $workspaceCli validate-command-directory $commandDirectory
if ($LASTEXITCODE -ne 0) { throw 'The generated launcher inherited unsafe Windows permissions.' }
$userPath = [Environment]::GetEnvironmentVariable('PATH', 'User')
if (-not $userPath) { $userPath = '' }
if ($commandDirectory -notin ($userPath -split ';')) {
    [Environment]::SetEnvironmentVariable('PATH', ($userPath.TrimEnd(';') + ';' + $commandDirectory), 'User')
}
Write-Output "Installed native trx: $launcher (source: $installedSource)"
