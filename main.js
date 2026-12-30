'use strict';
const { app, BrowserWindow, Menu, Tray, protocol, ipcMain, dialog, shell, nativeTheme, clipboard, nativeImage, screen, session, desktopCapturer, crashReporter, Notification } = require('electron');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const pairing = require('./pairing.js');
const updater = require('./updater.js');
const tunnel = require('./tunnel.js');
const { normalizePrefs, readPrefsFromFile } = require('./prefs.js');
const logSafety = require('./log-safety.js');
const security = require('./security-guards.js');
const windowState = require('./window-state.js');
const { RendererRecovery } = require('./renderer-recovery.js');
const { DesktopBrowserGuests } = require('./browser-guests.js');
const notifications = require('./notifications.js');

// Independent userData dir, isolated from official desktop DSH and the Web DSH shell.
// 显示名改为 DS Harness Cloud；内部 userData 目录仍沿用 dsh-brain-native，避免已有安装丢登录态/设置。
app.setName('DS Harness Cloud');
const userDataDir = process.env.DSH_CLOUD_USER_DATA || process.env.DSH_BRAIN_USER_DATA || path.join(app.getPath('appData'), 'dsh-brain-native');
app.setPath('userData', userDataDir);
app.setAppUserModelId('local.ds.harness.cloud.native');
// 本地崩溃转储：只落盘不上传（隐私红线），用于排查渲染/GPU 进程原生崩溃。
try {
  crashReporter.start({ productName: 'DS Harness Cloud', uploadToServer: false, globalExtra: { appVersion: app.getVersion() } });
} catch (e) { console.error('crashReporter start failed:', e); }
function userConfigPath() { return path.join(app.getPath('userData'), 'brain-config.json'); }
// 客户端壳偏好（开机自启/托盘/线路/GPU/自动更新）在 ready 之前就要读：
// 硬件加速开关必须在创建任何窗口之前决定。
let prefs = readPrefsFromFile(userConfigPath(), fs);

if (process.env.DSH_NATIVE_NO_SANDBOX === '1' || (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() === 0)) {
  app.commandLine.appendSwitch('no-sandbox');
  app.commandLine.appendSwitch('disable-gpu-sandbox');
}
const softwareGl = process.env.DSH_CLOUD_SOFTWARE_GL === '1' || process.env.DSH_NATIVE_SOFTWARE_GL === '1' || prefs.hardwareAcceleration === false;
if (softwareGl) {
  app.disableHardwareAcceleration();
} else {
  // 默认强制走 GPU 硬件加速：忽略 Chromium 驱动黑名单，开启 GPU 光栅化。
  // 如遇花屏/驱动异常，设置环境变量 DSH_CLOUD_SOFTWARE_GL=1 后重启即可退回软件渲染。
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
  app.commandLine.appendSwitch('enable-gpu-rasterization');
}

const LOG_DIR = path.join(userDataDir, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });
const logWriter = logSafety.createLogWriter({ dir: LOG_DIR, maxBytes: 8 * 1024 * 1024 });
function log(...args) {
  const text = args.map(a => (typeof a === 'string' ? a : (a && a.stack) || JSON.stringify(a))).join(' ');
  logWriter.write(text);
}
process.on('uncaughtException', (e) => log('UNCAUGHT:', e));
process.on('unhandledRejection', (e) => log('UNHANDLED_REJECTION:', e));

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.map': 'application/json',
  '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.wasm': 'application/wasm',
};
const WITHHELD_RESPONSE_HEADERS = [
  'set-cookie', 'content-encoding', 'content-length', 'transfer-encoding', 'connection',
  'keep-alive', 'te', 'trailer', 'upgrade', 'proxy-authenticate', 'proxy-authorization',
];
const PLUGIN_BUNDLE_PATH = /^\/plugins\//;
// 带 rev 版本戳的 /plugins/ 响应不可变；Electron 自定义协议对 HTTP 缓存支持不稳定，
// 直接把已验证的响应体缓存到本地磁盘，冷启动命中缓存可省掉约 7MB 公网下载。
const PLUGIN_CACHE_DIR = path.join(userDataDir, 'plugin-cache');
const pluginCacheMem = new Map();
function pluginCacheKey(url) {
  return path.join(PLUGIN_CACHE_DIR, crypto.createHash('sha256').update(url).digest('hex') + '.json');
}
async function cachedPluginBundle(url, forward) {
  const key = pluginCacheKey(url);
  const mem = pluginCacheMem.get(url);
  if (mem) return new Response(mem.body, { status: 200, headers: mem.headers });
  try {
    const raw = await fs.promises.readFile(key, 'utf8');
    const obj = JSON.parse(raw);
    pluginCacheMem.set(url, obj);
    return new Response(obj.body, { status: 200, headers: obj.headers });
  } catch {}
  const resp = await forward();
  if (!resp.ok) return resp;
  // HEAD 响应没有正文；只透传，不写进缓存，避免后续 GET 命中空 body。
  if (resp.body === null) return resp;
  try {
    const clone = resp.clone();
    const body = await clone.text();
    const headers = { 'content-type': resp.headers.get('content-type') || 'text/javascript; charset=utf-8',
      'cache-control': 'public, max-age=31536000, immutable' };
    const obj = { body, headers };
    pluginCacheMem.set(url, obj);
    fs.mkdirSync(PLUGIN_CACHE_DIR, { recursive: true });
    const tmp = key + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, key);
    return new Response(body, { status: 200, headers });
  } catch (e) { log('plugin cache write err: ' + (e && e.message)); return resp; }
}


protocol.registerSchemesAsPrivileged([
  { scheme: 'dsh-app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true } },
]);

// ---------- Config (bundled defaults + per-user override) ----------
let config = null;
let brainOrigin = '';

// ---- GitHub Releases 更新源（可选；优先于终端自托管更新清单）----
// 优先级：1) 用户目录 update-source.json  2) 安装目录 update-source.json  3) 构建时 DSH_UPDATE_REPO
// 文件格式：{ "repo": "owner/name", "asset": "DS-Harness-Cloud-v2.zip", "tag": "optional" }
function readGitHubUpdateSourceConfig() {
  const candidates = [
    path.join(userDataDir, 'update-source.json'),
    path.join(__dirname, 'update-source.json'),
  ];
  for (const file of candidates) {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      const repo = String(j.repo || '').trim();
      if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
        return { repo, asset: String(j.asset || 'DS-Harness-Cloud-v2.zip'), tag: String(j.tag || '').trim() };
      }
    } catch {}
  }
  const builtIn = String(process.env.DSH_UPDATE_REPO || '').trim();
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(builtIn)) {
    return { repo: builtIn, asset: 'DS-Harness-Cloud-v2.zip', tag: '' };
  }
  return null;
}

