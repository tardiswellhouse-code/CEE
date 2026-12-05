// Conduits (decisions.md 2026-11-17): the file and syslog commands, and conduits in the RM.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { registerBuiltinSteps } from '../src/plugins/steps.js';
import { parseScript } from '../src/core/scriptParser.js';
import { fileRuntimes } from '../src/plugins/file/steps.js';
import { syslogRuntimes, formatSyslog } from '../src/plugins/syslog/steps.js';
import { createLogger } from '../src/lib/logger.js';

registerBuiltinSteps();
const logs = [];
const logger = createLogger({ level: 'DEBUG', stream: { write: (s) => logs.push(JSON.parse(s)) } });
let dir;
before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'tardis-conduit-')); });
after(() => rm(dir, { recursive: true, force: true }));
const run = { interpolate: (t) => t.replace('{sys.var.runs}', '6'), log: () => {} };
const settle = () => new Promise((r) => setTimeout(r, 50));

test('file conduit: WRITE_FILE / APPEND_FILE parse; plain file names only; placeholders checked', () => {
  const ok = parseScript('WRITE_FILE name=status.txt text=Pump ran {sys.var.runs} times ; APPEND_FILE name=log.txt text=again', 'file');
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.steps.map((s) => [s.kind, s.name, s.content]), [['writeFile', 'status.txt', 'Pump ran {sys.var.runs} times'], ['appendFile', 'log.txt', 'again']]);
  assert.match(parseScript('WRITE_FILE name=../config/plugins.ini text=x', 'file').errors[0].message, /plain file name/);
  assert.match(parseScript('WRITE_FILE name=/etc/passwd text=x', 'file').errors[0].message, /plain file name/);
  assert.match(parseScript('WRITE_FILE name=a.txt text={rm.x}', 'file').errors[0].message, /unknown placeholder/);
  assert.match(parseScript('WRITE_FILE name=a.txt text=x', 'logic').errors[0].message, /not allowed on a logic channel/);
});

test('file conduit: writes inside writeDir (whole file / appended lines); simulated writes nothing', async () => {
  const out = path.join(dir, 'out');
  const rt = fileRuntimes({ writeDir: out, simulate: false, logger });
  rt.writeFile.onEnter(run, { name: 'status.txt', content: 'Pump ran {sys.var.runs} times' });
  rt.appendFile.onEnter(run, { name: 'log.txt', content: 'one' });
  await settle();
  rt.appendFile.onEnter(run, { name: 'log.txt', content: 'two' });
  await settle();
  assert.equal(await readFile(path.join(out, 'status.txt'), 'utf8'), 'Pump ran 6 times\n');
  assert.equal(await readFile(path.join(out, 'log.txt'), 'utf8'), 'one\ntwo\n');
  const sim = fileRuntimes({ writeDir: path.join(dir, 'never'), simulate: true, logger });
  sim.writeFile.onEnter(run, { name: 'x.txt', content: 'x' });
  await settle();
  await assert.rejects(readFile(path.join(dir, 'never', 'x.txt')));
});

test('syslog conduit: SYSLOG <severity> <text>; RFC 5424 over UDP; no sendTo = one warning', async () => {
  const p = parseScript('SYSLOG warning Pump ran {sys.var.runs} times', 'syslog');
  assert.deepEqual([p.errors, p.steps[0].severity, p.steps[0].message], [[], 4, 'Pump ran {sys.var.runs} times']);
  assert.match(parseScript('SYSLOG loud x', 'syslog').errors[0].message, /severity 'loud' is not one of/);
  assert.equal(formatSyslog({ facility: 16, severity: 4, appName: 'tardis', hostname: 'tardis', text: 'hi', date: new Date('2026-11-17T12:00:00Z') }),
    '<132>1 2026-11-17T12:00:00.000Z tardis tardis - - - hi');

  const rx = dgram.createSocket('udp4');
  await new Promise((r) => rx.bind(0, '127.0.0.1', r));
  const got = new Promise((r) => rx.once('message', (m) => r(m.toString())));
  const rt = syslogRuntimes({ cfg: { sendTo: '127.0.0.1', sendPort: rx.address().port, sendFacility: 16, appName: 'tardis' }, simulate: false, logger });
  rt.syslogSend.onEnter(run, { severity: 4, message: 'Pump ran {sys.var.runs} times' });
  assert.match(await got, /^<132>1 \S+ \S+ tardis - - - Pump ran 6 times$/);
  rt.close();
  rx.close();

  const none = syslogRuntimes({ cfg: { sendTo: '', sendPort: 514, sendFacility: 16, appName: 'tardis' }, simulate: false, logger });
  none.syslogSend.onEnter(run, { severity: 6, message: 'a' });
  none.syslogSend.onEnter(run, { severity: 6, message: 'b' });
  assert.equal(logs.filter((l) => l.event === 'syslog.noTarget').length, 1);
});

