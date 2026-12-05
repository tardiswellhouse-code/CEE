// Digest auth (src/sip/digest.js), credentials by AOR (credentials.js) and the LAN listener
// (sipManager phase B, decisions.md 2026-11-18).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseMessage, header } from '../src/sip/message.js';
import { SipManager } from '../src/sip/sipManager.js';
import { DigestAuth, parseDigest, digestResponse } from '../src/sip/digest.js';
import { CredentialStore } from '../src/sip/credentials.js';
import { createLogger } from '../src/lib/logger.js';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });

// ---------------------------------------------------------------- the digest computation

test('digestResponse: RFC 7616 §3.9.1 example (MD5 and SHA-256, qop=auth)', () => {
  const ex = { username: 'Mufasa', realm: 'http-auth@example.org', password: 'Circle of Life', method: 'GET', uri: '/dir/index.html',
    nonce: '7ypf/xlj9XXwfDPEoM4URrv/xwf94BcCAzFZH4GiTo0v', nc: '00000001', cnonce: 'f2/wE4q74E6zIJEtWaHKaf5wv/H5QzzpXusqGemxURZJ' };
  assert.equal(digestResponse({ ...ex, algorithm: 'MD5' }), '8ca523f5e9506fed4657c9700eebdbec');
  assert.equal(digestResponse({ ...ex, algorithm: 'SHA-256' }), '753927fa0e85d155564e2e272a28d1802ca10daf4496794697cf8db5856cb6c1');
});

test('parseDigest: quoted and token values, escaped quotes, any order', () => {
  assert.deepEqual(parseDigest('Digest username="a\\"b", realm="tardis",nc=00000001, qop=auth, algorithm=SHA-256'),
    { username: 'a"b', realm: 'tardis', nc: '00000001', qop: 'auth', algorithm: 'SHA-256' });
  assert.equal(parseDigest('Basic xyz'), null);
});

/** Credentials a UA would send for this challenge. */
function credentials({ challenge, user = '200', password = 'pw12', method = 'REGISTER', uri = 'sip:tardisoutside.com', nc = '00000001', algorithm }) {
  const c = parseDigest(challenge);
  const alg = algorithm ?? c.algorithm;
  const cnonce = 'abc123';
  const response = digestResponse({ algorithm: alg, username: user, realm: c.realm, password, method, uri, nonce: c.nonce, nc, cnonce });
  return `Digest username="${user}", realm="${c.realm}", nonce="${c.nonce}", uri="${uri}", response="${response}", algorithm=${alg}, qop=auth, nc=${nc}, cnonce="${cnonce}"`;
}
const req = (method, uri, auth) => ({ method, uri, headers: new Map(auth ? [['authorization', [auth]]] : []) });

/** Credentials of the AOR claimed: user 200, password pw12, as the store keeps them (HA1). */
async function claim200(realm = 'tardis') {
  const store = new CredentialStore({ realm, logger });
  await store.set('200@tardisoutside.com', 'pw12');
  return { user: '200', ha1Of: (alg) => store.ha1('200@tardisoutside.com', alg) };
}

test('DigestAuth: SHA-256 offered before MD5; both verify against stored HA1; wrong password / user, replayed nc, foreign nonce fail; stale', async () => {
  let now = 1_000_000;
  const a = new DigestAuth({ realm: 'tardis', now: () => now });
  const who = await claim200();
  const R = (auth, uri = 'sip:tardisoutside.com') => req('REGISTER', uri, auth);
  const ch = a.challenge();
  assert.deepEqual(ch.map((c) => parseDigest(c).algorithm), ['SHA-256', 'MD5']);
  assert.equal(parseDigest(ch[0]).qop, 'auth');
  // one nonce for both challenges: nc counts across them
  ch.forEach((c, i) => assert.deepEqual(a.verify(R(credentials({ challenge: c, nc: `0000000${i + 1}` })), 'x', who), { ok: true, user: '200', algorithm: parseDigest(c).algorithm }));
  assert.equal(a.verify(R(credentials({ challenge: ch[0], nc: '00000002' })), 'x', who).why, 'nonce count not increasing (replay)');
  assert.equal(a.verify(R(credentials({ challenge: ch[0], nc: '00000003' })), 'x', who).ok, true);
  assert.equal(a.verify(R(credentials({ challenge: a.challenge()[0], password: 'nope' })), 'y', who).why, 'wrong password');
  assert.match(a.verify(R(credentials({ challenge: a.challenge()[0], user: '300' })), 'y', who).why, /username 300 is not the user of the AOR claimed/);
  assert.equal(a.verify(R(credentials({ challenge: a.challenge()[0] }), 'sip:other'), 'z', who).reason, 'bad'); // uri ≠ Request-URI
  assert.equal(a.verify(R(credentials({ challenge: new DigestAuth({ realm: 'tardis' }).challenge()[0] })), 'w', who).why, 'not our nonce');
  assert.equal(a.verify(R(), 'w', who).reason, 'none');
  assert.equal(a.verify(R(credentials({ challenge: a.challenge()[0] })), 'w', { user: '200', ha1Of: () => undefined }).why, 'no password set for 200');
  const old = a.challenge()[0];
  now += 301_000;
  assert.deepEqual(a.verify(R(credentials({ challenge: old })), 'v', who), { ok: false, reason: 'stale', stale: true });
  assert.match(a.challenge({ stale: true })[0], /, stale=true$/);
});

