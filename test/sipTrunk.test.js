// SIP trunks (decisions.md 2026-11-18): registration with digest, outbound through SIP_BRIDGE with
// a 407 challenge, inbound from the trunk's address — against a fake provider.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { parseMessage, header } from '../src/sip/message.js';
import { SipManager } from '../src/sip/sipManager.js';
import { DigestAuth, authorize } from '../src/sip/digest.js';
import { createLogger } from '../src/lib/logger.js';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });
const LAN = '10.10.42.53';
const PBX = { address: '10.10.42.99', port: 5060 };
const SOFT = { address: '10.10.42.42', port: 53630 };

function fakeSocket() {
  const s = new EventEmitter();
  s.sent = [];
  s.bind = (port, address, cb) => { s.bound = [port, address]; cb(); };
  s.send = (buf, port, address) => s.sent.push({ text: buf.toString(), port, address });
  s.close = () => {};
  return s;
}
function fakeTimers() {
  let now = 0;
  let id = 0;
  const pending = new Map();
  return {
    setTimeout: (fn, ms) => { const t = { id: ++id, at: now + ms, fn }; pending.set(t.id, t); return t; },
    clearTimeout: (t) => t && pending.delete(t.id),
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...pending.values()].sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!next || next.at > end) break;
        pending.delete(next.id);
        now = next.at;
        next.fn();
      }
      now = end;
    },
  };
}
const fakeRtp = (o) => {
  const r = { port: 12000 + Math.floor(Math.random() * 40) * 2, bindAddress: o.bindAddress, log: logger, stats: {},
    bind: async () => r.port, start(remote) { r.started = remote; }, play: () => ({ done: new Promise(() => {}), stop() {} }) };
  r.close = () => { r.closed = true; if (r.peer) { r.peer.peer = null; r.peer.relay = null; } r.peer = null; };
  return r;
};
const ifs = () => ({ wlan0: [{ address: LAN, netmask: '255.255.255.0', family: 'IPv4', internal: false }] });
const tick = () => new Promise((r) => setImmediate(r));

async function setup({ password = 'trunkpw', register = true, inbound = '', channels = 4 } = {}) {
  const sock = fakeSocket();
  const timers = fakeTimers();
  const emitted = [];
  const rtps = [];
  const m = new SipManager({
    sip: { listen: [{ key: 'lan', address: LAN, port: 5060, auth: 'digest' }], realm: 'tardis', expirySec: 3600, minExpirySec: 60,
      rtpPortMin: 10000, rtpPortMax: 10100, answerTimeoutSec: 15, ringTimeoutSec: 60,
      phone: [{ key: 'outside', aor: `200@${LAN}` }, { key: 'lab', aor: `300@${LAN}` }],
      trunk: [{ key: 'pbx', host: PBX.address, port: 5060, domain: 'pbx.example', user: 'tardis', authUser: '', register, expirySec: 300, listen: '', inbound, channels }] },
    logger, timers, cm: { emit: (n, i) => emitted.push([n, i.source ?? i.section]) }, createSocket: () => sock, networkInterfaces: ifs,
    createRtp: (o) => { const r = fakeRtp(o); rtps.push(r); return r; },
    phones: [{ name: 'pbxIn', phone: 'pbx', dialPatterns: [{ pattern: '^555\\d+$', emitCause: 'trunk.in' }] },
      { name: 'outDial', phone: '*', dialPatterns: [{ pattern: '^9\\d+$', emitCause: 'out.trunk' }] }],
  });
  if (password) await m.setTrunkPassword('pbx', password);
  await m.start();
  const rx = async (text, from = PBX) => { sock.emit('message', Buffer.from(text), from); await tick(); };
  const toPbx = () => sock.sent.filter((x) => x.address === PBX.address).map((x) => parseMessage(x.text));
  return { m, sock, timers, emitted, rtps, rx, toPbx };
}

