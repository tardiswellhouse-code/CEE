import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parseMessage, header } from '../src/sip/message.js';
import { SipManager } from '../src/sip/sipManager.js';
import { parseSdp, offersPcmu, buildAnswer } from '../src/sip/sdp.js';
import { RtpSession, rtpHeader, PTIME_MS, MAX_BURST } from '../src/sip/rtp.js';
import { createLogger } from '../src/lib/logger.js';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });
const HT = { address: '192.168.10.24', port: 5060 };

/** Manual timers + clock. */
function fakeTimers() {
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
        now = Math.max(now, next.at); // an overdue timer fires late, at the current time
        next.fn();
      }
      now = end;
    },
    /** Move the clock without running timers (a stalled event loop). */
    jump(ms) { now += ms; },
  };
}

function fakeSocket() {
  const s = new EventEmitter();
  s.sent = [];
  s.bind = (port, address, cb) => { s.bound = [port, address]; cb(); };
  s.send = (buf, port, address) => s.sent.push({ text: buf.toString(), buf, port, address });
  s.close = () => { s.closed = true; };
  return s;
}

function fakeRtp() {
  const r = { port: 10000, started: null, closed: false, plays: [], stats: { sent: 0 } };
  r.bind = async () => 10000;
  r.start = (remote) => { r.started = remote; };
  r.play = (step, label, { replacedReason = 'stopped' } = {}) => {
    r.plays.at(-1)?.finish(replacedReason); // like RtpSession: a new play replaces the current one
    let resolve;
    const p = { step, done: new Promise((res) => (resolve = res)), stopped: false };
    p.finish = (reason) => resolve({ reason });
    p.stop = () => { p.stopped = true; resolve({ reason: 'stopped' }); };
    r.plays.push(p);
    return p;
  };
  r.close = () => {
    r.closed = true;
    for (const p of r.plays) p.finish('callEnded');
  };
  return r;
}

const SDP = [
  'v=0', 'o=doctorwho 8000 8000 IN IP4 192.168.10.24', 's=SIP Call', 'c=IN IP4 192.168.10.24', 't=0 0',
  'm=audio 5004 RTP/AVP 0 8 18 101', 'a=sendrecv', 'a=rtpmap:0 PCMU/8000', 'a=rtpmap:8 PCMA/8000', 'a=rtpmap:18 G729/8000',
  'a=fmtp:18 annexb=no', 'a=ptime:20', 'a=rtpmap:101 telephone-event/8000', 'a=fmtp:101 0-15', '',
].join('\r\n');

/** An INVITE shaped like the HT801's hotline call. */
function invite({ digits = '0', branch = 'z9hG4bKinv1', callId = 'call-1@192.168.10.24', sdp = SDP, cseq = 20, toTag } = {}) {
  return [
    `INVITE sip:${digits}@192.168.10.10 SIP/2.0`,
    `Via: SIP/2.0/UDP 192.168.10.24:5060;branch=${branch};rport`,
    'From: "Well House TARDIS" <sip:doctorwho@tardis.org>;tag=ht801tag',
    `To: <sip:${digits}@192.168.10.10>${toTag ? `;tag=${toTag}` : ''}`,
    `Call-ID: ${callId}`,
    `CSeq: ${cseq} INVITE`,
    'Contact: <sip:doctorwho@192.168.10.24:5060>',
    'Max-Forwards: 70',
    'User-Agent: Grandstream HT801 1.0.65.3',
    'Content-Type: application/sdp',
    `Content-Length: ${Buffer.byteLength(sdp)}`,
    '',
    sdp,
  ].join('\r\n');
}

function inDialog(method, { localTag, branch = `z9hG4bK${method}`, cseq = 21, callId = 'call-1@192.168.10.24' }) {
  return [
    `${method} sip:tardis@192.168.10.10:5060 SIP/2.0`,
    `Via: SIP/2.0/UDP 192.168.10.24:5060;branch=${branch};rport`,
    'From: "Well House TARDIS" <sip:doctorwho@tardis.org>;tag=ht801tag',
    `To: <sip:0@192.168.10.10>;tag=${localTag}`,
    `Call-ID: ${callId}`,
    `CSeq: ${method === 'ACK' ? 20 : cseq} ${method}`,
    'Max-Forwards: 70',
    'Content-Length: 0',
    '', '',
  ].join('\r\n');
}

