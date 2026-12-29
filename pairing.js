'use strict';
// 设备令牌的本地存储。设备令牌在首次配对时由 NAS 主机签发，只保存在用户数据目录，
// 不随安装包分发；旧版内置 sharedSecret 仅作为过渡兼容保留。
const fs = require('node:fs');
const path = require('node:path');

function deviceFile(userDataDir) {
  return path.join(userDataDir, 'device.json');
}

function loadDevice(userDataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(deviceFile(userDataDir), 'utf8'));
    if (raw && typeof raw.token === 'string' && raw.token) return raw;
  } catch {}
  return null;
}

function saveDevice(userDataDir, device) {
  const file = deviceFile(userDataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(device, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return device;
}

function clearDevice(userDataDir) {
  try { fs.unlinkSync(deviceFile(userDataDir)); } catch {}
}

module.exports = { loadDevice, saveDevice, clearDevice, deviceFile };
