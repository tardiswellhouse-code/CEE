import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  parseMessage, serialize, header, values, parseNameAddr, parseUri, parseVia, buildResponse, SipParseError,
} from '../src/sip/message.js';
import { Registrar } from '../src/sip/registrar.js';
import { SipManager, fillViaReceived } from '../src/sip/sipManager.js';
import { createLogger } from '../src/lib/logger.js';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });
const CRLF = (lines) => `${lines.join('\r\n')}\r\n\r\n`;

/** A REGISTER shaped like a Grandstream HT80x one. */
function register({ cseq = 1, expires = 300, branch = 'z9hG4bK1234', contactExpires, contact } = {}) {
  return CRLF([
    'REGISTER sip:192.168.10.10 SIP/2.0',
    `Via: SIP/2.0/UDP 192.168.10.24:5062;branch=${branch};rport`,
    'From: <sip:100@192.168.10.10>;tag=abc',
    'To: <sip:100@192.168.10.10>',
    'Call-ID: 9f0e@192.168.10.24',
    `CSeq: ${cseq} REGISTER`,
    contact ?? `Contact: <sip:100@192.168.10.24:5062>;reg-id=1${contactExpires !== undefined ? `;expires=${contactExpires}` : ''}`,
    'Max-Forwards: 70',
    'User-Agent: Grandstream HT801 1.0.53.3',
    `Expires: ${expires}`,
    'Allow: INVITE, ACK, OPTIONS, CANCEL, BYE, SUBSCRIBE, NOTIFY, INFO, REFER, UPDATE',
    'Content-Length: 0',
  ]);
}
const rinfo = { address: '192.168.10.24', port: 5062 };

// ---------------------------------------------------------------- message

test('parse a REGISTER: start line, headers (case-insensitive), compact forms, folding', () => {
  const m = parseMessage(Buffer.from(register()));
  assert.equal(m.type, 'request');
  assert.equal(m.method, 'REGISTER');
  assert.equal(m.uri, 'sip:192.168.10.10');
  assert.equal(header(m, 'CALL-ID'), '9f0e@192.168.10.24');
  const compact = parseMessage(CRLF(['OPTIONS sip:x SIP/2.0', 'v: SIP/2.0/UDP h;branch=z9hG4bKa', 'f: <sip:a@h>;tag=1',
    't: <sip:b@h>', 'i: c1', 'CSeq: 2 OPTIONS', 'Subject: line one', ' continued', 'l: 0']));
  assert.equal(header(compact, 'via'), 'SIP/2.0/UDP h;branch=z9hG4bKa');
  assert.equal(header(compact, 'subject'), 'line one continued');
});

test('comma-separated and repeated multi-value headers; name-addr, URI and Via parsing', () => {
  const m = parseMessage(CRLF(['REGISTER sip:h SIP/2.0', 'Via: SIP/2.0/UDP a:5060;branch=z9hG4bK1, SIP/2.0/UDP b;branch=z9hG4bK2',
    'Via: SIP/2.0/UDP c', 'From: "The Doctor, Esq" <sip:100@h>;tag=x', 'To: sip:100@h', 'Call-ID: 1', 'CSeq: 1 REGISTER',
    'Contact: <sip:100@1.2.3.4:5062;transport=udp>;expires=60, <sip:100@5.6.7.8>', 'Content-Length: 0']));
  assert.equal(values(m, 'via').length, 3);
  assert.deepEqual(values(m, 'contact').map((c) => parseNameAddr(c).uri), ['sip:100@1.2.3.4:5062;transport=udp', 'sip:100@5.6.7.8']);
  const from = parseNameAddr(header(m, 'from'));
  assert.deepEqual([from.display, from.uri, from.params.tag], ['The Doctor, Esq', 'sip:100@h', 'x']);
  assert.deepEqual(parseUri('sip:100@192.168.10.24:5062;transport=udp'), { scheme: 'sip', user: '100', host: '192.168.10.24', port: 5062, params: { transport: 'udp' } });
  assert.deepEqual(parseVia('SIP/2.0/UDP 192.168.10.24:5062;branch=z9hG4bK9;rport'),
    { transport: 'UDP', host: '192.168.10.24', port: 5062, params: { branch: 'z9hG4bK9', rport: '' } });
});

