import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Registrar } from '../src/sip/registrar.js';
import { parseMessage } from '../src/sip/message.js';
import { compileExpr } from '../src/core/expr.js';
import { createLogger } from '../src/lib/logger.js';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });
let dir;
before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'tardis-sipstate-')); });
after(() => rm(dir, { recursive: true, force: true }));

const REG = (cseq = 1, expires = 60) => parseMessage([
  'REGISTER sip:192.168.10.10 SIP/2.0', 'Via: SIP/2.0/UDP 192.168.10.24:5060;branch=z9hG4bKr' + cseq,
  'From: <sip:doctorwho@tardis.org>;tag=a', 'To: <sip:doctorwho@tardis.org>', 'Call-ID: reg-1', `CSeq: ${cseq} REGISTER`,
  'Contact: <sip:doctorwho@192.168.10.24:5060>;reg-id=1', `Expires: ${expires}`, 'Content-Length: 0', '', '',
].join('\r\n'));
const rinfo = { address: '192.168.10.24', port: 5060 };

test('registrar: bindings saved on every change and restored after a restart; expired ones dropped', async () => {
  const file = path.join(dir, 'b1.json');
  let now = 1_000_000;
  const a = new Registrar({ logger, storeFile: file, now: () => now });
  a.handleRegister(REG(1), rinfo);
  await a.flush();
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(saved.map((b) => [b.aor, b.contact, b.expiresAt, b.contactParams]), [['doctorwho', 'sip:doctorwho@192.168.10.24:5060', 1_060_000, ';reg-id=1']]);
  assert.equal(saved[0].timer, undefined);
  a.stop();

  now += 30_000; // restart 30 s later: still valid
  const b = new Registrar({ logger, storeFile: file, now: () => now });
  await b.load();
  assert.equal(b.lookup('doctorwho').length, 1);
  b.stop();

  now += 60_000; // much later: expired → dropped
  const c = new Registrar({ logger, storeFile: file, now: () => now });
  await c.load();
  assert.equal(c.lookup('doctorwho').length, 0);
  c.stop();
});

test('registrar: missing, corrupt or unwritable store is harmless', async () => {
  const missing = new Registrar({ logger, storeFile: path.join(dir, 'none.json') });
  await missing.load();
  const badFile = path.join(dir, 'bad.json');
  await writeFile(badFile, '{oops');
  const bad = new Registrar({ logger, storeFile: badFile });
  await bad.load();
  assert.equal(bad.lookup('doctorwho').length, 0);
  const blocked = path.join(dir, 'bad.json', 'sub', 'b.json'); // parent is a file
  const r = new Registrar({ logger, storeFile: blocked });
  r.handleRegister(REG(1), rinfo);
  await r.flush();
  assert.equal(r.lookup('doctorwho').length, 1); // still registered in memory
  r.stop();
});

test('expressions: sip.* names compile and read the phone state; unknown names rejected; no SIP → false', () => {
  const e = compileExpr('sip.ringing && !sip.inCall');
  assert.equal(e.fn({ sip: () => ({ ringing: true, inCall: false }) }), true);
  assert.equal(e.fn({ sip: () => null }), false);
  assert.equal(e.fn({}), false);
  assert.equal(compileExpr('sip.registered').fn({ sip: () => ({ registered: true }) }), true);
  assert.throws(() => compileExpr('sip.bogus'), /unknown sip property 'bogus'/);
  const cad = compileExpr('((t % 3) < 0.4 || ((t % 3) >= 0.6 && (t % 3) < 1)) ? 1 : 0', { allowT: true });
  assert.deepEqual([0, 0.3, 0.5, 0.7, 1.2, 2.9, 3.1].map((t) => cad.fn({ t })), [1, 1, 0, 1, 0, 0, 1]); // UK double ring
});

test('bindings saved under the bare user (before AORs had domains) are filed under today\'s AOR; unknown ones dropped', async () => {
  const { SipManager } = await import('../src/sip/sipManager.js');
  const { writeFile, mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = (await import('node:path')).default;
  const dir = await mkdtemp(path.join(tmpdir(), 'sipstate-'));
  const far = Date.now() + 600_000;
  await writeFile(path.join(dir, 'sip-bindings.json'), JSON.stringify([
    { aor: 'doctorwho', contact: 'sip:doctorwho@192.168.10.24:5060', expiresAt: far, source: { address: '192.168.10.24', port: 5060 } },
    { aor: 'stranger', contact: 'sip:stranger@192.168.10.99:5060', expiresAt: far, source: { address: '192.168.10.99', port: 5060 } },
  ]));
  const m = new SipManager({ sip: { bindAddress: '192.168.10.10', port: 5060, phone: [{ key: 'tardis', aor: 'doctorwho@tardis.org' }] },
    logger: createLogger({ level: 'ERROR', stream: { write() {} } }), stateDir: dir, createSocket: () => ({ on() {}, once() {}, off() {}, bind: (p, a, cb) => cb(), close() {}, send() {} }) });
  await m.start();
  assert.equal(m.phoneState('tardis').registered, true);
  assert.deepEqual([...m.registrar.aors.keys()], ['doctorwho@tardis.org']);
  m.stop();
});