async function githubUpdateSource() {
  const cfgSrc = readGitHubUpdateSourceConfig();
  if (!cfgSrc) return null;
  const api = cfgSrc.tag
    ? `https://api.github.com/repos/${cfgSrc.repo}/releases/tags/${encodeURIComponent(cfgSrc.tag)}`
    : `https://api.github.com/repos/${cfgSrc.repo}/releases/latest`;
  const r = await fetch(api, {
    headers: { 'accept': 'application/vnd.github+json', 'user-agent': 'DS-Harness-Cloud-Updater' },
    signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) return null;
  const rel = await r.json();
  const ver = String(rel.tag_name || '').replace(/^v/i, '');
  if (!ver) return null;
  let asset = (rel.assets || []).find(a => a.name === cfgSrc.asset);
  if (!asset) asset = (rel.assets || []).find(a => /\.zip$/i.test(a.name || ''));
  if (!asset) return null;
  // 清单 SHA256 优先用 release 正文里的 `SHA256: <hex>`，否则下载后按 GitHub 返回的 digest 校验。
  const shaMatch = String(rel.body || '').match(/SHA256[:\s`=]+([0-9a-f]{64})/i);
  const sha256 = shaMatch ? shaMatch[1].toLowerCase() : '';
  return {
    version: ver,
    url: asset.browser_download_url,
    size: Number(asset.size) || 0,
    sha256,
    notes: String(rel.body || '').slice(0, 800),
    digest: asset.digest || '',
  };
}

function loadConfig() {
  const bundledPath = path.join(__dirname, 'brain-config.json');
  const bundled = fs.existsSync(bundledPath) ? JSON.parse(fs.readFileSync(bundledPath, 'utf8').replace(/^\uFEFF/, '')) : {};
  let local = {};
  try { if (fs.existsSync(userConfigPath())) local = JSON.parse(fs.readFileSync(userConfigPath(), 'utf8').replace(/^\uFEFF/, '')); } catch (e) { log('user config read err: ' + e.message); }
  config = Object.assign({
    lanOrigin: '',
    publicOrigin: '',
    deviceLabel: os.hostname(),
  }, bundled, local);
  Object.assign(prefs, normalizePrefs(config));
  return config;
}
function saveLocalConfig(patch) {
  let local = {};
  try { if (fs.existsSync(userConfigPath())) local = JSON.parse(fs.readFileSync(userConfigPath(), 'utf8').replace(/^\uFEFF/, '')); } catch {}
  const merged = Object.assign({}, local, patch);
  fs.mkdirSync(path.dirname(userConfigPath()), { recursive: true });
  const tmp = userConfigPath() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
  fs.renameSync(tmp, userConfigPath());
  const next = Object.assign({}, config, patch);
  config = next;
}

/** 保存客户端壳偏好（写用户配置，并立即更新内存里的 prefs）。 */
function savePrefs(patch) {
  const next = normalizePrefs(Object.assign({}, prefs, patch && typeof patch === 'object' ? patch : {}));
  saveLocalConfig(next);
  Object.assign(prefs, next);
  return { ...prefs };
}

// ---------- Device pairing / auth ----------
// 通用版：不内置静态 sharedSecret，首次运行填终端地址 + 一次性配对码换取设备令牌，
// 令牌只保存在用户数据目录（device.json）。
let device = null;
function authToken() { return (device && device.token) || ''; }
function authHeaders(extra) { return Object.assign({ Authorization: 'Bearer ' + authToken() }, extra || {}); }
function pairRequiredError(message) { const error = new Error(message || '设备尚未配对'); error.code = 'PAIR_REQUIRED'; return error; }

// ---- 每台设备独立的隧道 SSH 密钥对（配对时生成，私钥只在本机，公钥交给终端授权） ----
const localTunnelKeyDir = path.join(userDataDir, 'tunnel');
const localTunnelKeyPath = path.join(localTunnelKeyDir, 'id_ed25519_dsh_client');
const localTunnelPubPath = localTunnelKeyPath + '.pub';
function readTunnelSshTarget() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(userDataDir, 'tunnel-ssh-target.json'), 'utf8'));
    return { target: String(j.target || ''), port: String(j.port || '22'), sshUser: String(j.sshUser || '') };
  } catch { return { target: '', port: '22', sshUser: '' }; }
}
function saveTunnelSshTarget(patch) {
  const next = { ...readTunnelSshTarget(), ...patch };
  fs.mkdirSync(userDataDir, { recursive: true });
  const tmp = path.join(userDataDir, 'tunnel-ssh-target.json.tmp');
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, path.join(userDataDir, 'tunnel-ssh-target.json'));
  return next;
}
function readLocalTunnelPublicKey() {
  try {
    const pub = fs.readFileSync(localTunnelPubPath, 'utf8').trim();
    return /^ssh-ed25519 AAAA[A-Za-z0-9+/=]+(?:\s+\S+)?$/.test(pub) ? pub : '';
  } catch { return ''; }
}
async function ensureLocalTunnelKey() {
  const existing = readLocalTunnelPublicKey();
  if (existing && fs.existsSync(localTunnelKeyPath)) return existing;
  fs.mkdirSync(localTunnelKeyDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(localTunnelKeyDir, 0o700); } catch {}
  // Windows 自带 OpenSSH 的 ssh-keygen；无密码短语，私钥权限 600。
  const sshKeygen = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh-keygen.exe');
  const bin = fs.existsSync(sshKeygen) ? sshKeygen : 'ssh-keygen';
  await new Promise((resolve, reject) => {
    const child = spawn(bin, ['-q', '-t', 'ed25519', '-N', '', '-C', 'dsh-client-tunnel', '-f', localTunnelKeyPath],
      { windowsHide: true, stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error('ssh-keygen exited ' + code)));
  });
  try { fs.chmodSync(localTunnelKeyPath, 0o600); } catch {}
  const pub = readLocalTunnelPublicKey();
  if (!pub) throw new Error('无法读取生成的隧道公钥');
  log('generated local tunnel key pair: ' + localTunnelKeyPath);
  return pub;
}


function probeTcp(origin, timeoutMs = 1600) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(origin); } catch { return resolve(false); }
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    const sock = net.connect({ host: u.hostname, port });
    let done = false;
    const finish = (ok) => { if (done) return; done = true; try { sock.destroy(); } catch {} resolve(ok); };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

function normalizeOriginUrl(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  try {
    const u = new URL(text.includes('://') ? text : 'http://' + text);
    if (!['http:', 'https:'].includes(u.protocol) || !u.hostname) return '';
    // 去掉登录 token 等 query/hash，只保留 origin；登录态由配对令牌换取 Cookie。
    return u.origin;
  } catch { return ''; }
}

async function resolveBrainOrigin() {
  const lan = normalizeOriginUrl(config.lanOrigin);
  const pub = normalizeOriginUrl(config.publicOrigin);
  const single = normalizeOriginUrl(config.brainOrigin);
  if (single) return single;
  if (prefs.routeMode === 'lan') return lan || pub || '';
  if (prefs.routeMode === 'public') return pub || lan || '';
  if (lan && await probeTcp(lan, 1600)) return lan;
  return pub || lan || '';
}

function frontendDist() {
  return path.join(__dirname, 'frontend-dist');
}

// ---------- Host boot + per-origin cookie acquisition ----------
// 一个地址一份 Cookie：内网 / 公网各自缓存（并持久化到用户目录），切换线路时直接取对应那份，
// 不重新 boot、不需要用户重新登录。只有对应 origin 返回 401 才刷新那一份。
let hostUrl = '';
let cookiesByOrigin = Object.create(null);
try {
  const saved = JSON.parse(fs.readFileSync(userConfigPath(), 'utf8').replace(/^\uFEFF/, ''));
  if (saved && saved.cookiesByOrigin && typeof saved.cookiesByOrigin === 'object') {
    for (const [k, v] of Object.entries(saved.cookiesByOrigin)) {
      if (typeof v === 'string' && v && /^https?:\/\/[^/]+$/.test(k)) cookiesByOrigin[k] = v;
    }
  }
} catch {}
function currentOrigin() { return normalizeOriginUrl(hostUrl || brainOrigin || ''); }
function cookieFor(origin) { return cookiesByOrigin[normalizeOriginUrl(origin)] || ''; }
function currentCookie() { return cookieFor(currentOrigin()); }
function rememberCookie(origin, value) {
  const o = normalizeOriginUrl(origin);
  if (!o || !value) return;
  cookiesByOrigin[o] = value;
  try {
    let local = {};
    try { local = JSON.parse(fs.readFileSync(userConfigPath(), 'utf8').replace(/^\uFEFF/, '')); } catch {}
    local.cookiesByOrigin = cookiesByOrigin;
    fs.mkdirSync(path.dirname(userConfigPath()), { recursive: true });
    const tmp = userConfigPath() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(local, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, userConfigPath());
  } catch (e) { log('save cookie failed: ' + (e && e.message)); }
}
let injections = [];
let bootPromise = null;
let loopbackOrigin = ''; // local 127.0.0.1 proxy for streamBaseUrl (HTTP + WebSocket auth/origin rewriting)

/** 若当前 origin 已有缓存 Cookie，只切换 hostUrl 即可，无需重新 boot；否则用设备令牌换取并缓存。 */
async function ensureActiveOrigin() {
  const origin = await resolveBrainOrigin();
  if (!origin) throw pairRequiredError('尚未填写终端地址，请先在配对窗口填写公网或局域网地址');
  const cached = cookieFor(origin);
  if (cached && hostUrl === origin + '/') return { origin, cookie: cached };
  brainOrigin = origin;
  hostUrl = origin + '/';
  if (cached) return { origin, cookie: cached };
  await ensureBoot(true);
  return { origin, cookie: currentCookie() };
}

async function doBoot() {
  const origin = await resolveBrainOrigin();
  if (!origin) throw pairRequiredError('尚未填写终端地址，请先在配对窗口填写公网或局域网地址');
  if (!authToken()) throw pairRequiredError('设备尚未配对');
  const r = await fetch(`${origin}/__brain_shell__/boot`, {
    method: 'POST',
    headers: authHeaders(),
    signal: AbortSignal.timeout(15000),
  });
  if (r.status === 401 || r.status === 403) throw pairRequiredError('配对已失效或设备已被撤销，请重新配对');
  if (!r.ok) throw new Error(`boot payload HTTP ${r.status}`);
  const data = await r.json();
  if (!data.ok) throw new Error('boot payload rejected: ' + (data.error || ''));

  const lr = await fetch(data.loginUrl || (origin + '/'), { redirect: 'manual', signal: AbortSignal.timeout(15000) });
  const sc = typeof lr.headers.getSetCookie === 'function' ? lr.headers.getSetCookie() : [lr.headers.get('set-cookie')].filter(Boolean);
  const pairs = [];
  for (const raw of sc) {
    if (!raw) continue;
    const kv = raw.split(';')[0].trim();
    if (kv && !kv.startsWith('=')) pairs.push(kv);
  }
  const existing = cookieFor(origin);
  if (pairs.length === 0 && !existing) {
    throw new Error('login URL did not issue session cookie (status ' + lr.status + ')');
  }
  if (pairs.length > 0) rememberCookie(origin, pairs.join('; '));
  brainOrigin = origin;
  hostUrl = origin + '/';
  injections = data.injections || [];
  log(`Boot OK: origin=${origin} injections=${injections.length} cookieLen=${currentCookie().length}`);
  return { origin, hostUrl, injections };
}

function ensureBoot(force = false) {
  if (bootPromise && !force) return bootPromise;
  bootPromise = doBoot().catch((e) => { bootPromise = null; throw e; });
  return bootPromise;
}

async function forwardWebRequest(request, retry = true) {
  const source = new URL(request.url);
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== 'dsh-app://app') {
    return new Response(null, { status: 403 });
  }
  const active = await ensureActiveOrigin();
  let cookie = active.cookie;

  const target = new URL(active.origin);
  target.pathname = source.pathname;
  target.search = source.search;
  const headers = new Headers(request.headers);
  for (const name of ['host', 'origin', 'cookie', 'sec-fetch-site']) headers.delete(name);
  headers.set('cookie', cookie);

  const init = { method: request.method, headers, signal: request.signal, redirect: 'manual' };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
    init.duplex = 'half';
  }

  let response;
  try {
    response = await fetch(target, init);
  } catch (e) {
    if (retry) {
      log('forward network error, re-resolving origin: ' + e.message);
      await ensureBoot(true).catch(() => {});
      return forwardWebRequest(request, false);
    }
    throw e;
  }
  if (response.status === 401 && retry) {
    log('forward 401 on ' + source.pathname + ' -> refreshing cookie and retrying');
    try { response.body?.cancel(); } catch {}
    await ensureBoot(true);
    return forwardWebRequest(request, false);
  }
  const outgoing = new Headers(response.headers);
  for (const name of WITHHELD_RESPONSE_HEADERS) outgoing.delete(name);
  // /plugins/ 的 URL 带 rev 版本戳，服务端给 immutable 缓存；此前强制 no-store 会每次启动经公网全量重拉约 9MB 插件代码，
  // 是远程启动卡在 "Loading plugins…" 的主要原因。保留服务端缓存头，更新版本时 rev 变化自然失效。
  if (PLUGIN_BUNDLE_PATH.test(source.pathname) && !outgoing.has('cache-control')) {
    outgoing.set('cache-control', 'public, max-age=31536000, immutable');
  }
  return new Response(response.body, { status: response.status, headers: outgoing });
}

// ---- 远程客户端本地桌面文件桥（下载到本机默认下载目录，用本机默认应用/资源管理器打开） ----
function isLocalDesktopBridgeEnabled() {
  try { return prefs.localFileOpen !== false; } catch { return true; }
}

function localSyntheticApps() {
  return [{ id: 'system-default', name: '默认应用', default: true, icon: null }];
}

function rpcOkResponse(rpcId, value) {
  return new Response(JSON.stringify({ type: 'server-response', rpcId: rpcId || '', result: { ok: true, value } }), {
    status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

function rpcErrorResponse(rpcId, message) {
  return new Response(JSON.stringify({
    type: 'server-response',
    rpcId: rpcId || '',
    result: { ok: false, error: { code: 'gateway/internal', message: String(message || '本地打开失败'), details: {} } },
  }), { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

// ---- 本地文件桥：把终端已交付的文件搬到本机，不是通用下载器 ----
const localFileMap = new Map();      // 终端路径 / 坐标 -> 本地路径（仅内存加速）
const localDownloads = new Map();    // token -> 运行态 { cancelled, paused, ... }
let downloadsWindow = null;

const downloadsFile = () => path.join(app.getPath('userData'), 'downloads.json');
const INSTALLER_EXT = /\.(exe|msi|zip|7z|rar|tar|gz)$/i;
const ACTIVE_STATUSES = ['downloading', 'paused', 'done', 'reuse'];

function sanitizeFileName(name) {
  return String(name || 'download').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 180) || 'download';
}
function baseNameOf(p) {
  return String(p || '').split(/[\\/]/).pop() || '';
}
function partPathFor(dlDir, token, name) {
  return path.join(dlDir, '.' + sanitizeFileName(name) + '.' + token + '.part');
}
function loadDownloadTasks() {
  try { const arr = JSON.parse(fs.readFileSync(downloadsFile(), 'utf8')); return Array.isArray(arr) ? arr : []; }
  catch { return []; }
}
function saveDownloadTasks(tasks) {
  try {
    const tmp = downloadsFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(Array.isArray(tasks) ? tasks.slice(0, 100) : [], null, 2), { mode: 0o600 });
    fs.renameSync(tmp, downloadsFile());
  } catch {}
}
let downloadTasksCache = null;
let lastDownloadsEmitAt = 0;
function emitDownloadsUpdate(immediate = false) {
  const now = Date.now();
  if (!immediate && now - lastDownloadsEmitAt < 1000) return;
  lastDownloadsEmitAt = now;
  try {
    if (downloadsWindow && !downloadsWindow.isDestroyed() && !downloadsWindow.webContents.isDestroyed()) {
      downloadsWindow.webContents.send('dsh-downloads:update', downloadTasksCache || loadDownloadTasks());
    }
  } catch {}
}
function taskSnapshot() {
  return downloadTasksCache || loadDownloadTasks();
}
function revealOrOpenLocal(p, action) {
  if (action === 'reveal' || INSTALLER_EXT.test(p)) shell.showItemInFolder(p);
  else { const err = shell.openPath(p); if (err) throw new Error(err); }
}
function localUniqueDownloadPath(fileName) {
  const safe = sanitizeFileName(fileName);
  const dl = app.getPath('downloads');
  const ext = path.extname(safe), stem = path.basename(safe, ext);
  let dest = path.join(dl, safe), i = 0;
  while (fs.existsSync(dest) && i < 9999) { dest = path.join(dl, `${stem} (${++i})${ext}`); }
  return dest;
}

/** 单次落地：进度高频变化节流写盘，状态切换立即写。 */
function createTaskStore(token) {
  if (!downloadTasksCache) downloadTasksCache = loadDownloadTasks();
  const tasks = downloadTasksCache;
  let lastPersistAt = 0;
  const commit = (immediate = false) => {
    const now = Date.now();
    if (!immediate && now - lastPersistAt < 1000) return;
    lastPersistAt = now;
    saveDownloadTasks(tasks);
    emitDownloadsUpdate(immediate);
  };
  return {
    get: () => tasks,
    findByName: (name) => tasks.find(t => t.name === name && ACTIVE_STATUSES.includes(t.status)),
    upsert(patch, immediate = false) {
      const i = tasks.findIndex(t => t.id === token);
      const base = i >= 0 ? tasks[i] : { id: token, createdAt: Date.now(), status: 'downloading' };
      const next = Object.assign({}, base, patch, { updatedAt: Date.now() });
      if (i >= 0) tasks[i] = next; else tasks.unshift(next);
      commit(immediate);
      return next;
    },
    remove() {
      const i = tasks.findIndex(t => t.id === token);
      if (i >= 0) tasks.splice(i, 1);
      commit(true);
    },
    flush: () => commit(true),
  };
}

function findTaskByPath(p) {
  const name = baseNameOf(p);
  return name ? taskSnapshot().find(t => t.name === name && ACTIVE_STATUSES.includes(t.status)) : null;
}
// 客户端重启后，上次运行中的任务已无活跃流，校准为 paused（.part 保留，可继续）
function reconcileDownloadTasks() {
  const tasks = loadDownloadTasks();
  downloadTasksCache = tasks;
  let changed = false;
  for (const t of tasks) {
    if (t.status === 'downloading') { t.status = 'paused'; t.phase = 'paused'; t.updatedAt = Date.now(); changed = true; }
  }
  if (changed) saveDownloadTasks(tasks);
}

function controlDownloadTask(id, op) {
  const key = String(id || '');
  const st = localDownloads.get(key);
  if (st && (op === 'pause' || op === 'cancel')) {
    st[op === 'pause' ? 'paused' : 'cancelled'] = true;
    return true;
  }
  // 任务不在运行态（如客户端重启后）：更新持久化状态，让 UI 不再悬在“下载中”
  const tasks = taskSnapshot();
  const i = tasks.findIndex(t => t.id === key);
  if (i < 0) return false;
  if (op === 'pause') tasks[i] = Object.assign({}, tasks[i], { status: 'paused', phase: 'paused', updatedAt: Date.now() });
  else if (op === 'cancel') tasks[i] = Object.assign({}, tasks[i], { status: 'cancelled', phase: 'cancelled', updatedAt: Date.now() });
  saveDownloadTasks(tasks);
  emitDownloadsUpdate(true);
  return true;
}


async function localDownloadAndOpen({ nasPath, coordinates, action, downloadToken, onProgress }) {
  // 0) 已是本机路径（另存为后的 toast 等），直接操作
  if (nasPath && typeof nasPath === 'string' && !coordinates) {
    const looksLocal = /^[A-Za-z]:[\\/]/.test(nasPath) || /^\\\\/.test(nasPath);
    if (looksLocal && fs.existsSync(nasPath)) {
      revealOrOpenLocal(nasPath, action);
      return { path: nasPath, cached: false, reused: true };
    }
  }

  // 1) 按文件名复用任务：重复点同一卡片不新建任务、不重复下载
  const baseName = baseNameOf(nasPath);
  const existing = baseName ? findTaskByPath(nasPath) : null;
  const token = existing ? existing.id : String(downloadToken || ('dl_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex')));
  if (existing) {
    if (existing.status === 'done' || existing.status === 'reuse') {
      if (existing.localPath && fs.existsSync(existing.localPath)) {
        revealOrOpenLocal(existing.localPath, action);
        return { path: existing.localPath, reused: true };
      }
      // 文件被删：清掉旧完成记录后重新下载
      const tasks = loadDownloadTasks().filter(t => t.id !== existing.id);
      saveDownloadTasks(tasks);
    } else if (localDownloads.has(token)) {
      openDownloadsWindow();
      return { path: existing.localPath || '', reused: true };
    }
  }

  const store = createTaskStore(token);
  const state = () => localDownloads.get(token) || {};
  const emit = (phase, received, total, extra = {}) => {
    if (typeof onProgress === 'function') onProgress({ phase, received, total, ...extra });
  };

  // 2) 内存缓存命中（同一次运行内已下过）
  const mapKey = coordinates ? `${coordinates.sessionId}:${coordinates.seq}:${coordinates.index}` : String(nasPath || '');
  let cached = mapKey ? localFileMap.get(mapKey) : undefined;
  if (!cached && baseName) {
    for (const [k, v] of localFileMap) {
      if (baseNameOf(k) === baseName && fs.existsSync(v)) { cached = v; break; }
    }
  }
  if (cached && !fs.existsSync(cached)) { localFileMap.delete(mapKey); cached = undefined; }
  if (cached && fs.existsSync(cached)) {
    const sz = fs.statSync(cached).size;
    store.upsert({ name: path.basename(cached), localPath: cached, total: sz, received: sz,
      status: 'done', phase: 'reuse', nasPath: String(nasPath || '') }, true);
    revealOrOpenLocal(cached, action);
    return { path: cached, reused: true };
  }

  // 3) 向终端请求字节：同任务已有 .part 时带 Range 续传
  const q = new URLSearchParams();
  if (coordinates) {
    q.set('sessionId', String(coordinates.sessionId));
    q.set('seq', String(coordinates.seq));
    q.set('index', String(coordinates.index));
  } else q.set('path', String(nasPath || ''));
  const dl = app.getPath('downloads');
  const partName = partPathFor(dl, token, existing && existing.name ? existing.name : baseName);
  let resumeFrom = 0;
  try { if (fs.existsSync(partName)) resumeFrom = fs.statSync(partName).size; } catch {}
  const headers = { origin: 'dsh-app://app' };
  if (resumeFrom > 0) headers.range = `bytes=${resumeFrom}-`;
  const req = new Request('dsh-app://app/api/local-file-bytes?' + q.toString(), { method: 'GET', headers });
  const resp = await forwardWebRequest(req);
  if (resp.status === 416 && resumeFrom > 0) {
    // .part 比源文件还大（源文件变了），丢弃这一份重来
    try { fs.unlinkSync(partName); } catch {}
    localDownloads.delete(token);
    return localDownloadAndOpen({ nasPath, coordinates, action, downloadToken: token, onProgress });
  }
  if (!resp.ok) {
    const detail = (await resp.text().catch(() => '')).slice(0, 200);
    store.upsert({ status: 'error', error: `HTTP ${resp.status} ${detail}` }, true);
    throw new Error(`从终端下载文件失败 (HTTP ${resp.status}) ${detail}`);
  }

  const hdr = resp.headers.get('x-dsh-file-name');
  let name = hdr ? (() => { try { return decodeURIComponent(hdr); } catch { return hdr; } })() : baseName;
  name = sanitizeFileName(name);
  const exact = path.join(dl, name);
  const total = Number(resp.headers.get('x-dsh-file-size'))
    || Number((resp.headers.get('content-range') || '').split('/').pop())
    || Number(resp.headers.get('content-length')) || 0;
  const isResume = resumeFrom > 0 && resp.status === 206;
  const append = isResume && partName === partPathFor(dl, token, name);
  const finalPart = append ? partName : partPathFor(dl, token, name);
  localDownloads.set(token, { cancelled: false, paused: false, total, received: append ? resumeFrom : 0, startedAt: Date.now(), name });
  store.upsert({ name, nasPath: String(nasPath || ''), total, received: append ? resumeFrom : 0,
    status: 'downloading', phase: 'downloading', localPath: exact, error: '' }, true);
  emit('downloading', append ? resumeFrom : 0, total, { name });

  // 4) 同名同大小已存在：直接复用
  try { if (fs.existsSync(exact) && total && fs.statSync(exact).size === total) {
    try { fs.unlinkSync(finalPart); } catch {}
    localDownloads.delete(token);
    store.upsert({ status: 'done', phase: 'reuse', received: total, localPath: exact }, true);
    if (mapKey) localFileMap.set(mapKey, exact);
    revealOrOpenLocal(exact, action);
    return { path: exact };
  } } catch {}

  const out = fs.createWriteStream(finalPart, { flags: append ? 'a' : 'w' });
  let received = append ? resumeFrom : 0;
  try {
    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader();
      try {
        while (true) {
          if (state().cancelled) { try { await reader.cancel(); } catch {} throw new Error('已取消下载'); }
          if (state().paused) {
            try { await reader.cancel(); } catch {}
            throw Object.assign(new Error('已暂停下载'), { __paused: true });
          }
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = Buffer.from(value);
          if (!out.write(chunk)) await new Promise((resolve, reject) => {
            out.once('drain', resolve);
            out.once('error', reject);
          });
          received += chunk.length;
          const st = localDownloads.get(token);
          if (st) { st.received = received; st.total = total; }
          const now = Date.now();
          const anchorAt = st && st.speedAnchorAt || now;
          const anchorReceived = st && st.speedAnchorAt ? st.speedAnchorReceived : received;
          const speed = now - anchorAt >= 1500 ? Math.round((received - anchorReceived) / ((now - anchorAt) / 1000)) : (st ? st.speed || 0 : 0);
          if (st && now - anchorAt >= 1500) { st.speedAnchorAt = now; st.speedAnchorReceived = received; }
          store.upsert({ received, total, speed, status: 'downloading', phase: 'downloading' });
          emit('downloading', received, total, { name, speed });
        }
      } finally { try { reader.releaseLock(); } catch {} }
    } else {
      const buf = Buffer.from(await resp.arrayBuffer());
      out.write(buf);
      received = append ? received + buf.length : buf.length;
    }
    await new Promise((resolve, reject) => out.end(e => e ? reject(e) : resolve()));
    if (total && received !== total) throw new Error(`下载不完整（${received}/${total} 字节）`);
    const localPath = localUniqueDownloadPath(name);
    fs.renameSync(finalPart, localPath);
    if (mapKey) localFileMap.set(mapKey, localPath);
    localDownloads.delete(token);
    store.upsert({ status: 'done', phase: 'done', received, total, localPath }, true);
    emit('done', received, total, { name, path: localPath });
    revealOrOpenLocal(localPath, action);
    return { path: localPath };
  } catch (e) {
    try { out.destroy(); } catch {}
    localDownloads.delete(token);
    const paused = Boolean(e && e.__paused);
    // 只有用户主动取消才删除本任务自己的 .part；暂停保留以便续传
    if (!paused) { try { fs.unlinkSync(finalPart); } catch {} }
    store.upsert({ status: paused ? 'paused' : 'cancelled', phase: paused ? 'paused' : 'cancelled',
      received, total, error: paused ? '' : String(e && e.message || e) }, true);
    emit(paused ? 'paused' : 'cancelled', received, total, { name });
    throw e;
  }
}

async function handleLocalDesktopProtocol(url, request) {
  const pathname = url.pathname;
  if (pathname === '/api/present.host' && request.method === 'GET') {
    return Response.json({ name: require('os').hostname(), available: true, fileManager: 'explorer' },
      { headers: { 'cache-control': 'no-store' } });
  }
  if (pathname === '/api/present.open') {
    if (request.method === 'GET') {
      return Response.json(localSyntheticApps(), { headers: { 'cache-control': 'no-store' } });
    }
    if (request.method === 'POST') {
      const sp = url.searchParams;
      const action = sp.get('action') === 'reveal' ? 'reveal' : 'open';
      try {
        await localDownloadAndOpen({
          coordinates: { sessionId: sp.get('sessionId'), seq: Number(sp.get('seq')), index: Number(sp.get('index')) },
          action,
        });
        return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
      } catch (e) {
        log('present.open local bridge error: ' + (e && e.message));
        return new Response(String(e && e.message || e), { status: 502, headers: { 'cache-control': 'no-store' } });
      }
    }
  }
  if (request.method === 'POST' && (pathname === '/api/desktopFiles/canOpen' || pathname === '/api/desktopFiles/applications' || pathname === '/api/desktopFiles/open')) {
    let body = {};
    try { body = await request.json(); } catch {}
    const rpcId = body && typeof body.rpcId === 'string' ? body.rpcId : '';
    if (pathname === '/api/desktopFiles/canOpen') return rpcOkResponse(rpcId, true);
    if (pathname === '/api/desktopFiles/applications') return rpcOkResponse(rpcId, localSyntheticApps());
    // typert RPC 的真实形态：payload.args.request = {path, action/application}；
    // 兼容 args.request / args 对象 / args 数组三种，提取出实际请求对象。
    const rpcArgs = body && body.payload ? body.payload.args : undefined;
    const first = Array.isArray(rpcArgs) ? (rpcArgs[0] || {}) : rpcArgs;
    const reqData = first && typeof first === 'object'
      ? (first.request && typeof first.request === 'object' ? first.request : first) : {};
    const action = reqData.action === 'reveal' ? 'reveal' : 'open';
    try {
      await localDownloadAndOpen({ nasPath: reqData.path, action });
      return rpcOkResponse(rpcId, { opened: true });
    } catch (e) {
      log('desktopFiles.open local bridge error: ' + (e && e.message));
      return rpcErrorResponse(rpcId, e && e.message || e);
    }
  }
  if (pathname === '/__dsh_downloads') {
    openDownloadsWindow();
    return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
  }
  if (pathname === '/__local_copy_path' && request.method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch {}
    // 只查询已下载副本：未下载过就保持终端路径不变，不为“复制路径”凭空下载文件。
    const key = String(body.path || '').trim();
    let cached = key ? localFileMap.get(key) : undefined;
    if (!cached && key) {
      const base = baseNameOf(key);
      for (const [k, v] of localFileMap) {
        if (baseNameOf(k) === base && fs.existsSync(v)) { cached = v; break; }
      }
    }
    return Response.json({ ok: Boolean(cached && fs.existsSync(cached)), path: cached && fs.existsSync(cached) ? cached : key },
      { headers: { 'cache-control': 'no-store' } });
  }
  if (pathname === '/__local_file_open' && request.method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch {}
    const token = String(body.downloadToken || '');
    const emit = (event) => {
      try {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('local-file-download-progress', { downloadToken: token, ...event });
        }
      } catch {}
    };
    try {
      const r = await localDownloadAndOpen({
        nasPath: body.path,
        action: body.action === 'reveal' ? 'reveal' : 'open',
        downloadToken: token,
        onProgress: emit,
      });
      return Response.json({ ok: true, path: r.path }, { headers: { 'cache-control': 'no-store' } });
    } catch (e) {
      log('local_file_open error: ' + (e && e.message));
      return Response.json({ ok: false, error: String(e && e.message || e) }, { status: 200, headers: { 'cache-control': 'no-store' } });
    }
  }
  if (pathname === '/__local_file_cancel' && request.method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch {}
    let token = String(body.downloadToken || '');
    if (!token && body.path) {
      const t = findTaskByPath(body.path);
      if (t && ['downloading', 'paused'].includes(t.status)) token = t.id;
    }
    return Response.json({ ok: controlDownloadTask(token, 'cancel') }, { headers: { 'cache-control': 'no-store' } });
  }
  if (pathname === '/__local_file_task' && request.method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch {}
    const t = findTaskByPath(body.path);
    return Response.json({ exists: Boolean(t), active: Boolean(t && localDownloads.has(t.id)), status: t ? t.status : '',
      received: t ? t.received : 0, total: t ? t.total : 0, speed: t ? (t.speed || 0) : 0 },
      { headers: { 'cache-control': 'no-store' } });
  }
  if (pathname === '/__local_file_pause' && request.method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch {}
    return Response.json({ ok: controlDownloadTask(body.downloadToken, 'pause') }, { headers: { 'cache-control': 'no-store' } });
  }
  return null;
}

const LOCAL_FILE_CLICK_SCRIPT = `(() => {
  if (window.__dshLocalFileClick3) return;
  window.__dshLocalFileClick3 = true;
  const fmtSize = (n) => {
    if (!Number.isFinite(n) || n < 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  };
  const fmtSpeed = (bps) => bps < 1024 * 1024 ? (bps / 1024).toFixed(0) + ' KB/s' : (bps / 1024 / 1024).toFixed(1) + ' MB/s';
  const getPath = (card) => {
    const b = card.querySelector('button[aria-label^="在侧边栏预览"]') || card.querySelector('button[aria-label^="Preview "]') || card.querySelector('button[title]');
    const v = b ? (b.getAttribute('title') || '') : '';
    return (v && (v[0] === '/' || /^[A-Za-z]:[\\\\/]/.test(v))) ? v : '';
  };
  const statusEl = (card) => {
    let el = card.querySelector('[data-dsh-status]');
    if (!el) {
      const actions = card.querySelector('[class*="actions"]');
      if (!actions) return null;
      el = document.createElement('span');
      el.setAttribute('data-dsh-status', '1');
      el.style.cssText = 'font-size:12px;color:#64748b;white-space:nowrap;align-self:center;margin-right:6px';
      actions.insertBefore(el, actions.firstChild);
    }
    return el;
  };
  const menu = () => {
    let m = document.querySelector('[data-dsh-file-menu]');
    if (!m) {
      m = document.createElement('div');
      m.setAttribute('data-dsh-file-menu', '1');
      m.style.cssText = 'position:fixed;z-index:99999;min-width:140px;padding:4px;background:#fff;color:#1f2937;border:1px solid #e2e8f0;border-radius:8px;box-shadow:0 8px 24px rgba(15,23,42,.18);display:none;font-size:13px';
      m.innerHTML = '<button type="button" data-dsh-act="pause" style="display:block;width:100%;text-align:left;border:0;background:transparent;padding:7px 10px;border-radius:5px;cursor:pointer;color:#1f2937">暂停下载</button>'
        + '<button type="button" data-dsh-act="cancel" style="display:block;width:100%;text-align:left;border:0;background:transparent;padding:7px 10px;border-radius:5px;cursor:pointer;color:#1f2937">取消下载</button>'
        + '<button type="button" data-dsh-act="manager" style="display:block;width:100%;text-align:left;border:0;background:transparent;padding:7px 10px;border-radius:5px;cursor:pointer;color:#1f2937">下载管理</button>';
      document.body.appendChild(m);
      m.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-dsh-act]'); if (!b) return;
        e.preventDefault(); e.stopPropagation();
        const act = b.dataset.dshAct, path = m.dataset.path || '';
        if (act === 'manager') fetch('dsh-app://app/__dsh_downloads').catch(() => {});
        else {
          const route = act === 'pause' ? '/__local_file_pause' : '/__local_file_cancel';
          fetch(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path }) }).catch(() => {});
        }
        m.style.display = 'none';
      }, true);
    }
    return m;
  };
  // 单一数据源：每 500ms 轮询任务状态，卡片与管理窗口读同一份 speed / received / total
  const poll = (path, onTick) => {
    let timer = null;
    const tick = () => fetch('/__local_file_task', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path }) })
      .then(r => r.json()).then(t => {
        onTick(t);
        if (t && t.active) timer = setTimeout(tick, 500);
      }).catch(() => { timer = setTimeout(tick, 1500); });
    tick();
    return () => { if (timer) clearTimeout(timer); };
  };
  const fmtTask = (t, isInstaller) => {
    if (!t || !t.exists) return '';
    if (t.status === 'done' || t.status === 'reuse') return isInstaller ? '已下载' : '已打开';
    if (t.status === 'paused') return '已暂停';
    if (t.status === 'cancelled' || t.status === 'error') return '已停止';
    const pct = t.total ? Math.min(100, (t.received / t.total) * 100) : 0;
    return pct.toFixed(0) + '%' + (t.speed > 0 ? (' · ' + fmtSpeed(t.speed)) : '');
  };
  document.addEventListener('click', (ev) => {
    try {
      const t = ev.target;
      if (!t || typeof t.closest !== 'function') return;
      if (t.closest('[data-dsh-file-menu]')) return;
      const m = document.querySelector('[data-dsh-file-menu]');
      if (m) m.style.display = 'none';
      if (ev.button !== 0 || ev.defaultPrevented) return;
      const card = t.closest('[data-presented-file]');
      if (!card) return;
      const previewBtn = card.querySelector('button[aria-label^="在侧边栏预览"]')
        || card.querySelector('button[aria-label^="Preview "]') || card.querySelector('button[title]');
      const nasPath = getPath(card);
      if (!nasPath) return;
      const clickedBtn = t.closest('button');
      if (clickedBtn && clickedBtn !== previewBtn && clickedBtn.closest('[class*="actions"], [data-open-target]')) {
        ev.preventDefault(); ev.stopPropagation(); ev.stopImmediatePropagation();
        const mm = menu();
        mm.dataset.path = nasPath;
        const r = clickedBtn.getBoundingClientRect();
        mm.style.left = Math.max(8, Math.min(window.innerWidth - 155, r.right - 140)) + 'px';
        mm.style.top = Math.min(window.innerHeight - 130, r.bottom + 6) + 'px';
        fetch('/__local_file_task', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: nasPath }) })
          .then(x => x.json()).then(x => {
            mm.querySelector('[data-dsh-act="pause"]').style.display = (x && x.active) ? 'block' : 'none';
            mm.querySelector('[data-dsh-act="cancel"]').style.display = (x && x.active) ? 'block' : 'none';
            mm.style.display = 'block';
          }).catch(() => { mm.style.display = 'block'; });
        return;
      }
      if (clickedBtn !== previewBtn) return;
      ev.preventDefault(); ev.stopPropagation(); ev.stopImmediatePropagation();
      const isInstaller = /\\.(exe|msi|zip|7z|rar|tar|gz)$/i.test(nasPath);
      const token = 'dl_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
      const el = statusEl(card);
      if (el) el.textContent = '准备中…';
      fetch('/__local_file_task', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: nasPath }) })
        .then(r => r.json()).then(ex => {
          if (ex && ex.exists) {
            if (el) el.textContent = fmtTask(ex, isInstaller);
            if (ex.active) poll(nasPath, x => { if (el && x && x.active) el.textContent = fmtTask(x, isInstaller); });
            else fetch('dsh-app://app/__dsh_downloads').catch(() => {});
            return null;
          }
          return fetch('/__local_file_open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: nasPath, action: 'open', downloadToken: token }) }).then(r => r.json()).then(res => {
            if (res && res.ok) poll(nasPath, x => {
              if (el && x && x.active) el.textContent = fmtTask(x, isInstaller);
              else if (el && x && x.exists) {
                el.textContent = fmtTask(x, isInstaller);
                setTimeout(() => { el.textContent = ''; }, 8000);
              }
            });
            else if (el) el.textContent = '下载失败：' + ((res && res.error) || '未知错误');
          });
        }).catch(err => { if (el) el.textContent = '下载失败：' + (err && err.message || err); });
    } catch {}
  }, true);
})();`;

const LOCAL_COPY_PATH_SCRIPT = `(() => {
  if (window.__dshLocalCopyPath) return;
  window.__dshLocalCopyPath = true;
  const REMOTE_PATH_RE = new RegExp('^(\/[A-Za-z]:\/|[A-Za-z]:[\\\\/]|\\\\\\\\|\/harness\/|\/volume[0-9]*\/)', 'i');
  const orig = navigator.clipboard && navigator.clipboard.writeText;
  if (typeof orig !== 'function') return;
  navigator.clipboard.writeText = function (text, ...rest) {
    try {
      const s = String(text || '').trim();
      if (REMOTE_PATH_RE.test(s) && !s.includes(String.fromCharCode(10)) && !s.includes(String.fromCharCode(13)) && s.length < 1000) {
        return fetch('/__local_copy_path', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: s }),
        }).then(r => r.json()).then(res => orig.call(navigator.clipboard, res && res.ok ? res.path : text, ...rest))
          .catch(() => orig.call(navigator.clipboard, text, ...rest));
      }
    } catch {}
    return orig.call(navigator.clipboard, text, ...rest);
  };
})();`;

async function serveWebDocument(request, root) {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 });
  const url = new URL(request.url);
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { return new Response(null, { status: 400 }); }
  const target = path.resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
  const directory = path.resolve(root);
  if (target !== directory && !target.startsWith(directory + path.sep)) return new Response(null, { status: 403 });
  let body;
  try { body = await fsp.readFile(target); }
  catch (e) { if (e.code === 'ENOENT') return new Response(null, { status: 404 }); log('static read err ' + target + ': ' + e.message); return new Response(null, { status: 500 }); }
  const out = pathname === '/' || pathname === '/index.html'
    ? body.toString().replace(/<head[^>]*>/i, (open) => open + '<script>globalThis.__DSH_BOOT_READY__ = Promise.withResolvers()</script>')
    : new Uint8Array(body);
  return new Response(request.method === 'HEAD' ? null : out, {
    status: 200,
    headers: { 'content-type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-cache' },
  });
}

function hasLocalFrontendFile(root, pathname) {
  try {
    const p = path.resolve(root, '.' + pathname);
    return p.startsWith(path.resolve(root) + path.sep) && fs.statSync(p).isFile();
  } catch { return false; }
}

// ---------- Local loopback proxy (http://127.0.0.1:<free port>) ----------
// Browser connects to loopback only; this proxy attaches the fresh brain Cookie and
// correct Origin to both HTTP requests and WebSocket upgrades to the real NAS brain.
function startLoopbackProxy() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      (async () => {
        const active = await ensureActiveOrigin().catch(() => null);
        if (!active) throw new Error('terminal not ready');
        const target = new URL(active.origin);
        const isHttps = target.protocol === 'https:';
        const mod = isHttps ? https : http;
        const reqOrigin = req.headers.origin || 'dsh-app://app';
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'access-control-allow-origin': reqOrigin,
            'access-control-allow-credentials': 'true',
            'access-control-allow-methods': req.headers['access-control-request-method'] || 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
            'access-control-allow-headers': req.headers['access-control-request-headers'] || '*',
            'access-control-max-age': '86400',
          });
          res.end();
          return;
        }
        const headers = Object.assign({}, req.headers);
        const isOAuthCallback = new URL(req.url || '/', 'http://127.0.0.1').pathname === '/oauth/callback';
        for (const h of ['host', 'cookie', 'origin', 'referer', 'connection', 'content-length', 'sec-fetch-site']) delete headers[h];
        // DSH 的账号登录回调按请求 Host 识别 callbackOrigin（如 127.0.0.1:58219），
        // 必须原样保留 Host，否则 NAS 端匹配不到 oauth/callback 钩子而返回 404。
        headers.host = isOAuthCallback ? (req.headers.host || target.host) : target.host;
        headers.cookie = active.cookie;
        if (!isOAuthCallback && (req.headers.origin || req.headers.referer)) headers.origin = target.origin;
        const proxyReq = mod.request({
          hostname: target.hostname,
          port: Number(target.port || (isHttps ? 443 : 80)),
          method: req.method,
          path: req.url,
          headers,
        }, (pr) => {
          if (pr.statusCode === 401) { ensureBoot(true).catch(() => {}); }
          const outHeaders = Object.assign({}, pr.headers, {
            'access-control-allow-origin': reqOrigin,
            'access-control-allow-credentials': 'true',
          });
          res.writeHead(pr.statusCode || 502, outHeaders);
          pr.pipe(res);
        });
        proxyReq.on('error', (e) => {
          log('loopback http proxy err: ' + e.message);
          if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'loopback proxy error', detail: e.message }));
        });
        req.pipe(proxyReq);
      })().catch((e) => {
        log('loopback handler err: ' + e.message);
        try { res.writeHead(500); res.end(); } catch {}
      });
    });

    server.on('upgrade', (req, clientSocket, head) => {
      (async () => {
        const active = await ensureActiveOrigin().catch(() => null);
        if (!active) throw new Error('terminal not ready');
        const target = new URL(active.origin);
        const isHttps = target.protocol === 'https:';
        const port = Number(target.port || (isHttps ? 443 : 80));
        const up = isHttps
          ? tls.connect({ host: target.hostname, port, servername: target.hostname })
          : net.connect({ host: target.hostname, port });
        const timer = setTimeout(() => { try { up.destroy(); clientSocket.destroy(); } catch {} }, 15000);
        up.on('connect', () => {
          clearTimeout(timer);
          const lines = [`${req.method} ${req.url} HTTP/1.1`];
          const setHeaders = new Map();
          for (const [k, v] of Object.entries(req.headers)) {
            const kl = k.toLowerCase();
            if (['host', 'origin', 'cookie', 'sec-fetch-site'].includes(kl)) continue;
            setHeaders.set(kl, `${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
          }
          setHeaders.set('host', `Host: ${target.host}`);
          setHeaders.set('origin', `Origin: ${target.origin}`);
          setHeaders.set('cookie', `Cookie: ${active.cookie}`);
          for (const line of setHeaders.values()) lines.push(line);
          up.write(lines.join('\r\n') + '\r\n\r\n');
          if (head && head.length) up.write(head);

          // Once upstream sends response headers (101 or error), forward status+headers then pipe raw
          let buf = Buffer.alloc(0);
          const onData = (chunk) => {
            buf = Buffer.concat([buf, chunk]);
            const idx = buf.indexOf('\r\n\r\n');
            if (idx < 0) return;
            up.removeListener('data', onData);
            const headerPart = buf.subarray(0, idx + 4);
            const statusLine = headerPart.toString('latin1').split('\r\n')[0] || '';
            if (statusLine.includes(' 401 ') || statusLine.includes(' 403 ')) {
              log('loopback WS handshake rejected: ' + statusLine + ' -> refreshing boot cookie');
              ensureBoot(true).catch(() => {});
            }
            clientSocket.write(headerPart);
            const rest = buf.subarray(idx + 4);
            if (rest.length) clientSocket.write(rest);
            up.pipe(clientSocket);
            clientSocket.pipe(up);
          };
          up.on('data', onData);
        });
        up.on('error', (e) => {
          clearTimeout(timer);
          log('loopback ws upstream err: ' + e.message);
          try { clientSocket.destroy(); } catch {}
        });
        clientSocket.on('error', () => { try { up.destroy(); } catch {} });
        clientSocket.on('close', () => { try { up.destroy(); } catch {} });
      })().catch(() => { try { clientSocket.destroy(); } catch {} });
    });

    server.listen(0, '127.0.0.1', () => {
      loopbackOrigin = `http://127.0.0.1:${server.address().port}`;
      log('Loopback proxy listening on ' + loopbackOrigin);
      resolve(loopbackOrigin);
    });
    server.on('error', reject);
    ctx_disposers.push(() => { try { server.close(); } catch {} });
  });
}
const ctx_disposers = [];

