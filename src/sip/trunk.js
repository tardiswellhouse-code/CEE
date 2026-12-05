// A trunk's registration (decisions.md 2026-11-18): we are the UAC registering our account with a
// provider / PBX, so its calls can reach us and ours are accepted. RFC 3261 §10.2:
//   REGISTER sip:<domain>  To = From = <sip:<user>@<domain>>, one Call-ID and From tag for this
//   trunk's life, CSeq rising, Contact <sip:<user>@<our address>:<port>>, Expires.
//   401 / 407 → once per nonce: the same request (CSeq + 1) with Authorization / Proxy-Authorization
//   (digest.js authorize; nc counts per nonce). A second challenge with the same nonce = wrong
//   credentials (stale=true: a fresh nonce, retried).
//   2xx → registered for the expiry the registrar granted (our Contact's ;expires, else Expires),
//   refreshed at 80 % of it (§10.2.4 leaves the timing to the UA).
//   Failure / timeout → unregistered, retried after retrySec (Retry-After if given).
// stop() unregisters (Expires: 0), best effort.

import { authorize } from './digest.js';
import { header, values, parseNameAddr, randomToken } from './message.js';

export class TrunkRegistration {
  /**
   * @param {object} o
   * @param {{name, domain, user, authUser, expirySec}} o.trunk
   * @param {{send(req, dest, done): void}} o.client  ClientTransactions
   * @param {() => ({address, port, via}|null)} o.dest   where the provider is (null: unresolved)
   * @param {() => ({address, port})} o.local            our address / port facing it
   * @param {() => string|undefined} o.password
   * @param {(registered: boolean, info: object) => void} o.onState
   */
  constructor({ trunk, client, dest, local, password, logger, timers = { setTimeout, clearTimeout }, retrySec = 60, onState = () => {} }) {
    Object.assign(this, { trunk, client, dest, local, password, log: logger, timers, retrySec, onState });
    this.callId = `${randomToken(10)}@cee`;
    this.fromTag = randomToken(4);
    this.cseq = 0;
    this.registered = false;
    this.expiresAt = 0;
    this.lastStatus = null;
    this.timer = null;
    this.nc = new Map(); // nonce → count
    this.stopped = false;
  }

  start() {
    this.stopped = false;
    this.#register();
  }

  stop() {
    this.stopped = true;
    this.timers.clearTimeout(this.timer);
    if (this.registered) this.#send(0, null, () => {}); // unregister, best effort
    this.#set(false, { reason: 'stopped' });
  }

  state() {
    return { registered: this.registered, expiresInSec: this.registered ? Math.max(0, Math.round((this.expiresAt - Date.now()) / 1000)) : null, lastStatus: this.lastStatus };
  }

