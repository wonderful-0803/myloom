[CmdletBinding(DefaultParameterSetName = 'Install')]
param(
    [Parameter(ParameterSetName = 'Check')][switch]$Check,
    [Parameter(ParameterSetName = 'Remove')][switch]$Remove,
    [ValidatePattern('^S-1-(?:\d+-){1,14}\d+$')][string]$UserSid
)

$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if (!$UserSid) { $UserSid = $identity.User.Value }
if ($Check -and $UserSid -ne $identity.User.Value) { throw 'Check must use the current user.' }
if (!$Check -and !([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this installer from an elevated PowerShell window in the verified application directory.'
}

$supervisor = Join-Path $PSScriptRoot 'loom-agent-supervisor.exe'
$hash = [Security.Cryptography.SHA256]::Create()
try { $digest = [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::ASCII.GetBytes($UserSid))).Replace('-', '').ToLowerInvariant() }
finally { $hash.Dispose() }
$container = 'loom.codex.' + $digest.Substring(0, 24)
$sid = & $supervisor app-sid $container
if ($LASTEXITCODE -ne 0 -or $sid -notmatch '^S-1-15-2-(?:\d+-){6}\d+$') { throw 'Could not verify the Loom Codex AppContainer SID.' }
$prefix = 'Loom-Codex-' + $digest.Substring(0, 24) + '-'
$rules = @(
    @{Name='outside-ipv4'; Direction='Outbound'; Protocol='Any'; RemoteAddress=@('0.0.0.0-127.0.0.0', '127.0.0.2-255.255.255.255'); RemotePort=@('Any')},
    @{Name='outside-ipv6'; Direction='Outbound'; Protocol='Any'; RemoteAddress=@('::/0'); RemotePort=@('Any')},
    @{Name='other-tcp'; Direction='Outbound'; Protocol='TCP'; RemoteAddress=@('127.0.0.1'); RemotePort=@('1-40765', '40767-65535')},
    @{Name='udp'; Direction='Outbound'; Protocol='UDP'; RemoteAddress=@('127.0.0.1'); RemotePort=@('Any')},
    @{Name='incoming'; Direction='Inbound'; Protocol='Any'; RemoteAddress=@('Any'); RemotePort=@('Any')}
)

function Same-Values($A, $B) {
    return (($A | Sort-Object) -join '|') -eq (($B | Sort-Object) -join '|')
}

function Check-Rules {
    $profiles = @(Get-NetFirewallProfile -PolicyStore ActiveStore)
    if ($profiles.Count -ne 3 -or ($profiles | Where-Object {
        $_.Enabled -ne 'True' -or $_.AllowLocalFirewallRules -eq 'False' -or ($_.DisabledInterfaceAliases | Where-Object { $_ -and $_ -ne 'NotConfigured' })
    })) { throw 'The active firewall policy does not enforce local rules on all profiles.' }
    foreach ($spec in $rules) {
        $rule = Get-NetFirewallRule -PolicyStore ActiveStore -Name ($prefix + $spec.Name)
        $address = $rule | Get-NetFirewallAddressFilter
        $port = $rule | Get-NetFirewallPortFilter
        $application = $rule | Get-NetFirewallApplicationFilter
        if ($rule.Enabled -ne 'True' -or $rule.Action -ne 'Block' -or $rule.Direction -ne $spec.Direction -or $rule.Profile -ne 'Any' -or
            $application.Package -ne $sid -or $application.Program -ne 'Any' -or $address.LocalAddress -ne 'Any' -or
            $port.Protocol -ne $spec.Protocol -or !(Same-Values $address.RemoteAddress $spec.RemoteAddress) -or
            $port.LocalPort -ne 'Any' -or !(Same-Values $port.RemotePort $spec.RemotePort)) {
            throw 'The active Loom Codex firewall rule does not match the required scope.'
        }
    }
}

function Remove-Loopback {
    & $supervisor remove-loopback $container
    if ($LASTEXITCODE -ne 0) { throw 'Could not remove the Loom AppContainer loopback exemption.' }
}

function Remove-Rules {
    foreach ($spec in $rules) {
        Get-NetFirewallRule -PolicyStore PersistentStore -Name ($prefix + $spec.Name) -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    }
}

if ($Check) { Check-Rules; exit 0 }
Remove-Loopback
Remove-Rules
if ($Remove) { Write-Output 'Removed the network setup for the selected Loom Codex AppContainer.'; exit 0 }

try {
    foreach ($spec in $rules) {
        $name = $prefix + $spec.Name
        $ports = @{}
        if ($spec.RemotePort[0] -ne 'Any') { $ports.RemotePort = $spec.RemotePort }
        New-NetFirewallRule -PolicyStore PersistentStore -Name $name -DisplayName $name -Direction $spec.Direction -Action Block `
            -Enabled True -Profile Any -Package $sid -Protocol $spec.Protocol -RemoteAddress $spec.RemoteAddress @ports | Out-Null
    }
    Check-Rules
    & $supervisor allow-loopback $container
    if ($LASTEXITCODE -ne 0) { throw 'Could not enable the Loom AppContainer loopback exemption.' }
} catch {
    Remove-Loopback
    Remove-Rules
    throw
}
Write-Output 'Loom Codex network checked. Open Loom normally to connect.'