// ---------- Windows native input / screenshot helper ----------
let psProc = null;
let psReady = false;
const helperPending = new Map();
let psLineBuf = '';
let pendingWrites = [];
const PC_HELPER_IDLE_MS = 60000;
let helperIdleTimer = null;

function clearHelperIdleTimer() {
  if (helperIdleTimer) { clearTimeout(helperIdleTimer); helperIdleTimer = null; }
}

function stopHelper(reason) {
  clearHelperIdleTimer();
  if (psProc && !psProc.killed) {
    try { psProc.kill(); } catch {}
    log('PC helper stop requested: ' + (reason || 'manual'));
  }
  psProc = null;
  psReady = false;
  pendingWrites = [];
  for (const [, p] of helperPending) { clearTimeout(p.timer); p.reject(new Error('PC helper stopped')); }
  helperPending.clear();
}

function scheduleHelperIdleStop() {
  clearHelperIdleTimer();
  helperIdleTimer = setTimeout(() => {
    stopHelper('idle ' + Math.round(PC_HELPER_IDLE_MS / 1000) + 's auto-close');
  }, PC_HELPER_IDLE_MS);
  if (helperIdleTimer && typeof helperIdleTimer.unref === 'function') helperIdleTimer.unref();
}

function flushHelperWrites() {
  if (!psProc || !psReady) return;
  const batch = pendingWrites.splice(0);
  for (const line of batch) {
    try { psProc.stdin.write(line + '\n', 'utf8'); } catch (e) { log('helper write err: ' + e.message); }
  }
}