/** The provider's side: challenges with our own server-side digest (realm "pbx"). */
const provider = new DigestAuth({ realm: 'pbx' });
const ha1 = (alg) => createHash(alg === 'SHA-256' ? 'sha256' : 'md5').update('tardis:pbx:trunkpw').digest('hex');
function reply(req, status, { headers = [], toTag = 'p1', body = '' } = {}) {
  const lines = [`SIP/2.0 ${status} X`, ...req.headers.get('via').map((v) => `Via: ${v}`), `From: ${header(req, 'from')}`,
    `To: ${header(req, 'to')}${status > 100 && !/;tag=/.test(header(req, 'to')) ? `;tag=${toTag}` : ''}`, `Call-ID: ${header(req, 'call-id')}`,
    `CSeq: ${header(req, 'cseq')}`, ...headers.map(([n, v]) => `${n}: ${v}`)];
  if (body) lines.push('Content-Type: application/sdp');
  lines.push(`Content-Length: ${Buffer.byteLength(body)}`, '', body);
  return lines.join('\r\n');
}

test('trunk registration: REGISTER to the provider; 401 → the same with Authorization (CSeq + 1); 200 → registered, refreshed at 80 %', async () => {
  const s = await setup();
  const [r1] = s.toPbx();
  assert.equal(r1.method, 'REGISTER');
  assert.equal(r1.uri, 'sip:pbx.example');
  assert.equal(header(r1, 'to'), '<sip:tardis@pbx.example>');
  assert.equal(header(r1, 'contact'), `<sip:tardis@${LAN}:5060>`);
  assert.match(header(r1, 'via'), new RegExp(`UDP ${LAN}:5060`));
  await s.rx(reply(r1, 401, { headers: provider.challenge().map((c) => ['WWW-Authenticate', c]) }));
  const r2 = s.toPbx().at(-1);
  assert.equal(header(r2, 'call-id'), header(r1, 'call-id'));
  assert.equal(header(r2, 'cseq'), '2 REGISTER');
  assert.deepEqual(provider.verify(r2, PBX.address, { user: 'tardis', ha1Of: ha1 }), { ok: true, user: 'tardis', algorithm: 'SHA-256' });
  await s.rx(reply(r2, 200, { headers: [['Contact', `<sip:tardis@${LAN}:5060>;expires=120`]] }));
  assert.equal(s.m.phoneState('pbx').registered, true);
  assert.deepEqual(s.emitted.filter(([n]) => n.startsWith('sip.')), [['sip.registered', 'trunk:pbx']]);
  assert.equal(s.m.getState().trunks[0].registered, true);
  const before = s.toPbx().length;
  s.timers.advance(95_000);
  assert.equal(s.toPbx().length, before);
  s.timers.advance(2_000); // 96 s = 80 % of 120
  assert.equal(s.toPbx().at(-1).method, 'REGISTER');
  s.m.stop();
});

test('trunk registration: wrong password → refused once, unregistered, retried later; no password → not sent with credentials', async () => {
  const s = await setup({ password: 'wrong' });
  const [r1] = s.toPbx();
  const ch = provider.challenge();
  await s.rx(reply(r1, 401, { headers: ch.map((c) => ['WWW-Authenticate', c]) }));
  const r2 = s.toPbx().at(-1);
  assert.equal(provider.verify(r2, '1.2.3.4', { user: 'tardis', ha1Of: ha1 }).why, 'wrong password');
  await s.rx(reply(r2, 401, { headers: ch.map((c) => ['WWW-Authenticate', c]) })); // the same nonce again
  assert.equal(s.toPbx().length, 2); // no third try now
  assert.equal(s.m.phoneState('pbx').registered, false);
  s.timers.advance(60_000);
  assert.equal(s.toPbx().length, 3); // retried
  s.m.stop();
});

