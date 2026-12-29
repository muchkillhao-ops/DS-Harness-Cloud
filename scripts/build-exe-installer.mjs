#!/usr/bin/env node
// Build the offline Windows one-click installer (Inno Setup 6: Chinese wizard UI, per-user install).
// Output: dist/DS-Harness-Cloud-Setup-<version>.exe (+ .sha256.txt).
//
// Installed layout: single flat folder <dest>\ (default %LOCALAPPDATA%\Programs\DS Harness Cloud)
// containing "DS Harness Cloud.exe" (renamed from electron.exe; icon + version info embedded with
// rcedit), resources\app\..., locales\... — no nested second "DS Harness Cloud" folder.
// Desktop / Start-menu shortcuts get AppUserModelID local.ds.harness.cloud.native via the .iss.
//
// The compile runs on a Windows build machine reachable over SSH (DSH_BUILD_SSH_HOST) with Inno Setup 6 portable in
// %LOCALAPPDATA%\InnoSetup6 (auto-installed on first run). Files are transferred over raw
// SSH stdin/stdout streams (helpers psEncoded/uploadFile/downloadFile) instead of scp, because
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
const workDir = path.join(process.env.TMPDIR || '/tmp', `dsh-exe-build-${process.pid}`);
const REMOTE_DIR = path.join(process.env.TEMP || 'C:\\Windows\\Temp', 'dsh-exe-build');
const SSH_TARGET = process.env.DSH_BUILD_SSH_HOST || '';

const ELECTRON_VERSION = '44.11.5';
const ELECTRON_SHA256 = '2938040ee81382bb8a99954425a316fee17f23d55f5be0ef413275f7e793c8af';
const INNO_VERSION = '6.7.4';
const INNO_URL = `https://github.com/jrsoftware/issrc/releases/download/is-${INNO_VERSION.replaceAll('.', '_')}/innosetup-${INNO_VERSION}.exe`;
const RCEDIT_VERSION = '5.0.2';