function startHelper() {
  if (process.platform !== 'win32') return;
  if (psProc && !psProc.killed) return;
  psReady = false;
  psLineBuf = '';
  const scriptPath = path.join(__dirname, 'pc-helper.ps1');
  psProc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', scriptPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const proc = psProc;
  log('PC helper spawned on demand pid=' + proc.pid);
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    psLineBuf += chunk;
    let idx;
    while ((idx = psLineBuf.indexOf('\n')) >= 0) {
      const line = psLineBuf.slice(0, idx).replace(/\r$/, '');
      psLineBuf = psLineBuf.slice(idx + 1);
      if (line === 'READY') { psReady = true; log('PC helper READY'); flushHelperWrites(); continue; }
      if (line.startsWith('RESULT:')) {
        try {
          const obj = JSON.parse(line.slice(7));
          const p = helperPending.get(obj.id);
          if (p) { helperPending.delete(obj.id); clearTimeout(p.timer); p.resolve(obj); }
        } catch (e) { log('helper result parse err: ' + e.message); }
      } else if (line.trim()) log('helper stdout: ' + line.slice(0, 300));
    }
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => log('helper stderr: ' + String(d).slice(0, 500)));
  proc.on('exit', (code) => {
    log('PC helper exited code=' + code);
    if (psProc === proc) { psProc = null; psReady = false; }
    pendingWrites = [];
    for (const [, p] of helperPending) { clearTimeout(p.timer); p.reject(new Error('PC helper exited')); }
    helperPending.clear();
    // 不在退出时自动重拉：由 终端的下一次控制任务按需拉起。
  });
}

function execHelper(command, timeoutMs = 35000) {
  return new Promise((resolve, reject) => {
    clearHelperIdleTimer();
    if (!psProc || psProc.killed) startHelper();
    const id = command.id || crypto.randomUUID();
    const timer = setTimeout(() => {
      helperPending.delete(id);
      reject(new Error('PC helper command timeout: ' + command.action));
    }, timeoutMs);
    helperPending.set(id, { resolve, reject, timer });
    pendingWrites.push(JSON.stringify({ ...command, id }));
    flushHelperWrites();
  });
}

async function runScreenshotJob(job) {
  // PowerShell 助手只把截图保存到临时文件，base64 在这里完成（规避 AMSI 的截屏+base64 误报）。
  const tmpPath = path.join(os.tmpdir(), `dsh-pc-shot-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.jpg`);
  try {
    const res = await execHelper({ ...job, action: 'screenshot', savePath: tmpPath, id: job.jobId }, 35000);
    if (!res.ok) return res;
    const data = await fsp.readFile(tmpPath);
    return { ...res, jpegBase64: data.toString('base64') };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  } finally {
    try { await fsp.unlink(tmpPath); } catch {}
  }
}

let pcAgentState = { running: false, lastOk: 0, consecutiveErrors: 0 };
let refreshTrayMenu = () => {};

function helperStatusText() {
  return (psProc && !psProc.killed) ? '运行中（空闲自动关闭）' : '未运行（终端使用时自动启动）';
}

async function startPcAgent() {
  if (pcAgentState.running) return;
  pcAgentState.running = true;
  log('Lightweight PC command poller starting (PowerShell helper starts on demand only)');
  while (!isQuitting) {
    try {
      const origin = normalizeOriginUrl(hostUrl || await resolveBrainOrigin());
      if (!origin) { await new Promise(r => setTimeout(r, 5000)); continue; }
      const r = await fetch(`${origin}/__brain_shell__/pc/poll`, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          hostname: os.hostname(), device: config.deviceLabel, version: 2,
          screen: screen.getPrimaryDisplay().size,
          helperRunning: Boolean(psProc && !psProc.killed),
          onDemand: true,
        }),
        signal: AbortSignal.timeout(32000),
      });
      if (r.status === 401 || r.status === 403) {
        log('pc poll unauthorized (device revoked or unpaired)');
        promptPairing({ reason: '设备授权已失效或被撤销，请重新配对' }).catch(() => {});
        await new Promise(r => setTimeout(r, 30000));
        continue;
      }
      if (!r.ok) {
        log('pc poll HTTP ' + r.status);
        await new Promise(r => setTimeout(r, 4000));
        continue;
      }
      pcAgentState.lastOk = Date.now();
      pcAgentState.consecutiveErrors = 0;
      const data = await r.json();
      const incoming = Array.isArray(data && data.notifications) ? data.notifications : [];
      for (const notification of incoming) showBrainNotification(notification);
      const job = data && data.job;
      if (!job) continue;

      log('PC job received: ' + job.action + ' ' + job.jobId);
      let result;
      try {
        if (job.action === 'start') {
          if (process.platform === 'win32') {
            clearHelperIdleTimer();
            if (!psProc || psProc.killed) startHelper();
            scheduleHelperIdleStop();
            result = { ok: true, summary: '电脑控制助手已启动（约 60 秒无操作自动关闭）' };
          } else {
            result = { ok: false, error: '当前平台不支持电脑桌面控制：' + process.platform };
          }
        } else if (job.action === 'stop' || job.action === 'close') {
          stopHelper('brain command');
          result = { ok: true, summary: '电脑控制助手已关闭（PowerShell 已结束；轻量通道继续在线）' };
        } else {
          clearHelperIdleTimer();
          if (job.action === 'launch' && /^https?:\/\//i.test(job.path || '')) {
            await shell.openExternal(job.path);
            result = { ok: true, summary: '已在电脑默认浏览器打开网址：' + job.path };
          } else if (process.platform !== 'win32') {
            result = { ok: false, error: '当前运行平台不支持 Windows 桌面控制：' + process.platform };
          } else if (job.action === 'screenshot') {
            result = await runScreenshotJob(job);
          } else {
            result = await execHelper({ ...job, id: job.jobId, maxWidth: 1280 }, 35000);
          }
          scheduleHelperIdleStop();
        }
      } catch (e) {
        result = { ok: false, error: String(e && e.message || e) };
        if (job.action !== 'stop' && job.action !== 'close') scheduleHelperIdleStop();
      }
      try {
        await fetch(`${origin}/__brain_shell__/pc/result`, {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ jobId: job.jobId, ok: result.ok !== false, result }),
          signal: AbortSignal.timeout(20000),
        });
      } catch (e) { log('post result error: ' + e.message); }
    } catch (e) {
      pcAgentState.consecutiveErrors += 1;
      if (pcAgentState.consecutiveErrors >= 3 && !config.brainOrigin) {
        bootPromise = null;
        cookiesByOrigin = Object.create(null);
      }
      await new Promise(r => setTimeout(r, 2500));
    }
  }
  pcAgentState.running = false;
  stopHelper('app quitting');
}