test('outbound: the softphone dials 9123 → SIP_BRIDGE pbx strip=1 → INVITE sip:123@pbx.example; 407 → re-INVITE with Proxy-Authorization; answer → bridged', async () => {
  const s = await setup({ register: false });
  // MicroSIP (registered on the digest listener) calls 9123 — from its registered flow, no challenge
  s.m.registrar.handleRegister(parseMessage([`REGISTER sip:${LAN} SIP/2.0`, `Via: SIP/2.0/UDP ${SOFT.address}:${SOFT.port};branch=z9hG4bKr`, `From: <sip:200@${LAN}>;tag=r`, `To: <sip:200@${LAN}>`,
    'Call-ID: r1', 'CSeq: 1 REGISTER', `Contact: <sip:200@${SOFT.address}:${SOFT.port}>`, 'Expires: 600', 'Content-Length: 0', '', ''].join('\r\n')), { ...SOFT, via: 'lan' });
  const sdp = (a, p) => ['v=0', `o=x 1 1 IN IP4 ${a}`, 's=-', `c=IN IP4 ${a}`, 't=0 0', `m=audio ${p} RTP/AVP 0 101`, 'a=rtpmap:0 PCMU/8000', 'a=rtpmap:101 telephone-event/8000', ''].join('\r\n');
  const body = sdp(SOFT.address, 4000);
  await s.rx([`INVITE sip:9123@${LAN} SIP/2.0`, `Via: SIP/2.0/UDP ${SOFT.address}:${SOFT.port};branch=z9hG4bKi1;rport`, `From: "Outside" <sip:200@${LAN}>;tag=so`, `To: <sip:9123@${LAN}>`,
    'Call-ID: out-1', 'CSeq: 1 INVITE', `Contact: <sip:200@${SOFT.address}:${SOFT.port}>`, 'Content-Type: application/sdp', `Content-Length: ${Buffer.byteLength(body)}`, '', body].join('\r\n'), SOFT);
  const run = { priority: 5, channel: 'outside' };
  const h = s.m.bridge(run, 'outside', 'pbx', { strip: 1 });
  await tick();
  const [inv] = s.toPbx().filter((x) => x.method === 'INVITE');
  assert.equal(inv.uri, 'sip:123@pbx.example');
  assert.match(header(inv, 'from'), /^"Outside" <sip:tardis@pbx\.example>;tag=/); // the account, the caller's name
  assert.match(inv.body, new RegExp(`c=IN IP4 ${LAN}`));
  await s.rx(reply(inv, 407, { headers: provider.challenge().map((c) => ['Proxy-Authenticate', c]) }));
  const invites = s.toPbx().filter((x) => x.method === 'INVITE');
  assert.equal(invites.length, 2);
  const inv2 = invites[1];
  assert.equal(header(inv2, 'cseq'), '2 INVITE');
  assert.equal(header(inv2, 'call-id'), header(inv, 'call-id'));
  assert.ok(header(inv2, 'proxy-authorization'));
  const asAuth = { ...inv2, headers: new Map([...inv2.headers, ['authorization', inv2.headers.get('proxy-authorization')]]) };
  assert.equal(provider.verify(asAuth, PBX.address, { user: 'tardis', ha1Of: ha1 }).ok, true);
  assert.ok(s.toPbx().some((x) => x.method === 'ACK' && header(x, 'cseq') === '1 ACK')); // the 407 ACKed (§17.1.1.3)
  await s.rx(reply(inv2, 200, { headers: [['Contact', `<sip:123@${PBX.address}:5060>`]], body: sdp(PBX.address, 30000) }));
  const [callerRtp, trunkRtp] = s.rtps;
  assert.equal(callerRtp.peer, trunkRtp);
  assert.equal(s.m.phoneState('pbx').inCall, true);
  s.m.hangup(run, 'test', 'pbx');
  assert.deepEqual(await h.done, { reason: 'bridgeEnded' });
  s.m.stop();
});

test('authorize: picks SHA-256 when offered, else MD5; no qop → the RFC 2069 form', () => {
  assert.equal(authorize({ challenges: ['Digest realm="r", nonce="n", algorithm=MD5, qop="auth"', 'Digest realm="r", nonce="n", algorithm=SHA-256, qop="auth"'], method: 'REGISTER', uri: 'sip:x', user: 'u', password: 'p' }).algorithm, 'SHA-256');
  const md5 = authorize({ challenges: ['Digest realm="r", nonce="n"'], method: 'INVITE', uri: 'sip:1@x', user: 'u', password: 'p' });
  const h = (t) => createHash('md5').update(t).digest('hex');
  assert.ok(md5.value.includes(`response="${h(`${h('u:r:p')}:n:${h('INVITE:sip:1@x')}`)}"`));
  assert.ok(!/qop=/.test(md5.value));
  assert.equal(authorize({ challenges: ['Basic realm="x"'], method: 'INVITE', uri: 'sip:x', user: 'u', password: 'p' }), null);
});

