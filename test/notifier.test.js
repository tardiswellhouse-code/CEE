import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createNotifier, smtpTransportOptions, MIN_ATTEMPTS } from '../src/effects/notifier.js';
import { createLogger } from '../src/lib/logger.js';

let base;
let n = 0;
before(async () => { base = await mkdtemp(path.join(tmpdir(), 'tardis-mail-')); });
after(() => rm(base, { recursive: true, force: true }));

const SMTP = { enabled: true, host: 'smtp.gmail.com', port: 587, user: 'pi@example.com', from: 'pi@example.com', password: 'x', spoolMaxAgeHours: 24 };

function clock() {
  let now = Date.UTC(2026, 10, 16, 12, 0, 0);
  const timers = new Set();
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const t = { fn, at: now + ms }; timers.add(t); return t; },
    clearTimeout: (t) => timers.delete(t),
    /** Move time on and run due timers (and the async work they start). */
    async advance(ms) {
      now += ms;
      for (const t of [...timers].filter((x) => x.at <= now)) { timers.delete(t); t.fn(); }
      await new Promise((r) => setTimeout(r, 40)); // real fs I/O (temp + fsync + rename) settles
    },
  };
}

/** A transport that fails while `down` is true. */
function transport() {
  const t = { sent: [], down: false, opts: null, closed: 0 };
  t.create = (opts) => { t.opts = opts; return { sendMail: async (m) => { if (t.down) throw new Error('getaddrinfo ENOTFOUND smtp.gmail.com'); t.sent.push(m); return { response: '250 OK' }; }, close: () => t.closed++ }; };
  return t;
}

async function setup(smtp = SMTP) {
  const stateDir = path.join(base, `s${n++}`);
  const entries = [];
  const logger = createLogger({ level: 'DEBUG', stream: { write: (s) => entries.push(JSON.parse(s)) } });
  const c = clock();
  const t = transport();
  const make = () => createNotifier({ smtp, stateDir, logger, clock: c, createTransport: t.create });
  const nt = make();
  await nt.start();
  const spool = async () => (await readdir(path.join(stateDir, 'mail')).catch(() => [])).filter((f) => f.endsWith('.json'));
  const ev = (name) => entries.filter((e) => e.event === name);
  return { nt, make, c, t, spool, ev, stateDir };
}

test('Gmail transport options: STARTTLS required on 587, implicit TLS on 465', () => {
  assert.deepEqual([smtpTransportOptions(SMTP).secure, smtpTransportOptions(SMTP).requireTLS], [false, true]);
  assert.deepEqual([smtpTransportOptions({ ...SMTP, port: 465 }).secure, smtpTransportOptions({ ...SMTP, port: 465 }).requireTLS], [true, false]);
  assert.deepEqual(smtpTransportOptions(SMTP).auth, { user: 'pi@example.com', pass: 'x' });
});

test('send: spooled to disk first, delivered, spool file removed', async () => {
  const s = await setup();
  const p = s.nt.send({ to: 'me@example.com', subject: 'Pump alarm', body: 'pump ran 30 min' });
  await p;
  await s.c.advance(0);
  assert.equal(s.t.sent.length, 1);
  assert.deepEqual([s.t.sent[0].to, s.t.sent[0].subject, s.t.sent[0].text, s.t.sent[0].from], ['me@example.com', 'Pump alarm', 'pump ran 30 min', 'pi@example.com']);
  assert.deepEqual(await s.spool(), []);
  assert.equal(s.ev('email.sent').length, 1);
});

test('offline: retried with backoff (1, 2, 5 min), stays spooled, delivered once the link is back', async () => {
  const s = await setup();
  s.t.down = true;
  await s.nt.send({ to: 'me@example.com', subject: 'Freeze', body: 'well 1 °C' });
  await s.c.advance(0);
  assert.equal(s.ev('email.retry').at(-1).inMin, 1);
  assert.equal((await s.spool()).length, 1);
  await s.c.advance(60000);
  assert.equal(s.ev('email.retry').at(-1).inMin, 2);
  await s.c.advance(120000);
  assert.equal(s.ev('email.retry').at(-1).inMin, 5);
  s.t.down = false;
  await s.c.advance(5 * 60000);
  assert.equal(s.t.sent.length, 1);
  assert.equal(s.t.sent[0].date.getTime(), Date.UTC(2026, 10, 16, 12, 0, 0)); // Date: when it was queued
  assert.deepEqual(await s.spool(), []);
});

test('restart: a message left in the spool by a previous run is sent at start', async () => {
  const s = await setup();
  s.t.down = true;
  await s.nt.send({ to: 'me@example.com', subject: 'Before the power cut', body: '' });
  await s.c.advance(0);
  s.nt.stop();
  s.t.down = false;
  const again = s.make();
  await again.start();
  await s.c.advance(0);
  assert.deepEqual(s.t.sent.map((m) => m.subject), ['Before the power cut']);
  assert.equal(s.ev('email.spoolResumed').length, 1);
  assert.deepEqual(await s.spool(), []);
  again.stop();
});

test('dropped only when older than spoolMaxAgeHours AND tried MIN_ATTEMPTS times', async () => {
  const s = await setup({ ...SMTP, spoolMaxAgeHours: 1 });
  s.t.down = true;
  await s.nt.send({ to: 'me@example.com', subject: 'Old', body: '' });
  await s.c.advance(0);
  await s.c.advance(2 * 3600000); // older than 1 h, but only a couple of attempts
  assert.equal(s.ev('email.dropped').length, 0);
  for (let i = 0; i < MIN_ATTEMPTS + 2 && !s.ev('email.dropped').length; i++) await s.c.advance(30 * 60000);
  assert.equal(s.ev('email.dropped').length, 1);
  assert.deepEqual(await s.spool(), []);
});

test('disabled: logged as skipped, nothing spooled or sent; a corrupt spool file is skipped', async () => {
  const s = await setup({ ...SMTP, enabled: false });
  await s.nt.send({ to: 'me@example.com', subject: 'x', body: '' });
  assert.equal(s.ev('email.skipped').length, 1);
  assert.deepEqual([await s.spool(), s.t.sent.length], [[], 0]);

  const s2 = await setup();
  await mkdir(path.join(s2.stateDir, 'mail'), { recursive: true });
  await writeFile(path.join(s2.stateDir, 'mail', 'bad.json'), '{not json');
  const again = s2.make();
  await again.start();
  assert.equal(s2.ev('email.spoolBad').length, 1);
  again.stop();
});

test('spool directory unusable: ERROR logged, mail still sent from memory, engine not stopped', async () => {
  const entries = [];
  const logger = createLogger({ level: 'DEBUG', stream: { write: (s) => entries.push(JSON.parse(s)) } });
  const blocker = path.join(base, `blocker${n++}`);
  await writeFile(blocker, 'a file, not a directory');
  const c = clock();
  const t = transport();
  const nt = createNotifier({ smtp: SMTP, stateDir: blocker, logger, clock: c, createTransport: t.create });
  await nt.start(); // must not throw
  await nt.send({ to: 'me@example.com', subject: 'still works', body: '' });
  await c.advance(0);
  assert.deepEqual(t.sent.map((m) => m.subject), ['still works']);
  assert.equal(entries.filter((e) => e.event === 'email.spoolUnavailable').length, 1);
  assert.equal(entries.filter((e) => e.event === 'email.spoolFailed').length, 1);
  nt.stop();
});
