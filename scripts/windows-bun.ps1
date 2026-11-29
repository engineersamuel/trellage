# Dot-sourced by the native Windows scripts. Shared Bun discovery and checkout permission repair.

function Resolve-TrellageBun {
    $bun = Get-Command bun -ErrorAction SilentlyContinue
    if ($bun) {
        $bunPath = $bun.Source
    } elseif (Get-Command mise -ErrorAction SilentlyContinue) {
        Push-Location $env:USERPROFILE
        try { $bunPath = (& mise which bun --tool bun@1.4.4).Trim() }
        finally { Pop-Location }
        if ($LASTEXITCODE -ne 0) { throw 'Install Bun 1.4.4 with mise install bun@1.4.4 first.' }
    } else {
        throw 'Bun 1.4.4 is required on PATH.'
    }
    if ((& $bunPath --version) -ne '1.4.4') { throw 'Trellage requires Bun 1.4.4.' }
    return $bunPath
}

function Get-TrellageRuntimeArgs([string]$SourceRoot) {
    return @('--no-install', '--no-env-file', "--config=$(Join-Path $SourceRoot 'packages\trellage-runtime\bunfig.toml')")
}

# The source runtime refuses a checkout, or any ancestor below the drive root, that other users can write
# (packages\trellage-runtime\src\windows-permissions.ts). Folders created outside the user profile, such as
# C:\data\..., inherit Authenticated Users:(M) from the drive root. Repair a tree whose folders this user, SYSTEM, or
# Administrators own: the checkout gets user, SYSTEM, and Administrators full control plus read-only Users, and
# each ancestor only loses write on the folder itself while its inheritable entries keep sibling access unchanged.
$TrellageWriteMask = 0x500d0156

function Get-TrellageDirectoryAcl([IO.DirectoryInfo]$Directory) {
    # Avoid Get-Acl: Windows PowerShell launched from pwsh 7 inherits a PSModulePath that cannot load it.
    $sections = [Security.AccessControl.AccessControlSections]'Owner, Access'
    if ('System.IO.FileSystemAclExtensions' -as [type]) {
        return [System.IO.FileSystemAclExtensions]::GetAccessControl($Directory, $sections)
    }
    return $Directory.GetAccessControl($sections)
}

function Set-TrellageDirectoryAcl([IO.DirectoryInfo]$Directory, $Acl) {
    if ('System.IO.FileSystemAclExtensions' -as [type]) {
        [System.IO.FileSystemAclExtensions]::SetAccessControl($Directory, $Acl)
    } else { $Directory.SetAccessControl($Acl) }
}

function Get-TrellageUnsafeRules($Acl, [string[]]$Trusted) {
    return @($Acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object {
            $_.AccessControlType -eq 'Allow' -and
            -not ($_.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
            ($_.IdentityReference.Value -notin $Trusted) -and
            (([int64]$_.FileSystemRights -band $TrellageWriteMask) -ne 0)
        })
}

function Format-TrellagePrincipals($Rules) {
    return ($Rules | ForEach-Object {
            try { $_.IdentityReference.Translate([Security.Principal.NTAccount]).Value } catch { $_.IdentityReference.Value }
        } | Sort-Object -Unique) -join ', '
}

function Protect-TrellageCheckout([string]$Path) {
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $trusted = @($user, 'S-1-5-18', 'S-1-5-32-544')
    $checkout = [IO.DirectoryInfo]::new([IO.Path]::GetFullPath($Path))
    $repairs = @()
    for ($directory = $checkout; $directory.Parent; $directory = $directory.Parent) {
        $acl = Get-TrellageDirectoryAcl $directory
        $unsafe = Get-TrellageUnsafeRules $acl $trusted
        if ($unsafe.Count -eq 0) { continue }
        if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) {
            throw "Other users can write $($directory.FullName), which you do not own. Use a private checkout under your user profile."
        }
        $repairs += , @($directory, $unsafe)
    }
    foreach ($repair in $repairs) {
        $directory, $unsafe = $repair
        Write-Host "Removing write access for $(Format-TrellagePrincipals $unsafe): $($directory.FullName)"
        if ($directory.FullName -eq $checkout.FullName) {
            & icacls.exe $directory.FullName /inheritance:r /grant:r "*${user}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' /Q | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "Could not restrict checkout permissions: $($directory.FullName)" }
            continue
        }
        # Make inherited entries explicit, then narrow each unsafe entry to inherit-only so children keep it,
        # and keep this user's own write access to the folder itself.
        $acl = Get-TrellageDirectoryAcl $directory
        $acl.SetAccessRuleProtection($true, $true)
        Set-TrellageDirectoryAcl $directory $acl
        $acl = Get-TrellageDirectoryAcl $directory
        foreach ($rule in (Get-TrellageUnsafeRules $acl $trusted)) {
            $acl.RemoveAccessRuleSpecific($rule)
            if ($rule.InheritanceFlags -ne [Security.AccessControl.InheritanceFlags]::None) {
                $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
                        $rule.IdentityReference, $rule.FileSystemRights, $rule.InheritanceFlags,
                        [Security.AccessControl.PropagationFlags]::InheritOnly, $rule.AccessControlType))
            }
        }
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
                [Security.Principal.SecurityIdentifier]::new($user), [Security.AccessControl.FileSystemRights]::FullControl,
                [Security.AccessControl.InheritanceFlags]::None, [Security.AccessControl.PropagationFlags]::None, 'Allow'))
        Set-TrellageDirectoryAcl $directory $acl
    }
}