test('a registered phone on the trunk\'s host is still that phone (its own flow wins)', async () => {
  const s = await setup({ register: false });
  const HOST_PHONE = { address: PBX.address, port: 40000 };
  s.m.registrar.handleRegister(parseMessage([`REGISTER sip:${LAN} SIP/2.0`, `Via: SIP/2.0/UDP ${HOST_PHONE.address}:${HOST_PHONE.port};branch=z9hG4bKr9`, `From: <sip:200@${LAN}>;tag=r`, `To: <sip:200@${LAN}>`,
    'Call-ID: r9', 'CSeq: 1 REGISTER', `Contact: <sip:200@${HOST_PHONE.address}:${HOST_PHONE.port}>`, 'Expires: 600', 'Content-Length: 0', '', ''].join('\r\n')), { ...HOST_PHONE, via: 'lan' });
  const body = ['v=0', `o=x 1 1 IN IP4 ${PBX.address}`, 's=-', `c=IN IP4 ${PBX.address}`, 't=0 0', 'm=audio 4000 RTP/AVP 0', 'a=rtpmap:0 PCMU/8000', ''].join('\r\n');
  await s.rx([`INVITE sip:9123@${LAN} SIP/2.0`, `Via: SIP/2.0/UDP ${HOST_PHONE.address}:${HOST_PHONE.port};branch=z9hG4bKi9;rport`, `From: <sip:200@${LAN}>;tag=so`, `To: <sip:9123@${LAN}>`,
    'Call-ID: host-1', 'CSeq: 1 INVITE', `Contact: <sip:200@${HOST_PHONE.address}:${HOST_PHONE.port}>`, 'Content-Type: application/sdp', `Content-Length: ${Buffer.byteLength(body)}`, '', body].join('\r\n'), HOST_PHONE);
  assert.deepEqual(s.emitted.filter(([n]) => n === 'out.trunk').length, 1); // the outside phone's dial plan, not the trunk's
  assert.equal(s.m.phoneState('outside').incoming, true);
  assert.equal(s.m.phoneState('pbx').incoming, false);
  s.m.stop();
});


// ---------------------------------------------------------------- trunks are paths (no channel)

const sdpOf = (a, p) => ['v=0', `o=x 1 1 IN IP4 ${a}`, 's=-', `c=IN IP4 ${a}`, 't=0 0', `m=audio ${p} RTP/AVP 0 101`, 'a=rtpmap:0 PCMU/8000', 'a=rtpmap:101 telephone-event/8000', ''].join('\r\n');
function registerPhone(s, user, at) {
  s.m.registrar.handleRegister(parseMessage([`REGISTER sip:${LAN} SIP/2.0`, `Via: SIP/2.0/UDP ${at.address}:${at.port};branch=z9hG4bKreg${user}`, `From: <sip:${user}@${LAN}>;tag=r`, `To: <sip:${user}@${LAN}>`,
    `Call-ID: reg-${user}`, 'CSeq: 1 REGISTER', `Contact: <sip:${user}@${at.address}:${at.port}>`, 'Expires: 600', 'Content-Length: 0', '', ''].join('\r\n')), { ...at, via: 'lan' });
}
const trunkInvite = (n, did = `555000${n}`) => {
  const body = sdpOf(PBX.address, 30000 + n * 2);
  return [`INVITE sip:${did}@${LAN}:5060 SIP/2.0`, `Via: SIP/2.0/UDP ${PBX.address}:5060;branch=z9hG4bKin${n}`, `From: "World" <sip:+1555000${n}@pbx.example>;tag=f${n}`,
    `To: <sip:${did}@pbx.example>`, `Call-ID: in-${n}`, 'CSeq: 1 INVITE', `Contact: <sip:+1555000${n}@${PBX.address}:5060>`, 'Content-Type: application/sdp', `Content-Length: ${Buffer.byteLength(body)}`, '', body].join('\r\n');
};

