// Phone-to-phone bridge (phase C, decisions.md 2026-11-18): the RTP relay (rtp.js bridge) and
// SipManager.bridge (SIP_BRIDGE).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parseMessage, header } from '../src/sip/message.js';
import { SipManager } from '../src/sip/sipManager.js';
import { RtpSession, bridge, parseRtp, rtpHeader, RELAY_PREFILL_MS } from '../src/sip/rtp.js';
import { createLogger } from '../src/lib/logger.js';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });

function fakeSocket() {
  const s = new EventEmitter();
  s.sent = [];
  s.bind = (port, address, cb) => { s.bound = [port, address]; cb(); };
  s.send = (buf, port, address) => s.sent.push({ text: buf.toString(), buf, port, address });
  s.close = () => { s.closed = true; };
  return s;
}

function fakeClock() {
  let now = 0;
  let id = 0;
  const pending = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const t = { id: ++id, at: now + ms, fn }; pending.set(t.id, t); return t; },
    clearTimeout: (t) => t && pending.delete(t.id),
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...pending.values()].sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!next || next.at > end) break;
        pending.delete(next.id);
        now = Math.max(now, next.at);
        next.fn();
      }
      now = end;
    },
  };
}

// ---------------------------------------------------------------- the relay

async function twoSessions() {
  const clock = fakeClock();
  const socks = [];
  const mk = () => new RtpSession({ bindAddress: '127.0.0.1', portMin: 20000, portMax: 20010, logger, clock,
    createSocket: () => { const s = fakeSocket(); socks.push(s); return s; } });
  const a = mk();
  const b = mk();
  await a.bind();
  await b.bind();
  a.start({ address: '192.168.10.24', port: 5004, telephoneEvent: 101 });
  b.start({ address: '10.10.42.42', port: 7078, telephoneEvent: 96 });
  return { a, b, clock, sa: socks[0], sb: socks[1] };
}
const pcmu = (seq, byte) => Buffer.concat([rtpHeader({ seq, ts: seq * 160, ssrc: 7 }), Buffer.alloc(160, byte)]);
const sentPayloads = (sock) => sock.sent.map((x) => parseRtp(x.buf)).filter(Boolean);

test('relay: audio received on one leg goes out on the other after the prefill, with that leg\'s own SSRC / sequence', async () => {
  const { a, b, clock, sb } = await twoSessions();
  bridge(a, b);
  const before = sentPayloads(sb).length;
  for (let i = 0; i < 4; i++) a.receive(pcmu(i, 0x11 + i), { address: '192.168.10.24', port: 5004 });
  clock.advance(100);
  const out = sentPayloads(sb).slice(before);
  const audio = out.filter((p) => p.payload[0] !== 0xff);
  assert.ok(audio.length >= 3, `relayed packets: ${audio.length}`);
  assert.deepEqual(audio.slice(0, 3).map((p) => p.payload[0]), [0x11, 0x12, 0x13]); // in order
  assert.ok(out.every((p) => p.ssrc === b.ssrc && p.pt === 0));
  for (let i = 1; i < out.length; i++) assert.equal(out[i].seq, (out[i - 1].seq + 1) & 0xffff); // continuous
  assert.ok(RELAY_PREFILL_MS >= 20);
});

test('relay: a telephone-event is re-sent on the other leg with its PT; one timestamp per event', async () => {
  const { a, b, sb } = await twoSessions();
  bridge(a, b);
  const ev = (seq, end) => Buffer.concat([rtpHeader({ pt: 101, seq, ts: 5000, ssrc: 7, marker: seq === 1 }), Buffer.from([5, end ? 0x80 : 0, 0, 160])]);
  a.receive(ev(1, false), { address: '192.168.10.24', port: 5004 });
  a.receive(ev(2, true), { address: '192.168.10.24', port: 5004 });
  const events = sentPayloads(sb).filter((p) => p.pt === 96);
  assert.equal(events.length, 2);
  assert.equal(events[0].ts, events[1].ts);
  assert.equal(events[0].marker, true);
  assert.equal(events[0].payload[0], 5);
});