test('the script helper catalog: every command with its syntax and the channels / conduits it is allowed on', async () => {
  const { stepCatalog } = await import('../src/core/scriptParser.js');
  const cat = Object.fromEntries(stepCatalog().map((c) => [c.keyword, c]));
  assert.deepEqual(cat.SEND_EMAIL.kinds, ['email']);
  assert.deepEqual(cat.PLAY.kinds, ['audio', 'phone']);
  assert.deepEqual(cat['(equation)'].kinds, ['pwm', 'onoff', 'motor']);
  for (const k of ['logic', 'email', 'phone', 'file', 'syslog', 'pwm', 'audio']) assert.ok(cat.EMIT.kinds.includes(k), k);
  assert.equal(cat.SYSLOG.syntax, 'SYSLOG {severity} {text}');
  for (const c of Object.values(cat)) assert.ok(c.description, `${c.keyword} has a description`);
});

// ------------------------------------------------------------------ rest conduit (http plugin)

test('rest conduit: REST_GET / POST parse; URL, JSON and var= checked', async () => {
  const p = parseScript('REST_POST url=http://10.10.42.42:8099/tardis/{sys.var.room} json={"state": "on", "n": {sys.var.runs}} var=lastStatus', 'rest');
  assert.deepEqual(p.errors, []);
  assert.deepEqual([p.steps[0].method, p.steps[0].varName], ['POST', 'lastStatus']);
  assert.deepEqual(p.refs.varsSet.map((v) => v.name), ['lastStatus']);
  assert.match(parseScript('REST_GET url=ftp://x/y', 'rest').errors[0].message, /only http/);
  assert.match(parseScript('REST_POST url=http://x json={broken', 'rest').errors[0].message, /not valid JSON/);
  assert.match(parseScript('REST_GET url=http://x var=1bad', 'rest').errors[0].message, /not a variable name/);
  assert.match(parseScript('REST_GET url=http://x', 'logic').errors[0].message, /not allowed on a logic channel/);
});

test('rest conduit: sends the request (method, JSON, bearer token), stores the status; allowedHosts; no answer = 0', async () => {
  const http = await import('node:http');
  const { httpRuntimes, HTTP_STEPS } = await import('../src/plugins/http/steps.js');
  const got = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      got.push({ method: req.method, url: req.url, body, type: req.headers['content-type'], auth: req.headers.authorization });
      res.writeHead(req.url === '/missing' ? 404 : 201).end('ok');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const vars = new Map();
  const run2 = { interpolate: (t) => t.replace('{sys.var.runs}', '6'), setVar: (n, v) => vars.set(n, v), log: (lvl, ev) => logs.push({ event: ev }) };
  const rt = httpRuntimes({ cfg: { timeoutSec: 2, allowedHosts: '', bearerToken: 'sekrit' }, simulate: false, logger });
  const kind = (m) => HTTP_STEPS.find((d) => d.keyword === `REST_${m}`).kind;
  rt[kind('POST')].onEnter(run2, { method: 'POST', url: `${base}/pump`, json: '{"runs": {sys.var.runs}}', varName: 'st' });
  rt[kind('GET')].onEnter(run2, { method: 'GET', url: `${base}/missing`, json: null, varName: 'st2' });
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(got.find((g) => g.url === '/pump'), { method: 'POST', url: '/pump', body: '{"runs": 6}', type: 'application/json', auth: 'Bearer sekrit' });
  assert.deepEqual([vars.get('st'), vars.get('st2')], [201, 404]);

  const limited = httpRuntimes({ cfg: { timeoutSec: 2, allowedHosts: 'tardis.example', bearerToken: '' }, simulate: false, logger });
  limited[kind('GET')].onEnter(run2, { method: 'GET', url: `${base}/x`, json: null, varName: 'st3' });
  assert.equal(vars.get('st3'), 0);
  assert.ok(logs.some((l) => l.event === 'rest.hostNotAllowed'));
  server.close();
  rt[kind('GET')].onEnter(run2, { method: 'GET', url: `${base}/gone`, json: null, varName: 'st4' }); // server closed
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(vars.get('st4'), 0);
});