async function setup({ phones, lines } = {}) {
  const sock = fakeSocket();
  const timers = fakeTimers();
  const rtps = [];
  const emitted = [];
  const cm = { emit: (n, info) => emitted.push([n, info.source, info.section]) };
  const m = new SipManager({
    sip: { bindAddress: '192.168.10.10', port: 5060, user: 'doctorwho', expirySec: 3600, minExpirySec: 60, rtpPortMin: 10000, rtpPortMax: 10100, answerTimeoutSec: 15,
      ...(lines ? { phone: lines } : {}) },
    logger, cm, timers, createSocket: () => sock,
    createRtp: () => { const r = fakeRtp(); rtps.push(r); return r; },
    phones: phones ?? [{ name: 'phone', dialPatterns: [{ pattern: '^0$', emitCause: 'phone.menu' }, { pattern: '^1$', emitCause: 'phone.demat' }] }],
  });
  await m.start();
  const rx = async (text, from = HT) => {
    sock.emit('message', Buffer.from(text), from);
    await new Promise((r) => setImmediate(r)); // let the RTP bind resolve
  };
  const statuses = () => sock.sent.map((s) => s.text.split('\r\n')[0]);
  const last = () => parseMessage(sock.sent.at(-1).text);
  return { m, sock, timers, rtps, emitted, rx, statuses, last };
}

const localTagOf = (sent) => /\r\nTo: [^\r]*;tag=([0-9a-f]+)/.exec(sent.text)[1];

// ---------------------------------------------------------------- SDP

test('SDP: parse the HT801 offer, PCMU check, answer with telephone-event echoed', () => {
  const o = parseSdp(SDP);
  assert.deepEqual([o.address, o.port, o.payloads, o.telephoneEvent, o.direction], ['192.168.10.24', 5004, [0, 8, 18, 101], 101, 'sendrecv']);
  assert.equal(offersPcmu(o), true);
  assert.equal(offersPcmu(parseSdp(SDP.replace('RTP/AVP 0 8 18 101', 'RTP/AVP 8 18'))), false);
  const a = buildAnswer({ address: '192.168.10.10', port: 10000, sessionId: 42, telephoneEvent: 101 });
  assert.match(a, /\r\nm=audio 10000 RTP\/AVP 0 101\r\n/);
  assert.match(a, /\r\nc=IN IP4 192\.168\.10\.10\r\n/);
  assert.match(a, /a=rtpmap:101 telephone-event\/8000\r\na=fmtp:101 0-15/);
  assert.doesNotMatch(buildAnswer({ address: 'x', port: 1, sessionId: 1 }), /telephone-event/);
});

// ---------------------------------------------------------------- calls

test('INVITE → 100, digits matched → cause; SIP_ANSWER → 200 + SDP, retransmitted until ACK, RTP started', async () => {
  const { m, sock, timers, rtps, emitted, rx, statuses } = await setup();
  await rx(invite({ digits: '0' }));
  assert.deepEqual(statuses(), ['SIP/2.0 100 Trying']);
  assert.deepEqual(emitted, [['phone.menu', 'sip:0', 'phone']]);

  const owner = {};
  assert.equal(m.answer(owner), true);
  const ok = parseMessage(sock.sent[1].text);
  assert.equal(ok.status, 200);
  assert.match(header(ok, 'to'), /;tag=[0-9a-f]{8}$/);
  assert.equal(header(ok, 'contact'), '<sip:cee@192.168.10.10:5060>');
  assert.equal(header(ok, 'content-type'), 'application/sdp');
  assert.match(ok.body, /m=audio 10000 RTP\/AVP 0 101/);
  assert.deepEqual([rtps[0].started.address, rtps[0].started.port, rtps[0].started.telephoneEvent], ['192.168.10.24', 5004, 101]);

  timers.advance(500); // T1: 2xx retransmitted
  timers.advance(1000); // 2·T1
  assert.equal(statuses().filter((s) => s === 'SIP/2.0 200 OK').length, 3);
  await rx(inDialog('ACK', { localTag: localTagOf(sock.sent[1]), branch: 'z9hG4bKack' }));
  timers.advance(10000);
  assert.equal(statuses().filter((s) => s === 'SIP/2.0 200 OK').length, 3); // stopped by the ACK
  assert.equal(m.answer(owner), true); // answering an answered call = (re)taking it: no new 200
  m.stop();
});

test('PLAY streams into the call; phone hangs up → 200, PLAY ends, owner told; HANGUP afterwards is a no-op', async () => {
  const { m, sock, rtps, rx, statuses } = await setup();
  await rx(invite());
  let hungUp = 0;
  const owner = { remoteHangup: () => hungUp++ };
  m.answer(owner);
  const tag = localTagOf(sock.sent[1]);
  await rx(inDialog('ACK', { localTag: tag, branch: 'z9hG4bKack' }));
  const play = m.play({ path: 'x.wav', isDir: false, range: null });
  await rx(inDialog('BYE', { localTag: tag }));
  assert.equal(statuses().at(-1), 'SIP/2.0 200 OK');
  assert.deepEqual(await play.done, { reason: 'callEnded' });
  assert.equal(hungUp, 1);
  assert.equal(rtps[0].closed, true);
  assert.equal(m.hangup(), false);
  assert.deepEqual(await m.play({ path: 'x.wav' }).done, { reason: 'noCall' });
  m.stop();
});

