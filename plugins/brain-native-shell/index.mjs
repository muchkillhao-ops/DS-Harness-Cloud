import os from 'node:os';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { DeviceStore } from './devices.mjs';
import { TurnAttention, createNotificationQueue } from './notifications.mjs';

const requireTools = createRequire('/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json');
const { defineTool } = await import(requireTools.resolve('@deepseek-ai/dsh-tools'));

export const name = 'brain-native-shell';
export const inject = ['webServer', 'tools', 'connection'];

export function apply(ctx, config = {}) {
  const secret = String(config.sharedSecret || '').trim();
  const publicOrigin = String(config.publicOrigin || '').replace(/\/$/, '');
  if (!secret) throw new Error('brain-native-shell: sharedSecret is required');
  const pluginDir = path.dirname(fileURLToPath(import.meta.url));

  // ---- 设备配对与更新包来源（可在 cordis.patch.yml 覆盖） ----
  const deviceStorePath = String(config.deviceStore || path.join(process.env.DSH_HOME || '/harness/.dsh', 'brain-devices.json'));
  // 配对时授权客户端隧道公钥的目标终端 SSH 地址：
  // 可在 cordis.patch.yml 里配置，也可通过配对请求或 brain_devices 工具在线设置并持久化。
  const tunnelSshConfigFile = path.join(process.env.DSH_HOME || '/harness/.dsh', 'tunnel-ssh-target.json');
  function readTunnelSshTarget() {
    try {
      const j = JSON.parse(fs.readFileSync(tunnelSshConfigFile, 'utf8'));
      return { target: String(j.target || '').trim(), port: String(j.port || '22').trim(),
        lastOrigin: String(j.lastOrigin || '').trim(), updatedAt: j.updatedAt || null };
    } catch {}
    return { target: '', port: String(config.tunnelSshPort || '22').trim(), lastOrigin: '', updatedAt: null };
  }
  function writeTunnelSshTarget(target, port, origin) {
    const t = String(target || '').trim();
    const p = String(port || '22').trim();
    if (!/^[A-Za-z0-9._\-]+@[A-Za-z0-9._\-]+$/.test(t) || !/^\d{2,5}$/.test(p)) {
      return { ok: false, error: 'SSH 目标格式应为 user@host，端口为数字' };
    }
    const data = { target: t, port: p, lastOrigin: String(origin || '').trim(), updatedAt: Date.now() };
    const tmp = tunnelSshConfigFile + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, tunnelSshConfigFile);
    return { ok: true, ...data };
  }
  const initialTarget = String(config.tunnelSshTarget || '').trim();
  if (initialTarget) {
    try { readTunnelSshTarget(); } catch {}
    if (!readTunnelSshTarget().target) writeTunnelSshTarget(initialTarget, config.tunnelSshPort || '22', config.publicOrigin || '');
  }
  function currentTunnelSsh() {
    const saved = readTunnelSshTarget();
    return saved.target ? saved : { target: String(config.tunnelSshTarget || '').trim(), port: String(config.tunnelSshPort || '22').trim() };
  }
  const allowLegacySecret = config.allowLegacySecret !== false;
  const updatesDir = String(config.updatesDir || '/harness/workspaces/同步相关/DS-Harness-Cloud/dist');
  const deviceStore = new DeviceStore(deviceStorePath);

  // ---- PC control command queue (native shell on Windows polls outbound) ----
  const jobQueue = [];
  const pendingJobs = new Map(); // jobId -> { resolve, timer, command }
  const agentState = { lastSeen: 0, info: null, activePollers: 0 };
  // 每台客户端单独记录在线状态（按主机名），用于按设备分发控制任务
  const hostAgents = new Map();

  // ---- 任务通知队列：回合/定时任务完成或失败，客户端 poll 时带回桌面端 ----
  const notificationQueue = createNotificationQueue();
  const turnAttention = new TurnAttention((notification) => notificationQueue.push(notification), {
    titleOf: (session) => {
      try {
        const titles = ctx.get('sessionTitle');
        const snapshot = titles && typeof titles.get === 'function' ? titles.get(session) : null;
        return snapshot && typeof snapshot.title === 'string' ? snapshot.title : '';
      } catch { return ''; }
    },
  });
  const disposeSessionEvents = ctx.on('session/event', (session, event) => turnAttention.event(session, event));
  ctx.on('session/disposed', (session) => turnAttention.dispose(session));
  try { ctx.logger('brain-native-shell').info('任务通知监听已启用（回合/定时任务完成或失败）'); } catch {}

  function isAgentOnline(targetHostname = '') {
    const want = String(targetHostname || '').trim().toLowerCase();
    if (want) {
      for (const a of hostAgents.values()) {
        if (String(a.hostname).toLowerCase() === want) {
          return a.pollers > 0 || (Date.now() - a.lastSeen) < 30000;
        }
      }
      return false;
    }
    if (agentState.activePollers > 0) return true;
    return Date.now() - agentState.lastSeen < 30000;
  }

  function onlineAgentsSummary() {
    const now = Date.now();
    const out = [];
    for (const a of hostAgents.values()) {
      const online = a.pollers > 0 || (now - a.lastSeen) < 30000;
      if (online || now - a.lastSeen < 120000) out.push({ hostname: a.hostname, online, lastSeenAgoMs: now - a.lastSeen, pollers: a.pollers });
    }
    return out.sort((x, y) => Number(y.online) - Number(x.online));
  }

  function dispatchJob(command, timeoutMs = 45000, targetHostname = '') {
    const target = String(targetHostname || '').trim();
    if (!isAgentOnline(target)) {
      throw new Error(target
        ? `目标电脑 ${target} 的原生客户端不在线（客户端未运行或电脑关机），无法下发控制命令。`
        : '原生客户端控制端不在线（客户端未运行或电脑已关机），无法执行电脑控制命令。');
    }
    return new Promise((resolve, reject) => {
      const jobId = crypto.randomUUID();
      const timer = setTimeout(() => {
        pendingJobs.delete(jobId);
        const idx = jobQueue.findIndex(j => j.jobId === jobId);
        if (idx >= 0) jobQueue.splice(idx, 1);
        reject(new Error(`电脑控制命令执行超时（${Math.round(timeoutMs / 1000)}秒）${target ? '，目标：' + target : ''}`));
      }, timeoutMs);
      pendingJobs.set(jobId, { resolve, timer, command });
      jobQueue.push({ jobId, targetHostname: target, ...command });
    });
  }

  function sendJson(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(text);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on('data', (c) => {
        chunks.push(c);
        if (Buffer.concat(chunks).length > 32 * 1024 * 1024) {
          reject(new Error('body too large'));
          req.destroy();
        }
      });
      req.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
        catch { reject(new Error('invalid json')); }
      });
      req.on('error', reject);
    });
  }

  function safeEqual(a, b) {
    const left = Buffer.from(String(a));
    const right = Buffer.from(String(b));
    return left.length === right.length && crypto.timingSafeEqual(left, right);
  }

  /** 返回 {kind:'device',device} / {kind:'legacy'} / null。设备令牌优先，旧共享密钥按开关兜底。 */
  function authenticate(req) {
    const header = String(req.headers.authorization || '');
    if (!header.startsWith('Bearer ')) return null;
    const token = header.slice(7).trim();
    if (!token) return null;
    const device = deviceStore.findActiveByToken(token);
    if (device) return { kind: 'device', device };
    if (allowLegacySecret && safeEqual(token, secret)) return { kind: 'legacy' };
    return null;
  }

  function authorized(req) {
    return Boolean(authenticate(req));
  }

  /** 配对成功后把客户端生成的隧道公钥授权到本终端的 ~/.ssh/authorized_keys（设备 ID 标记，撤销时移除）。 */
  const TUNNEL_KEY_TAG = 'dsh-client';
  function terminalSsh(command) {
    const cur = currentTunnelSsh();
    if (!cur.target) return Promise.resolve('');
    return new Promise((resolve) => {
      const args = ['-4', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new',
        '-o', 'ConnectTimeout=10', '-p', cur.port, cur.target, command];
      const child = spawn('ssh', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      try { child.stdout.on('data', d => { out += String(d); }); } catch {}
      const t = setTimeout(() => { try { child.kill(); } catch {} resolve(''); }, 12000);
      child.on('error', () => { clearTimeout(t); resolve(''); });
      child.on('close', (code) => { clearTimeout(t); resolve(code === 0 ? out : ''); });
    });
  }
  function grantTunnelPublicKey(deviceId, publicKey) {
    const key = String(publicKey || '').trim();
    if (!/^ssh-ed25519 AAAA[A-Za-z0-9+/=]+(?:\s+\S+)?$/.test(key) || !deviceId) return false;
    if (!currentTunnelSsh().target) { log('tunnelSshTarget not configured, skip key grant'); return false; }
    const marker = `${TUNNEL_KEY_TAG}-${deviceId}`;
    const line = `ssh-ed25519 ${key.split(/\s+/)[1]} ${marker}`;
    const py = 'import os,sys; p=os.path.expanduser("~/.ssh/authorized_keys"); os.makedirs(os.path.dirname(p),exist_ok=True); '
      + 'cur=open(p).read() if os.path.exists(p) else ""; marker=sys.argv[1]; line=sys.argv[2]; '
      + 'sys.exit(0) if marker in cur else open(p,"w").write((cur if cur.endswith("\n") or not cur else cur+"\n")+line+"\n"); '
      + 'os.chmod(p,0o600)';
    void terminalSsh('python3 -c ' + JSON.stringify(py) + ' ' + JSON.stringify(marker) + ' ' + JSON.stringify(line));
    return true;
  }
  function revokeTunnelPublicKey(deviceId) {
    if (!deviceId || !currentTunnelSsh().target) return;
    const marker = `${TUNNEL_KEY_TAG}-${deviceId}`;
    const py = 'import os,sys; p=os.path.expanduser("~/.ssh/authorized_keys"); '
      + 'cur=open(p).read() if os.path.exists(p) else ""; lines=[l for l in cur.split("\n") if sys.argv[1] not in l]; '
      + 'open(p,"w").write("\n".join(lines))';
    void terminalSsh('python3 -c ' + JSON.stringify(py) + ' ' + JSON.stringify(marker));
  }

  function legacyAuthorized(req) {
    const header = String(req.headers.authorization || '');
    return header.startsWith('Bearer ') && safeEqual(header.slice(7).trim(), secret);
  }

  // ---- 客户端自动更新：清单与更新包 ----
  let manifestCache = { key: '', value: null };

  function readUpdateManifest() {
    const latestPath = path.join(updatesDir, 'latest.json');
    try {
      const st = fs.statSync(latestPath);
      const key = `${latestPath}:${st.mtimeMs}:${st.size}`;
      if (manifestCache.key === key && manifestCache.value) return manifestCache.value;
      const parsed = JSON.parse(fs.readFileSync(latestPath, 'utf8'));
      const file = path.basename(String(parsed.file || 'DS-Harness-Cloud-v2.zip'));
      const zipStat = fs.statSync(path.join(updatesDir, file));
      const value = {
        version: String(parsed.version || ''),
        file,
        sha256: String(parsed.sha256 || '').toLowerCase(),
        size: Number(parsed.size || zipStat.size),
        notes: String(parsed.notes || ''),
        publishedAt: parsed.builtAt || parsed.publishedAt || null,
      };
      if (!value.version || !value.sha256) return null;
      manifestCache = { key, value };
      return value;
    } catch {
      return null;
    }
  }

  function readUpdateManifestFallback() {
    try {
      const version = JSON.parse(fs.readFileSync(path.resolve(updatesDir, '..', 'package.json'), 'utf8')).version;
      const file = 'DS-Harness-Cloud-v2.zip';
      const zipPath = path.join(updatesDir, file);
      const st = fs.statSync(zipPath);
      const key = `${zipPath}:${st.mtimeMs}:${st.size}:${version}`;
      if (manifestCache.key === key && manifestCache.value) return manifestCache.value;
      const sha256 = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
      const value = { version, file, sha256, size: st.size, notes: '', publishedAt: new Date(st.mtimeMs).toISOString() };
      manifestCache = { key, value };
      return value;
    } catch {
      return null;
    }
  }

  // Resolve brain origin matching how the caller reached us (LAN IP or public domain),
  // so loginUrl / streamBaseUrl never point to an unreachable network on that client.
  function resolveRequestOrigin(req) {
    const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    const proto = ['http', 'https'].includes(fwdProto) ? fwdProto : (req.socket && req.socket.encrypted ? 'https' : 'http');
    const host = String(req.headers.host || '').trim().toLowerCase();
    // 通用版：直接采用请求自身的 Host（由本机 webServer 接收，反代/DNAT 均可），不再写死自家域名。
    if (host && /^[A-Za-z0-9.\-]+(:\d+)?$/.test(host)) return `${proto}://${host}`;
    return publicOrigin;
  }

  ctx.effect(() => {
    const disposers = [];

    // 笔记本客户端本地打开文件的字节接口：由客户端壳拦截“打开/在文件夹显示”后调用，走 Connection 登录认证。
    if (ctx.connection && ctx.connection.fetch && typeof ctx.connection.fetch.register === 'function') {
      disposers.push(ctx.connection.fetch.register({
        path: '/api/local-file-bytes',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          try {
            const q = new URL(request.url).searchParams;
            const fsSvc = ctx.get('fs');
            if (!fsSvc) return new Response('fs unavailable', { status: 503 });
            const id = q.get('sessionId');
            let targetPath = q.get('path');
            const seqStr = q.get('seq'), idxStr = q.get('index');
            const workspaceFiles = ctx.get('workspaceFiles');
            if (id && seqStr !== null && idxStr !== null) {
              const seq = Number(seqStr), index = Number(idxStr);
              const sessionQuery = ctx.get('sessionQuery');
              if (!sessionQuery || !workspaceFiles || !Number.isSafeInteger(seq) || !Number.isSafeInteger(index)) {
                return new Response('bad coordinates', { status: 400 });
              }
              const read = await sessionQuery.readEvent({ sessionId: id, seq, before: 0, after: 0 }, request.signal);
              const ev = read && read.target;
              const f = ev && ev.type === 'deliverables/presented' && ev.data && Array.isArray(ev.data.files) ? ev.data.files[index] : undefined;
              if (!f || typeof f.path !== 'string') return new Response('presented file not found', { status: 404 });
              const scope = await workspaceFiles.scopeOf(id, request.signal);
              if (!scope) return new Response('session scope not found', { status: 404 });
              targetPath = (await workspaceFiles.stat(scope, f.path, request.signal)).absolutePath;
            } else if (id && targetPath && workspaceFiles) {
              const scope = await workspaceFiles.scopeOf(id, request.signal);
              if (scope) targetPath = (await workspaceFiles.stat(scope, targetPath, request.signal)).absolutePath;
            }
            if (!targetPath) return new Response('missing path', { status: 400 });
            const t = await fsSvc.resolve(targetPath, { signal: request.signal });
            const info = await fsSvc.stat(t, request.signal);
            if (!info || info.type !== 'file') return new Response('not a regular file', { status: 404 });
            const maxBytes = 512 * 1024 * 1024;
            const size = Number(info && info.size) || 0;
            if (size > maxBytes) return new Response('file too large', { status: 413 });
            const name = String(targetPath).split(/[\\/]/).pop() || 'download';
            // 支持 HTTP Range 断点续传：206 只返回请求区间，避免每次从头重下整文件。
            const range = String(request.headers.get('range') || '');
            const mRange = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
            if (mRange) {
              const start = mRange[1] ? Number(mRange[1]) : 0;
              const end = mRange[2] ? Math.min(Number(mRange[2]), size - 1) : size - 1;
              if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= size) {
                return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
              }
              const len = end - start + 1;
              // DSH 的 fsSvc 只提供「从头读到 maxBytes」，无偏移参数；
              // 为保证字节正确，Range 时读取到 end+1 再切片（断点续传仍可省去重复写盘，
              // 但省不了终端侧读取；真正的分块并发需等底层支持 offset）。
              // 底层 fsSvc.readBytes 无 offset 参数，且会受单次读取上限约束；
              // 因此 Range 请求直接在插件内用 Node fs 按位置读取，保证真正只传请求区间。
              const fh = await fs.promises.open(String(targetPath), 'r');
              try {
                const buf = Buffer.allocUnsafe(len);
                const { bytesRead } = await fh.read(buf, 0, len, start);
                return new Response(buf.subarray(0, bytesRead), {
                status: 206,
                headers: {
                  'content-type': 'application/octet-stream',
                  'content-range': `bytes ${start}-${end}/${size}`,
                  'content-length': String(len),
                  'accept-ranges': 'bytes',
                  'x-dsh-file-name': encodeURIComponent(name),
                  'x-dsh-file-size': String(size),
                  'cache-control': 'private, no-store',
                },
                });
              } finally { await fh.close(); }
            }
            const bytes = await fsSvc.readBytes(t, request.signal, maxBytes);
            return new Response(bytes.slice(), {
              status: 200,
              headers: {
                'content-type': 'application/octet-stream',
                'content-length': String(size || bytes.length),
                'accept-ranges': 'bytes',
                'x-dsh-file-name': encodeURIComponent(name),
                'x-dsh-file-size': String(size || bytes.length),
                'cache-control': 'private, no-store',
              },
            });
          } catch (e) {
            const msg = String(e && e.message || e);
            const status = /not.?found|ENOENT/i.test(msg) ? 404 : 500;
            return new Response('local-file-bytes error: ' + msg, { status });
          }
        },
      }));
    }

    // 1. Boot payload for official dsh-app renderer shell (mirrors dsh-desktop-host ready payload)
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/boot',
      auth: 'anonymous',
      handler: async (req, res) => {
        try {
          if (!authorized(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
          const origin = resolveRequestOrigin(req);
          const entries = [];
          ctx.emit(ctx.webServer, 'webserver/entry-url', origin + '/', entries);
          const entry = entries.find(e => e.open) || entries[0];
          let loginUrl = origin + '/';
          if (entry && entry.url) {
            try {
              const u = new URL(entry.url);
              loginUrl = origin + u.pathname + u.search + u.hash;
            } catch { loginUrl = entry.url; }
          }

          const peer = ctx.connection && ctx.connection.browserPeer ? ctx.connection.browserPeer : { principal: { kind: 'owner' } };
          const injections = ctx.webServer.collectIndexInjections(peer);
          return sendJson(res, 200, { ok: true, origin, loginUrl, injections });
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: String(e && e.message || e) });
        }
      },
    }));

    // 1.5 设备配对：客户端用一次性配对码换设备令牌（令牌只在这里返回一次）
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/pair',
      auth: 'anonymous',
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        let body = {};
        try { body = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
        const result = deviceStore.pair({
          code: body.code,
          name: body.deviceName,
          platform: body.platform,
          appVersion: body.appVersion,
          hostname: body.hostname,
        });
        if (!result.ok) return sendJson(res, 401, result);
        // 终端若已配置 sshTarget，以终端配置为准，不被客户端推导值覆盖。
        if (body.sshTarget && !currentTunnelSsh().target) writeTunnelSshTarget(body.sshTarget, body.sshPort || '22', resolveRequestOrigin(req));
        grantTunnelPublicKey(result.deviceId, body.tunnelPublicKey);
        try { ctx.logger('brain-native-shell').info(`设备已配对：${result.name}（${result.deviceId}）`); } catch {}
        return sendJson(res, 200, { ...result, origin: resolveRequestOrigin(req) });
      },
    }));

    // 1.5b 用 DSH 网页 token 登录链接直接换取设备令牌（免配对码）：
    // 先经 Connection.admit 用 DSH 官方认证器验证该 token/Cookie 是本机授权凭证，
    // 再由 DeviceStore 签发普通设备令牌（可撤销、可列出），只在各自的 NAS 上生效。
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/pair/by-token',
      auth: 'anonymous',
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        let body = {};
        try { body = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
        const raw = String(body.loginUrl || body.token || '').trim();
        let token = '';
        if (raw.includes('://')) {
          try {
            const u = new URL(raw);
            if (u.pathname === '/' && u.searchParams.getAll('token').length === 1) token = u.searchParams.get('token') || '';
          } catch {}
        } else {
          token = raw.replace(/^token=/i, '');
        }
        if (!token || !/^[A-Za-z0-9_-]{16,256}$/.test(token)) return sendJson(res, 401, { ok: false, error: 'token 登录链接无效' });
        try {
          // 向本机 webServer 请求一次 /?token=...，由 DSH 官方 exchange 出会话 Cookie；
          // 再交给 webserver/authorize 验证 Cookie 是否为本机授权登录。
          const probeOrigin = resolveRequestOrigin(req);
          const exchangeUrl = probeOrigin + '/?token=' + encodeURIComponent(token);
          const exchangeRes = await fetch(exchangeUrl, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(10000) });
          await exchangeRes.body?.cancel();
          if (exchangeRes.status !== 200 && exchangeRes.status !== 303) return sendJson(res, 401, { ok: false, error: 'token 无效或已过期，请在 NAS 主机重新获取登录链接' });
          const setCookies = typeof exchangeRes.headers.getSetCookie === 'function'
            ? exchangeRes.headers.getSetCookie() : [exchangeRes.headers.get('set-cookie')].filter(Boolean);
          const cookie = setCookies.map(c => String(c).split(';')[0]).filter(c => c.startsWith('dsh-auth-')).join('; ');
          if (!cookie) return sendJson(res, 401, { ok: false, error: '未能从 token 换取登录会话' });
          const authReq = {
            headers: Object.assign({}, req.headers, { cookie }),
            method: 'GET',
            url: probeOrigin + '/',
            transport: 'http',
          };
          const admission = ctx.bail(ctx.webServer, 'webserver/authorize', authReq, 'required');
          if (!admission || admission.kind !== 'allow' || !admission.peer)
            return sendJson(res, 401, { ok: false, error: 'token 无效或已过期，请在 NAS 主机重新获取登录链接' });
          try { await admission.peer.dispose(); } catch {}
          const issuedAt = Date.now();
          const cryptoMod = await import('node:crypto');
          const deviceToken = cryptoMod.randomBytes(32).toString('base64url');
          const name = String(body.deviceName || body.hostname || '客户端').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 64) || '客户端';
          const device = {
            id: cryptoMod.randomUUID(),
            name,
            platform: String(body.platform || '').slice(0, 32),
            appVersion: String(body.appVersion || '').slice(0, 32),
            tokenHash: crypto.createHash('sha256').update(deviceToken).digest('hex'),
            createdAt: issuedAt,
            lastSeenAt: issuedAt,
            revokedAt: null,
          };
          deviceStore.devices.push(device);
          deviceStore.save();
          if (body.sshTarget && !currentTunnelSsh().target) writeTunnelSshTarget(body.sshTarget, body.sshPort || '22', resolveRequestOrigin(req));
          grantTunnelPublicKey(device.id, body.tunnelPublicKey);
          try { ctx.logger('brain-native-shell').info(`token 登录配对设备：${device.name}（${device.id}）`); } catch {}
          return sendJson(res, 200, { ok: true, deviceId: device.id, token: deviceToken, name: device.name, origin: resolveRequestOrigin(req) });
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: 'token 配对失败：' + String(e && e.message || e) });
        }
      },
    }));

    // 1.6 管理员用旧共享密钥直接生成配对码（便于 curl / 脚本）
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/pair/code',
      auth: 'anonymous',
      handler: async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        if (!legacyAuthorized(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        let body = {};
        try { body = await readBody(req); } catch {}
        const minutes = Math.max(1, Math.min(60, Number(body.minutes || body.ttlMinutes) || 10));
        const issued = deviceStore.issueCode({ ttlMs: minutes * 60 * 1000, label: body.label });
        return sendJson(res, 200, { ok: true, code: issued.code, expiresAt: issued.expiresAt });
      },
    }));

    // 1.7 自动更新清单（设备令牌或旧共享密钥都可读）
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/update/manifest',
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!authorized(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        const manifest = readUpdateManifest() || readUpdateManifestFallback();
        if (!manifest) return sendJson(res, 404, { ok: false, error: '还没有可用的客户端更新包' });
        const origin = resolveRequestOrigin(req);
        return sendJson(res, 200, { ok: true, ...manifest, url: `${origin}/__brain_shell__/update/package` });
      },
    }));

    // 1.8 自动更新包下载
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/update/package',
      auth: 'anonymous',
      handler: async (req, res) => {
        // 客户端更新包是公开可读的zip（只含应用代码，不含任何密钥/令牌），
        // 旧版客户端下载时不会带设备令牌，因此此接口不强制鉴权；已配对客户端仍可带令牌访问。

        if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        const manifest = readUpdateManifest() || readUpdateManifestFallback();
        if (!manifest) return sendJson(res, 404, { ok: false, error: '还没有可用的客户端更新包' });
        const zipPath = path.join(updatesDir, manifest.file);
        let stat;
        try { stat = fs.statSync(zipPath); } catch { return sendJson(res, 404, { ok: false, error: '更新包文件不存在' }); }
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': String(stat.size),
          'Content-Disposition': `attachment; filename="${manifest.file}"`,
          'Cache-Control': 'no-store',
        });
        if (req.method === 'HEAD') { res.end(); return; }
        fs.createReadStream(zipPath).on('error', () => { try { res.destroy(); } catch {} }).pipe(res);
      },
    }));

    // 安装包短期签名链接：?exp=<unix秒>&sig=HMAC(secret, "installer:"+exp)
    function signedInstallerOk(req) {
      if (!secret) return false;
      try {
        const u = new URL(String(req.url || ''), 'http://local');
        const exp = Number(u.searchParams.get('exp') || 0);
        const sig = String(u.searchParams.get('sig') || '');
        if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return false;
        return safeEqual(sig, crypto.createHmac('sha256', secret).update('installer:' + exp).digest('hex'));
      } catch {
        return false;
      }
    }

    // 1.9 客户端离线安装包下载（远程新机取 exe，支持 Range 断点续传）
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/download/installer',
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!authorized(req) && !signedInstallerOk(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        try {
          const files = fs.readdirSync(updatesDir)
            .filter((f) => /^DS-Harness-Cloud-Setup-.*\.exe$/.test(f))
            .map((f) => ({ f, m: fs.statSync(path.join(updatesDir, f)).mtimeMs }))
            .sort((a, b) => b.m - a.m);
          if (!files.length) return sendJson(res, 404, { ok: false, error: 'no installer found' });
          const file = path.join(updatesDir, files[0].f);
          const stat = fs.statSync(file);
          const sha = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
          const range = String(req.headers.range || '');
          const baseHeaders = {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename="${files[0].f}"`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store',
            'X-SHA256': sha,
          };
          if (req.method === 'HEAD') {
            res.writeHead(200, { ...baseHeaders, 'Content-Length': String(stat.size) });
            return res.end();
          }
          let start = 0, end = stat.size - 1, code = 200;
          const m = /^bytes=(\d+)-(\d*)$/.exec(range);
          if (m) {
            start = Number(m[1]);
            if (m[2]) end = Math.min(Number(m[2]), stat.size - 1);
            if (start > end || start >= stat.size) {
              res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
              return res.end();
            }
            code = 206;
          }
          res.writeHead(code, {
            ...baseHeaders,
            'Content-Length': String(end - start + 1),
            ...(code === 206 ? { 'Content-Range': `bytes ${start}-${end}/${stat.size}` } : {}),
          });
          fs.createReadStream(file, { start, end }).on('error', () => { try { res.destroy(); } catch {} }).pipe(res);
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: String(e && e.message || e) });
        }
      },
    }));

    // 1.10 执行端修复脚本（管理员公钥位置 + 隧道自启），同样支持签名链接
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/download/tunnel-fix',
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!authorized(req) && !signedInstallerOk(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        const file = path.join(pluginDir, 'fix-tunnel.ps1');
        let stat;
        try { stat = fs.statSync(file); } catch { return sendJson(res, 404, { ok: false, error: 'fix script missing' }); }
        const headers = {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': String(stat.size),
          'Cache-Control': 'no-store',
        };
        if (req.method === 'HEAD') { res.writeHead(200, headers); return res.end(); }
        res.writeHead(200, headers);
        fs.createReadStream(file).on('error', () => { try { res.destroy(); } catch {} }).pipe(res);
      },
    }));

    // 1.11 隧道重拉（不动屏）：.ps1 修复脚本 + 生成带签名链接的 .vbs 静默启动器
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/download/tunnel-restart',
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!authorized(req) && !signedInstallerOk(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        const file = path.join(pluginDir, 'restart-tunnel.ps1');
        let stat;
        try { stat = fs.statSync(file); } catch { return sendJson(res, 404, { ok: false, error: 'missing' }); }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': String(stat.size), 'Cache-Control': 'no-store' });
        if (req.method === 'HEAD') return res.end();
        fs.createReadStream(file).pipe(res);
      },
    }));

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/download/tunnel-restart-vbs',
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!authorized(req) && !signedInstallerOk(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        let fn = 'dsh-tunnel-restart.vbs';
        try {
          const u = new URL(String(req.url || ''), 'http://local');
          const want = String(u.searchParams.get('fn') || '');
          if (/^dsh-restart-\d+\.vbs$/.test(want)) fn = want;
        } catch {}
        const exp = Math.floor(Date.now() / 1000) + 3600;
        const sig = crypto.createHmac('sha256', secret).update('installer:' + exp).digest('hex');
        const url = `${resolveRequestOrigin(req)}/__brain_shell__/download/tunnel-restart?exp=${exp}&sig=${sig}`;
        const body = [
          'Dim sh, inner, cmd',
          'Set sh = CreateObject("WScript.Shell")',
          `inner = "iex ((New-Object Net.WebClient).DownloadString('" & "${url}" & "'))"`,
          'cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command " & Chr(34) & inner & Chr(34)',
          'sh.Run cmd, 0, False',
        ].join('\r\n') + '\r\n';
        const buf = Buffer.from(body, 'ascii');
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${fn}"`,
          'Content-Length': String(buf.length),
          'Cache-Control': 'no-store',
        });
        if (req.method === 'HEAD') return res.end();
        res.end(buf);
      },
    }));

    // 1.12 客户端内置反向隧道的上报与主机登记（主机名原样登记，不做别名映射；内网直连优先，隧道兜底）
    const tunnelStateFile = path.join(process.env.DSH_HOME || '/harness/.dsh', 'tunnel-hosts.json');
    const sshConfigFile = process.env.DSH_SSH_CONFIG_FILE || '/root/.ssh/config';
    const TUNNEL_BEGIN = '# >>> dsh managed tunnels (do not edit) >>>';
    const TUNNEL_END = '# <<< dsh managed tunnels <<<';
    const LEGACY_ALIASES = [];

    function compareVersions(a, b) {
      const pa = String(a || '').replace(/^v/i, '').split(/[-+]/)[0].split('.').map((n) => parseInt(n, 10) || 0);
      const pb = String(b || '').replace(/^v/i, '').split(/[-+]/)[0].split('.').map((n) => parseInt(n, 10) || 0);
      for (let i = 0; i < 3; i++) {
        if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
      }
      return 0;
    }

    function latestClientVersion() {
      try {
        const m = readUpdateManifest() || readUpdateManifestFallback();
        if (m && m.version) {
          return { version: String(m.version), url: `${m.url || ''}`, notes: m.notes || '' };
        }
      } catch {}
      try {
        const j = JSON.parse(fs.readFileSync(path.join(updatesDir, 'latest.json'), 'utf8'));
        return { version: String(j.version || ''), url: '', notes: j.notes || '' };
      } catch { return { version: '', url: '', notes: '' }; }
    }

    function readTunnelState() {
      try { return JSON.parse(fs.readFileSync(tunnelStateFile, 'utf8')); } catch { return {}; }
    }

    function requestClientIp(req) {
      const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (xff) return xff;
      const real = String(req.headers['x-real-ip'] || '').trim();
      if (real) return real;
      return String(req.socket && req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    }

    function probeTcp(port, timeoutMs = 800, host = '127.0.0.1') {
      return new Promise((resolve) => {
        const sock = net.connect({ host, port: Number(port) });
        let done = false;
        const finish = (ok) => { if (done) return; done = true; try { sock.destroy(); } catch {} resolve(ok); };
        sock.setTimeout(timeoutMs);
        sock.once('connect', () => finish(true));
        sock.once('timeout', () => finish(false));
        sock.once('error', () => finish(false));
      });
    }

    function isPrivateIp(ip) {
      const p = String(ip || '').split('.').map(Number);
      if (p.length !== 4 || p.some((n) => Number.isNaN(n))) return false;
      if (p[0] === 10 || (p[0] === 192 && p[1] === 168)) return true;
      return p[0] === 172 && p[1] >= 16 && p[1] <= 31;
    }

    /** 按上报的线路与 IP 选择终端连它的地址：内网 22 端口可达 → 直连该 IP；否则走反向隧道。 */
    async function pickTarget(entry) {
      const port = entry.port;
      const lan = [];
      for (const ip of entry.lanIps || []) if (isPrivateIp(ip)) lan.push(ip);
      if (entry.route === 'lan' || lan.length) {
        const checks = await Promise.all(lan.map((ip) => probeTcp(22, 600, ip).then((ok) => ({ ip, ok }))));
        const hit = checks.find((c) => c.ok);
        if (hit) return { mode: 'lan-direct', path: '内网直连', host: hit.ip, sshPort: 22, reachable: true };
      }
      const viaTunnel = await probeTcp(port, 800, '127.0.0.1');
      if (viaTunnel) return { mode: 'tunnel', path: '公网隧道', host: '127.0.0.1', sshPort: port, reachable: true };
      if (lan.length && entry.route === 'lan') return { mode: 'lan-direct', path: '内网直连', host: lan[0], sshPort: 22, reachable: false };
      return { mode: 'tunnel', path: '公网隧道', host: '127.0.0.1', sshPort: port, reachable: false };
    }

    /** 写托管段：Host 名就是主机名本身；同时清掉遗留的映射别名块。 */
    function syncSshConfig(state) {
      let text = '';
      try { text = fs.readFileSync(sshConfigFile, 'utf8'); } catch { text = ''; }
      const b = text.indexOf(TUNNEL_BEGIN);
      const e = text.indexOf(TUNNEL_END);
      if (b >= 0 && e > b) text = (text.slice(0, b) + text.slice(e + TUNNEL_END.length)).replace(/\n{3,}/g, '\n\n');
      const dropNames = new Set([...Object.keys(state), ...LEGACY_ALIASES]);
      const lines = text.split('\n');
      const kept = [];
      let i = 0;
      while (i < lines.length) {
        const m = /^\s*Host\s+(.+?)\s*$/.exec(lines[i]);
        if (m) {
          const words = m[1].split(/\s+/);
          let j = i + 1;
          while (j < lines.length && !/^\s*(Host|Match)\b/.test(lines[j])) j++;
          if (words.length === 1 && dropNames.has(words[0])) { i = j; continue; }
          for (let k = i; k < j; k++) kept.push(lines[k]);
          i = j; continue;
        }
        kept.push(lines[i]); i += 1;
      }
      const body = kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
      const block = Object.values(state).filter((v) => v && v.host && v.sshPort).map((v) => [
        `Host ${v.hostname}`,
        `  HostName ${v.host}`,
        `  Port ${v.sshPort}`,
        `  User ${v.user || 'user'}`,
        '  IdentityFile /root/.ssh/id_ed25519',
        '  StrictHostKeyChecking accept-new',
        '  UserKnownHostsFile /root/.ssh/known_hosts',
        '  ConnectTimeout 10',
        `  # dsh-mode: ${v.mode || 'tunnel'}`,
      ].join('\n')).join('\n\n');
      const next = (body ? body + '\n\n' : '') + (block ? `${TUNNEL_BEGIN}\n${block}\n${TUNNEL_END}\n` : '');
      try { if (fs.readFileSync(sshConfigFile, 'utf8') === next) return; } catch {}
      try {
        fs.mkdirSync(path.dirname(sshConfigFile), { recursive: true });
        fs.writeFileSync(sshConfigFile, next, { mode: 0o600 });
      } catch {}
    }

    // 客户端启动时补发隧道公钥（私钥丢失重建后无需重新配对）。
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/tunnel/key',
      auth: 'anonymous',
      handler: async (req, res) => {
        const auth = authenticate(req);
        if (!auth) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        let body = {};
        try { body = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
        const pub = String(body.tunnelPublicKey || '').trim();
        if (!pub || !/^ssh-ed25519 AAAA[A-Za-z0-9+/=]+(?:\s+\S+)?$/.test(pub)) return sendJson(res, 400, { ok: false, error: 'invalid public key' });
        const deviceId = auth.kind === 'device' && auth.device ? auth.device.id : '';
        if (!deviceId) return sendJson(res, 403, { ok: false, error: 'device token required' });
        const ok = grantTunnelPublicKey(deviceId, pub);
        return sendJson(res, ok ? 200 : 400, { ok, error: ok ? '' : 'tunnelSshTarget not configured' });
      },
    }));

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/tunnel/announce',
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!authorized(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        let body = {};
        try { body = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
        const hostname = String(body.hostname || '').trim().slice(0, 128);
        const port = Number(body.port);
        if (!hostname || !Number.isInteger(port) || port < 1024 || port > 65535) return sendJson(res, 400, { ok: false, error: 'invalid hostname/port' });
        const user = String(body.user || 'user').replace(/[^A-Za-z0-9_.-]/g, '') || 'user';
        const lanIps = Array.isArray(body.lanIps) ? body.lanIps.filter((x) => typeof x === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(x)).slice(0, 20) : [];
        const version = String(body.version || '').trim().slice(0, 32);
        const publicIp = requestClientIp(req);
        const latest = latestClientVersion();
        const entry = {
          hostname, port, user, lanIps, version, publicIp,
          route: ['lan', 'public', 'auto'].includes(body.route) ? body.route : 'auto',
          alive: body.alive !== false,
          lastError: body.lastError ? String(body.lastError).slice(0, 300) : '',
          updatedAt: new Date().toISOString(),
        };
        const t = await pickTarget(entry);
        Object.assign(entry, t);
        const state = readTunnelState();
        state[hostname] = entry;
        try { fs.writeFileSync(tunnelStateFile, JSON.stringify(state, null, 2), { mode: 0o600 }); } catch {}
        syncSshConfig(state);
        try { syncTunnelExecHosts(); } catch {}
        const outdated = Boolean(latest.version && version && compareVersions(latest.version, version) > 0);
        return sendJson(res, 200, { ok: true, hostname, mode: entry.mode, host: entry.host, sshPort: entry.sshPort, reachable: entry.reachable, version, latestVersion: latest.version, outdated, updateHint: outdated ? `客户端版本 ${version || '未知'} 过旧，最新为 v${latest.version}，请更新到最新版以支持完整远程能力。` : '' });
      },
    }));

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/tunnel/list',
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!authorized(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        const state = readTunnelState();
        const out = [];
        for (const v of Object.values(state)) {
          if (!v || !v.hostname) continue;
          const t = await pickTarget(v);
          Object.assign(v, { host: t.host, sshPort: t.sshPort, mode: t.mode });
          syncSshConfig(state);
          const latest = latestClientVersion();
          const outdated = Boolean(latest.version && v.version && compareVersions(latest.version, v.version) > 0);
          out.push({ hostname: v.hostname, user: v.user, publicIp: v.publicIp || '', version: v.version || '', latestVersion: latest.version || '', outdated, updateHint: outdated ? `当前 v${v.version || '未知'} < 最新 v${latest.version}，请提示用户到客户端“设置 → 检查更新”安装最新版（或从下载路由获取最新安装包）。` : '', route: v.route, mode: t.mode, path: t.path, host: t.host, sshPort: t.sshPort, reachable: t.reachable, port: v.port, lanIps: v.lanIps, lastError: v.lastError || '', ageMs: v.updatedAt ? Date.now() - Date.parse(v.updatedAt) : null });
        }
        return sendJson(res, 200, { ok: true, hosts: out });
      },
    }));

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/client-ip',
      auth: 'anonymous',
      handler: async (req, res) => sendJson(res, 200, { ok: true, ip: requestClientIp(req) }),
    }));


    // 1.13 动态注册隧道机器为 exec-host，并把其加进各会话 allowedHosts（不改变会话当前执行机）
    const tunnelExecFibers = new Map(); // handle -> { fiber, cwd, hostname }
    let SshExecHostMod = null;
    try { SshExecHostMod = requireTools('@deepseek-ai/dsh-exec-host-ssh'); } catch (e) { try { ctx.logger('brain-native-shell').warn('load dsh-exec-host-ssh failed: ' + (e && e.message)); } catch {} }

    function defaultWinNodePath(user) {
      const u = String(user || 'user').replace(/[^A-Za-z0-9_.-]/g, '') || 'user';
      return `C:\\Users\\${u}\\AppData\\Local\\Programs\\DS Harness Cloud\\runtime\\node\\node.exe`;
    }
    function defaultWinCwd(user) {
      const u = String(user || 'user').replace(/[^A-Za-z0-9_.-]/g, '') || 'user';
      return `C:\\Users\\${u}`;
    }

    function syncTunnelExecHosts(force = false) {
      const execHosts = ctx.get('execHosts');
      if (!execHosts || !SshExecHostMod || !SshExecHostMod.Config) return { error: 'execHosts or module unavailable' };
      const state = readTunnelState();
      const desired = new Map();
      for (const v of Object.values(state)) {
        if (!v || !v.hostname || !v.port) continue;
        const handle = `ssh-${v.hostname}`;
        // 若 handle 已被别的 provider 占用（不是我们自己注册的），不重复注册
        const already = execHosts.list().some((x) => String(x.handle) === handle);
        if (already && !tunnelExecFibers.has(handle) && !force) continue;
        desired.set(handle, v);
      }
      // 移除已下线/已删除的注册
      for (const [handle, rec] of [...tunnelExecFibers.entries()]) {
        if (!desired.has(handle)) {
          try { if (rec.fiber && typeof rec.fiber.dispose === 'function') rec.fiber.dispose(); } catch {}
          tunnelExecFibers.delete(handle);
        }
      }
      // 新增注册
      for (const [handle, v] of desired.entries()) {
        if (tunnelExecFibers.has(handle)) continue;
        try {
          const cfg = SshExecHostMod.Config({
            host: v.hostname,
            handle,
            displayName: v.hostname,
            configFile: '/root/.ssh/config',
            node: defaultWinNodePath(v.user),
            bootstrap: { ripgrep: { sources: ['https://registry.npmmirror.com', 'https://registry.npmjs.org'] } },
          });
          const fiber = ctx.plugin(SshExecHostMod, cfg);
          tunnelExecFibers.set(handle, { fiber, cwd: defaultWinCwd(v.user), hostname: v.hostname });
        } catch (e) {
          try { ctx.logger('brain-native-shell').warn(`register exec host ${handle} failed: ${e && e.message}`); } catch {}
        }
      }
      widenSessionAllowedHosts();
      return { handles: [...tunnelExecFibers.keys()] };
    }

    function allowedHas(allowed, id) {
      return Array.isArray(allowed) && allowed.some((e) => e && e.kind === 'exec-host' && e.id === id);
    }

    function widenSessionAllowedHosts() {
      const policy = ctx.get('execHostPolicy');
      const agents = ctx.get('agents');
      if (!policy || !agents || typeof policy.setAllowedHosts !== 'function') return 0;
      const wanted = [...tunnelExecFibers.entries()].map(([id, rec]) => ({ kind: 'exec-host', id, cwd: rec.cwd }));
      if (!wanted.length) return 0;
      let changed = 0;
      const list = typeof agents.list === 'function' ? agents.list() : [];
      for (const a of list) {
        try {
          const session = a.session || a;
          if (!session) continue;
          const allowed = policy.allowedHosts(session);
          const missing = wanted.filter((w) => !allowedHas(allowed, w.id));
          if (missing.length) {
            policy.setAllowedHosts(session, [...allowed, ...missing]);
            changed++;
          }
        } catch {}
      }
      return changed;
    }

    try {
      ctx.on('agent/created', ({ agent } = {}) => {
        setTimeout(() => {
          try {
            const policy = ctx.get('execHostPolicy');
            if (!policy || !agent || !agent.session) return;
            const wanted = [...tunnelExecFibers.entries()].map(([id, rec]) => ({ kind: 'exec-host', id, cwd: rec.cwd }));
            const allowed = policy.allowedHosts(agent.session);
            const missing = wanted.filter((w) => !allowedHas(allowed, w.id));
            if (missing.length) policy.setAllowedHosts(agent.session, [...allowed, ...missing]);
          } catch {}
        }, 300).unref?.();
      });
    } catch {}
    const execSyncTimer = setInterval(() => { try { syncTunnelExecHosts(); } catch {} }, 30000);
    if (execSyncTimer.unref) execSyncTimer.unref();
    disposers.push(() => { clearInterval(execSyncTimer); });
    setTimeout(() => { try { syncTunnelExecHosts(); } catch {} }, 4000).unref?.();

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/exec-hosts',
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!authorized(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        let forced = false;
        if (/[?&]refresh=1/.test(String(req.url || ''))) {
          forced = true;
          for (const [h, rec] of [...tunnelExecFibers.entries()]) {
            try { if (rec.fiber && typeof rec.fiber.dispose === 'function') await rec.fiber.dispose(); else if (typeof rec.fiber === 'function') rec.fiber(); } catch {}
            tunnelExecFibers.delete(h);
          }
          await new Promise((r) => setTimeout(r, 1500));
        }
        const r = syncTunnelExecHosts(forced);
        const execHosts = ctx.get('execHosts');
        return sendJson(res, 200, {
          ok: true,
          tunnelHandles: [...tunnelExecFibers.keys()],
          allExecHosts: execHosts ? execHosts.list().map((x) => ({ handle: String(x.handle), displayName: x.displayName })) : [],
          syncResult: r,
        });
      },
    }));

    // 2. Agent long-poll: native shell polls for pending PC control commands
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/pc/poll',
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!authorized(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        let body = {};
        try { body = await readBody(req); } catch {}

        const myHost = String(body.hostname || '').trim();
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          agentState.activePollers = Math.max(0, agentState.activePollers - 1);
          if (myHost) {
            const rec = hostAgents.get(myHost);
            if (rec) rec.pollers = Math.max(0, (rec.pollers || 0) - 1);
          }
        };
        agentState.activePollers += 1;
        res.on('close', release);
        res.on('finish', release);

        const nowTs = Date.now();
        agentState.lastSeen = nowTs;
        agentState.info = {
          hostname: body.hostname || '',
          device: body.device || '',
          screen: body.screen || null,
          version: body.version || 1,
          helperRunning: Boolean(body.helperRunning),
          onDemand: Boolean(body.onDemand),
        };
        if (myHost) {
          const prev = hostAgents.get(myHost) || { hostname: myHost, pollers: 0 };
          prev.lastSeen = nowTs;
          prev.pollers = (prev.pollers || 0) + 1;
          prev.screen = body.screen || prev.screen || null;
          prev.helperRunning = Boolean(body.helperRunning);
          prev.version = body.version || prev.version || 1;
          hostAgents.set(myHost, prev);
        }

        const hasJobForMe = () => jobQueue.some(j => !j.targetHostname || (myHost && j.targetHostname.toLowerCase() === myHost.toLowerCase()));
        const hasNotifForMe = () => notificationQueue.hasFor ? notificationQueue.hasFor({ hostname: myHost, device: body.device || '' }) : notificationQueue.size() > 0;

        const deadline = Date.now() + 22000;
        while (!hasJobForMe() && !hasNotifForMe() && Date.now() < deadline && !res.writableEnded) {
          agentState.lastSeen = Date.now();
          if (myHost) { const rec = hostAgents.get(myHost); if (rec) rec.lastSeen = Date.now(); }
          await new Promise(r => setTimeout(r, 500));
        }
        if (res.writableEnded || res.destroyed) { release(); return; }
        const notifications = notificationQueue.drainFor({ hostname: myHost, device: body.device || '' });
        // 按目标机器匹配任务：带 targetHostname 的只给该机器；不带的是兼容旧版广播任务
        const jobIdx = jobQueue.findIndex(j => !j.targetHostname || (myHost && j.targetHostname.toLowerCase() === myHost.toLowerCase()));
        if (jobIdx >= 0) {
          const job = jobQueue.splice(jobIdx, 1)[0];
          release();
          return sendJson(res, 200, { ok: true, job, notifications });
        }
        release();
        return sendJson(res, 200, { ok: true, job: null, notifications });
      },
    }));

    // 3. Agent result callback
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/pc/result',
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!authorized(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        let body = {};
        try { body = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
        const pending = pendingJobs.get(body.jobId);
        if (!pending) return sendJson(res, 404, { ok: false, error: 'job not found or expired' });
        pendingJobs.delete(body.jobId);
        clearTimeout(pending.timer);
        pending.resolve(body.result || { ok: body.ok !== false, summary: body.summary || '' });
        return sendJson(res, 200, { ok: true });
      },
    }));

    // 3.4 通用通知下发（大脑侧脚本/插件调用）：客户端 poll 时带回并弹桌面通知。
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/notify',
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!authorized(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
        let body = {};
        try { body = await readBody(req); } catch { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
        const outcome = typeof body.outcome === 'string' ? body.outcome.slice(0, 64) : '';
        const title = typeof body.title === 'string' ? body.title.slice(0, 160) : '';
        const text = typeof body.body === 'string' ? body.body.slice(0, 1000) : '';
        if (!outcome && !title) return sendJson(res, 400, { ok: false, error: 'outcome 或 title 必填' });
        const target = typeof body.target === 'string' ? body.target.slice(0, 128) : '';
        notificationQueue.push({ outcome, title, body: text, source: 'api', ...(target ? { target } : {}) });
        return sendJson(res, 200, { ok: true, queued: notificationQueue.size() });
      },
    }));

    // 3.5 Desktop onboarding auto-complete: this brain is already configured,
    // mark the desktop onboarding settings namespace as done so new clients skip the welcome wizard.
    async function completeOnboarding() {
      const settings = ctx.get('settings');
      if (!settings || typeof settings.update !== 'function') return { ok: false, error: 'settings service unavailable' };
      await settings.update('ui-settings-account', { step: 'done' });
      return { ok: true };
    }
    let onboardingDone = false;
    const tryOnboarding = async (attempt = 0) => {
      if (onboardingDone) return;
      try {
        const r = await completeOnboarding();
        if (r.ok) { onboardingDone = true; try { ctx.logger('brain-native-shell').info('ui-settings-account step=done'); } catch {} return; }
      } catch (e) {
        try { ctx.logger('brain-native-shell').warn('onboarding complete attempt ' + attempt + ': ' + (e && e.message || e)); } catch {}
      }
      if (attempt < 8 && !disposed) setTimeout(() => tryOnboarding(attempt + 1), 5000);
    };
    let disposed = false;
    setTimeout(() => tryOnboarding(0), 6000).unref();

    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/complete-onboarding',
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!authorized(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        try {
          const r = await completeOnboarding();
          if (r.ok) onboardingDone = true;
          return sendJson(res, r.ok ? 200 : 503, r);
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: String(e && e.message || e) });
        }
      },
    }));

    // 4. Controller health endpoint (HTTP quick check without invoking model tool)
    disposers.push(ctx.webServer.register({
      kind: 'exact',
      path: '/__brain_shell__/pc/status',
      auth: 'anonymous',
      handler: async (req, res) => {
        if (!authorized(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
        const online = isAgentOnline();
        return sendJson(res, 200, {
          ok: true,
          online,
          activePollers: agentState.activePollers,
          pendingNotifications: notificationQueue.size(),
          lastSeenAgoMs: agentState.lastSeen ? Date.now() - agentState.lastSeen : null,
          agent: agentState.info,
        });
      },
    }));

    // 5. Model tool: pc_c_control (direct GUI control via native shell on target Windows PC)
    const pcControlTool = defineTool({
      name: 'pc_c_control',
      description: '观察并操控指定 Windows 电脑的屏幕/鼠标键盘（任务按 device 参数指定的机器定向分发，不会被其它客户端抢走）。多机同时在线时必须传 device（机器主机名，如 DESKTOP-01 或 LAPTOP-01）。【重要优先级】：1) 跑命令优先用 SSH（示例：ssh DESKTOP-01 / ssh LAPTOP-01），2) 网页优先 browser_cdp，3) 只有必须看屏幕、操作原生桌面软件时才用本工具。控制用户日常电脑前先确认当前对话对应哪台机器。',
      parameters: {
        device: { type: 'string', description: '目标电脑主机名（如 DESKTOP-01、LAPTOP-01）；指定后任务只发给这台机器，其它客户端抢不到。多机在线强烈建议传。不传则走旧共享队列（谁在线谁领）' },
        action: { type: 'string', required: true, description: 'status（查在线状态，不截图）| start（预热启动电脑控制助手，一般可省略）| stop（立即关闭电脑控制助手，结束控制任务后可调用）| screenshot（截取当前屏幕并把图片直接返回给模型）| click（单击，需 x,y）| double_click（双击，需 x,y）| move（移动鼠标，需 x,y）| scroll（滚轮，需 deltaY，正数向下滚负数向上滚）| type（输入文本，需 text，支持中文）| key（组合键/单键，需 keys，如 "ctrl+v"、"alt+tab"、"enter"、"esc"）| launch（在 C 桌面启动软件/打开文件/打开网址，需 path）' },
        x: { type: 'number', description: '坐标 x（对应最近一次 screenshot 图像上的像素位置）' },
        y: { type: 'number', description: '坐标 y（对应最近一次 screenshot 图像上的像素位置）' },
        button: { type: 'string', description: '鼠标按键：left（默认）| right | middle' },
        deltaY: { type: 'number', description: '滚轮位移量（如 600 向下滚动一格多，-600 向上滚）' },
        text: { type: 'string', description: 'type 时要输入的文本内容' },
        keys: { type: 'string', description: 'key 时的按键名或组合键（+ 分隔，如 "ctrl+c"）' },
        path: { type: 'string', description: 'launch 时要打开的程序路径、文件路径或 URL' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => {
          const blocks = [];
          if (value && value.imageRef) blocks.push({ type: 'image', attachment: value.imageRef });
          blocks.push({ type: 'text', text: (value && value.summary) || '(无输出)' });
          return blocks;
        },
      },
      execute: async (args) => {
        const targetDev = String(args.device || '').trim();
        if (args.action === 'status') {
          const list = onlineAgentsSummary();
          const listText = list.length ? list.map(a => `${a.hostname}${a.online ? '在线' : '离线'}`).join('、') : '暂无客户端在线';
          if (targetDev) {
            const online = isAgentOnline(targetDev);
            const rec = [...hostAgents.values()].find(a => String(a.hostname).toLowerCase() === targetDev.toLowerCase());
            return { online, agents: list, summary: `${targetDev} ${online ? '在线' : '离线（无心跳或客户端未运行）'}${rec && rec.screen ? '，屏幕 ' + JSON.stringify(rec.screen) : ''}。当前在线客户端：${listText}。` };
          }
          return { online: isAgentOnline(), agents: list, summary: `当前在线客户端：${listText}。（提示：多机在线时请用 device 参数指定目标机器）` };
        }

        if (args.action === 'screenshot') {
          const res = await dispatchJob({ action: 'screenshot' }, 45000, targetDev);
          if (!res.ok || !res.jpegBase64) throw new Error(res.error || '截图失败');
          const bytes = Buffer.from(res.jpegBase64, 'base64');
          const attachments = ctx.get('attachments');
          if (!attachments || typeof attachments.saveImage !== 'function') {
            const dir = '/harness/workspaces/pc-c-control';
            fs.mkdirSync(dir, { recursive: true });
            const p = path.join(dir, `shot-${Date.now()}.jpg`);
            fs.writeFileSync(p, bytes);
            return { summary: `截图已保存到 ${p}（图像尺寸 ${res.width}x${res.height}，真实屏幕 ${res.screenWidth}x${res.screenHeight}）。请调用 read_image 查看。` };
          }
          const ref = await attachments.saveImage({ data: new Uint8Array(bytes), mediaType: 'image/jpeg', name: `pc-c-${Date.now()}.jpg` });
          return {
            summary: `${targetDev || res.hostname || '桌面客户端'} 当前屏幕截图（图像 ${res.width}x${res.height}，点击坐标直接按这张图上的像素给 x、y 即可）。当前鼠标位置：(${res.cursorX}, ${res.cursorY})。`,
            imageRef: ref,
          };
        }

        const res = await dispatchJob({
          action: args.action,
          x: args.x,
          y: args.y,
          button: args.button || 'left',
          deltaY: args.deltaY || 0,
          text: args.text || '',
          keys: args.keys || '',
          path: args.path || '',
        }, 40000, targetDev);
        if (!res || res.ok === false) throw new Error(res && (res.error || res.summary) ? (res.error || res.summary) : '电脑控制执行失败');
        return { summary: `[目标:${targetDev || '未指定'}] ` + (res.summary || `已执行 ${args.action}`) };
      },
    });

    // 6. Model tool: 设备配对与授权管理（生成配对码 / 查看 / 撤销 / 重命名）
    const devicesTool = defineTool({
      name: 'brain_devices',
      description: '管理 DS Harness Cloud 客户端的设备授权：生成一次性配对码（新客户端首次配对或重新配对用）、列出已配对设备、撤销或重命名设备。设备令牌替代旧版内置静态密钥；撤销后该设备下一次请求即失效，需要在客户端重新配对。',
      parameters: {
        action: { type: 'string', required: true, description: 'code（生成一次性配对码）| list（列出已配对设备）| status（查询各接入客户端的主机名、局域网 IP、连接地址、SSH 可达性、客户端版本与过旧提示）| revoke（撤销设备）| rename（重命名设备）| tunnel-ssh-target（查看或设置配对时授权客户端公钥的终端 SSH 目标，参数 target=user@host、port=端口）' },
        target: { type: 'string', description: 'revoke / rename 的设备 ID 或设备名' },
        name: { type: 'string', description: 'rename 的新名称；code 时作为备注' },
        minutes: { type: 'number', description: '配对码有效期（分钟，默认 10，最长 60）' },
        port: { type: 'string', description: 'tunnel-ssh-target 的 SSH 端口（默认 22）' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: (value && value.summary) || '(无输出)' }],
      },
      execute: async (args) => {
        if (args.action === 'tunnel-ssh-target') {
          if (!args.target) {
            const cur = currentTunnelSsh();
            return { summary: cur.target ? `当前终端 SSH 公钥授权目标：${cur.target}:${cur.port}` : '尚未配置终端 SSH 公钥授权目标；首次配对时客户端携带 sshTarget 会自动设置，或用 action=tunnel-ssh-target, target=user@host, port=22 设置。',
              target: cur.target || '', port: cur.port || '22' };
          }
          const r = writeTunnelSshTarget(args.target, args.port || '22', '');
          return r.ok
            ? { summary: `已设置终端 SSH 公钥授权目标：${r.target}:${r.port}（配对时客户端公钥将授权到该目标）`, ...r }
            : { summary: '设置失败：' + r.error, ...r };
        }
        if (args.action === 'code') {
          const minutes = Math.max(1, Math.min(60, Number(args.minutes) || 10));
          const issued = deviceStore.issueCode({ ttlMs: minutes * 60 * 1000, label: args.name || '' });
          const until = new Date(issued.expiresAt).toLocaleString('zh-CN', { hour12: false });
          return {
            summary: `一次性配对码：${issued.code}\n有效期到 ${until}（${minutes} 分钟），仅可使用一次。\n在 Windows 客户端的“设备配对”窗口输入；客户端需为 0.3.0 或更高版本。`,
            code: issued.code,
            expiresAt: issued.expiresAt,
          };
        }
        if (args.action === 'status') {
          const state = readTunnelState();
          const latest = latestClientVersion();
          const out = [];
          for (const v of Object.values(state)) {
            if (!v || !v.hostname) continue;
            const t = await pickTarget(v);
            Object.assign(v, { host: t.host, sshPort: t.sshPort, mode: t.mode });
            const outdated = Boolean(latest.version && v.version && compareVersions(latest.version, v.version) > 0);
            out.push({
              hostname: v.hostname, user: v.user, publicIp: v.publicIp || '', route: v.route, mode: t.mode, address: `${t.host}:${t.sshPort}`,
              sshReachable: t.reachable, path: t.path, lanIps: v.lanIps || [], version: v.version || '未知', latestVersion: latest.version || '',
              outdated, updateHint: outdated ? `版本 v${v.version || '未知'} 过旧，最新 v${latest.version}，请到客户端“设置 → 检查更新”下载安装` : '',
              lastReportAgoSec: v.updatedAt ? Math.round((Date.now() - Date.parse(v.updatedAt)) / 1000) : null,
            });
          }
          const paired = deviceStore.list().map(d => `${d.name}（${d.revokedAt ? '已撤销' : '有效'}，客户端记录 ${d.appVersion || '-'}，ID ${d.id}）`);
          const lines = out.map(h => `${h.hostname}｜用户 ${h.user}｜公网出口 IP ${h.publicIp || '未知'}｜局域网 IP ${h.lanIps.join(', ') || '未上报'}｜当前走 ${h.path || h.mode}（${h.address}）｜SSH ${h.sshReachable ? '可连' : '不可连'}｜客户端版本 v${h.version}（最新 v${h.latestVersion}）${h.outdated ? '【过旧，需更新：' + h.updateHint + '】' : ''}`);
          return { summary: (lines.length ? '已接入隧道客户端：\n' + lines.join('\n') : '暂无客户端上报隧道。') + '\n\n配对设备：' + (paired.join('；') || '无'), hosts: out, pairedDevices: deviceStore.list() };
        }

        if (args.action === 'list') {
          const devices = deviceStore.list();
          if (devices.length === 0) return { summary: '还没有配对过任何设备。用 action=code 生成一次性配对码。', devices: [] };
          const lines = devices.map((d) => {
            const state = d.revokedAt ? '已撤销' : '有效';
            const seen = d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString('zh-CN', { hour12: false }) : '从未';
            return `- ${d.name}｜${state}｜${d.platform || '未知平台'}｜客户端 ${d.appVersion || '未知'}｜最近在线 ${seen}｜ID ${d.id}`;
          });
          return { summary: `已配对设备（${devices.length}）：\n${lines.join('\n')}`, devices };
        }
        if (args.action === 'revoke') {
          const revoked = deviceStore.revoke(args.target);
          if (!revoked) throw new Error('没找到这个设备（按 ID 或名称）');
          revokeTunnelPublicKey(revoked.id);
          return { summary: `已撤销设备：${revoked.name}（${revoked.id}）。该设备下一次请求会被拒绝，需要在客户端重新配对。` };
        }
        if (args.action === 'rename') {
          const renamed = deviceStore.rename(args.target, args.name);
          if (!renamed) throw new Error('没找到这个设备，或新名称为空');
          return { summary: `设备已重命名为：${renamed.name}（${renamed.id}）` };
        }
        throw new Error('未知 action：' + args.action);
      },
    });

    const disposeTool = ctx.tools.register(pcControlTool);
    const disposeDevicesTool = ctx.tools.register(devicesTool);
    return () => {
      disposed = true;
      try { disposeTool(); } catch {}
      try { disposeDevicesTool(); } catch {}
      try { deviceStore.dispose(); } catch {}
      for (const d of disposers) { try { d(); } catch {} }
      for (const [, p] of pendingJobs) { clearTimeout(p.timer); p.resolve({ ok: false, error: 'plugin disposed' }); }
      pendingJobs.clear();
      jobQueue.length = 0;
      notificationQueue.clear();
      try { disposeSessionEvents(); } catch {}
    };
  });
}

// hot-reload probe 1798207400-notifications
