import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm as rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSubscriptions, watchEngine, phoneWord, parseCidr, subnetOf, MAX_SUBSCRIPTIONS } from '../src/web/subscriptions.js';
import { createWebServer, createWebRegistry } from '../src/web/server.js';
import { fireAndReport } from '../src/causes/fire-report.js';
import { createLogger } from '../src/lib/logger.js';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });
let dir;
before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'tardis-api-')); });
after(() => rmdir(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
const tick = () => new Promise((r) => setTimeout(r, 20));

/** A fetch that records POSTs; `fail` = reject, `status` = reply status. */
function fakeFetch({ fail = false, status = 200 } = {}) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    if (fail) throw new Error('connect ECONNREFUSED');
    return { ok: status < 300, status, body: null };
  };
  fn.calls = calls;
  return fn;
}
const mk = (o = {}) => createSubscriptions({ stateDir: dir, networks: ['10.10.42.0/24'], selfAddresses: ['10.10.42.53'], logger,
  resolve: async (h) => ({ 'ha.local': '10.10.42.7', 'far.example': '8.8.8.8' })[h], ...o });

test('networks: CIDR parse, subnet of an interface', () => {
  assert.equal(parseCidr('10.10.42.0/24').text, '10.10.42.0/24');
  assert.throws(() => parseCidr('10.10.42.0'), /expected a\.b\.c\.d\/n/);
  assert.equal(subnetOf({ address: '10.10.42.53', netmask: '255.255.255.0' }), '10.10.42.0/24');
  assert.equal(subnetOf({ address: '192.168.10.10', netmask: '255.255.255.0' }), '192.168.10.0/24');
});