test('local HANGUP sends a correct in-dialog BYE (RFC 3261 §15.1.1), retransmitted until its 200', async () => {
  const { m, sock, timers, rtps, rx } = await setup();
  await rx(invite());
  const owner = {};
  m.answer(owner);
  const tag = localTagOf(sock.sent[1]);
  await rx(inDialog('ACK', { localTag: tag, branch: 'z9hG4bKack' }));
  m.release({}); // a different run ending: nothing happens
  assert.equal(rtps[0].closed, false);
  m.release(owner); // the answering run ended → BYE
  const byeSent = sock.sent.at(-1);
  const bye = parseMessage(byeSent.text);
  assert.equal(bye.method, 'BYE');
  assert.equal(bye.uri, 'sip:doctorwho@192.168.10.24:5060'); // the INVITE's Contact
  assert.deepEqual([byeSent.address, byeSent.port], ['192.168.10.24', 5060]);
  assert.equal(header(bye, 'from'), `<sip:0@192.168.10.10>;tag=${tag}`);
  assert.equal(header(bye, 'to'), '<sip:doctorwho@tardis.org>;tag=ht801tag');
  assert.equal(header(bye, 'call-id'), 'call-1@192.168.10.24');
  assert.equal(header(bye, 'cseq'), '2 BYE');
  assert.match(header(bye, 'via'), /^SIP\/2\.0\/UDP 192\.168\.10\.10:5060;branch=z9hG4bK[0-9a-f]{16};rport$/);
  assert.equal(rtps[0].closed, true);

  timers.advance(500);
  assert.equal(parseMessage(sock.sent.at(-1).text).method, 'BYE'); // Timer E retransmission
  const n = sock.sent.length;
  const ok = ['SIP/2.0 200 OK', `Via: ${header(bye, 'via')}`, `From: ${header(bye, 'from')}`, `To: ${header(bye, 'to')}`,
    `Call-ID: ${header(bye, 'call-id')}`, 'CSeq: 2 BYE', 'Content-Length: 0', '', ''].join('\r\n');
  await rx(ok);
  timers.advance(10000);
  assert.equal(sock.sent.length, n); // no more retransmissions
  m.stop();
});

test('CANCEL before the answer → 200 + 487 (retransmitted until ACK); nobody answers → 480', async () => {
  const { m, sock, timers, rx, statuses } = await setup();
  await rx(invite());
  const cancel = invite().replace('INVITE sip:0@', 'CANCEL sip:0@').replace('CSeq: 20 INVITE', 'CSeq: 20 CANCEL')
    .replace(/Content-Type[\s\S]*$/, 'Content-Length: 0\r\n\r\n');
  await rx(cancel);
  assert.deepEqual(statuses(), ['SIP/2.0 100 Trying', 'SIP/2.0 200 OK', 'SIP/2.0 487 Request Terminated']);
  assert.match(sock.sent[1].text, /CSeq: 20 CANCEL/);
  timers.advance(500);
  assert.equal(statuses().at(-1), 'SIP/2.0 487 Request Terminated'); // Timer G
  await rx(invite().replace('INVITE sip:0@', 'ACK sip:0@').replace('CSeq: 20 INVITE', 'CSeq: 20 ACK')
    .replace(/Content-Type[\s\S]*$/, 'Content-Length: 0\r\n\r\n'));
  const n = sock.sent.length;
  timers.advance(20000);
  assert.equal(sock.sent.length, n);
  assert.equal(m.answer({}), false);

  await rx(invite({ branch: 'z9hG4bKinv2', callId: 'call-2' }));
  timers.advance(15000);
  assert.equal(statuses().at(-1), 'SIP/2.0 480 Temporarily Unavailable');
  m.stop();
});

test('busy → 486; no PCMU → 488; no dialPattern match → 404 (or noMatchCause); retransmitted INVITE → same response', async () => {
  const { m, rx, statuses, emitted } = await setup();
  await rx(invite());
  m.answer({});
  await rx(invite({ branch: 'z9hG4bKb', callId: 'call-2' }));
  assert.equal(statuses().at(-1), 'SIP/2.0 486 Busy Here');
  m.hangup();
  await rx(invite({ branch: 'z9hG4bKc', callId: 'call-3', sdp: SDP.replace('RTP/AVP 0 8 18 101', 'RTP/AVP 8 18') }));
  assert.equal(statuses().at(-1), 'SIP/2.0 488 Not Acceptable Here');
  await rx(invite({ branch: 'z9hG4bKd', callId: 'call-4', digits: '7' }));
  assert.equal(statuses().at(-1), 'SIP/2.0 404 Not Found');
  const before = statuses().length;
  await rx(invite({ branch: 'z9hG4bKd', callId: 'call-4', digits: '7' })); // retransmission
  assert.deepEqual(statuses().slice(before), ['SIP/2.0 404 Not Found']);
  assert.deepEqual(emitted.map((e) => e[0]), ['phone.menu']);
  m.stop();

  const s2 = await setup({ phones: [{ name: 'phone', noMatchCause: 'phone.wrong', dialPatterns: [{ pattern: '^0$', emitCause: 'phone.menu' }] }] });
  await s2.rx(invite({ digits: '5' }));
  assert.deepEqual(s2.emitted, [['phone.wrong', 'sip:5', 'phone']]);
  s2.m.stop();
});

