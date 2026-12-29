'use strict';

/**
 * 客户端安装目录的原子换目录与回滚（不依赖 electron，全部可用临时目录在 node --test 里测）。
 *
 * 原理：
 * - 先把新包复制到安装目录同盘下的兄弟目录 app.new-<rand>（复制阶段原目录完全不动）；
 * - 把当前 app 目录改名为 app.dsh-backup（同盘 rename 是瞬间的元数据操作）；
 * - 把 app.new-<rand> 改名为 app；
 * - 任何一步失败立即把备份改回原名。
 * 同盘操作是为了避开跨盘 rename 的 EXDEV 错误（用户目录与安装目录可能不在同一个盘）。
 */

const path = require('node:path');
const crypto = require('node:crypto');

function backupPathFor(targetAppDir) { return targetAppDir + '.dsh-backup'; }

function atomicWriteJson(fs, file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function readJson(fs, file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function assertStagedApp(fs, stagedAppDir) {
  for (const required of ['main.js', 'package.json']) {
    if (!fs.existsSync(path.join(stagedAppDir, required))) {
      throw new Error(`更新包缺少 ${required}`);
    }
  }
}

/**
 * 原子替换安装目录并把旧目录保留为回滚备份。写 pending 失败也会把目录退回旧版。
 * 返回 { backupDir, pending }。
 */
function atomicReplaceApp({ fs = require('node:fs'), targetAppDir, stagedAppDir, pendingFile, version, previousVersion, now = () => Date.now() }) {
  assertStagedApp(fs, stagedAppDir);
  const parentDir = path.dirname(targetAppDir);
  const stagingTarget = path.join(parentDir, path.basename(targetAppDir) + '.new-' + crypto.randomBytes(4).toString('hex'));
  const backupDir = backupPathFor(targetAppDir);

  // 若上一次替换残留的 .new-* 还在，先清掉，避免越积越多。
  try {
    for (const name of fs.readdirSync(parentDir)) {
      if (name.startsWith(path.basename(targetAppDir) + '.new-')) {
        try { fs.rmSync(path.join(parentDir, name), { recursive: true, force: true }); } catch {}
      }
    }
  } catch {}

  try {
    fs.cpSync(stagedAppDir, stagingTarget, { recursive: true });
  } catch (error) {
    try { fs.rmSync(stagingTarget, { recursive: true, force: true }); } catch {}
    throw error;
  }

  try {
    if (fs.existsSync(backupDir)) fs.rmSync(backupDir, { recursive: true, force: true });
  } catch (error) {
    try { fs.rmSync(stagingTarget, { recursive: true, force: true }); } catch {}
    throw new Error('无法清理旧回滚备份：' + (error && error.message || error));
  }

  fs.renameSync(targetAppDir, backupDir);
  try {
    fs.renameSync(stagingTarget, targetAppDir);
    const pending = {
      version: String(version || ''),
      previousVersion: String(previousVersion || ''),
      startedAt: now(),
      attempts: 1,
      backupDir,
    };
    if (pendingFile) atomicWriteJson(fs, pendingFile, pending);
    return { backupDir, pending };
  } catch (error) {
    // 回滚：把新目录清掉、把备份改回原位置。
    try { fs.rmSync(targetAppDir, { recursive: true, force: true }); } catch {}
    try { fs.renameSync(backupDir, targetAppDir); } catch (restoreErr) {
      throw new Error('更新替换失败且自动恢复旧目录失败，请从 ' + backupDir + ' 手动恢复：' + (restoreErr && restoreErr.message || restoreErr));
    }
    throw error;
  } finally {
    try { if (fs.existsSync(stagingTarget)) fs.rmSync(stagingTarget, { recursive: true, force: true }); } catch {}
  }
}

/** 把 app.dsh-backup 换回原位；把当前目录移到临时名，失败再移回。 */
function rollbackFromBackup({ fs = require('node:fs'), targetAppDir, backupDir, now = () => Date.now() } = {}) {
  const backup = backupDir || backupPathFor(targetAppDir);
  if (!fs.existsSync(backup)) return { ok: false, reason: 'no-backup' };
  const failedDir = path.join(path.dirname(targetAppDir), path.basename(targetAppDir) + '.failed-' + now());
  let movedCurrent = false;
  try {
    if (fs.existsSync(targetAppDir)) {
      fs.renameSync(targetAppDir, failedDir);
      movedCurrent = true;
    }
    fs.renameSync(backup, targetAppDir);
    if (movedCurrent) {
      try { fs.rmSync(failedDir, { recursive: true, force: true }); } catch {}
    }
    return { ok: true, backupDir: backup };
  } catch (error) {
    if (movedCurrent && !fs.existsSync(targetAppDir)) {
      try { fs.renameSync(failedDir, targetAppDir); } catch {}
    }
    return { ok: false, reason: String(error && error.message || error) };
  }
}

/** pending 文件里的 attempts 已包含“第一次写入的尝试”；达到上限仍未健康即回滚。 */
function decidePendingAction(pending, { maxAttempts = 2 } = {}) {
  if (!pending || typeof pending !== 'object') return { action: 'none' };
  const attempts = Number(pending.attempts) || 1;
  if (attempts >= maxAttempts) return { action: 'rollback', attempts };
  return { action: 'continue', attempts };
}

module.exports = {
  backupPathFor,
  atomicWriteJson,
  readJson,
  atomicReplaceApp,
  rollbackFromBackup,
  decidePendingAction,
};
