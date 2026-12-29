// 新增壳模块纯逻辑单测：node --test scripts/test-shell-modules.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const require = createRequire(import.meta.url);
const logSafety = require('../log-safety.js');
const security = require('../security-guards.js');
const windowState = require('../window-state.js');
const { RendererRecovery } = require('../renderer-recovery.js');
const safety = require('../update-safety.js');
const { DesktopBrowserGuests } = require('../browser-guests.js');
const notifications = require('../notifications.js');
const updater = require('../updater.js');
const { createZipFromDir } = require('./lib-zip.mjs');

function tmpdir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

function fakeClock(start = 100000) {
  let t = start, seq = 1;
  const timers = new Map();
  const set = (fn, delay = 0) => { const id = seq++; timers.set(id, { at: t + Number(delay), fn }); return id; };
  const clear = (id) => timers.delete(id);
  const advance = (ms) => {
    const target = t + ms;
    while (true) {
      let nextId = null, nextAt = Infinity;
      for (const [id, job] of timers) if (job.at <= target && job.at < nextAt) { nextAt = job.at; nextId = id; }
      if (nextId === null) break;
      const job = timers.get(nextId);
      timers.delete(nextId);
      t = job.at;
      job.fn();
    }
    t = target;
  };
  return { now: () => t, set, clear, advance };
}

test('日志脱敏：token / Cookie / Authorization / sk-key / sharedSecret 全部屏蔽', () => {
  const input = [
    'GET https://example.com/login?token=secret123&foo=1 HTTP/1.1',
    'Cookie: dsh-auth-xxx=abcdefgh; other=1',
    'Authorization: Bearer abcdefghijklmno',
    'token=abcdefghijkl secretKey: "supersecret"',
    '"sharedSecret": "deadbeefcafe0123456789abcdef0123456789abcdef0123456789abcdef"',
    'api key sk-ABCDEFGHIJKLMNOP123456',
  ].join('\n');
  const out = logSafety.maskSecrets(input);
  for (const leak of ['secret123', 'abcdefgh', 'abcdefghijklmno', 'supersecret', 'deadbeefcafe0123456789abcdef0123456789abcdef0123456789abcdef', 'sk-ABCDEFGHIJKLMNOP123456']) {
    assert.ok(!out.includes(leak), '泄漏了 ' + leak + ' -> ' + out);
  }
  assert.ok(out.includes('foo=1'));
});

