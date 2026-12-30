'use strict';
// 客户端自动更新（不顶层 require electron，便于 Node 单测；Electron 对话框等由 init context 注入）：
// 1. 状态机（idle/checking/current/available/downloading/preparing/ready/installing/error），与页面/托盘共享一份快照；
// 2. 从 NAS 主机读取清单（version/url/sha256），流式下载带进度与 SHA256 校验，解压暂存；
// 3. 自动更新开关开启时后台静默下载暂存，安装仍需用户确认（设置页按钮或系统通知提示），不弹无人值守模态框；
// 4. 安装时原子换目录：先备份当前目录到 app.dsh-backup，再换入新目录并写 pending 标记；
//    新目录连续启动未通过健康检查（或多次启动即崩）时自动回滚旧目录。

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { atomicReplaceApp, rollbackFromBackup, decidePendingAction, backupPathFor, atomicWriteJson, readJson } = require('./update-safety.js');

const CHECK_DELAY_MS = 20 * 1000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_PENDING_ATTEMPTS = 2;

let ctx = null;
let operation = null; // 当前进行中的检查/下载 Promise，防并发
let timerInterval = null;
let timerFirst = null;
let controller = null;
let stopping = false;
let staged = null; // { appDir, version, zipPath }
let healthyDone = false;
let state = { phase: 'idle', installable: false };

function init(context) {
  ctx = context;
  healthyDone = false;
  staged = null;
  operation = null;
  controller = null;
  stopping = false;
  state = { phase: 'idle', installable: computeInstallable().installable };
}

function log(...args) {
  try { ctx && ctx.log && ctx.log('[updater]', ...args); } catch {}
}

function computeInstallable() {
  if (!ctx) return { installable: false };
  let target = '';
  try { target = ctx.getAppPath(); } catch {}
  if (!target) return { installable: false };
  const installed = Boolean(ctx.isPackaged && ctx.isPackaged()) || /resources[\\/]app[\\/]?$/i.test(target);
  const allow = installed || process.env.DSH_CLOUD_ALLOW_UPDATE === '1';
  return { installable: allow, target, development: !allow };
}

function pendingFile() { return path.join(ctx.userDataDir, 'updates', 'pending.json'); }
function metaFile() { return path.join(ctx.userDataDir, 'updates', 'meta.json'); }

/**
 * 更新包顺带执行端脚本与隧道密钥：把 extract/runtime 同步进安装目录的 runtime。
 * 只做覆盖写入（不删文件），返回是否真有变化；轻量安装（没有 runtime 目录）直接跳过。
 */
function syncRuntimePayload(targetAppDir) {
  if (!staged) return false;
  const installDir = path.dirname(path.dirname(targetAppDir)); // <install>/resources/app -> <install>
  const srcRoot = path.join(path.dirname(staged.appDir), 'runtime');
  const dstRoot = path.join(installDir, 'runtime');
  if (!fs.existsSync(srcRoot) || !fs.existsSync(dstRoot)) return false;
  let changed = false;
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(srcRoot, rel), { withFileTypes: true })) {
      const childRel = path.join(rel, entry.name);
      const src = path.join(srcRoot, childRel);
      const dst = path.join(dstRoot, childRel);
      if (entry.isDirectory()) { walk(childRel); continue; }
      let same = false;
      try { same = fs.existsSync(dst) && fs.readFileSync(dst).equals(fs.readFileSync(src)); } catch {}
      if (!same) {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        changed = true;
        log('runtime synced:', childRel);
      }
    }
  };
  try { walk(''); } catch (e) { log('runtime sync err:', e.message); return false; }
  return changed;
}


function readMeta() { return readJson(fs, metaFile()) || {}; }
function writeMeta(patch) {
  try { atomicWriteJson(fs, metaFile(), Object.assign({}, readMeta(), patch)); } catch (e) { log('write meta err:', e.message); }
}

function snapshot() {
  const meta = readMeta();
  return { ...state, lastRollback: meta.lastRollback || null, notifiedVersion: meta.notifiedVersion || null };
}

function setState(patch) {
  state = { ...state, ...patch, installable: computeInstallable().installable };
  try { if (ctx && typeof ctx.onChange === 'function') ctx.onChange(snapshot()); } catch {}
}

