# DSH Cloud: repair remote-access chain (run in an ELEVATED PowerShell)
# - writes NAS public key to the right authorized_keys location
# - keeps sshd running + firewall open
# - registers a per-user logon launcher (no admin needed for it)
# - starts the reverse tunnel now
param([string]$InstallDir, [string]$TerminalPublicKey)

$ErrorActionPreference = 'Stop'
$log = Join-Path $env:TEMP 'dsh-tunnel-fix.log'
function W([string]$m) { Add-Content -LiteralPath $log -Value ("[{0}] {1}" -f (Get-Date).ToString('s'), $m) }
Set-Content -LiteralPath $log -Value ('=== fix ' + (Get-Date).ToString('s') + ' ===') -Encoding UTF8

$elevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $elevated) { throw 'need an elevated PowerShell: right-click Start > Terminal (Admin), then run again' }

$dir = if ($InstallDir) { $InstallDir } else { Join-Path $env:LOCALAPPDATA 'Programs\DS Harness Cloud' }
if (-not (Test-Path -LiteralPath $dir)) { throw "install dir not found: $dir" }
$key = Join-Path $dir 'runtime\tunnel\id_ed25519_dsh_tunnel'
if (-not (Test-Path -LiteralPath $key)) { throw "tunnel key missing: $key" }
icacls $key /inheritance:r /grant "$($env:USERDOMAIN)\$($env:USERNAME):F" | Out-Null
W 'install dir ok'

if (-not $TerminalPublicKey -or -not $TerminalPublicKey.Trim().StartsWith('ssh-ed25519')) { throw 'pass -TerminalPublicKey "ssh-ed25519 ..." (public key of the terminal)' }
$nasPub = $TerminalPublicKey.Trim()

# --- current user authorized_keys ---
$userAk = Join-Path $env:USERPROFILE '.ssh\authorized_keys'
New-Item -ItemType Directory -Force -Path (Split-Path -LiteralPath $userAk) | Out-Null
$cur = if (Test-Path -LiteralPath $userAk) { Get-Content -LiteralPath $userAk -Raw } else { '' }
if ($cur -notmatch [regex]::Escape($nasPub)) {
  if ($cur -and -not $cur.EndsWith("`n")) { Add-Content -LiteralPath $userAk -Value '' -Encoding ascii }
  Add-Content -LiteralPath $userAk -Value $nasPub -Encoding ascii
}
icacls $userAk /inheritance:r /grant "$($env:USERDOMAIN)\$($env:USERNAME):F" | Out-Null
W 'user authorized_keys ok'

# --- admin accounts: sshd reads ProgramData\ssh\administrators_authorized_keys ---
$ak2 = Join-Path $env:ProgramData 'ssh\administrators_authorized_keys'
New-Item -ItemType Directory -Force -Path (Split-Path -LiteralPath $ak2) | Out-Null
$cur2 = if (Test-Path -LiteralPath $ak2) { Get-Content -LiteralPath $ak2 -Raw } else { '' }
if ($cur2 -notmatch [regex]::Escape($nasPub)) {
  if ($cur2 -and -not $cur2.EndsWith("`n")) { Add-Content -LiteralPath $ak2 -Value '' -Encoding ascii }
  Add-Content -LiteralPath $ak2 -Value $nasPub -Encoding ascii
}
icacls $ak2 /inheritance:r /grant '*S-1-5-18:F' /grant '*S-1-5-32-544:F' | Out-Null
W 'administrators_authorized_keys ok'

# --- sshd service + firewall ---
$svc = Get-Service sshd -ErrorAction SilentlyContinue
if (-not $svc) { throw 'OpenSSH Server is not installed' }
Set-Service sshd -StartupType Automatic
if ($svc.Status -ne 'Running') { Start-Service sshd }
if (-not (Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -DisplayName 'OpenSSH Server (sshd)' -Enabled True -Direction Inbound -Protocol TCP -LocalPort 22 -Action Allow | Out-Null
}
W ('sshd ' + (Get-Service sshd).Status)

# --- reverse tunnel ---
$hostName = $env:COMPUTERNAME
$hash = [System.Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($hostName.ToLower()))
$remotePort = 22200 + ([int]$hash[0] % 100)
$ssh = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
if (-not (Test-Path -LiteralPath $ssh)) { $ssh = 'ssh' }

$runner = Join-Path $dir 'runtime\tunnel\run-tunnel.ps1'
$lines = @(
  '$ErrorActionPreference = ''Continue''',
  ('$ssh = ''' + $ssh + ''''),
  ('$key = ''' + $key + ''''),
  '$known = Join-Path $env:USERPROFILE ''.ssh\dsh_tunnel_known_hosts''',
  'while ($true) {',
  ('  & $ssh -N -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -o "UserKnownHostsFile=$known" -i $key -p 5099 -R "127.0.0.1:' + $remotePort + ':127.0.0.1:22" "dshuser@dsh.example.com"'),
  '  Start-Sleep -Seconds 10',
  '}'
)
Set-Content -LiteralPath $runner -Value $lines -Encoding UTF8
W ('runner written: ' + $runner)

Unregister-ScheduledTask -TaskName 'DSH-Reverse-SSH-Tunnel' -Confirm:$false -ErrorAction SilentlyContinue
$launcher = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $runner + '"'
Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'DSH-Reverse-SSH-Tunnel' -Value $launcher
W 'HKCU Run entry set'

# kill stale ssh tunnels on our port, then start a fresh one outside this process tree
Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match ('127\.0\.0\.1:' + $remotePort + ':') } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $launcher }
W ('tunnel start rc=' + $r.ReturnValue + ' pid=' + $r.ProcessId)

$info = Join-Path $dir 'runtime\tunnel\tunnel-info.json'
[pscustomobject]@{
  hostname = $hostName
  remotePort = $remotePort
  nasHost = 'dsh.example.com'
  nasPort = 5099
  nasUser = 'dshuser'
  launcher = 'HKCU Run: DSH-Reverse-SSH-Tunnel'
  startedAt = (Get-Date).ToString('o')
} | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath $info -Encoding UTF8

Write-Output ('FIX_OK hostname=' + $hostName + ' remotePort=' + $remotePort)
