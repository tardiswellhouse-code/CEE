// SIP registrar (RFC 3261 §10.3), deliberately minimal (decisions.md 2026-11-15): one domain, no
// digest challenge (the owner's isolated ATA segment). Bindings are kept in memory and, with a
// storeFile, also on disk (temp + fsync + rename after every change, the HT801's ~1/min refresh
// included) so an engine restart doesn't forget the phone until its next REGISTER
// (decisions.md 2026-11-16). On load, expired bindings are dropped. Disk errors are logged only.
//
// REGISTER handling:
//   - AOR = resolveAor(To URI): the engine's phones (user@domain); null → 404 (§10.3 step 3).
//     Without resolveAor (tests): the To user part.
//   - Contact: * with Expires: 0 removes all bindings of the AOR (§10.3 step 6).
//   - Each Contact's expiry = its ;expires param, else the Expires header, else maxExpirySec.
//     0 removes it; below minExpirySec → 423 Interval Too Brief + Min-Expires (§10.3 step 7);
//     above maxExpirySec → clamped down (allowed by §10.3).
//   - Same Call-ID with a CSeq not higher than the stored one → ignored (out of order, step 7).
//   - 200 OK lists every current binding with its remaining ;expires, plus a Date header.
// Events: 'registered' (aor, binding) when an AOR gets its first binding, 'unregistered'
// (aor, reason) when its last one is removed or expires. Refreshes are silent (logged DEBUG).

import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from '../lib/atomicWrite.js';
import { header, values, parseNameAddr, parseUri, buildResponse as build, randomToken } from './message.js';

// RFC 3261 §8.2.6.2: every final response carries a To tag (the HT801 retries a tagless 200).
const buildResponse = (req, status, opts = {}) => build(req, status, { toTag: randomToken(4), ...opts });

export class Registrar extends EventEmitter {
  constructor({ minExpirySec = 60, maxExpirySec = 3600, logger, now = () => Date.now(), storeFile = null, resolveAor = (uri) => uri.user }) {
    super();
    this.resolveAor = resolveAor;
    this.min = minExpirySec;
    this.max = maxExpirySec;
    this.log = logger;
    this.now = now;
    this.storeFile = storeFile;
    this.aors = new Map(); // aor → Map<contactUri, binding>
    this.saving = null; // the write in flight
    this.saveAgain = false;
  }

