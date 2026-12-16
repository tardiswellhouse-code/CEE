// SIP manager (spec §6.5 / §19, amended decisions.md 2026-11-15): the Pi is the registrar and the
// far end of every call. One UDP socket on [sip] bindAddress:port, one call at a time.
//
// Phase 1: REGISTER (registrar.js), OPTIONS → 200, retransmissions absorbed by non-INVITE server
// transactions. Responses go back to the packet's source address; per RFC 3581 the top Via gets
// `received` / `rport` filled in. Registration changes become causes sip.registered / unregistered.
//
// Phase 2 (inbound calls, UAS): INVITE → 100 Trying, SDP offer checked (PCMU or 488), an RTP
// port bound, the Request-URI user part ("digits") matched against the sip_phone causes'
// dialPatterns → cause emitted. The mapped effect list's SIP_ANSWER sends the 200 (+ SDP answer,
// retransmitted until the ACK) and starts RTP; meta PLAY streams into the call; HANGUP — or the
// end of the run that answered — sends BYE. Remote BYE ends the call (ON_HANGUP cause), CANCEL
// before the answer → 487, a second call → 486, nobody answering → 480 after answerTimeoutSec.
// In-dialog re-INVITE (session refresh) → 200 with the unchanged SDP. Anything else → 501.
//
// Phase 3: RFC 4733 digits dialled during the call (rtp.js) are matched against the answering
// sip_phone section's dtmfPatterns — the digits so far and each suffix, longest first; a match
// emits its cause and clears them, dtmfTimeoutSec without a digit clears them too.
// Ownership (owner decision 2026-11-16): the call belongs to the run that last answered or
// played into it. A takeover stops the old owner's sound ('callTaken'); HANGUP from a run that
// no longer owns the call is ignored.
//
// Phase 4 (outbound, UAC): dial(uri, run) rings the registered Contact of the URI's user and
// returns at once; waitAnswer(run, sec) resolves answered / noAnswer / rejected / failed. INVITE
// client transaction per RFC 3261 §17.1.1 (transactions.js); 2xx → end-to-end ACK to the
// Contact (§13.2.2.4), re-sent for 2xx retransmissions; ringing ended early → CANCEL (§9.1,
// deferred until a provisional has arrived; a 2xx that races it gets ACK + BYE).
// Phones as channels (decisions.md 2026-11-18): [plugin.sip] phone.<name>.aor rows are the
// phones ("lines"); an AOR is user@domain (that domain, or one of the Pi's addresses, must match)
// or a bare user (any domain); phone.<name>.alias = other users that reach the same phone (calls,
// SIP_CALL URIs — not REGISTER); each has its own call (calls: Map<line, call>) and is a channel the RM gives
// to one effect list at a time — the executor passes the run's channel as the line. An inbound
// INVITE belongs to the line whose AOR is the From user (else the first line).
// Listeners (decisions.md 2026-11-18): [plugin.sip] listen.<name>.address / port / auth — one
// socket per row, e.g. the ATA segment (auth = none) and the house LAN (auth = digest); address
// 0.0.0.0 = every interface. Every received message is tagged with its listener (rinfo.via =
// the row name); registrations and calls keep it, so all we send to a phone leaves by its socket.
// The address we put in Via / Contact / SDP (and bind RTP to) is the listener's — for 0.0.0.0 the
// interface whose subnet holds the peer (Node can't tell the packet's local address), cached.
// A listener that can't bind (e.g. Wi-Fi not up yet) logs a WARN and retries every 10 s.
// REGISTER and new INVITEs arriving on a digest listener must carry digest credentials (digest.js;
// 401 challenge, RFC 3261 §22): REGISTER only for the authenticated user's own AOR (§10.3 step 3)
// and an INVITE's From user must be the authenticated user — otherwise 403. ACK / CANCEL are
// never challenged (§22.1), in-dialog requests ride on the authenticated dialog, OPTIONS is open.
// A listener with auth = none (the isolated ATA segment, decisions.md 2026-11-15) never challenges.
// Bridge (phase C, decisions.md 2026-11-18): bridge(run, line, target) — SIP_BRIDGE on the calling
// phone's channel. The caller (still ringing: 180 sent, its no-answer timer stopped; or already
// answered) waits while the target phone is rung (never barged into: any call there = busy), with
// the caller's identity in From. Target answers → the caller is answered (if it wasn't) and the
// two RTP sessions are bridged (rtp.js). Either side hanging up ends the other (BYE, or CANCEL
// while ringing). Target busy → the caller gets 486 when the sub-effect ends; no answer → 480.
// Trunks (decisions.md 2026-11-18): [plugin.sip] trunk.<name> rows — an account with a provider /
// PBX: a path for calls, not a channel (no effects play over it). We register it (trunk.js, when
// register = true) and answer its challenges. Out: SIP_BRIDGE trunk=<name> [number=…] [strip=N]
// [prefix=…] from a phone's channel (number: the caller's dialled digits by default; 401 / 407 to
// the INVITE → the same INVITE with credentials). In: an INVITE from the trunk's address (never
// challenged — a provider can't log in to us) rings trunk.<name>.inbound through the bridge, with
// no effect list involved (none set: 480); its Request-URI user (the DID) also fires a matching
// sip_phone phone = <trunk> cause, if any (e.g. a ring lamp). Internally a trunk is a "line".
// A trunk carries up to trunk.<name>.channels calls at once (a phone: one); each run acts on the
// call it owns, else on an unowned one (a new inbound call). No NAT handling yet (LAN / VPN trunks).
// Barge-in (owner decision 2026-11-16): a call request while the phone is on an answered call
// takes that call over if its effect list has higher priority (lower number) than the
// owner's; otherwise — or while any call is still ringing — it is busy.

import dgram from 'node:dgram';
import os from 'node:os';
import { compileRegex } from '../core/regex.js';
import path from 'node:path';
import {
  parseMessage, serialize, buildResponse, parseVia, parseNameAddr, parseUri, header, values, randomToken, SipParseError,
} from './message.js';
import { ServerTransactions, InviteServerTransaction, InviteClientTransaction, ClientTransactions, retransmit2xx, transactionKey } from './transactions.js';
import { Registrar } from './registrar.js';
import { parseSdp, offersPcmu, buildAnswer, SdpError } from './sdp.js';
import { DigestAuth, authorize } from './digest.js';
import { CredentialStore, userOf } from './credentials.js';
import { TrunkRegistration } from './trunk.js';
import dns from 'node:dns/promises';

const TELEPHONE_EVENT_PT = 101; // what we offer; the answer's PT is used from then on
const priorityOf = (owner) => (Number.isFinite(owner?.priority) ? owner.priority : Infinity);
const isIpv4 = (h) => /^\d+\.\d+\.\d+\.\d+$/.test(h);
import { RtpSession, bridge as bridgeRtp } from './rtp.js';
import { resolveAddress } from '../lib/listen.js';

export const SERVER_NAME = 'cee';
const ALLOW = 'INVITE, ACK, CANCEL, BYE, OPTIONS, REGISTER';

