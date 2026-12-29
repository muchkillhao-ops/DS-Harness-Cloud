param(
  [Parameter(Mandatory=$true)][string]$InstallDir
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$log = Join-Path $env:TEMP 'dsh-reverse-tunnel.log'
function W($m) { Add-Content -LiteralPath $log -Value ("[{0}] {1}" -f (Get-Date).ToString('s'), $m) }
Set-Content -LiteralPath $log -Value ('=== ' + (Get-Date).ToString('s') + ' ===') -Encoding UTF8

$key = Join-Path $InstallDir 'runtime\tunnel\id_ed25519_dsh_tunnel'
$ssh = "$env:WINDIR\System32\OpenSSH\ssh.exe"
if (-not (Test-Path -LiteralPath $ssh)) { $ssh = 'ssh' }
if (-not (Test-Path -LiteralPath $key)) { throw "tunnel key missing: $key" }
icacls $key /inheritance:r /grant "$($env:USERDOMAIN)\$($env:USERNAME):F" | Out-Null

$hostName = $env:COMPUTERNAME
# Stable port per computer: hash of hostname -> 22200..22299 (avoid collisions)
$hash = [System.Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($hostName.ToLower()))
$remotePort = 22200 + ([int]$hash[0] % 100)
$nasHost = ''
$nasPort = 22
$nasUser = ''

# 1) 生成循环重连的隧道脚本（计划任务需要管理员，这里改用 HKCU 登录启动项，无需提权）
$remotePortMarker = '127\.0\.0\.1:' + $remotePort + ':127\.0\.0\.1:22'
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match 'run-tunnel\.ps1' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match $remotePortMarker } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

$runner = Join-Path $InstallDir 'runtime\tunnel\run-tunnel.ps1'
$lines = @(
  '$ErrorActionPreference = ''Continue''',
  ('$ssh = ''' + $ssh + ''''),
  ('$key = ''' + $key + ''''),
  '$known = Join-Path $env:USERPROFILE ''.ssh\dsh_tunnel_known_hosts''',
  'while ($true) {',
  ('  & $ssh -N -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15 -o TCPKeepAlive=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes -o "UserKnownHostsFile=$known" -i $key -p ' + $nasPort + ' -R "127.0.0.1:' + $remotePort + ':127.0.0.1:22" "' + $nasUser + '@' + $nasHost + '"'),
  '  Start-Sleep -Seconds 10',
  '}'
)
Set-Content -LiteralPath $runner -Value $lines -Encoding UTF8
W ('runner written: ' + $runner)

# 2) 当前用户登录启动项（无需管理员权限，登录后自动建立隧道）
$launcher = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $runner + '"'
Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'DSH-Reverse-SSH-Tunnel' -Value $launcher
W 'HKCU Run entry set'

# 3) 立刻启动一次（WMI 启动，不挂在安装进程/SSH 会话树下）
Unregister-ScheduledTask -TaskName 'DSH-Reverse-SSH-Tunnel' -Confirm:$false -ErrorAction SilentlyContinue
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $launcher }
W ('tunnel start rc=' + $r.ReturnValue + ' pid=' + $r.ProcessId)

$info = Join-Path $InstallDir 'runtime\tunnel\tunnel-info.json'
[pscustomobject]@{
  hostname = $hostName
  nasHost = $nasHost
  nasPort = $nasPort
  nasUser = $nasUser
  remotePort = $remotePort
  launcher = 'HKCU Run: DSH-Reverse-SSH-Tunnel'
  startedAt = (Get-Date).ToString('o')
} | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath $info -Encoding UTF8

Write-Output "TUNNEL_OK remotePort=$remotePort"