function parseVersion(value) {
  return String(value || '').replace(/^v/i, '').split(/[-+]/)[0].split('.').map((n) => parseInt(n, 10) || 0);
}

function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let i = 0; i < 3; i += 1) {
    const x = left[i] || 0;
    const y = right[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function hasAuth() {
  try {
    const headers = ctx.getAuthHeaders();
    return Boolean(headers && headers.Authorization && headers.Authorization.length > 7);
  } catch {
    return false;
  }
}

function classifyDownloadError(error) {
  const code = error && error.code;
  const msg = String((error && error.message) || error || '');
  if (code === 'ENOSPC') return 'space';
  if (code === 'EACCES' || code === 'EPERM') return 'permission';
  if (code === 'EBUSY') return 'busy';
  if (/network|fetch failed|ECONNRESET|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|timed out|aborted|HTTP \d+/i.test(msg)) return 'network';
  return undefined;
}

async function fetchManifest() {
  // 优先 GitHub Releases（通用版）：getUpdateSource() 返回 { version, sha256, size, url, notes }；
  // 未配置时回退到当前终端插件的 /__brain_shell__/update/manifest（自托管模式）。
  if (typeof ctx.getUpdateSource === 'function') {
    const gh = await ctx.getUpdateSource().catch(() => null);
    if (gh && gh.version && gh.url && gh.sha256) return gh;
  }
  const origin = await ctx.getOrigin();
  if (!origin) throw new Error('终端地址未知');
  const r = await fetch(`${origin}/__brain_shell__/update/manifest`, {
    headers: ctx.getAuthHeaders(),
    signal: AbortSignal.timeout(15000),
  });
  if (r.status === 401 || r.status === 403) throw new Error('设备未配对或授权已失效，请先完成设备配对');
  if (!r.ok) throw new Error(`更新清单 HTTP ${r.status}`);
  const data = await r.json();
  if (!data || !data.ok || !data.version || !data.url || !data.sha256) throw new Error('更新清单内容无效');
  return data;
}

function run(command, args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += String(d).slice(0, 2000); });
    const t = setTimeout(() => { try { child.kill(); } catch {} reject(new Error(`${command} 超时`)); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(t); reject(e); });
    child.on('exit', (code) => {
      clearTimeout(t);
      if (code === 0) resolve();
      else reject(new Error(`${command} 退出码 ${code}${stderr ? '：' + stderr.trim().slice(0, 300) : ''}`));
    });
  });
}

async function extractZip(zipPath, destDir) {
  await fsp.mkdir(destDir, { recursive: true });
  if (process.platform === 'win32') {
    const quote = (p) => "'" + String(p).replace(/'/g, "''") + "'";
    await run('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      `Expand-Archive -LiteralPath ${quote(zipPath)} -DestinationPath ${quote(destDir)} -Force`,
    ]);
    return;
  }
  try {
    await run('unzip', ['-q', '-o', zipPath, '-d', destDir]);
  } catch {
    await run('python3', ['-m', 'zipfile', '-e', zipPath, destDir]);
  }
}

