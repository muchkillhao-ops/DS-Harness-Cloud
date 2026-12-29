// 大脑侧的任务通知：监听会话事件，把“回合完成/失败、定时任务完成/失败”放进队列，
// 由客户端现有的 /__brain_shell__/pc/poll 长轮询带回桌面端弹系统通知。
// 纯逻辑（不依赖 DSH 运行时），可用 node --test 直接测。

const TITLE_LIMIT = 160;
const BODY_LIMIT = 1000;

const TITLE_FALLBACK = 'DS Harness Cloud';

/** 任务状态文案（通知正文，标题由会话标题提供）。 */
function outcomeBody(outcome) {
  if (outcome === 'turn-completed') return '你的任务已完成';
  if (outcome === 'turn-failed') return '任务未能完成，请打开客户端查看';
  if (outcome === 'schedule-completed') return '自动化任务已完成';
  if (outcome === 'schedule-failed') return '自动化任务失败，请打开客户端查看';
  return '你有一个新通知';
}

/**
 * 跟踪每个会话的进行中回合（思路参考 DSH-X 的 TurnAttention）。
 * 只通知用户主动发起的回合和定时任务；用户取消（aborted）不通知。
 */
export class TurnAttention {
  constructor(notify, { maxOpen = 200, titleOf = null } = {}) {
    this.notify = notify;
    this.open = new Map();
    this.maxOpen = maxOpen;
    this.titleOf = typeof titleOf === 'function' ? titleOf : null;
  }

  event(session, event) {
    try {
      if (!session || !event || !session.header) return;
      if (session.header.origin === 'subagent') return;
      const id = String(session.id || session.header.id || '');
      if (!id) return;
      const data = event.data || {};

      if (event.type === 'turn/start') {
        if (this.open.size >= this.maxOpen && !this.open.has(id)) {
          this.open.delete(this.open.keys().next().value);
        }
        this.open.set(id, { turn: data.turn, source: undefined });
        return;
      }

      const turn = this.open.get(id);
      if (!turn) return;

      if (event.type === 'user/message') {
        const kind = data.source && data.source.kind;
        if (kind !== 'user' && kind !== 'schedule') return;
        turn.source = kind;
        return;
      }

      if (event.type !== 'turn/end' || data.turn !== turn.turn) return;
      this.open.delete(id);
      if (!turn.source) return;
      const reason = data.reason && data.reason.kind;
      let sessionTitle = '';
      try { sessionTitle = this.titleOf ? String(this.titleOf(session) || '') : ''; } catch { sessionTitle = ''; }
      const title = sessionTitle || TITLE_FALLBACK;
      const push = (outcome) => this.notify({ outcome, sessionId: id, sessionTitle, title, body: outcomeBody(outcome) });

      if (turn.source === 'schedule') {
        if (reason === 'completed') push('schedule-completed');
        else if (reason === 'error' || reason === 'max-tokens') push('schedule-failed');
        return;
      }
      if (reason === 'completed') push('turn-completed');
      else if (reason === 'error' || reason === 'max-tokens') push('turn-failed');
    } catch {
      // 通知失败绝不影响会话事件本身
    }
  }

  dispose(session) {
    try {
      const id = session && String(session.id || (session.header && session.header.id) || '');
      if (id) this.open.delete(id);
    } catch {}
  }
}

/** 有界通知队列：最多 max 条、ttlMs 过期；客户端 poll 时一次性取走。 */
export function createNotificationQueue({ max = 20, ttlMs = 10 * 60 * 1000, now = () => Date.now(), id = () => (globalThis.crypto && globalThis.crypto.randomUUID ? globalThis.crypto.randomUUID() : String(Math.random())) } = {}) {
  const items = [];
  const prune = () => {
    const t = now();
    while (items.length && (items.length > max || t - items[0].at > ttlMs)) items.shift();
  };
  return {
    push(notification) {
      prune();
      items.push({ ...notification, id: id(), at: now() });
      while (items.length > max) items.shift();
    },
    drain() { prune(); return items.splice(0, items.length); },
    /** 只取走发给该客户端（target 为空 = 任意客户端；否则匹配 hostname/device）的通知，其余留给别人。 */
    drainFor({ hostname = '', device = '' } = {}) {
      prune();
      const mine = [];
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const target = items[i].target;
        if (!target || target === hostname || target === device) mine.unshift(items.splice(i, 1)[0]);
      }
      return mine;
    },
    size() { prune(); return items.length; },
    clear() { items.length = 0; },
  };
}

export { outcomeBody, TITLE_FALLBACK };
