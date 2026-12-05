// Browser check of the web UI (dev tool, PC): drive headless Chrome over the DevTools protocol, load
// /control, /diagnostic and /admin, report what rendered and any uncaught script exceptions.
//   node scripts/web-check.mjs [enginePort=18080] [adminPassword=checkpw]
// Needs a running engine with [web_server] enabled (e.g. software mode on 127.0.0.1) and Chrome.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const enginePort = process.argv[2] ?? '18080';
const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const prof = mkdtempSync(path.join(tmpdir(), 'cdp-'));
const proc = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', `--user-data-dir=${prof}`, '--remote-debugging-port=9333', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let target;
for (let i = 0; i < 40 && !target; i++) {
  await sleep(250);
  try { target = (await (await fetch('http://127.0.0.1:9333/json/list')).json()).find((t) => t.type === 'page'); } catch { /* not up yet */ }
}
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let id = 0;
const pending = new Map();
const exceptions = [];
ws.addEventListener('message', (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') exceptions.push('console.error: ' + msg.params.args.map((a) => a.value ?? a.description).join(' '));
});
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
await send('Runtime.enable');
await send('Page.enable');
// The admin page: answer the browser's Basic-auth challenge the way a user's login prompt would.
await send('Network.enable');
await send('Network.setExtraHTTPHeaders', { headers: { Authorization: 'Basic ' + Buffer.from(`admin:${process.argv[3] ?? 'checkpw'}`).toString('base64') } });

const probe = `JSON.stringify({
  conn: document.getElementById('conn')?.textContent,
  rows: document.querySelectorAll('tbody tr').length,
  cards: document.querySelectorAll('.cfg-card').length,
  buttons: [...document.querySelectorAll('main button')].filter((b) => !b.hidden).map((b) => b.textContent).slice(0, 12),
  stops: document.querySelectorAll('button[data-stop-for]').length,
  text: document.querySelector('main')?.innerText.slice(0, 160).replace(/\\s+/g, ' '),
})`;
for (const p of ['control', 'diagnostic', 'admin', 'config']) {
  exceptions.length = 0;
  await send('Page.navigate', { url: `http://127.0.0.1:${enginePort}/${p}` });
  await sleep(3500);
  const r = await send('Runtime.evaluate', { expression: probe, returnByValue: true });
  console.log(`== ${p}: ${r.result.result.value}`);
  for (const e of exceptions) console.log(`   EXCEPTION: ${String(e).split('\n').slice(0, 2).join(' | ')}`);
}
ws.close();
proc.kill();
process.exit(0);