test('in-dialog re-INVITE (session refresh) → 200 with the unchanged SDP', async () => {
  const { m, sock, rx, statuses } = await setup();
  await rx(invite());
  m.answer({});
  const tag = localTagOf(sock.sent[1]);
  const first = parseMessage(sock.sent[1].text).body;
  await rx(invite({ branch: 'z9hG4bKre', cseq: 22, toTag: tag }));
  assert.equal(statuses().at(-1), 'SIP/2.0 200 OK');
  assert.equal(parseMessage(sock.sent.at(-1).text).body, first);
  m.stop();
});

// ---------------------------------------------------------------- RTP

test('RTP header layout (RFC 3550 §5.1)', () => {
  const h = rtpHeader({ marker: true, seq: 0x1234, ts: 0xdeadbeef, ssrc: 0x01020304 });
  assert.deepEqual([...h], [0x80, 0x80, 0x12, 0x34, 0xde, 0xad, 0xbe, 0xef, 1, 2, 3, 4]);
  assert.equal(rtpHeader({ seq: 0x10000, ts: 0, ssrc: 0 })[1], 0);
});

test('RTP: 20 ms pacing, silence fill, sound with marker, seq/ts continuity, late-timer catch-up capped', async () => {
  const timers = fakeTimers();
  const sock = fakeSocket();
  const sox = new EventEmitter();
  sox.stdout = new EventEmitter();
  sox.stderr = new EventEmitter();
  sox.kill = () => {};
  let soxArgs;
  const rtp = new RtpSession({ bindAddress: '192.168.10.10', portMin: 10001, portMax: 10010, logger, clock: timers,
    createSocket: () => sock, spawnFn: (cmd, args) => { soxArgs = args; return sox; } });
  assert.equal(await rtp.bind(), 10002); // even port
  rtp.start({ address: '192.168.10.24', port: 5004 });
  timers.advance(0);
  timers.advance(PTIME_MS * 2); // 3 packets of silence
  const pkt = (i) => sock.sent[i].buf;
  assert.equal(sock.sent.length, 3);
  assert.ok(sock.sent.every((s) => s.buf.length === 172 && s.buf.subarray(12).every((b) => b === 0xff)));

  const p = rtp.play({ path: '/s/a.wav', isDir: false, range: null, gainDb: -3 });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(soxArgs.slice(1), ['/s/a.wav', '-t', 'raw', '-e', 'mu-law', '-b', '8', '-c', '1', '-r', '8000', '-', 'gain', '-3']);
  sox.stdout.emit('data', Buffer.alloc(200, 0x11)); // 1.25 packets
  timers.advance(PTIME_MS);
  assert.equal(pkt(3)[1] & 0x80, 0x80); // marker on the first sound packet
  assert.ok(pkt(3).subarray(12).every((b) => b === 0x11));
  sox.emit('close', 0);
  timers.advance(PTIME_MS);
  assert.equal(pkt(4)[1] & 0x80, 0);
  assert.ok(pkt(4).subarray(12, 52).every((b) => b === 0x11) && pkt(4).subarray(52).every((b) => b === 0xff)); // padded
  assert.deepEqual(await p.done, { reason: 'completed', file: '/s/a.wav' });

  for (let i = 1; i < 5; i++) {
    assert.equal(pkt(i).readUInt16BE(2), (pkt(i - 1).readUInt16BE(2) + 1) & 0xffff);
    assert.equal(pkt(i).readUInt32BE(4), (pkt(i - 1).readUInt32BE(4) + 160) >>> 0);
  }
  // A 200 ms stall (CPU busy): only MAX_BURST packets go out at once, the other slots are skipped.
  const before = sock.sent.length;
  const last = sock.sent.at(-1).buf;
  timers.jump(200);
  timers.advance(0);
  const burst = sock.sent.slice(before).map((x) => x.buf);
  assert.equal(burst.length, MAX_BURST);
  assert.equal(burst.at(-1).readUInt16BE(2), (last.readUInt16BE(2) + MAX_BURST) & 0xffff); // seq continuous
  assert.equal(burst.at(-1).readUInt32BE(4), (last.readUInt32BE(4) + 160 * 10) >>> 0); // ts = real time
  assert.equal(rtp.stats.skipped, 10 - MAX_BURST);
  rtp.close();
  assert.equal(sock.closed, true);
});

// ---------------------------------------------------------------- phase 3: RFC 4733, ownership

import { parseRtp, parseTelephoneEvent } from '../src/sip/rtp.js';

