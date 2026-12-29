import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const tunnel = require('../tunnel.js');

test('端口算法与安装脚本一致（22200 + sha256首字节%100）', () => {
  const h = crypto.createHash('sha256').update('test-laptop-01').digest();
  assert.equal(tunnel.defaultPort('TEST-LAPTOP-01'), 22200 + (h[0] % 100));
  assert.equal(tunnel.defaultPort('TEST-LAPTOP-01'), 22234);
});

test('缺隧道密钥时 start 不拉起 ssh 并报告原因', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tun-'));
  try {
    tunnel.init({ userDataDir: dir, getInstallDir: () => dir, log: () => {} });
    const st = await tunnel.start();
    assert.equal(st.enabled, false);
    if (process.platform === 'win32') assert.match(st.lastError, /tunnel key missing/);
  } finally {
    tunnel.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('本机 IP 枚举：单张异常网卡不影响其它正常 IPv4 网卡', () => {
  const os = require('node:os');
  const orig = os.networkInterfaces;
  os.networkInterfaces = () => ({
    'Broken Adapter': [{ family: 'IPv4', internal: false }], // 没有 address 字段
    'Wi-Fi': [{ family: 'IPv4', internal: false, address: '192.168.2.88' }], // Node 真实字段名是 address
    'IPv6Only': [{ family: 'IPv6', internal: false, address: '240e::1' }],
  });
  try {
    const list = tunnel.localIps();
    assert.deepEqual(list.map(x => x.ip), ['192.168.2.88']);
  } finally { os.networkInterfaces = orig; }
});
