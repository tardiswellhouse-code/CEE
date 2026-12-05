// Email in (decisions.md 2026-11-17): checks a POP3 mailbox every pollSec and publishes each new
// message as an event on the input pop3.inbox — { value: subject, subject, from, fromAddress, to,
// body, date } — for event rules (match.N.field = subject / from / body …, pattern = …).
// Each message's UIDL is remembered in <stateDir>/pop3-seen.json (temp + rename), so nothing fires
// twice; on the very first check the mail already there is only marked seen (turning this on
// doesn't fire for old mail). A failed check makes the input stale (wrong password, no network).

import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from '../../lib/atomicWrite.js';
import { fetchNew } from './client.js';
import { parseMessage } from './mime.js';

const KEEP = 2000; // UIDLs remembered (a mailbox rarely holds more for POP)

export function createPop3({ cfg, stateDir, seenFile = 'pop3-seen.json', adoptSeen = null, input, logger, simulate, fetchImpl = fetchNew }) {
  // seenFile: per account (decisions.md 2026-12-04: pop3-seen-<account>.json); adoptSeen: an older list to start from
  const file = stateDir ? path.join(stateDir, seenFile) : null;
  const old = stateDir && adoptSeen ? path.join(stateDir, adoptSeen) : null;
  let seen = null; // Set, or null before the first check
  let timer = null;
  let stopped = false;
  let failing = false;

  async function load() {
    if (!file) return;
    // A list of message ids; anything unreadable or not a list → start fresh (the first check marks what is there).
    const read = async (f) => {
      const v = JSON.parse(await readFile(f, 'utf8'));
      if (!Array.isArray(v)) throw new Error('not a list of message ids');
      return new Set(v);
    };
    try {
      seen = await read(file);
    } catch (err) {
      if (err.code !== 'ENOENT') logger.warn('pop3.stateUnreadable', { file, message: err.message });
      else if (old) { // the single-account list, from before one row per account
        try {
          seen = await read(old);
        } catch (e) {
          if (e.code !== 'ENOENT') logger.warn('pop3.stateUnreadable', { file: old, message: e.message });
        }
      }
      if (seen && !seen.size) seen = null;
    }
  }
  const save = () => (file ? writeFileAtomic(file, JSON.stringify([...seen].slice(-KEEP))) : Promise.resolve());

  // One check at a time: two overlapping would both see the same new mail.
  let running = null;
  const check = () => (running ??= doCheck().finally(() => { running = null; }));

  async function doCheck() {
    const first = seen === null;
    const known = seen ?? new Set();
    let r;
    try {
      r = await fetchImpl({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, useTls: cfg.tls,
        timeoutSec: 30, seen: first ? new Set() : known, limit: first ? 0 : 20 });
    } catch (err) {
      if (!failing) logger.warn('pop3.checkFailed', { host: cfg.host, user: cfg.user, message: err.message });
      failing = true;
      input.stale(true, err.message);
      return;
    }
    if (failing) logger.info('pop3.recovered', { host: cfg.host });
    failing = false;
    input.stale(false);
    if (first) {
      seen = new Set(r.uids); // the mail already there: seen, not fired
      logger.info('pop3.started', { host: cfg.host, user: cfg.user, alreadyThere: r.uids.length });
      return save();
    }
    for (const m of r.messages) {
      known.add(m.uid);
      const msg = parseMessage(m.raw, { maxBodyChars: cfg.maxBodyChars });
      logger.info('pop3.message', { from: msg.fromAddress, subject: msg.subject.slice(0, 120), truncated: m.truncated });
      input.event({ value: msg.subject, ...msg, uid: m.uid });
    }
    // Forget UIDLs no longer in the box (deleted / downloaded by another client), keep the rest.
    const now = new Set(r.uids);
    seen = new Set([...known].filter((u) => now.has(u)));
    if (r.messages.length || seen.size !== known.size) await save();
  }

  function loop() {
    if (stopped) return;
    check().catch((err) => logger.error('pop3.error', { err })).finally(() => {
      if (!stopped) timer = setTimeout(loop, cfg.pollSec * 1000);
    });
  }

  return {
    async start() {
      if (simulate) return void logger.info('pop3.simulated', { host: cfg.host, reason: 'simulated: no mailbox is checked' });
      await load();
      loop();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
    check, // tests
  };
}