test('LogGate 折叠重复日志并限流，writer 超过大小会滚动 main.1.log', () => {
  const clock = fakeClock();
  const gate = new logSafety.LogGate({ burst: 3, perSecond: 0.01, repeatIntervalsMs: [1000, 5000], now: clock.now });
  assert.equal(gate.admit('连接失败 port=3080').write, true);
  assert.equal(gate.admit('连接失败 port=3080').write, false);
  clock.advance(1200);
  const second = gate.admit('连接失败 port=3080');
  assert.equal(second.write, true);
  assert.ok(second.repeats >= 2, '应报出折叠次数');

  const dir = tmpdir('dsh-log-test-');
  try {
    const writer = logSafety.createLogWriter({ dir, maxBytes: 300, gate: new logSafety.LogGate({ burst: 1000, perSecond: 1000 }) });
    for (let i = 0; i < 30; i++) writer.write('普通日志内容 token=tokentokentoken123456 ' + require('node:crypto').randomBytes(8).toString('base64url') + ' '.repeat(20));
    writer.close();
    assert.ok(fs.existsSync(path.join(dir, 'main.log')));
    assert.ok(fs.existsSync(path.join(dir, 'main.1.log')), '应产生滚动日志 main.1.log');
    assert.ok(!fs.readFileSync(path.join(dir, 'main.log'), 'utf8').includes('tokentokentoken123456'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('导航与权限判定：app 主机名严格校验、外链协议白名单、媒体只放音频', () => {
  assert.equal(security.isAppPageUrl('dsh-app://app/'), true);
  assert.equal(security.isAppPageUrl('dsh-app://app/index.html'), true);
  assert.equal(security.isAppPageUrl('dsh-app://evil/'), false);
  assert.equal(security.isAppPageUrl('dsh-app://app.evil.com/'), false);
  assert.equal(security.isAppPageUrl('http://app/'), false);
  assert.equal(security.isAllowedSubFrame('about:blank'), true);
  assert.equal(security.isAllowedSubFrame('http://192.0.2.10:3080/'), false);
  assert.equal(security.decidePermission('media', { isMainFrame: true, mediaTypes: ['audio'] }), true);
  assert.equal(security.decidePermission('media', { isMainFrame: true, mediaTypes: ['audio', 'video'] }), false);
  assert.equal(security.decidePermission('clipboard-sanitized-write', { isMainFrame: false }), true);
  assert.equal(security.decidePermission('clipboard-read', { isMainFrame: false }), false);
  assert.equal(security.decidePermission('geolocation', { isMainFrame: true }), false);
});

test('installNavigationGuards 拦截外链跳转和 file:/javascript: 外部打开', () => {
  class FakeWC extends EventEmitter {
    constructor() { super(); this.openHandler = null; }
    setWindowOpenHandler(fn) { this.openHandler = fn; }
  }
  const wc = new FakeWC();
  const opened = [];
  security.installNavigationGuards(wc, { openExternal: (u) => opened.push(u) });

  let prevented = false;
  wc.emit('will-navigate', { preventDefault: () => { prevented = true; } }, 'https://evil.example/page');
  assert.equal(prevented, true);
  assert.deepEqual(opened, ['https://evil.example/page']);

  prevented = false;
  wc.emit('will-navigate', { preventDefault: () => { prevented = true; } }, 'dsh-app://app/next');
  assert.equal(prevented, false);

  wc.emit('will-navigate', { preventDefault: () => {} }, 'file:///C:/Windows/win.ini');
  assert.deepEqual(opened, ['https://evil.example/page'], 'file: 不应交给 openExternal');
  wc.openHandler({ url: 'javascript:alert(1)' });
  assert.deepEqual(opened, ['https://evil.example/page'], 'javascript: 不应打开');

  let subPrevented = false;
  wc.emit('will-redirect', { preventDefault: () => { subPrevented = true; } }, 'https://evil.example/x', false, true);
  assert.equal(subPrevented, true, '主 frame 重定向到外链也要拦截');
});

test('窗口位置恢复：越界/跨屏修正、最小化时不覆盖状态、读写容错', () => {
  const area = { x: 0, y: 0, width: 1920, height: 1040 };
  const off = windowState.fitBounds({ x: -500, y: -900, width: 800, height: 700 }, area, { width: 520, height: 600 });
  assert.ok(off.x >= 0 && off.y >= 0 && off.x + off.width <= area.width);
  const big = windowState.fitBounds({ x: 0, y: 0, width: 4000, height: 3000 }, area, { width: 520, height: 600 });
  assert.equal(big.width, area.width);
  assert.equal(big.height, area.height);

  const hidden = { isDestroyed: () => false, isVisible: () => false, isMinimized: () => false, isFullScreen: () => false, getNormalBounds: () => ({ x: 1, y: 1, width: 800, height: 700 }), isMaximized: () => false };
  assert.equal(windowState.captureWindowState(hidden), null);

  const dir = tmpdir('dsh-winstate-');
  try {
    const file = path.join(dir, 'w.json');
    windowState.writeWindowState(fs, file, { version: 1, bounds: { x: 10, y: 20, width: 1200, height: 800 }, maximized: true });
    assert.deepEqual(windowState.readWindowState(fs, file).bounds, { x: 10, y: 20, width: 1200, height: 800 });
    fs.writeFileSync(file, '{bad');
    assert.equal(windowState.readWindowState(fs, file), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('RendererRecovery：双条件健康确认、退避上限、稳定期清零、旧导航围栏', async () => {
  const clock = fakeClock();
  const events = [];
  let reloads = 0, exhausted = 0;
  let pendingReloadReject = null;
  const r = new RendererRecovery({
    canRecover: () => true,
    reload: () => {
      reloads += 1;
      if (reloads === 1) return new Promise((_, rej) => { pendingReloadReject = rej; });
      return Promise.resolve();
    },
    onExhausted: () => { exhausted += 1; },
    record: (e) => events.push(e),
    setTimeoutImpl: clock.set, clearTimeoutImpl: clock.clear,
  });

  r.navigating('open');
  r.loaded();
  clock.advance(25000);
  assert.equal(reloads, 0);
  r.healthySignal();
  clock.advance(60000);
  assert.equal(events.includes('renderer.healthy'), true);

  r.fail('crash-1');
  clock.advance(0);
  assert.equal(reloads, 1);
  r.navigating('page');
  pendingReloadReject(new Error('stale rejected'));
  await Promise.resolve();
  assert.equal(events.filter(e => e === 'renderer.recovery.scheduled').length, 1, '旧导航迟到失败不应触发第二次重试');

  const r2clock = fakeClock();
  const r2 = new RendererRecovery({
    canRecover: () => true, reload: () => Promise.resolve(),
    onExhausted: () => { exhausted += 1; },
    setTimeoutImpl: r2clock.set, clearTimeoutImpl: r2clock.clear,
  });
  for (let i = 0; i < 6; i++) { r2.fail('boom'); r2clock.advance(5000); }
  assert.equal(exhausted, 1);
});

test('原子换目录：正常换入留备份；模拟第二步 rename 失败时完整还原旧目录；回滚函数有效', () => {
  const root = tmpdir('dsh-updsafe-');
  try {
    const appDir = path.join(root, 'resources', 'app');
    const staged = path.join(root, 'staged');
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(staged, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'main.js'), 'OLD');
    fs.writeFileSync(path.join(appDir, 'package.json'), '{"version":"1"}');
    fs.writeFileSync(path.join(staged, 'main.js'), 'NEW');
    fs.writeFileSync(path.join(staged, 'package.json'), '{"version":"2"}');
    const pendingFile = path.join(root, 'userdata', 'pending.json');

    const realRename = fs.renameSync;
    let renameCount = 0;
    fs.renameSync = function (...args) {
      renameCount += 1;
      if (renameCount === 2) throw new Error('模拟磁盘占用 rename 失败');
      return realRename.apply(fs, args);
    };
    assert.throws(() => safety.atomicReplaceApp({ targetAppDir: appDir, stagedAppDir: staged, pendingFile, version: '2.0.0', previousVersion: '1.0.0' }), /模拟磁盘占用/);
    fs.renameSync = realRename;
    assert.equal(fs.readFileSync(path.join(appDir, 'main.js'), 'utf8'), 'OLD', '失败后原目录必须还是旧版本');
    assert.equal(fs.existsSync(pendingFile), false, '失败时不应留下 pending');

    const res = safety.atomicReplaceApp({ targetAppDir: appDir, stagedAppDir: staged, pendingFile, version: '2.0.0', previousVersion: '1.0.0' });
    assert.equal(fs.readFileSync(path.join(appDir, 'main.js'), 'utf8'), 'NEW');
    assert.equal(fs.readFileSync(path.join(res.backupDir, 'main.js'), 'utf8'), 'OLD');
    assert.ok(fs.existsSync(pendingFile));

    assert.equal(safety.decidePendingAction(safety.readJson(fs, pendingFile), { maxAttempts: 2 }).action, 'continue');
    const rb = safety.rollbackFromBackup({ targetAppDir: appDir });
    assert.equal(rb.ok, true);
    assert.equal(fs.readFileSync(path.join(appDir, 'main.js'), 'utf8'), 'OLD', '回滚后应恢复旧文件');
    assert.equal(fs.existsSync(res.backupDir), false, '备份已被消费移回');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('updater 状态机：后台自动下载不弹模态框、通知一次；安装原子替换；未健康二次启动自动回滚', async () => {
  const root = tmpdir('dsh-upd-e2e-');
  const zipSrc = path.join(root, 'zipsrc');
  fs.mkdirSync(path.join(zipSrc, 'app'), { recursive: true });
  fs.writeFileSync(path.join(zipSrc, 'app', 'main.js'), 'NEW_CODE');
  fs.writeFileSync(path.join(zipSrc, 'app', 'package.json'), '{"name":"ds-harness-cloud","version":"9.9.9"}');
  const zipPath = path.join(root, 'pkg.zip');
  createZipFromDir(zipSrc, zipPath, '');
  const zipBuf = fs.readFileSync(zipPath);
  const sha = require('node:crypto').createHash('sha256').update(zipBuf).digest('hex');

  let serverBase = '';
  let serverManifestOverride = null;
  const server = http.createServer((req, res) => {
    const active = serverManifestOverride;
    const ver = active ? active.version : '9.9.9';
    const pkgBuf = active ? (() => {
      const dir2 = path.join(root, 'zipsrc-' + ver);
      fs.mkdirSync(path.join(dir2, 'app'), { recursive: true });
      fs.writeFileSync(path.join(dir2, 'app', 'main.js'), active.mainCode);
      fs.writeFileSync(path.join(dir2, 'app', 'package.json'), '{"name":"ds-harness-cloud","version":"' + ver + '"}');
      const zp = path.join(root, 'pkg-' + ver + '.zip');
      createZipFromDir(dir2, zp, '');
      return fs.readFileSync(zp);
    })() : zipBuf;
    if (req.url === '/__brain_shell__/update/manifest') {
      const digest = require('node:crypto').createHash('sha256').update(pkgBuf).digest('hex');
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, version: ver, url: serverBase + '/pkg.zip?ver=' + ver, sha256: digest, size: pkgBuf.length }));
    }
    if (req.url.startsWith('/pkg.zip')) {
      res.writeHead(200, { 'content-type': 'application/zip', 'content-length': pkgBuf.length });
      return res.end(pkgBuf);
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  serverBase = 'http://127.0.0.1:' + server.address().port;

  try {
    const appDir = path.join(root, 'install', 'resources', 'app');
    const userDataDir = path.join(root, 'userData');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'main.js'), 'OLD_CODE');
    fs.writeFileSync(path.join(appDir, 'package.json'), '{"name":"ds-harness-cloud","version":"1.0.0"}');
    let dialogs = 0, notifications = 0, relaunches = 0, quits = 0;
    updater.init({
      log: () => {}, userDataDir,
      dialog: { showMessageBox: async () => { dialogs += 1; return { response: 1 }; } },
      getMainWindow: () => null,
      getOrigin: async () => serverBase,
      getAuthHeaders: () => ({ Authorization: 'Bearer test' }),
      isPackaged: () => false,
      getVersion: () => '1.0.0',
      getAppPath: () => appDir,
      quit: () => { quits += 1; },
      relaunch: () => { relaunches += 1; },
      autoUpdate: () => true,
      notify: () => { notifications += 1; },
    });

    await updater.checkNow(false);
    assert.equal(updater.snapshot().phase, 'ready');
    assert.equal(dialogs, 0, '后台自动下载暂存不应弹模态确认框');
    assert.equal(notifications, 1, '下载就绪应发一次系统通知');

    await updater.installNow();
    assert.equal(fs.readFileSync(path.join(appDir, 'main.js'), 'utf8'), 'NEW_CODE');
    assert.equal(relaunches, 1);
    assert.ok(fs.existsSync(path.join(appDir + '.dsh-backup', 'main.js')));
    assert.ok(fs.existsSync(path.join(userDataDir, 'updates', 'pending.json')));

    updater.init({
      log: () => {}, userDataDir, dialog: null, getMainWindow: () => null,
      getOrigin: async () => serverBase, getAuthHeaders: () => ({ Authorization: 'Bearer test' }),
      isPackaged: () => false, getVersion: () => '9.9.9', getAppPath: () => appDir,
      quit: () => {}, relaunch: () => {}, autoUpdate: () => true,
    });
    const s1 = updater.startupCheck();
    assert.equal(s1.relaunch, false, '第一次启动应继续运行而不是立刻回滚');

    assert.equal(updater.markHealthy(), true);
    assert.equal(fs.existsSync(path.join(userDataDir, 'updates', 'pending.json')), false);
    assert.equal(fs.existsSync(appDir + '.dsh-backup'), false);

    // 换一个更高版本 10.0.0（坏包标记 BROKEN_CODE）作为第二次更新内容
    serverManifestOverride = { version: '10.0.0', mainCode: 'BROKEN_CODE' };
    updater.init({
      log: () => {}, userDataDir, dialog: null, getMainWindow: () => null,
      getOrigin: async () => serverBase, getAuthHeaders: () => ({ Authorization: 'Bearer test' }),
      isPackaged: () => false, getVersion: () => '9.9.9', getAppPath: () => appDir,
      quit: () => {}, relaunch: () => {}, autoUpdate: () => true,
    });
    await updater.checkNow(false);
    await updater.installNow();
    assert.equal(fs.readFileSync(path.join(appDir, 'main.js'), 'utf8'), 'BROKEN_CODE');

    updater.init({
      log: () => {}, userDataDir, dialog: null, getMainWindow: () => null,
      getOrigin: async () => serverBase, getAuthHeaders: () => ({ Authorization: 'Bearer test' }),
      isPackaged: () => false, getVersion: () => '9.9.9', getAppPath: () => appDir,
      quit: () => {}, relaunch: () => {}, autoUpdate: () => false,
    });
    updater.startupCheck();
    const s2 = updater.startupCheck();
    assert.equal(s2.rolledBack, true, '连续未健康启动后应触发自动回滚');
    assert.equal(fs.readFileSync(path.join(appDir, 'main.js'), 'utf8'), 'NEW_CODE', '回滚后恢复上一个可用版本（9.9.9）');
    assert.ok(updater.snapshot().lastRollback && updater.snapshot().lastRollback.ok === true);
    updater.stop();
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('客户端桌面通知：文案本地化、500ms 节流、总开关与静音', () => {
  const zh = notifications.notificationCopy({ outcome: 'turn-completed', userMessage: '你好', assistantMessage: '完成' }, 'zh-CN');
  assert.deepEqual(zh, { title: '你好', body: '完成' });
  const en = notifications.notificationCopy({ outcome: 'turn-failed' }, 'en-US');
  assert.equal(en.title, 'Turn could not finish');
  assert.equal(notifications.notificationCopy({ outcome: 'schedule-completed' }, 'zh-CN').title, '自动化任务完成');
  assert.equal(notifications.notificationCopy({ outcome: 'turn-completed' }, 'zh-CN').title, '回合已完成');
  assert.deepEqual(notifications.notificationCopy({ title: '自定义标题', body: '正文' }, 'zh-CN'), { title: '自定义标题', body: '正文' });

  const shown = [];
  let clock = 10000, enabled = true, silent = true;
  const notifier = notifications.createNotifier({
    show: (n) => { shown.push(n); return true; },
    enabled: () => enabled,
    silent: () => silent,
    now: () => clock,
  });
  assert.equal(notifier.notify({ title: 'A', body: '1' }).shown, true);
  assert.equal(notifier.notify({ title: 'B', body: '2' }).shown, false, '500ms 内应节流');
  clock += 600;
  assert.equal(notifier.notify({ title: 'C', body: '3' }).shown, true);
  assert.equal(shown[0].silent, true);
  enabled = false;
  assert.equal(notifier.notify({ title: 'D', body: '4' }).shown, false, '总开关关闭应不弹');
  enabled = true; silent = false; clock += 1000;
  notifier.notify({ title: 'E', body: '5' });
  assert.equal(shown[shown.length - 1].silent, false);
  assert.ok(shown[0].title.length <= notifications.TITLE_LIMIT);
});

test('侧栏浏览器租约：同一工作区复用 partition、webview 属性清洗、非租约拦截、权限与导航封锁', async () => {
  const beforeRequests = [];
  const fakeSession = () => ({
    setPermissionRequestHandler(fn) { this.prh = fn; },
    setPermissionCheckHandler(fn) { this.pch = fn; },
    setDevicePermissionHandler() {},
    setDisplayMediaRequestHandler() {},
    on() {},
    webRequest: { onBeforeRequest(fn) { beforeRequests.push(fn); } },
  });
  const sessions = new Map();
  const guests = new DesktopBrowserGuests({
    sessionApi: { fromPartition: (p) => { if (!sessions.has(p)) sessions.set(p, fakeSession()); return sessions.get(p); } },
    appApi: { isPackaged: false },
    hostOrigins: () => ['http://192.0.2.10:3080'],
  });
  const owner = new EventEmitter();
  owner.isDestroyed = () => false;
  owner.sent = [];
  owner.send = (ch, payload) => owner.sent.push({ ch, payload });
  const window = { webContents: owner };
  guests.bind(window);

  const r1 = guests.acquire(owner, 'ws-1');
  const r2 = guests.acquire(owner, 'ws-1');
  assert.equal(r1.partition, r2.partition, '同工作区复用 partition');
  assert.notEqual(r1.lease, r2.lease);

  let ev = { prevented: false, preventDefault() { this.prevented = true; } };
  const prefs = { nodeIntegration: true, preload: '/evil.js', disablePopups: true };
  owner.emit('will-attach-webview', ev, prefs, { src: 'about:blank#bad', partition: r1.partition });
  assert.equal(ev.prevented, true);

  ev = { prevented: false, preventDefault() { this.prevented = true; } };
  const params = { src: 'about:blank#' + r1.lease, partition: r1.partition };
  owner.emit('will-attach-webview', ev, prefs, params);
  assert.equal(ev.prevented, false);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.preload, undefined);
  assert.equal(prefs.sandbox, true);
  assert.equal(params.httpreferrer, '');

  const ses = sessions.get(r1.partition);
  let permAllowed = true;
  ses.prh(null, 'media', (ok) => { permAllowed = ok; });
  assert.equal(permAllowed, false);
  const fn = beforeRequests[0];
  const cancelResults = [];
  fn({ url: 'https://user:pass@example.com/' }, (r) => cancelResults.push(r.cancel));
  fn({ url: 'http://192.0.2.10:3080/' }, (r) => cancelResults.push(r.cancel));
  fn({ url: 'https://example.com/' }, (r) => cancelResults.push(r.cancel));
  assert.deepEqual(cancelResults, [true, true, false], '带凭据与大脑地址应拦截，普通 https 放行');

  const guest = new EventEmitter();
  guest.handlers = {};
  guest.getURL = () => 'about:blank#' + r1.lease;
  guest.isDestroyed = () => false;
  guest.setWindowOpenHandler = (fn2) => { guest.handlers.open = fn2; };
  guest.close = () => guest.emit('destroyed');
  owner.emit('did-attach-webview', {}, guest);
  guest.emit('dom-ready');
  await guests.release(owner, r1.lease);
  assert.equal(guests.leases.has(r1.lease), false);
});
