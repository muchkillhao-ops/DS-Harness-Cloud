'use strict';

/**
 * 主窗口尺寸/位置/最大化状态持久化与恢复边界校验。
 * 参考 anywhere-labs/dsh-desktop 的 main-window-state.ts 思路（MIT），纯 JS 实现、无 electron 依赖。
 */

const STATE_VERSION = 1;

function isSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function validBounds(b) {
  return b && typeof b === 'object'
    && isSafeInt(b.x) && isSafeInt(b.y)
    && isSafeInt(b.width) && b.width > 0
    && isSafeInt(b.height) && b.height > 0;
}

function normalizeState(value) {
  if (!value || typeof value !== 'object' || !validBounds(value.bounds)) return null;
  const { x, y, width, height } = value.bounds;
  return {
    version: STATE_VERSION,
    bounds: { x, y, width, height },
    maximized: value.maximized === true,
  };
}

/**
 * 让恢复的窗口矩形落在当前显示器工作区内：尺寸不超工作区，至少露出 64px 宽且顶边可抓。
 */
function fitBounds(bounds, workArea, minimum = { width: 520, height: 600 }) {
  if (!validBounds(bounds) || !validBounds(workArea)) return bounds;
  const minWidth = Math.min(Math.max(1, minimum.width || 1), workArea.width);
  const minHeight = Math.min(Math.max(1, minimum.height || 1), workArea.height);
  const width = Math.max(minWidth, Math.min(bounds.width, workArea.width));
  const height = Math.max(minHeight, Math.min(bounds.height, workArea.height));
  const visibleWidth = Math.max(0, Math.min(bounds.x + width, workArea.x + workArea.width) - Math.max(bounds.x, workArea.x));
  const topReachable = bounds.y >= workArea.y - 32 && bounds.y < workArea.y + workArea.height - 36;
  if (width === bounds.width && height === bounds.height && visibleWidth >= Math.min(64, width) && topReachable) {
    return { x: bounds.x, y: bounds.y, width, height };
  }
  return {
    x: Math.min(workArea.x + Math.max(0, workArea.width - width), Math.max(workArea.x, bounds.x)),
    y: Math.min(workArea.y + Math.max(0, workArea.height - height), Math.max(workArea.y, bounds.y)),
    width,
    height,
  };
}

/** 从窗口实例捕获可恢复状态（隐藏/最小化/全屏时不更新）。 */
function captureWindowState(win) {
  if (!win || win.isDestroyed() || !win.isVisible() || win.isMinimized() || win.isFullScreen()) return null;
  const bounds = win.getNormalBounds();
  if (!validBounds(bounds)) return null;
  return { version: STATE_VERSION, bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }, maximized: win.isMaximized() };
}

function readWindowState(fs, file) {
  try {
    return normalizeState(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

function writeWindowState(fs, file, state) {
  const clean = normalizeState(state);
  if (!clean) return false;
  try {
    fs.mkdirSync(require('node:path').dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(clean), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

module.exports = { normalizeState, fitBounds, captureWindowState, readWindowState, writeWindowState };