// ---------- IPC handlers matching official DESKTOP_IPC / PLATFORM_IPC ----------
function assertAppSender(event) {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
    throw new Error('dsh native: rejected IPC from unowned sender');
  }
  if (!event.senderFrame.url.startsWith('dsh-app://app')) throw new Error('dsh native: rejected IPC origin ' + event.senderFrame.url);
  return mainWindow;
}

function shortcutsFile() { return path.join(app.getPath('userData'), 'shortcuts.json'); }
let shortcutDoc = { schemaVersion: 2, profiles: { 'desktop:windows': {} } };
let shortcutSequence = 1;
function loadShortcutDoc() {
  try {
    const j = JSON.parse(fs.readFileSync(shortcutsFile(), 'utf8'));
    if (j && j.document && j.document.profiles) {
      shortcutDoc = j.document;
      currentShortcutRevision = j.revision || currentShortcutRevision;
      shortcutSequence = j.sequence || 1;
    }
  } catch {}
}
function saveShortcutDoc() {
  fs.writeFileSync(shortcutsFile(), JSON.stringify({ revision: currentShortcutRevision, sequence: shortcutSequence, document: shortcutDoc }, null, 2), 'utf8');
}
function shortcutSnapshot() {
  const prof = shortcutDoc.profiles['desktop:windows'] || {};
  return {
    status: 'ready',
    revision: currentShortcutRevision,
    sequence: shortcutSequence,
    document: shortcutDoc,
    error: null,
    usingDefaults: Object.keys(prof).length === 0,
  };
}
function readDeviceInfo() {
  return [`platform=${process.platform}`, `os=${process.getSystemVersion()}`, `app_arch=${process.arch}`, `cpu=${os.cpus()[0]?.model || ''}`, `memory_gib=${(os.totalmem() / 1024 ** 3).toFixed(1)}`].join('; ');
}

function showAboutDialog() {
  dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: '关于 DS Harness Cloud',
    message: 'DS Harness Cloud',
    detail: `版本：v${app.getVersion()}\n设备：${device && device.name ? device.name : '尚未配对'}\n界面协议：dsh-app://app（本地官方前端 + 转发 DSH 终端）\n连接 DSH 终端：${brainOrigin || config.brainOrigin}\n控制通道：终端按需控制（助手空闲自动关闭）\n会话与模型在终端；工作文件按工作区位置保存（终端或本机文件夹工作区）。`,
    buttons: ['确定'],
  });
}

async function showGpuStatus(parent = mainWindow) {
  let detail = '';
  try {
    let status = app.getGPUFeatureStatus();
    // GPU 进程初始化需要一点时间；刚启动就点托盘时可能还是 disabled_software，稍等再查一次。
    if (String(status.gpu_compositing || '').startsWith('disabled') && process.uptime() < 15) {
      await new Promise(resolve => setTimeout(resolve, 3000));
      status = app.getGPUFeatureStatus();
    }
    detail = Object.entries(status).map(([k, v]) => `${k}: ${v}`).join('\n');
    const info = await app.getGPUInfo('complete');
    const attrs = info && info.auxAttributes ? info.auxAttributes : {};
    const devices = (info && Array.isArray(info.gpuDevice)) ? info.gpuDevice : [];
    const active = devices.find(d => d.active) || devices[0];
    const gpu = (active && (active.deviceString || active.deviceId)) || attrs.glRenderer || '未知';
    detail += `\n\nGPU: ${gpu}`;
    if (attrs.glImplementationParts) detail += `\nGL: ${attrs.glImplementationParts}`;
    detail += `\ninProcessGpu: ${attrs.inProcessGpu}  sandboxed: ${attrs.sandboxed}  initMs: ${attrs.initializationTime}`;
    if (attrs.glRenderer) detail += `\n渲染器: ${attrs.glRenderer}`;
    if (attrs.glVersion) detail += `\n驱动: ${attrs.glVersion}`;
  } catch (e) {
    detail = String(e && e.message || e);
  }
  detail += '\n\n硬件加速默认开启（ignore-gpu-blocklist + GPU 光栅化）。如遇花屏/卡顿，可设置环境变量 DSH_CLOUD_SOFTWARE_GL=1 后重启关闭。';
  await dialog.showMessageBox(parent || mainWindow, { type: 'info', title: 'DS Harness Cloud - GPU 硬件加速', message: 'GPU 硬件加速状态', detail, buttons: ['确定'] });
}

// ---------- Device pairing window ----------
let pairingWindow = null;
let pairingPromise = null;
let pairingReason = '';
let pairingOutcome = false;