test('DigestAuth: 5 failures in a minute lock the address out for 5 minutes', async () => {
  let now = 0;
  const a = new DigestAuth({ realm: 'tardis', now: () => now });
  const who = await claim200();
  const attempt = (password, addr) => a.verify(req('REGISTER', 'sip:x', credentials({ challenge: a.challenge()[0], password, uri: 'sip:x' })), addr, who);
  for (let i = 0; i < 5; i++) attempt('bad', '10.0.0.9');
  assert.equal(a.locked('10.0.0.9'), true);
  assert.equal(attempt('pw12', '10.0.0.9').reason, 'locked');
  assert.equal(attempt('pw12', '10.0.0.10').ok, true); // others unaffected
  now += 301_000;
  assert.equal(attempt('pw12', '10.0.0.9').ok, true);
});

test('credentials file: hashes only, 0600, by AOR; reloaded; a realm change makes them "not set"', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'creds-'));
  const file = path.join(dir, 'sip-credentials.ini');
  const a = new CredentialStore({ file, realm: 'tardis', logger });
  await a.set('200@tardisoutside.com', 'secretpw');
  const text = await readFile(file, 'utf8');
  assert.match(text, /^\[200@tardisoutside\.com\]$/m);
  assert.match(text, /^ha1\.SHA-256 = [0-9a-f]{64}$/m);
  assert.match(text, /^ha1\.MD5 = [0-9a-f]{32}$/m);
  assert.ok(!text.includes('secretpw'));
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  const b = new CredentialStore({ file, realm: 'tardis', logger });
  await b.load();
  assert.deepEqual(b.setAors(), ['200@tardisoutside.com']);
  assert.equal(b.ha1('200@tardisoutside.com', 'MD5'), createHash('md5').update('200:tardis:secretpw').digest('hex'));
  const c = new CredentialStore({ file, realm: 'other', logger });
  await c.load();
  assert.equal(c.has('200@tardisoutside.com'), false);
  await b.set('200@tardisoutside.com', '');
  assert.ok(!(await readFile(file, 'utf8')).includes('200@'));
  await assert.rejects(b.set('not an aor!', 'x'), /not an AOR/);
});

// ---------------------------------------------------------------- the LAN listener

function fakeSocket() {
  const s = new EventEmitter();
  s.sent = [];
  s.bind = (port, address, cb) => { s.bound = [port, address]; cb(); };
  s.send = (buf, port, address) => s.sent.push({ text: buf.toString(), port, address });
  s.close = () => { s.closed = true; };
  return s;
}
const fakeRtp = (o) => ({ port: 10002, bindAddress: o.bindAddress, bind: async () => 10002, start() {}, close() {}, play: () => ({ done: new Promise(() => {}), stop() {} }), stats: {} });

const LAN = '10.10.42.53';
const DOM = 'tardisoutside.com';
const SOFT = { address: '10.10.42.30', port: 5062 };
const HT = { address: '192.168.10.24', port: 5060 };

