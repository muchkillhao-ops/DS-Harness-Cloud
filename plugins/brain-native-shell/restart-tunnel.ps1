# Restart the DSH reverse SSH tunnel for port 22 on a laptop (hidden, no admin needed).
# - kills old run-tunnel loops and their ssh children for THIS port only
# - writes a self-cleaning runner (keepalive tuned)
# - registers HKCU Run and starts via WMI (survives parent exit / Electron Job)
$ErrorActionPreference = 'Continue'
$log = Join-Path $env:TEMP 'dsh-tunnel-restart.log'
function W($m) { Add-Content -LiteralPath $log -Value ("[{0}] {1}" -f (Get-Date).ToString('s'), $m) }
Set-Content -LiteralPath $log -Value ('=== restart ' + (Get-Date).ToString('s') + ' ===') -Encoding UTF8

$dir = Join-Path $env:LOCALAPPDATA 'Programs\DS Harness Cloud'
if (-not $env:DSH_INSTALL_DIR_OVERRIDE) { } else { $dir = $env:DSH_INSTALL_DIR_OVERRIDE }
$key = Join-Path $dir 'runtime\tunnel\id_ed25519_dsh_tunnel'
$ssh = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
if (-not (Test-Path -LiteralPath $ssh)) { $ssh = 'ssh' }
if (-not (Test-Path -LiteralPath $key)) { Write-Output "KEY_MISSING $key"; exit 2 }
icacls $key /inheritance:r /grant "$($env:USERDOMAIN)\$($env:USERNAME):F" | Out-Null

$hostName = $env:COMPUTERNAME
$hash = [System.Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($hostName.ToLower()))
$remotePort = 22200 + ([int]$hash[0] % 100)

# 1) stop stale loops / stale ssh for this forward port (leave other tunnels alone)
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match 'run-tunnel\.ps1' -and $_.ProcessId -ne $PID } |
  ForEach-Object { W ('kill old loop ' + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match ('127\.0\.0\.1:' + $remotePort + ':127\.0\.0\.1:22') } |
  ForEach-Object { W ('kill old ssh ' + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1

# 2) runner
$runner = Join-Path $dir 'runtime\tunnel\run-tunnel.ps1'
$lines = @(
  '$ErrorActionPreference = ''Continue''',
  ('$ssh = ''' + $ssh + ''''),
  ('$key = ''' + $key + ''''),
  '$known = Join-Path $env:USERPROFILE ''.ssh\dsh_tunnel_known_hosts''',
  'while ($true) {',
  ('  & $ssh -N -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -o TCPKeepAlive=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -o "UserKnownHostsFile=$known" -i $key -p 5099 -R "127.0.0.1:' + $remotePort + ':127.0.0.1:22" "dshuser@dsh.example.com"'),
  '  Start-Sleep -Seconds 10',
  '}'
)
Set-Content -LiteralPath $runner -Value $lines -Encoding UTF8
W ('runner updated: ' + $runner)

# 3) HKCU Run
$launcher = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $runner + '"'
Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'DSH-Reverse-SSH-Tunnel' -Value $launcher
W 'HKCU Run set'

# 4) start now via WMI
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $launcher }
W ('wmi start rc=' + $r.ReturnValue + ' pid=' + $r.ProcessId)
Write-Output ('RESTART_OK hostname=' + $hostName + ' remotePort=' + $remotePort + ' rc=' + $r.ReturnValue)
