#!/usr/bin/env node
// Build the offline Windows one-click installer (Inno Setup 6: Chinese wizard UI, per-user install).
// Output: dist/DS-Harness-Cloud-Setup-<version>.exe (+ .sha256.txt).
//
// CPU-heavy work (runtime downloads, zip extract, payload staging, icon patch, ISCC compile)
// runs entirely on the Windows build machine (DSH_BUILD_SSH_HOST). DSH NAS only packs the ~3MB app source
// and receives the finished installer over a raw SSH stream.
// Files are transferred over raw SSH stdin/stdout streams (helpers psEncoded/uploadFile/downloadFile);
// Windows OpenSSH scp was observed to truncate large files at exactly 204800 bytes (200 KB).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createZipFromDir } from './lib-zip.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const distDir = path.join(root, 'dist');
const cacheDir = path.join(process.env.TMPDIR || '/tmp', 'dsh-exe-build-cache');
const srcZipPath = path.join(cacheDir, 'app-src.zip');
const REMOTE_DIR = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'dsh-exe-build');
const SSH_TARGET = process.env.DSH_BUILD_SSH_HOST || '';

const ELECTRON_VERSION = '44.11.5';
const ELECTRON_SHA256 = '2938040ee81382bb8a99954425a316fee17f23d55f5be0ef413275f7e793c8af';
const INNO_VERSION = '6.7.4';
const INNO_URL = `https://github.com/jrsoftware/issrc/releases/download/is-${INNO_VERSION.replaceAll('.', '_')}/innosetup-${INNO_VERSION}.exe`;

const APP_FILES = [
  'main.js', 'bootstrap.js', 'prefs.js', 'notifications.js', 'settings.html', 'preload-settings.cjs',
  'security-guards.js', 'log-safety.js', 'window-state.js', 'renderer-recovery.js', 'update-safety.js',
  'browser-guests.js', 'THIRD_PARTY_NOTICES.md', 'updater.js', 'pairing.js', 'pairing.html', 'pairing-ui.js',
  'pairing-preload.cjs', 'preload-downloads.cjs', 'downloads.html', 'package.json', 'preload-app.cjs', 'pc-helper.ps1', 'icon.png', 'icon.ico', 'update-source.json',
];

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1024 * 1024 * 64, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${r.status}):\n${r.stderr || ''}${r.stdout || ''}`);
  return r.stdout;
}

function psEncoded(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function sshPs(script, { input, timeout = 600000, binaryOut = false } = {}) {
  if (!SSH_TARGET) throw new Error('请先设置环境变量 DSH_BUILD_SSH_HOST（例如 SSH 别名或 user@host）');
  const args = ['-o', 'BatchMode=yes', SSH_TARGET, `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${psEncoded(script)}`];
  const r = spawnSync('ssh', args, { input, encoding: binaryOut ? undefined : 'utf8', maxBuffer: 1024 * 1024 * 512, timeout });
  if (!binaryOut && r.stderr && r.status !== 0) r.stdout = (r.stdout || '') + '\n[STDERR] ' + r.stderr;
  if (r.status !== 0) {
    const err = binaryOut ? String(r.stderr || '') : `${r.stderr || ''}\n${r.stdout || ''}`;
    throw new Error(`remote powershell failed (${r.status}): ${err.slice(0, 2000)}`);
  }
  return r.stdout;
}

// Raw binary transfer uses a tiny Node helper on the Windows side: PowerShell's own
// [Console]::OpenStandardInput() blocks when ssh pipes stdin (-EncodedCommand), while
// Node reading fd 0 / writing fd 1 works. scp (SFTP) is avoided: it truncates at 204800 bytes.
const REMOTE_NODE = 'C:\\Program Files\\nodejs-dsh24\\node.exe';
const XFER_JS = "const fs=require('fs');const m=process.argv[2],p=process.argv[3];if(m==='up'){fs.writeFileSync(p,fs.readFileSync(0));}else{fs.writeFileSync(1,fs.readFileSync(p));}";
let xferHelperReady = false;

function ensureXferHelper() {
  if (xferHelperReady) return;
  const b64 = Buffer.from(XFER_JS, 'utf8').toString('base64');
  const script = `$p = '${REMOTE_DIR}\\dsh-xfer.cjs'; [IO.File]::WriteAllText($p, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')))`;
  sshPs(script, { timeout: 60000 });
  xferHelperReady = true;
}

