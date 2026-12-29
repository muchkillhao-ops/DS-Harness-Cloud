'use strict';

/**
 * DS Harness Cloud 客户端壳自己的偏好（开机自启、托盘、线路、GPU 加速）。
 *
 * 这些值不属于 NAS 主机的设置文档，只影响这台电脑上的 Electron 壳，因此存在
 * 用户目录的 brain-config.json 里（配对令牌单独在 device.json）。纯函数单独放在这里，
 * 便于 `node --test` 直接测（见 scripts/test-prefs.mjs），也便于 main.js 在
 * ready 之前读取硬件加速开关。
 */

const DEFAULTS = Object.freeze({
  // auto：内网 TCP 可达时优先内网，否则走公网；lan / public 为强制线路。
  routeMode: 'auto',
  // 登录系统时启动客户端。
  openAtLogin: false,
  // 关闭窗口时最小化到托盘；关掉则关闭窗口即退出客户端。
  closeToTray: true,
  // Chromium 硬件加速；关掉后改用软件渲染，需重启客户端生效。
  hardwareAcceleration: true,
  // 发现新版本就自动下载并暂存，安装仍需用户确认（由 updater.js 执行）。
  autoUpdate: true,
  // 桌面通知（更新就绪、渲染异常降级等壳事件）。
  taskNotifications: true,
  // 桌面通知提示音（关掉只静音，不影响弹通知）。
  notificationSound: true,
});

const ROUTE_MODES = Object.freeze(['auto', 'lan', 'public']);

/** 缺字段 / 脏值一律回默认值，只认约定的类型。 */
function normalizePrefs(input) {
  const source = input && typeof input === 'object' ? input : {};
  return {
    routeMode: ROUTE_MODES.includes(source.routeMode) ? source.routeMode : DEFAULTS.routeMode,
    openAtLogin: source.openAtLogin === true,
    closeToTray: source.closeToTray !== false,
    hardwareAcceleration: source.hardwareAcceleration !== false,
    autoUpdate: source.autoUpdate !== false,
    taskNotifications: source.taskNotifications !== false,
    notificationSound: source.notificationSound !== false,
  };
}

/** 读用户配置里的偏好；文件不存在、正在被替换或内容坏了都回默认值，不抛。 */
function readPrefsFromFile(file, fsImpl = require('node:fs')) {
  try {
    const raw = fsImpl.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return normalizePrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULTS };
  }
}

module.exports = { DEFAULTS, ROUTE_MODES, normalizePrefs, readPrefsFromFile };
