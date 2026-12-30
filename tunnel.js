'use strict';
// 客户端内置反向 SSH 隧道守护：把本机 22 端口映射到 NAS 的 127.0.0.1:<port>。
// 由客户端主进程直接拉起并监督 ssh 子进程，替代原先外部的 PowerShell 循环脚本。
// 不顶层 require electron，便于在普通 Node 里做单元测试。

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');

const DEFAULTS = {
  nasSshHost: '',
  nasSshPort: 22,
  nasSshUser: '',
};

let cfg = null;
let child = null;
let running = false;          // 期望保持运行
let stopped = false;          // 已停止（不再重连）
let restartTimer = null;
let announceTimer = null;
let backoffMs = 5000;
let healthySince = 0;
let lastExitAt = null;
let lastExitCode = null;
let lastError = '';
let stderrTail = '';
let lastRestartOnBadForwardAt = 0;

function log(...a) { try { cfg && cfg.log && cfg.log('[tunnel]', ...a); } catch {} }

/** 与安装脚本一致的端口算法：22200 + sha256(lower(hostname))[0] % 100 */
function defaultPort(hostname = os.hostname()) {
  const h = crypto.createHash('sha256').update(String(hostname).toLowerCase()).digest();
  return 22200 + (h[0] % 100);
}

/** 本机 IPv4 地址：列出全部非回环地址，同时标出哪些像局域网地址（排除常见虚拟网卡命名）。 */
function localIps() {
  const all = [];
  let ifs;
  try { ifs = os.networkInterfaces() || {}; } catch { return all; }
  for (const [name, list] of Object.entries(ifs)) {
    if (!Array.isArray(list)) continue;
    for (const ni of list) {
      try {
        if (!ni) continue;
        const fam = String(ni.family || '').toLowerCase();
        if (fam !== 'ipv4' && fam !== '4') continue;
        if (ni.internal) continue;
        // Node/Electron 网卡对象的地址字段是 address（不是 ip）
        const ip = typeof (ni.address || ni.ip) === 'string' ? String(ni.address || ni.ip) : '';
        if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip) || ip.startsWith('169.254.')) continue;
        const virtual = /vmware|virtualbox|hyper-v|wsl|docker|loopback|tap-|vpn|tailscale|zerotier|vEthernet/i.test(String(name));
        all.push({ ip, ifName: String(name), private: isPrivateIp(ip), virtual });
      } catch {}
    }
  }
  return all;
}
function isPrivateIp(ip) {
  const p = String(ip).split('.').map(Number);
  if (p.length !== 4) return false;
  if (p[0] === 10 || (p[0] === 192 && p[1] === 168)) return true;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
  return false;
}

function stateFile() { return path.join(cfg.userDataDir, 'tunnel.json'); }
function readState() {
  try { return JSON.parse(fs.readFileSync(stateFile(), 'utf8')); } catch { return {}; }
}
function writeState(patch) {
  try {
    fs.mkdirSync(cfg.userDataDir, { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify(Object.assign({}, readState(), patch, { updatedAt: new Date().toISOString() }), null, 2));
  } catch (e) { log('write state err:', e.message); }
}

function resolvePaths() {
  const installDir = cfg.getInstallDir ? cfg.getInstallDir() : '';
  const key = (cfg.getKeyPath && cfg.getKeyPath()) || (installDir ? path.join(installDir, 'runtime', 'tunnel', 'id_ed25519_dsh_tunnel') : '');
  const ssh = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
  return {
    installDir,
    key,
    ssh: fs.existsSync(ssh) ? ssh : 'ssh',
    known: path.join(cfg.userDataDir, 'tunnel_known_hosts'),
  };
}

function runQuiet(cmd, args, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let done = false;
    let out = '';
    let proc;
    try { proc = spawn(cmd, args, { windowsHide: true }); } catch { return resolve(''); }
    const finish = () => { if (done) return; done = true; resolve(out); };
    const t = setTimeout(() => { try { proc.kill(); } catch {} finish(); }, timeoutMs);
    if (t.unref) t.unref();
    try { proc.stdout && proc.stdout.on('data', (d) => { out += String(d); }); } catch {}
    proc.on('error', () => { clearTimeout(t); finish(); });
    proc.on('close', () => { clearTimeout(t); finish(); });
  });
}