/** An RFC 4733 telephone-event packet (PT 101). */
function dtmfPacket({ event, ts, end = false, duration = 400, seq = 1, ssrc = 0xabcd, pt = 101 }) {
  const payload = Buffer.from([event, (end ? 0x80 : 0) | 10, duration >> 8, duration & 0xff]);
  return Buffer.concat([rtpHeader({ marker: !end, pt, seq, ts, ssrc }), payload]);
}

test('RTP parse (CSRC, extension, padding) and RFC 4733 payload decode', () => {
  const plain = parseRtp(dtmfPacket({ event: 11, ts: 1234, end: true, duration: 800 }));
  assert.deepEqual([plain.pt, plain.ts, plain.ssrc, plain.payload.length], [101, 1234, 0xabcd, 4]);
  assert.deepEqual(parseTelephoneEvent(plain.payload), { event: 11, end: true, volume: 10, duration: 800 });
  const head = rtpHeader({ seq: 1, ts: 1, ssrc: 1 });
  head[0] = 0x80 | 0x20 | 0x10 | 1; // padding + extension + 1 CSRC
  const ext = Buffer.from([0, 0, 0, 1, 9, 9, 9, 9]); // profile, length 1 word, data
  const pkt = Buffer.concat([head, Buffer.alloc(4), ext, Buffer.from([5, 6, 7, 8]), Buffer.from([0, 2])]);
  assert.deepEqual([...parseRtp(pkt).payload], [5, 6, 7, 8]);
  assert.equal(parseRtp(Buffer.from([0x40, 0, 0, 0])), null);
});

test('telephone-event → one digit per event (timestamp), redundant ends ignored, other PTs ignored', () => {
  const sock = fakeSocket();
  const rtp = new RtpSession({ bindAddress: 'x', portMin: 1, portMax: 2, logger, createSocket: () => sock, clock: fakeTimers() });
  const digits = [];
  rtp.telephoneEvent = 101;
  rtp.onDigit = (d) => digits.push(d);
  const rx = (buf) => rtp.receive(buf, HT);
  rx(dtmfPacket({ event: 2, ts: 1000 }));
  rx(dtmfPacket({ event: 2, ts: 1000, duration: 800 }));
  for (let i = 0; i < 3; i++) rx(dtmfPacket({ event: 2, ts: 1000, end: true })); // 3 redundant end packets
  rx(dtmfPacket({ event: 2, ts: 5000, end: true })); // start lost: the end packet still counts
  rx(dtmfPacket({ event: 10, ts: 9000 }));
  rx(dtmfPacket({ event: 16, ts: 13000 })); // flash: logged, not a digit
  rx(dtmfPacket({ event: 1, ts: 17000, pt: 0 })); // audio PT: never a digit
  assert.deepEqual(digits, ['2', '2', '*']);
  assert.equal(rtp.stats.dtmfEvents, 4);
  assert.deepEqual(rtp.stats.receivedByPt, { 0: 1, 101: 8 });
});

test('in-call digits: dtmfPatterns on the digits so far and their suffixes; timeout clears; 1 does nothing', async () => {
  const s = await setup({ phones: [{ name: 'phone', dtmfTimeoutSec: 3,
    dialPatterns: [{ pattern: '^0$', emitCause: 'phone.menu' }],
    dtmfPatterns: [{ pattern: '^2$', emitCause: 'phone.digit2' }, { pattern: '^45$', emitCause: 'phone.code45' }] }] });
  await s.rx(invite());
  s.m.answer({});
  const dial = s.rtps[0].started.onDigit;
  dial('1'); // nothing
  dial('2'); // "12" doesn't match, the suffix "2" does
  dial('4');
  s.timers.advance(3000); // "4" times out
  dial('5'); // alone: no match
  dial('4');
  dial('5'); // "545" → suffix "45"
  assert.deepEqual(s.emitted.map((e) => e.slice(0, 2)), [['phone.menu', 'sip:0'], ['phone.digit2', 'sip:dtmf:2'], ['phone.code45', 'sip:dtmf:45']]);
  assert.equal(s.emitted[1][2], 'phone'); // the section, so its active flag applies
  s.m.stop();
});

test('ownership: the list that plays into the call takes it; the old owner\'s sound ends (callTaken) and its HANGUP is ignored', async () => {
  const { m, sock, rtps, rx } = await setup();
  await rx(invite());
  const menu = {};
  const digit2 = {};
  m.answer(menu);
  const p1 = m.play({ path: 'chimes.wav' }, {}, menu);
  const p2 = m.play({ path: 'land.wav' }, {}, digit2);
  assert.deepEqual(await p1.done, { reason: 'callTaken' });
  assert.equal(m.hangup(menu), false);
  m.release(menu);
  assert.equal(rtps[0].closed, false); // still up
  assert.equal(m.hangup(digit2), true);
  assert.equal(parseMessage(sock.sent.at(-1).text).method, 'BYE');
  assert.deepEqual(await p2.done, { reason: 'callEnded' });
  m.stop();
});

