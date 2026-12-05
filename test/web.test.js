import { test } from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createWebRegistry, createWebServer, interfaceAddress, BODY_LIMIT } from '../src/web/server.js';
import * as webuiButton from '../src/causes/webui-button.js';
import * as restCause from '../src/causes/rest.js';
import { createLogger } from '../src/lib/logger.js';

const quiet = () => createLogger({ level: 'INFO', stream: { write: () => {} } });

/** Minimal Cause Manager: records emissions; `inactive` sections refuse. */
function fakeCm(inactive = new Set()) {
  return { emitted: [], isActive: (s) => !inactive.has(s), emit(n, info) { this.emitted.push([n, info.section, info.source]); } };
}

async function setup({ inactive } = {}) {
  const logger = quiet();
  const cm = fakeCm(inactive);
  const web = createWebRegistry();
  const plugins = [
    webuiButton.create({ name: 'webDemat', cm, web, logger, cfg: { displayName: 'Dematerialise', group: 'Effects', emits: ['phone.dematerialize'] } }),
    webuiButton.create({ name: 'webOff', cm, web, logger, cfg: { displayName: 'Off', group: '', emits: ['x.off'] } }),
    restCause.create({ name: 'restDemat', cm, web, logger, cfg: { httpMethod: 'POST', emits: ['phone.dematerialize'] } }),
    restCause.create({ name: 'restGet', cm, web, logger, cfg: { httpMethod: 'GET', emits: ['rest.get'] } }),
  ];
  for (const p of plugins) await p.start();
  const state = { engine: { name: 'TARDIS', version: '0.1.0', uptimeSec: 5, enabled: [] }, n: 0 };
  const server = createWebServer({ cfg: { port: 0, interface: '' }, registry: web, logger, host: '127.0.0.1', getState: () => ({ ...state, n: ++state.n }) });
  await server.start();
  const { port } = server.address();
  const req = (method, path, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = '';
      res.on('data', (d) => (data += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
  const json = { 'Content-Type': 'application/json' };
  return { server, cm, logger, req, json, port, web, stop: () => { server.stop(); for (const p of plugins) p.stop(); } };
}

test('interface address: named interface IPv4, loopback when unset, null when missing', () => {
  const nets = { wlan0: [{ family: 'IPv6', address: 'fe80::1' }, { family: 'IPv4', address: '10.10.42.53' }], eth0: [{ family: 'IPv4', address: '192.168.10.10' }] };
  assert.equal(interfaceAddress('wlan0', nets), '10.10.42.53');
  assert.equal(interfaceAddress('', nets), '127.0.0.1');
  assert.equal(interfaceAddress('wlan1', nets), null);
});

test('pages from the allow-list only; / redirects; security headers; unknown → 404', async () => {
  const s = await setup();
  const root = await s.req('GET', '/');
  assert.deepEqual([root.status, root.headers.location], [302, '/control']);
  const ctl = await s.req('GET', '/control');
  assert.equal(ctl.status, 200);
  assert.match(ctl.headers['content-type'], /text\/html/);
  assert.match(ctl.body, /<title>CEE Control<\/title>/);
  assert.equal(ctl.headers['x-frame-options'], 'DENY');
  assert.match(ctl.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal((await s.req('GET', '/app.js')).status, 200);
  for (const p of ['/../package.json', '/public/control.html', '/control.html', '/%2e%2e/src/engine.js']) {
    assert.equal((await s.req('GET', p)).status, 404, p);
  }
  assert.equal((await s.req('POST', '/control', { headers: s.json, body: '{}' })).status, 405);
  s.stop();
});

test('Host header must name this box (DNS rebinding guard)', async () => {
  const s = await setup();
  assert.equal((await s.req('GET', '/api/state', { headers: { Host: 'evil.example:80' } })).status, 403);
  assert.equal((await s.req('GET', '/api/state', { headers: { Host: `${os.hostname().toLowerCase()}.local:${s.port}` } })).status, 200);
  assert.equal((await s.req('GET', '/api/state', { headers: { Host: os.hostname().toLowerCase() } })).status, 200);
  s.stop();
});

test('buttons: JSON POST fires the cause with its section; inactive → 409; form posts, GET, unknown refused', async () => {
  const s = await setup({ inactive: new Set(['webOff']) });
  const ok = await s.req('POST', '/api/button/webDemat', { headers: s.json, body: '{}' });
  assert.equal(ok.status, 200);
  assert.deepEqual(s.cm.emitted, [['phone.dematerialize', 'webDemat', 'web:127.0.0.1']]);
  assert.equal((await s.req('POST', '/api/button/webOff', { headers: s.json, body: '{}' })).status, 409);
  assert.equal((await s.req('POST', '/api/button/webDemat', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'a=1' })).status, 415);
  assert.equal((await s.req('GET', '/api/button/webDemat')).status, 405);
  assert.equal((await s.req('POST', '/api/button/nope', { headers: s.json, body: '{}' })).status, 404);
  assert.equal((await s.req('POST', '/api/button/webDemat', { headers: s.json, body: 'x'.repeat(BODY_LIMIT + 10) })).status, 413);
  assert.equal(s.cm.emitted.length, 1);
  s.stop();
});

test('rest causes: method per cause; POST needs JSON; GET works from a plain request', async () => {
  const s = await setup();
  assert.equal((await s.req('POST', '/cause/restDemat', { headers: s.json, body: '' })).status, 200);
  assert.equal((await s.req('GET', '/cause/restDemat')).status, 405);
  assert.equal((await s.req('POST', '/cause/restDemat')).status, 415);
  assert.equal((await s.req('GET', '/cause/restGet')).status, 200);
  assert.equal((await s.req('GET', '/cause/unknown')).status, 404);
  assert.deepEqual(s.cm.emitted.map((e) => [e[0], e[2]]), [['phone.dematerialize', 'rest:127.0.0.1'], ['rest.get', 'rest:127.0.0.1']]);
  s.stop();
});

test('/api/state is JSON; /events streams status, and replays + streams log lines with ?log=1', async () => {
  const s = await setup();
  const st = await s.req('GET', '/api/state');
  assert.equal(JSON.parse(st.body).engine.name, 'TARDIS');
  s.logger.info('bench.before', { x: 1 }); // in the replay buffer before the client connects

  const events = await new Promise((resolve, reject) => {
    const got = [];
    const r = http.get({ host: '127.0.0.1', port: s.port, path: '/events?log=1', headers: { Host: `127.0.0.1:${s.port}` } }, (res) => {
      assert.match(res.headers['content-type'], /text\/event-stream/);
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (d) => {
        buf += d;
        for (let i; (i = buf.indexOf('\n\n')) >= 0;) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (ev) got.push([ev, JSON.parse(data)]);
          if (got.some(([e, d]) => e === 'log' && d.event === 'bench.after')) {
            r.destroy();
            resolve(got);
          }
        }
      });
    });
    r.on('error', (err) => (err.code === 'ECONNRESET' ? null : reject(err)));
    setTimeout(() => s.logger.info('bench.after', { y: 2 }), 100);
  });
  assert.ok(events.some(([e, d]) => e === 'log' && d.event === 'bench.before'), 'replayed');
  assert.ok(events.some(([e]) => e === 'status'), 'status sent');
  s.stop();
});

test('logger tap: every line reaches subscribers, children included; unsubscribe works', () => {
  const log = createLogger({ level: 'INFO', stream: { write: () => {} } });
  const seen = [];
  const off = log.tap((line, entry) => seen.push(entry.event));
  log.info('a');
  log.child({ module: 'm' }).warn('b');
  log.debug('hidden');
  off();
  log.info('c');
  assert.deepEqual(seen, ['a', 'b']);
});

test('web server disabled: button / rest plugins start without registering', async () => {
  const logger = quiet();
  const p = webuiButton.create({ name: 'b', cm: fakeCm(), web: null, logger, cfg: { displayName: '', group: '', emits: ['b'] } });
  await p.start();
  p.stop();
});

test('fireAndReport: fired / unmapped / suppressed with the reason / pending, from the Cause Manager counters', async () => {
  const { fireAndReport } = await import('../src/causes/fire-report.js');
  const make = (effect) => {
    const stats = new Map();
    return { stats, drain: async () => {}, emit(name) {
      const s = stats.get(name) ?? { fired: 0, unmapped: 0, suppressed: {} };
      stats.set(name, s);
      effect(s);
    } };
  };
  assert.deepEqual(await fireAndReport(make((s) => s.fired++), 'c', {}), { result: 'started' });
  assert.deepEqual(await fireAndReport(make((s) => s.unmapped++), 'c', {}), { result: 'unmapped' });
  assert.deepEqual(await fireAndReport(make((s) => { s.suppressed.cooldown = 1; }), 'c', {}), { result: 'suppressed', reason: 'cooldown' });
  assert.deepEqual(await fireAndReport(make(() => {}), 'c', {}), { result: 'pending' });
});

test('cancel: JSON POST cancels a running list (404 if not running); GET and form posts refused', async () => {
  const logger = quiet();
  const cancelled = [];
  const server = createWebServer({ cfg: { port: 0, interface: '' }, registry: createWebRegistry(), logger, host: '127.0.0.1',
    getState: () => ({ engine: {} }), cancel: (n) => (n === 'phone.callback' ? (cancelled.push(n), true) : false) });
  await server.start();
  const { port } = server.address();
  const req = (method, p, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    r.on('error', reject);
    r.end(method === 'POST' ? '{}' : undefined);
  });
  const json = { 'Content-Type': 'application/json' };
  assert.equal(await req('POST', '/api/cancel/phone.callback', json), 200);
  assert.equal(await req('POST', '/api/cancel/idle.thing', json), 404);
  assert.equal(await req('POST', '/api/cancel/phone.callback', { 'Content-Type': 'text/plain' }), 415);
  assert.equal(await req('GET', '/api/cancel/phone.callback'), 405);
  assert.deepEqual(cancelled, ['phone.callback']);
  server.stop();
});