async function setup() {
  const socks = { ata: fakeSocket(), lan: fakeSocket() };
  const rtps = [];
  const emitted = [];
  const m = new SipManager({
    sip: { bindAddress: '192.168.10.10', port: 5060, lanBindAddress: LAN, lanPort: 5060, realm: 'tardis', expirySec: 3600, minExpirySec: 60,
      rtpPortMin: 10000, rtpPortMax: 10100, answerTimeoutSec: 15,
      phone: [{ key: 'tardis', aor: 'doctorwho@tardis.org', alias: '100' }, { key: 'outside', aor: `200@${DOM}` }] },
    logger, cm: { emit: (n, i) => emitted.push([n, i.section ?? i.source]) }, createSocket: (name) => socks[name],
    createRtp: (o) => { const r = fakeRtp(o); rtps.push(r); return r; },
    phones: [{ name: 'outsideDial', phone: 'outside', dialPatterns: [{ pattern: '^0$', emitCause: 'outside.menu' }] },
      { name: 'tardisDial', phone: 'tardis', dialPatterns: [{ pattern: '^0$', emitCause: 'tardis.menu' }] }],
  });
  await m.start();
  await m.setPassword(`200@${DOM}`, 'pw12');
  const rx = async (sock, text, from) => {
    socks[sock].emit('message', Buffer.from(text), from);
    await new Promise((r) => setImmediate(r));
  };
  const last = (sock) => parseMessage(socks[sock].sent.at(-1).text);
  const calls = () => emitted.filter(([n]) => !n.startsWith('sip.'));
  return { m, socks, rtps, emitted, calls, rx, last };
}

const register = ({ user = '200', domain = DOM, n = 1, auth } = {}) => [
  `REGISTER sip:${domain} SIP/2.0`, `Via: SIP/2.0/UDP ${SOFT.address}:${SOFT.port};branch=z9hG4bKr${n};rport`,
  `From: <sip:${user}@${domain}>;tag=s1`, `To: <sip:${user}@${domain}>`, 'Call-ID: soft-reg', `CSeq: ${n} REGISTER`,
  `Contact: <sip:${user}@${SOFT.address}:${SOFT.port}>`, 'Expires: 600', ...(auth ? [`Authorization: ${auth}`] : []), 'Content-Length: 0', '', '',
].join('\r\n');
const htRegister = (user, domain, n = 1) => register({ user, domain, n }).replaceAll(SOFT.address, HT.address).replaceAll(`:${SOFT.port}`, ':5060');

const SDP = ['v=0', `o=soft 1 1 IN IP4 ${SOFT.address}`, 's=-', `c=IN IP4 ${SOFT.address}`, 't=0 0', 'm=audio 7078 RTP/AVP 0 101',
  'a=rtpmap:0 PCMU/8000', 'a=rtpmap:101 telephone-event/8000', ''].join('\r\n');
const invite = ({ from = `200@${DOM}`, n = 1, auth } = {}) => [
  `INVITE sip:0@${DOM} SIP/2.0`, `Via: SIP/2.0/UDP ${SOFT.address}:${SOFT.port};branch=z9hG4bKi${n};rport`,
  `From: <sip:${from}>;tag=si`, `To: <sip:0@${DOM}>`, 'Call-ID: soft-call', `CSeq: ${n} INVITE`,
  `Contact: <sip:${from.split('@')[0]}@${SOFT.address}:${SOFT.port}>`, ...(auth ? [`Authorization: ${auth}`] : []),
  'Content-Type: application/sdp', `Content-Length: ${Buffer.byteLength(SDP)}`, '', SDP,
].join('\r\n');

/** Register 200@tardisoutside.com on the LAN socket: 401, then with credentials. */
async function registerSoft(s, { domain = DOM } = {}) {
  await s.rx('lan', register({ domain }), SOFT);
  const www = s.last('lan').headers.get('www-authenticate');
  await s.rx('lan', register({ domain, n: 2, auth: credentials({ challenge: www[0], uri: `sip:${domain}` }) }), SOFT);
  return { www, res: s.last('lan') };
}

