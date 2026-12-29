'use strict';

/**
 * 客户端日志的脱敏与防爆（纯函数 + 同步文件写入，不依赖 electron，可在 node --test 里直接测）。
 * 脱敏规则改编自 anywhere-labs/dsh-desktop 的 mask-secrets.ts（MIT，见 THIRD_PARTY_NOTICES.md）。
 */

const MASK = '****';
const COOKIE_HEADER = /\b(Set-Cookie|Cookie)\s*:[^\r\n]*/giu;
const AUTHORIZATION_HEADER = /\bAuthorization\s*:\s*([^\r\n]*)/giu;
const WEB_URL = /https?:\/\/[^\s<>"']+/giu;
const SENSITIVE_QUERY_KEY = /(?:auth|code|credential|key|password|secret|signature|token)/iu;
const SECRET_FIELD_NAME = String.raw`access[_-]?token|auth[_-]?token|(?:x[_-])?api[_-]?key|secret[_-]?key|authorization|auth|client[_-]?secret|code|credential|id[_-]?token|password|passwd|private[_-]?key|refresh[_-]?token|secret|session(?:id)?|signature|token|sharedSecret`;
const QUOTED_NAMED_SECRET = new RegExp(
  String.raw`(["'])(${SECRET_FIELD_NAME})\1(\s*:\s*)(["'])(?:\\.|(?!\4)[^\\])*\4`,
  'giu',
);
const NAMED_SECRET = new RegExp(
  String.raw`\b(${SECRET_FIELD_NAME})\b(\s*[:=]\s*)(?!(?:Bearer|Basic)\b)[^\s,;&]+`,
  'giu',
);
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9]{12,}/gu,
  /\b[a-zA-Z0-9]{40,}\b/gu,
  /Bearer\s+[A-Za-z0-9._-]+/giu,
  /Basic\s+[A-Za-z0-9+/]+={0,2}/giu,
];

function maskUrl(raw) {
  const trailing = /[),.;]+$/u.exec(raw)?.[0] ?? '';
  const value = trailing === '' ? raw : raw.slice(0, -trailing.length);
  try {
    const url = new URL(value);
    if (url.username !== '') url.username = MASK;
    if (url.password !== '') url.password = MASK;
    for (const name of url.searchParams.keys()) {
      if (SENSITIVE_QUERY_KEY.test(name)) url.searchParams.set(name, MASK);
    }
    return `${url.href}${trailing}`;
  } catch {
    return raw;
  }
}

/** 屏蔽常见凭证形态，保留可读上下文。 */
function maskSecrets(text) {
  let out = String(text ?? '');
  out = out
    .replace(COOKIE_HEADER, (_m, name) => `${name}: ${MASK}`)
    .replace(WEB_URL, maskUrl)
    .replace(QUOTED_NAMED_SECRET, (_m, q1, key, sep, q2) => `${q1}${key}${q1}${sep}${q2}${MASK}${q2}`)
    .replace(AUTHORIZATION_HEADER, (_m, value) => {
      const scheme = /^(Bearer|Basic)\b/iu.exec(value)?.[1];
      return `Authorization: ${scheme === undefined ? '' : `${scheme} `}${MASK}`;
    })
    .replace(NAMED_SECRET, (_m, name, sep) => `${name}${sep}${MASK}`);
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match) => {
      const scheme = /^(Bearer|Basic)/iu.exec(match)?.[1];
      if (scheme !== undefined) return `${scheme} ****`;
      return `${match.slice(0, 3)}${MASK}`;
    });
  }
  return out;
}

/** 日志洪峰闸门：相同行（数字归一化后）折叠计数，令牌桶限制最大写入速率。纯逻辑，可注入时钟。 */
class LogGate {
  constructor({ burst = 200, perSecond = 20, recentLines = 32, repeatIntervalsMs = [60_000, 300_000, 900_000], now = () => Date.now() } = {}) {
    this.burst = burst;
    this.perSecond = perSecond;
    this.recentLimit = recentLines;
    this.repeatIntervalsMs = repeatIntervalsMs;
    this.now = now;
    this.tokens = burst;
    this.refilledAt = now();
    this.recent = new Map();
    this.dropped = 0;
  }

