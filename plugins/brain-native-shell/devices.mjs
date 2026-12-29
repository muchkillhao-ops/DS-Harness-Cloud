// 设备配对与令牌存储（纯 Node，无 DSH 依赖，可单独单测）。
//
// 设计：
// - 客户端首次运行需要一次性配对码；配对成功后服务器签发随机设备令牌，
//   客户端只保存令牌，服务器只保存令牌的 SHA-256，明文不落盘。
// - 配对码短时有效（默认 10 分钟）、一次性使用、带尝试次数上限与全局失败限速。
// - 设备可撤销：撤销后该令牌立即失效（下一次请求 401）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const PAIR_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const DEFAULT_CODE_TTL_MS = 10 * 60 * 1000;
export const MAX_CODE_ATTEMPTS = 5;
export const PAIR_FAILURE_WINDOW_MS = 10 * 60 * 1000;
export const PAIR_FAILURE_LIMIT = 30;
const FLUSH_INTERVAL_MS = 15_000;

export function sha256hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

export function normalizePairCode(input) {
  return String(input ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function generatePairCode(length = 8) {
  let raw = '';
  for (let i = 0; i < length; i += 1) raw += PAIR_CODE_ALPHABET[crypto.randomInt(PAIR_CODE_ALPHABET.length)];
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

function cleanDeviceName(value, fallback = '未命名设备') {
  const name = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 64);
  return name || fallback;
}

/** 对外展示的设备信息（不含 tokenHash）。 */
export function sanitizeDevice(device) {
  if (!device) return null;
  return {
    id: device.id,
    name: device.name,
    platform: device.platform || '',
    appVersion: device.appVersion || '',
    createdAt: device.createdAt || null,
    lastSeenAt: device.lastSeenAt || null,
    revokedAt: device.revokedAt || null,
  };
}

export class DeviceStore {
  constructor(file, { now = Date.now } = {}) {
    this.file = file;
    this.now = now;
    this.devices = [];
    this.codes = new Map();
    this.failures = [];
    this.dirty = false;
    this.flushTimer = null;
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (raw && Array.isArray(raw.devices)) {
        this.devices = raw.devices.filter((d) => d && typeof d.id === 'string' && typeof d.tokenHash === 'string');
      }
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        // 文件损坏时保留现场，另起一份空注册表，避免把旧设备静默覆盖。
        try { fs.copyFileSync(this.file, `${this.file}.corrupt-${Date.now()}`); } catch {}
      }
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, devices: this.devices }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.dirty = false;
  }

  markDirty() {
    this.dirty = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, FLUSH_INTERVAL_MS);
    if (typeof this.flushTimer.unref === 'function') this.flushTimer.unref();
  }

  flush() {
    if (!this.dirty) return;
    try { this.save(); } catch {}
  }

  list() {
    return this.devices.map(sanitizeDevice);
  }

  active() {
    return this.devices.filter((d) => !d.revokedAt);
  }

  /** 按令牌查找设备并更新 lastSeen（节流写盘）。 */
  findActiveByToken(token) {
    if (!token) return null;
    const hash = sha256hex(token);
    const device = this.devices.find((d) => d.tokenHash === hash && !d.revokedAt);
    if (!device) return null;
    device.lastSeenAt = this.now();
    this.markDirty();
    return device;
  }

  noteFailure() {
    const t = this.now();
    this.failures = this.failures.filter((ts) => t - ts < PAIR_FAILURE_WINDOW_MS);
    this.failures.push(t);
  }

  rateLimited() {
    const t = this.now();
    this.failures = this.failures.filter((ts) => t - ts < PAIR_FAILURE_WINDOW_MS);
    return this.failures.length >= PAIR_FAILURE_LIMIT;
  }

  /** 生成一次性配对码。返回明文只给发起方一次。 */
  issueCode({ ttlMs = DEFAULT_CODE_TTL_MS, label = '' } = {}) {
    const t = this.now();
    for (const [key, entry] of this.codes) if (entry.expiresAt <= t) this.codes.delete(key);
    const code = generatePairCode();
    const expiresAt = t + Math.max(30_000, Math.min(ttlMs, 60 * 60 * 1000));
    this.codes.set(normalizePairCode(code), {
      expiresAt,
      attempts: 0,
      label: String(label || '').slice(0, 64),
      createdAt: t,
    });
    return { code, expiresAt };
  }

  consumeCode(code) {
    const key = normalizePairCode(code);
    if (!key) return { ok: false, error: '缺少配对码' };
    const entry = this.codes.get(key);
    if (!entry) return { ok: false, error: '配对码无效或已过期，请在 NAS 主机重新生成' };
    if (entry.expiresAt <= this.now()) {
      this.codes.delete(key);
      return { ok: false, error: '配对码已过期，请在 NAS 主机重新生成' };
    }
    entry.attempts += 1;
    if (entry.attempts > MAX_CODE_ATTEMPTS) {
      this.codes.delete(key);
      return { ok: false, error: '配对码尝试次数过多，请在 NAS 主机重新生成' };
    }
    this.codes.delete(key);
    return { ok: true };
  }

  /**
   * 用配对码换取设备令牌。
   * @returns {{ok: true, deviceId: string, token: string, name: string} | {ok: false, error: string}}
   */
  pair({ code, name, platform, appVersion, hostname } = {}) {
    if (this.rateLimited()) return { ok: false, error: '配对尝试过于频繁，请稍后再试' };
    const checked = this.consumeCode(code);
    if (!checked.ok) {
      this.noteFailure();
      return checked;
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const t = this.now();
    const device = {
      id: crypto.randomUUID(),
      name: cleanDeviceName(name || hostname, '未命名设备'),
      platform: String(platform || '').slice(0, 32),
      appVersion: String(appVersion || '').slice(0, 32),
      tokenHash: sha256hex(token),
      createdAt: t,
      lastSeenAt: t,
      revokedAt: null,
    };
    this.devices.push(device);
    this.save();
    return { ok: true, deviceId: device.id, token, name: device.name };
  }

  /** 按 ID 或名称撤销设备。 */
  revoke(target) {
    const key = String(target || '').trim();
    if (!key) return null;
    const device = this.devices.find((d) => !d.revokedAt && (d.id === key || d.name.toLowerCase() === key.toLowerCase()));
    if (!device) return null;
    device.revokedAt = this.now();
    this.save();
    return sanitizeDevice(device);
  }

  rename(target, nextName) {
    const key = String(target || '').trim();
    const name = cleanDeviceName(nextName, '');
    if (!key || !name) return null;
    const device = this.devices.find((d) => !d.revokedAt && (d.id === key || d.name.toLowerCase() === key.toLowerCase()));
    if (!device) return null;
    device.name = name;
    this.save();
    return sanitizeDevice(device);
  }

  dispose() {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    this.flush();
  }
}