  #set(registered, info) {
    if (registered === this.registered) return;
    this.registered = registered;
    this.onState(registered, info);
  }

  #schedule(sec) {
    this.timers.clearTimeout(this.timer);
    if (this.stopped) return;
    this.timer = this.timers.setTimeout(() => this.#register(), sec * 1000);
    this.timer.unref?.();
  }

  #register() {
    if (this.stopped) return;
    if (!this.dest()) {
      this.log.warn('sip.trunk.unresolved', { trunk: this.trunk.name, retrySec: this.retrySec });
      return this.#schedule(this.retrySec);
    }
    this.#send(this.trunk.expirySec, null, (r) => this.#onResult(r));
  }

  /** Build and send one REGISTER (auth: { header name, value } answering a challenge). */
  #send(expires, auth, done) {
    const t = this.trunk;
    const dest = this.dest();
    if (!dest) return done({ status: 0 });
    const me = this.local(dest);
    const uri = `sip:${t.domain}`;
    const aor = `<sip:${t.user}@${t.domain}>`;
    this.contact = `sip:${t.user}@${me.address}:${me.port}`;
    const headers = new Map([
      ['via', [`SIP/2.0/UDP ${me.address}:${me.port};branch=z9hG4bK${randomToken(8)};rport`]],
      ['max-forwards', ['70']],
      ['from', [`${aor};tag=${this.fromTag}`]],
      ['to', [aor]],
      ['call-id', [this.callId]],
      ['cseq', [`${++this.cseq} REGISTER`]],
      ['contact', [`<${this.contact}>`]],
      ['expires', [String(expires)]],
      ['user-agent', ['cee']],
      ...(auth ? [[auth.name, [auth.value]]] : []),
    ]);
    this.client.send({ type: 'request', method: 'REGISTER', uri, headers, body: '' }, dest, done);
    this.lastRequest = { uri, expires };
  }

  #onResult(r, triedNonce = null, attempts = 0) {
    if (this.stopped) return;
    this.lastStatus = r.status;
    if (r.status === 401 || r.status === 407) {
      const res = r.res;
      // one challenge per header line (values() would split it at its commas)
      const challenges = res.headers.get(r.status === 401 ? 'www-authenticate' : 'proxy-authenticate') ?? [];
      const pw = this.password();
      if (!pw) {
        this.log.warn('sip.trunk.noPassword', { trunk: this.trunk.name, hint: 'set the trunk password in /config' });
        this.#set(false, { status: r.status });
        return this.#schedule(this.retrySec);
      }
      const nonceNow = challenges.map((c) => /nonce="([^"]*)"/.exec(c)?.[1]).find(Boolean);
      const stale = challenges.some((c) => /stale\s*=\s*"?true/i.test(c));
      // the same nonce again (not stale), or a third challenge in a row: the credentials are wrong
      if ((triedNonce && nonceNow === triedNonce && !stale) || attempts >= 2) {
        this.log.warn('sip.trunk.authFailed', { trunk: this.trunk.name, status: r.status, hint: 'wrong user / password?' });
        this.#set(false, { status: r.status });
        return this.#schedule(this.retrySec);
      }
      const n = (this.nc.get(nonceNow) ?? 0) + 1;
      this.nc.set(nonceNow, n);
      if (this.nc.size > 20) this.nc.delete(this.nc.keys().next().value);
      const a = authorize({ challenges, method: 'REGISTER', uri: this.lastRequest.uri, user: this.trunk.authUser || this.trunk.user, password: pw, nc: n });
      if (!a) {
        this.log.warn('sip.trunk.authUnsupported', { trunk: this.trunk.name, challenges });
        return this.#schedule(this.retrySec);
      }
      const name = r.status === 401 ? 'authorization' : 'proxy-authorization';
      return this.#send(this.lastRequest.expires, { name, value: a.value }, (r2) => this.#onResult(r2, a.nonce, attempts + 1));
    }
    if (r.status >= 200 && r.status < 300) {
      const granted = this.#granted(r.res);
      this.expiresAt = Date.now() + granted * 1000;
      if (!this.registered) this.log.info('sip.trunk.registered', { trunk: this.trunk.name, expires: granted });
      this.#set(true, { expires: granted });
      return this.#schedule(Math.max(5, Math.floor(granted * 0.8)));
    }
    const retryAfter = Number(header(r.res ?? { headers: new Map() }, 'retry-after'));
    this.log.warn('sip.trunk.registerFailed', { trunk: this.trunk.name, status: r.status, timeout: Boolean(r.timeout) });
    this.#set(false, { status: r.status });
    this.#schedule(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : this.retrySec);
  }

  /** The expiry granted: our Contact's ;expires in the 200, else its Expires header, else ours. */
  #granted(res) {
    for (const c of values(res, 'contact')) {
      const na = parseNameAddr(c);
      if (na.uri === this.contact && /^\d+$/.test(na.params.expires ?? '')) return Number(na.params.expires);
    }
    const e = header(res, 'expires');
    return /^\d+$/.test(e ?? '') ? Number(e) : this.trunk.expirySec;
  }
}