test('LAN REGISTER: 401 with SHA-256 and MD5 challenges; with credentials 200; the binding remembers the LAN socket', async () => {
  const s = await setup();
  const { m, socks } = s;
  assert.deepEqual([socks.ata.bound, socks.lan.bound], [[5060, '192.168.10.10'], [5060, LAN]]);
  const { www, res } = await registerSoft(s);
  assert.deepEqual(www.map((v) => parseDigest(v).algorithm), ['SHA-256', 'MD5']);
  assert.equal(parseDigest(www[0]).realm, 'tardis');
  assert.equal(socks.ata.sent.length, 0); // answered on the socket it came in on
  assert.equal(res.status, 200);
  assert.equal(m.phoneState('outside').registered, true);
  assert.equal(m.getState().registrations.find((r) => r.aor === `200@${DOM}`).via, 'lan');
  assert.deepEqual(m.credentialsState(), [{ phone: 'tardis', aor: 'doctorwho@tardis.org', set: false }, { phone: 'outside', aor: `200@${DOM}`, set: true }]);
  m.stop();
});

test('LAN REGISTER: the domain may also be the Pi\'s own address', async () => {
  const s = await setup();
  assert.equal((await registerSoft(s, { domain: LAN })).res.status, 200);
  assert.equal(s.m.phoneState('outside').registered, true);
  s.m.stop();
});

test('REGISTER: unknown AOR → 404 (both sockets); a phone with no password → 403 on the LAN; the HT801 needs none on the ATA socket', async () => {
  const { m, rx, last } = await setup();
  await rx('lan', register({ user: '300' }), SOFT);
  assert.equal(last('lan').status, 404);
  await rx('lan', register({ user: '200', domain: 'elsewhere.com', n: 2 }), SOFT); // right user, wrong domain
  assert.equal(last('lan').status, 404);
  await rx('lan', register({ user: 'doctorwho', domain: 'tardis.org', n: 3 }), SOFT); // a phone, but no password set (a new branch each: §17.2.3)
  assert.equal(last('lan').status, 403);
  assert.equal(m.phoneState('tardis').registered, false);
  await rx('ata', htRegister('100', 'tardis.org', 7), HT); // an alias is not an AOR
  assert.equal(last('ata').status, 404);
  await rx('ata', htRegister('doctorwho', 'tardis.org', 8), HT);
  assert.equal(last('ata').status, 200);
  assert.equal(m.phoneState('tardis').registered, true);
  m.stop();
});

test('LAN REGISTER for another phone\'s AOR with 200\'s credentials is refused (401), not bound', async () => {
  const { m, rx, last } = await setup();
  await m.setPassword('doctorwho@tardis.org', 'otherpw');
  await rx('lan', register({ user: 'doctorwho', domain: 'tardis.org' }), SOFT);
  const www = last('lan').headers.get('www-authenticate');
  await rx('lan', register({ user: 'doctorwho', domain: 'tardis.org', n: 2, auth: credentials({ challenge: www[1], uri: 'sip:tardis.org' }) }), SOFT);
  assert.equal(last('lan').status, 401);
  assert.equal(m.phoneState('tardis').registered, false);
  m.stop();
});

test('LAN INVITE: challenged, then a call on the outside phone with LAN addresses in Contact / SDP; BYE leaves by the LAN socket', async () => {
  const { m, socks, rtps, calls, rx, last } = await setup();
  await rx('lan', invite(), SOFT);
  assert.equal(last('lan').status, 401);
  const www = last('lan').headers.get('www-authenticate');
  await rx('lan', `ACK sip:0@${DOM} SIP/2.0\r\nVia: SIP/2.0/UDP ${SOFT.address}:${SOFT.port};branch=z9hG4bKi1;rport\r\nFrom: <sip:200@${DOM}>;tag=si\r\nTo: <sip:0@${DOM}>;tag=${/tag=([^;\s]+)/.exec(header(last('lan'), 'to'))[1]}\r\nCall-ID: soft-call\r\nCSeq: 1 ACK\r\nContent-Length: 0\r\n\r\n`, SOFT);
  await rx('lan', invite({ n: 2, auth: credentials({ challenge: www[0], method: 'INVITE', uri: `sip:0@${DOM}` }) }), SOFT);
  assert.deepEqual(calls(), [['outside.menu', 'outsideDial']]);
  assert.equal(rtps[0].bindAddress, LAN); // RTP on the LAN address
  const owner = { priority: 5 };
  assert.equal(m.answer(owner, 'outside'), true);
  const ok = last('lan');
  assert.equal(ok.status, 200);
  assert.match(header(ok, 'contact'), new RegExp(`sip:cee@${LAN}:5060`));
  assert.match(ok.body, new RegExp(`c=IN IP4 ${LAN}`));
  const ataBefore = socks.ata.sent.length;
  m.hangup(owner, 'hangup', 'outside');
  const bye = last('lan');
  assert.equal(bye.method, 'BYE');
  assert.match(header(bye, 'via'), new RegExp(`SIP/2.0/UDP ${LAN}:5060`));
  assert.equal(socks.lan.sent.at(-1).address, SOFT.address);
  assert.equal(socks.ata.sent.length, ataBefore); // nothing leaked onto the ATA segment
  m.stop();
});

