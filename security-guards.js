'use strict';

/**
 * 终端壳的权限与导航护栏（纯判定 + 参数注入的 Electron 接线，不顶层 require electron）。
 * 设计参考 anywhere-labs/dsh-desktop 的 electron-permissions.ts / frame-navigation.ts（MIT）。
 */

const SUBFRAME_CLIPBOARD = new Set(['clipboard-sanitized-write']);
const MAIN_EXTRA_PERMISSIONS = new Set(['fullscreen', 'pointerLock', 'notifications']);

function isAppPageUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'dsh-app:' && url.host === 'app';
  } catch {
    return false;
  }
}

function isSafeExternalUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function openExternalSafe(openExternal, url) {
  if (isSafeExternalUrl(url)) {
    try { openExternal(url); } catch {}
  }
}

function isAllowedMainFrame(value) {
  return isAppPageUrl(value);
}

function isAllowedSubFrame(value) {
  const text = String(value || '');
  if (text === 'about:srcdoc' || text === 'about:blank' || text.startsWith('blob:')) return true;
  return isAppPageUrl(text);
}

/**
 * 权限判定（纯函数）：是否本窗口主 frame / 可信子 frame 的 app 页面。
 * 剪贴板写入允许同源子 frame（插件面板复制）；其余权限只允许主 frame。
 */
function isTrustedPermissionCaller({ contentsUrl, requestingUrl, ownerContents, contents, isMainFrame, permission }) {
  if (!contents || !ownerContents || contents !== ownerContents) return false;
  const onApp = isAppPageUrl(contentsUrl) && (isAppPageUrl(requestingUrl) || !requestingUrl);
  if (!onApp) return false;
  if (isMainFrame) return true;
  return SUBFRAME_CLIPBOARD.has(permission);
}

/** 纯权限决策：allow / deny（媒体权限只放纯音频）。 */
function decidePermission(permission, { isMainFrame, mediaTypes } = {}) {
  if (permission === 'media') {
    if (!isMainFrame) return false;
    const types = Array.isArray(mediaTypes) ? mediaTypes : [];
    return types.length > 0 && types.every((t) => t === 'audio');
  }
  if (permission === 'clipboard-sanitized-write') return true;
  if (!isMainFrame) return false;
  return permission === 'clipboard-read' || MAIN_EXTRA_PERMISSIONS.has(permission);
}

/** 给主窗口挂导航/重定向/子 frame/window-open 守卫。 */
function installNavigationGuards(webContents, { openExternal, onBlockedNavigation } = {}) {
  webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(openExternal, url);
    return { action: 'deny' };
  });
  webContents.on('will-navigate', (event, url) => {
    const target = typeof url === 'string' ? url : (event.url || '');
    if (!isAllowedMainFrame(target)) {
      event.preventDefault();
      if (onBlockedNavigation) onBlockedNavigation('will-navigate', target);
      openExternalSafe(openExternal, target);
    }
  });
  webContents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame && !isAllowedSubFrame(event.url)) {
      event.preventDefault();
      if (onBlockedNavigation) onBlockedNavigation('will-frame-navigate', event.url);
    }
  });
  webContents.on('will-redirect', (event, url, _isInPlace, isMainFrame) => {
    const target = typeof url === 'string' ? url : (event.url || '');
    const mainFrame = typeof isMainFrame === 'boolean' ? isMainFrame : true;
    const allowed = mainFrame ? isAllowedMainFrame(target) : isAllowedSubFrame(target);
    if (!allowed) {
      event.preventDefault();
      if (onBlockedNavigation) onBlockedNavigation('will-redirect', target);
    }
  });
}

/**
 * 给会话挂权限检查与请求处理 + 屏幕共享选择器。
 * getMainWindow() 必须返回当前主窗口（BrowserWindow）。
 */
function installSessionPermissionHandlers(targetSession, { getMainWindow, Menu, chooseScreenSources, dialogBox, notificationsEnabled = null, warn = () => {} } = {}) {
  const trusted = (contents, requestingUrl, isMainFrame, permission) => {
    const owner = getMainWindow();
    if (!owner || owner.isDestroyed() || contents.isDestroyed()) return false;
    const contentsUrl = contents.getURL();
    return isTrustedPermissionCaller({
      contentsUrl,
      requestingUrl: requestingUrl || contentsUrl,
      ownerContents: owner.webContents,
      contents,
      isMainFrame,
      permission,
    }) && isAppPageUrl(contentsUrl);
  };

  function replyOnce(callback) {
    let replied = false;
    return (value) => {
      if (replied) return;
      replied = true;
      try { callback(value); } catch (e) { warn(e); }
    };
  }

  const pageNotificationsAllowed = () => !(typeof notificationsEnabled === 'function' && !notificationsEnabled());

  targetSession.setPermissionCheckHandler((contents, permission, origin, details = {}) => {
    if (!trusted(contents, origin, details.isMainFrame !== false, permission)) return false;
    if (permission === 'notifications' && !pageNotificationsAllowed()) return false;
    return decidePermission(permission, { isMainFrame: details.isMainFrame !== false, mediaTypes: details.mediaType ? [details.mediaType] : undefined });
  });

  targetSession.setPermissionRequestHandler((contents, permission, callback, details = {}) => {
    const reply = replyOnce(callback);
    const isMainFrame = details.isMainFrame !== false;
    if (!trusted(contents, details.requestingUrl, isMainFrame, permission)) return reply(false);
    if (permission === 'notifications' && !pageNotificationsAllowed()) return reply(false);
    return reply(decidePermission(permission, { isMainFrame, mediaTypes: details.mediaTypes }));
  });

  if (targetSession.setDisplayMediaRequestHandler && Menu) {
    let picking = false;
    targetSession.setDisplayMediaRequestHandler((request, callback) => {
      const reply = replyOnce(callback);
      const owner = getMainWindow();
      if (!owner || owner.isDestroyed()) return reply({});
      const ownerContents = owner.webContents;
      const allowed = picking === false
        && request.frame === ownerContents.mainFrame
        && isAppPageUrl(request.securityOrigin)
        && ownerContents.getURL().startsWith('dsh-app://app')
        && Boolean(request.userGesture)
        && Boolean(request.videoRequested)
        && owner.isFocused();
      if (!allowed) return reply({});
      picking = true;
      Promise.resolve(chooseScreenSources())
        .then((source) => {
          if (!ownerContents.isDestroyed() && source) reply({ video: source });
          else reply({});
        })
        .catch(() => reply({}))
        .finally(() => { picking = false; });
    });
  }
}

module.exports = {
  isAppPageUrl,
  isSafeExternalUrl,
  isAllowedMainFrame,
  isAllowedSubFrame,
  decidePermission,
  isTrustedPermissionCaller,
  installNavigationGuards,
  installSessionPermissionHandlers,
};