/** 接管旧的 PowerShell 隧道循环，避免两个 ssh 抢同一个远端端口。 */
async function takeOverLegacyTunnel(port) {
  if (process.platform !== 'win32') return;
  const ps = [
    '$ErrorActionPreference="SilentlyContinue"',
    `Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -match 'run-tunnel\\.ps1' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`,
    `Get-CimInstance Win32_Process -Filter "Name='ssh.exe'" | Where-Object { $_.CommandLine -match '127\\.0\\.0\\.1:${port}:127\\.0\\.0\\.1:22' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`,
    `Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'DSH-Reverse-SSH-Tunnel' -ErrorAction SilentlyContinue`,
  ].join('; ');
  await runQuiet('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], 15000);
  log('legacy tunnel loop cleaned, HKCU entry removed');
}

function sshHostFromOrigin(origin) {
  try {
    const u = new URL(String(origin || ''));
    const h = u.hostname;
    if (h && h !== '127.0.0.1' && h !== 'localhost' && !/^\d+\.\d+\.\d+\.\d+$/.test(h)) return h;
  } catch {}
  return DEFAULTS.nasSshHost;
}

function sshArgs(p) {
  const c = resolvePaths();
  const host = cfg.nasSshHost || (cfg.getOrigin && sshHostFromOrigin(cfg.getOrigin())) || DEFAULTS.nasSshHost;
  return [
    '-4', // 只走 IPv4：避免 AAAA（IPv6）地址在端口转发场景下被拒绝
    '-N',
    '-o', 'BatchMode=yes',
    '-o', 'PreferredAuthentications=publickey',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=15',
    '-o', 'TCPKeepAlive=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', `UserKnownHostsFile=${c.known}`,
    '-i', c.key,
    '-p', String(cfg.nasSshPort || DEFAULTS.nasSshPort),
    '-R', `127.0.0.1:${p}:127.0.0.1:22`,
    (cfg.nasSshUser || DEFAULTS.nasSshUser) ? `${cfg.nasSshUser || DEFAULTS.nasSshUser}@${host}` : host,
  ];
}

function startChild(port) {
  if (stopped || !running) return;
  const c = resolvePaths();
  const args = sshArgs(port);
  try {
    child = spawn(c.ssh, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (e) {
    lastError = e.message;
    log('spawn ssh failed:', e.message);
    scheduleRestart();
    return;
  }
  const my = child;
  healthySince = Date.now();
  let errTail = '';
  try {
    my.stderr.on('data', (d) => { errTail = (errTail + String(d)).slice(-400); stderrTail = errTail; });
  } catch {}
  log('ssh spawned pid=' + my.pid + ' -R 127.0.0.1:' + port + ':127.0.0.1:22');
  writeState({ port, pid: my.pid, startedAt: new Date().toISOString() });
  my.on('error', (e) => { lastError = e.message; });
  my.on('exit', (code) => {
    if (child !== my) return;
    child = null;
    lastExitAt = Date.now();
    lastExitCode = code;
    if (errTail) lastError = errTail.trim().split('\n').slice(-2).join(' | ').slice(0, 300);
    writeState({ pid: null, lastExitAt, lastExitCode, lastError });
    log('ssh exited code=' + code + (lastError ? ' ' + lastError : ''));
    scheduleRestart();
  });
}

function scheduleRestart() {
  if (stopped || !running || restartTimer) return;
  // 刚连上不久就断（多半转发被拒/网络问题），保持快速重试；长跑后才断的用渐进退避
  const fast = healthySince && (Date.now() - healthySince) < 60000;
  const delay = fast ? Math.min(backoffMs, 10000) : backoffMs;
  if (!fast) backoffMs = Math.min(backoffMs * 2, 30000);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    if (stopped || !running) return;
    startChild(cfg.getPort());
  }, delay);
  if (restartTimer.unref) restartTimer.unref();
}

/** 上报给大脑，大脑据此维护 SSH 别名与主机注册；返回 {ok, reachable} */
function announce(port) {
  return new Promise((resolve) => {
    try {
      const origin = cfg.getOrigin ? cfg.getOrigin() : null;
      if (!origin) return resolve(null);
      const u = new URL(origin);
      const mod = u.protocol === 'https:' ? https : http;
      const body = JSON.stringify({
        hostname: os.hostname(),
        port,
        sshPort: 22,
        user: (cfg.getUsername && cfg.getUsername()) || os.userInfo().username,
        route: cfg.getRoute ? cfg.getRoute() : null,
        lanIps: localIps().map(x => x.ip),
        version: cfg.getVersion ? String(cfg.getVersion() || '') : '',
        ifaces: localIps().map(x => ({ ip: x.ip, private: x.private, virtual: x.virtual })),
        pid: child ? child.pid : null,
        alive: Boolean(child),
        lastError: (lastError || stderrTail.trim().split('\n').slice(-1)[0] || '').slice(0, 240) || undefined,
      });
      const req = mod.request({
        protocol: u.protocol,
        hostname: u.hostname,
        port: Number(u.port || (u.protocol === 'https:' ? 443 : 80)),
        path: '/__brain_shell__/tunnel/announce',
        method: 'POST',
        headers: Object.assign({}, cfg.getHeaders ? cfg.getHeaders() : {}, {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        }),
        timeout: 12000,
      }, (res) => {
        let data = '';
        res.on('data', (d) => { data += d; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if (parsed && parsed.ok && parsed.outdated && cfg.onOutdated) {
              try { cfg.onOutdated({ version: parsed.version || '', latestVersion: parsed.latestVersion || '' }); } catch {}
            }
            resolve(parsed);
          } catch { resolve(null); }
        });
      });
      req.on('timeout', () => { try { req.destroy(); } catch {} resolve(null); });
      req.on('error', (e) => { log('announce err:', e.message); resolve(null); });
      req.end(body);
    } catch (e) { resolve(null); }
  });
}

