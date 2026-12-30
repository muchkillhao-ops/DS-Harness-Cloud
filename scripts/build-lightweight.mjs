#!/usr/bin/env node
// Build the lightweight Windows package for DSH Brain Native v2.
// The package ships only app/ + setup.ps1; setup.ps1 downloads the official
// Electron 44.11.5 runtime, verifies its SHA256, and assembles on the target PC.
// setup.ps1 installs in place (extract Electron into the chosen folder, then renames
// electron.exe to "DS Harness Cloud.exe"). The offline .exe installer is built by
// scripts/build-exe-installer.mjs (Inno Setup, renames + embeds icon via rcedit).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createZipFromDir } from './lib-zip.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'dist');
const outZip = path.join(outDir, 'DS-Harness-Cloud-v2.zip');
const staging = path.join('/tmp', `dsh-lightweight-${process.pid}`);

fs.mkdirSync(outDir, { recursive: true });

try {
  const appDir = path.join(staging, 'app');
  fs.mkdirSync(appDir, { recursive: true });

  for (const f of ['main.js', 'bootstrap.js', 'prefs.js', 'notifications.js', 'settings.html', 'preload-settings.cjs', 'security-guards.js', 'log-safety.js', 'window-state.js', 'renderer-recovery.js', 'update-safety.js', 'tunnel.js', 'browser-guests.js', 'THIRD_PARTY_NOTICES.md', 'updater.js', 'pairing.js', 'pairing.html', 'pairing-ui.js', 'pairing-preload.cjs', 'package.json', 'preload-app.cjs', 'preload-downloads.cjs', 'downloads.html', 'pc-helper.ps1', 'icon.png', 'icon.ico', 'update-source.json']) {
    fs.copyFileSync(path.join(root, f), path.join(appDir, f));
  }
  fs.cpSync(path.join(root, 'frontend-dist'), path.join(appDir, 'frontend-dist'), { recursive: true });

  // 执行端脚本 + 隧道密钥随更新包下发：客户端安装更新时同步进安装目录 runtime/。
  const runtimeDst = path.join(staging, 'runtime');
  fs.mkdirSync(path.join(runtimeDst, 'tunnel'), { recursive: true });
  for (const f of ['setup-exec-end.ps1', 'setup-reverse-tunnel.ps1']) {
    fs.copyFileSync(path.join(__dirname, 'installer', f), path.join(runtimeDst, f));
  }
  // 每台设备首次配对时在用户目录本地生成独立隧道密钥对，安装包不再内置任何私钥。

  // 通用版：不内置任何 NAS 地址或 sharedSecret；地址由用户在首次配对/设置里填写，
  // 保存在各自电脑的用户目录 brain-config.json。构建时如需预置自家地址，用环境变量显式指定。
  const brainConfig = {};
  if (process.env.BRAIN_LAN_ORIGIN) brainConfig.lanOrigin = process.env.BRAIN_LAN_ORIGIN;
  if (process.env.BRAIN_PUBLIC_ORIGIN) brainConfig.publicOrigin = process.env.BRAIN_PUBLIC_ORIGIN;
  if (process.env.BRAIN_SHARED_SECRET) brainConfig.sharedSecret = process.env.BRAIN_SHARED_SECRET;
  fs.writeFileSync(path.join(appDir, 'brain-config.json'), JSON.stringify(brainConfig, null, 2) + '\n', 'utf8');

  const setup = fs.readFileSync(path.join(__dirname, 'lightweight-setup.ps1'), 'utf8');
  fs.writeFileSync(path.join(staging, 'setup.ps1'), '\uFEFF' + setup, 'utf8');

  const readme = fs.readFileSync(path.join(__dirname, 'lightweight-readme.txt'), 'utf8');
  fs.writeFileSync(path.join(staging, '使用说明.txt'), '\uFEFF' + readme, 'utf8');

  const cmdContent = [
    '@echo off',
    'chcp 936 >nul',
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1"',
    'pause',
    '',
  ].join('\r\n');
  const gbkRes = spawnSync('python3', ['-c', 'import sys; open(sys.argv[1], "wb").write(sys.argv[2].encode("gbk"))', path.join(staging, '一键安装并启动.cmd'), cmdContent]);
  if (gbkRes.status !== 0) throw new Error('failed to encode GBK cmd: ' + gbkRes.stderr);

  console.log('Creating zip archive:', outZip);
  const res = createZipFromDir(staging, outZip, '');
  const sha = crypto.createHash('sha256').update(fs.readFileSync(outZip)).digest('hex');
  fs.writeFileSync(outZip + '.sha256.txt', `${sha}  ${path.basename(outZip)}\n`, 'utf8');

  // NAS 插件 /__brain_shell__/update/manifest 读取这份清单；客户端据此检查更新。
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const latest = {
    version: pkg.version,
    file: path.basename(outZip),
    sha256: sha,
    size: fs.statSync(outZip).size,
    notes: process.env.DSH_CLOUD_UPDATE_NOTES || '',
    builtAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(outDir, 'latest.json'), JSON.stringify(latest, null, 2) + '\n', 'utf8');

  console.log(`Built: ${outZip}`);
  console.log(`Files: ${res.files}, Size: ${(res.size / 1024).toFixed(1)} KB`);
  console.log(`SHA256: ${sha}`);
  console.log(`Latest manifest: ${path.join(outDir, 'latest.json')} (v${latest.version})`);
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