test('inbound: a call from the trunk rings trunk.inbound through the bridge (no effect list); its DID still fires a matching cause; answer → joined; the provider hangs up → both end', async () => {
  const s = await setup({ register: false, inbound: 'outside' });
  registerPhone(s, '200', SOFT);
  await s.rx(trunkInvite(1, '5551234'));
  const statuses = s.sock.sent.filter((x) => x.address === PBX.address).map((x) => x.text.split('\r\n')[0]);
  assert.ok(!statuses.some((l) => / 40[13] /.test(l)), 'never challenged');
  assert.ok(statuses.some((l) => l === 'SIP/2.0 180 Ringing'), 'the provider hears ringing');
  assert.deepEqual(s.emitted.filter(([n]) => n === 'trunk.in'), [['trunk.in', 'sip:5551234']]);
  const toSoft = s.sock.sent.filter((x) => x.address === SOFT.address).map((x) => parseMessage(x.text));
  const ring = toSoft.find((x) => x.method === 'INVITE');
  assert.equal(ring.uri, `sip:200@${SOFT.address}:${SOFT.port}`);
  assert.match(header(ring, 'from'), /^"World" /);
  const body = sdpOf(SOFT.address, 4000);
  const answer = ['SIP/2.0 200 OK', `Via: ${header(ring, 'via')}`, `From: ${header(ring, 'from')}`, `To: ${header(ring, 'to')};tag=soft`, `Call-ID: ${header(ring, 'call-id')}`,
    `CSeq: ${header(ring, 'cseq')}`, `Contact: <sip:200@${SOFT.address}:${SOFT.port}>`, 'Content-Type: application/sdp', `Content-Length: ${Buffer.byteLength(body)}`, '', body].join('\r\n');
  await s.rx(answer, SOFT);
  const okRaw = s.sock.sent.find((x) => x.address === PBX.address && x.text.startsWith('SIP/2.0 200 OK') && x.text.includes('Call-ID: in-1'));
  assert.ok(okRaw, 'the provider is answered');
  assert.equal(s.rtps[0].peer, s.rtps[1]);
  const ok = parseMessage(okRaw.text);
  await s.rx([`BYE sip:tardis@${LAN}:5060 SIP/2.0`, `Via: SIP/2.0/UDP ${PBX.address}:5060;branch=z9hG4bKbye1`, `From: ${header(ok, 'from')}`, `To: ${header(ok, 'to')}`, 'Call-ID: in-1', 'CSeq: 2 BYE', 'Content-Length: 0', '', ''].join('\r\n'));
  assert.ok(s.sock.sent.some((x) => x.address === SOFT.address && x.text.startsWith('BYE ')), 'the phone gets its BYE');
  assert.equal(s.m.calls.size, 0);
  s.m.stop();
});

test('inbound: no trunk.inbound phone → 480; the phone busy → 486 to the provider', async () => {
  const none = await setup({ register: false });
  await none.rx(trunkInvite(1));
  assert.ok(none.sock.sent.some((x) => x.text.startsWith('SIP/2.0 480') && x.text.includes('Call-ID: in-1')));
  none.m.stop();
  const s = await setup({ register: false, inbound: 'outside' });
  registerPhone(s, '200', SOFT);
  s.m.dial(null, { priority: 5 }, 'outside'); // the phone already has a call
  await tick();
  await s.rx(trunkInvite(2));
  await tick();
  assert.ok(s.sock.sent.some((x) => x.address === PBX.address && x.text.startsWith('SIP/2.0 486') && x.text.includes('Call-ID: in-2')));
  s.m.stop();
});