export class SipManager {
  /**
   * @param {object} o
   * @param {object} o.sip        hardware.ini [sip]
   * @param {object} o.logger
   * @param {{emit(name: string, info: object): void}} [o.cm]  may be attached later (engine wiring)
   * @param {Array<{name: string, dialPatterns: {pattern: string, emitCause: string}[], noMatchCause?: string}>} [o.phones]
   * @param {string} [o.soundDir]
   * @param {() => object} [o.createSocket]  test hook (dgram-like: bind, on, send, close)
   * @param {(o: object) => RtpSession} [o.createRtp]  test hook
   * @param {{setTimeout: Function, clearTimeout: Function}} [o.timers]
   */
  constructor({ sip, logger, cm, phones = [], soundDir = '', stateDir = null, createSocket = () => dgram.createSocket('udp4'), createRtp,
    networkInterfaces = () => os.networkInterfaces(), dnsLookup = (host) => dns.lookup(host, { family: 4 }).then((r) => r.address),
    timers = { setTimeout, clearTimeout } }) {
    this.cfg = sip;
    this.log = logger.child({ module: 'sip' });
    this.cm = cm;
    this.available = true;
    const compile = (list = []) => list.map((d) => ({ re: compileRegex(d.pattern), cause: d.emitCause }));
    this.phones = phones.map((p) => ({ ...p, patterns: compile(p.dialPatterns), dtmf: compile(p.dtmfPatterns) })); // sip_phone sections
    // The phones themselves (channels). Tests may still pass a bare sip.user: one line called 'phone'.
    const lineOf = (name, aor, alias = '') => ({ name, aor, user: userOf(aor), domain: aor.includes('@') ? aor.split('@')[1].toLowerCase() : null,
      aliases: String(alias).split(/[\s,]+/).filter(Boolean) });
    this.lines = sip.phone?.length ? sip.phone.map((p) => lineOf(p.key, p.aor ?? p.user, p.alias)) : [lineOf('phone', sip.user ?? '')];
    // No phone rows (unit tests only — the manifest requires one): the registrar takes any user.
    this.openRegistrar = !sip.phone?.length;
    // Trunks: lines too (calls, phoneState, sip_phone phone = <trunk>), never matched by AOR.
    this.trunks = new Map((sip.trunk ?? []).map((t) => [t.key, { name: t.key, cfg: { ...t, name: t.key, domain: t.domain || t.host }, ip: null, reg: null }]));
    for (const t of this.trunks.values()) {
      this.lines.push({ name: t.name, trunk: t, aor: `${t.cfg.user}@${t.cfg.domain}`, user: t.cfg.user, domain: t.cfg.domain, aliases: [] });
    }
    this.dnsLookup = dnsLookup;
    this.createSockets = createSocket;
    this.createSocket = createSocket;
    this.createRtp = createRtp ?? ((o) => new RtpSession(o));
    this.soundDir = soundDir;
    this.timers = timers;
    this.socket = null; // the first listener's socket (tests read it)
    this.networkInterfaces = networkInterfaces;
    this.localFor = new Map(); // peer address → our address facing it (0.0.0.0 listeners)
    // Listeners by name; rinfo.via picks one. (Tests may still pass bindAddress / lanBindAddress.)
    const rows = sip.listen?.length ? sip.listen
      : [{ key: 'ata', address: sip.bindAddress, port: sip.port, auth: 'none' },
        ...(sip.lanBindAddress ? [{ key: 'lan', address: sip.lanBindAddress, port: sip.lanPort ?? 5060, auth: 'digest' }] : [])];
    // address: an IPv4 address, 0.0.0.0, or an interface name (decisions.md 2026-12-04): iface is followed — its
    // address is looked up at bind time and re-checked every 30 s; Via / Contact / SDP use tp.address as it is now.
    this.tps = Object.fromEntries(rows.map((r) => [r.key, { name: r.key, iface: isIpv4(r.address) ? null : r.address,
      address: isIpv4(r.address) ? r.address : null, port: r.port ?? 5060,
      auth: r.auth ?? 'digest', wildcard: r.address === '0.0.0.0', socket: null }]));
    this.firstTp = Object.values(this.tps)[0];
    this.auth = new DigestAuth({ realm: sip.realm || 'cee', nonceTtlSec: sip.nonceTtlSec ?? 300 });
    // Passwords by AOR, as digest hashes (set from /config; credentials.js).
    this.creds = new CredentialStore({ file: stateDir ? path.join(stateDir, 'sip-credentials.ini') : null, realm: sip.realm || 'cee', logger: this.log });
    this.registrar = new Registrar({
      resolveAor: (uri) => (this.openRegistrar ? uri.user : this.#lineOfUri(uri, { aliases: false })?.aor ?? null), // RFC 3261 §10.3: only our phones' AORs minExpirySec: sip.minExpirySec, maxExpirySec: sip.expirySec, logger: this.log,
      storeFile: stateDir ? path.join(stateDir, 'sip-bindings.json') : null });
    this.registrar.on('registered', (aor) => this.cm?.emit('sip.registered', { source: `sip:${aor}` }));
    this.registrar.on('unregistered', (aor) => this.cm?.emit('sip.unregistered', { source: `sip:${aor}` }));
    this.server = new ServerTransactions({ send: (m, r) => this.#send(m, r), logger: this.log });
    this.client = new ClientTransactions({ send: (m, r) => this.#send(m, r), logger: this.log, timers });
    this.inviteTxs = new Map();
    this.inviteClients = new Map(); // outbound INVITE transactions by key
    this.calls = new Map(); // Call-ID → call (call.line = its phone / trunk)
  }

  /** The line (phone) by name, or the first one. */
  #line(name) {
    return this.lines.find((l) => l.name === name) ?? this.lines[0];
  }

  /** Is this host one of ours (a listener address)? An AOR's domain may be written as either. */
  #ours(host) {
    if (Object.values(this.tps).some((t) => t.address === host)) return true;
    return Object.values(this.tps).some((t) => t.wildcard) && this.#localAddresses().includes(host);
  }

  #localAddresses() {
    return Object.values(this.networkInterfaces()).flat().filter((i) => i && (i.family === 'IPv4' || i.family === 4)).map((i) => i.address);
  }

  /** Our address facing `peer` (a 0.0.0.0 listener): the interface whose subnet holds it. */
  #local(peer) {
    if (this.localFor.has(peer)) return this.localFor.get(peer);
    const toInt = (a) => a.split('.').reduce((n, o) => ((n << 8) | Number(o)) >>> 0, 0);
    const ifs = Object.values(this.networkInterfaces()).flat().filter((i) => i && (i.family === 'IPv4' || i.family === 4));
    const p = isIpv4(peer) ? toInt(peer) : null;
    const hit = p === null ? null : ifs.find((i) => i.netmask && ((toInt(i.address) & toInt(i.netmask)) >>> 0) === ((p & toInt(i.netmask)) >>> 0));
    const addr = hit?.address ?? ifs.find((i) => !i.internal)?.address ?? '127.0.0.1';
    this.localFor.set(peer, addr);
    if (this.localFor.size > 256) this.localFor.delete(this.localFor.keys().next().value);
    return addr;
  }

  /**
   * The phone a URI (string or parsed) names: its AOR (user, and the domain unless the AOR has
   * none or the host is one of our addresses), or — with aliases — one of its aliases.
   */
  #lineOfUri(uri, { aliases = true } = {}) {
    let u = uri;
    try {
      if (typeof uri === 'string') u = parseUri(uri);
    } catch {
      return null;
    }
    if (!u?.user) return null;
    const host = String(u.host ?? '').toLowerCase();
    // No host: a binding saved before AORs had domains (registrar.load) — the user decides.
    return this.lines.find((l) => !l.trunk && l.user === u.user && (!l.domain || !host || l.domain === host || this.#ours(host)))
      ?? (aliases ? this.lines.find((l) => !l.trunk && l.aliases.includes(u.user)) : null) ?? null;
  }

  /** The phone whose AOR or alias has this user (any domain). */
  lineOfUser(user) {
    return this.lines.find((l) => l.user === user || l.aliases.includes(user)) ?? null;
  }

  /** /config: set or clear (empty) a phone's password; only its digest hashes are stored. */
  async setPassword(aor, password) {
    await this.creds.set(aor, password);
  }

  /** /config: which AORs have a password (never the password). */
  credentialsState() {
    return this.lines.filter((l) => !l.trunk).map((l) => ({ phone: l.name, aor: l.aor, set: this.creds.has(l.aor) }));
  }

  /** Back-compat for one-phone callers / tests: the first line's call. */
  get call() {
    return this.#callsOn(this.lines[0].name)[0] ?? [...this.calls.values()][0] ?? null;
  }

  /** The calls on a phone / trunk. */
  #callsOn(name) {
    return [...this.calls.values()].filter((c) => c.line === name);
  }

  /**
   * The call a run means on its phone / trunk: the one it owns, else one nobody (alive) owns — a
   * new inbound call; on a phone (one call at most) that one call whoever owns it (takeover rules
   * apply in the caller).
   */
  #callFor(line, owner) {
    const l = this.#line(line);
    const cs = this.#callsOn(l.name);
    return cs.find((c) => owner && c.owner === owner)
      ?? cs.find((c) => !c.owner || c.owner.state === 'ended')
      ?? (l.trunk ? null : cs[0]) ?? null;
  }

