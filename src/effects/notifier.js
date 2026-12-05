// Email notifier for SEND_EMAIL (spec §30.2; decisions.md 2026-11-16): nodemailer over SMTP,
// with a disk spool so an alarm raised while the wellhouse Wi-Fi is down (or just before a power
// cut) is still delivered later.
//
// send(msg): the message is written to <stateDir>/mail/<id>.json first (temp + fsync + rename),
// then delivered by a single worker, oldest first. Delivered → the file is deleted. Failed →
// retried after 1, 2, 5, 10, 30 min, then every 30 min. A message is dropped (ERROR) only when it
// is older than spoolMaxAgeHours AND has had at least MIN_ATTEMPTS tries — the Pi has no RTC, so
// after a long power cut the wall clock can jump forward at NTP sync and make a fresh message look
// old. start() picks up whatever a previous run left in the spool.
// [smtp] enabled = false → messages are logged as email.skipped and never spooled.

import { mkdir, readdir, readFile, rm, rename } from 'node:fs/promises';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { writeFileAtomic } from '../lib/atomicWrite.js';

export const BACKOFF_MIN = [1, 2, 5, 10, 30]; // then 30 min forever (until dropped)
export const MIN_ATTEMPTS = 10;

const realClock = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t) };

export function smtpTransportOptions(smtp) {
  return {
    host: smtp.host,
    port: smtp.port,
    secure: smtp.port === 465, // implicit TLS; otherwise STARTTLS, required (Gmail: 587)
    requireTLS: smtp.port !== 465,
    auth: { user: smtp.user, pass: smtp.password },
    connectionTimeout: 15000,
    greetingTimeout: 10000,
    socketTimeout: 30000,
  };
}

/**
 * @param {object} o
 * @param {object} o.smtp       hardware.ini [smtp] (+ password from secrets.ini)
 * @param {string} o.stateDir   [system] stateDir
 * @param {object} o.logger
 * @param {(opts: object) => {sendMail(m: object): Promise<object>, close?(): void}} [o.createTransport]
 * @param {{now(): number, setTimeout: Function, clearTimeout: Function}} [o.clock]
 */
export function createNotifier({ smtp, stateDir, spoolDir = null, adoptDir = null, logger, createTransport = (opts) => nodemailer.createTransport(opts), clock = realClock }) {
  const log = logger.child ? logger.child({ module: 'email' }) : logger;
  // spoolDir: this account's spool (decisions.md 2026-12-04: <stateDir>/mail/<account>); adoptDir: an older
  // spool whose messages this one takes over at start (the single-account <stateDir>/mail).
  const dir = spoolDir ?? path.join(stateDir, 'mail');
  const queue = new Map(); // id → entry
  let transport = null;
  let timer = null;
  let busy = false;
  let stopped = false;
  let seq = 0;

  const fileOf = (id) => path.join(dir, `${id}.json`);

  async function persist(entry) {
    try {
      await writeFileAtomic(fileOf(entry.id), JSON.stringify(entry), { mode: 0o600 });
      return true;
    } catch (err) {
      log.error('email.spoolFailed', { id: entry.id, err }); // still delivered from memory
      return false;
    }
  }

  function schedule() {
    if (stopped) return;
    if (timer) clock.clearTimeout(timer);
    timer = null;
    if (busy || queue.size === 0) return;
    const next = Math.min(...[...queue.values()].map((e) => e.nextAt));
    timer = clock.setTimeout(() => {
      timer = null;
      work();
    }, Math.max(0, next - clock.now()));
    timer.unref?.();
  }

  async function work() {
    if (busy || stopped) return;
    const now = clock.now();
    const due = [...queue.values()].filter((e) => e.nextAt <= now).sort((a, b) => a.queuedAt - b.queuedAt || a.id.localeCompare(b.id))[0];
    if (!due) return schedule();
    busy = true;
    try {
      await deliver(due);
    } finally {
      busy = false;
    }
    if (!stopped) work();
  }

  async function deliver(entry) {
    transport ??= createTransport(smtpTransportOptions(smtp));
    entry.attempts++;
    try {
      const info = await transport.sendMail({ from: smtp.from, to: entry.to, subject: entry.subject, text: entry.body, date: new Date(entry.queuedAt) });
      queue.delete(entry.id);
      await rm(fileOf(entry.id), { force: true }).catch(() => {});
      log.info('email.sent', { id: entry.id, to: entry.to, subject: entry.subject, attempts: entry.attempts, response: String(info?.response ?? '').slice(0, 120) });
    } catch (err) {
      const now = clock.now();
      const ageH = (now - entry.queuedAt) / 3600000;
      if (ageH > smtp.spoolMaxAgeHours && entry.attempts >= MIN_ATTEMPTS) {
        queue.delete(entry.id);
        await rm(fileOf(entry.id), { force: true }).catch(() => {});
        log.error('email.dropped', { id: entry.id, to: entry.to, subject: entry.subject, attempts: entry.attempts, ageHours: Math.round(ageH * 10) / 10, message: err.message });
        return;
      }
      const waitMin = BACKOFF_MIN[Math.min(entry.attempts - 1, BACKOFF_MIN.length - 1)];
      entry.nextAt = now + waitMin * 60000;
      entry.lastError = err.message;
      await persist(entry);
      log.warn('email.retry', { id: entry.id, subject: entry.subject, attempts: entry.attempts, inMin: waitMin, message: err.message });
      transport?.close?.();
      transport = null; // a fresh connection next time
    }
  }

  return {
    enabled: smtp.enabled,

    /** Load messages a previous run left in the spool and start delivering. */
    async start() {
      if (!smtp.enabled) return;
      try {
        await mkdir(dir, { recursive: true });
      } catch (err) {
        // e.g. a hand-run engine before systemd has created /var/lib/tardis: mail still goes out,
        // just without the disk spool. Email must never stop the engine.
        log.error('email.spoolUnavailable', { dir, message: err.message });
        return;
      }
      if (adoptDir) {
        for (const f of (await readdir(adoptDir).catch(() => [])).filter((n) => n.endsWith('.json'))) {
          await rename(path.join(adoptDir, f), path.join(dir, f)).catch((err) => log.warn('email.spoolBad', { file: f, message: err.message }));
        }
      }
      for (const f of (await readdir(dir)).filter((n) => n.endsWith('.json'))) {
        try {
          const e = JSON.parse(await readFile(path.join(dir, f), 'utf8'));
          if (e?.id && e.to) queue.set(e.id, { ...e, nextAt: clock.now() });
        } catch (err) {
          log.warn('email.spoolBad', { file: f, message: err.message });
        }
      }
      if (queue.size) log.info('email.spoolResumed', { messages: queue.size });
      schedule();
    },

    /** SEND_EMAIL: spool, then deliver. Never rejects. */
    async send({ to, subject, body }) {
      if (!smtp.enabled) {
        log.info('email.skipped', { to, subject, reason: 'email disabled or simulated' });
        return;
      }
      const now = clock.now();
      const id = `${now}-${process.pid}-${++seq}`;
      const entry = { id, queuedAt: now, to, subject, body, attempts: 0, nextAt: now };
      queue.set(id, entry);
      await persist(entry);
      log.info('email.queued', { id, to, subject });
      schedule();
    },

    /** Pending messages (diagnostics, tests). */
    pending() {
      return [...queue.values()].map(({ id, to, subject, attempts, nextAt }) => ({ id, to, subject, attempts, nextAt }));
    },

    stop() {
      stopped = true;
      if (timer) clock.clearTimeout(timer);
      timer = null;
      transport?.close?.();
    },
  };
}