/** 流式下载 + 边下边算 SHA256 + 进度回调；同时写 .part，完整校验后才改名 package.zip。 */
async function streamDownload(url, partPath, zipPath, expectedSize, expectedSha, signal, onProgress) {
  // 终端自托管更新包（/__brain_shell__/update/package）需要设备令牌；
  // 仅对非 GitHub 的下载链接带认证头，避免把 Bearer 令牌泄漏到第三方 CDN。
  const isTerminalPackage = /\/__brain_shell__\/update\/package(?:[?#]|$)/.test(String(url || ''));
  const headers = Object.assign({ 'user-agent': 'DS-Harness-Cloud-Updater' },
    (isTerminalPackage || /^https?:\/\/(localhost|127\.0\.0\.1)/.test(url)) && ctx.getAuthHeaders
      ? ctx.getAuthHeaders() : {});
  const r = await fetch(url, { headers, signal });
  if (!r.ok) throw new Error(`下载更新包 HTTP ${r.status}`);
  const total = Number(r.headers.get('content-length')) || Number(expectedSize) || 0;
  const want = String(expectedSha || '').toLowerCase();
  if (!r.body || typeof r.body.getReader !== 'function') {
    const buf = Buffer.from(await r.arrayBuffer());
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    if (want && sha !== want) throw new Error('更新包 SHA256 校验失败');
    await fsp.writeFile(partPath, buf);
    await fsp.rename(partPath, zipPath);
    onProgress(buf.length, buf.length);
    return sha;
  }
  const hash = crypto.createHash('sha256');
  const out = fs.createWriteStream(partPath);
  const reader = r.body.getReader();
  let received = 0;
  let lastEmit = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      hash.update(value);
      received += value.byteLength;
      if (!out.write(value)) {
        await new Promise((resolve, reject) => {
          out.once('drain', resolve);
          out.once('error', reject);
        });
      }
      const now = Date.now();
      if (now - lastEmit >= 200) { lastEmit = now; onProgress(received, total); }
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
  } catch (error) {
    try { out.destroy(); } catch {}
    throw error;
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  if (expectedSize && received !== Number(expectedSize)) {
    throw new Error(`更新包大小不符（期望 ${expectedSize}，实际 ${received}）`);
  }
  const sha = hash.digest('hex');
  if (want && sha !== want) throw new Error('更新包 SHA256 校验失败');
  await fsp.rename(partPath, zipPath);
  onProgress(received, total || received);
  return sha;
}

async function downloadAndStage(manifest) {
  const version = String(manifest.version);
  const dir = path.join(ctx.userDataDir, 'updates', version);
  await fsp.mkdir(dir, { recursive: true });
  const zipPath = path.join(dir, 'package.zip');
  const partPath = zipPath + '.part';

  controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('下载更新包超时')), DOWNLOAD_TIMEOUT_MS);
  try {
    setState({ phase: 'downloading', version, received: 0, total: Number(manifest.size) || 0, error: undefined, downloadFailure: undefined });
    log('downloading', version);
    const actualSha = await streamDownload(
      manifest.url, partPath, zipPath, manifest.size,
      manifest.sha256 || String(manifest.digest || '').replace(/^sha256:/i, ''),
      controller.signal, (received, total) => setState({ received, total }),
    );
    if (actualSha) manifest.sha256 = String(actualSha).toLowerCase();
  } finally {
    clearTimeout(timeout);
    controller = null;
  }

  setState({ phase: 'preparing', version });
  const extractDir = path.join(dir, 'extract');
  await fsp.rm(extractDir, { recursive: true, force: true });
  await extractZip(zipPath, extractDir);
  const appDir = path.join(extractDir, 'app');
  for (const required of ['main.js', 'package.json']) {
    if (!fs.existsSync(path.join(appDir, required))) throw new Error(`更新包缺少 ${required}`);
  }
  staged = { appDir, version, zipPath };
  writeMeta({ lastStagedVersion: version });
  log('staged', version);
  return staged;
}

function stageReadyOnDisk() {
  if (!staged) return false;
  return fs.existsSync(path.join(staged.appDir, 'main.js')) && fs.existsSync(path.join(staged.appDir, 'package.json'));
}

/** 原子换目录 + 写 pending，随后重启进入新目录。 */
async function installStagedNow() {
  if (!stageReadyOnDisk()) throw new Error('没有已下载并校验通过的更新包');
  const info = computeInstallable();
  if (!info.installable) throw new Error('当前是开发模式（非安装目录），不执行自动替换');
  setState({ phase: 'installing', version: staged.version, error: undefined });
  log('installing atomically:', staged.appDir, '->', info.target);
  const previousVersion = ctx.getVersion();
  atomicReplaceApp({
    fs,
    targetAppDir: info.target,
    stagedAppDir: staged.appDir,
    pendingFile: pendingFile(),
    version: staged.version,
    previousVersion,
  });
  // 顺带把更新包里的执行端脚本/隧道密钥落到安装目录（隧道本体由客户端内置模块守护，不在这里拉起外部循环）。
  try { syncRuntimePayload(info.target); } catch (e) { log('runtime payload err:', e.message); }
  writeMeta({ lastStagedVersion: staged.version });
  try { ctx.relaunch(); } catch (e) { log('relaunch err:', e.message); }
  setTimeout(() => ctx.quit(), 300);
  return { installed: true };
}