// ---------------------------------------------------------------- phase 4: outbound calls

const REGISTER = [
  'REGISTER sip:192.168.10.10 SIP/2.0', 'Via: SIP/2.0/UDP 192.168.10.24:5060;branch=z9hG4bKreg1;rport',
  'From: <sip:doctorwho@tardis.org>;tag=r1', 'To: <sip:doctorwho@tardis.org>', 'Call-ID: reg-1', 'CSeq: 1 REGISTER',
  'Contact: <sip:doctorwho@192.168.10.24:5060>', 'Expires: 60', 'Content-Length: 0', '', '',
].join('\r\n');

/** A response from the phone to our request `req` (parsed). */
function reply(req, status, { toTag = 'phone1', sdp = '', reason = '' } = {}) {
  const lines = [`SIP/2.0 ${status} ${reason || 'X'}`, `Via: ${header(req, 'via')}`, `From: ${header(req, 'from')}`,
    `To: ${header(req, 'to')}${toTag && status > 100 ? `;tag=${toTag}` : ''}`, `Call-ID: ${header(req, 'call-id')}`,
    `CSeq: ${header(req, 'cseq')}`];
  if (status >= 200 && status < 300) lines.push('Contact: <sip:doctorwho@192.168.10.24:5060>');
  if (sdp) lines.push('Content-Type: application/sdp');
  lines.push(`Content-Length: ${Buffer.byteLength(sdp)}`, '', sdp);
  return lines.join('\r\n');
}
const ANSWER = SDP.replace('m=audio 5004 RTP/AVP 0 8 18 101', 'm=audio 5004 RTP/AVP 0 101');
const owner = (priority) => ({ priority });
const tick = () => new Promise((r) => setImmediate(r));

async function outbound() {
  const s = await setup();
  await s.rx(REGISTER);
  s.sock.sent.length = 0;
  const sentReq = (method) => s.sock.sent.map((x) => parseMessage(x.text)).filter((m) => m.method === method);
  return { ...s, sentReq };
}

test('SIP_CALL: INVITE to the registered Contact with an SDP offer; 180, 200 → ACK end-to-end, RTP; 2xx retransmit re-ACKed', async () => {
  const { m, sock, timers, rtps, rx, sentReq } = await outbound();
  const run = owner(5);
  assert.deepEqual(m.dial('sip:doctorwho@192.168.10.10', run), { status: 'calling' });
  await tick();
  const [inv] = sentReq('INVITE');
  assert.equal(inv.uri, 'sip:doctorwho@192.168.10.24:5060');
  assert.deepEqual([sock.sent[0].address, sock.sent[0].port], ['192.168.10.24', 5060]);
  assert.match(header(inv, 'from'), /^"CEE" <sip:cee@192\.168\.10\.10>;tag=[0-9a-f]{8}$/);
  assert.equal(header(inv, 'cseq'), '1 INVITE');
  assert.match(inv.body, /m=audio 10000 RTP\/AVP 0 101\r\n/);
  const wait = m.waitAnswer(run, 30);
  timers.advance(500);
  assert.equal(sentReq('INVITE').length, 2); // Timer A
  await rx(reply(inv, 180));
  timers.advance(4000);
  assert.equal(sentReq('INVITE').length, 2); // stopped by the provisional
  await rx(reply(inv, 200, { sdp: ANSWER }));
  assert.deepEqual(await wait.done, { reason: 'answered' });
  const [ack] = sentReq('ACK');
  assert.equal(ack.uri, 'sip:doctorwho@192.168.10.24:5060');
  assert.equal(header(ack, 'cseq'), '1 ACK');
  assert.match(header(ack, 'to'), /;tag=phone1$/);
  assert.notEqual(header(ack, 'via'), header(inv, 'via')); // new branch (§13.2.2.4)
  assert.deepEqual([rtps[0].started.address, rtps[0].started.port, rtps[0].started.telephoneEvent], ['192.168.10.24', 5004, 101]);
  await rx(reply(inv, 200, { sdp: ANSWER })); // retransmitted 2xx
  assert.equal(sentReq('ACK').length, 2);
  m.hangup(run);
  const [bye] = sentReq('BYE');
  assert.equal(header(bye, 'cseq'), '2 BYE');
  assert.match(header(bye, 'to'), /;tag=phone1$/);
  m.stop();
});