  refill(now) {
    const elapsed = Math.max(0, now - this.refilledAt);
    this.tokens = Math.min(this.burst, this.tokens + (elapsed / 1000) * this.perSecond);
    this.refilledAt = now;
  }

  /**
   * 判断这一条要不要写；返回 { write, repeats, droppedBefore }。
   * repeats > 0 表示本次把此前折叠掉的重复次数一并报出。
   */
  admit(line) {
    const now = this.now();
    this.refill(now);
    const key = String(line).slice(0, 600).replace(/\d+/gu, '#');
    const existing = this.recent.get(key);
    if (existing) {
      existing.count += 1;
      existing.last = now;
      this.recent.delete(key);
      this.recent.set(key, existing);
      const interval = this.repeatIntervalsMs[Math.min(existing.stage, this.repeatIntervalsMs.length - 1)];
      if (now - existing.flushedAt >= interval) {
        existing.flushedAt = now;
        existing.stage += 1;
        const repeats = existing.count - 1;
        existing.count = 1;
        return { write: true, repeats, droppedBefore: 0 };
      }
      return { write: false, repeats: 0, droppedBefore: 0 };
    }

    if (this.tokens < 1) {
      this.dropped += 1;
      return { write: false, repeats: 0, droppedBefore: 0 };
    }
    const droppedBefore = this.dropped;
    this.dropped = 0;
    this.tokens -= 1;
    this.recent.set(key, { count: 1, last: now, flushedAt: now, stage: 0 });
    while (this.recent.size > this.recentLimit) this.recent.delete(this.recent.keys().next().value);
    return { write: true, repeats: 0, droppedBefore };
  }

  /** 退出前把还没报出的折叠计数汇总成一行（没有则回 null）。 */
  drainSummary() {
    let repeats = 0;
    for (const entry of this.recent.values()) repeats += Math.max(0, entry.count - 1);
    const parts = [];
    if (repeats > 0) parts.push(`重复日志折叠 ${repeats} 条`);
    if (this.dropped > 0) parts.push(`超速率丢弃 ${this.dropped} 条`);
    this.dropped = 0;
    this.recent.clear();
    return parts.length ? parts.join('；') : null;
  }
}

/** 同步追加日志文件，带脱敏、限流与单文件滚动（main.log 超 maxBytes 时滚成 main.1.log）。 */
function createLogWriter({ fs: f = require('node:fs'), dir, fileName = 'main.log', maxBytes = 8 * 1024 * 1024, gate = new LogGate() } = {}) {
  const file = require('node:path').join(dir, fileName);
  const backupFile = require('node:path').join(dir, fileName.replace(/\.log$/, '') + '.1.log');
  let size = 0;
  try { size = f.statSync(file).size; } catch {}

  function writeRaw(line) {
    try {
      const bytes = Buffer.byteLength(line, 'utf8');
      if (size + bytes > maxBytes) {
        try { f.rmSync(backupFile, { force: true }); } catch {}
        try { f.renameSync(file, backupFile); } catch {}
        size = 0;
      }
      f.appendFileSync(file, line, 'utf8');
      size += bytes;
    } catch {}
  }

  function write(text) {
    const clean = maskSecrets(text).replace(/\r?\n/g, ' ↵ ').slice(0, 8192);
    const decision = gate.admit(clean);
    const stamp = `[${new Date().toISOString()}] `;
    if (decision.droppedBefore > 0) writeRaw(`${stamp}(日志洪峰已省略 ${decision.droppedBefore} 条)\n`);
    if (!decision.write) return false;
    writeRaw(stamp + (decision.repeats > 0 ? `(以上同类日志已折叠重复 ${decision.repeats} 次) ` : '') + clean + '\n');
    return true;
  }

  function close() {
    const summary = gate.drainSummary();
    if (summary) writeRaw(`[${new Date().toISOString()}] ${summary}\n`);
  }

  return { write, close, file };
}

module.exports = { maskSecrets, LogGate, createLogWriter };
