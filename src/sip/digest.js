// SIP digest authentication, UAS / registrar side (decisions.md 2026-11-18), for requests arriving
// on the LAN listener. RFC 3261 §22 (the framework: 401 + WWW-Authenticate, Authorization on the
// retry), RFC 7616 (the digest computation, SHA-256) and RFC 8760 (SIP may use SHA-256 and
// SHA-512/256 besides MD5; a UAS offers one WWW-Authenticate per algorithm, preferred first, §2.3).
//
// We offer SHA-256, then MD5, both with qop="auth" (RFC 7616 §3.3). With qop=auth:
//   HA1 = H(username ":" realm ":" password)
//   HA2 = H(method ":" digest-uri)
//   response = H(HA1 ":" nonce ":" nc ":" cnonce ":" qop ":" HA2)          (RFC 7616 §3.4.1–3.4.3)
// "-sess" algorithms and auth-int are not offered and are refused.
//
// Nonces are stateless: <hex seconds>.<random>.<HMAC of both with a per-run key>. One older than
// nonceTtlSec is answered with a new challenge carrying stale=true (RFC 7616 §3.3), so the UA
// retries with the same password without asking anyone. nc must grow per nonce (replay guard).
// Several failures from one address lock it out for a while (WARN logged).

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const HASH = { 'SHA-256': 'sha256', MD5: 'md5' };
export const OFFERED = ['SHA-256', 'MD5']; // preferred first (RFC 8760 §2.3)