async function start() {
  if (running && !stopped) return status();
  cfg.port = cfg.getPort();
  const c = resolvePaths();
  if (process.platform !== 'win32') { log('non-windows, skip'); return status(); }
  if (!c.installDir || !fs.existsSync(c.key)) {
    lastError = 'tunnel key missing: ' + c.key;
    log(lastError + ' — tunnel disabled on this machine');
    writeState({ lastError, enabled: false });
    return status();
  }
  running = true;
  stopped = false;
  writeState({ enabled: true, port: cfg.port, lastError: '' });
  // 旧版 PowerShell 隧道循环只需清理一次（清理会跑 WMI 查询，约 1 秒）；之后启动不再等待
  const marker = path.join(cfg.userDataDir, '.dsh-legacy-tunnel-cleaned');
  if (!fs.existsSync(marker)) {
    await takeOverLegacyTunnel(cfg.port);
    try { fs.writeFileSync(marker, '1'); } catch {}
  }
  startChild(cfg.port);
  announce(cfg.port).then((r) => {
    if (r && r.ok && r.reachable === false) log('brain says port not reachable yet, will verify on next announce');
  }).catch(() => {});
  if (announceTimer) clearInterval(announceTimer);
  announceTimer = setInterval(async () => {
    if (stopped || !running) return;
    const p = cfg.port;
    const r = await announce(p);
    // 大脑探活发现端口连不上，但本地 ssh 还活着 → 转发可能是坏的，重拉一次
    if (r && r.ok && r.reachable === false && child && (Date.now() - lastRestartOnBadForwardAt > 60000)) {
      const aliveFor = Date.now() - (healthySince || Date.now());
      if (aliveFor > 45000) {
        lastRestartOnBadForwardAt = Date.now();
        log('brain probe unreachable, restarting ssh forward');
        try { child.kill(); } catch {}
      }
    }
  }, 45000);
  if (announceTimer.unref) announceTimer.unref();
  return status();
}

function stop() {
  stopped = true;
  running = false;
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  if (announceTimer) { clearInterval(announceTimer); announceTimer = null; }
  const p = child ? child.pid : null;
  if (child) { try { child.kill(); } catch {} child = null; }
  if (p && process.platform === 'win32') {
    try { spawn('taskkill', ['/PID', String(p), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {}
  }
  writeState({ pid: null, stoppedAt: new Date().toISOString() });
}

function status() {
  return {
    enabled: running && !stopped,
    port: cfg ? cfg.port : defaultPort(),
    pid: child ? child.pid : null,
    alive: Boolean(child),
    lastExitAt, lastExitCode, lastError, stderrTail: stderrTail.slice(-300),
  };
}

function init(context) {
  cfg = Object.assign({ port: defaultPort() }, context || {});
  cfg.getPort = () => (context && context.getPort && context.getPort()) || defaultPort();
}

/** 立即向大脑上报一次当前线路/IP/版本（刷新页面、重连后调用，让大脑马上刷新地址）。 */
function kickAnnounce() {
  if (!cfg || !cfg.port) return Promise.resolve(null);
  return announce(cfg.port);
}

module.exports = { init, start, stop, status, defaultPort, localIps, kickAnnounce };