test('malformed messages are rejected (dropped by the caller)', () => {
  const bad = (t, re) => assert.throws(() => parseMessage(t), (e) => e instanceof SipParseError && re.test(e.message));
  bad('HELLO\r\n\r\n', /bad start line/);
  bad(CRLF(['OPTIONS sip:x SIP/2.0', 'Via: SIP/2.0/UDP h', 'From: <sip:a@h>']), /missing To/);
  bad(CRLF(['OPTIONS sip:x SIP/2.0', 'Via: SIP/2.0/UDP h', 'From: a', 'To: b', 'Call-ID: 1', 'CSeq: x OPTIONS']), /bad CSeq/);
  bad(`${CRLF(['OPTIONS sip:x SIP/2.0', 'Via: SIP/2.0/UDP h', 'From: a', 'To: b', 'Call-ID: 1', 'CSeq: 1 OPTIONS', 'Content-Length: 10'])}abc`, /shorter than Content-Length/);
});

test('responses mirror Via/From/To/Call-ID/CSeq, add a To tag, and serialise with Content-Length', () => {
  const req = parseMessage(register());
  const res = buildResponse(req, 200, { toTag: 't1', headers: [['contact', '<sip:100@h>;expires=300']] });
  const text = serialize(res);
  assert.match(text, /^SIP\/2\.0 200 OK\r\n/);
  assert.match(text, /\r\nTo: <sip:100@192\.168\.10\.10>;tag=t1\r\n/);
  assert.match(text, /\r\nCall-ID: 9f0e@192\.168\.10\.24\r\n/);
  assert.match(text, /\r\nContent-Length: 0\r\n\r\n$/);
  assert.equal(parseMessage(text).status, 200); // round trip
});

test('RFC 3581: rport and received filled in on the response Via', () => {
  assert.equal(fillViaReceived('SIP/2.0/UDP 192.168.10.24:5062;branch=z9hG4bK1;rport', rinfo),
    'SIP/2.0/UDP 192.168.10.24:5062;branch=z9hG4bK1;rport=5062');
  assert.equal(fillViaReceived('SIP/2.0/UDP 10.0.0.9:5062;branch=z9hG4bK1', rinfo),
    'SIP/2.0/UDP 10.0.0.9:5062;branch=z9hG4bK1;received=192.168.10.24');
});

// ---------------------------------------------------------------- registrar

test('registrar: binding, refresh, clamp, 423, unregister, query', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const reg = new Registrar({ minExpirySec: 60, maxExpirySec: 3600, now: () => Date.now() });
  const events = [];
  reg.on('registered', (a) => events.push(['registered', a]));
  reg.on('unregistered', (a, why) => events.push(['unregistered', a, why]));

  let res = reg.handleRegister(parseMessage(register({ expires: 300 })), rinfo);
  assert.equal(res.status, 200);
  assert.deepEqual(res.headers.find(([n]) => n === 'contact'), ['contact', '<sip:100@192.168.10.24:5062>;reg-id=1;expires=300']);
  assert.equal(reg.lookup('100')[0].source.port, 5062);
  res = reg.handleRegister(parseMessage(register({ cseq: 2, expires: 7200 })), rinfo); // refresh, clamped
  assert.match(res.headers.find(([n]) => n === 'contact')[1], /expires=3600$/);
  res = reg.handleRegister(parseMessage(register({ cseq: 3, expires: 30 })), rinfo);
  assert.equal(res.status, 423);
  assert.deepEqual(res.headers.find(([n]) => n === 'min-expires'), ['min-expires', '60']);
  res = reg.handleRegister(parseMessage(register({ cseq: 4, contact: 'Contact: <sip:100@192.168.10.24:5062>', expires: 600 })), rinfo);
  res = reg.handleRegister(parseMessage(register({ cseq: 5, contact: 'Contact: <sip:100@192.168.10.24:5062>;expires=0' })), rinfo);
  assert.equal(reg.lookup('100').length, 0);
  res = reg.handleRegister(parseMessage(register({ cseq: 6, contact: 'Contact: *', expires: 0 })), rinfo);
  assert.equal(res.status, 200);
  assert.deepEqual(events, [['registered', '100'], ['unregistered', '100', 'unregister']]);
});

test('registrar: a binding expires on its own', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const reg = new Registrar({ minExpirySec: 60, maxExpirySec: 3600, now: () => Date.now() });
  const events = [];
  reg.on('unregistered', (a, why) => events.push(why));
  reg.handleRegister(parseMessage(register({ expires: 120 })), rinfo);
  t.mock.timers.tick(119000);
  assert.equal(reg.lookup('100').length, 1);
  t.mock.timers.tick(1000);
  assert.equal(reg.lookup('100').length, 0);
  assert.deepEqual(events, ['expired']);
});