  /** Restore bindings saved by a previous run (expired ones are dropped). */
  async load() {
    if (!this.storeFile) return;
    let list;
    try {
      list = JSON.parse(await readFile(this.storeFile, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') this.log?.warn('sip.bindings.loadFailed', { file: this.storeFile, message: err.message });
      return;
    }
    const now = this.now();
    let restored = 0;
    for (const b of Array.isArray(list) ? list : []) {
      if (!b?.aor || !b.contact || !(b.expiresAt > now)) continue;
      // Saved under an older AOR form (e.g. the bare user): file it under today's AOR, or drop it.
      const [user, host = ''] = String(b.aor).split('@');
      const aor = this.resolveAor({ user, host });
      if (!aor) continue;
      const bindings = this.aors.get(aor) ?? new Map();
      this.aors.set(aor, bindings);
      const binding = { ...b, aor };
      binding.timer = setTimeout(() => this.#expire(aor, b.contact), b.expiresAt - now);
      binding.timer.unref?.();
      bindings.set(b.contact, binding);
      restored++;
    }
    if (restored) this.log?.info('sip.bindings.restored', { bindings: restored, aors: [...this.aors.keys()] });
  }

  /** Write the bindings; writes are coalesced (one in flight, at most one more queued). */
  #save() {
    if (!this.storeFile) return;
    if (this.saving) {
      this.saveAgain = true;
      return;
    }
    const list = [...this.aors.values()].flatMap((m) => [...m.values()]).map(({ timer, ...b }) => b);
    this.saving = writeFileAtomic(this.storeFile, JSON.stringify(list), { mode: 0o600 })
      .catch((err) => this.log?.warn('sip.bindings.saveFailed', { file: this.storeFile, message: err.message }))
      .finally(() => {
        this.saving = null;
        if (this.saveAgain) {
          this.saveAgain = false;
          this.#save();
        }
      });
  }

  /** Resolves when no write is pending (tests, shutdown). */
  async flush() {
    while (this.saving) await this.saving;
  }

  /** Current bindings of an AOR (array, possibly empty). */
  lookup(aor) {
    return [...(this.aors.get(aor)?.values() ?? [])];
  }

  /** Handle a REGISTER; returns the response to send. */
  handleRegister(req, rinfo) {
    let aor;
    try {
      const to = parseUri(parseNameAddr(header(req, 'to')).uri);
      if (!to.user) return buildResponse(req, 404, { reason: 'No user in To' });
      aor = this.resolveAor(to);
      if (!aor) {
        this.log?.warn('sip.register.unknownAor', { to: `${to.user}@${to.host}`, from: `${rinfo.address}:${rinfo.port}` });
        return buildResponse(req, 404);
      }
    } catch {
      return buildResponse(req, 400, { reason: 'Bad To' });
    }

    const exHeader = header(req, 'expires');
    const defaultExpires = exHeader !== undefined && /^\d+$/.test(exHeader) ? Number(exHeader) : this.max;
    const rawContacts = values(req, 'contact');
    const contacts = rawContacts.map(parseNameAddr);
    const callId = header(req, 'call-id');
    const cseq = Number(header(req, 'cseq').split(/\s+/)[0]);
    const had = this.aors.get(aor)?.size ?? 0;

    if (contacts.some((c) => c.star)) {
      if (contacts.length !== 1 || defaultExpires !== 0) return buildResponse(req, 400, { reason: 'Contact * needs Expires: 0' });
      this.#removeAll(aor, 'unregister *');
      this.#save();
      return this.#ok(req, aor, had);
    }

    for (const c of contacts) {
      const exp = c.params.expires !== undefined && /^\d+$/.test(c.params.expires) ? Number(c.params.expires) : defaultExpires;
      if (exp !== 0 && exp < this.min) {
        return buildResponse(req, 423, { headers: [['min-expires', String(this.min)]] });
      }
    }

    const bindings = this.aors.get(aor) ?? new Map();
    this.aors.set(aor, bindings);
    for (const [i, c] of contacts.entries()) {
      const exp = Math.min(this.max, c.params.expires !== undefined && /^\d+$/.test(c.params.expires) ? Number(c.params.expires) : defaultExpires);
      const existing = bindings.get(c.uri);
      if (existing && existing.callId === callId && cseq <= existing.cseq) {
        this.log?.debug('sip.register.outOfOrder', { aor, contact: c.uri, cseq });
        continue;
      }
      if (existing) clearTimeout(existing.timer);
      if (exp === 0) {
        bindings.delete(c.uri);
        continue;
      }
      const binding = {
        // Header params as registered, minus expires (RFC 5626 §6: the UA recognises its binding in
        // the 200 by reg-id / +sip.instance; the HT801 re-registers every few seconds without them).
        contactParams: contactParamText(rawContacts[i]),
        aor, contact: c.uri, callId, cseq, expiresAt: this.now() + exp * 1000,
        source: { address: rinfo.address, port: rinfo.port, ...(rinfo.via ? { via: rinfo.via } : {}) }, userAgent: header(req, 'user-agent') ?? '',
      };
      binding.timer = setTimeout(() => this.#expire(aor, c.uri), exp * 1000);
      binding.timer.unref?.(); // never keeps the process alive by itself
      bindings.set(c.uri, binding);
      this.log?.debug(existing ? 'sip.register.refresh' : 'sip.register.binding', { aor, contact: c.uri, expires: exp });
    }
    if (bindings.size === 0) this.aors.delete(aor);
    this.#save();
    return this.#ok(req, aor, had);
  }

  #ok(req, aor, had) {
    const now = this.now();
    const current = this.lookup(aor);
    const res = buildResponse(req, 200, {
      headers: [
        ...current.map((b) => ['contact', `<${b.contact}>${b.contactParams};expires=${Math.max(0, Math.round((b.expiresAt - now) / 1000))}`]),
        // Also as an Expires header: some UAs (Grandstream among them) read only the header.
        ...(current.length ? [['expires', String(Math.max(0, Math.round((current[0].expiresAt - now) / 1000)))]] : []),
        ['date', new Date(now).toUTCString()],
      ],
    });
    if (had === 0 && current.length > 0) {
      this.log?.info('sip.registered', { aor, contact: current[0].contact, source: current[0].source, userAgent: current[0].userAgent });
      this.emit('registered', aor, current[0]);
    } else if (had > 0 && current.length === 0) {
      this.log?.info('sip.unregistered', { aor, reason: 'unregister' });
      this.emit('unregistered', aor, 'unregister');
    }
    return res;
  }

  #expire(aor, contact) {
    const bindings = this.aors.get(aor);
    if (!bindings?.delete(contact)) return;
    this.#save();
    if (bindings.size === 0) {
      this.aors.delete(aor);
      this.log?.warn('sip.unregistered', { aor, reason: 'expired' });
      this.emit('unregistered', aor, 'expired');
    }
  }

  #removeAll(aor, reason) {
    const bindings = this.aors.get(aor);
    if (!bindings) return;
    for (const b of bindings.values()) clearTimeout(b.timer);
    this.aors.delete(aor);
    this.log?.debug('sip.register.removeAll', { aor, reason });
  }

  stop() {
    for (const b of this.aors.values()) for (const x of b.values()) clearTimeout(x.timer);
    this.aors.clear();
  }
}

/** The raw ";a=b;c" text after a Contact's <uri>, with any expires param removed. */
export function contactParamText(raw) {
  const lt = raw.indexOf('<');
  const gt = lt >= 0 ? raw.indexOf('>', lt) : -1; // the addr's own '>' (params may contain "<urn:…>")
  const tail = gt >= 0 ? raw.slice(gt + 1) : '';
  return tail.replace(/;\s*expires\s*=\s*[^;]*/gi, '').trim();
}