  /** Is this phone / trunk full (a phone: any call; a trunk: its channels)? */
  #full(l) {
    return this.#callsOn(l.name).length >= (l.trunk ? (l.trunk.cfg.channels ?? 1) : 1);
  }

  async start() {
    await this.registrar.load(); // the phone is known straight after a restart
    await this.creds.load();
    for (const tp of Object.values(this.tps)) await this.#bindRetry(tp);
    if (Object.values(this.tps).some((tp) => tp.iface)) {
      this.ifaceTimer = setInterval(() => this.followInterfaces(), 30_000);
      this.ifaceTimer.unref?.();
    }
    for (const t of this.trunks.values()) await this.#startTrunk(t);
  }

  // ---------------------------------------------------------------- trunks

  async #resolve(t) {
    try {
      t.ip = isIpv4(t.cfg.host) ? t.cfg.host : await this.dnsLookup(t.cfg.host);
    } catch (err) {
      this.log.warn('sip.trunk.dns', { trunk: t.name, host: t.cfg.host, message: err.message });
    }
    return t.ip;
  }

  /** The listener a trunk uses: its listen row, else one on the trunk's subnet (or 0.0.0.0), else the first. */
  #trunkTp(t) {
    if (t.cfg.listen && this.tps[t.cfg.listen]) return this.tps[t.cfg.listen];
    const ours = t.ip ? this.#local(t.ip) : null;
    return Object.values(this.tps).find((x) => x.address === ours) ?? Object.values(this.tps).find((x) => x.wildcard) ?? this.firstTp;
  }

  #trunkDest(t) {
    return t.ip ? { address: t.ip, port: t.cfg.port ?? 5060, via: this.#trunkTp(t).name } : null;
  }

  async #startTrunk(t) {
    await this.#resolve(t);
    if (!t.cfg.register) return;
    t.reg = new TrunkRegistration({
      trunk: t.cfg, client: this.client, logger: this.log, timers: this.timers,
      dest: () => this.#trunkDest(t),
      local: (dest) => { const tp = this.#tp(dest); return { address: tp.address, port: tp.port }; },
      password: () => this.creds.trunkPassword(t.name),
      onState: (up, info) => this.cm?.emit(up ? 'sip.registered' : 'sip.unregistered', { source: `trunk:${t.name}`, ...info }),
    });
    t.reg.start();
  }

  /** The trunk an INVITE comes from (by source address), if any. */
  #trunkFrom(rinfo) {
    // A registered phone's own flow (address and port) is that phone, even on a trunk's host.
    for (const aor of this.registrar.aors.keys()) {
      if (this.registrar.lookup(aor).some((b) => b.source?.address === rinfo.address && b.source?.port === rinfo.port)) return null;
    }
    return [...this.trunks.values()].find((t) => t.ip && t.ip === rinfo.address) ?? null;
  }

  /** A call in from a trunk: ring its inbound phone through the bridge; busy / no answer → 486 / 480. */
  #ringInbound(call, t) {
    const owner = { priority: 5, state: 'running', label: { trunk: t.name }, trunkInbound: true }; // no run: the engine holds it
    call.owner = owner;
    const h = this.bridge(owner, t.name, t.cfg.inbound);
    h.done.then((r) => {
      owner.state = 'ended';
      if (r.reason !== 'bridgeEnded' && call.state !== 'ended') this.#hangupCall(call, owner, `inbound ${r.reason}`);
      this.log.info('sip.trunk.inboundEnded', { trunk: t.name, phone: t.cfg.inbound, digits: call.digits, reason: r.reason });
    });
  }

  /** /config: set or clear a trunk's password (kept as-is in the credentials file). */
  async setTrunkPassword(name, password) {
    await this.creds.setTrunk(name, password);
    const t = this.trunks.get(name);
    if (t?.reg && password) t.reg.start(); // try again now
  }

  /** Ring a number through a trunk (SIP_BRIDGE <trunk>). → { status } like dial(). */
  #dialTrunk(t, number, owner, caller) {
    if (!/^[0-9A-Za-z+*#._-]+$/.test(number ?? '')) {
      this.log.warn('sip.trunk.badNumber', { trunk: t.name, number });
      return { status: 'badUri' };
    }
    if (this.#full(this.#line(t.name))) return { status: 'busy' }; // all its channels in use
    const dest = this.#trunkDest(t);
    if (!dest) return { status: 'notRegistered' };
    const tp = this.#tp(dest);
    const uri = `sip:${number}@${t.cfg.domain}`;
    const call = {
      direction: 'out', state: 'ringing', digits: number, uri, owner, rinfo: dest, tp, trunk: t,
      callId: `${randomToken(8)}@${tp.address}`, localTag: randomToken(4), remoteTag: null,
      localUri: `sip:${t.cfg.user}@${t.cfg.domain}`, remoteUri: uri, remoteTarget: uri,
      localCSeq: 1, sessionId: Date.now(), rtp: null, sdp: null, offer: null, invite: null, ict: null,
      waiters: [], outcome: null, cancelPending: false, ackMsg: null, ringTimer: null, answerTimer: null,
      section: this.#sectionFor(t.name), dtmf: '', dtmfTimer: null, line: t.name, caller, authTries: 0,
    };
    this.calls.set(call.callId, call);
    this.lastDialed = call;
    call.ringTimer = this.timers.setTimeout(() => this.#endOutbound(call, 'noAnswer', { reason: 'ringTimeout' }), (this.cfg.ringTimeoutSec ?? 60) * 1000);
    call.ringTimer.unref?.();
    const rtp = this.createRtp({ bindAddress: tp.address, portMin: this.cfg.rtpPortMin, portMax: this.cfg.rtpPortMax, logger: this.log, soundDir: this.soundDir });
    rtp.bind().then(() => {
      if (call.state === 'ended') return rtp.close();
      call.rtp = rtp;
      this.#sendInvite(call);
    }).catch((err) => {
      this.log.error('sip.call.rtpFailed', { err });
      this.#endOutbound(call, 'failed', { reason: 'rtpFailed' });
    });
    this.log.info('sip.call.outgoing', { trunk: t.name, uri, dest: `${dest.address}:${dest.port}`, callId: call.callId });
    return { status: 'calling' };
  }

  /** 401 / 407 to our INVITE through a trunk: the same INVITE (CSeq + 1, new branch) with credentials. */
  #retryInviteWithAuth(call, res) {
    const pw = this.creds.trunkPassword(call.trunk.name);
    const challenges = res.headers.get(res.status === 401 ? 'www-authenticate' : 'proxy-authenticate') ?? []; // one per header line
    const a = pw ? authorize({ challenges, method: 'INVITE', uri: call.invite.uri, user: call.trunk.cfg.authUser || call.trunk.cfg.user, password: pw, nc: 1 }) : null;
    if (!a) {
      this.log.warn('sip.trunk.inviteAuth', { trunk: call.trunk.name, status: res.status, reason: pw ? 'no digest challenge we can answer' : 'no password set' });
      return false;
    }
    call.localCSeq++;
    const headers = new Map(call.invite.headers);
    headers.set('via', [`SIP/2.0/UDP ${call.tp.address}:${call.tp.port};branch=z9hG4bK${randomToken(8)};rport`]);
    headers.set('cseq', [`${call.localCSeq} INVITE`]);
    headers.delete('authorization');
    headers.delete('proxy-authorization');
    headers.set(res.status === 401 ? 'authorization' : 'proxy-authorization', [a.value]);
    call.invite = { ...call.invite, headers };
    const ict = new InviteClientTransaction({
      req: call.invite, dest: call.rinfo, send: (m, r) => this.#send(m, r), logger: this.log, timers: this.timers,
      onResponse: (r, o) => this.#onInviteResponse(call, r, o),
      onTimeout: () => this.#endOutbound(call, 'failed', { reason: 'timerB', status: 408 }),
    });
    ict.onDone = (t) => this.inviteClients.get(t.key) === t && this.inviteClients.delete(t.key);
    call.ict = ict;
    this.inviteClients.set(ict.key, ict);
    ict.start();
    this.log.info('sip.trunk.inviteAuth', { trunk: call.trunk.name, status: res.status, algorithm: a.algorithm });
    return true;
  }

  async #bind(tp) {
    if (tp.iface) {
      tp.address = resolveAddress(tp.iface, this.networkInterfaces());
      if (!tp.address) throw new Error(`interface ${tp.iface} has no IPv4 address (yet)`);
    }
    const sock = this.createSocket(tp.name);
    sock.on('message', (buf, rinfo) => this.#onDatagram(buf, { address: rinfo.address, port: rinfo.port, via: tp.name }));
    try {
      await new Promise((resolve, reject) => {
        sock.once('error', reject);
        sock.bind(tp.port, tp.address, () => {
          sock.off('error', reject);
          resolve();
        });
      });
    } catch (err) {
      sock.close?.();
      throw err;
    }
    sock.on('error', (err) => this.log.error('sip.socket', { via: tp.name, err }));
    tp.socket = sock;
    if (tp === this.firstTp) this.socket = sock;
    this.log.info('sip.listening', { via: tp.name, address: tp.address, port: tp.port, auth: tp.auth });
  }

  /** An interface row whose address changed (or went): close it and bind again on the new one. */
  followInterfaces() { // public for tests: normally every 30 s
    if (this.stopped) return;
    for (const tp of Object.values(this.tps)) {
      if (!tp.iface || !tp.socket) continue;
      const now = resolveAddress(tp.iface, this.networkInterfaces());
      if (now === tp.address) continue;
      this.log.info('sip.addressChanged', { via: tp.name, interface: tp.iface, from: tp.address, to: now ?? 'none' });
      tp.socket.close();
      tp.socket = null;
      if (tp === this.firstTp) this.socket = null;
      this.localFor.clear();
      tp.warned = false;
      this.#bindRetry(tp);
    }
  }

  /** A listener that can't bind (its address — Wi-Fi, DHCP — may come up after the engine) retries every 10 s. */
  async #bindRetry(tp) {
    if (this.stopped) return;
    try {
      await this.#bind(tp);
    } catch (err) {
      if (!tp.warned) this.log.warn('sip.listen.unavailable', { via: tp.name, address: tp.address, port: tp.port, message: err.message, retrySec: 10 });
      tp.warned = true;
      tp.retry = this.timers.setTimeout(() => this.#bindRetry(tp), 10_000);
      tp.retry.unref?.();
    }
  }

  /** The socket a message to / from this peer uses. */
  #tp(rinfo) {
    const tp = this.tps[rinfo?.via] ?? this.firstTp;
    // 0.0.0.0: a view with our concrete address facing this peer (socket / port / auth stay live)
    return tp.wildcard && rinfo?.address ? Object.create(tp, { address: { value: this.#local(rinfo.address), enumerable: true } }) : tp;
  }

  /** Where to send to a URI host (IPv4) or else to `fallback`, by the call's / binding's socket. */
  #dest(uri, fallback) {
    const t = parseUri(uri);
    return isIpv4(t.host) ? { address: t.host, port: t.port ?? 5060, via: fallback?.via ?? this.firstTp.name } : fallback;
  }

  stop() {
    this.stopped = true;
    clearInterval(this.ifaceTimer);
    for (const tp of Object.values(this.tps)) this.timers.clearTimeout(tp.retry);
    for (const c of [...this.calls.values()]) this.#endCall(c, 'shutdown', { bye: c.state === 'active', reject: 480 });
    for (const tx of this.inviteTxs.values()) tx.stop();
    this.inviteTxs.clear();
    for (const tx of this.inviteClients.values()) tx.stop();
    this.inviteClients.clear();
    this.server.stop();
    this.client.stop();
    this.registrar.stop();
    for (const t of this.trunks.values()) t.reg?.stop();
    for (const tp of Object.values(this.tps)) {
      tp.socket?.close();
      tp.socket = null;
    }
    this.socket = null;
  }

  /** Registered Contact(s) for a user (outbound calls, diagnostics). */
  bindings(user) {
    return this.registrar.lookup(user);
  }

  /**
   * A phone's state for expressions (sip.<line>.registered / calling / ringing / inCall / incoming).
   * Without a line: any phone (sip.ringing = some phone is ringing).
   */
  phoneState(line = null) {
    const one = (l) => {
      const cs = this.#callsOn(l.name); // a trunk may have several: any of them
      const out = cs.filter((c) => c.direction === 'out' && c.state === 'ringing');
      return {
        registered: l.trunk ? (l.trunk.reg ? l.trunk.reg.registered : Boolean(l.trunk.ip)) : this.registrar.lookup(l.aor).length > 0,
        calling: out.length > 0,
        ringing: out.some((c) => c.alerting),
        inCall: cs.some((c) => c.state === 'active'),
        incoming: cs.some((c) => c.direction !== 'out' && c.state === 'incoming'),
      };
    };
    if (line) {
      const l = this.lines.find((x) => x.name === line);
      return l ? one(l) : { registered: false, calling: false, ringing: false, inCall: false, incoming: false };
    }
    const all = this.lines.map(one);
    return Object.fromEntries(['registered', 'calling', 'ringing', 'inCall', 'incoming'].map((k) => [k, all.some((x) => x[k])]));
  }

  /** Snapshot for /diagnostic: registrations and the call (if any). */
  getState() {
    const now = this.registrar.now();
    const registrations = [];
    for (const aor of this.registrar.aors.keys()) {
      for (const b of this.registrar.lookup(aor)) {
        registrations.push({ aor, contact: b.contact, expiresInSec: Math.max(0, Math.round((b.expiresAt - now) / 1000)),
          userAgent: b.userAgent, source: `${b.source.address}:${b.source.port}`, via: b.source.via ?? this.firstTp.name });
      }
    }
    const view = (c) => ({ phone: c.line, state: c.state, direction: c.direction ?? 'in', digits: c.digits,
      owner: c.owner?.label ? `${c.owner.label.effectList}#${c.owner.label.index}` : null,
      answeredSec: c.answeredAt ? Math.round((Date.now() - c.answeredAt) / 1000) : null });
    const calls = [...this.calls.values()].map(view);
    return { listening: Boolean(this.socket), listeners: Object.values(this.tps).map((t) => ({ via: t.name, address: t.address, port: t.port, auth: t.auth, up: Boolean(t.socket) })), registrations, call: calls[0] ?? null, calls,
      trunks: [...this.trunks.values()].map((t) => ({ name: t.name, host: t.cfg.host, ip: t.ip, user: t.cfg.user, register: t.cfg.register,
        ...(t.reg ? t.reg.state() : { registered: Boolean(t.ip) }), password: Boolean(this.creds.trunkPassword(t.name)) })),
      phones: this.lines.filter((l) => !l.trunk).map((l) => ({ name: l.name, aor: l.aor, user: l.user, aliases: l.aliases, registered: this.registrar.lookup(l.aor).length > 0,
        password: this.creds.has(l.aor) })) };
  }

  // ---------------------------------------------------------------- executor interface

  /** SIP_ANSWER: accept the waiting inbound call for `owner` (a run). false = no call to answer. */
  answer(owner, line = null) {
    const call = this.#callFor(line, owner);
    if (call?.state === 'active') return this.#takeOver(call, owner);
    if (!call || call.state !== 'incoming' || !call.rtp) return false;
    this.timers.clearTimeout(call.answerTimer);
    call.state = 'active';
    call.owner = owner;
    const body = buildAnswer({ address: call.tp.address, port: call.rtp.port, sessionId: call.sessionId,
      telephoneEvent: call.offer.telephoneEvent });
    call.sdp = body;
    const res = this.#response(call.invite, 200, call.localTag, { contact: true, body, tp: call.tp });
    call.inviteTx.respond(res);
    call.ok = retransmit2xx({
      send: (m, r) => this.#send(m, r), res, rinfo: call.rinfo, timers: this.timers,
      onTimeout: () => {
        this.log.warn('sip.call.noAck', { callId: call.callId });
        this.#endCall(call, 'noAck', { bye: true });
      },
    });
    call.rtp.start({ address: call.offer.address, port: call.offer.port, telephoneEvent: call.offer.telephoneEvent,
      onDigit: (d) => this.#onDigit(call, d) });
    call.answeredAt = Date.now();
    this.log.info('sip.call.answered', { digits: call.digits, callId: call.callId, rtp: `${call.offer.address}:${call.offer.port}` });
    return true;
  }

  /** PLAY on the sip conduit: stream into the active call. Same shape as the audio player's play(). */
  play(step, label = {}, owner = null, line = null) {
    const call = this.#callFor(line, owner);
    if (!call || call.state !== 'active') {
      this.log.info('sip.play.noCall', { ...label, step: step.path });
      return { done: Promise.resolve({ reason: 'noCall' }), stop() {} };
    }
    const taken = Boolean(owner && owner !== call.owner);
    if (taken) this.#takeOver(call, owner, label);
    return call.rtp.play(step, label, { replacedReason: taken ? 'callTaken' : 'stopped' });
  }

  #takeOver(call, owner, label = {}) {
    if (owner && owner !== call.owner) {
      this.log.info('sip.call.takenOver', { ...label, digits: call.digits });
      call.owner = owner;
      if (call.watch && call.watch.owner !== owner) this.#unwatch(call, 'callTaken'); // e.g. an IVR loses the call
    }
    return true;
  }

  /**
   * IVR: while `owner` holds the call on `line`, its digits go to onDigit (not the dtmfPatterns);
   * onEnd(reason) when the call ends ('callEnded') or another list takes it over ('callTaken').
   * → unwatch(), or null if there is no call to watch.
   */
  watch(owner, line, { onDigit, onEnd }) {
    const call = this.#callFor(line, owner);
    if (!call || call.state === 'ended') return null;
    if (call.watch) this.#unwatch(call, 'replaced');
    const w = { owner, onDigit, onEnd };
    call.watch = w;
    return () => {
      if (call.watch === w) call.watch = null;
    };
  }

  #unwatch(call, reason) {
    const w = call.watch;
    call.watch = null;
    w?.onEnd?.(reason);
  }

  /** HANGUP: BYE the active call (or reject a still-ringing one with 480). Ignored from a run
   *  that no longer owns the call. */
  hangup(owner = null, reason = 'hangup', line = null) {
    return this.#hangupCall(this.#callFor(line, owner), owner, reason);
  }

  #hangupCall(call, owner, reason) {
    if (!call) return false;
    if (owner && call.owner && owner !== call.owner) {
      this.log.info('sip.hangup.notOwner', { digits: call.digits });
      return false;
    }
    if (call.direction === 'out' && call.state === 'ringing') this.#endOutbound(call, 'failed', { reason });
    else this.#endCall(call, reason, { bye: call.state === 'active', reject: call.rejectWith ?? 480 });
    return true;
  }

  /**
   * A run has ended. Its call gets a BYE — unless it was preempted (a higher list now holds the
   * phone's channel and takes the call over). A call whose owner has ended is hung up when the
   * next holder of that phone's channel ends without having taken it.
   */
  release(run) {
    for (const call of [...this.calls.values()]) {
      if (call.owner === run) {
        if (run.endReason !== 'preempted') this.#hangupCall(call, run, 'runEnded');
      } else if (call.owner?.state === 'ended' && run.channel === call.line) {
        this.#hangupCall(call, null, 'ownerGone');
      }
    }
  }

  // ---------------------------------------------------------------- outbound calls

  /**
   * SIP_CALL (dial): ring the phone. → { status: 'calling' | 'bargedIn' | 'busy' | 'notRegistered' | 'badUri' }
   * Returns at once; the run then waits with waitAnswer().
   */
  dial(uri, owner, line = null, { noBarge = false, caller = null } = {}) {
    // No URI: ring the phone whose channel this run is on.
    const own = this.#line(line);
    if (!uri) uri = `sip:${own.user}@${own.domain ?? this.firstTp.address}`;
    let target;
    try {
      target = parseUri(uri);
    } catch {
      this.log.warn('sip.call.badUri', { uri });
      return { status: 'badUri' };
    }
    const callLine = this.#lineOfUri(target);
    if (!callLine) {
      this.log.warn('sip.call.unknownPhone', { uri, hint: 'not a phone.<name>.aor or alias' });
      return { status: 'notRegistered' };
    }
    const busy = this.#callsOn(callLine.name)[0];
    if (busy) {
      if (!noBarge && busy.state === 'active' && (busy.owner?.state === 'ended' || priorityOf(owner) < priorityOf(busy.owner))) {
        this.log.info('sip.call.bargeIn', { uri, priority: owner?.priority, ownerPriority: busy.owner?.priority, digits: busy.digits });
        this.#takeOver(busy, owner);
        return { status: 'bargedIn' };
      }
      this.log.info('sip.call.busy', { uri, state: busy.state, priority: owner?.priority, ownerPriority: busy.owner?.priority });
      return { status: 'busy' };
    }
    const binding = this.registrar.lookup(callLine.aor)[0];
    if (!binding) {
      this.log.warn('sip.call.notRegistered', { uri, user: target.user });
      return { status: 'notRegistered' };
    }
    const source = { ...binding.source, via: binding.source.via ?? this.firstTp.name };
    const dest = this.#dest(binding.contact, source);
    const tp = this.#tp(source);
    const localUri = `sip:cee@${tp.address}`;
    const call = {
      direction: 'out', state: 'ringing', digits: target.user, uri, owner, rinfo: dest, tp,
      callId: `${randomToken(8)}@${tp.address}`, localTag: randomToken(4), remoteTag: null,
      localUri, remoteUri: `sip:${callLine.user}@${callLine.domain ?? tp.address}`, remoteTarget: binding.contact,
      localCSeq: 1, sessionId: Date.now(), rtp: null, sdp: null, offer: null, invite: null, ict: null,
      waiters: [], outcome: null, cancelPending: false, ackMsg: null, ringTimer: null, answerTimer: null,
      section: this.#sectionFor(callLine.name), dtmf: '', dtmfTimer: null, line: callLine.name, caller,
    };
    this.calls.set(call.callId, call);
    this.lastDialed = call;
    call.ringTimer = this.timers.setTimeout(() => this.#endOutbound(call, 'noAnswer', { reason: 'ringTimeout' }),
      (this.cfg.ringTimeoutSec ?? 60) * 1000);
    call.ringTimer.unref?.();
    const rtp = this.createRtp({ bindAddress: tp.address, portMin: this.cfg.rtpPortMin, portMax: this.cfg.rtpPortMax,
      logger: this.log, soundDir: this.soundDir });
    rtp.bind().then(() => {
      if (call.state === 'ended') return rtp.close();
      call.rtp = rtp;
      this.#sendInvite(call);
    }).catch((err) => {
      this.log.error('sip.call.rtpFailed', { err });
      this.#endOutbound(call, 'failed', { reason: 'rtpFailed' });
    });
    this.log.info('sip.call.outgoing', { uri, contact: binding.contact, callId: call.callId });
    return { status: 'calling' };
  }

  /**
   * SIP_BRIDGE: connect the call on `line` (the caller) to phone `targetName`.
   * → { done: Promise<{reason: 'bridgeEnded'|'busy'|'noAnswer'|'rejected'|'failed'|'noCall', status?}>, stop() }
   */
  bridge(owner, line, targetName, { number = null, strip = 0, prefix = '' } = {}) {
    const fail = (reason, status) => ({ done: Promise.resolve({ reason, ...(status ? { status } : {}) }), stop() {} });
    const caller = this.#callFor(line, owner);
    if (!caller || caller.state === 'ended' || caller.direction === 'out') {
      this.log.warn('sip.bridge.noCall', { phone: line });
      return fail('noCall');
    }
    const target = this.lines.find((l) => l.name === targetName);
    if (!target || target.name === caller.line) {
      this.log.warn('sip.bridge.badTarget', { phone: caller.line, target: targetName });
      return fail('failed');
    }
    caller.owner = owner;
    if (caller.state === 'incoming') { // keep the caller waiting, hearing its ring-back
      this.timers.clearTimeout(caller.answerTimer);
      caller.inviteTx.respond(this.#response(caller.invite, 180, caller.localTag));
    }
    const from = (() => {
      try {
        return parseNameAddr(header(caller.invite, 'from'));
      } catch {
        return null;
      }
    })();
    const callerLine = this.lines.find((l) => l.name === caller.line);
    const callerId = { user: callerLine?.user ?? caller.digits, display: from?.display || callerLine?.name };
    // A trunk: the number dialled (or number=), strip= leading digits off, prefix= in front.
    const outNumber = target.trunk ? `${prefix ?? ''}${String(number ?? caller.digits ?? '').slice(strip || 0)}` : null;
    const r = target.trunk ? this.#dialTrunk(target.trunk, outNumber, owner, callerId)
      : this.dial(`sip:${target.user}@${target.domain ?? this.firstTp.address}`, owner, null, { noBarge: true, caller: callerId });
    if (r.status !== 'calling') {
      if (r.status === 'busy') caller.rejectWith = 486;
      this.log.info('sip.bridge.failed', { phone: caller.line, target: target.name, status: r.status });
      return fail(r.status === 'busy' ? 'busy' : 'noAnswer');
    }
    const out = this.lastDialed; // the call dial() / #dialTrunk() just made
    let resolve;
    const done = new Promise((res) => (resolve = res));
    let unlink = null;
    let finished = false;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      unlink?.();
      resolve(result);
    };
    this.log.info('sip.bridge.ringing', { phone: caller.line, target: target.name });
    out.waiters.push((res) => {
      if (res.reason !== 'answered') {
        if (res.reason === 'busy') caller.rejectWith = 486;
        return finish(res);
      }
      if (caller.state === 'ended') {
        this.#endCall(out, 'callerGone', { bye: true });
        return finish({ reason: 'bridgeEnded' });
      }
      if (caller.state === 'incoming' && !this.answer(owner, caller.line)) {
        this.#endCall(out, 'callerGone', { bye: true });
        return finish({ reason: 'failed' });
      }
      unlink = bridgeRtp(caller.rtp, out.rtp);
      this.log.info('sip.bridge.up', { phone: caller.line, target: target.name });
    });
    // Either side ending ends the other: a bridged pair lives and dies together.
    caller.onEnded = () => {
      finish({ reason: 'bridgeEnded' }); // first: the caller left — not a no-answer
      if (out.state === 'ringing') this.#endOutbound(out, 'failed', { reason: 'callerGone' });
      else if (out.state !== 'ended') this.#endCall(out, 'peerHangup', { bye: true });
    };
    out.onEnded = () => {
      if (!out.answeredAt) return; // never answered: the caller stays (ON_NOANSWER / ON_BUSY decide)
      if (caller.state !== 'ended') this.#endCall(caller, 'peerHangup', { bye: caller.state === 'active', reject: 480 });
      finish({ reason: 'bridgeEnded' });
    };
    return { done, stop: () => finish({ reason: 'stopped' }) };
  }

  /** WAIT_ANSWER: → { done: Promise<{reason: 'answered'|'noAnswer'|'rejected'|'failed'|'noCall', status?}>, stop() } */
  waitAnswer(owner, timeoutSec, line = null) {
    const call = [...this.calls.values()].find((c) => c.owner === owner) ?? this.#callFor(line, owner);
    if (call && call.state === 'active' && call.owner === owner) return { done: Promise.resolve({ reason: 'answered' }), stop() {} };
    if (!call || call.direction !== 'out' || call.state !== 'ringing' || call.owner !== owner) {
      return { done: Promise.resolve({ reason: 'noCall' }), stop() {} };
    }
    let resolve;
    const done = new Promise((r) => (resolve = r));
    call.waiters.push(resolve);
    const timer = this.timers.setTimeout(() => this.#endOutbound(call, 'noAnswer', { reason: 'waitTimeout' }), timeoutSec * 1000);
    timer.unref?.();
    call.waitTimers = [...(call.waitTimers ?? []), timer];
    return { done, stop: () => { call.waiters = call.waiters.filter((w) => w !== resolve); this.timers.clearTimeout(timer); } };
  }

  #sendInvite(call) {
    const body = buildAnswer({ address: call.tp.address, port: call.rtp.port, sessionId: call.sessionId, telephoneEvent: TELEPHONE_EVENT_PT });
    call.sdp = body;
    // A bridged call shows the calling phone (its display name and user); otherwise the engine's own name.
    const name = String(call.caller?.display || call.caller?.user || this.cfg.displayName || 'CEE').replace(/"/g, '');
    const fromUri = call.trunk ? call.localUri : call.caller ? `sip:${call.caller.user}@${call.tp.address}` : call.localUri;
    const headers = new Map([
      ['via', [`SIP/2.0/UDP ${call.tp.address}:${call.tp.port};branch=z9hG4bK${randomToken(8)};rport`]],
      ['max-forwards', ['70']],
      ['from', [`"${name}" <${fromUri}>;tag=${call.localTag}`]],
      ['to', [`<${call.remoteUri}>`]],
      ['call-id', [call.callId]],
      ['cseq', [`${call.localCSeq} INVITE`]],
      ['contact', [`<sip:cee@${call.tp.address}:${call.tp.port}>`]],
      ['allow', [ALLOW]],
      ['user-agent', [SERVER_NAME]],
      ['content-type', ['application/sdp']],
    ]);
    call.invite = { type: 'request', method: 'INVITE', uri: call.remoteTarget, headers, body };
    const ict = new InviteClientTransaction({
      req: call.invite, dest: call.rinfo, send: (m, r) => this.#send(m, r), logger: this.log, timers: this.timers,
      onResponse: (res, o) => this.#onInviteResponse(call, res, o),
      onTimeout: () => this.#endOutbound(call, 'failed', { reason: 'timerB', status: 408 }),
    });
    ict.onDone = (t) => this.inviteClients.get(t.key) === t && this.inviteClients.delete(t.key);
    call.ict = ict;
    this.inviteClients.set(ict.key, ict);
    ict.start();
  }

  #onInviteResponse(call, res, { retransmission = false } = {}) {
    if (res.status < 200) {
      if (res.status === 180 || res.status === 183) {
        if (!call.alerting) this.log.info('sip.call.ringing', { uri: call.uri, status: res.status });
        call.alerting = true; // sip.ringing: the phone says it is ringing
      }
      if (call.cancelPending) this.#sendCancel(call);
      return;
    }
    if (res.status >= 300) {
      if (call.state === 'ended') return; // e.g. the 487 after our CANCEL
      if ((res.status === 401 || res.status === 407) && call.trunk && call.authTries++ < 2 && !retransmission && this.#retryInviteWithAuth(call, res)) return;
      return this.#endOutbound(call, res.status === 486 || res.status === 600 ? 'busy' : 'rejected', { reason: 'rejected', status: res.status });
    }
    // 2xx: ACK end-to-end to the Contact (a retransmitted 2xx gets the same ACK again).
    if (retransmission && call.ackMsg) return this.#send(call.ackMsg, call.ackDest);
    const to = parseNameAddr(header(res, 'to'));
    call.remoteTag = to.params.tag ?? null;
    const contact = values(res, 'contact')[0];
    if (contact) call.remoteTarget = parseNameAddr(contact).uri;
    this.#sendAck(call);
    if (call.state === 'ended') return this.#sendBye(call); // answered just as we gave up (§9.1 race)
    let answer;
    try {
      answer = parseSdp(res.body);
      if (!offersPcmu(answer)) throw new SdpError('answer has no PCMU');
    } catch (err) {
      this.log.warn('sip.call.badAnswer', { uri: call.uri, message: err.message });
      this.#endOutbound(call, 'failed', { reason: 'badAnswer' });
      return this.#sendBye(call);
    }
    call.offer = answer;
    call.state = 'active';
    call.answeredAt = Date.now();
    this.timers.clearTimeout(call.ringTimer);
    for (const t of call.waitTimers ?? []) this.timers.clearTimeout(t);
    call.rtp.start({ address: answer.address, port: answer.port, telephoneEvent: answer.telephoneEvent,
      onDigit: (d) => this.#onDigit(call, d) });
    this.log.info('sip.call.answered', { direction: 'out', uri: call.uri, rtp: `${answer.address}:${answer.port}` });
    this.#settle(call, { reason: 'answered' });
  }

  #sendAck(call) {
    call.ackDest = this.#dest(call.remoteTarget, call.rinfo);
    call.ackMsg = {
      type: 'request', method: 'ACK', uri: call.remoteTarget, body: '',
      headers: new Map([
        ['via', [`SIP/2.0/UDP ${call.tp.address}:${call.tp.port};branch=z9hG4bK${randomToken(8)};rport`]],
        ['max-forwards', ['70']],
        ['from', call.invite.headers.get('from')],
        ['to', [`<${call.remoteUri}>${call.remoteTag ? `;tag=${call.remoteTag}` : ''}`]],
        ['call-id', [call.callId]],
        ['cseq', [`${call.localCSeq} ACK`]],
      ]),
    };
    this.#send(call.ackMsg, call.ackDest);
  }

  /** RFC 3261 §9.1: CANCEL copies the INVITE's Request-URI, top Via, From, To, Call-ID, CSeq number. */
  #sendCancel(call) {
    call.cancelPending = false;
    if (call.cancelSent) return;
    call.cancelSent = true;
    const h = call.invite.headers;
    const cancel = {
      type: 'request', method: 'CANCEL', uri: call.invite.uri, body: '',
      headers: new Map([
        ['via', [h.get('via')[0]]], ['max-forwards', ['70']], ['from', h.get('from')], ['to', h.get('to')],
        ['call-id', h.get('call-id')], ['cseq', [`${call.localCSeq} CANCEL`]],
      ]),
    };
    this.client.send(cancel, call.rinfo, (r) => this.log.info('sip.cancel.result', { status: r.status, timeout: Boolean(r.timeout) }));
  }

  /** End a ringing outbound call with an outcome for WAIT_ANSWER (CANCEL if still ringing). */
  #endOutbound(call, outcome, info = {}) {
    if (call.state === 'ended') return;
    this.log.info('sip.call.outcome', { uri: call.uri, outcome, ...info });
    this.#settle(call, { reason: outcome, ...(info.status ? { status: info.status } : {}) });
    const cancel = call.state === 'ringing' && !info.status; // a final response needs no CANCEL
    this.#endCall(call, info.reason ?? outcome, { cancel });
  }

  #settle(call, result) {
    call.outcome ??= result;
    for (const w of call.waiters.splice(0)) w(result);
  }

  // ---------------------------------------------------------------- in-call digits

  #onDigit(call, digit) {
    if (call.state !== 'active') return;
    if (call.watch) return call.watch.onDigit(digit); // an IVR menu has the keypad
    const phone = this.phones.find((p) => p.name === call.section);
    this.timers.clearTimeout(call.dtmfTimer);
    call.dtmf += digit;
    for (let i = 0; i < call.dtmf.length; i++) { // the digits so far, then each shorter suffix
      const tail = call.dtmf.slice(i);
      const hit = phone?.dtmf.find((p) => p.re.test(tail));
      if (hit) {
        this.log.info('sip.dtmf.match', { digits: tail, cause: hit.cause });
        call.dtmf = '';
        this.cm?.emit(hit.cause, { source: `sip:dtmf:${tail}`, section: phone.name, phone: call.line });
        return;
      }
    }
    call.dtmfTimer = this.timers.setTimeout(() => {
      this.log.info('sip.dtmf.unmatched', { digits: call.dtmf });
      call.dtmf = '';
    }, (phone?.dtmfTimeoutSec ?? 3) * 1000);
    call.dtmfTimer.unref?.();
  }

  // ---------------------------------------------------------------- receive

  #onDatagram(buf, rinfo) {
    if (buf.length <= 4 && /^\s*$/.test(buf.toString())) return; // CRLF keep-alive (RFC 5626 §3.5.1)
    let msg;
    try {
      msg = parseMessage(buf);
    } catch (err) {
      if (!(err instanceof SipParseError)) throw err;
      this.log.warn('sip.badMessage', { from: `${rinfo.address}:${rinfo.port}`, message: err.message });
      return;
    }
    this.log.debug('sip.rx', { from: `${rinfo.address}:${rinfo.port}`, line: msg.type === 'request' ? `${msg.method} ${msg.uri}` : `${msg.status} ${msg.reason}` });
    if (this.cfg.traceMessages) this.log.info('sip.trace', { dir: 'rx', peer: `${rinfo.address}:${rinfo.port}`, text: buf.toString() });
    try {
      if (msg.type === 'response') {
        if (this.client.receive(msg)) return;
        return void this.inviteClients.get(transactionKey(msg))?.receive(msg);
      }
      switch (msg.method) {
        case 'INVITE':
          return this.#onInvite(msg, rinfo);
        case 'ACK':
          return this.#onAck(msg);
        case 'CANCEL':
          return this.#onCancel(msg, rinfo);
        case 'BYE':
          return this.server.receive(msg, rinfo, (req, r, respond) => respond(this.#onBye(req)));
        default:
          return this.server.receive(msg, rinfo, (req, r, respond) => respond(this.#handle(req, r)));
      }
    } catch (err) {
      if (!(err instanceof SipParseError)) throw err;
      this.log.warn('sip.badMessage', { from: `${rinfo.address}:${rinfo.port}`, message: err.message });
    }
  }

  #handle(req, rinfo) {
    switch (req.method) {
      case 'REGISTER': {
        if (this.#tp(rinfo).auth === 'digest') {
          const denied = this.#authenticate(req, rinfo, (() => {
          try {
            return parseUri(parseNameAddr(header(req, 'to')).uri);
          } catch {
            return null;
          }
        })());
          if (denied) return denied;
        }
        return this.registrar.handleRegister(req, rinfo);
      }
      case 'OPTIONS':
        return buildResponse(req, 200, { toTag: 'cee', headers: [['allow', ALLOW], ['accept', 'application/sdp']] });
      default:
        return buildResponse(req, 501, { toTag: 'cee' });
    }
  }

  /**
   * Digest check for a request on the LAN socket against the credentials of the AOR it claims
   * (To of a REGISTER, From of an INVITE). null = authenticated; otherwise the response to send:
   * 404 (REGISTER for an AOR that isn't one of our phones, RFC 3261 §10.3 step 3), 403 (an INVITE
   * from no phone of ours, a phone without a password, or a locked-out address), 401 + challenge.
   */
  #authenticate(req, rinfo, claimed) {
    const line = claimed ? this.#lineOfUri(claimed, { aliases: false }) : null;
    if (!line) {
      this.log.warn('sip.auth.unknownAor', { method: req.method, claims: claimed ? `${claimed.user}@${claimed.host}` : null, from: `${rinfo.address}:${rinfo.port}` });
      return buildResponse(req, req.method === 'REGISTER' ? 404 : 403, { toTag: randomToken(4) });
    }
    if (!this.creds.has(line.aor)) {
      this.log.warn('sip.auth.noPassword', { method: req.method, aor: line.aor, hint: 'set the phone\'s password in /config' });
      return buildResponse(req, 403, { toTag: randomToken(4) });
    }
    const r = this.auth.verify(req, rinfo.address, { user: line.user, ha1Of: (alg) => this.creds.ha1(line.aor, alg) });
    if (r.ok) return null;
    if (r.locked) {
      this.log.warn('sip.auth.locked', { method: req.method, from: rinfo.address });
      return buildResponse(req, 403, { toTag: randomToken(4) });
    }
    if (r.reason === 'bad') this.log.warn('sip.auth.failed', { method: req.method, from: `${rinfo.address}:${rinfo.port}`, why: r.why });
    else this.log.debug('sip.auth.challenge', { method: req.method, from: `${rinfo.address}:${rinfo.port}`, stale: Boolean(r.stale) });
    return buildResponse(req, 401, { toTag: randomToken(4), headers: this.auth.challenge({ stale: r.stale }).map((v) => ['www-authenticate', v]) });
  }

  /**
   * An INVITE from the very address:port a phone registered from (on the LAN, after digest) is
   * not challenged again (owner, decisions.md 2026-11-18): the REGISTER proved the password and
   * the call comes on the same flow. Any other source claiming that From is still challenged.
   */
  #fromRegisteredFlow(req, rinfo) {
    let line = null;
    try {
      line = this.#lineOfUri(parseNameAddr(header(req, 'from')).uri, { aliases: false });
    } catch {
      return false;
    }
    if (!line) return false;
    const ok = this.registrar.lookup(line.aor).some((b) => b.source?.via === rinfo.via && b.source.address === rinfo.address && b.source.port === rinfo.port);
    if (ok) this.log.debug('sip.auth.registeredFlow', { aor: line.aor, from: `${rinfo.address}:${rinfo.port}` });
    return ok;
  }

  #inDialog(req) {
    const call = [...this.calls.values()].find((c) => c.callId === header(req, 'call-id'));
    if (!call) return null;
    const toTag = parseNameAddr(header(req, 'to')).params.tag;
    const fromTag = parseNameAddr(header(req, 'from')).params.tag;
    return toTag === call.localTag && fromTag === call.remoteTag ? call : null;
  }

  #onInvite(req, rinfo) {
    const key = transactionKey(req);
    const existing = this.inviteTxs.get(key);
    if (existing) return existing.retransmission();
    if ([...this.calls.values()].some((c) => c.ok && header(req, 'call-id') === c.callId) && !parseNameAddr(header(req, 'to')).params.tag) {
      return; // a retransmission of the answered INVITE is covered by the 2xx retransmissions
    }

    const tx = new InviteServerTransaction({ req, rinfo, send: (m, r) => this.#send(m, r), logger: this.log, timers: this.timers,
      onDone: (t) => this.inviteTxs.get(t.key) === t && this.inviteTxs.delete(t.key) });
    this.inviteTxs.set(key, tx);

    const toTag = parseNameAddr(header(req, 'to')).params.tag;
    if (toTag) { // re-INVITE
      const call = this.#inDialog(req);
      if (!call) return tx.respond(this.#response(req, 481, null));
      // Session refresh or a media change we don't act on: answer with our session unchanged.
      if (call.state !== 'active') return tx.respond(this.#response(req, 491, call.localTag));
      this.log.info('sip.call.reinvite', { callId: call.callId });
      return tx.respond(this.#response(req, 200, call.localTag, { contact: true, body: call.sdp, tp: call.tp }));
    }

    const fromTrunk = this.#trunkFrom(rinfo); // a provider calling in: never challenged
    if (!fromTrunk && this.#tp(rinfo).auth === 'digest' && !this.#fromRegisteredFlow(req, rinfo)) {
      const denied = this.#authenticate(req, rinfo, (() => {
          try {
            return parseUri(parseNameAddr(header(req, 'from')).uri);
          } catch {
            return null;
          }
        })());
      if (denied) return tx.respond(denied);
    }
    tx.respond(buildResponse(req, 100));
    const from = parseNameAddr(header(req, 'from'));
    let digits = '';
    try {
      digits = parseUri(req.uri).user;
    } catch { /* digits stay empty */ }
    const line = fromTrunk ? this.lines.find((l) => l.trunk === fromTrunk) : (this.#lineOfUri(from.uri) ?? this.lines[0]); // which phone (or trunk) is calling
    this.log.info('sip.call.incoming', { phone: line.name, digits, from: from.uri, display: from.display, callId: header(req, 'call-id') });

    if (this.#full(line)) {
      this.log.info('sip.call.busy', { phone: line.name, digits });
      return tx.respond(this.#response(req, 486, randomToken(4)));
    }
    let offer;
    try {
      if (!/application\/sdp/i.test(header(req, 'content-type') ?? '') || !req.body) throw new SdpError('no SDP offer');
      offer = parseSdp(req.body);
      if (!offersPcmu(offer)) throw new SdpError(`PCMU not offered (m=audio ${offer.port} ${offer.proto} ${offer.payloads.join(' ')})`);
    } catch (err) {
      if (!(err instanceof SdpError)) throw err;
      this.log.warn('sip.call.rejected', { status: 488, digits, message: err.message });
      return tx.respond(this.#response(req, 488, randomToken(4)));
    }

    const match = this.#matchDial(digits, line.name);
    if (line.trunk && !line.trunk.cfg.inbound) {
      this.log.info('sip.call.rejected', { status: 480, trunk: line.name, digits, reason: 'no trunk.inbound phone' });
      return tx.respond(this.#response(req, 480, randomToken(4)));
    }
    if (!match && !line.trunk) {
      this.log.info('sip.call.rejected', { status: 404, digits, reason: 'no dialPattern matches' });
      return tx.respond(this.#response(req, 404, randomToken(4)));
    }

    const contact = values(req, 'contact')[0];
    const call = {
      state: 'incoming', invite: req, inviteTx: tx, rinfo, tp: this.#tp(rinfo), digits, offer,
      callId: header(req, 'call-id'), localTag: randomToken(4), remoteTag: from.params.tag,
      remoteUri: from.uri, localUri: parseNameAddr(header(req, 'to')).uri,
      remoteTarget: contact ? parseNameAddr(contact).uri : from.uri,
      localCSeq: 1, sessionId: Date.now(), owner: null, ok: null, rtp: null, sdp: null, answerTimer: null,
      section: match.section, dtmf: '', dtmfTimer: null, line: line.name,
    };
    this.calls.set(call.callId, call);
    call.answerTimer = this.timers.setTimeout(() => {
      this.log.info('sip.call.rejected', { status: 480, digits, reason: `not answered in ${this.cfg.answerTimeoutSec} s` });
      this.#endCall(call, 'notAnswered', { reject: 480 });
    }, (this.cfg.answerTimeoutSec ?? 15) * 1000);
    call.answerTimer.unref?.();

    const rtp = this.createRtp({ bindAddress: call.tp.address, portMin: this.cfg.rtpPortMin, portMax: this.cfg.rtpPortMax,
      logger: this.log, soundDir: this.soundDir });
    rtp.bind().then(() => {
      if (call.state === 'ended') return rtp.close();
      call.rtp = rtp;
      if (match) this.cm?.emit(match.cause, { source: `sip:${digits}`, section: match.section, phone: line.trunk ? undefined : line.name });
      if (line.trunk) this.#ringInbound(call, line.trunk);
    }).catch((err) => {
      this.log.error('sip.call.rtpFailed', { err });
      this.#endCall(call, 'rtpFailed', { reject: 500 });
    });
  }

  /** sip_phone sections for this phone (phone = its name or *). */
  #sectionsFor(line) {
    return this.phones.filter((p) => !p.phone || p.phone === '*' || p.phone === line);
  }
  #sectionFor(line) {
    return this.#sectionsFor(line)[0]?.name ?? null;
  }

  #matchDial(digits, line) {
    const sections = this.#sectionsFor(line);
    for (const phone of sections) {
      for (const p of phone.patterns) if (p.re.test(digits)) return { cause: p.cause, section: phone.name };
    }
    const fallback = sections.find((p) => p.noMatchCause);
    return fallback ? { cause: fallback.noMatchCause, section: fallback.name } : null;
  }

  #onAck(req) {
    const tx = this.inviteTxs.get(transactionKey(req));
    if (tx) return tx.ack(); // ACK of a non-2xx final (same branch)
    const call = this.#inDialog(req);
    if (call?.ok) call.ok.ack();
  }

  #onCancel(req, rinfo) {
    const inviteKey = transactionKey(req).replace(/\|CANCEL$/, '|INVITE');
    const tx = this.inviteTxs.get(inviteKey);
    // RFC 3261 §9.2: 200 to the CANCEL (481 if it matches nothing), then 487 to the INVITE.
    const call = [...this.calls.values()].find((c) => c.inviteTx === tx) ?? null;
    this.server.receive(req, rinfo, (r, ri, respond) => respond(buildResponse(r, tx ? 200 : 481, { toTag: call?.localTag ?? 'cee' })));
    if (tx && call && call.state === 'incoming') {
      this.log.info('sip.call.cancelled', { digits: call.digits });
      this.#endCall(call, 'cancelled', { reject: 487 });
    }
  }

  #onBye(req) {
    const call = this.#inDialog(req);
    if (!call) return buildResponse(req, 481, { toTag: 'cee' });
    this.log.info('sip.call.remoteHangup', { digits: call.digits, callId: call.callId });
    const owner = call.owner;
    this.#endCall(call, 'remoteHangup', {});
    owner?.remoteHangup?.();
    return buildResponse(req, 200);
  }

  // ---------------------------------------------------------------- call end

  #endCall(call, reason, { bye = false, reject = null, cancel = true }) {
    if (call.state === 'ended') return;
    const was = call.state;
    call.state = 'ended';
    if (this.calls.get(call.callId) === call) this.calls.delete(call.callId);
    this.timers.clearTimeout(call.answerTimer);
    this.timers.clearTimeout(call.ringTimer);
    for (const t of call.waitTimers ?? []) this.timers.clearTimeout(t);
    if (call.direction === 'out') {
      this.#settle(call, { reason: 'failed' }); // a WAIT_ANSWER still waiting gets an outcome
      if (was === 'ringing' && cancel && call.invite) {
        if (call.ict?.provisional) this.#sendCancel(call);
        else call.cancelPending = true; // §9.1: CANCEL only after a provisional
      }
    }
    this.timers.clearTimeout(call.dtmfTimer);
    call.ok?.ack(); // stop 2xx retransmissions
    call.rtp?.close();
    if (was === 'incoming' && reject) call.inviteTx.respond(this.#response(call.invite, reject, call.localTag));
    if (was === 'active' && bye) this.#sendBye(call);
    const durationSec = call.answeredAt ? Math.round((Date.now() - call.answeredAt) / 100) / 10 : 0;
    this.log.info('sip.call.ended', { phone: call.line, digits: call.digits, reason, durationSec, rtp: call.rtp?.stats });
    const onEnded = call.onEnded;
    call.onEnded = null;
    onEnded?.(reason); // a bridge ends its other leg
    this.#unwatch(call, 'callEnded');
  }

  #sendBye(call) {
    const dest = this.#dest(call.remoteTarget, call.rinfo);
    const bye = {
      type: 'request', method: 'BYE', uri: call.remoteTarget,
      headers: [
        ['via', `SIP/2.0/UDP ${call.tp.address}:${call.tp.port};branch=z9hG4bK${randomToken(8)};rport`],
        ['max-forwards', '70'],
        ['from', `<${call.localUri}>;tag=${call.localTag}`],
        ['to', `<${call.remoteUri}>;tag=${call.remoteTag}`],
        ['call-id', call.callId],
        ['cseq', `${++call.localCSeq} BYE`],
        ['user-agent', SERVER_NAME],
      ],
      body: '',
    };
    // headers as a Map for transactionKey (it reads msg.headers.get('via')).
    const keyed = { ...bye, headers: new Map(bye.headers.map(([n, v]) => [n, [v]])) };
    this.client.send(keyed, dest, (r) => this.log.info('sip.bye.result', { status: r.status, timeout: Boolean(r.timeout) }));
  }

  // ---------------------------------------------------------------- send

  #response(req, status, toTag, { contact = false, body = '', tp = this.firstTp } = {}) {
    const headers = [];
    if (contact) headers.push(['contact', `<sip:cee@${tp.address}:${tp.port}>`], ['allow', ALLOW]);
    if (body) headers.push(['content-type', 'application/sdp']);
    return buildResponse(req, status, { toTag: toTag ?? undefined, headers, body });
  }

  #send(original, rinfo) {
    // Work on a copy: a stored response is re-sent unchanged for retransmitted requests.
    const entries = original.headers instanceof Map
      ? [...original.headers].flatMap(([n, vs]) => vs.map((v) => [n, v]))
      : original.headers.map(([n, v]) => [n, v]);
    const msg = { ...original, headers: entries };
    if (msg.type === 'response') {
      const top = msg.headers.find(([n]) => n === 'via');
      if (top) top[1] = fillViaReceived(top[1], rinfo);
      msg.headers.push(['server', SERVER_NAME]);
    }
    const text = serialize(msg);
    this.log.debug('sip.tx', { via: rinfo.via ?? this.firstTp.name, to: `${rinfo.address}:${rinfo.port}`, line: text.slice(0, text.indexOf('\r\n')) });
    if (this.cfg.traceMessages) this.log.info('sip.trace', { dir: 'tx', peer: `${rinfo.address}:${rinfo.port}`, text });
    this.#tp(rinfo).socket?.send(Buffer.from(text), rinfo.port, rinfo.address);
  }
}

/** RFC 3261 §18.2.1 `received` and RFC 3581 `rport` on the top Via of a response. */
export function fillViaReceived(via, rinfo) {
  let v = via;
  const parsed = parseVia(via);
  if (/;\s*rport(?=;|$)/i.test(v)) v = v.replace(/;\s*rport(?=;|$)/i, `;rport=${rinfo.port}`);
  if (parsed.host !== rinfo.address && !/;\s*received=/i.test(v)) v += `;received=${rinfo.address}`;
  return v;
}