test('subscriptions: target guard (scheme, allowed network, never the Pi), filters validated, max count', async () => {
  const s = mk({ fetchImpl: fakeFetch() });
  const ev = [{ cause: 'pump.*' }];
  await assert.rejects(s.add({ url: 'ftp://10.10.42.7/x', events: ev }), /http:\/\/ or https:\/\//);
  await assert.rejects(s.add({ url: 'http://192.168.10.24/x', events: ev }), /not on an allowed network/); // the phone segment
  await assert.rejects(s.add({ url: 'http://far.example/x', events: ev }), /8\.8\.8\.8 is not on an allowed network/);
  await assert.rejects(s.add({ url: 'http://10.10.42.53:8080/api/causes/x', events: ev }), /does not post to itself/);
  await assert.rejects(s.add({ url: 'http://u:p@10.10.42.7/x', events: ev }), /no credentials/);
  await assert.rejects(s.add({ url: 'http://10.10.42.7/x', events: [] }), /non-empty array/);
  await assert.rejects(s.add({ url: 'http://10.10.42.7/x', events: [{ cause: 'a', channel: 'b' }] }), /exactly one/);
  await assert.rejects(s.add({ url: 'http://10.10.42.7/x', events: [{ phone: 5 }] }), /phone filter/);
  const ok = await s.add({ url: 'http://ha.local:8123/hook', events: [{ cause: 'pump.*' }, { phone: true }], name: 'HA' });
  assert.match(ok.id, /^[0-9a-f]{12}$/);
  assert.deepEqual([ok.delivered, ok.failed], [0, 0]);
  for (let i = s.list().length; i < MAX_SUBSCRIPTIONS; i++) await s.add({ url: 'http://10.10.42.7/x', events: ev });
  await assert.rejects(s.add({ url: 'http://10.10.42.7/x', events: ev }), /at most 20/);
  await s.flush();
});

test('subscriptions: publish matches globs and lists; delivery POSTs JSON; failures counted; survive a restart; unsubscribe', async () => {
  const sdir = path.join(dir, 'persist');
  const f = fakeFetch();
  const s = mk({ stateDir: sdir, fetchImpl: f });
  const a = await s.add({ url: 'http://10.10.42.7/a', events: [{ cause: 'pump.*' }, { effectList: ['pumpAlarm'] }] });
  const b = await s.add({ url: 'http://10.10.42.8/b', events: [{ channel: '*' }, { phone: true }] });
  s.publish('cause', 'pump.excessive', { source: 'pumpCounter' });
  s.publish('cause', 'phone.menu', {});
  s.publish('effectList', 'pumpAlarm', { state: 'active', was: 'inactive' });
  s.publish('effectList', 'chime', { state: 'active' });
  s.publish('channel', 'topLight', { state: 'busy', was: 'idle' });
  s.publish('phone', 'phone', { state: 'ringing', was: 'idle' });
  await tick();
  assert.deepEqual(f.calls.map((c) => [c.url, c.body.event, c.body.name, c.body.state ?? null]), [
    ['http://10.10.42.7/a', 'cause', 'pump.excessive', null],
    ['http://10.10.42.7/a', 'effectList', 'pumpAlarm', 'active'],
    ['http://10.10.42.8/b', 'channel', 'topLight', 'busy'],
    ['http://10.10.42.8/b', 'phone', 'phone', 'ringing'],
  ]);
  assert.equal(f.calls[0].body.subscription, a.id);
  assert.equal(f.calls[0].body.source, 'pumpCounter');
  assert.match(f.calls[0].body.ts, /^\d{4}-\d\d-\d\dT/);
  assert.equal(s.get(a.id).delivered, 2);
  await s.flush();

  const again = mk({ stateDir: sdir, fetchImpl: fakeFetch({ fail: true }) });
  await again.load();
  assert.deepEqual(again.list().map((x) => x.id).sort(), [a.id, b.id].sort());
  again.publish('phone', 'phone', { state: 'idle' });
  await tick();
  assert.equal(again.get(b.id).failed, 1);
  assert.match(again.get(b.id).lastError, /ECONNREFUSED/);
  assert.equal(again.remove(b.id), true);
  assert.equal(again.remove(b.id), false);
  await again.flush();
  const third = mk({ stateDir: sdir });
  await third.load();
  assert.deepEqual(third.list().map((x) => x.id), [a.id]);
});

test('watchEngine: causes as they fire; effect list / channel / phone changes only', async () => {
  const published = [];
  const subs = { publish: (k, n, x) => published.push([k, n, x.state ?? x.source ?? null]) };
  const cm = { events: new EventEmitter() };
  let st = { effectLists: { pumpAlarm: { state: 'inactive' } }, channels: { topLight: { holders: [] } } };
  const rm = { getState: () => st };
  let ps = { registered: true, calling: false, ringing: false, inCall: false, incoming: false };
  const w = watchEngine({ subs, cm, rm, sip: { lines: [{ name: 'phone' }], phoneState: () => ps }, pollMs: 10 });
  cm.events.emit('cause', 'pump.excessive', { source: 'x' });
  st = { effectLists: { pumpAlarm: { state: 'active' } }, channels: { topLight: { holders: [{ sub: 'pumpAlarm#0' }] } } };
  ps = { ...ps, calling: true, ringing: true };
  await new Promise((r) => setTimeout(r, 40));
  w.stop();
  assert.deepEqual(published, [['cause', 'pump.excessive', 'x'], ['effectList', 'pumpAlarm', 'active'], ['channel', 'topLight', 'busy'], ['phone', 'phone', 'ringing']]);
});

test('phone words: unavailable / ringing / inCall / idle', () => {
  assert.equal(phoneWord(null), 'unavailable');
  assert.equal(phoneWord({ registered: false }), 'unavailable');
  assert.equal(phoneWord({ registered: true, calling: true }), 'ringing');
  assert.equal(phoneWord({ registered: true, inCall: true }), 'inCall');
  assert.equal(phoneWord({ registered: true, incoming: true }), 'inCall');
  assert.equal(phoneWord({ registered: true }), 'idle');
});

test('fire reply: queued with the channels and lists blocking it', async () => {
  const stats = new Map();
  const cm = { stats, drain: async () => {}, emit: (n) => { const s = stats.get(n) ?? { fired: 0, unmapped: 0, suppressed: {} }; s.fired++; stats.set(n, s); } };
  const rm = {
    effectList: () => ({ state: 'waiting' }),
    getState: () => ({ channels: { topLight: { holders: [{ sub: 'pumpAlarm#1' }] }, interiorLight: { holders: [] } } }),
  };
  const config = { mappings: { 'phone.dematerialize': { effectList: 'phone.dematerialize' } },
    effectLists: { 'phone.dematerialize': { subeffects: [{ channel: 'meta' }, { channel: 'topLight' }, { channel: 'interiorLight' }] } } };
  assert.deepEqual(await fireAndReport(cm, 'phone.dematerialize', {}, { rm, config }),
    { result: 'queued', effectList: 'phone.dematerialize', blockedBy: [{ channel: 'topLight', heldBy: ['pumpAlarm#1'] }] });
  rm.effectList = () => ({ state: 'active' });
  assert.deepEqual(await fireAndReport(cm, 'phone.dematerialize', {}, { rm, config }), { result: 'started', effectList: 'phone.dematerialize' });
});

// ---------------------------------------------------------------- HTTP

async function server({ api = { auth: 'open' }, subs = null } = {}) {
  const fired = [];
  const s = createWebServer({ cfg: { port: 0, interface: '' }, registry: createWebRegistry(), logger, host: '127.0.0.1', api, subs,
    getState: () => ({ phone: 'idle' }), getConfig: () => ({ causes: [{ cause: 'pump.excessive' }] }),
    fireCause: async (c) => (fired.push(c), c === 'nope' ? { result: 'unknown' } : c === 'off' ? { result: 'inactive' } : { result: 'queued', blockedBy: [] }) });
  await s.start();
  const port = s.address().port;
  const call = (method, p, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => { let json = null; try { json = d ? JSON.parse(d) : null; } catch { /* a page */ } resolve({ status: res.statusCode, json, headers: res.headers }); });
    });
    r.on('error', reject);
    r.end(body);
  });
  return { s, call, fired };
}
const JSONH = { 'Content-Type': 'application/json' };