async function doCheck({ interactive = false } = {}) {
  if (!ctx) return null;
  if (!hasAuth()) {
    if (interactive && ctx.dialog) {
      await ctx.dialog.showMessageBox(ctx.getMainWindow(), {
        type: 'info', title: 'DS Harness Cloud 更新', message: '还没有配对到终端', detail: '请先完成“设备配对”，再检查更新。', buttons: ['确定'],
      });
    }
    return null;
  }
  if (!computeInstallable().installable) {
    setState({ phase: 'error', error: 'development', message: '当前为开发运行，可检查版本但不会自动替换程序' });
  } else {
    setState({ phase: 'checking', error: undefined, downloadFailure: undefined });
  }
  try {
    const manifest = await fetchManifest();
    const current = ctx.getVersion();
    if (compareVersions(manifest.version, current) <= 0) {
      setState({ phase: 'current', version: manifest.version });
      if (interactive && ctx.dialog) {
        await ctx.dialog.showMessageBox(ctx.getMainWindow(), {
          type: 'info', title: 'DS Harness Cloud 更新', message: '当前已是最新版本',
          detail: `当前版本 v${current}，终端最新版本 v${manifest.version}。`, buttons: ['确定'],
        });
      }
      return manifest;
    }

    setState({ phase: 'available', version: manifest.version, notes: manifest.notes || '', size: Number(manifest.size) || 0 });
    if (!interactive) {
      // 后台：autoUpdate 关闭时不下载；开启时静默下载暂存，完成后系统通知，不弹模态框。
      const auto = ctx.autoUpdate ? Boolean(ctx.autoUpdate()) : false;
      if (!auto) return manifest;
    } else {
      if (!computeInstallable().installable) {
        if (ctx.dialog) {
          await ctx.dialog.showMessageBox(ctx.getMainWindow(), {
            type: 'info', title: 'DS Harness Cloud 更新', message: `发现新版本 v${manifest.version}`,
            detail: '当前为开发模式运行，请使用安装版执行自动替换更新。', buttons: ['确定'],
          });
        }
        return manifest;
      }
      if (ctx.dialog) {
        const sizeText = manifest.size ? `${(Number(manifest.size) / 1024 / 1024).toFixed(2)} MB` : '未知大小';
        const answer = await ctx.dialog.showMessageBox(ctx.getMainWindow(), {
          type: 'info',
          title: 'DS Harness Cloud 更新',
          message: `发现新版本 v${manifest.version}`,
          detail: `当前 v${current}，更新包 ${sizeText}。\n${manifest.notes ? '\n' + manifest.notes + '\n' : ''}\n下载后会校验 SHA256，确认安装时自动备份旧目录。`,
          buttons: ['下载并更新', '稍后'],
          defaultId: 0,
          cancelId: 1,
        });
        if (answer.response !== 0) return manifest;
      }
    }

    await downloadAndStage(manifest);
    setState({ phase: 'ready', version: manifest.version, received: state.received, total: state.total });

    if (interactive) {
      await promptInstallReady(manifest.version);
    } else {
      // 后台就绪只通知一次（按版本号去重），用户去设置页点安装或重启即可。
      if (readMeta().notifiedVersion !== manifest.version) {
        writeMeta({ notifiedVersion: manifest.version });
        try { if (ctx.notify) ctx.notify('客户端更新已下载就绪', `v${manifest.version} 已下载并通过 SHA256 校验，到设置页安装重启即可生效。`); } catch {}
      }
    }
    return manifest;
  } catch (error) {
    const message = String((error && error.message) || error || '');
    setState({ phase: 'error', error: classifyDownloadError(error) || 'service', downloadFailure: classifyDownloadError(error), message });
    log('check failed:', message);
    if (interactive && ctx.dialog) {
      await ctx.dialog.showMessageBox(ctx.getMainWindow(), {
        type: 'error', title: 'DS Harness Cloud 更新', message: '检查/下载更新失败', detail: message, buttons: ['确定'],
      });
    }
    return null;
  }
}