test('LAN INVITE From a phone without a password → 403; From no phone of ours → 403', async () => {
  const { rx, last, calls } = await setup();
  await rx('lan', invite({ from: 'doctorwho@tardis.org' }), SOFT);
  assert.equal(last('lan').status, 403);
  await rx('lan', invite({ from: '999@nowhere.net', n: 2 }), SOFT);
  assert.equal(last('lan').status, 403);
  assert.deepEqual(calls(), []);
});

test('SIP_CALL: to the LAN phone by the LAN socket with LAN addresses; an alias (100) reaches the tardis phone', async () => {
  const s = await setup();
  const { m, socks, rx, last } = s;
  await registerSoft(s);
  assert.deepEqual(m.dial(null, { priority: 5 }, 'outside'), { status: 'calling' });
  await new Promise((r) => setImmediate(r));
  const inv = last('lan');
  assert.equal(inv.method, 'INVITE');
  assert.equal(inv.uri, `sip:200@${SOFT.address}:${SOFT.port}`);
  assert.equal(header(inv, 'to'), `<sip:200@${DOM}>`);
  assert.deepEqual([socks.lan.sent.at(-1).address, socks.lan.sent.at(-1).port], [SOFT.address, SOFT.port]);
  assert.match(header(inv, 'via'), new RegExp(`${LAN}:5060`));
  assert.match(inv.body, new RegExp(`c=IN IP4 ${LAN}`));
  // the HT801 registers as doctorwho; SIP_CALL sip:100@… is the same phone
  await rx('ata', htRegister('doctorwho', 'tardis.org'), HT);
  assert.deepEqual(m.dial('sip:100@192.168.10.10', { priority: 5 }), { status: 'calling' });
  await new Promise((r) => setImmediate(r));
  assert.equal(last('ata').uri, `sip:doctorwho@${HT.address}:5060`);
  assert.deepEqual(m.dial('sip:555@192.168.10.10', { priority: 5 }), { status: 'notRegistered' }); // no such phone
  m.stop();
});

test('LAN address not up yet (Wi-Fi after the engine): WARN, the ATA side runs, the LAN socket binds on a retry', async () => {
  const timers = (() => { const p = []; return { setTimeout: (fn) => { p.push(fn); return {}; }, clearTimeout() {}, fire: () => p.splice(0).forEach((f) => f()) }; })();
  const entries = [];
  const log = createLogger({ level: 'INFO', stream: { write: (s) => entries.push(JSON.parse(s)) } });
  let fail = true;
  const createSocket = (name) => {
    const s = fakeSocket();
    if (name === 'lan') s.bind = (port, address, cb) => (fail ? setImmediate(() => s.emit('error', Object.assign(new Error('bind EADDRNOTAVAIL'), { code: 'EADDRNOTAVAIL' }))) : cb());
    return s;
  };
  const m = new SipManager({ sip: { bindAddress: '192.168.10.10', port: 5060, lanBindAddress: LAN, lanPort: 5060, phone: [{ key: 'tardis', aor: 'doctorwho' }] },
    logger: log, cm: { emit() {} }, createSocket, timers });
  await m.start(); // does not throw
  assert.equal(entries.filter((e) => e.event === 'sip.listen.unavailable').length, 1);
  assert.deepEqual(m.getState().listeners.map((l) => [l.via, l.up]), [['ata', true], ['lan', false]]);
  fail = false;
  timers.fire();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(m.getState().listeners.map((l) => [l.via, l.up]), [['ata', true], ['lan', true]]);
  m.stop();
});

test('LAN INVITE from the address:port the phone registered from: no challenge; the same From from elsewhere: challenged', async () => {
  const s = await setup();
  const { rx, last, calls } = s;
  await registerSoft(s);
  await rx('lan', invite({ n: 5 }).replace('Call-ID: soft-call', 'Call-ID: other-port'), { address: SOFT.address, port: SOFT.port + 1 });
  assert.equal(last('lan').status, 401); // same From, another port: not the registered flow
  await rx('lan', invite({ n: 6 }), SOFT);
  assert.notEqual(last('lan').status, 401);
  assert.deepEqual(calls(), [['outside.menu', 'outsideDial']]);
  s.m.stop();
});

