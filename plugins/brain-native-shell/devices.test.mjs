import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DeviceStore, normalizePairCode } from './devices.mjs';

function tmpStore(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-devices-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new DeviceStore(path.join(dir, 'devices.json'), opts);
}

test('配对码一次性有效，错误码被拒', (t) => {
  const store = tmpStore(t);
  const { code } = store.issueCode();
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

  const bad = store.pair({ code: 'AAAA-AAAA', name: 'x' });
  assert.equal(bad.ok, false);

  const ok = store.pair({ code, name: 'DESKTOP-C', platform: 'win32', appVersion: '0.3.0' });
  assert.equal(ok.ok, true);
  assert.equal(ok.name, 'DESKTOP-C');
  assert.ok(ok.token.length >= 40);

  const again = store.pair({ code, name: 'second' });
  assert.equal(again.ok, false, '同一配对码不能再用');
});

test('令牌鉴权、lastSeen 更新、撤销后立即失效', (t) => {
  const store = tmpStore(t);
  const { code } = store.issueCode();
  const paired = store.pair({ code, name: 'DESKTOP-B' });
  assert.equal(paired.ok, true);

  assert.ok(store.findActiveByToken(paired.token));
  assert.equal(store.findActiveByToken('wrong-token'), null);

  const [device] = store.list();
  assert.equal(device.name, 'DESKTOP-B');
  assert.equal('tokenHash' in device, false, '对外列表不能泄露令牌哈希');

  const revoked = store.revoke('DESKTOP-B');
  assert.ok(revoked && revoked.revokedAt);
  assert.equal(store.findActiveByToken(paired.token), null);
});

test('设备注册表持久化', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-devices-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'devices.json');

  const first = new DeviceStore(file);
  const { code } = first.issueCode();
  const paired = first.pair({ code, name: 'DESKTOP-C', platform: 'win32' });
  assert.equal(paired.ok, true);

  const second = new DeviceStore(file);
  assert.equal(second.list().length, 1);
  assert.ok(second.findActiveByToken(paired.token), '重启后令牌仍有效');
});

test('配对码过期与失败限速', (t) => {
  let clock = 1_000_000;
  const store = tmpStore(t, { now: () => clock });
  const { code } = store.issueCode({ ttlMs: 60_000 });
  clock += 61_000;
  assert.equal(store.pair({ code, name: 'late' }).ok, false);

  for (let i = 0; i < 30; i += 1) store.noteFailure();
  const limited = store.pair({ code: store.issueCode().code, name: 'x' });
  assert.equal(limited.ok, false);
  assert.match(limited.error, /频繁/);
});

test('normalizePairCode 兼容小写与分隔符', () => {
  assert.equal(normalizePairCode(' abcd-efgh '), 'ABCDEFGH');
});