test('outbound: wait timeout → CANCEL deferred until a provisional (§9.1), same branch; 487 ACKed in-transaction; 486 → busy', async () => {
  const { m, timers, rx, sentReq } = await outbound();
  const run = owner(5);
  m.dial('sip:doctorwho@x', run);
  await tick();
  const [inv] = sentReq('INVITE');
  const wait = m.waitAnswer(run, 30);
  await rx(reply(inv, 100));
  timers.advance(30000); // a 100 is a provisional: CANCEL may go now
  assert.deepEqual(await wait.done, { reason: 'noAnswer' });
  const [cancel] = sentReq('CANCEL');
  assert.equal(header(cancel, 'via'), header(inv, 'via'));
  assert.equal(header(cancel, 'cseq'), '1 CANCEL');
  assert.equal(cancel.uri, inv.uri);
  await rx(reply(cancel, 200));
  await rx(reply(inv, 487));
  const acks = sentReq('ACK');
  assert.equal(acks.length, 1);
  assert.equal(header(acks[0], 'via'), header(inv, 'via')); // non-2xx ACK: same transaction
  m.stop();

  const s1 = await outbound();
  const r1 = owner(5);
  s1.m.dial('sip:doctorwho@x', r1);
  await tick();
  s1.m.release(r1); // no provisional yet
  assert.equal(s1.sentReq('CANCEL').length, 0);
  await s1.rx(reply(s1.sentReq('INVITE')[0], 180));
  assert.equal(s1.sentReq('CANCEL').length, 1);
  s1.m.stop();

  const s2 = await outbound();
  const r2 = owner(5);
  s2.m.dial('sip:doctorwho@x', r2);
  await tick();
  const w2 = s2.m.waitAnswer(r2, 30);
  await s2.rx(reply(s2.sentReq('INVITE')[0], 486));
  assert.deepEqual(await w2.done, { reason: 'busy', status: 486 });
  assert.equal(s2.sentReq('ACK').length, 1);
  s2.m.stop();
});

test('outbound: a 200 racing our CANCEL gets ACK + BYE', async () => {
  const { m, rx, sentReq } = await outbound();
  const run = owner(5);
  m.dial('sip:doctorwho@x', run);
  await tick();
  const [inv] = sentReq('INVITE');
  await rx(reply(inv, 180));
  m.release(run);
  assert.equal(sentReq('CANCEL').length, 1);
  await rx(reply(inv, 200, { sdp: ANSWER }));
  assert.equal(sentReq('ACK').length, 1);
  assert.equal(sentReq('BYE').length, 1);
  m.stop();
});

test('outbound: not registered; barge-in by priority; equal/lower priority or a ringing call → busy; inbound during outbound → 486', async () => {
  const s = await setup();
  assert.deepEqual(s.m.dial('sip:doctorwho@x', owner(1)), { status: 'notRegistered' });
  s.m.stop();

  const { m, rx, statuses, sentReq } = await outbound();
  await rx(invite());
  const holder = owner(5);
  m.answer(holder);
  assert.deepEqual(m.dial('sip:doctorwho@x', owner(5)), { status: 'busy' }); // equal
  assert.deepEqual(m.dial('sip:doctorwho@x', owner(9)), { status: 'busy' }); // lower
  const urgent = owner(1);
  assert.deepEqual(m.dial('sip:doctorwho@x', urgent), { status: 'bargedIn' });
  assert.deepEqual(await m.waitAnswer(urgent, 30).done, { reason: 'answered' });
  assert.equal(m.hangup(holder), false); // no longer the owner
  assert.equal(sentReq('INVITE').length, 0); // never rang: it used the live call
  m.hangup(urgent);

  const r = owner(5);
  m.dial('sip:doctorwho@x', r);
  await tick();
  assert.deepEqual(m.dial('sip:doctorwho@x', owner(1)), { status: 'busy' }); // still ringing
  await rx(invite({ branch: 'z9hG4bKin2', callId: 'call-in-2' }));
  assert.equal(statuses().at(-1), 'SIP/2.0 486 Busy Here');
  m.stop();
});

test('phoneState: calling from SIP_CALL, ringing after 180, inCall after 200; incoming for a waiting inbound call', async () => {
  const { m, rx, sentReq } = await outbound();
  const st = () => m.phoneState();
  assert.deepEqual(st(), { registered: true, calling: false, ringing: false, inCall: false, incoming: false });
  const run = owner(5);
  m.dial('sip:doctorwho@x', run);
  assert.deepEqual([st().calling, st().ringing], [true, false]); // straight away, before any reply
  await tick();
  const [inv] = sentReq('INVITE');
  await rx(reply(inv, 100));
  assert.equal(st().ringing, false); // 100 Trying is not ringing
  await rx(reply(inv, 180));
  assert.deepEqual([st().calling, st().ringing], [true, true]);
  await rx(reply(inv, 200, { sdp: ANSWER }));
  assert.deepEqual([st().calling, st().ringing, st().inCall], [false, false, true]);
  m.hangup(run);
  assert.deepEqual([st().calling, st().inCall], [false, false]);
  await rx(invite({ branch: 'z9hG4bKps', callId: 'ps-1' }));
  assert.equal(st().incoming, true);
  m.stop();
});

// ---------------------------------------------------------------- several phones (decisions.md 2026-11-18)