test('registrar: an out-of-order REGISTER (same Call-ID, lower CSeq) does not change the binding', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const reg = new Registrar({ minExpirySec: 60, maxExpirySec: 3600, now: () => Date.now() });
  reg.handleRegister(parseMessage(register({ cseq: 5, expires: 300 })), rinfo);
  reg.handleRegister(parseMessage(register({ cseq: 4, expires: 600 })), rinfo);
  assert.equal(reg.lookup('100')[0].expiresAt, 300000);
});

// ---------------------------------------------------------------- manager over a fake socket

function fakeSocket() {
  const s = new EventEmitter();
  s.sent = [];
  s.bind = (port, addr, cb) => { s.bound = [port, addr]; setImmediate(cb); };
  s.send = (buf, port, address) => s.sent.push({ text: buf.toString(), port, address });
  s.close = () => { s.closed = true; };
  return s;
}
async function manager() {
  const sock = fakeSocket();
  const emitted = [];
  const cm = { emit: (n, info) => emitted.push([n, info.source]) };
  const m = new SipManager({ sip: { bindAddress: '192.168.10.10', port: 5060, expirySec: 3600, minExpirySec: 60 }, logger, cm, createSocket: () => sock });
  await m.start();
  return { m, sock, emitted, rx: (text, from = rinfo) => sock.emit('message', Buffer.from(text), from) };
}

test('manager: binds, answers REGISTER to the source port with rport, emits sip.registered', async () => {
  const { m, sock, emitted, rx } = await manager();
  assert.deepEqual(sock.bound, [5060, '192.168.10.10']);
  rx(register());
  assert.equal(sock.sent.length, 1);
  assert.deepEqual([sock.sent[0].address, sock.sent[0].port], ['192.168.10.24', 5062]);
  assert.match(sock.sent[0].text, /^SIP\/2\.0 200 OK/);
  assert.match(sock.sent[0].text, /;rport=5062/);
  assert.match(sock.sent[0].text, /\r\nServer: cee\r\n/);
  assert.match(sock.sent[0].text, /\r\nTo: <sip:100@192\.168\.10\.10>;tag=[0-9a-f]{8}\r\n/); // RFC 3261 §8.2.6.2
  assert.deepEqual(emitted, [['sip.registered', 'sip:100']]);
  assert.equal(m.bindings('100').length, 1);
  m.stop();
});

test('manager: a retransmitted REGISTER gets the same response, not a second processing', async () => {
  const { m, sock, rx } = await manager();
  rx(register());
  rx(register());
  assert.equal(sock.sent.length, 2);
  assert.equal(sock.sent[0].text, sock.sent[1].text);
  m.stop();
});

test('manager: OPTIONS → 200 with Allow; SUBSCRIBE → 501; garbage and keep-alives ignored', async () => {
  const { m, sock, rx } = await manager();
  const req = (method, branch) => CRLF([`${method} sip:100@192.168.10.10 SIP/2.0`, `Via: SIP/2.0/UDP 192.168.10.24:5062;branch=${branch}`,
    'From: <sip:100@192.168.10.10>;tag=a', 'To: <sip:0@192.168.10.10>', 'Call-ID: c9', `CSeq: 1 ${method}`, 'Content-Length: 0']);
  rx(req('OPTIONS', 'z9hG4bKo'));
  rx(req('SUBSCRIBE', 'z9hG4bKi'));
  rx('\r\n\r\n');
  rx('not sip at all\r\n\r\n');
  assert.equal(sock.sent.length, 2);
  assert.match(sock.sent[0].text, /^SIP\/2\.0 200 OK[\s\S]*\r\nAllow: INVITE, ACK, CANCEL, BYE, OPTIONS, REGISTER\r\n/);
  assert.match(sock.sent[1].text, /^SIP\/2\.0 501 Not Implemented/);
  m.stop();
  assert.equal(sock.closed, true);
});

test('registrar echoes the Contact params it was given (RFC 5626 reg-id / +sip.instance), as the HT801 sends them', () => {
  const reg = new Registrar({ minExpirySec: 60, maxExpirySec: 3600 });
  const res = reg.handleRegister(parseMessage(register({
    contact: 'Contact: <sip:doctorwho@192.168.10.24:5060>;reg-id=1;+sip.instance="<urn:uuid:00000000-0000-1000-8000-C074ADED8D01>"',
    expires: 3600,
  })), rinfo);
  assert.equal(res.headers.find(([n]) => n === 'contact')[1],
    '<sip:doctorwho@192.168.10.24:5060>;reg-id=1;+sip.instance="<urn:uuid:00000000-0000-1000-8000-C074ADED8D01>";expires=3600');
  reg.stop();
});
