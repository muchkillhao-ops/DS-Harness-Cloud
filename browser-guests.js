'use strict';

/**
 * 侧栏浏览器 <webview> 租约与隔离策略（CommonJS，Electron 依赖由调用方注入，方便 Node 单测）。
 *
 * 改编自 anywhere-labs/dsh-desktop 的 src/browser-guests.ts（MIT License，
 * Copyright (c) 2026 Anywhere Labs，完整许可见 THIRD_PARTY_NOTICES.md），
 * 并按 DS Harness Cloud 做了两点适配：
 * - IPC 打开请求通道名通过构造参数传入（客户端为 dsh-desktop:browser-open-requested）；
 * - hostOrigins 指 NAS 大脑的来源，禁止侧栏网页直接访问大脑本身。
 */

const crypto = require('node:crypto');

class DesktopBrowserGuests {
  constructor({ sessionApi, appApi, hostOrigins = () => [], openRequestChannel = 'dsh-desktop:browser-open-requested', log = () => {} } = {}) {
    this.sessionApi = sessionApi;
    this.appApi = appApi;
    this.hostOrigins = hostOrigins;
    this.openRequestChannel = openRequestChannel;
    this.log = log;
    this.partitions = new Map();
    this.leases = new Map();
    this.boundWindows = new WeakSet();
  }

  /** 给同一 workspace 复用一个进程生命周期内的隔离 partition（不持久化登录态）。 */
  acquire(owner, workspace) {
    if (typeof workspace !== 'string' || workspace.length === 0 || workspace.length > 4096) {
      throw new Error('侧栏浏览器需要一个工作区标识');
    }
    if (!owner || owner.isDestroyed()) throw new Error('侧栏浏览器窗口已关闭');
    let partition = this.partitions.get(workspace);
    if (partition === undefined) {
      partition = `dsh-sidebar-browser-${crypto.randomUUID()}`;
      this.configureSession(this.sessionApi.fromPartition(partition));
      this.partitions.set(workspace, partition);
    }
    const lease = crypto.randomUUID();
    this.leases.set(lease, { owner, partition, attached: false });
    return { lease, partition };
  }

  async release(owner, id) {
    if (typeof id !== 'string') throw new Error('侧栏浏览器租约无效');
    const lease = this.leases.get(id);
    if (!lease) return;
    if (lease.owner !== owner) throw new Error('侧栏浏览器租约不属于当前窗口');
    this.leases.delete(id);
    const guest = lease.guest;
    if (guest && !guest.isDestroyed()) {
      const destroyed = new Promise((resolve) => guest.once('destroyed', resolve));
      guest.close({ waitForBeforeUnload: false });
      await Promise.race([destroyed, new Promise((r) => setTimeout(r, 2000))]);
    }
  }

  releaseAllForOwner(owner) {
    for (const [id, lease] of [...this.leases.entries()]) {
      if (lease.owner === owner) this.release(owner, id).catch(() => {});
    }
  }

  bind(window, { attachInput = null } = {}) {
    const owner = window.webContents;
    if (this.boundWindows.has(owner)) return;
    this.boundWindows.add(owner);

    owner.on('will-attach-webview', (event, preferences, params) => {
      const id = typeof params.src === 'string' && params.src.startsWith('about:blank#')
        ? params.src.slice('about:blank#'.length) : '';
      const lease = this.leases.get(id);
      if (!lease || lease.owner !== owner || lease.attached || params.partition !== lease.partition) {
        event.preventDefault();
        this.log('webview attach blocked: unapproved lease or partition');
        return;
      }
      lease.attached = true;
      for (const key of Object.keys(preferences)) {
        if (key !== 'disablePopups') Reflect.deleteProperty(preferences, key);
      }
      Object.assign(preferences, {
        partition: lease.partition,
        nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
        contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false,
        webviewTag: false, plugins: false, navigateOnDragDrop: false, disableDialogs: true,
        devTools: !this.appApi.isPackaged,
      });
      params.httpreferrer = '';
    });

    owner.on('did-attach-webview', (_event, guest) => {
      let attachedLeaseId;
      guest.once('dom-ready', () => {
        const url = guest.getURL();
        const id = (url.startsWith('about:blank#') ? url.slice('about:blank#'.length) : '');
        const lease = this.leases.get(id);
        if (!lease || lease.owner !== owner || lease.guest !== undefined) {
          guest.close({ waitForBeforeUnload: false });
          return;
        }
        lease.guest = guest;
        attachedLeaseId = id;
        if (typeof attachInput === 'function') {
          try { lease.releaseInput = attachInput(guest, id) || null; } catch (e) { this.log('attachInput err: ' + e.message); }
        }
        guest.once('destroyed', () => {
          if (lease.releaseInput) { try { lease.releaseInput(); } catch {} }
          if (this.leases.get(id) === lease) this.leases.delete(id);
        });
      });

      guest.setWindowOpenHandler(({ url, postBody }) => {
        const lease = attachedLeaseId ? this.leases.get(attachedLeaseId) : undefined;
        if (attachedLeaseId && lease && lease.guest === guest && lease.owner === owner && !owner.isDestroyed()
          && postBody === undefined && this.allowedNavigation(url)) {
          owner.send(this.openRequestChannel, { lease: attachedLeaseId, url: new URL(url).href });
        }
        return { action: 'deny' };
      });
      guest.on('will-frame-navigate', (event) => {
        if (event.isMainFrame && !this.allowedNavigation(event.url)) event.preventDefault();
      });
      guest.on('will-redirect', (event, url, _inPlace, mainFrame) => {
        if (mainFrame && !this.allowedNavigation(url)) event.preventDefault();
      });
      guest.on('will-attach-webview', (event) => event.preventDefault());
      guest.on('login', (event, _details, _authInfo, callback) => { event.preventDefault(); callback(); });
    });

    const releaseAll = () => this.releaseAllForOwner(owner);
    owner.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) releaseAll();
    });
    owner.on('render-process-gone', releaseAll);
    owner.once('destroyed', releaseAll);
  }

  configureSession(browserSession) {
    browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    browserSession.setPermissionCheckHandler(() => false);
    if (browserSession.setDevicePermissionHandler) browserSession.setDevicePermissionHandler(() => false);
    if (browserSession.setDisplayMediaRequestHandler) browserSession.setDisplayMediaRequestHandler((_req, cb) => cb({}));
    browserSession.on('will-download', (event) => event.preventDefault());
    browserSession.webRequest.onBeforeRequest((details, callback) => {
      let url;
      try { url = new URL(details.url); } catch { return callback({ cancel: true }); }
      const network = ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol);
      const hasCredentials = url.username !== '' || url.password !== '';
      callback({ cancel: network ? (hasCredentials || this.isApplicationHost(url)) : !['about:', 'data:', 'blob:'].includes(url.protocol) });
    });
  }

  allowedNavigation(value) {
    try {
      const url = new URL(String(value || ''));
      return ['http:', 'https:'].includes(url.protocol)
        && url.username === '' && url.password === ''
        && !this.isApplicationHost(url);
    } catch {
      return false;
    }
  }

  isApplicationHost(url) {
    return this.hostOrigins().some((origin) => {
      try {
        const host = new URL(origin);
        return url.port === host.port
          && (url.hostname === host.hostname || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
      } catch { return false; }
    });
  }
}

module.exports = { DesktopBrowserGuests };