function promptPairing({ reason = '' } = {}) {
  if (pairingWindow) { try { pairingWindow.focus(); } catch {} return pairingPromise; }
  pairingReason = reason;
  pairingOutcome = false;
  pairingPromise = new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => { if (settled) return; settled = true; resolve(ok); };
    pairingWindow = new BrowserWindow({
      width: 480,
      height: 470,
      resizable: false,
      minimizable: false,
      maximizable: false,
      show: false,
      title: 'DS Harness Cloud - 设备配对',
      icon: path.join(__dirname, 'icon.png'),
      webPreferences: {
        preload: path.join(__dirname, 'pairing-preload.cjs'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    pairingWindow.setMenu(null);
    pairingWindow.once('ready-to-show', () => { if (pairingWindow) pairingWindow.show(); });
    pairingWindow.on('closed', () => { pairingWindow = null; finish(pairingOutcome); });
    pairingWindow.loadFile(path.join(__dirname, 'pairing.html')).catch((e) => log('pairing window load err: ' + e.message));
  }).then(async (ok) => {
    pairingPromise = null;
    if (!ok) return false;
    try {
      await ensureBoot(true);
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reloadIgnoringCache();
      return true;
    } catch (e) {
      log('boot after pairing failed: ' + (e && e.message || e));
      try { dialog.showErrorBox('DS Harness Cloud', '配对已保存，但连接终端失败：' + (e && e.message || e)); } catch {}
      return false;
    }
  });
  return pairingPromise;
}

function installPairingIpc() {
  const fromPairingWindow = (event) => Boolean(pairingWindow && !pairingWindow.isDestroyed() && event.sender === pairingWindow.webContents);
  ipcMain.handle('dsh-pair:info', (event) => {
    if (!fromPairingWindow(event)) throw new Error('dsh native: rejected pairing IPC');
    return {
      deviceName: os.hostname(),
      appVersion: app.getVersion(),
      platform: process.platform,
      pairedName: device && device.name ? device.name : '',
      reason: pairingReason,
      publicOrigin: normalizeOriginUrl(config.publicOrigin),
      lanOrigin: normalizeOriginUrl(config.lanOrigin),
      sshPort: readTunnelSshTarget().port || '22',
    };
  });
  ipcMain.handle('dsh-pair:submit', async (event, payload) => {
    if (!fromPairingWindow(event)) throw new Error('dsh native: rejected pairing IPC');
    const code = String((payload && payload.code) || '').trim();
    const name = String((payload && payload.name) || '').trim();
    const inputOrigin = normalizeOriginUrl(payload && payload.origin);
    const loginUrl = String((payload && payload.loginUrl) || '').trim();
    const tokenLogin = Boolean(loginUrl && /[?&]token=[A-Za-z0-9_-]{16,}/.test(loginUrl));
    if (!tokenLogin && !code) throw new Error('请输入配对码');
    // 按地址性质存入对应栏：局域网 IP 存 lanOrigin，公网域名存 publicOrigin，不再一律写进 publicOrigin。
    if (inputOrigin) {
      const u = new URL(inputOrigin);
      const isLan = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/.test(u.hostname);
      saveLocalConfig(isLan ? { lanOrigin: inputOrigin } : { publicOrigin: inputOrigin });
    }
    const origin = await resolveBrainOrigin();
    if (!origin) throw new Error('请填写终端的公网地址或局域网地址');
    let tunnelPublicKey = '';
    try { tunnelPublicKey = await ensureLocalTunnelKey(); }
    catch (e) { log('ensure local tunnel key failed: ' + (e && e.message)); }
    const pairBody = {
      deviceName: name || os.hostname(),
      platform: process.platform,
      appVersion: app.getVersion(),
      hostname: os.hostname(),
      tunnelPublicKey,
      sshTarget: (() => {
        const saved = readTunnelSshTarget();
        const user = String(saved.sshUser || config.sshUser || '').trim();
        if (!user) return '';
        try { return `${user}@${new URL(inputOrigin || origin).hostname}`; } catch { return ''; }
      })(),
      sshPort: readTunnelSshTarget().port || '22',
    };
    const endpoint = tokenLogin ? '/__brain_shell__/pair/by-token' : '/__brain_shell__/pair';
    const r = await fetch(`${origin}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(tokenLogin ? { ...pairBody, loginUrl } : { ...pairBody, code }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.ok) throw new Error(data.error || `配对失败（HTTP ${r.status}）`);
    device = pairing.saveDevice(userDataDir, {
      deviceId: data.deviceId,
      name: data.name || name || os.hostname(),
      token: data.token,
      pairedAt: Date.now(),
    });
    log('paired device: ' + device.name + ' (' + device.deviceId + ')');
    bootPromise = null;
    cookiesByOrigin = Object.create(null);
    pairingOutcome = true;
    if (pairingWindow && !pairingWindow.isDestroyed()) pairingWindow.close();
    return { ok: true, name: device.name };
  });
  ipcMain.handle('dsh-pair:cancel', (event) => {
    if (!fromPairingWindow(event)) throw new Error('dsh native: rejected pairing IPC');
    if (pairingWindow && !pairingWindow.isDestroyed()) pairingWindow.close();
    return true;
  });
}

let mainWindow = null;
let settingsWindow = null;
let tray = null;
let isQuitting = false;
let currentShortcutRevision = crypto.randomUUID();
let rendererRecovery = null;
let recoveryNavExpected = false;
let e2eServer = null;

const browserGuests = new DesktopBrowserGuests({
  sessionApi: session,
  appApi: app,
  hostOrigins: () => [...new Set([config && config.lanOrigin, config && config.publicOrigin, config && config.brainOrigin, brainOrigin].map(normalizeOriginUrl).filter(Boolean))],
  openRequestChannel: 'dsh-desktop:browser-open-requested',
  log: (...args) => log('[browser-guests]', ...args),
});

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) createMainWindow();
  else { mainWindow.show(); mainWindow.focus(); }
}

const notifier = notifications.createNotifier({
  show: ({ title, body, silent, onClick }) => {
    if (!Notification.isSupported()) return false;
    try {
      const n = new Notification({ title, body, silent });
      if (onClick) n.on('click', onClick);
      n.show();
      return true;
    } catch { return false; }
  },
  enabled: () => prefs.taskNotifications !== false,
  silent: () => prefs.notificationSound === false,
});

function showDesktopNotification(title, body) {
  return notifier.notify({ title, body }, focusMainWindow).shown;
}

/** 大脑通过 /__brain_shell__/pc/poll 下发的任务通知（回合/定时任务完成或失败）。 */
function showBrainNotification(notification) {
  const copy = notifications.notificationCopy(notification, app.getLocale());
  const result = notifier.notify(copy, focusMainWindow);
  log(`[notify] brain notification outcome=${(notification && notification.outcome) || 'custom'} shown=${result.shown}${result.reason ? ' reason=' + result.reason : ''}`);
  return result.shown;
}

function crashDumpSummary() {
  try {
    const dir = app.getPath('crashDumps');
    const walk = (rel, depth, acc) => {
      let entries = [];
      try { entries = fs.readdirSync(path.join(dir, rel)); } catch { return; }
      for (const name of entries) {
        const r = rel ? path.join(rel, name) : name;
        try {
          const st = fs.statSync(path.join(dir, r));
          if (st.isDirectory() && depth < 2) walk(r, depth + 1, acc);
          else if (st.isFile() && name.endsWith('.dmp')) acc.push(st.mtimeMs);
        } catch {}
      }
    };
    const times = [];
    walk('', 0, times);
    times.sort((a, b) => b - a);
    return { count: times.length, latest: times.length ? new Date(times[0]).toISOString() : null, path: dir };
  } catch { return { count: 0, latest: null, path: '' }; }
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function buildShellRecoveryHtml(detail = '') {
  const note = detail ? `<p class="note">原因：${escapeHtml(detail)}</p>` : '';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>需要重新连接</title><style>
    :root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:14px/1.6 "Microsoft YaHei",system-ui,sans-serif;background:#f5f7fb;color:#1f2430}
    .card{max-width:520px;padding:32px;background:#fff;border:1px solid #e6e9f0;border-radius:16px}h1{margin:0 0 10px;font-size:19px}p{color:#6b7280;margin:0 0 18px}
    .actions{display:flex;flex-direction:column;gap:10px}.btn{display:block;text-align:center;padding:10px 14px;border-radius:10px;text-decoration:none;background:#2563eb;color:#fff;font-weight:600}
    .btn.ghost{background:transparent;color:#2563eb;border:1px solid #cbd5e1}.note{font-size:12px;word-break:break-all}
    @media(prefers-color-scheme:dark){body{background:#14161a;color:#e8ebf2}.card{background:#1c1f26;border-color:#2a2f3a}.btn.ghost{color:#9ab6ff;border-color:#3a4250}}
  </style></head><body><div class="card">
    <h1>客户端界面未能正常加载</h1>
    <p>日志已写入本地 main.log。你可以选择重连终端或切换线路恢复；终端上的任务与数据不受影响。</p>
    ${note}
    <div class="actions">
      <a class="btn" href="dsh-app://app/">重新加载</a>
      <a class="btn ghost" href="dsh-app://app/__shell_reconnect?mode=auto">自动选路重新连接</a>
      <a class="btn ghost" href="dsh-app://app/__shell_reconnect?mode=lan">改用内网线路重连</a>
      <a class="btn ghost" href="dsh-app://app/__shell_reconnect?mode=public">改用公网线路重连</a>
    </div>
  </div></body></html>`;
}

function loadShellRecoveryPage(detail = '') {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const target = 'dsh-app://app/__shell_recovery.html' + (detail ? '?detail=' + encodeURIComponent(String(detail).slice(0, 200)) : '');
  mainWindow.webContents.loadURL(target).catch(e => log('load recovery page err: ' + e.message));
}

function windowStateFile() { return path.join(userDataDir, 'window-state.json'); }

function persistMainWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const st = windowState.captureWindowState(mainWindow);
  if (st) windowState.writeWindowState(fs, windowStateFile(), st);
}

/** 设置窗口每次读写都拿这份快照：偏好 + 当前运行状态。 */
function settingsSnapshot() {
  return {
    prefs: { ...prefs },
    runtime: {
      version: app.getVersion(),
      electron: process.versions.electron,
      platform: process.platform,
      host: brainOrigin || (config && (config.brainOrigin || config.lanOrigin)) || '',
      lanOrigin: (config && config.lanOrigin) || '',
      publicOrigin: (config && config.publicOrigin) || '',
      sshUser: readTunnelSshTarget().sshUser || config.sshUser || '',
      sshPort: readTunnelSshTarget().port || '22',
      deviceInfo: readDeviceInfo(),
      userData: app.getPath('userData'),
      logDir: LOG_DIR,
      packaged: app.isPackaged,
      helperStatus: helperStatusText(),
      gpuAcceleration: !softwareGl,
      paired: Boolean(device && device.token),
      pairing: device && device.token ? '已配对' : '未配对',
      update: updater.snapshot(),
      crashDumps: crashDumpSummary(),
    },
  };
}

function applyLoginItemSetting() {
  try { app.setLoginItemSettings({ openAtLogin: prefs.openAtLogin === true }); }
  catch (e) { log('setLoginItemSettings err: ' + e.message); }
}

function assertSettingsSender(event) {
  if (!settingsWindow || settingsWindow.isDestroyed() || event.sender !== settingsWindow.webContents) {
    throw new Error('dsh cloud settings: rejected IPC from unowned sender');
  }
}

function openSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) { settingsWindow.show(); settingsWindow.focus(); return; }
  settingsWindow = new BrowserWindow({
    width: 960,
    height: 720,
    minWidth: 760,
    minHeight: 560,
    show: false,
    title: 'DS Harness Cloud 设置',
    icon: path.join(__dirname, 'icon.png'),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#14161a' : '#f5f7fb',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload-settings.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  settingsWindow.setMenuBarVisibility(false);
  settingsWindow.once('ready-to-show', () => settingsWindow.show());
  settingsWindow.on('closed', () => { settingsWindow = null; });
  settingsWindow.webContents.on('did-fail-load', (_e, code, desc, url) => log(`settings did-fail-load: ${code} ${desc} ${url}`));
  settingsWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const u = new URL(url);
      if (['https:', 'http:'].includes(u.protocol)) shell.openExternal(u.href);
    } catch {}
    return { action: 'deny' };
  });
  settingsWindow.loadFile(path.join(__dirname, 'settings.html')).catch(e => log('settings load err: ' + e.message));
}

function openDownloadsWindow() {
  if (downloadsWindow && !downloadsWindow.isDestroyed()) { downloadsWindow.show(); downloadsWindow.focus(); return; }
  downloadsWindow = new BrowserWindow({
    width: 720,
    height: 560,
    minWidth: 520,
    minHeight: 380,
    show: false,
    title: 'DS Harness Cloud 下载管理',
    icon: path.join(__dirname, 'icon.png'),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#14161a' : '#f5f7fb',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload-downloads.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  downloadsWindow.setMenuBarVisibility(false);
  downloadsWindow.once('ready-to-show', () => downloadsWindow.show());
  downloadsWindow.on('closed', () => { downloadsWindow = null; });
  downloadsWindow.webContents.on('did-fail-load', (_e, code, desc, url) => log(`downloads did-fail-load: ${code} ${desc} ${url}`));
  downloadsWindow.loadFile(path.join(__dirname, 'downloads.html')).catch(e => log('downloads load err: ' + e.message));
}

function assertDownloadsSender(event) {
  if (!downloadsWindow || downloadsWindow.isDestroyed() || event.sender !== downloadsWindow.webContents) {
    throw new Error('dsh downloads: rejected IPC from unowned sender');
  }
}

function installDownloadsIpc() {
  ipcMain.handle('dsh-downloads:list', () => taskSnapshot());
  ipcMain.handle('dsh-downloads:pause', (event, id) => {
    assertDownloadsSender(event);
    return { ok: controlDownloadTask(id, 'pause') };
  });
  ipcMain.handle('dsh-downloads:cancel', (event, id) => {
    assertDownloadsSender(event);
    return { ok: controlDownloadTask(id, 'cancel') };
  });
  ipcMain.handle('dsh-downloads:resume', async (event, id) => {
    assertDownloadsSender(event);
    const t = taskSnapshot().find(x => x.id === String(id || ''));
    if (!t || !t.nasPath) return { ok: false, error: '缺少原始路径，无法继续' };
    openDownloadsWindow();
    localDownloadAndOpen({ nasPath: t.nasPath, downloadToken: t.id, action: 'open' }).catch(() => {});
    return { ok: true };
  });
  ipcMain.handle('dsh-downloads:reveal', (event, id) => {
    assertDownloadsSender(event);
    const t = taskSnapshot().find(x => x.id === String(id || ''));
    if (t && t.localPath && fs.existsSync(t.localPath)) shell.showItemInFolder(t.localPath);
    return { ok: Boolean(t && t.localPath && fs.existsSync(t.localPath)) };
  });
  ipcMain.handle('dsh-downloads:remove', (event, id) => {
    assertDownloadsSender(event);
    const next = taskSnapshot().filter(x => x.id !== String(id || ''));
    downloadTasksCache = next;
    saveDownloadTasks(next);
    emitDownloadsUpdate(true);
    return { ok: true };
  });
  ipcMain.handle('dsh-downloads:clear-done', (event) => {
    assertDownloadsSender(event);
    const next = taskSnapshot().filter(x => x.status !== 'done');
    downloadTasksCache = next;
    saveDownloadTasks(next);
    emitDownloadsUpdate(true);
    return { ok: true };
  });
  ipcMain.on('dsh-downloads:close', (event) => {
    try { assertDownloadsSender(event); if (downloadsWindow) downloadsWindow.close(); } catch {}
  });
}

function installIpcHandlers() {
  loadShortcutDoc();

  ipcMain.handle('dsh-desktop:boot', async (event) => {
    assertAppSender(event);
    const boot = await ensureBoot();
    if (rendererRecovery) rendererRecovery.healthySignal();
    return { injections: boot.injections, streamBaseUrl: loopbackOrigin || new URL(boot.hostUrl).origin };
  });
  ipcMain.handle('dsh-desktop:boot-failed', (event, message) => {
    log('Renderer boot-failed: ' + message);
    if (rendererRecovery) rendererRecovery.fail('boot-failed: ' + message);
  });

  ipcMain.handle('dsh-desktop:shortcuts-get', async (event, definitions) => {
    assertAppSender(event);
    return shortcutSnapshot();
  });
  ipcMain.handle('dsh-desktop:shortcuts-edit', async (event, edit, expectedRevision) => {
    assertAppSender(event);
    if (expectedRevision && expectedRevision !== currentShortcutRevision) {
      return { status: 'stale', snapshot: shortcutSnapshot() };
    }
    const key = 'desktop:windows';
    if (!shortcutDoc.profiles[key]) shortcutDoc.profiles[key] = {};
    if (edit && edit.type === 'set') shortcutDoc.profiles[key][edit.id] = edit.binding;
    else if (edit && edit.type === 'reset') delete shortcutDoc.profiles[key][edit.id];
    else if (edit && edit.type === 'reset-all') shortcutDoc.profiles[key] = {};
    currentShortcutRevision = crypto.randomUUID();
    shortcutSequence += 1;
    saveShortcutDoc();
    const snap = shortcutSnapshot();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('dsh-desktop:shortcuts-changed', snap);
    return { status: 'saved', snapshot: snap };
  });
  ipcMain.handle('dsh-desktop:shortcuts-recording', (event, active) => {
    const w = assertAppSender(event);
    w.webContents.setIgnoreMenuShortcuts(Boolean(active));
  });
  ipcMain.handle('dsh-desktop:shortcuts-close-window', (event, expected) => {
    const w = assertAppSender(event);
    if (expected && expected !== currentShortcutRevision) return;
    w.hide();
  });

  // Directory picker (native fallback; NAS normally uses web browse picker)
  let dirPickPending = null;
  ipcMain.handle('dsh-desktop:directory-pick', async (event) => {
    const w = assertAppSender(event);
    if (dirPickPending) return dirPickPending;
    if (w.isMinimized()) w.restore();
    w.show(); w.focus();
    dirPickPending = dialog.showOpenDialog(w, { properties: ['openDirectory', 'createDirectory'] })
      .then(({ canceled, filePaths }) => (w.isDestroyed() || canceled ? null : filePaths[0] ?? null))
      .finally(() => { dirPickPending = null; });
    return dirPickPending;
  });

  // Native file download / Save-As using Electron download pipeline
  const pendingDownloads = new Map();
  session.defaultSession.on('will-download', (_event, item, contents) => {
    const rawUrl = item.getURLChain()[0];
    if (!rawUrl) return;
    const hash = new URL(rawUrl).hash;
    if (!hash.startsWith('#dsh-download=')) return; // normal browser download: let Electron handle default
    const entry = pendingDownloads.get(rawUrl);
    if (!entry || entry.owner !== contents) { item.cancel(); return; }
    clearTimeout(entry.startTimer);
    entry.item = item;
    try {
      const name = (entry.request.name || item.getFilename() || 'download').replace(/[\\/:*?"<>|]/g, '_');
      if (entry.request.mode === 'saveAs') {
        item.setSaveDialogOptions({ defaultPath: path.join(app.getPath('downloads'), name), properties: ['showOverwriteConfirmation', 'createDirectory'] });
      } else {
        const dl = app.getPath('downloads');
        const ext = path.extname(name), stem = path.basename(name, ext);
        let dest = path.join(dl, name), i = 0;
        while (fs.existsSync(dest) && i < 9999) { dest = path.join(dl, `${stem} (${++i})${ext}`); }
        item.setSavePath(dest);
      }
      item.once('done', (_e, state) => {
        pendingDownloads.delete(rawUrl);
        if (state === 'completed') {
          const saved = item.getSavePath();
          // 另存为/下载完成后登记真实本地路径，后续“复制文件路径 / 在文件夹显示 / 打开”都指向这一份。
          const srcUrl = new URL(entry.request.url, 'dsh-app://app/');
          const nasPath = srcUrl.searchParams.get('path') || '';
          if (nasPath) localFileMap.set(nasPath, saved);
          log('file save completed: ' + saved + (nasPath ? ' (source=' + nasPath + ')' : ''));
          entry.finish({ status: 'saved', path: saved });
        } else entry.finish({ status: 'cancelled' });
      });
    } catch (e) { item.cancel(); pendingDownloads.delete(rawUrl); entry.finish({ status: 'cancelled' }); }
  });
  ipcMain.handle('dsh-desktop:file-save', (event, value) => {
    const w = assertAppSender(event);
    if (!value || typeof value.url !== 'string') throw new Error('Invalid file save request');
    const reqUrl = new URL(value.url, 'dsh-app://app/');
    reqUrl.hash = 'dsh-download=' + crypto.randomUUID();
    const finalUrl = reqUrl.href;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const e = pendingDownloads.get(finalUrl);
        if (e && e.item) { e.item.cancel(); pendingDownloads.delete(finalUrl); resolve({ status: 'cancelled' }); }
      }, 120000);
      pendingDownloads.set(finalUrl, { owner: w.webContents, request: value, item: null, startTimer: timer, finish: (r) => { clearTimeout(timer); resolve(r); } });
      try { w.webContents.downloadURL(finalUrl); } catch (e) { clearTimeout(timer); pendingDownloads.delete(finalUrl); reject(e); }
    });
  });

  // Official contract: returns { bytes: Uint8Array, mediaType: string } (renderer writes to clipboard)
  ipcMain.handle('dsh-desktop:clipboard-image-read', async (event, urlStr) => {
    assertAppSender(event);
    if (typeof urlStr !== 'string') throw new Error('Invalid image URL');
    let u;
    try { u = new URL(urlStr, hostUrl || undefined); } catch { throw new Error('Invalid image URL'); }
    if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Unsupported image protocol');
    const ck = cookieFor(u.origin);
    const headers = ck ? { cookie: ck } : {};
    const r = await fetch(u, { headers, redirect: 'follow', signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const ab = await r.arrayBuffer();
    if (ab.byteLength > 64 * 1024 * 1024) throw new Error('Image too large');
    return { bytes: new Uint8Array(ab), mediaType: r.headers.get('content-type') || 'image/png' };
  });

  ipcMain.handle('dsh-desktop:device-info', (event) => { assertAppSender(event); return readDeviceInfo(); });
  // Brain already has model providers configured; official controller auto-completes onboarding when true
  ipcMain.handle('dsh-desktop:onboarding-api-key', (event) => { assertAppSender(event); return true; });
  ipcMain.on('dsh-desktop:onboarding-active', (event, active) => {
    try {
      const w = assertAppSender(event);
      w.setMinimumSize(active ? 960 : 520, 600);
    } catch {}
  });

  const localeFile = path.join(app.getPath('userData'), 'locale.json');
  ipcMain.handle('dsh-desktop:locale-bootstrap', (event) => {
    assertAppSender(event);
    let preference = null;
    try { preference = JSON.parse(fs.readFileSync(localeFile, 'utf8')).preference || null; } catch {}
    return { languages: app.getPreferredSystemLanguages(), preference };
  });
  ipcMain.on('dsh-desktop:locale-changed', (event, next) => {
    try {
      const pref = typeof next === 'string' ? next : (next && next.preference);
      if (typeof pref === 'string' || pref === null) fs.writeFileSync(localeFile, JSON.stringify({ preference: pref }), 'utf8');
    } catch {}
  });

  // Updates: shell frontend syncs from NAS via sync script; do not trigger official desktop auto-update
  const channelState = { channel: 'stable', unlocked: false, changing: false };
  ipcMain.handle('dsh-desktop:updates-channel-get', (event) => { assertAppSender(event); return channelState; });
  ipcMain.handle('dsh-desktop:updates-channel-set', (event) => { assertAppSender(event); return channelState; });
  ipcMain.handle('dsh-desktop:updates-channel-unlock', (event) => { assertAppSender(event); return channelState; });
  ipcMain.handle('dsh-desktop:updates-status', (event) => { assertAppSender(event); return { phase: 'idle' }; });
  ipcMain.handle('dsh-desktop:updates-open', (event) => { assertAppSender(event); return undefined; });

  // Mandatory-update overlay: never blocking on our remote-brain shell
  ipcMain.handle('dsh-desktop:mandatory-status', (event) => { assertAppSender(event); return { policy: { blocking: false } }; });
  ipcMain.handle('dsh-desktop:mandatory-action', (event) => { assertAppSender(event); return false; });

  ipcMain.on('dsh-desktop:native-theme-set', (event, source) => {
    if (mainWindow && event.senderFrame && event.senderFrame.url.startsWith('dsh-app://app/') && ['light', 'dark', 'system'].includes(source)) {
      nativeTheme.themeSource = source;
    }
  });
  ipcMain.on('dsh-desktop:windows-appearance', (event, color, symbolColor) => {
    if (!mainWindow || !event.senderFrame || !event.senderFrame.url.startsWith('dsh-app://app/')) return;
    const valid = (v) => typeof v === 'string' && /^(?:#[\da-f]{3,8}|rgba?\([\d.,%\s]+\))$/i.test(v);
    if (valid(color) && valid(symbolColor)) mainWindow.setTitleBarOverlay({ color, symbolColor });
  });

  // Caption menu popups (called by official preload's 应用/编辑 buttons)
  ipcMain.handle('dsh-desktop:windows-menu', (event, name, x, y) => {
    const w = assertAppSender(event);
    return new Promise((resolve) => {
      let items;
      if (name === 'application') {
        items = [
          { label: '关于 DS Harness Cloud', click: showAboutDialog },
          { label: '下载管理…', click: openDownloadsWindow },
      { label: '客户端设置…', click: openSettingsWindow },
          { label: '检查更新…', click: () => { updater.checkNow(true); } },
          { label: '设备配对…', click: () => { promptPairing({ reason: '手动重新配对（会替换当前设备令牌）' }); } },
          { type: 'separator' },
          {
            label: '设置...', accelerator: 'Ctrl+,',
            click: () => {
              w.webContents.focus();
              w.webContents.send('dsh-desktop:shortcuts-input', { kind: 'menu', commandId: 'settings.open', revision: currentShortcutRevision });
            },
          },
          { type: 'separator' },
          { label: '刷新页面', accelerator: 'Ctrl+R', click: () => w.reload() },
          { label: '开发者工具', accelerator: 'Ctrl+Shift+I', role: 'toggleDevTools' },
          { type: 'separator' },
          { label: '在浏览器中打开终端', click: () => {
            const target = normalizeOriginUrl(brainOrigin || config.lanOrigin || config.publicOrigin);
            if (target) shell.openExternal(target);
          } },
          { type: 'separator' },
          { label: '退出', role: 'quit', click: () => { isQuitting = true; app.quit(); } },
        ];
      } else {
        items = [
          { role: 'undo', label: '撤销' }, { role: 'redo', label: '重做' }, { type: 'separator' },
          { role: 'cut', label: '剪切' }, { role: 'copy', label: '复制' }, { role: 'paste', label: '粘贴' },
          { role: 'selectAll', label: '全选' },
        ];
      }
      Menu.buildFromTemplate(items).popup({ window: w, x: Math.round(x), y: Math.round(y), callback: resolve });
    });
  });

  // File drag (local staged bytes -> OS drag handle string)
  const dragFiles = new Map();
  const dragRoot = path.join(os.tmpdir(), 'dsh-brain-native-drag');
  function cleanDragEntry(entry) {
    try { fs.rmSync(entry.dir, { recursive: true, force: true }); } catch {}
  }
  ipcMain.handle('dsh-desktop:file-drag-prepare', async (event, source, requestId) => {
    assertAppSender(event);
    if (!source || source.kind !== 'bytes' || !source.bytes) return undefined;
    const name = String(source.name || source.fileName || 'file').replace(/[\\/:*?"<>|]/g, '_');
    const dir = path.join(dragRoot, crypto.randomUUID());
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, Buffer.from(source.bytes));
    const handle = crypto.randomUUID();
    dragFiles.set(handle, { dir, path: filePath, requestId });
    return handle;
  });
  ipcMain.handle('dsh-desktop:file-drag-cancel', (event, requestId) => {
    for (const [k, v] of [...dragFiles]) {
      if (v.requestId === requestId || k === requestId) { cleanDragEntry(v); dragFiles.delete(k); }
    }
  });
  ipcMain.handle('dsh-desktop:file-drag-release', (event, handle) => {
    const entry = dragFiles.get(handle);
    if (entry) { cleanDragEntry(entry); dragFiles.delete(handle); }
  });
  ipcMain.handle('dsh-desktop:file-drag-start', async (event, handle) => {
    const w = assertAppSender(event);
    if (typeof handle !== 'string') return false;
    const entry = dragFiles.get(handle);
    if (!entry || !fs.existsSync(entry.path)) return false;
    try {
      const icon = await app.getFileIcon(entry.path, { size: 'normal' }).catch(() => nativeImage.createFromPath(path.join(__dirname, 'icon.png')));
      w.webContents.startDrag({ file: entry.path, icon });
      return true;
    } catch (e) { log('startDrag err: ' + e.message); return false; }
  });

  ipcMain.handle('dsh-desktop:browser-acquire', (event, workspace) => {
    const w = assertAppSender(event);
    return browserGuests.acquire(w.webContents, workspace);
  });
  ipcMain.handle('dsh-desktop:browser-release', async (event, lease) => {
    const w = assertAppSender(event);
    await browserGuests.release(w.webContents, lease);
  });

  // ---- 客户端设置窗口（壳自己的偏好，不经过 终端）----
  ipcMain.handle('dsh-cloud-settings:get', (event) => { assertSettingsSender(event); return settingsSnapshot(); });
  ipcMain.handle('dsh-cloud-settings:set', async (event, patch) => {
    assertSettingsSender(event);
    const before = { ...prefs };
    const input = patch && typeof patch === 'object' ? patch : {};
    const originPatch = {};
    for (const key of ['publicOrigin', 'lanOrigin']) {
      if (Object.prototype.hasOwnProperty.call(input, key)) {
        const raw = String(input[key] || '').trim();
        if (raw && !normalizeOriginUrl(raw)) throw new Error(`${key === 'lanOrigin' ? '局域网' : '公网'}地址格式不正确，请填完整的 http(s):// 地址`);
        originPatch[key] = raw ? normalizeOriginUrl(raw) : '';
      }
    }
    if (Object.prototype.hasOwnProperty.call(input, 'sshUser') || Object.prototype.hasOwnProperty.call(input, 'sshPort')) {
      const cur = readTunnelSshTarget();
      const user = String(input.sshUser !== undefined ? input.sshUser : (cur.sshUser || config.sshUser || '')).trim();
      const port = String(input.sshPort !== undefined ? input.sshPort : (cur.port || '22')).trim();
      if (!/^\d{2,5}$/.test(port)) throw new Error('SSH 端口格式不正确');
      saveTunnelSshTarget({ ...cur, sshUser: user, port });
    }
    const prefPatch = {};
    for (const [k, v] of Object.entries(input)) if (!['publicOrigin', 'lanOrigin', 'sshUser', 'sshPort'].includes(k)) prefPatch[k] = v;
    const next = savePrefs(prefPatch);
    if (Object.keys(originPatch).length > 0) {
      saveLocalConfig(originPatch);
      // 一个地址一份 Cookie：地址变了直接切到对应 origin 的缓存 Cookie，不重新 boot、不重登。
      const nextOrigin = normalizeOriginUrl(await resolveBrainOrigin());
      if (nextOrigin && nextOrigin !== currentOrigin()) {
        brainOrigin = nextOrigin;
        hostUrl = nextOrigin + '/';
        log('terminal origin switched to ' + nextOrigin + ', cachedCookie=' + Boolean(cookieFor(nextOrigin)));
      }
    }
    if (next.openAtLogin !== before.openAtLogin) applyLoginItemSetting();
    return settingsSnapshot();
  });
  ipcMain.handle('dsh-cloud-settings:action', async (event, name) => {
    assertSettingsSender(event);
    if (name === 'reconnect') {
      try { await ensureBoot(true); }
      catch (e) {
        if (e && e.code === 'PAIR_REQUIRED') {
          promptPairing({ reason: e.message || '请先在配对窗口填写终端地址并输入配对码' }).catch(() => {});
          return settingsSnapshot();
        }
        throw e;
      }
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload();
      return settingsSnapshot();
    }
    if (name === 'open-browser') {
      // 只打开干净 origin：token 只用于换取本地会话 Cookie，不留在浏览器地址栏。
      const target = normalizeOriginUrl(brainOrigin || config.lanOrigin || config.publicOrigin);
      if (target) await shell.openExternal(target);
      else dialog.showErrorBox('DS Harness Cloud', '尚未填写终端地址，请先在“连接”里填写公网/局域网地址。');
      return settingsSnapshot();
    }
    if (name === 'restart') {
      isQuitting = true;
      app.relaunch();
      app.exit(0);
      return settingsSnapshot();
    }
    if (name === 'gpu-status') { await showGpuStatus(settingsWindow); return settingsSnapshot(); }
    if (name === 'open-config') { await shell.openPath(app.getPath('userData')); return settingsSnapshot(); }
    if (name === 'open-logs') { await shell.openPath(LOG_DIR); return settingsSnapshot(); }
    if (name === 'check-updates') { await updater.checkNow(true); return settingsSnapshot(); }
    if (name === 'install-update') { await updater.installNow(); return settingsSnapshot(); }
    if (name === 'open-crashes') { await shell.openPath(app.getPath('crashDumps')); return settingsSnapshot(); }
    if (name === 'open-downloads') { openDownloadsWindow(); return settingsSnapshot(); }
    if (name === 'pair') { await promptPairing({ reason: '手动重新配对（会替换当前设备令牌）' }); return settingsSnapshot(); }
    if (name === 'open-dsh-settings') {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        mainWindow.webContents.send('dsh-desktop:shortcuts-input', { kind: 'menu', commandId: 'settings.open', revision: currentShortcutRevision });
      }
      return settingsSnapshot();
    }
    throw new Error('unknown settings action: ' + name);
  });
  ipcMain.on('dsh-cloud-settings:close', (event) => {
    try { assertSettingsSender(event); if (settingsWindow) settingsWindow.close(); } catch {}
  });
  installDownloadsIpc();

  // Platform account overlay channels
  ipcMain.on('dsh-platform:bootstrap', (event) => { event.returnValue = null; });
  ipcMain.handle('dsh-platform:open', () => false);
  ipcMain.handle('dsh-platform:bounds', () => {});
  ipcMain.handle('dsh-platform:close', () => {});

  ipcMain.on('dsh-desktop:shared-texture-imported', () => {});
  ipcMain.on('dsh-desktop:shared-texture-released', () => {});
}

function chooseScreenSourceInteractive() {
  return desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } }).then((sources) => {
    if (!mainWindow || mainWindow.isDestroyed() || !sources || sources.length === 0) return null;
    return new Promise((resolve) => {
      let finished = false;
      const finish = (v) => { if (!finished) { finished = true; resolve(v); } };
      const items = sources.map(s => ({ label: String(s.name || '屏幕').slice(0, 120), click: () => finish(s) }));
      items.push({ type: 'separator' }, { label: '取消', click: () => finish(null) });
      Menu.buildFromTemplate(items).popup({ window: mainWindow, callback: () => finish(null) });
    });
  }).catch(() => null);
}

/** 仅 DSH_CLOUD_E2E=1 时在本机回环开一个测试控制口，供无头测试驱动主进程内部动作；正常用户永不开启。 */
function startE2EServerIfEnabled() {
  if (process.env.DSH_CLOUD_E2E !== '1') return;
  const server = http.createServer((req, res) => {
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'GET' && req.url === '/status') {
      return send(200, {
        ok: true,
        version: app.getVersion(),
        windows: BrowserWindow.getAllWindows().map(w => ({ id: w.id, url: w.webContents.getURL(), title: w.getTitle(), destroyed: w.isDestroyed() })),
        prefs: { ...prefs },
        update: updater.snapshot(),
        crashDumps: crashDumpSummary(),
        host: brainOrigin,
      });
    }
    if (req.method !== 'POST' || req.url !== '/action') return send(404, { ok: false });
    let body = '';
    req.on('data', c => { body += c.toString('utf8').slice(0, 100000); });
    req.on('end', async () => {
      try {
        const data = JSON.parse(body || '{}');
        if (data.action === 'open-settings') { openSettingsWindow(); return send(200, { ok: true }); }
        if (data.action === 'set-pref') { savePrefs(data.patch || {}); return send(200, { ok: true, prefs }); }
        if (data.action === 'acquire-browser') return send(200, { ok: true, ...browserGuests.acquire(mainWindow.webContents, data.workspace || 'e2e') });
        if (data.action === 'release-browser') { await browserGuests.release(mainWindow.webContents, data.lease); return send(200, { ok: true }); }
        if (data.action === 'crash-renderer') { mainWindow.webContents.forcefullyCrashRenderer(); return send(200, { ok: true }); }
        if (data.action === 'navigate') { await mainWindow.webContents.loadURL(data.url); return send(200, { ok: true }); }
        if (data.action === 'check-updates') { const r = await updater.check({ interactive: false }); return send(200, { ok: true, manifest: r && { version: r.version }, update: updater.snapshot() }); }
        if (data.action === 'quit') { isQuitting = true; app.quit(); return send(200, { ok: true }); }
        if (data.action === 'exit') { isQuitting = true; app.exit(0); return send(200, { ok: true }); }
        return send(400, { ok: false, error: 'unknown action' });
      } catch (e) {
        return send(500, { ok: false, error: String(e && e.message || e) });
      }
    });
  });
  server.listen(0, '127.0.0.1', () => {
    try { fs.writeFileSync(path.join(userDataDir, 'e2e-port.txt'), String(server.address().port)); } catch {}
  });
  e2eServer = server;
}

