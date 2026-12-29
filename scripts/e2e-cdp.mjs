import fs from 'node:fs';
import { createRequire } from 'node:module';

const reqDsh = createRequire('/usr/local/lib/node_modules/@deepseek-ai/dsh/package.json');
const WebSocket = reqDsh('ws');
const list = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const page = list.find(t => t.type === 'page' && t.url.startsWith('dsh-app://app'));
if (!page) { console.error('FAIL: no dsh-app page target'); process.exit(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
await new Promise(r => ws.once('open', r));
let id = 1;
const pending = new Map();
const errors = [];
ws.on('message', raw => {
  const m = JSON.parse(String(raw));
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    errors.push((m.params.args || []).map(a => a.value || a.description || '').join(' ').slice(0, 300));
  }
  if (m.method === 'Runtime.exceptionThrown') errors.push(JSON.stringify(m.params.exceptionDetails).slice(0, 300));
});
const send = (method, params = {}) => new Promise(r => { const i = id++; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
await send('Runtime.enable');
await send('Page.enable');

const ev = await send('Runtime.evaluate', {
  expression: `JSON.stringify({
    url: location.href,
    streamBaseUrl: globalThis.__DSH_TRANSPORT__ && globalThis.__DSH_TRANSPORT__.streamBaseUrl,
    bodyText: (document.body.innerText || '').slice(0, 1800),
    hasWelcomeWizard: (document.body.innerText || '').includes('Welcome to DS Harness Cloud') || includes('Welcome to DeepSeek Harness'),
    reconnecting: (document.body.innerText || '').includes('Reconnecting'),
  })`,
  returnByValue: true,
});
const state = JSON.parse(ev.result.result.value);
console.log('=== E2E PAGE STATE ===');
console.log(JSON.stringify(state, null, 2));

const shot = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(process.argv[3] + '/e2e-window.png', Buffer.from(shot.result.data, 'base64'));

const ok = state.url === 'dsh-app://app/' && state.streamBaseUrl && state.streamBaseUrl.startsWith('http://127.0.0.1:')
  && !state.reconnecting && !state.hasWelcomeWizard && state.bodyText.includes('三台电脑');
console.log('E2E RESULT:', ok ? 'PASS' : 'FAIL', 'console errors count:', errors.length);
if (errors.length) console.log('Console errors sample:', errors.slice(0, 5));
ws.close();
process.exit(ok ? 0 : 2);