test('API: config, state, fire any cause (404 unknown, 409 inactive), open by default', async () => {
  const { s, call, fired } = await server();
  assert.deepEqual((await call('GET', '/api/config')).json.causes, [{ cause: 'pump.excessive' }]);
  assert.equal((await call('GET', '/api/state')).json.phone, 'idle');
  const r = await call('POST', '/api/causes/pump.excessive', { headers: JSONH, body: '{}' });
  assert.deepEqual([r.status, r.json.result], [200, 'queued']);
  assert.equal((await call('POST', '/api/causes/nope', { headers: JSONH, body: '{}' })).status, 404);
  assert.equal((await call('POST', '/api/causes/off', { headers: JSONH, body: '{}' })).status, 409);
  assert.equal((await call('POST', '/api/causes/pump.excessive', { body: 'x' })).status, 415);
  assert.deepEqual(fired, ['pump.excessive', 'nope', 'off']);
  s.stop();
});

test('API token mode: Bearer required on the API; pages untouched', async () => {
  const { s, call } = await server({ api: { auth: 'token', token: 's3cret' } });
  const no = await call('GET', '/api/state');
  assert.equal(no.status, 401);
  assert.match(no.headers['www-authenticate'], /^Bearer/);
  assert.equal((await call('GET', '/api/state', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await call('GET', '/api/state', { headers: { Authorization: 'Bearer s3cret' } })).status, 200);
  assert.equal((await call('POST', '/api/causes/x', { headers: { ...JSONH, Authorization: 'Bearer s3cret' }, body: '{}' })).status, 200);
  assert.equal((await call('GET', '/control')).status, 200);
  s.stop();
});

test('API subscriptions over HTTP: create (201), bad body (400), list, get, delete', async () => {
  const subs = mk({ stateDir: path.join(dir, 'http'), fetchImpl: fakeFetch() });
  const { s, call } = await server({ subs });
  const created = await call('POST', '/api/subscriptions', { headers: JSONH, body: JSON.stringify({ url: 'http://10.10.42.7/hook', events: [{ phone: true }], name: 'panel' }) });
  assert.equal(created.status, 201);
  const id = created.json.id;
  assert.equal((await call('POST', '/api/subscriptions', { headers: JSONH, body: JSON.stringify({ url: 'http://8.8.8.8/x', events: [{ phone: true }] }) })).status, 400);
  assert.equal((await call('POST', '/api/subscriptions', { headers: JSONH, body: '[1,2]' })).status, 400);
  assert.equal((await call('GET', '/api/subscriptions')).json.length, 1);
  assert.equal((await call('GET', `/api/subscriptions/${id}`)).json.name, 'panel');
  assert.equal((await call('DELETE', `/api/subscriptions/${id}`)).status, 200);
  assert.equal((await call('DELETE', `/api/subscriptions/${id}`)).status, 404);
  await subs.flush();
  s.stop();
});

test('a subscriber that keeps failing for expireAfter (and N times in a row) is removed; a success resets the streak; the streak survives a restart', async () => {
  let t = Date.parse('2026-11-18T00:00:00Z');
  let ok = false;
  const fetchImpl = async () => (ok ? { ok: true, status: 200 } : Promise.reject(new Error('connect ECONNREFUSED')));
  const opts = { fetchImpl, now: () => t, expireAfterMs: 3600 * 1000, expireAfterFails: 3 };
  const s = mk(opts);
  const sub = await s.add({ url: 'http://10.10.42.7:8099/hook', events: [{ cause: '*' }] });
  const fire = async (n = 1) => { for (let i = 0; i < n; i++) { s.publish('cause', 'x', {}); await new Promise((r) => setImmediate(r)); } };
  await fire(5); // many failures, but not for an hour yet
  assert.equal(s.list().length, 1);
  assert.ok(s.list()[0].failingSince);
  t += 30 * 60 * 1000;
  ok = true;
  await fire(); // a success: the streak is over
  assert.equal(s.list()[0].failingSince, undefined);
  ok = false;
  await fire(2);
  await s.flush?.();
  const again = mk(opts); // engine restart: the streak's start comes back from disk
  await again.load();
  assert.ok(again.list()[0].failingSince);
  t += 61 * 60 * 1000;
  for (let i = 0; i < 3; i++) { again.publish('cause', 'x', {}); await new Promise((r) => setImmediate(r)); }
  assert.equal(again.list().length, 0); // over an hour and 3 in a row: gone
  void sub;
});