// ---------- Window, tray, menu ----------
let lastPageRouteKickAt = 0;
function scheduleRouteKick(reason, windowCreatedAt) {
  try {
    if (isQuitting || Date.now() - windowCreatedAt < 15000) return;
    if (Date.now() - lastPageRouteKickAt < 10000) return;
    lastPageRouteKickAt = Date.now();
    ensureBoot(true).then(() => tunnel.kickAnnounce()).then((r) => {
      if (r && r.ok) log(`route kick (${reason}): mode=${r.mode || ''} host=${r.host || ''}:${r.sshPort || ''}`);
    }).catch((e) => log('route kick err: ' + (e && e.message)));
  } catch {}
}
function createMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); return; }
  const windowCreatedAt = Date.now();

  if (!rendererRecovery) {
    rendererRecovery = new RendererRecovery({
      canRecover: () => !isQuitting && Boolean(mainWindow && !mainWindow.isDestroyed()),
      reload: async () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        recoveryNavExpected = true;
        await mainWindow.webContents.loadURL('dsh-app://app/');
      },
      onExhausted: (detail) => {
        log('renderer recovery exhausted: ' + detail);
        if (updater.rollbackNow('更新后渲染持续异常：' + detail)) return;
        loadShellRecoveryPage(detail);
      },
      record: (event, fields) => {
        log(`[renderer-recovery] ${event} ${JSON.stringify(fields)}`);
        if (event === 'renderer.healthy') {
          try { updater.markHealthy(); } catch {}
        }
      },
    });
  }

  const savedState = windowState.readWindowState(fs, windowStateFile());
  const minSize = { width: 520, height: 600 };
  let bounds = { width: 1360, height: 880 };
  if (savedState) {
    try {
      const workArea = screen.getDisplayMatching(savedState.bounds).workArea;
      bounds = windowState.fitBounds(savedState.bounds, workArea, minSize);
    } catch { bounds = savedState.bounds; }
  }

  mainWindow = new BrowserWindow({
    ...bounds,
    minWidth: minSize.width,
    minHeight: minSize.height,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1b1f' : '#ffffff',
    title: 'DS Harness Cloud',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      height: 40,
      color: nativeTheme.shouldUseDarkColors ? '#1b1b1f' : '#ffffff',
      symbolColor: nativeTheme.shouldUseDarkColors ? '#f9fafb' : '#0f1115',
    },
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload-app.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: true,
      devTools: true,
      backgroundThrottling: true,
    },
  });
  // 刷新页面或窗口重新显示（含从托盘点开）时，重新探测内网并立即向大脑上报线路
  mainWindow.webContents.on('did-finish-load', () => { scheduleRouteKick('page-load', windowCreatedAt); });
  mainWindow.webContents.on('dom-ready', () => {
    try {
      if (!isLocalDesktopBridgeEnabled()) return;
      mainWindow.webContents.executeJavaScript(LOCAL_FILE_CLICK_SCRIPT).catch(() => {});
      mainWindow.webContents.executeJavaScript(LOCAL_COPY_PATH_SCRIPT).catch(() => {});
    } catch {}
  });

  if (savedState && savedState.maximized) mainWindow.maximize();
  browserGuests.bind(mainWindow);

  // 导航/重定向/子 frame/window.open 守卫：主窗口只停留在 dsh-app://app。
  security.installNavigationGuards(mainWindow.webContents, {
    openExternal: (url) => shell.openExternal(url),
    onBlockedNavigation: (kind, url) => log(`blocked ${kind}: ${url}`),
  });

  // 窗口尺寸位置持久化（防抖；最小化/隐藏/全屏时不覆盖正常矩形）。
  let winStateTimer = null;
  const scheduleWinStateSave = () => {
    if (winStateTimer) clearTimeout(winStateTimer);
    winStateTimer = setTimeout(() => { winStateTimer = null; persistMainWindowState(); }, 500);
    if (winStateTimer.unref) winStateTimer.unref();
  };
  mainWindow.on('resize', scheduleWinStateSave);
  mainWindow.on('move', scheduleWinStateSave);
  mainWindow.on('maximize', scheduleWinStateSave);
  mainWindow.on('unmaximize', scheduleWinStateSave);

  const sendFullscreen = () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('dsh-desktop:window-fullscreen', mainWindow.isFullScreen());
  };
  mainWindow.on('enter-full-screen', sendFullscreen);
  mainWindow.on('leave-full-screen', sendFullscreen);
  mainWindow.webContents.on('did-finish-load', sendFullscreen);

  mainWindow.webContents.on('did-start-navigation', (_event, navUrl, isInPlace, isMainFrame) => {
    if (!isMainFrame || isInPlace || !rendererRecovery) return;
    try {
      const pathname = new URL(navUrl).pathname;
      if (pathname === '/__shell_recovery.html' || pathname === '/__shell_reconnect') return;
    } catch {}
    if (recoveryNavExpected) {
      recoveryNavExpected = false;
      rendererRecovery.navigating('recovery');
    } else {
      rendererRecovery.reset();
      rendererRecovery.navigating('page');
    }
  });

  mainWindow.webContents.on('did-finish-load', () => {
    if (!rendererRecovery || !mainWindow || mainWindow.isDestroyed()) return;
    const current = mainWindow.webContents.getURL();
    if (current.includes('/__shell_recovery.html')) return;
    rendererRecovery.loaded();
  });

  mainWindow.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    log(`[renderer:${level}] ${message} (${sourceId || ''}:${line})`);
  });
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, validatedURL) => {
    log(`did-fail-load: ${code} ${desc} ${validatedURL}`);
    if (code !== -3 && rendererRecovery && String(validatedURL || '').startsWith('dsh-app://app')) {
      rendererRecovery.fail(`did-fail-load ${code} ${desc}`);
    }
  });
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    log('render-process-gone: ' + JSON.stringify(details));
    if (details && !['clean-exit', 'killed'].includes(details.reason) && rendererRecovery) {
      rendererRecovery.fail('render-process-gone: ' + details.reason);
    }
  });
  mainWindow.webContents.on('unresponsive', () => log('renderer unresponsive event'));
  // 页面/插件注册了 beforeunload 时，主动退出不能被它拦下来（用户点“退出”就该退出）。
  mainWindow.webContents.on('will-prevent-unload', (event) => {
    if (isQuitting) event.preventDefault();
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  setTimeout(() => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show(); }, 6000);
  mainWindow.webContents.loadURL('dsh-app://app/').catch(e => log('loadURL error: ' + e));

  mainWindow.on('close', (event) => {
    persistMainWindowState();
    if (!isQuitting && prefs.closeToTray !== false) { event.preventDefault(); mainWindow.hide(); }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

function createTray() {
  const iconPath = path.join(__dirname, 'icon.png');
  tray = new Tray(iconPath);
  tray.setToolTip('DS Harness Cloud');
  const refreshMenu = () => {
    if (!tray) return;
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主窗口', click: () => { if (!mainWindow) createMainWindow(); else { mainWindow.show(); mainWindow.focus(); } } },
      { label: '客户端设置…', click: openSettingsWindow },
      { label: '刷新重连终端', click: () => { if (mainWindow) mainWindow.reload(); } },
      { label: '电脑控制助手：' + helperStatusText(), enabled: false },
      { label: '关闭电脑控制助手（终端用时自动再启）', click: () => { stopHelper('tray manual'); refreshTrayMenu(); } },
      { label: '当前终端：' + (brainOrigin || '初始化中…'), enabled: false },
      { label: 'GPU 硬件加速状态', click: () => { showGpuStatus().catch(() => {}); } },
      ...(updater.snapshot().phase === 'ready'
        ? [{ label: '安装已下载更新 v' + (updater.snapshot().version || '') + '…', click: () => { updater.installNow().catch(() => {}); } }]
        : []),
      { label: '检查更新…', click: () => { updater.checkNow(true); } },
      { label: '设备配对…', click: () => { promptPairing({ reason: '手动重新配对（会替换当前设备令牌）' }); } },
      { type: 'separator' },
      { label: '打开用户配置目录', click: () => shell.openPath(app.getPath('userData')) },
      { label: '退出客户端', click: () => { isQuitting = true; app.quit(); } },
    ]));
  };
  refreshTrayMenu = refreshMenu;
  refreshMenu();
  setInterval(refreshMenu, 15000).unref();
  tray.on('click', () => { if (!mainWindow) createMainWindow(); else { mainWindow.show(); mainWindow.focus(); } });
}