function uploadFile(localPath, remoteWinPath) {
  ensureXferHelper();
  const script = `& '${REMOTE_NODE}' '${REMOTE_DIR}\\dsh-xfer.cjs' 'up' '${remoteWinPath}'`;
  sshPs(script, { input: fs.readFileSync(localPath), timeout: 900000 });
}

function downloadFile(remoteWinPath) {
  ensureXferHelper();
  const script = `& '${REMOTE_NODE}' '${REMOTE_DIR}\\dsh-xfer.cjs' 'down' '${remoteWinPath}'`;
  return sshPs(script, { timeout: 900000, binaryOut: true });
}

function packAppSource() {
  fs.mkdirSync(cacheDir, { recursive: true });
  const staging = path.join(cacheDir, 'app-src');
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  for (const f of APP_FILES) fs.copyFileSync(path.join(root, f), path.join(staging, f));
  fs.cpSync(path.join(root, 'frontend-dist'), path.join(staging, 'frontend-dist'), { recursive: true });
  fs.writeFileSync(path.join(staging, 'brain-config.json'), JSON.stringify({
    lanOrigin: process.env.BRAIN_LAN_ORIGIN || '',
    publicOrigin: process.env.BRAIN_PUBLIC_ORIGIN || '',
  }, null, 2) + '\n', 'utf8');
  createZipFromDir(staging, srcZipPath, '');
  fs.rmSync(staging, { recursive: true, force: true });
  return srcZipPath;
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const version = pkg.version;
  fs.mkdirSync(distDir, { recursive: true });

  console.log('Packing app source (~3MB) on DSH NAS...');
  const appSrcZip = packAppSource();
  console.log(`App source: ${fs.statSync(appSrcZip).size} bytes`);

  const rceditCache = path.join(cacheDir, 'rcedit-x64.exe');
  if (!fs.existsSync(rceditCache)) {
    console.log('Downloading rcedit...');
    const tgz = path.join(cacheDir, 'rcedit.tgz');
    run('curl', ['-sSL', '--fail', '--max-time', '120', '-o', tgz, 'https://registry.npmmirror.com/rcedit/-/rcedit-5.0.2.tgz']);
    run('tar', ['-xzf', tgz, '-C', cacheDir, 'package/bin/rcedit-x64.exe']);
    fs.renameSync(path.join(cacheDir, 'package', 'bin', 'rcedit-x64.exe'), rceditCache);
    fs.rmSync(path.join(cacheDir, 'package'), { recursive: true, force: true });
    fs.rmSync(tgz, { force: true });
  }
  console.log('Preparing build directory on the build machine...');
  sshPs(`Remove-Item -LiteralPath '${REMOTE_DIR}' -Recurse -Force -ErrorAction SilentlyContinue; New-Item -ItemType Directory -Force -Path '${REMOTE_DIR}' | Out-Null`, { timeout: 120000 });

  console.log('Uploading app source, installer script and tools to the build machine...');
  uploadFile(appSrcZip, REMOTE_DIR + '\\app-src.zip');
  uploadFile(path.join(__dirname, 'installer', 'DS-Harness-Cloud.iss'), REMOTE_DIR + '\\DS-Harness-Cloud.iss');
  uploadFile(path.join(__dirname, 'installer', 'setup-exec-end.ps1'), REMOTE_DIR + '\\setup-exec-end.ps1');
  uploadFile(path.join(__dirname, 'installer', 'setup-reverse-tunnel.ps1'), REMOTE_DIR + '\\setup-reverse-tunnel.ps1');

  const runner = String.raw`
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$buildLog = '${REMOTE_DIR}\\build-run.log'
try {
$root = '${REMOTE_DIR}'
$cache = Join-Path $env:LOCALAPPDATA 'dsh-exe-build-cache'
New-Item -ItemType Directory -Force -Path $cache | Out-Null
$work = Join-Path $root 'work'
$payload = Join-Path $work 'payload'
$out = Join-Path $work 'out'
Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $payload, $out | Out-Null

function Get-Cached($name, $url, $sha) {
  $p = Join-Path $cache $name
  if (-not (Test-Path -LiteralPath $p) -or ($sha -and ((Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLower() -ne $sha))) {
    Write-Host ('Downloading ' + $name)
    & curl.exe -sSL --fail --retry 3 --max-time 600 -o $p $url
    if ($LASTEXITCODE -ne 0) { throw ('Download failed: ' + $url) }
  }
  if ($sha -and ((Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLower() -ne $sha)) { throw ('SHA256 mismatch: ' + $name) }
  return $p
}

$electronZip = Get-Cached 'electron-v${ELECTRON_VERSION}-win32-x64.zip' 'https://registry.npmmirror.com/-/binary/electron/${ELECTRON_VERSION}/electron-v${ELECTRON_VERSION}-win32-x64.zip' '${ELECTRON_SHA256}'
$nodeZip = Get-Cached 'node-v24.22.3-win-x64.zip' 'https://nodejs.org/dist/v24.22.3/node-v24.22.3-win-x64.zip' $null
$pyZip = Get-Cached 'python-3.12.10-embed-amd64.zip' 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip' $null
$getPip = Get-Cached 'get-pip.py' 'https://bootstrap.pypa.io/get-pip.py' $null

# 解压 Electron，electron.exe -> "DS Harness Cloud.exe"，去掉默认 asar
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::ExtractToDirectory($electronZip, $payload)
Remove-Item -LiteralPath (Join-Path $payload 'resources\\default_app.asar') -Force -ErrorAction SilentlyContinue
Move-Item -LiteralPath (Join-Path $payload 'electron.exe') -Destination (Join-Path $payload 'DS Harness Cloud.exe') -Force

# 解压 ~3MB 应用源码
Expand-Archive -LiteralPath (Join-Path $root 'app-src.zip') -DestinationPath (Join-Path $payload 'resources\\app') -Force

# runtime/node 与 runtime/python
$nodeDir = Join-Path $payload 'runtime\\node'
$pyDir = Join-Path $payload 'runtime\\python'
New-Item -ItemType Directory -Force -Path $nodeDir, $pyDir | Out-Null
Add-Type -AssemblyName System.IO.Compression.FileSystem
$z1=[IO.Compression.ZipFile]::OpenRead($nodeZip)
foreach($e in $z1.Entries){
  if($e.FullName -match '/$'){ continue }
  $rel=$e.FullName -replace '^[^/]+/','' -replace '/','\\'
  if(-not $rel){ continue }
  $t=Join-Path $nodeDir $rel
  New-Item -ItemType Directory -Force -Path (Split-Path $t) | Out-Null
  $s=$e.Open(); $f=[IO.File]::Create($t); $s.CopyTo($f); $f.Dispose(); $s.Dispose()
}
$z1.Dispose()
$z2=[IO.Compression.ZipFile]::OpenRead($pyZip)
foreach($e in $z2.Entries){
  if($e.FullName -match '/$'){ continue }
  $t=Join-Path $pyDir ($e.FullName -replace '/','\\')
  New-Item -ItemType Directory -Force -Path (Split-Path $t) | Out-Null
  $s=$e.Open(); $f=[IO.File]::Create($t); $s.CopyTo($f); $f.Dispose(); $s.Dispose()
}
$z2.Dispose()
Copy-Item -LiteralPath $getPip -Destination (Join-Path $pyDir 'get-pip.py') -Force
$pth = Join-Path $pyDir 'python312._pth'
$lines = [IO.File]::ReadAllLines($pth) | Where-Object { $_.Trim() -and -not $_.Trim().StartsWith('#') }
$lines = @($lines | ForEach-Object { $_.Trim() })
if('Lib\\site-packages' -notin $lines){
  $idx=[Array]::IndexOf($lines,'python312.zip'); if($idx -lt 0){$idx=0}
  $lines=@($lines[0..$idx] + 'Lib\\site-packages' + $lines[($idx+1)..($lines.Length-1)])
}
if('import site' -notin $lines){ $lines += 'import site' }
$nl = [string][char]13 + [string][char]10; [IO.File]::WriteAllText($pth, (($lines -join $nl) + $nl), [Text.Encoding]::ASCII)

Copy-Item -LiteralPath (Join-Path $root 'setup-exec-end.ps1') -Destination (Join-Path $payload 'runtime\\setup-exec-end.ps1') -Force
Copy-Item -LiteralPath (Join-Path $root 'setup-reverse-tunnel.ps1') -Destination (Join-Path $payload 'runtime\\setup-reverse-tunnel.ps1') -Force
New-Item -ItemType Directory -Force -Path (Join-Path $payload 'runtime\\tunnel') | Out-Null

# Defender 扫描 + 图标写入（#14 RT_GROUP_ICON 与 #3 RT_ICON 分别写入）
$exe = Join-Path $payload 'DS Harness Cloud.exe'
if (-not (Test-Path -LiteralPath $exe)) { throw 'renamed exe missing' }
$mp = Join-Path $env:ProgramFiles 'Windows Defender\\MpCmdRun.exe'
if (Test-Path -LiteralPath $mp) {
  & $mp -Scan -ScanType 3 -File $exe | Out-Null
  if ($LASTEXITCODE -eq 2) { throw 'Windows Defender flagged the renamed exe' }
}
$icoPath = Join-Path $payload 'resources\\app\\icon.ico'
# 用整数资源类型 RT_GROUP_ICON(14) / RT_ICON(3) + 语言 0 写入定稿图标；
# 字符串 '#14'/'#3' 会被当成字符串类型名而非整数类型，Windows 不会显示。
$resCode = @'
using System;
using System.Runtime.InteropServices;
public class DshIconRes {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern IntPtr BeginUpdateResource(string p, bool del);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool UpdateResource(IntPtr h, IntPtr type, IntPtr name, ushort lang, byte[] data, uint size);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool EndUpdateResource(IntPtr h, bool discard);
  [DllImport("shell32.dll", CharSet=CharSet.Unicode)]
  public static extern IntPtr ExtractIcon(IntPtr h, string p, int n);
}
'@
Add-Type -TypeDefinition $resCode
$ib = [IO.File]::ReadAllBytes($icoPath)
$cnt = [BitConverter]::ToUInt16($ib, 4)
$grp = New-Object byte[] (6 + 14 * $cnt)
[Array]::Copy($ib, 0, $grp, 0, 6)
$imgs = @()
for ($i = 0; $i -lt $cnt; $i++) {
  $p = 6 + $i * 16
  $q = 6 + $i * 14
  [Array]::Copy($ib, $p, $grp, $q, 12)
  $sz = [int][BitConverter]::ToUInt32($ib, $p + 8)
  $off = [int][BitConverter]::ToUInt32($ib, $p + 12)
  $d = New-Object byte[] $sz
  [Array]::Copy($ib, $off, $d, 0, $sz)
  $imgs += ,$d
  $idBytes = [BitConverter]::GetBytes([uint16]($i + 1))
  [Array]::Copy($idBytes, 0, $grp, $q + 12, 2)
}
$h = [DshIconRes]::BeginUpdateResource($exe, $false)
if ($h -eq [IntPtr]::Zero) { throw ('BeginUpdateResource failed: ' + [Runtime.InteropServices.Marshal]::GetLastWin32Error()) }
if (-not [DshIconRes]::UpdateResource($h, [IntPtr]14, [IntPtr]1, 0, $grp, [uint32]$grp.Length)) {
  [DshIconRes]::EndUpdateResource($h, $true) | Out-Null
  throw ('UpdateResource RT_GROUP_ICON failed: ' + [Runtime.InteropServices.Marshal]::GetLastWin32Error())
}
for ($i = 0; $i -lt $cnt; $i++) {
  $d = $imgs[$i]
  if (-not [DshIconRes]::UpdateResource($h, [IntPtr]3, [IntPtr]($i + 1), 0, $d, [uint32]$d.Length)) {
    [DshIconRes]::EndUpdateResource($h, $true) | Out-Null
    throw ('UpdateResource RT_ICON #' + ($i + 1) + ' failed: ' + [Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
}
if (-not [DshIconRes]::EndUpdateResource($h, $false)) { throw ('EndUpdateResource failed: ' + [Runtime.InteropServices.Marshal]::GetLastWin32Error()) }
$hIcon = [DshIconRes]::ExtractIcon([IntPtr]::Zero, $exe, 0)
Write-Output ('EXE_ICON_HANDLE=' + $hIcon.ToInt64())
if ($hIcon -eq [IntPtr]::Zero) { throw 'ExtractIcon failed: exe icon invalid' }
Add-Type -AssemblyName System.Drawing
$icCheck = [System.Drawing.Icon]::FromHandle($hIcon)
$icCheck.Dispose()
Write-Output 'ICON_UPDATED_OK'

# Inno Setup 工具链
$innoDir = Join-Path $env:LOCALAPPDATA 'InnoSetup6'
$iscc = Join-Path $innoDir 'ISCC.exe'
if (-not (Test-Path -LiteralPath $iscc)) {
  $setup = Join-Path $env:TEMP 'innosetup-${INNO_VERSION}.exe'
  & curl.exe -sSL --fail --retry 2 --max-time 180 -o $setup '${INNO_URL}'
  if ($LASTEXITCODE -ne 0) { throw 'Inno Setup download failed' }
  $p = Start-Process -FilePath $setup -ArgumentList @('/VERYSILENT','/PORTABLE=1','/NORESTART','/SUPPRESSMSGBOXES',('/DIR=' + $innoDir)) -Wait -PassThru
  Remove-Item -LiteralPath $setup -Force -ErrorAction SilentlyContinue
  if ($p.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $iscc)) { throw ('Inno Setup portable install failed: ' + $p.ExitCode) }
}
$isl = Join-Path $innoDir 'Languages\\ChineseSimplified.isl'
if (-not (Test-Path -LiteralPath $isl)) {
  & curl.exe -sSL --fail --max-time 60 -o $isl 'https://raw.githubusercontent.com/jrsoftware/issrc/refs/heads/main/Files/Languages/ChineseSimplified.isl'
  if ($LASTEXITCODE -ne 0) { throw 'ChineseSimplified.isl download failed' }
}
& $iscc "/DAppVersion=${version}" "/DSourceDir=$payload" "/DOutputDir=$out" "/DIconFile=$payload\\resources\\app\\icon.ico" (Join-Path $root 'DS-Harness-Cloud.iss') | Select-Object -Last 6 | ForEach-Object { Write-Output $_ }
if ($LASTEXITCODE -ne 0) { throw ('ISCC failed: ' + $LASTEXITCODE) }
$built = Join-Path $out ('DS-Harness-Cloud-Setup-${version}.exe')
$fi = Get-Item -LiteralPath $built
$sha = (Get-FileHash -LiteralPath $built -Algorithm SHA256).Hash.ToLower()
Write-Output ('RESULT size=' + $fi.Length + ' sha=' + $sha + ' path=' + $built)
} catch {
  [IO.File]::WriteAllText($buildLog, ('ERROR: ' + $_.Exception.ToString()))
  throw
}
`;
  console.log('Building installer entirely on the build machine...');
  let rOut = '';
  try { rOut = sshPs(runner, { timeout: 1800000 }); }
  catch (e) {
    const clean = String(e.message || '').replace(/<Objs[\s\S]*?<\/Objs>/g, '').replace(/#< CLIXML\r?\n?/g, '');
    try { fs.writeFileSync('/tmp/dsh-exe-build-error.log', clean); } catch {}
    throw new Error('EXE build failed: ' + clean.slice(-2500));
  }
  const m = /RESULT size=(\d+) sha=([0-9a-f]{64}) path=(.+)\r?$/m.exec(rOut);
  if (!m) throw new Error('compile output missing RESULT line:\n' + rOut.slice(-2000));
  const [, sizeStr, sha, remotePath] = m;
  console.log(`Built on Windows: ${sizeStr} bytes, sha256=${sha}`);

  console.log('Downloading installer over raw SSH stream...');
  const buf = downloadFile(remotePath.trim());
  if (String(buf.length) !== sizeStr) throw new Error(`size mismatch: downloaded ${buf.length}, expected ${sizeStr}`);
  const localHash = crypto.createHash('sha256').update(buf).digest('hex');
  if (localHash !== sha) throw new Error(`sha mismatch: downloaded ${localHash}, expected ${sha}`);

  const outFile = path.join(distDir, `DS-Harness-Cloud-Setup-${version}.exe`);
  fs.writeFileSync(outFile, buf);
  fs.writeFileSync(outFile + '.sha256.txt', `${sha}  ${path.basename(outFile)}\n`, 'utf8');
  console.log(`Installer written: ${outFile} (${buf.length} bytes)`);

  try {
    sshPs(`Remove-Item -LiteralPath '${REMOTE_DIR}' -Recurse -Force -ErrorAction SilentlyContinue`, { timeout: 60000 });
  } catch { /* cleanup best effort */ }
  return outFile;
}

try {
  const out = main();
  console.log('DONE:', out);
} catch (e) {
  console.error('BUILD FAILED:', e.message);
  process.exitCode = 1;
}