const SOFT = { address: '10.10.42.30', port: 5062 };
const asUser = (text, user, n) => text.replace('sip:doctorwho@tardis.org', `sip:${user}@tardis.org`) // the From (and a REGISTER's To)
  .replace('To: <sip:doctorwho@tardis.org>', `To: <sip:${user}@tardis.org>`).replace('Contact: <sip:doctorwho@192.168.10.24:5060>', `Contact: <sip:${user}@${SOFT.address}:${SOFT.port}>`)
  .replace(/z9hG4bK(reg|inv)1/, `z9hG4bK$1${n}`).replace('reg-1', `reg-${n}`).replace('call-1@192.168.10.24', `call-${n}@soft`);

async function twoPhones() {
  const s = await setup({
    lines: [{ key: 'tardis', user: 'doctorwho' }, { key: 'soft', user: '200' }],
    phones: [
      { name: 'tardisDial', phone: 'tardis', dialPatterns: [{ pattern: '^0$', emitCause: 'tardis.menu' }] },
      { name: 'softDial', phone: 'soft', dialPatterns: [{ pattern: '^0$', emitCause: 'soft.menu' }] },
    ],
  });
  await s.rx(REGISTER);
  await s.rx(asUser(REGISTER, '200', 2), SOFT);
  s.sock.sent.length = 0;
  const sentReq = (method) => s.sock.sent.map((x) => ({ m: parseMessage(x.text), to: x })).filter((x) => x.m.method === method);
  return { ...s, sentReq };
}

test('two phones: each inbound call lands on its own phone and sip_phone section; both can be in a call', async () => {
  const { m, rx, emitted, statuses } = await twoPhones();
  assert.deepEqual(m.getState().phones.map((p) => [p.name, p.registered]), [['tardis', true], ['soft', true]]);
  await rx(invite());
  await rx(asUser(invite(), '200', 2), SOFT);
  assert.deepEqual(emitted.filter((e) => !e[0].startsWith('sip.')), [['tardis.menu', 'sip:0', 'tardisDial'], ['soft.menu', 'sip:0', 'softDial']]);
  assert.ok(!statuses().some((l) => / 486 /.test(l))); // neither is busy because of the other
  assert.deepEqual([m.phoneState('tardis').incoming, m.phoneState('soft').incoming, m.phoneState('nope').incoming], [true, true, false]);
  const a = owner(5);
  const b = owner(5);
  assert.equal(m.answer(a, 'soft'), true);
  assert.deepEqual([m.phoneState('soft').inCall, m.phoneState('tardis').inCall, m.phoneState().inCall], [true, false, true]);
  assert.equal(m.answer(b, 'tardis'), true);
  assert.deepEqual(m.getState().calls.map((c) => [c.phone, c.state]).sort(), [['soft', 'active'], ['tardis', 'active']]);
  m.stop();
});

test('two phones: SIP_CALL with no URI rings the run\'s own phone', async () => {
  const { m, sentReq } = await twoPhones();
  assert.deepEqual(m.dial(null, owner(5), 'soft'), { status: 'calling' });
  await tick();
  const [inv] = sentReq('INVITE');
  assert.equal(inv.m.uri, `sip:200@${SOFT.address}:${SOFT.port}`);
  assert.equal(inv.to.port, SOFT.port);
  assert.equal(m.phoneState('soft').calling, true);
  assert.equal(m.phoneState('tardis').calling, false);
  m.stop();
});

test('channel preemption: a preempted owner leaves the call up for the new holder; a holder that never takes it hangs it up', async () => {
  const { m, rx, sock } = await twoPhones();
  const byes = () => sock.sent.filter((x) => x.text.startsWith('BYE ')).length;
  await rx(invite());
  const low = { priority: 5, channel: 'tardis', state: 'running' };
  m.answer(low, 'tardis');
  // the RM preempts the low list for a higher one on channel tardis
  Object.assign(low, { state: 'ended', endReason: 'preempted' });
  m.release(low);
  assert.equal(byes(), 0);
  assert.equal(m.phoneState('tardis').inCall, true);
  // the new holder takes it with SIP_CALL (no URI) — even at a lower priority, the old owner is gone
  const high = { priority: 9, channel: 'tardis', state: 'running' };
  assert.deepEqual(m.dial(null, high, 'tardis'), { status: 'bargedIn' });
  Object.assign(high, { state: 'ended', endReason: 'stopped' });
  m.release(high);
  assert.equal(byes(), 1); // its script ended: BYE as before

  await rx(invite({ branch: 'z9hG4bKinv9', callId: 'call-9' }));
  const first = { priority: 5, channel: 'tardis', state: 'running' };
  m.answer(first, 'tardis');
  Object.assign(first, { state: 'ended', endReason: 'preempted' });
  m.release(first);
  const lamp = { priority: 1, channel: 'tardis', state: 'ended', endReason: 'stopped' }; // held the phone, never touched the call
  m.release(lamp);
  assert.equal(byes(), 2);
  assert.equal(m.phoneState('tardis').inCall, false);
  m.stop();
});