test('a 0.0.0.0 listener: one socket for every interface; Contact / SDP / RTP use the interface facing each phone', async () => {
  const sock = fakeSocket();
  const rtps = [];
  const ifs = () => ({
    lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
    eth0: [{ address: '192.168.10.10', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    wlan0: [{ address: LAN, netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  });
  const m = new SipManager({
    sip: { listen: [{ key: 'all', address: '0.0.0.0', port: 5060, auth: 'none' }], realm: 'tardis', expirySec: 3600, minExpirySec: 60,
      rtpPortMin: 10000, rtpPortMax: 10100, answerTimeoutSec: 15,
      phone: [{ key: 'tardis', aor: 'doctorwho@tardis.org' }, { key: 'outside', aor: `200@${LAN}` }] },
    logger, cm: { emit() {} }, createSocket: () => sock, networkInterfaces: ifs,
    createRtp: (o) => { const r = fakeRtp(o); rtps.push(r); return r; },
  });
  await m.start();
  assert.deepEqual(sock.bound, [5060, '0.0.0.0']);
  const rx = async (text, from) => { sock.emit('message', Buffer.from(text), from); await new Promise((r) => setImmediate(r)); };
  await rx(register({ domain: LAN }), SOFT); // the domain: one of the Pi's interface addresses
  await rx(htRegister('doctorwho', 'tardis.org', 2), HT);
  assert.deepEqual([m.phoneState('outside').registered, m.phoneState('tardis').registered], [true, true]);
  m.dial(null, { priority: 5 }, 'outside');
  m.dial(null, { priority: 5 }, 'tardis');
  await new Promise((r) => setImmediate(r));
  const invites = sock.sent.map((x) => ({ msg: parseMessage(x.text), to: x.address })).filter((x) => x.msg.method === 'INVITE');
  const byPeer = Object.fromEntries(invites.map((x) => [x.to, x.msg]));
  assert.match(header(byPeer[SOFT.address], 'via'), new RegExp(`UDP ${LAN}:5060`));
  assert.match(byPeer[SOFT.address].body, new RegExp(`c=IN IP4 ${LAN}`));
  assert.match(header(byPeer[HT.address], 'via'), /UDP 192\.168\.10\.10:5060/);
  assert.match(byPeer[HT.address].body, /c=IN IP4 192\.168\.10\.10/);
  assert.deepEqual(rtps.map((r) => r.bindAddress).sort(), [LAN, '192.168.10.10'].sort());
  m.stop();
});

test('a listener named by interface (wlan0): binds to its address, and re-binds when the address changes', async () => {
  let wlan = '10.10.42.53';
  const socks = [];
  const ifs = () => ({ wlan0: [{ address: wlan, netmask: '255.255.255.0', family: 'IPv4', internal: false }] });
  const m = new SipManager({
    sip: { listen: [{ key: 'lan', address: 'wlan0', port: 5060, auth: 'digest' }], realm: 'tardis', expirySec: 3600, minExpirySec: 60,
      rtpPortMin: 10000, rtpPortMax: 10100, answerTimeoutSec: 15, phone: [{ key: 'tardis', aor: 'doctorwho@tardis.org' }] },
    logger, cm: { emit() {} }, createSocket: () => { const s = fakeSocket(); socks.push(s); return s; }, networkInterfaces: ifs,
    createRtp: fakeRtp,
  });
  await m.start();
  assert.deepEqual(socks[0].bound, [5060, '10.10.42.53']);
  m.followInterfaces(); // unchanged: nothing happens
  assert.equal(socks.length, 1);
  wlan = '10.42.0.1'; // a new network (DHCP, Wi-Fi setup)
  m.followInterfaces();
  await new Promise((r) => setImmediate(r));
  assert.equal(socks[0].closed, true);
  assert.deepEqual(socks[1].bound, [5060, '10.42.0.1']);
  assert.equal(m.getState().listeners[0].address, '10.42.0.1'); // Via / Contact / SDP use it from now on
  m.stop();
});
