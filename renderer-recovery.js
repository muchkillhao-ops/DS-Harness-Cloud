'use strict';

/**
 * 有界渲染恢复：同时要求“文档 loaded + 页面 boot 信号”才算健康，超时/加载失败/进程崩溃按退避重载，
 * 超限走 exhausted 回调（显示本地恢复页），稳定运行 STABLE_PERIOD_MS 后清零尝试次数。
 * 思路参考 anywhere-labs/dsh-desktop 的 renderer-recovery.ts（MIT），纯 JS、定时器可注入以便单测。
 */

const DEFAULT_RETRY_DELAYS_MS = [0, 1000, 3000];
const HEALTH_TIMEOUT_MS = 30_000;
const STABLE_PERIOD_MS = 60_000;

class RendererRecovery {
  constructor({
    canRecover = () => true,
    reload,
    onExhausted = () => {},
    record = () => {},
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
    healthTimeoutMs = HEALTH_TIMEOUT_MS,
    stablePeriodMs = STABLE_PERIOD_MS,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
  } = {}) {
    this.options = { canRecover, reload, onExhausted, record, retryDelaysMs, healthTimeoutMs, stablePeriodMs };
    this.setTimeoutImpl = setTimeoutImpl;
    this.clearTimeoutImpl = clearTimeoutImpl;
    this.phase = 'idle'; // idle | waiting | scheduled | exhausted | stopped
    this.attempts = 0;
    this.documentLoaded = false;
    this.clientHealthy = false;
    this.timer = null;
    this.stableTimer = null;
    this.navigation = 0;
    this.cause = 'open';
  }

  get available() {
    return this.phase !== 'stopped' && this.phase !== 'exhausted' && Boolean(this.options.canRecover());
  }

  navigating(cause = 'page') {
    if (!this.available) return;
    this.navigation += 1;
    this.cause = cause;
    this.documentLoaded = false;
    this.clientHealthy = false;
    this.clearTimer();
    this.clearStableTimer();
  }

  loaded() {
    if (!this.available) return;
    this.documentLoaded = true;
    this.acceptHealthOrArmDeadline();
  }

  /** 页面发来 boot 请求，代表主界面逻辑已在运行。 */
  healthySignal() {
    if (!this.available) return;
    this.clientHealthy = true;
    this.acceptHealthOrArmDeadline();
  }

  fail(detail) {
    if (!this.available || this.phase === 'scheduled') return;
    this.clearTimer();
    this.clearStableTimer();
    this.clientHealthy = false;
    const delay = this.options.retryDelaysMs[this.attempts];
    if (delay === undefined) {
      this.phase = 'exhausted';
      this.options.record('renderer.recovery.exhausted', { attempt: this.attempts, detail: String(detail) });
      try { this.options.onExhausted(String(detail)); } catch {}
      return;
    }
    this.phase = 'scheduled';
    this.options.record('renderer.recovery.scheduled', { attempt: this.attempts + 1, delayMs: delay, detail: String(detail) });
    this.timer = this.setTimeoutImpl(() => {
      this.timer = null;
      if (!this.available) return;
      this.phase = 'waiting';
      this.documentLoaded = false;
      this.attempts += 1;
      this.navigation += 1;
      const nav = this.navigation;
      this.options.record('renderer.recovery.reload', { attempt: this.attempts });
      this.armDeadline();
      try {
        Promise.resolve(this.options.reload()).catch((err) => {
          if (nav === this.navigation) this.fail(err && err.message || String(err));
        });
      } catch (err) {
        if (nav === this.navigation) this.fail(err && err.message || String(err));
      }
    }, delay);
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop() {
    this.phase = 'stopped';
    this.navigation += 1;
    this.clearTimer();
    this.clearStableTimer();
  }

  /** 恢复页面重新打开（手动点“重新加载”）时复位。 */
  reset() {
    this.phase = 'idle';
    this.attempts = 0;
    this.documentLoaded = false;
    this.clientHealthy = false;
    this.clearTimer();
    this.clearStableTimer();
  }

  armDeadline() {
    this.clearTimer();
    this.timer = this.setTimeoutImpl(() => {
      this.timer = null;
      this.fail('renderer health deadline exceeded');
    }, this.options.healthTimeoutMs);
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref();
  }

  acceptHealthOrArmDeadline() {
    if (this.documentLoaded && this.clientHealthy && this.phase !== 'scheduled') {
      this.clearTimer();
      this.phase = 'idle';
      this.options.record('renderer.healthy', { cause: this.cause });
      this.clearStableTimer();
      this.stableTimer = this.setTimeoutImpl(() => {
        this.stableTimer = null;
        if (this.available) this.attempts = 0;
      }, this.options.stablePeriodMs);
      if (this.stableTimer && typeof this.stableTimer.unref === 'function') this.stableTimer.unref();
      return;
    }
    if (this.phase === 'idle') {
      this.phase = 'waiting';
      this.armDeadline();
    } else if (this.phase === 'waiting' && !this.timer) {
      this.armDeadline();
    }
  }

  clearTimer() { if (this.timer) { this.clearTimeoutImpl(this.timer); this.timer = null; } }
  clearStableTimer() { if (this.stableTimer) { this.clearTimeoutImpl(this.stableTimer); this.stableTimer = null; } }
}

module.exports = { RendererRecovery };