test('outbound: two phones out through one trunk at once (channels = 2); channels = 1 → the second is busy', async () => {
  for (const [channels, want] of [[2, ['sip:1@pbx.example', 'sip:2@pbx.example']], [1, ['sip:1@pbx.example']]]) {
    const s = await setup({ register: false, channels });
    const LABP = { address: '10.10.42.43', port: 5062 };
    registerPhone(s, '200', SOFT);
    registerPhone(s, '300', LABP);
    const call = async (user, at, n) => {
      const body = sdpOf(at.address, 4000 + n * 2);
      await s.rx([`INVITE sip:9${n}@${LAN} SIP/2.0`, `Via: SIP/2.0/UDP ${at.address}:${at.port};branch=z9hG4bKo${n};rport`, `From: <sip:${user}@${LAN}>;tag=t${n}`, `To: <sip:9${n}@${LAN}>`,
        `Call-ID: o-${n}`, 'CSeq: 1 INVITE', `Contact: <sip:${user}@${at.address}:${at.port}>`, 'Content-Type: application/sdp', `Content-Length: ${Buffer.byteLength(body)}`, '', body].join('\r\n'), at);
    };
    await call('200', SOFT, 1);
    await call('300', LABP, 2);
    s.m.bridge({ priority: 5 }, 'outside', 'pbx', { strip: 1 });
    const second = s.m.bridge({ priority: 5 }, 'lab', 'pbx', { strip: 1 });
    await tick();
    assert.deepEqual(s.toPbx().filter((x) => x.method === 'INVITE').map((x) => x.uri).sort(), want, `channels = ${channels}`);
    if (channels === 1) assert.equal((await second.done).reason, 'busy');
    s.m.stop();
  }
});
test('SIP_BRIDGE trunk=<name> parses (and SIP_BRIDGE <phone>); a trunk is no channel or input; bad references are load errors', async () => {
  const { parseScript } = await import('../src/core/scriptParser.js');
  const { registerBuiltinSteps } = await import('../src/plugins/steps.js');
  registerBuiltinSteps();
  const r = parseScript('SIP_BRIDGE trunk=pbx strip=1 prefix=0044', 'phone');
  assert.deepEqual(r.errors, []);
  assert.deepEqual([r.steps[0].target, r.steps[0].trunk, r.steps[0].strip, r.steps[0].prefix], ['pbx', true, 1, '0044']);
  assert.deepEqual(r.refs.trunks.map((t) => t.name), ['pbx']);
  assert.equal(parseScript('SIP_BRIDGE trunk=pbx number=+15551234', 'phone').steps[0].number, '+15551234');
  assert.equal(parseScript('SIP_BRIDGE tardis', 'phone').steps[0].trunk, false);
  assert.match(parseScript('SIP_BRIDGE tardis strip=1', 'phone').errors[0].message, /expected SIP_BRIDGE <phone> or SIP_BRIDGE trunk=/);
  assert.match(parseScript('SIP_BRIDGE trunk=pbx dial=3', 'phone').errors[0].message, /unknown option 'dial=3'/);

  const { loadConfig } = await import('../src/core/configLoader.js');
  const { mkdtemp, cp, readFile, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = (await import('node:path')).default;
  const { fileURLToPath } = await import('node:url');
  const dir = await mkdtemp(path.join(tmpdir(), 'trunk-'));
  await cp(path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'config'), dir, { recursive: true });
  const plugins = path.join(dir, 'plugins.ini');
  const map = path.join(dir, 'mappings.ini');
  const base = await readFile(plugins, 'utf8');
  const mapBase = await readFile(map, 'utf8');
  const sip = (extra) => base.replace(/\[plugin\.sip\]\r?\nenabled\s*=\s*false/, `[plugin.sip]\nenabled = true\ntrunk.pbx.host = 10.10.42.99\ntrunk.pbx.user = tardis\n${extra}`);
  const list = (script) => `\n[effectlist.out]\npriority = 5\n[subeffect]\nchannel = phone\nscript = ${script}\nterminate = UNTIL channel.self | RELEASE 0\n[end.effectlist.out]\n`
    + '\n[cause.fromPbx]\ntype = sip_phone\nphone = pbx\ndialPatterns.0.pattern = ^555\\d+$\ndialPatterns.0.emitCause = pbx.in\n';
  await writeFile(plugins, sip('trunk.pbx.inbound = phone'));
  await writeFile(map, mapBase + list('SIP_BRIDGE trunk=pbx strip=1'));
  const c = await loadConfig(dir, { secretsFile: null });
  assert.deepEqual([c.channels.pbx, c.inputs['sip.pbx']], [undefined, undefined]);
  const errOf = async () => (await loadConfig(dir, { secretsFile: null }).then(() => null, (e) => e)).errors.map((e) => e.message).join(' | ');
  await writeFile(map, mapBase + list('SIP_BRIDGE trunk=pbz'));
  assert.match(await errOf(), /unknown trunk \(\[plugin.sip\] trunk.<name>\) 'pbz' — did you mean 'pbx'\?/);
  await writeFile(map, mapBase + list('SIP_BRIDGE trunk=pbx'));
  await writeFile(plugins, sip('trunk.pbx.inbound = nobody'));
  assert.match(await errOf(), /trunk\.pbx\.inbound: 'nobody' is not a phone/);
  await writeFile(plugins, sip('trunk.pbx.listen = wifi'));
  assert.match(await errOf(), /trunk\.pbx\.listen: no listener 'wifi'/);
});