test('relay: closing one leg unlinks the other (it goes back to silence)', async () => {
  const { a, b } = await twoSessions();
  bridge(a, b);
  a.close();
  assert.equal(b.peer, null);
  assert.equal(b.relay, null);
  b.close();
});

// ---------------------------------------------------------------- SipManager.bridge

const LAN = '10.10.42.53';
const SOFT = { address: '10.10.42.42', port: 53630 };
const HT = { address: '192.168.10.24', port: 5060 };
const SDP = (addr, port) => ['v=0', `o=x 1 1 IN IP4 ${addr}`, 's=-', `c=IN IP4 ${addr}`, 't=0 0', `m=audio ${port} RTP/AVP 0 101`,
  'a=rtpmap:0 PCMU/8000', 'a=rtpmap:101 telephone-event/8000', ''].join('\r\n');
const fakeRtp = (o) => {
  const r = { port: 10000 + Math.floor(Math.random() * 50) * 2, bindAddress: o.bindAddress, log: logger, stats: {}, closed: false,
    bind: async () => r.port, start(remote) { r.started = remote; }, play: () => ({ done: new Promise(() => {}), stop() {} }) };
  r.close = () => { r.closed = true; if (r.peer) { r.peer.peer = null; r.peer.relay = null; } r.peer = null; };
  return r;
};

async function setup() {
  const socks = { ata: fakeSocket(), lan: fakeSocket() };
  const rtps = [];
  const emitted = [];
  const m = new SipManager({
    sip: { bindAddress: '192.168.10.10', port: 5060, lanBindAddress: LAN, lanPort: 5060, realm: 'tardis', expirySec: 3600, minExpirySec: 60,
      rtpPortMin: 10000, rtpPortMax: 10100, answerTimeoutSec: 15, ringTimeoutSec: 60,
      phone: [{ key: 'tardis', aor: 'doctorwho@tardis.org', alias: '100' }, { key: 'outside', aor: `200@${LAN}` }] },
    logger, cm: { emit: (n, i) => emitted.push([n, i.section ?? i.source]) }, createSocket: (name) => socks[name],
    createRtp: (o) => { const r = fakeRtp(o); rtps.push(r); return r; },
    phones: [{ name: 'outsideDial', phone: 'outside', dialPatterns: [{ pattern: '^100$', emitCause: 'call.tardis' }] }],
  });
  await m.start();
  const rx = async (sock, text, from) => {
    socks[sock].emit('message', Buffer.from(text), from);
    await new Promise((r) => setImmediate(r));
  };
  const sent = (sock, pred) => socks[sock].sent.map((x) => parseMessage(x.text)).filter(pred);
  // both phones registered: the HT801 on the ATA socket; MicroSIP on the LAN (password checked elsewhere)
  m.registrar.handleRegister(parseMessage(reg('doctorwho', 'tardis.org', HT)), { ...HT, via: 'ata' });
  m.registrar.handleRegister(parseMessage(reg('200', LAN, SOFT)), { ...SOFT, via: 'lan' });
  return { m, socks, rtps, emitted, rx, sent };
}
const reg = (user, dom, at) => [`REGISTER sip:${dom} SIP/2.0`, `Via: SIP/2.0/UDP ${at.address}:${at.port};branch=z9hG4bKreg${user}`,
  `From: <sip:${user}@${dom}>;tag=r`, `To: <sip:${user}@${dom}>`, `Call-ID: reg-${user}`, 'CSeq: 1 REGISTER',
  `Contact: <sip:${user}@${at.address}:${at.port}>`, 'Expires: 600', 'Content-Length: 0', '', ''].join('\r\n');
