param([Parameter(Mandatory = $true)][string]$LiteralPath)
$ErrorActionPreference = 'Stop'
# Python/Node children can inherit PowerShell 7's PSModulePath when launching
# Windows PowerShell 5.1. Use this host's Security module, not a different
# edition's module found earlier on that inherited search path.
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1') -ErrorAction Stop
$acl = Get-Acl -LiteralPath $LiteralPath
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$owner = ([System.Security.Principal.NTAccount]::new($acl.Owner)).Translate(
    [System.Security.Principal.SecurityIdentifier]).Value
$allowed = @($user, 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-0', 'S-1-3-4')
$trustedOwner = @($user, 'S-1-5-18', 'S-1-5-32-544') -contains $owner
$unexpected = @()
$userAllowed = $false
foreach ($rule in $acl.Access) {
    if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
    $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
    # Python 3.13+ mode 0700 uses an OWNER RIGHTS ACE on Windows. It grants
    # this user access only when this user owns the path. Inherit-only ACEs
    # do not establish access to the path being checked.
    $appliesHere = ($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0
    if ($appliesHere -and ($sid -eq $user -or ($sid -eq 'S-1-3-4' -and $owner -eq $user))) {
        $userAllowed = $true
    }
    if ($allowed -notcontains $sid) { $unexpected += $sid }
}
@{
    private = ($trustedOwner -and $userAllowed -and $unexpected.Count -eq 0)
    owner_is_current_user = ($owner -eq $user)
    owner_is_trusted = $trustedOwner
    current_user_allowed = $userAllowed
    unexpected_allow_count = $unexpected.Count
} | ConvertTo-Json -Compress