async function promptInstallReady(version) {
  if (!ctx.dialog) return false;
  const answer = await ctx.dialog.showMessageBox(ctx.getMainWindow(), {
    type: 'info',
    title: 'DS Harness Cloud 更新',
    message: `新版本 v${version} 已下载并校验通过`,
    detail: '重启客户端后生效（旧目录会保留为回滚备份，启动验证通过后自动清理）。是否立即重启安装？',
    buttons: ['立即重启安装', '稍后'],
    defaultId: 0,
    cancelId: 1,
  });
  if (answer.response !== 0) return false;
  try {
    await installStagedNow();
    return true;
  } catch (error) {
    setState({ phase: 'error', error: classifyDownloadError(error) || 'install', message: String(error && error.message || error) });
    if (ctx.dialog) {
      await ctx.dialog.showMessageBox(ctx.getMainWindow(), { type: 'error', title: '更新安装失败', message: '未能替换客户端目录', detail: String(error && error.message || error), buttons: ['确定'] });
    }
    return false;
  }
}

function check(opts = {}) {
  if (operation || stopping) return operation || Promise.resolve(null);
  const task = doCheck(opts).finally(() => { if (operation === task) operation = null; });
  operation = task;
  return task;
}

function checkNow(interactive = true) {
  return check({ interactive });
}

/** 用户在设置页点“安装并重启”或“下载并安装”时调用（点击本身就是确认，不再弹确认框）。 */
function installNow() {
  if (operation) return operation;
  const task = (async () => {
    try {
      if (!stageReadyOnDisk()) {
        setState({ phase: 'downloading' });
        // 先拉最新清单，避免装到过期包
        const manifest = await fetchManifest();
        if (!manifest || compareVersions(manifest.version, ctx.getVersion()) <= 0) {
          setState({ phase: 'current' });
          return { installed: false, reason: 'already-current' };
        }
        await downloadAndStage(manifest);
      }
      setState({ phase: 'ready', version: staged.version });
      return await installStagedNow();
    } catch (error) {
      setState({ phase: 'error', error: classifyDownloadError(error) || 'install', message: String(error && error.message || error) });
      log('installNow failed:', error && error.message || error);
      return { installed: false, error: String(error && error.message || error) };
    }
  })().finally(() => { if (operation === task) operation = null; });
  operation = task;
  return task;
}

function cancel() {
  if (controller) { try { controller.abort(); } catch {} }
}

/**
 * 启动自检：必须在创建主窗口、加载新代码前调用（app.whenReady 后尽快）。
 * 返回 { relaunch, rolledBack, message? }。
 */
function startupCheck() {
  try {
    // 清掉遗留的 .part 半成品
    const root = path.join(ctx.userDataDir, 'updates');
    try {
      for (const name of fs.readdirSync(root)) {
        if (name.endsWith('.part')) { try { fs.rmSync(path.join(root, name), { force: true }); } catch {} }
        else if (name !== path.basename(pendingFile())) {
          // 目录形式的版本暂存保留最近两个，旧的清掉
        }
      }
    } catch {}

    const pending = readJson(fs, pendingFile());
    if (!pending) return { relaunch: false, rolledBack: false };
    if (pending.cleanExit === true) {
      // 上次是用户正常退出（而非崩溃/卡死），不把它算作新版本的启动失败。
      atomicWriteJson(fs, pendingFile(), Object.assign({}, pending, { cleanExit: false }));
      return { relaunch: false, rolledBack: false, pendingVersion: pending.version };
    }

    const decision = decidePendingAction(pending, { maxAttempts: MAX_PENDING_ATTEMPTS });
    if (decision.action === 'continue') {
      atomicWriteJson(fs, pendingFile(), Object.assign({}, pending, { attempts: decision.attempts + 1 }));
      log('pending update not yet healthy, attempt', decision.attempts + 1, 'version', pending.version);
      return { relaunch: false, rolledBack: false, pendingVersion: pending.version };
    }

    const target = ctx.getAppPath();
    const res = rollbackFromBackup({ fs, targetAppDir: target, backupDir: pending.backupDir || backupPathFor(target) });
    writeMeta({
      lastRollback: {
        from: pending.version || '', to: pending.previousVersion || '',
        at: new Date().toISOString(), ok: res.ok, reason: res.ok ? '新版本启动未通过健康检查' : (res.reason || '回滚失败'),
      },
    });
    try { fs.rmSync(pendingFile(), { force: true }); } catch {}
    if (res.ok) {
      log('automatic rollback completed to previous version');
      return { relaunch: true, rolledBack: true };
    }
    log('automatic rollback failed:', res.reason);
    return { relaunch: false, rolledBack: false, error: res.reason };
  } catch (error) {
    log('startupCheck err:', error && error.message || error);
    return { relaunch: false, rolledBack: false, error: String(error && error.message || error) };
  }
}

