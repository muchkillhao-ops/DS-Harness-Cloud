param(
  [Parameter(Mandatory=$true)][string]$InstallDir,
  [string]$NasPubKey = ''
)
$ErrorActionPreference = 'Stop'
$log = Join-Path $env:TEMP 'dsh-exec-setup.log'
Set-Content -LiteralPath $log -Value ('=== ' + (Get-Date).ToString('s') + ' ===') -Encoding UTF8
function W($m) { Add-Content -LiteralPath $log -Value ("[{0}] {1}" -f (Get-Date).ToString('s'), $m) }
W "start InstallDir=$InstallDir"
Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 -ErrorAction SilentlyContinue
$sshd = Get-Service sshd -ErrorAction SilentlyContinue
if (-not $sshd) { throw 'OpenSSH Server capability not installed' }
Set-Service sshd -StartupType Automatic
Start-Service sshd
New-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -DisplayName 'OpenSSH Server (sshd)' -Enabled True -Direction Inbound -Protocol TCP -LocalPort 22 -Action Allow -ErrorAction SilentlyContinue
$akDir = Join-Path $env:USERPROFILE '.ssh'
New-Item -ItemType Directory -Force -Path $akDir | Out-Null
$ak = Join-Path $akDir 'authorized_keys'
if ($NasPubKey -and $NasPubKey.Trim()) {
  $existing = if (Test-Path -LiteralPath $ak) { Get-Content -LiteralPath $ak -Raw } else { '' }
  if ($existing -notmatch [regex]::Escape($NasPubKey)) {
    $line = if ($existing -and -not $existing.EndsWith("`n")) { "`n$NasPubKey`n" } else { "$NasPubKey`n" }
    Add-Content -LiteralPath $ak -Value $line -Encoding ascii
  }
  icacls $ak /inheritance:r /grant "$($env:USERDOMAIN)\$($env:USERNAME):F" | Out-Null

  # 管理员账号：Windows sshd 默认只读 ProgramData\ssh\administrators_authorized_keys
  $isAdminGroup = $false
  try {
    $admins = (Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop).Name
    $isAdminGroup = $admins -contains [Security.Principal.WindowsIdentity]::GetCurrent().Name
  } catch {
    $isAdminGroup = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  }
  if ($isAdminGroup) {
    $ak2 = Join-Path $env:ProgramData 'ssh\administrators_authorized_keys'
    New-Item -ItemType Directory -Force -Path (Split-Path -LiteralPath $ak2) | Out-Null
    $cur2 = if (Test-Path -LiteralPath $ak2) { Get-Content -LiteralPath $ak2 -Raw } else { '' }
    if ($cur2 -notmatch [regex]::Escape($NasPubKey)) {
      if ($cur2 -and -not $cur2.EndsWith("`n")) { Add-Content -LiteralPath $ak2 -Value '' -Encoding ascii }
      Add-Content -LiteralPath $ak2 -Value $NasPubKey -Encoding ascii
    }
    icacls $ak2 /inheritance:r /grant '*S-1-5-18:F' /grant '*S-1-5-32-544:F' | Out-Null
    W 'administrators_authorized_keys updated'
  }
}

$node = Join-Path $InstallDir 'runtime\node\node.exe'
$py = Join-Path $InstallDir 'runtime\python\python.exe'
W ("node=" + (Test-Path -LiteralPath $node) + " python=" + (Test-Path -LiteralPath $py))
# Write an info file for NAS registration (hostname + IP + key fingerprint)
$info = Join-Path $InstallDir 'runtime\exec-endpoint.json'
$ips = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | Select-Object -ExpandProperty IPAddress)
[pscustomobject]@{
  hostname = $env:COMPUTERNAME
  user = $env:USERNAME
  ips = @($ips)
  node = $node
  python = $py
  sshd = 'running'
  installedAt = (Get-Date).ToString('o')
} | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath $info -Encoding UTF8
W "DONE"