test('admin: no password → 404; wrong → 401 with a Basic challenge; right → causes list and forced emit', async () => {
  const logger = quiet();
  const forced = [];
  const mk = async (adminPassword) => {
    const server = createWebServer({ cfg: { port: 0, interface: '', adminUser: 'admin', adminPassword }, registry: createWebRegistry(), logger, host: '127.0.0.1',
      getState: () => ({ engine: {} }),
      adminCauses: () => [{ cause: 'pump.excessive', section: 'pumpExcessiveCounter', type: 'and_gate', effectList: 'pumpAlarm' }],
      forceEmit: async (cause, ip) => (forced.push([cause, ip]), cause === 'nope' ? { result: 'unknown' } : { result: 'suppressed', reason: 'idempotent' }),
      clear: (cause) => (forced.push([`clear ${cause}`]), cause === 'temp.freezing') });
    await server.start();
    return server;
  };
  const call = (port, method, p, headers = {}, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    r.on('error', reject);
    r.end(body);
  });
  const basic = (u, p) => ({ Authorization: `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}` });

  const off = await mk(undefined);
  assert.equal((await call(off.address().port, 'GET', '/admin')).status, 404);
  off.stop();

  const s = await mk('Tard1s!');
  const port = s.address().port;
  const noAuth = await call(port, 'GET', '/admin');
  assert.equal(noAuth.status, 401);
  assert.match(noAuth.headers['www-authenticate'], /^Basic realm="CEE admin"/);
  assert.equal((await call(port, 'GET', '/admin', basic('admin', 'wrong'))).status, 401);
  assert.equal((await call(port, 'GET', '/admin', basic('root', 'Tard1s!'))).status, 401);
  const page = await call(port, 'GET', '/admin', basic('admin', 'Tard1s!'));
  assert.equal(page.status, 200);
  assert.match(page.body, /<title>CEE Test<\/title>/);
  assert.equal(JSON.parse((await call(port, 'GET', '/api/admin/causes', basic('admin', 'Tard1s!'))).body)[0].cause, 'pump.excessive');
  const json = { 'Content-Type': 'application/json', ...basic('admin', 'Tard1s!') };
  const r = await call(port, 'POST', '/api/admin/emit/pump.excessive', json, '{}');
  assert.deepEqual([r.status, JSON.parse(r.body).reason], [200, 'idempotent']);
  assert.equal((await call(port, 'POST', '/api/admin/emit/nope', json, '{}')).status, 404);
  assert.equal((await call(port, 'POST', '/api/admin/emit/pump.excessive', { ...basic('admin', 'Tard1s!'), 'Content-Type': 'text/plain' }, 'x')).status, 415);
  assert.equal((await call(port, 'POST', '/api/admin/emit/pump.excessive', { 'Content-Type': 'application/json' }, '{}')).status, 401);
  // Watch again (a cause a script switched off): admin only
  assert.equal((await call(port, 'POST', '/api/admin/clear/temp.freezing', json, '{}')).status, 200);
  assert.equal((await call(port, 'POST', '/api/admin/clear/dusk', json, '{}')).status, 404);
  assert.equal((await call(port, 'POST', '/api/admin/clear/temp.freezing', { 'Content-Type': 'application/json' }, '{}')).status, 401);
  assert.equal((await call(port, 'POST', '/api/clear/temp.freezing', { 'Content-Type': 'application/json' }, '{}')).status, 404); // no open route
  assert.deepEqual(forced.map((f) => f[0]), ['pump.excessive', 'nope', 'clear temp.freezing', 'clear dusk']);
  s.stop();
});