const APP_FILES = [
  'main.js', 'bootstrap.js', 'prefs.js', 'notifications.js', 'settings.html', 'preload-settings.cjs',
  'security-guards.js', 'log-safety.js', 'window-state.js', 'renderer-recovery.js', 'update-safety.js',
  'browser-guests.js', 'THIRD_PARTY_NOTICES.md', 'updater.js', 'pairing.js', 'pairing.html', 'pairing-ui.js',
  'pairing-preload.cjs', 'package.json', 'preload-app.cjs', 'pc-helper.ps1', 'icon.png', 'icon.ico',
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
  if (!SSH_TARGET) throw new Error('请先设置环境变量 DSH_BUILD_SSH_HOST（例如 user@build-host 或 SSH 别名）');
  const args = ['-o', 'BatchMode=yes', SSH_TARGET, `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${psEncoded(script)}`];
  const r = spawnSync('ssh', args, { input, encoding: binaryOut ? undefined : 'utf8', maxBuffer: 1024 * 1024 * 512, timeout });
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

// Upload a local file to a remote Windows path over raw stdin bytes (no scp).
function uploadFile(localPath, remoteWinPath) {
  ensureXferHelper();
  const script = `& '${REMOTE_NODE}' '${REMOTE_DIR}\\dsh-xfer.cjs' 'up' '${remoteWinPath}'`;
  sshPs(script, { input: fs.readFileSync(localPath), timeout: 900000 });
}

// Download a remote Windows file over raw stdout bytes (no scp).
function downloadFile(remoteWinPath) {
  ensureXferHelper();
  const script = `& '${REMOTE_NODE}' '${REMOTE_DIR}\\dsh-xfer.cjs' 'down' '${remoteWinPath}'`;
  return sshPs(script, { timeout: 900000, binaryOut: true });
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function ensureLocalCaches() {
  fs.mkdirSync(cacheDir, { recursive: true });

  const electronZip = path.join(cacheDir, `electron-v${ELECTRON_VERSION}-win32-x64.zip`);
  if (!fs.existsSync(electronZip) || sha256File(electronZip) !== ELECTRON_SHA256) {
    console.log('Downloading Electron runtime...');
    run('curl', ['-sSL', '--fail', '--retry', '3', '--max-time', '300', '-o', electronZip, `https://registry.npmmirror.com/-/binary/electron/${ELECTRON_VERSION}/electron-v${ELECTRON_VERSION}-win32-x64.zip`]);
  }
  if (sha256File(electronZip) !== ELECTRON_SHA256) throw new Error('Electron runtime SHA256 mismatch');

  const rcedit = path.join(cacheDir, 'rcedit-x64.exe');
  if (!fs.existsSync(rcedit)) {
    console.log('Downloading rcedit...');
    const tgz = path.join(cacheDir, 'rcedit.tgz');
    run('curl', ['-sSL', '--fail', '--max-time', '120', '-o', tgz, `https://registry.npmmirror.com/rcedit/-/rcedit-${RCEDIT_VERSION}.tgz`]);
    run('tar', ['-xzf', tgz, '-C', cacheDir, 'package/bin/rcedit-x64.exe']);
    fs.renameSync(path.join(cacheDir, 'package', 'bin', 'rcedit-x64.exe'), rcedit);
    fs.rmSync(path.join(cacheDir, 'package'), { recursive: true, force: true });
    fs.rmSync(tgz, { force: true });
  }
  // Exec-endpoint runtime cache: Node 24 win-x64, Python 3.12 embeddable, get-pip
  const nodeZip = path.join(cacheDir, 'node-v24.22.3-win-x64.zip');
  if (!fs.existsSync(nodeZip)) {
    console.log('Downloading Node 24 runtime...');
    run('curl', ['-sSL', '--fail', '--max-time', '300', '-o', nodeZip, 'https://nodejs.org/dist/v24.22.3/node-v24.22.3-win-x64.zip']);
  }
  const pyZip = path.join(cacheDir, 'python-3.12.10-embed-amd64.zip');
  if (!fs.existsSync(pyZip)) {
    console.log('Downloading Python 3.12 embeddable...');
    run('curl', ['-sSL', '--fail', '--max-time', '300', '-o', pyZip, 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip']);
  }
  const getPip = path.join(cacheDir, 'get-pip.py');
  if (!fs.existsSync(getPip)) {
    console.log('Downloading get-pip.py...');
    run('curl', ['-sSL', '--fail', '--max-time', '120', '-o', getPip, 'https://bootstrap.pypa.io/get-pip.py']);
  }
  const setupExec = path.join(__dirname, 'installer', 'setup-exec-end.ps1');
  const setupTunnel = path.join(__dirname, 'installer', 'setup-reverse-tunnel.ps1');
  const tunnelKey = null; // 每台设备配对时本地生成独立密钥对，安装包不内置私钥
  return { electronZip, rcedit, nodeZip, pyZip, getPip, setupExec, setupTunnel, tunnelKey };
}

function stagePayload({ electronZip, nodeZip, pyZip, getPip, setupExec, setupTunnel, tunnelKey }) {
  const staging = path.join(workDir, 'staging');
  fs.mkdirSync(staging, { recursive: true });
  // Extract Electron runtime, renaming electron.exe -> "DS Harness Cloud.exe" and dropping default_app.asar.
  const pyFile = path.join(workDir, 'extract-electron.py');
  fs.writeFileSync(pyFile, [
    'import sys, os, zipfile',
    'src, dst = sys.argv[1], sys.argv[2]',
    'with zipfile.ZipFile(src) as z:',
    '    for i in z.infolist():',
    '        if i.is_dir() or i.filename == "resources/default_app.asar":',
    '            continue',
    '        n = "DS Harness Cloud.exe" if i.filename == "electron.exe" else i.filename',
    '        p = os.path.join(dst, *n.split("/"))',
    '        os.makedirs(os.path.dirname(p), exist_ok=True)',
    '        with open(p, "wb") as f:',
    '            f.write(z.read(i.filename))',
  ].join('\n'), 'utf8');
  run('python3', [pyFile, electronZip, staging]);

  const appDest = path.join(staging, 'resources', 'app');
  fs.mkdirSync(appDest, { recursive: true });
  for (const f of APP_FILES) fs.copyFileSync(path.join(root, f), path.join(appDest, f));
  fs.cpSync(path.join(root, 'frontend-dist'), path.join(appDest, 'frontend-dist'), { recursive: true });
  fs.writeFileSync(path.join(appDest, 'brain-config.json'), JSON.stringify({
    lanOrigin: process.env.BRAIN_LAN_ORIGIN || '',
    publicOrigin: process.env.BRAIN_PUBLIC_ORIGIN || '',
  }, null, 2) + '\n', 'utf8');

  // Exec-endpoint runtime: portable Node 24 + Python 3.12 embeddable + pip deps + one-shot UAC setup.
  const runtimeDir = path.join(staging, 'runtime');
  const nodeDir = path.join(runtimeDir, 'node');
  const pyDir = path.join(runtimeDir, 'python');
  fs.mkdirSync(nodeDir, { recursive: true });
  fs.mkdirSync(pyDir, { recursive: true });
  run('python3', ['-c', [
    'import sys, os, zipfile',
    'src, dst = sys.argv[1], sys.argv[2]',
    'with zipfile.ZipFile(src) as z:',
    '    for i in z.infolist():',
    '        if i.is_dir(): continue',
    '        p = i.filename.split("/", 1)',
    '        if len(p) < 2 or p[1].endswith("/"): continue',
    '        t = os.path.join(dst, p[1].replace("/", os.sep))',
    '        os.makedirs(os.path.dirname(t), exist_ok=True)',
    '        with open(t, "wb") as f: f.write(z.read(i.filename))',
  ].join('\n'), nodeZip, nodeDir]);
  run('python3', ['-c', [
    'import sys, os, zipfile',
    'src, dst = sys.argv[1], sys.argv[2]',
    'with zipfile.ZipFile(src) as z:',
    '    for i in z.infolist():',
    '        if i.is_dir(): continue',
    '        t = os.path.join(dst, i.filename.replace("/", os.sep))',
    '        os.makedirs(os.path.dirname(t), exist_ok=True)',
    '        with open(t, "wb") as f: f.write(z.read(i.filename))',
    'pth = os.path.join(dst, "python312._pth")',
    'lines = [s.strip() for s in open(pth, encoding="utf-8") if s.strip() and not s.strip().startswith("#")]',
    'if "Lib\\site-packages" not in lines:',
    '    i = lines.index("python312.zip") if "python312.zip" in lines else 0',
    '    lines.insert(i + 1, "Lib\\site-packages")',
    'if "import site" not in lines: lines.append("import site")',
    'open(pth, "w", encoding="utf-8").close()',
    'with open(pth, "a", encoding="utf-8") as fp: fp.write((chr(13) + chr(10)).join(lines) + chr(13) + chr(10))',
  ].join('\n'), pyZip, pyDir]);
  fs.copyFileSync(getPip, path.join(pyDir, 'get-pip.py'));
  fs.copyFileSync(setupExec, path.join(runtimeDir, 'setup-exec-end.ps1'));
  fs.copyFileSync(setupTunnel, path.join(runtimeDir, 'setup-reverse-tunnel.ps1'));
  // runtime/tunnel 目录留空：私钥由客户端首次配对时本地生成。

  const payloadZip = path.join(workDir, 'payload.zip');
  createZipFromDir(staging, payloadZip, '');
  return payloadZip;
}

function ensureRemoteToolchain() {
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$innoDir = Join-Path $env:LOCALAPPDATA 'InnoSetup6'
$iscc = Join-Path $innoDir 'ISCC.exe'
if (-not (Test-Path -LiteralPath $iscc)) {
  Write-Output 'INSTALL_INNO'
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
Remove-Item -LiteralPath '${REMOTE_DIR}' -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path '${REMOTE_DIR}' | Out-Null
Write-Output ('ISCC=' + $iscc)
`;
  console.log('Checking remote Inno Setup toolchain...');
  const out = sshPs(script, { timeout: 300000 });
  if (!/ISCC=/.test(out)) throw new Error('remote toolchain check failed: ' + out.slice(0, 500));
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const version = pkg.version;
  fs.mkdirSync(distDir, { recursive: true });

  const caches = ensureLocalCaches();
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });

  console.log('Staging flat payload...');
  const payloadZip = stagePayload(caches);

  ensureRemoteToolchain();

  console.log('Uploading payload and scripts to build machine...');
  uploadFile(payloadZip, REMOTE_DIR + '\\payload.zip');
  uploadFile(caches.rcedit, REMOTE_DIR + '\\rcedit-x64.exe');
  uploadFile(path.join(__dirname, 'installer', 'DS-Harness-Cloud.iss'), REMOTE_DIR + '\\DS-Harness-Cloud.iss');

  const runner = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$root = '${REMOTE_DIR}'
$work = Join-Path $root 'work'
$payload = Join-Path $work 'payload'
$out = Join-Path $work 'out'
Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $payload, $out | Out-Null
Expand-Archive -LiteralPath (Join-Path $root 'payload.zip') -DestinationPath $payload -Force
$exe = Join-Path $payload 'DS Harness Cloud.exe'
if (-not (Test-Path -LiteralPath $exe)) { throw 'renamed exe missing after extract' }
& (Join-Path $root 'rcedit-x64.exe') $exe --set-icon (Join-Path $payload 'resources\app\icon.ico') --set-version-string 'ProductName' 'DS Harness Cloud' --set-version-string 'FileDescription' 'DS Harness Cloud'
if ($LASTEXITCODE -ne 0) { throw ('rcedit failed: ' + $LASTEXITCODE) }
$mp = Join-Path $env:ProgramFiles 'Windows Defender\MpCmdRun.exe'
if (Test-Path -LiteralPath $mp) {
  & $mp -Scan -ScanType 3 -File $exe | Out-Null
  if ($LASTEXITCODE -eq 2) { throw 'Windows Defender flagged the renamed exe' }
}
$iscc = Join-Path $env:LOCALAPPDATA 'InnoSetup6\ISCC.exe'
& $iscc "/DAppVersion=${version}" "/DSourceDir=$payload" "/DOutputDir=$out" "/DIconFile=$payload\resources\app\icon.ico" (Join-Path $root 'DS-Harness-Cloud.iss') | Select-Object -Last 6 | ForEach-Object { Write-Output $_ }
if ($LASTEXITCODE -ne 0) { throw ('ISCC failed: ' + $LASTEXITCODE) }
$built = Join-Path $out ('DS-Harness-Cloud-Setup-${version}.exe')
$fi = Get-Item -LiteralPath $built
$sha = (Get-FileHash -LiteralPath $built -Algorithm SHA256).Hash.ToLower()
Write-Output ('RESULT size=' + $fi.Length + ' sha=' + $sha + ' path=' + $built)
`;
  console.log('Compiling installer on build machine (Inno Setup)...');
  const rOut = sshPs(runner, { timeout: 900000 });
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

  // Cleanup remote work dir and uploads (keep toolchain in %LOCALAPPDATA%\InnoSetup6)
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
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
