// 客户端壳偏好的纯函数测试：node --test scripts/test-prefs.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { DEFAULTS, normalizePrefs, readPrefsFromFile } = require('../prefs.js');

test('缺字段 / 脏值回默认值', () => {
  assert.deepEqual(normalizePrefs(undefined), DEFAULTS);
  assert.deepEqual(normalizePrefs({ routeMode: 'bogus', openAtLogin: 'yes', closeToTray: 0, hardwareAcceleration: 'false', autoUpdate: null }), {
    routeMode: 'auto',
    openAtLogin: false,
    closeToTray: true,
    hardwareAcceleration: true,
    autoUpdate: true,
    taskNotifications: true,
    notificationSound: true,
  });
});

test('合法值原样保留', () => {
  assert.deepEqual(normalizePrefs({ routeMode: 'lan', openAtLogin: true, closeToTray: false, hardwareAcceleration: false, autoUpdate: false, taskNotifications: false, notificationSound: false }), {
    routeMode: 'lan',
    openAtLogin: true,
    closeToTray: false,
    hardwareAcceleration: false,
    autoUpdate: false,
    taskNotifications: false,
    notificationSound: false,
  });
  assert.equal(normalizePrefs({ routeMode: 'public' }).routeMode, 'public');
});

test('配置文件缺失 / 损坏 / 带 BOM 都能读', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cloud-prefs-'));
  try {
    assert.deepEqual(readPrefsFromFile(path.join(dir, 'missing.json')), DEFAULTS);
    const broken = path.join(dir, 'broken.json');
    fs.writeFileSync(broken, '{oops');
    assert.deepEqual(readPrefsFromFile(broken), DEFAULTS);
    const bom = path.join(dir, 'bom.json');
    fs.writeFileSync(bom, '\uFEFF' + JSON.stringify({ routeMode: 'public', closeToTray: false }));
    assert.deepEqual(readPrefsFromFile(bom), {
      routeMode: 'public',
      openAtLogin: false,
      closeToTray: false,
      hardwareAcceleration: true,
      autoUpdate: true,
      taskNotifications: true,
      notificationSound: true,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