test('restart button: admin only, POST only; offered only when a restart callback exists', async () => {
  const logger = quiet();
  const call = (port, method, p, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    r.on('error', reject);
    r.end('{}');
  });
  const auth = { Authorization: `Basic ${Buffer.from('admin:Tard1s!').toString('base64')}` };
  const mk = async (restart) => {
    const s = createWebServer({ cfg: { port: 0, interface: '', adminUser: 'admin', adminPassword: 'Tard1s!' }, registry: createWebRegistry(), logger,
      host: '127.0.0.1', getState: () => ({ engine: {} }), restart });
    await s.start();
    return s;
  };
  let restarts = 0;
  const s = await mk(() => { restarts += 1; });
  const port = s.address().port;
  assert.equal((await call(port, 'POST', '/api/admin/restart')).status, 401);
  assert.equal((await call(port, 'GET', '/api/admin/restart', auth)).status, 405);
  const r = await call(port, 'POST', '/api/admin/restart', auth);
  assert.deepEqual([r.status, JSON.parse(r.body).restarting], [200, true]);
  await new Promise((resolve) => setTimeout(resolve, 400)); // it restarts after the reply
  assert.equal(restarts, 1);
  s.stop();
  const byHand = await mk(null); // not under systemd: nothing would start it again
  assert.equal((await call(byHand.address().port, 'POST', '/api/admin/restart', auth)).status, 409);
  byHand.stop();
});
