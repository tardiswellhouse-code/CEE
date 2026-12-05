// Email in: the POP3 client (RFC 1939) against a fake server, the MIME parsing, and the plugin
// (seen UIDLs, the first check only marks, restarts don't refire, failures make the input stale).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fetchNew } from '../src/plugins/pop3/client.js';
import { parseMessage, decodeWords } from '../src/plugins/pop3/mime.js';
import { createPop3 } from '../src/plugins/pop3/index.js';
import { createInputs } from '../src/core/inputs.js';
import { createLogger } from '../src/lib/logger.js';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });
let dir;
before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'tardis-pop3-')); });
after(() => rm(dir, { recursive: true, force: true }));

const MULTIPART = [
  'From: "Jeff W" <Jeff@Example.com>', 'To: tardis@example.com', 'Subject: =?UTF-8?B?VEFSRElTOiBkZW1hdGVyaWFsaXNl?=',
  'Date: Wed, 18 Nov 2026 09:00:00 -0700', 'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="b1"', '',
  '--b1', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: quoted-printable', '',
  'Please dematerialise at 10=C2=B0C =', 'now.', '.. a line starting with a dot', '--b1', 'Content-Type: text/html', '', '<p>html</p>', '--b1--', '',
].join('\r\n');
const PLAIN = ['From: alarm@example.com', 'Subject: pump test', '', 'body one'].join('\r\n');

/** A fake POP3 server: messages = [[uid, raw]]; password 'pw'. Lines starting with '.' are stuffed. */
function fakeServer(messages) {
  const server = net.createServer((sock) => {
    sock.write('+OK fake POP3\r\n');
    let buf = '';
    let authed = false;
    sock.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const [cmd, arg] = line.split(' ');
        const multi = (lines) => sock.write(`+OK\r\n${lines.map((l) => (l.startsWith('.') ? `.${l}` : l)).map((l) => `${l}\r\n`).join('')}.\r\n`);
        if (cmd === 'USER') sock.write('+OK\r\n');
        else if (cmd === 'PASS') { authed = arg === 'pw'; sock.write(authed ? '+OK\r\n' : '-ERR [AUTH] Username and password not accepted.\r\n'); }
        else if (!authed) sock.write('-ERR not logged in\r\n');
        else if (cmd === 'UIDL') multi(messages.map(([uid], n) => `${n + 1} ${uid}`));
        else if (cmd === 'LIST') multi(messages.map(([, raw], n) => `${n + 1} ${raw.length}`));
        else if (cmd === 'RETR') multi(messages[Number(arg) - 1][1].split('\r\n'));
        else if (cmd === 'QUIT') { sock.write('+OK bye\r\n'); sock.end(); }
        else sock.write('-ERR ?\r\n');
      }
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}
const cfgFor = (server, o = {}) => ({ host: '127.0.0.1', port: server.address().port, tls: false, user: 'tardis', password: 'pw', pollSec: 60, maxBodyChars: 2000, ...o });

test('MIME: encoded words, quoted-printable text/plain from multipart, address', () => {
  assert.equal(decodeWords('=?UTF-8?Q?caf=C3=A9_time?='), 'café time');
  const m = parseMessage(MULTIPART);
  assert.equal(m.subject, 'TARDIS: dematerialise');
  assert.equal(m.fromAddress, 'jeff@example.com');
  assert.equal(m.body, 'Please dematerialise at 10°C now.\n. a line starting with a dot'.replace('. a line', '.. a line'));
});

test('POP3 client: login, UIDL, LIST, RETR of the new ones only; dot-stuffing undone; -ERR is an error', async () => {
  const server = await fakeServer([['u1', PLAIN], ['u2', MULTIPART]]);
  const r = await fetchNew({ ...cfgFor(server), useTls: false, seen: new Set(['u1']) });
  assert.deepEqual(r.uids, ['u1', 'u2']);
  assert.deepEqual(r.messages.map((m) => m.uid), ['u2']);
  assert.match(r.messages[0].raw, /\r\n\.\. a line starting with a dot\r\n/); // stuffed "..." → ".." back
  await assert.rejects(fetchNew({ ...cfgFor(server), password: 'nope', useTls: false, seen: new Set() }), /Username and password not accepted/);
  server.close();
});

test('the plugin: the first check only marks; new mail → an event; a restart does not refire; failures are stale', async () => {
  const msgs = [['u1', PLAIN]];
  const server = await fakeServer(msgs);
  const inputs = createInputs({ config: { inputs: { 'pop3.inbox': { kind: 'event', plugin: 'pop3' } } }, logger });
  const got = [];
  inputs.subscribe('pop3.inbox', (m) => got.push(m.type === 'event' ? m.payload.subject : `${m.type}:${m.stale}`));
  const mk = (o) => createPop3({ cfg: cfgFor(server, o), stateDir: dir, input: inputs.handle('pop3.inbox'), logger, simulate: false });
  const p = mk();
  await p.check(); // first: u1 is old mail
  msgs.push(['u2', MULTIPART]);
  await p.check();
  await p.check(); // nothing new
  assert.deepEqual(got, ['TARDIS: dematerialise']);
  assert.equal(inputs.current('pop3.inbox').value, 'TARDIS: dematerialise');

  const restarted = mk(); // reads pop3-seen.json
  await restarted.start();
  restarted.stop();
  msgs.push(['u3', PLAIN]);
  await restarted.check();
  assert.deepEqual(got, ['TARDIS: dematerialise', 'pump test']);

  const bad = mk({ password: 'wrong' });
  await bad.check();
  assert.equal(inputs.current('pop3.inbox').stale, true);
  await p.check(); // works again
  assert.equal(inputs.current('pop3.inbox').stale, false);
  server.close();
});
