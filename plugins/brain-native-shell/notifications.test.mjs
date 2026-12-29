// NAS 大脑侧任务通知纯逻辑测试：node --test notifications.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TurnAttention, createNotificationQueue, outcomeBody, TITLE_FALLBACK } from './notifications.mjs';

const session = { id: 'sess-1', header: {} };
const ev = (type, data) => ({ type, data });
const titleOf = (s) => (s.id === 'sess-1' ? '迭代开发' : '');

test('回合完成：标题用会话标题，正文是固定状态文案', () => {
  const got = [];
  const attention = new TurnAttention((n) => got.push(n), { titleOf });
  attention.event(session, ev('turn/start', { turn: 1 }));
  attention.event(session, ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: '请帮我看看' }] }));
  attention.event(session, ev('assistant/message', { turn: 1, message: { content: [{ type: 'text', text: '好的，已完成' }] } }));
  attention.event(session, ev('turn/end', { turn: 1, reason: { kind: 'completed' } }));
  assert.equal(got.length, 1);
  assert.deepEqual(got[0], { outcome: 'turn-completed', sessionId: 'sess-1', sessionTitle: '迭代开发', title: '迭代开发', body: '你的任务已完成' });
  assert.equal('userMessage' in got[0], false, '不再把用户消息/回复原文塞进通知');
});

test('没有会话标题时回退到应用名；失败/中止/定时任务文案正确', () => {
  const got = [];
  const attention = new TurnAttention((n) => got.push(n), { titleOf: () => '' });
  for (const [turn, reason] of [[1, 'error'], [2, 'max-tokens'], [3, 'aborted']]) {
    attention.event(session, ev('turn/start', { turn }));
    attention.event(session, ev('user/message', { source: { kind: 'user' }, content: [] }));
    attention.event(session, ev('turn/end', { turn, reason: { kind: reason } }));
  }
  assert.deepEqual(got.map((n) => n.outcome), ['turn-failed', 'turn-failed']);
  assert.equal(got[0].title, TITLE_FALLBACK);
  assert.equal(got[0].body, '任务未能完成，请打开客户端查看');

  const got2 = [];
  const attention2 = new TurnAttention((n) => got2.push(n), { titleOf });
  attention2.event(session, ev('turn/start', { turn: 1 }));
  attention2.event(session, ev('user/message', { source: { kind: 'schedule' }, content: [] }));
  attention2.event(session, ev('turn/end', { turn: 1, reason: { kind: 'completed' } }));
  attention2.event(session, ev('turn/start', { turn: 2 }));
  attention2.event(session, ev('user/message', { source: { kind: 'schedule' }, content: [] }));
  attention2.event(session, ev('turn/end', { turn: 2, reason: { kind: 'error' } }));
  assert.deepEqual(got2.map((n) => n.outcome), ['schedule-completed', 'schedule-failed']);
  assert.equal(got2[0].title, '迭代开发');
  assert.equal(got2[0].body, '自动化任务已完成');
});

test('subagent 会话不通知；outcomeBody 兜底', () => {
  const got = [];
  const attention = new TurnAttention((n) => got.push(n), { titleOf });
  const sub = { id: 'sub-1', header: { origin: 'subagent' } };
  attention.event(sub, ev('turn/start', { turn: 1 }));
  attention.event(sub, ev('user/message', { source: { kind: 'user' }, content: [] }));
  attention.event(sub, ev('turn/end', { turn: 1, reason: { kind: 'completed' } }));
  assert.equal(got.length, 0);
  assert.equal(outcomeBody('unknown'), '你有一个新通知');
});

test('通知队列有界并按 TTL 过期，drain 一次性取走', () => {
  let t = 1000;
  const queue = createNotificationQueue({ max: 2, ttlMs: 1000, now: () => t, id: (() => { let i = 0; return () => 'n' + (++i); })() });
  queue.push({ outcome: 'turn-completed' });
  queue.push({ outcome: 'turn-completed' });
  queue.push({ outcome: 'turn-completed' });
  assert.equal(queue.size(), 2);
  const first = queue.drain();
  assert.equal(first.length, 2);
  assert.equal(first[0].id, 'n2');
  assert.equal(queue.size(), 0);
  queue.push({ outcome: 'turn-failed' });
  t += 2000;
  assert.equal(queue.size(), 0);
  assert.equal(queue.drain().length, 0);
});

test('按设备定向：drainFor 只取走发给自己或未定向的通知', () => {
  const queue = createNotificationQueue({ max: 10, ttlMs: 100000 });
  queue.push({ outcome: 'turn-completed', target: 'C-PC' });
  queue.push({ outcome: 'turn-completed' });
  queue.push({ outcome: 'turn-failed', target: 'other' });
  const forC = queue.drainFor({ hostname: 'C-PC', device: 'C-PC' });
  assert.equal(forC.length, 2);
  assert.ok(forC.some((n) => n.outcome === 'turn-completed' && n.target === 'C-PC'));
  const rest = queue.drain();
  assert.equal(rest.length, 1);
  assert.equal(rest[0].target, 'other');
});