const softInvite = (body = SDP(SOFT.address, 4000)) => [`INVITE sip:100@${LAN} SIP/2.0`, `Via: SIP/2.0/UDP ${SOFT.address}:${SOFT.port};branch=z9hG4bKsoft1;rport`,
  `From: "Outside" <sip:200@${LAN}>;tag=so`, `To: <sip:100@${LAN}>`, 'Call-ID: soft-1', 'CSeq: 1 INVITE',
  `Contact: <sip:200@${SOFT.address}:${SOFT.port}>`, 'Content-Type: application/sdp', `Content-Length: ${Buffer.byteLength(body)}`, '', body].join('\r\n');
function reply(req, status, { sdp = '' } = {}) {
  const lines = [`SIP/2.0 ${status} X`, `Via: ${header(req, 'via')}`, `From: ${header(req, 'from')}`,
    `To: ${header(req, 'to')}${status > 100 ? ';tag=ht1' : ''}`, `Call-ID: ${header(req, 'call-id')}`, `CSeq: ${header(req, 'cseq')}`];
  if (status >= 200 && status < 300) lines.push(`Contact: <sip:doctorwho@${HT.address}:5060>`);
  if (sdp) lines.push('Content-Type: application/sdp');
  lines.push(`Content-Length: ${Buffer.byteLength(sdp)}`, '', sdp);
  return lines.join('\r\n');
}
const tick = () => new Promise((r) => setImmediate(r));

/** MicroSIP dials 100 (registered flow: no challenge); the run on channel outside bridges to tardis. */
async function softCallsTardis(s) {
  await s.rx('lan', softInvite(), SOFT);
  assert.deepEqual(s.emitted.filter(([n]) => !n.startsWith('sip.')), [['call.tardis', 'outsideDial']]);
  const run = { priority: 5, channel: 'outside', state: 'running' };
  const h = s.m.bridge(run, 'outside', 'tardis');
  await tick();
  const [inv] = s.sent('ata', (x) => x.method === 'INVITE');
  return { run, h, inv };
}

test('bridge: the caller hears ringing; the tardis phone rings with the caller\'s identity; on answer both calls are joined', async () => {
  const s = await setup();
  const { h, inv } = await softCallsTardis(s);
  assert.ok(s.sent('lan', (x) => x.status === 180).length >= 1, 'caller got 180 Ringing');
  assert.equal(inv.uri, `sip:doctorwho@${HT.address}:5060`);
  assert.match(header(inv, 'from'), /^"Outside" <sip:200@192\.168\.10\.10>;tag=/);
  assert.match(inv.body, /c=IN IP4 192\.168\.10\.10/); // the ATA leg's own address
  assert.equal(s.m.phoneState('tardis').calling, true);
  await s.rx('ata', reply(inv, 180), HT);
  await s.rx('ata', reply(inv, 200, { sdp: SDP(HT.address, 5004) }), HT);
  const ok = s.sent('lan', (x) => x.status === 200 && /INVITE/.test(header(x, 'cseq')));
  assert.equal(ok.length, 1, 'caller answered');
  assert.match(ok[0].body, new RegExp(`c=IN IP4 ${LAN}`));
  const [callerRtp, tardisRtp] = s.rtps;
  assert.equal(callerRtp.peer, tardisRtp);
  assert.equal(tardisRtp.peer, callerRtp);
  assert.deepEqual([s.m.phoneState('outside').inCall, s.m.phoneState('tardis').inCall], [true, true]);
  // the tardis phone hangs up: the caller gets a BYE, the bridge ends
  const [ack] = s.sent('ata', (x) => x.method === 'ACK');
  await s.rx('ata', ['BYE sip:tardis@192.168.10.10:5060 SIP/2.0', `Via: SIP/2.0/UDP ${HT.address}:5060;branch=z9hG4bKbye1`,
    `From: ${header(ack, 'to')}`, `To: ${header(ack, 'from')}`, `Call-ID: ${header(ack, 'call-id')}`, 'CSeq: 5 BYE', 'Content-Length: 0', '', ''].join('\r\n'), HT);
  assert.equal(s.sent('lan', (x) => x.method === 'BYE').length, 1);
  assert.deepEqual(await h.done, { reason: 'bridgeEnded' });
  assert.equal(s.m.calls.size, 0);
  s.m.stop();
});

