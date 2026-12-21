# One-off Windows Firewall set-up for running ScaleReader at home.
# Run in an ADMIN PowerShell, while connected to your HOME wifi:
#   powershell -ExecutionPolicy Bypass -File tools\firewall-setup.ps1
#
# What it does (each step prints what it changed):
# 1. Marks the wifi you're on now as a Private (trusted, home) network.
#    Windows had it as Public. Only do this on your own home wifi.
# 2. Stops Node.js accepting connections on Public networks (cafes, trains,
#    hotels): existing "allow node" rules are narrowed to Private networks.
#    They're changed, not deleted; Windows will ask again if something needs it.
# 3. Lets devices on the same home network reach ScaleReader's phone port
#    (8443) and nothing else new. Tailscale also counts as Private here, so
#    your own Tailscale devices could reach it too.

$ErrorActionPreference = 'Stop'

$wifi = Get-NetConnectionProfile | Where-Object { $_.InterfaceAlias -match 'Wi-?Fi' } | Select-Object -First 1
if (-not $wifi) { throw 'Not connected to wifi: connect to your home wifi first.' }
Write-Host "1. Wifi '$($wifi.Name)' is $($wifi.NetworkCategory)."
if ($wifi.NetworkCategory -ne 'Private') {
  Set-NetConnectionProfile -InterfaceIndex $wifi.InterfaceIndex -NetworkCategory Private
  Write-Host "   -> now Private."
}

Write-Host '2. Node.js rules that allowed Public networks:'
$rules = Get-NetFirewallRule -Direction Inbound -Action Allow |
  Where-Object { ($_.DisplayName -match 'node') -and ($_.Profile.ToString() -match 'Public|Any') }
foreach ($r in $rules) {
  Set-NetFirewallRule -Name $r.Name -Profile Private
  Write-Host "   '$($r.DisplayName)' was $($r.Profile) -> now Private only."
}
if (-not $rules) { Write-Host '   none.' }

Write-Host '3. ScaleReader phone port:'
$node = (Get-Command node).Source
Get-NetFirewallRule -DisplayName 'ScaleReader (home wifi)' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -DisplayName 'ScaleReader (home wifi)' -Direction Inbound -Action Allow `
  -Protocol TCP -LocalPort 8443 -Program $node -Profile Private -RemoteAddress LocalSubnet | Out-Null
Write-Host "   allowed TCP 8443 for $node, Private networks, same-network devices only."
Write-Host 'Done.'