/** Parse one `Digest k=v, k="v", …` credentials or challenge value (RFC 7616 §3.4). */
export function parseDigest(value) {
  const m = /^\s*Digest\s+(.*)$/is.exec(value ?? '');
  if (!m) return null;
  const out = {};
  for (const mm of m[1].matchAll(/([A-Za-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g)) {
    out[mm[1].toLowerCase()] = mm[2] !== undefined ? mm[2].replace(/\\(.)/g, '$1') : mm[3];
  }
  return out;
}

const h = (alg, text) => createHash(HASH[alg]).update(text, 'utf8').digest('hex');

/** The expected response for qop=auth; from the password, or from a stored HA1. */
export function digestResponse({ algorithm = 'MD5', username, realm, password, ha1: storedHa1, method, uri, nonce, nc, cnonce, qop = 'auth' }) {
  const ha1 = storedHa1 ?? h(algorithm, `${username}:${realm}:${password}`);
  const ha2 = h(algorithm, `${method}:${uri}`);
  return h(algorithm, `${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`);
}

export class DigestAuth {
  /**
   * @param {object} o
   * @param {string} o.realm
   */
  constructor({ realm, nonceTtlSec = 300, now = () => Date.now(), key = randomBytes(32),
    maxFailures = 5, failWindowSec = 60, lockoutSec = 300 }) {
    Object.assign(this, { realm, nonceTtlSec, now, key, maxFailures, failWindowSec, lockoutSec });
    this.nc = new Map(); // nonce → last nc seen
    this.failures = new Map(); // address → { count, since, lockedUntil }
  }

  #mac(text) {
    return createHmac('sha256', this.key).update(text).digest('hex').slice(0, 24);
  }

  nonce() {
    const body = `${Math.floor(this.now() / 1000).toString(16)}.${randomBytes(8).toString('hex')}`;
    return `${body}.${this.#mac(body)}`;
  }

  /** 'ok' | 'stale' | 'bad' */
  checkNonce(n) {
    const m = /^([0-9a-f]+)\.([0-9a-f]{16})\.([0-9a-f]{24})$/.exec(n ?? '');
    if (!m) return 'bad';
    const want = Buffer.from(this.#mac(`${m[1]}.${m[2]}`));
    if (!timingSafeEqual(want, Buffer.from(m[3]))) return 'bad';
    return this.now() / 1000 - parseInt(m[1], 16) > this.nonceTtlSec ? 'stale' : 'ok';
  }

  /** WWW-Authenticate values: one per offered algorithm, same nonce. */
  challenge({ stale = false } = {}) {
    const nonce = this.nonce();
    return OFFERED.map((a) => `Digest realm="${this.realm}", nonce="${nonce}", algorithm=${a}, qop="auth"${stale ? ', stale=true' : ''}`);
  }

  /** Is this address locked out after repeated failures? */
  locked(address) {
    const f = this.failures.get(address);
    return Boolean(f?.lockedUntil && f.lockedUntil > this.now());
  }

  #fail(address) {
    const t = this.now();
    let f = this.failures.get(address);
    if (!f || t - f.since > this.failWindowSec * 1000) f = { count: 0, since: t, lockedUntil: 0 };
    f.count++;
    if (f.count >= this.maxFailures) f.lockedUntil = t + this.lockoutSec * 1000;
    this.failures.set(address, f);
    return f.lockedUntil > t;
  }

  /**
   * Check a request's Authorization header(s) against the credentials of the identity it claims
   * (the AOR in To for REGISTER, in From for INVITE): `user` is that AOR's user part (the auth
   * username), `ha1Of(algorithm)` its stored HA1 (undefined: no password set).
   * → { ok: true, user } | { ok: false, reason, stale?: true, locked?: true }
   *   reason: 'none' (no credentials for our realm) | 'stale' | 'bad' (malformed, wrong password,
   *   unknown user, replay)
   */
  verify(req, address, { user, ha1Of }) {
    if (this.locked(address)) return { ok: false, reason: 'locked', locked: true };
    const creds = (req.headers.get?.('authorization') ?? [])
      .map(parseDigest).filter((c) => c && c.realm === this.realm);
    if (!creds.length) return { ok: false, reason: 'none' };
    const c = creds[0];
    const bad = (why) => ({ ok: false, reason: 'bad', why, locked: this.#fail(address) || undefined });
    const algorithm = c.algorithm ?? 'MD5'; // absent = MD5 (RFC 7616 §3.4)
    const alg = Object.keys(HASH).find((a) => a.toLowerCase() === algorithm.toLowerCase());
    if (!alg) return bad(`algorithm ${algorithm} not offered`);
    if (!c.username || !c.uri || !c.nonce || !c.response) return bad('incomplete credentials');
    if (c.qop !== 'auth' || !c.nc || !c.cnonce || !/^[0-9a-f]{8}$/i.test(c.nc)) return bad('qop=auth with nc and cnonce required');
    if (c.uri !== req.uri) return bad(`digest uri ${c.uri} is not the Request-URI ${req.uri}`);
    const nonce = this.checkNonce(c.nonce);
    if (nonce === 'bad') return bad('not our nonce');
    if (nonce === 'stale') return { ok: false, reason: 'stale', stale: true };
    if (c.username !== user) return bad(`username ${c.username} is not the user of the AOR claimed (${user})`);
    const ha1 = ha1Of(alg);
    if (ha1 === undefined) return bad(`no password set for ${user}`);
    const want = digestResponse({ algorithm: alg, ha1, method: req.method,
      uri: c.uri, nonce: c.nonce, nc: c.nc, cnonce: c.cnonce });
    const got = String(c.response).toLowerCase();
    if (got.length !== want.length || !timingSafeEqual(Buffer.from(got), Buffer.from(want))) return bad('wrong password');
    const nc = parseInt(c.nc, 16);
    if (nc <= (this.nc.get(c.nonce) ?? 0)) return bad('nonce count not increasing (replay)');
    this.nc.set(c.nonce, nc);
    if (this.nc.size > 1000) for (const k of [...this.nc.keys()].slice(0, 500)) this.nc.delete(k);
    this.failures.delete(address);
    return { ok: true, user: c.username, algorithm: alg };
  }
}

// ---------------------------------------------------------------- client side (trunks)

/**
 * Answer a 401 / 407 challenge (RFC 3261 §22.2–22.3): from the WWW-Authenticate / Proxy-Authenticate
 * values, pick the best algorithm we can do (SHA-256 before MD5, RFC 8760 §2.3 — the server lists
 * its preference; we only skip what we can't do), and build the Authorization value. With qop=auth
 * offered: cnonce + nc (RFC 7616 §3.4); without qop: the RFC 2069 form H(HA1:nonce:HA2).
 * → { value, algorithm, realm, nonce } or null (no Digest challenge we can answer).
 */
export function authorize({ challenges, method, uri, user, password, nc = 1, cnonce = randomBytes(8).toString('hex') }) {
  const parsed = challenges.map(parseDigest).filter(Boolean)
    .filter((c) => c.nonce && c.realm !== undefined && HASH[(c.algorithm ?? 'MD5').toUpperCase() === 'SHA-256' ? 'SHA-256' : (c.algorithm ?? 'MD5').toUpperCase()]);
  if (!parsed.length) return null;
  const algOf = (c) => ((c.algorithm ?? 'MD5').toUpperCase() === 'SHA-256' ? 'SHA-256' : 'MD5');
  const c = parsed.find((x) => algOf(x) === 'SHA-256') ?? parsed[0];
  const algorithm = algOf(c);
  const qops = String(c.qop ?? '').split(',').map((q) => q.trim().toLowerCase()).filter(Boolean);
  const q = (s) => `"${String(s).replace(/(["\\])/g, '\\$1')}"`;
  const parts = [`username=${q(user)}`, `realm=${q(c.realm)}`, `nonce=${q(c.nonce)}`, `uri=${q(uri)}`];
  let response;
  if (qops.includes('auth')) {
    const ncHex = nc.toString(16).padStart(8, '0');
    response = digestResponse({ algorithm, username: user, realm: c.realm, password, method, uri, nonce: c.nonce, nc: ncHex, cnonce });
    parts.push(`response=${q(response)}`, `algorithm=${algorithm}`, 'qop=auth', `nc=${ncHex}`, `cnonce=${q(cnonce)}`);
  } else {
    const ha1 = h(algorithm, `${user}:${c.realm}:${password}`);
    response = h(algorithm, `${ha1}:${c.nonce}:${h(algorithm, `${method}:${uri}`)}`);
    parts.push(`response=${q(response)}`, `algorithm=${algorithm}`);
  }
  if (c.opaque !== undefined) parts.push(`opaque=${q(c.opaque)}`);
  return { value: `Digest ${parts.join(', ')}`, algorithm, realm: c.realm, nonce: c.nonce };
}
