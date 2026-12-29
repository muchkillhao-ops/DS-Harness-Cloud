'use strict';

/**
 * 客户端桌面通知（纯逻辑，不依赖 electron，可在 node --test 里直接测）。
 * 行为对齐 DSH-X：任务通知总开关 + 提示音开关、500ms 节流、标题/正文长度上限、
 * 点击回到主窗口；文案按系统语言本地化。通知源是大脑通过 /pc/poll 下发的结构化事件。
 */

const TITLE_LIMIT = 160;
const BODY_LIMIT = 1000;
const NOTIFY_GAP_MS = 500;

/**
 * 大脑事件 → 通知标题/正文。
 * notification: { outcome: 'turn-completed'|'turn-failed'|'schedule-completed'|'schedule-failed', userMessage?, assistantMessage? }
 */
function notificationCopy(notification, language) {
  const zh = String(language || '').toLowerCase().startsWith('zh');
  if (notification && typeof notification.title === 'string' && notification.title) {
    return { title: notification.title, body: typeof notification.body === 'string' ? notification.body : '' };
  }
  const outcome = notification && notification.outcome;
  if (outcome === 'schedule-completed') {
    return { title: zh ? '自动化任务完成' : 'Automation task completed', body: zh ? '一个自动化任务已完成。' : 'An automation task has finished.' };
  }
  if (outcome === 'schedule-failed') {
    return { title: zh ? '自动化任务失败' : 'Automation task failed', body: zh ? '打开 DS Harness Cloud 查看详情。' : 'Open DS Harness Cloud for details.' };
  }
  if (outcome === 'turn-completed') {
    return {
      title: notification.userMessage || (zh ? '回合已完成' : 'Turn completed'),
      body: notification.assistantMessage || (zh ? '你发起的回合已完成。' : 'A turn you started has finished.'),
    };
  }
  return { title: zh ? '回合未能完成' : 'Turn could not finish', body: zh ? '打开 DS Harness Cloud 查看详情。' : 'Open DS Harness Cloud for details.' };
}

/**
 * 通知节流器。show({title, body, silent, onClick}) 返回 false 表示系统没有弹出（不支持/失败），
 * 不占用节流窗口。enabled() 为 false 时直接不弹（任务通知总开关）。
 */
function createNotifier({ show, enabled = () => true, silent = () => false, now = () => Date.now(), gapMs = NOTIFY_GAP_MS } = {}) {
  let lastAt = 0;
  return {
    notify(notification, onClick) {
      if (typeof enabled === 'function' && !enabled()) return { shown: false, reason: 'disabled' };
      const t = now();
      if (lastAt > 0 && t - lastAt < gapMs) return { shown: false, reason: 'throttled' };
      let shown;
      try {
        shown = show({
          title: String((notification && notification.title) || '').slice(0, TITLE_LIMIT),
          body: String((notification && notification.body) || '').slice(0, BODY_LIMIT),
          silent: typeof silent === 'function' ? Boolean(silent()) : false,
          onClick,
        });
      } catch {
        shown = false;
      }
      if (shown !== false) lastAt = t;
      return { shown: shown !== false };
    },
  };
}

module.exports = { TITLE_LIMIT, BODY_LIMIT, NOTIFY_GAP_MS, notificationCopy, createNotifier };
