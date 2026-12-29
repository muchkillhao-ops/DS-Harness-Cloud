'use strict';
// 启动引导（package.json 的 main 指向这里，而不是 main.js）。
// 原因：如果新版本的 main.js 有语法错误或在顶层就抛异常，进程会在 app ready 之前退出，
// main.js 里的 startupCheck 没有机会执行，坏更新就永远回滚不了。
// 这里只做一件事：require main.js；加载失败且存在更新待验证标记时，立刻把备份目录换回来并重启。
const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const safety = require('./update-safety.js');

const userDataDir = process.env.DSH_CLOUD_USER_DATA || process.env.DSH_BRAIN_USER_DATA || path.join(app.getPath('appData'), 'dsh-brain-native');
const updatesDir = path.join(userDataDir, 'updates');
const pendingFile = path.join(updatesDir, 'pending.json');
const metaFile = path.join(updatesDir, 'meta.json');
const logDir = path.join(userDataDir, 'logs');

function bootLog(message) {
  try {
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(path.join(logDir, 'bootstrap.log'), `[${new Date().toISOString()}] ${message}\n`, 'utf8');
  } catch {}
}

function relaunchAndExit(code) {
  const go = () => {
    try { app.relaunch(); } catch {}
    app.exit(code);
  };
  if (app.isReady()) go();
  else app.whenReady().then(go, go);
}

try {
  require('./main.js');
} catch (error) {
  const detail = String((error && error.stack) || error).slice(0, 4000);
  bootLog('main.js failed to load: ' + detail);
  const pending = safety.readJson(fs, pendingFile);
  if (pending && typeof pending === 'object') {
    const target = app.getAppPath();
    const res = safety.rollbackFromBackup({ fs, targetAppDir: target, backupDir: pending.backupDir || safety.backupPathFor(target) });
    bootLog('load-failure rollback: ' + JSON.stringify({ ok: res.ok, reason: res.reason }));
    if (res.ok) {
      try { fs.rmSync(pendingFile, { force: true }); } catch {}
      try {
        const meta = safety.readJson(fs, metaFile) || {};
        meta.lastRollback = {
          from: pending.version || '', to: pending.previousVersion || '',
          at: new Date().toISOString(), ok: true,
          reason: 'main.js 加载失败（' + detail.split('\n')[0].slice(0, 200) + '）',
        };
        safety.atomicWriteJson(fs, metaFile, meta);
      } catch {}
      relaunchAndExit(0);
      return;
    }
  }
  try { app.exit(1); } catch { process.exit(1); }
}
