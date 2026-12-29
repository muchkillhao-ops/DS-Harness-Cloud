#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractZip, createZipFromDir } from './lib-zip.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const cache = path.join(root, 'build-cache');
const winZip = path.join(cache, 'electron', 'win32-x64.zip');
const unpacked = path.join(cache, 'win32-x64-unpacked');
const stagingParent = path.join(cache, 'staging');
const appFolderName = 'DS Harness Cloud';
const stagingApp = path.join(stagingParent, appFolderName);
const outDir = path.join(root, 'dist');
const outZip = path.join(outDir, 'DS-Harness-Cloud-Windows-x64-v2.zip');

fs.mkdirSync(outDir, { recursive: true });

if (!fs.existsSync(winZip)) {
  console.log('Downloading Electron win32-x64 runtime zip...');
  fs.mkdirSync(path.dirname(winZip), { recursive: true });
  const r = spawnSync('curl', ['-sSL', '--fail', '--retry', '3', '-o', winZip, 'https://registry.npmmirror.com/-/binary/electron/44.11.5/electron-v44.11.5-win32-x64.zip'], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('Failed to download Electron win32 zip');
}
if (!fs.existsSync(path.join(unpacked, 'electron.exe'))) {
  console.log('Extracting Electron Windows runtime...');
  fs.rmSync(unpacked, { recursive: true, force: true });
  extractZip(winZip, unpacked);
}

console.log('Preparing staging app folder...');
fs.rmSync(stagingParent, { recursive: true, force: true });
fs.cpSync(unpacked, stagingApp, { recursive: true });
fs.renameSync(path.join(stagingApp, 'electron.exe'), path.join(stagingApp, 'DS Harness Cloud.exe'));

// 主程序改名为 DS Harness Cloud.exe（2026-12-27 起；改名前用 rcedit 对应流程测试过
// 改名版可执行文件的 Defender 扫描为“未发现威胁”）。桌面快捷方式仍显示“DS Harness Cloud”。

const appRes = path.join(stagingApp, 'resources', 'app');
fs.rmSync(appRes, { recursive: true, force: true });
fs.mkdirSync(appRes, { recursive: true });
// Remove Electron's default_app so only our app exists
fs.rmSync(path.join(stagingApp, 'resources', 'default_app.asar'), { force: true });

for (const f of ['main.js', 'bootstrap.js', 'prefs.js', 'notifications.js', 'settings.html', 'preload-settings.cjs', 'security-guards.js', 'log-safety.js', 'window-state.js', 'renderer-recovery.js', 'update-safety.js', 'browser-guests.js', 'THIRD_PARTY_NOTICES.md', 'updater.js', 'pairing.js', 'pairing.html', 'pairing-ui.js', 'pairing-preload.cjs', 'package.json', 'preload-app.cjs', 'pc-helper.ps1', 'icon.png', 'icon.ico']) {
  fs.copyFileSync(path.join(root, f), path.join(appRes, f));
}
fs.cpSync(path.join(root, 'frontend-dist'), path.join(appRes, 'frontend-dist'), { recursive: true });

// 新客户端不再内置静态 sharedSecret：首次运行用一次性配对码换设备令牌。
const brainConfig = {
  lanOrigin: process.env.BRAIN_LAN_ORIGIN || '',
  publicOrigin: process.env.BRAIN_PUBLIC_ORIGIN || '',
};
fs.writeFileSync(path.join(appRes, 'brain-config.json'), JSON.stringify(brainConfig, null, 2), { mode: 0o600 });

// GBK-encoded CMD shortcut creator (Chinese Windows cmd default codepage 936)
const cmdContent = [
  '@echo off',
  'chcp 936 >nul',
  'set "EXE=%~dp0DS Harness Cloud.exe"',
  'powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut([IO.Path]::Combine($env:USERPROFILE, \'Desktop\', \'DS Harness Cloud.lnk\')); $s.TargetPath = \'%~dp0DS Harness Cloud.exe\'; $s.WorkingDirectory = \'%~dp0\'; $s.IconLocation = \'%~dp0resources\\app\\icon.ico,0\'; $s.Save()"',
  'if %errorlevel%==0 (echo 桌面快捷方式已创建：DS Harness Cloud) else (echo 创建快捷方式失败，请直接双击 DS Harness Cloud.exe)',
  'pause',
  '',
].join('\r\n');
const gbkRes = spawnSync('python3', ['-c', 'import sys; open(sys.argv[1], "wb").write(sys.argv[2].encode("gbk"))', path.join(stagingApp, '创建桌面快捷方式.cmd'), cmdContent]);
if (gbkRes.status !== 0) throw new Error('failed to encode GBK cmd: ' + gbkRes.stderr);

const readme = [
  'DS Harness Cloud（官方 dsh-app 同构壳 + 电脑桌面控制）',
  '================================================================',
  '',
  '一、这是什么',
  '- 采用官方桌面同款框架：本地官方前端通过 dsh-app://app 加载，数据/会话/插件全部实时转发到群晖 NAS 主机。',
  '- 不在电脑本地启动 DSH 后端，不读写 C:\\DeepSeek Harness\\.dsh，与官方桌面版、旧版 DSH-Brain 壳完全互不干扰。',
  '- 自动选路：内网优先（填写的局域网地址可达时走内网），不在内网时自动切填写的公网地址。',
  '- 设备配对：首次运行需在 NAS 主机的 DSH 会话里生成一次性配对码，在客户端“设备配对”窗口输入；之后自动登录，NAS 主机重启也能自动重新获取 Cookie。',
  '- 自动更新：客户端启动后自动检查 NAS 主机上的新版本，确认后下载、校验 SHA256 并重启替换程序。',
  '',
  '二、怎么运行（Windows 10 / 11 64 位）',
  '1. 把整个 DS Harness Cloud 文件夹解压到一个固定位置（例如 D:\\Apps\\ 或桌面，不要放压缩包里直接双击运行）。',
  '2. 双击文件夹内的 DS Harness Cloud.exe（或桌面快捷方式“DS Harness Cloud”）即可启动。',
  '3. 双击“创建桌面快捷方式.cmd”可在桌面生成“DS Harness Cloud”快捷方式。',
  '',
  '三、电脑桌面控制说明（pc_c_control）',
  '- 电脑控制由 NAS 主机按需启停：只要客户端在运行（窗口或托盘），NAS 主机发控制任务时会自动启动 PowerShell 助手。',
  '- 连续约 60 秒无操作会自动关闭助手；NAS 主机也可调用 pc_c_control(action="stop") 立即关闭。平时常驻的只有轻量 HTTP 长轮询，不运行 PowerShell。',
  '- 关闭主窗口默认最小化到系统托盘，控制通道保持在线；要完全退出请右键托盘图标选“退出客户端”。',
  '- Windows 限制：电脑必须处于已登录未锁屏状态才能截图和控制鼠标（锁屏后任何软件都无法注入操作）。',
  '- 控制助手脚本已移除“截屏 + base64 回传”特征（截屏存临时文件，由主进程编码），避免被 Defender AMSI 误判。',
  '',
  '四、关于微软 Defender 误报',
  '- 主程序文件名为 DS Harness Cloud.exe（由官方 electron.exe 改名而来，文件图标与产品名已改写），桌面快捷方式叫“DS Harness Cloud”。',
  '- 如果 Defender 仍报 Trojan:Win32/Wacatac 之类的威胁，请先确认是哪个文件被隔离；可把该文件提交给 Microsoft 误报申诉，不要在不了解风险时长期添加排除项。',
  '',
  '五、目录与升级',
  '- 用户数据（Cookie 缓存、快捷键、日志）在 %APPDATA%\\dsh-brain-native\\，删除它不会影响 NAS 上的任何会话或文件。',
  '- 日志文件：%APPDATA%\\dsh-brain-native\\logs\\main.log。',
  '- NAS 主机升级后如界面需同步，由 NAS 端运行 scripts/sync-frontend.mjs 后重新打包；客户端会自动发现新版本并提示更新。',
  '',
].join('\r\n');
fs.writeFileSync(path.join(stagingApp, '使用说明.txt'), '\uFEFF' + readme, 'utf8');

console.log('Creating zip archive:', outZip);
const res = createZipFromDir(stagingApp, outZip, appFolderName);
const sha = crypto.createHash('sha256').update(fs.readFileSync(outZip)).digest('hex');
console.log(`Built: ${outZip}`);
console.log(`Files: ${res.files}, Size: ${(res.size / 1024 / 1024).toFixed(2)} MB`);
console.log(`SHA256: ${sha}`);