const gotLock = process.env.DSH_BRAIN_ALLOW_MULTI_INSTANCE === '1' ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => { if (!mainWindow) createMainWindow(); else { mainWindow.show(); mainWindow.focus(); } });

  app.whenReady().then(async () => {
    log('=== DS Harness Cloud starting, electron=' + process.versions.electron + ' platform=' + process.platform + ' ===');
    log('GPU mode: softwareGl=' + softwareGl + ' DSH_NATIVE_SOFTWARE_GL=' + (process.env.DSH_NATIVE_SOFTWARE_GL || '') + ' DSH_CLOUD_SOFTWARE_GL=' + (process.env.DSH_CLOUD_SOFTWARE_GL || ''));
    log('GPU status will be logged after GPU process initialization (8s)');
    setTimeout(async () => {
      try { log('GPU feature status (after 8s): ' + JSON.stringify(app.getGPUFeatureStatus())); } catch (e) { log('GPU feature status (after 8s) err: ' + e.message); }
      try {
        const info = await app.getGPUInfo('complete');
        const aux = info && info.auxAttributes ? info.auxAttributes : {};
        const devices = (info && info.gpuDevice) || [];
        log('GPU info (after 8s): gl=' + (aux.glImplementationParts || '') + ' inProcess=' + aux.inProcessGpu + ' sandboxed=' + aux.sandboxed + ' initMs=' + aux.initializationTime + ' devices=' + JSON.stringify(devices.map(d => ({ name: d.deviceString, active: d.active, pref: d.gpuPreference }))));
      } catch (e) { log('GPU info (after 8s) err: ' + e.message); }
    }, 8000).unref();
    try {
      loadConfig();
      reconcileDownloadTasks();
      device = pairing.loadDevice(userDataDir);
      // 启动时补齐隧道密钥对：有时用户目录被清理/换机导致私钥丢失，
      // 而配对流程不会重跑，隧道模块会直接禁用；这里自动重建并把新公钥重新授权给终端。
      try {
        const pub = await ensureLocalTunnelKey();
        if (device && device.token && pub) {
          const origin = await resolveBrainOrigin();
          if (origin) {
            const r = await fetch(`${origin}/__brain_shell__/tunnel/key`, {
              method: 'POST',
              headers: authHeaders({ 'Content-Type': 'application/json' }),
              body: JSON.stringify({ tunnelPublicKey: pub }),
              signal: AbortSignal.timeout(8000),
            });
            log('startup tunnel key sync: HTTP ' + r.status);
          }
        }
        // SSH 用户名/端口由用户在 设置 → 连接 里自行配置；这里不写死任何默认值。
      } catch (e) { log('startup tunnel key ensure failed: ' + (e && e.message)); }
      applyLoginItemSetting();
      updater.init({
        log,
        userDataDir,
        dialog,
        getMainWindow: () => mainWindow,
        getOrigin: async () => (hostUrl ? new URL(hostUrl).origin : await resolveBrainOrigin()),
        getUpdateSource: () => githubUpdateSource(),
        getAuthHeaders: authHeaders,
        isPackaged: () => app.isPackaged,
        getVersion: () => app.getVersion(),
        getAppPath: () => app.getAppPath(),
        getExePath: () => app.getPath('exe'),
        quit: () => { isQuitting = true; app.quit(); },
        relaunch: () => app.relaunch(),
        autoUpdate: () => prefs.autoUpdate !== false,
        notify: (title, body) => showDesktopNotification(title, body),
        onChange: (st) => {
          try { if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.webContents.send('dsh-cloud-settings:update-state', st); } catch {}
          refreshTrayMenu();
        },
      });
      // 启动自检（回滚坏掉的更新）必须在协议与窗口创建之前；回滚后立刻重启进回滚目录。
      const startup = updater.startupCheck();
      if (startup.relaunch) {
        log('relaunching into rolled-back version');
        app.relaunch();
        app.exit(0);
        return;
      }

      installPairingIpc();
      const distIndex = path.join(frontendDist(), 'index.html');
      log('Bundled frontend index exists: ' + fs.existsSync(distIndex) + ' at ' + distIndex);
      await startLoopbackProxy();
      if (!authToken()) {
        const paired = await promptPairing({ reason: '首次使用：请先在终端生成配对码，再完成配对' });
        if (!paired) { log('pairing cancelled at startup'); isQuitting = true; app.quit(); return; }
      }
      try {
        const origin = await resolveBrainOrigin();
        if (origin && cookieFor(origin)) {
          brainOrigin = origin;
          hostUrl = origin + '/';
          log('Cached session reused: ' + origin);
        } else {
          await ensureBoot(true);
        }
      } catch (e) {
        if (e && e.code === 'PAIR_REQUIRED') {
          const paired = await promptPairing({ reason: '配对已失效或设备已被撤销，请重新配对' });
          if (!paired) { isQuitting = true; app.quit(); return; }
          await ensureBoot(true);
        } else {
          throw e;
        }
      }

      protocol.handle('dsh-app', async (request) => {
        const url = new URL(request.url);
        if (url.hostname === 'app') {
          const pathname = url.pathname;
          if (pathname === '/__shell_recovery.html') {
            return Promise.resolve(new Response(buildShellRecoveryHtml(url.searchParams.get('detail') || ''), {
              status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
            }));
          }
          if (pathname === '/__shell_reconnect') {
            const mode = url.searchParams.get('mode');
            if (mode && ['auto', 'lan', 'public'].includes(mode)) savePrefs({ routeMode: mode });
            return ensureBoot(true)
              .then(() => new Response(null, { status: 302, headers: { location: 'dsh-app://app/' } }))
              .catch(e => new Response(null, { status: 302, headers: { location: 'dsh-app://app/__shell_recovery.html?detail=' + encodeURIComponent(String(e && e.message || e).slice(0, 200)) } }));
          }
          if (isLocalDesktopBridgeEnabled()) {
            const handled = await handleLocalDesktopProtocol(url, request);
            if (handled) return handled;
          }
          if (PLUGIN_BUNDLE_PATH.test(pathname) && url.searchParams.has('rev') && (request.method === 'GET' || request.method === 'HEAD')) {
            return cachedPluginBundle(request.url, () => forwardWebRequest(request));
          }
          if (pathname === '/' || pathname === '/index.html' || pathname.startsWith('/assets/') || hasLocalFrontendFile(frontendDist(), pathname)) {
            return serveWebDocument(request, frontendDist());
          }
          if (!currentCookie()) { await ensureActiveOrigin().catch(() => {}); if (!currentCookie()) return Promise.resolve(new Response(null, { status: 503 })); }
          return forwardWebRequest(request);
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      });

      security.installSessionPermissionHandlers(session.defaultSession, {
        getMainWindow: () => mainWindow,
        Menu,
        chooseScreenSources: chooseScreenSourceInteractive,
        notificationsEnabled: () => prefs.taskNotifications !== false,
        warn: (e) => log('permission callback warn: ' + (e && e.message || e)),
      });


      // Direct HTTP subresource requests from our window to host carry auth cookie cleanly
      const httpFilters = [...new Set([config.lanOrigin, config.publicOrigin, config.brainOrigin].map(normalizeOriginUrl).filter(Boolean).map(o => o.replace(/\/$/, '') + '/*'))];
      if (httpFilters.length > 0) {
        session.defaultSession.webRequest.onBeforeSendHeaders({ urls: httpFilters }, (details, callback) => {
          try {
            const ck = cookieFor(details.url);
            if (!ck || !mainWindow || details.webContentsId !== mainWindow.webContents.id || details.resourceType === 'mainFrame') return callback({});
            const target = new URL(details.url);
            const headers = Object.fromEntries(Object.entries(details.requestHeaders).map(([k, v]) => [k.toLowerCase(), v]));
            if (headers.origin === 'dsh-app://app') {
              headers.origin = target.origin;
              headers['sec-fetch-site'] = 'same-origin';
            }
            headers.cookie = ck;
            callback({ requestHeaders: headers });
          } catch { callback({}); }
        });
      }

      installIpcHandlers();
      createMainWindow();
      createTray();
      startPcAgent();
      updater.schedule();
      const tunnelOutdatedNotified = new Set();
      // 内置反向 SSH 隧道：客户端自己守护 ssh 子进程，并把端口上报给大脑维护别名。
      try {
        tunnel.init({
          log,
          userDataDir,
          getInstallDir: () => (app.isPackaged ? path.dirname(path.dirname(app.getAppPath())) : ''),
          getKeyPath: () => localTunnelKeyPath,
          nasSshUser: readTunnelSshTarget().sshUser || config.sshUser || '',
          nasSshPort: readTunnelSshTarget().port || '5099',
          getOrigin: () => {
            try { return normalizeOriginUrl(hostUrl || brainOrigin || config.brainOrigin || config.lanOrigin || config.publicOrigin); } catch { return ''; }
          },
          getHeaders: () => authHeaders(),
          getVersion: () => app.getVersion(),
          onOutdated: (info) => {
            const latest = (info && info.latestVersion) || '';
            if (!latest || tunnelOutdatedNotified.has(latest)) return;
            tunnelOutdatedNotified.add(latest);
            log('client outdated reported by brain: current=' + ((info && info.version) || '') + ' latest=' + latest);
            try { showDesktopNotification('客户端版本过旧，建议更新', `当前 v${(info && info.version) || '?'}，终端最新 v${latest}。请到客户端“设置 → 检查更新”下载安装。`); } catch {}
          },
          getRoute: () => {
            try {
              const cur = String(hostUrl || config.brainOrigin || '');
              if (config.lanOrigin && cur.indexOf(config.lanOrigin) === 0) return 'lan';
              if (config.publicOrigin && cur.indexOf(config.publicOrigin) === 0) return 'public';
            } catch {}
            return 'auto';
          },
        });
        tunnel.start().then(st => log('tunnel start: ' + JSON.stringify(st))).catch(e => log('tunnel start err: ' + (e && e.message)));
      } catch (e) { log('tunnel init err: ' + (e && e.message)); }
      if (startup.rolledBack) {
        setTimeout(() => showDesktopNotification('已自动回滚客户端版本', '上一版本未能正常启动，已恢复到旧版本。'), 5000).unref();
      }
      startE2EServerIfEnabled();

      Menu.setApplicationMenu(Menu.buildFromTemplate([
        { role: 'toggleDevTools', accelerator: 'CommandOrControl+Shift+I', visible: false },
        { role: 'toggleDevTools', accelerator: 'F12', visible: false },
        { label: 'Reload', accelerator: 'CommandOrControl+R', visible: false, click: () => { if (mainWindow) mainWindow.reload(); } },
        { label: 'Quit', accelerator: 'CommandOrControl+Q', visible: false, click: () => { isQuitting = true; app.quit(); } },
      ]));

      // Periodic cookie refresh before expiry (token cookie 10y, but brain restarts rotate token; 401 hook handles immediate refresh)
      setInterval(() => { if (currentOrigin()) ensureBoot(true).catch(e => log('periodic boot refresh failed: ' + e.message)); }, 30 * 60 * 1000).unref();

      log('Main initialization finished');
    } catch (e) {
      log('FATAL init error: ' + (e && e.stack || e));
      try { dialog.showErrorBox('DS Harness Cloud 初始化失败', String(e && e.message || e)); } catch {}
    }
  });

  app.on('before-quit', () => {
    isQuitting = true;
    stopHelper('before-quit');
    try { tunnel.stop(); } catch {}
    try { updater.markCleanExit(); } catch {}
    try { updater.stop(); } catch {}
    try { if (e2eServer) e2eServer.close(); } catch {}
    try { logWriter.close(); } catch {}
  });
  app.on('window-all-closed', () => {
    if (prefs.closeToTray === false) { isQuitting = true; app.quit(); }
  });
}