test('bridge: the caller hangs up while the tardis phone rings → CANCEL; after answer → BYE', async () => {
  const s = await setup();
  const { h, inv } = await softCallsTardis(s);
  await s.rx('ata', reply(inv, 180), HT); // a provisional first: CANCEL is allowed (RFC 3261 §9.1)
  await s.rx('lan', [`CANCEL sip:100@${LAN} SIP/2.0`, `Via: SIP/2.0/UDP ${SOFT.address}:${SOFT.port};branch=z9hG4bKsoft1;rport`,
    `From: "Outside" <sip:200@${LAN}>;tag=so`, `To: <sip:100@${LAN}>`, 'Call-ID: soft-1', 'CSeq: 1 CANCEL', 'Content-Length: 0', '', ''].join('\r\n'), SOFT);
  assert.equal(s.sent('ata', (x) => x.method === 'CANCEL').length, 1);
  assert.equal(s.sent('lan', (x) => x.status === 487).length, 1);
  assert.deepEqual(await h.done, { reason: 'bridgeEnded' });
  s.m.stop();
});

test('bridge: target busy → busy outcome, the caller gets 486 when the sub-effect lets go; never barges in', async () => {
  const s = await setup();
  const holder = { priority: 9, channel: 'tardis', state: 'running' };
  assert.deepEqual(s.m.dial(null, holder, 'tardis'), { status: 'calling' }); // the tardis phone already has a call
  await s.rx('lan', softInvite(), SOFT);
  const run = { priority: 1, channel: 'outside', state: 'running' }; // higher priority: still no barge-in
  const h = s.m.bridge(run, 'outside', 'tardis');
  assert.deepEqual(await h.done, { reason: 'busy' });
  s.m.release(Object.assign(run, { state: 'ended' }));
  assert.equal(s.sent('lan', (x) => x.status === 486).length, 1);
  s.m.stop();
});

test('bridge: no call on this phone, unknown or same target → noCall / failed', async () => {
  const s = await setup();
  assert.deepEqual(await s.m.bridge({}, 'outside', 'tardis').done, { reason: 'noCall' });
  await s.rx('lan', softInvite(), SOFT);
  assert.deepEqual(await s.m.bridge({}, 'outside', 'nope').done, { reason: 'failed' });
  assert.deepEqual(await s.m.bridge({}, 'outside', 'outside').done, { reason: 'failed' });
  s.m.stop();
});

test('watch (IVR): while watched, the call\'s digits go to the watcher, not the dtmfPatterns; a takeover or hang-up ends it', async () => {
  const s = await setup();
  await s.rx('lan', softInvite(), SOFT);
  const run = { priority: 5, channel: 'outside' };
  assert.equal(s.m.answer(run, 'outside'), true);
  const got = [];
  const ends = [];
  const unwatch = s.m.watch(run, 'outside', { onDigit: (d) => got.push(d), onEnd: (r) => ends.push(r) });
  assert.equal(typeof unwatch, 'function');
  const rtp = s.rtps[0];
  rtp.started.onDigit('5');
  rtp.started.onDigit('#');
  assert.deepEqual(got, ['5', '#']);
  s.m.play({ path: 'x.wav' }, {}, { priority: 1 }, 'outside'); // another list plays into the call: it takes it over
  assert.deepEqual(ends, ['callTaken']);
  rtp.started.onDigit('7');
  assert.deepEqual(got, ['5', '#']); // no longer routed to the menu
  assert.equal(s.m.watch(run, 'tardis', { onDigit() {}, onEnd() {} }), null); // no call there
  const ends2 = [];
  s.m.watch(run, 'outside', { onDigit() {}, onEnd: (r) => ends2.push(r) });
  s.m.hangup(null, 'test', 'outside');
  assert.deepEqual(ends2, ['callEnded']);
  s.m.stop();
});
