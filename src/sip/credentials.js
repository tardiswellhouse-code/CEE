// SIP credentials by AOR (decisions.md 2026-11-18): set from /config (write-only), kept as digest
// hashes only — HA1 = H(user ":" realm ":" password) for each algorithm we offer (RFC 7616
// §3.4.2) — never the password. File: <stateDir>/sip-credentials.ini (outside the Samba share),
// mode 0600, written temp + fsync + rename:
//
//   [200@tardisoutside.com]
//   realm = tardis
//   ha1.SHA-256 = …
//   ha1.MD5 = …
//
// The user in HA1 is the AOR's user part (what a softphone sends as its auth username). A
// realm change makes the stored hashes useless: those AORs then count as "not set" (WARN).
//
// Trunks (we are the client there, answering the provider's challenge with a realm we only learn
// then) need the password itself: kept as `[trunk.<name>] password = …` in the same file (0600,
// outside the share, never shown back) — the same exposure as /etc/cee/secrets.ini.

import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { parseIni } from '../core/iniParser.js';
import { writeFileAtomic } from '../lib/atomicWrite.js';
import { OFFERED } from './digest.js';

const HASH = { 'SHA-256': 'sha256', MD5: 'md5' };
export const AOR_RE = /^[A-Za-z0-9._~!$&'()*+,;=%-]+(@[A-Za-z0-9.-]+)?$/;
export const userOf = (aor) => aor.split('@')[0];

export class CredentialStore {
  constructor({ file = null, realm, logger }) {
    Object.assign(this, { file, realm, log: logger });
    this.entries = new Map(); // aor → { realm, ha1: { alg: hex } }
    this.trunks = new Map(); // trunk name → password
  }

  async load() {
    if (!this.file) return;
    let text;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') this.log?.warn('sip.credentials.loadFailed', { file: this.file, message: err.message });
      return;
    }
    for (const s of parseIni(text, this.file).sections) {
      const t = /^trunk\.(.+)$/.exec(s.name);
      if (t) {
        const pw = s.entries.find((e) => e.key.toLowerCase() === 'password')?.value;
        if (pw) this.trunks.set(t[1], pw);
        continue;
      }
      const get = (k) => s.entries.find((e) => e.key.toLowerCase() === k.toLowerCase())?.value;
      const ha1 = Object.fromEntries(OFFERED.map((a) => [a, get(`ha1.${a}`)]).filter(([, v]) => /^[0-9a-f]+$/.test(v ?? '')));
      this.entries.set(s.name, { realm: get('realm'), ha1 });
    }
    const stale = [...this.entries].filter(([, e]) => e.realm !== this.realm).map(([a]) => a);
    if (stale.length) this.log?.warn('sip.credentials.realmChanged', { aors: stale, realm: this.realm, hint: 'set these passwords again in /config' });
  }

  /** HA1 for this AOR and algorithm (undefined: not set, or set under another realm). */
  ha1(aor, algorithm) {
    const e = this.entries.get(aor);
    return e && e.realm === this.realm ? e.ha1[algorithm] : undefined;
  }

  /** The AORs with a usable password (for /config's "set" markers; never the hashes). */
  setAors() {
    return [...this.entries.keys()].filter((a) => this.has(a));
  }

  has(aor) {
    return OFFERED.some((a) => this.ha1(aor, a) !== undefined);
  }

  /** Set (password non-empty) or clear (empty / null) an AOR's password; saved at once. */
  async set(aor, password) {
    if (!AOR_RE.test(aor ?? '')) throw new Error(`not an AOR: ${aor}`);
    if (password) {
      const ha1 = Object.fromEntries(OFFERED.map((a) => [a, createHash(HASH[a]).update(`${userOf(aor)}:${this.realm}:${password}`, 'utf8').digest('hex')]));
      this.entries.set(aor, { realm: this.realm, ha1 });
    } else {
      this.entries.delete(aor);
    }
    await this.#save();
    this.log?.info(password ? 'sip.credentials.set' : 'sip.credentials.cleared', { aor }); // never the password
  }

  /** A trunk's password (undefined: not set). */
  trunkPassword(name) {
    return this.trunks.get(name);
  }

  /** The trunks with a password set. */
  setTrunks() {
    return [...this.trunks.keys()];
  }

  /** Set (non-empty) or clear a trunk's password; saved at once. */
  async setTrunk(name, password) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name ?? '')) throw new Error(`not a trunk name: ${name}`);
    if (/[\r\n]/.test(password ?? '')) throw new Error('a password cannot contain a line break');
    if (password) this.trunks.set(name, password);
    else this.trunks.delete(name);
    await this.#save();
    this.log?.info(password ? 'sip.credentials.set' : 'sip.credentials.cleared', { trunk: name }); // never the password
  }

  async #save() {
    if (!this.file) return;
    const body = [...this.entries].map(([aor, e]) => [`[${aor}]`, `realm = ${e.realm}`, ...Object.entries(e.ha1).map(([a, h]) => `ha1.${a} = ${h}`)].join('\n'));
    // A trunk password is written as-is; ' #' would start an INI comment, so it is escaped (\#).
    for (const [name, pw] of this.trunks) body.push(`[trunk.${name}]\npassword = ${pw.replace(/(^|\s)#/g, '$1\\#')}`);
    const text = ['# Written by cee (/config). Phones: digest hashes (HA1) only. Trunks: the password (needed to answer a provider).', ...body].join('\n\n');
    await writeFileAtomic(this.file, `${text}\n`, { mode: 0o600 });
  }
}