/** 主动退出（before-quit）时调用：给 pending 打上“正常退出”标记，下次启动不累计失败次数。 */
function markCleanExit() {
  if (!ctx) return;
  try {
    const pending = readJson(fs, pendingFile());
    if (pending && pending.cleanExit !== true) atomicWriteJson(fs, pendingFile(), Object.assign({}, pending, { cleanExit: true }));
  } catch (e) { log('markCleanExit err:', e.message); }
}

/** 新版本确认健康后调用：清除 pending 和回滚备份。 */
function markHealthy() {
  if (healthyDone || !ctx) return false;
  healthyDone = true;
  try {
    const target = ctx.getAppPath();
    try { fs.rmSync(pendingFile(), { force: true }); } catch {}
    const backup = backupPathFor(target);
    if (fs.existsSync(backup)) {
      try { fs.rmSync(backup, { recursive: true, force: true }); } catch (e) { log('backup cleanup deferred:', e.message); }
    }
    // 清掉旧版本的暂存目录，只留当前版本；不碰 pending.json / meta.json。
    try {
      const root = path.join(ctx.userDataDir, 'updates');
      const current = ctx.getVersion();
      for (const name of fs.readdirSync(root)) {
        const full = path.join(root, name);
        try {
          if (fs.statSync(full).isDirectory() && name !== String(current)) fs.rmSync(full, { recursive: true, force: true });
        } catch {}
      }
    } catch {}
    return true;
  } catch (e) {
    log('markHealthy err:', e.message);
    return false;
  }
}

/** 更新后还没健康就渲染进程持续崩溃时：立即回滚重启。 */
function rollbackNow(reason = '更新后渲染异常') {
  if (!ctx) return false;
  const pending = readJson(fs, pendingFile());
  if (!pending) return false; // 非更新导致的问题不走目录回滚
  const target = ctx.getAppPath();
  const res = rollbackFromBackup({ fs, targetAppDir: target, backupDir: pending.backupDir || backupPathFor(target) });
  writeMeta({
    lastRollback: {
      from: pending.version || '', to: pending.previousVersion || '',
      at: new Date().toISOString(), ok: res.ok, reason,
    },
  });
  try { fs.rmSync(pendingFile(), { force: true }); } catch {}
  if (res.ok) {
    log('immediate rollback after unhealthy renderer:', reason);
    try { ctx.relaunch(); } catch {}
    setTimeout(() => ctx.quit(), 200);
    return true;
  }
  return false;
}

function schedule() {
  if (timerInterval) return;
  const tick = () => {
    if (stopping) return;
    if (ctx && ctx.autoUpdate && !ctx.autoUpdate()) return;
    check({ interactive: false }).catch((e) => log('scheduled check failed:', e && e.message || e));
  };
  timerFirst = setTimeout(tick, CHECK_DELAY_MS);
  if (timerFirst.unref) timerFirst.unref();
  timerInterval = setInterval(tick, CHECK_INTERVAL_MS);
  if (timerInterval.unref) timerInterval.unref();
}

function stop() {
  stopping = true;
  if (timerFirst) clearTimeout(timerFirst);
  if (timerInterval) clearInterval(timerInterval);
  timerFirst = timerInterval = null;
  cancel();
}

module.exports = {
  init, check, checkNow, installNow, cancel, schedule, stop,
  snapshot, startupCheck, markHealthy, markCleanExit, rollbackNow, compareVersions,
};
