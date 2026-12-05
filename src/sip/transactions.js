// SIP server transactions over UDP (RFC 3261 §17.2). Phase 1: non-INVITE server transactions
// (REGISTER, OPTIONS, BYE...), so retransmitted requests are absorbed and answered with the same
// response instead of being processed twice. INVITE server/client and non-INVITE client
// transactions are added with the call phases.
//
// Matching (§17.2.3): the top Via's branch (RFC 3261 magic cookie z9hG4bK), its sent-by, and the
// method (ACK matches the INVITE). Requests without the magic cookie (RFC 2543 peers) are matched
// on Call-ID + CSeq + top Via instead.
// Timer J = 64·T1 for UDP: how long a completed transaction keeps answering retransmissions.

import { header, parseVia, parseCSeq } from './message.js';

export const T1 = 500;
export const TIMER_J = 64 * T1;

export function transactionKey(msg) {
  const via = parseVia(msg.headers.get('via')[0]);
  const method = parseCSeq(header(msg, 'cseq')).method;
  const m = method === 'ACK' ? 'INVITE' : method;
  const sentBy = `${via.host}:${via.port ?? 5060}`;
  if (via.params.branch?.startsWith('z9hG4bK')) return `${via.params.branch}|${sentBy}|${m}`;
  return `${header(msg, 'call-id')}|${parseCSeq(header(msg, 'cseq')).seq}|${sentBy}|${m}`;
}

export class ServerTransactions {
  /** send(msg, rinfo) transmits a response; handle(req, rinfo, respond) is the TU. */
  constructor({ send, logger, timerJ = TIMER_J }) {
    this.send = send;
    this.log = logger;
    this.timerJ = timerJ;
    this.txs = new Map();
  }

  /** Feed a non-INVITE request. Returns true if it was a retransmission (already answered). */
  receive(req, rinfo, handle) {
    const key = transactionKey(req);
    const tx = this.txs.get(key);
    if (tx) {
      if (tx.response) this.send(tx.response, rinfo);
      this.log?.debug('sip.retransmission', { method: req.method, answered: Boolean(tx.response) });
      return true;
    }
    const entry = { response: null, timer: null };
    this.txs.set(key, entry);
    const respond = (res) => {
      if (entry.response && entry.response.status >= 200) return; // already final
      entry.response = res;
      this.send(res, rinfo);
      if (res.status >= 200) {
        entry.timer = setTimeout(() => this.txs.delete(key), this.timerJ);
        entry.timer.unref?.();
      }
    };
    handle(req, rinfo, respond);
    return false;
  }

  stop() {
    for (const tx of this.txs.values()) clearTimeout(tx.timer);
    this.txs.clear();
  }
}

export const T2 = 4000;
export const TIMER_H = 64 * T1; // INVITE server: wait for the ACK of a final response
export const TIMER_F = 64 * T1; // non-INVITE client: give up

/**
 * INVITE server transaction (RFC 3261 §17.2.1) for UDP: a retransmitted INVITE gets the latest
 * response again; a non-2xx final is retransmitted (Timer G: T1, doubling to T2) until its ACK
 * (same branch) or Timer H. A 2xx ends the transaction at once — the TU (call) retransmits the
 * 2xx itself until the end-to-end ACK (§13.3.1.4), see retransmit2xx().
 */
export class InviteServerTransaction {
  constructor({ req, rinfo, send, logger, onDone = () => {}, timers = { setTimeout, clearTimeout } }) {
    Object.assign(this, { req, rinfo, send, log: logger, onDone, timers });
    this.key = transactionKey(req);
    this.last = null;
    this.state = 'proceeding';
    this.timer = null;
    this.timerH = null;
  }

  respond(res) {
    if (this.state !== 'proceeding') return;
    this.last = res;
    this.send(res, this.rinfo);
    if (res.status < 200) return;
    if (res.status < 300) return this.#terminate(); // the call owns 2xx retransmission
    this.state = 'completed';
    let interval = T1;
    const again = () => {
      this.timer = this.timers.setTimeout(() => {
        this.send(this.last, this.rinfo);
        interval = Math.min(interval * 2, T2);
        again();
      }, interval);
      this.timer.unref?.();
    };
    again();
    this.timerH = this.timers.setTimeout(() => {
      this.log?.warn('sip.ack.timeout', { status: res.status, callId: header(this.req, 'call-id') });
      this.#terminate();
    }, TIMER_H);
    this.timerH.unref?.();
  }

  /** A retransmitted INVITE. */
  retransmission() {
    if (this.last) this.send(this.last, this.rinfo);
  }

  /** The ACK of our non-2xx final (same branch). */
  ack() {
    if (this.state === 'completed') this.#terminate(); // Timer I is 0 on UDP after the wait: keep it simple
  }

  #terminate() {
    this.state = 'terminated';
    this.timers.clearTimeout(this.timer);
    this.timers.clearTimeout(this.timerH);
    // Keep absorbing stray retransmissions for a while (Timer J-like), then forget.
    const t = this.timers.setTimeout(() => this.onDone(this), TIMER_J);
    t.unref?.();
  }

  stop() {
    this.timers.clearTimeout(this.timer);
    this.timers.clearTimeout(this.timerH);
    this.state = 'terminated';
  }
}

/** The 2xx to an INVITE, retransmitted T1 → doubling to T2 until ack() or 64·T1 (onTimeout). */
export function retransmit2xx({ send, res, rinfo, onTimeout, timers = { setTimeout, clearTimeout } }) {
  let interval = T1;
  let timer = null;
  let stopped = false;
  const again = () => {
    timer = timers.setTimeout(() => {
      if (stopped) return;
      send(res, rinfo);
      interval = Math.min(interval * 2, T2);
      again();
    }, interval);
    timer.unref?.();
  };
  again();
  const giveUp = timers.setTimeout(() => {
    if (stopped) return;
    stopped = true;
    timers.clearTimeout(timer);
    onTimeout();
  }, 64 * T1);
  giveUp.unref?.();
  return {
    resend: () => send(res, rinfo),
    ack() {
      stopped = true;
      timers.clearTimeout(timer);
      timers.clearTimeout(giveUp);
    },
  };
}

/**
 * Non-INVITE client transactions (RFC 3261 §17.1.2) over UDP: the request is retransmitted
 * (Timer E: T1 doubling to T2; T2 once a provisional arrived) until a final response or Timer F.
 * done(result) gets { status, res } (the final response) or { status: 408, timeout: true }.
 */
export class ClientTransactions {
  constructor({ send, logger, timers = { setTimeout, clearTimeout } }) {
    Object.assign(this, { sendRaw: send, log: logger, timers });
    this.txs = new Map();
  }

  send(req, dest, done = () => {}) {
    const key = transactionKey(req);
    const tx = { req, dest, done, interval: T1, timer: null, timerF: null };
    this.txs.set(key, tx);
    const again = () => {
      tx.timer = this.timers.setTimeout(() => {
        this.sendRaw(req, dest);
        tx.interval = Math.min(tx.interval * 2, T2);
        again();
      }, tx.interval);
      tx.timer.unref?.();
    };
    this.sendRaw(req, dest);
    again();
    tx.timerF = this.timers.setTimeout(() => this.#end(key, { status: 408, timeout: true }), TIMER_F);
    tx.timerF.unref?.();
  }

  /** A response; returns true if it belonged to one of our transactions. */
  receive(res) {
    const key = transactionKey(res);
    const tx = this.txs.get(key);
    if (!tx) return false;
    if (res.status < 200) tx.interval = T2;
    else this.#end(key, { status: res.status, res }); // res: the response (challenges, Expires — trunks)
    return true;
  }

  #end(key, result) {
    const tx = this.txs.get(key);
    if (!tx) return;
    this.txs.delete(key);
    this.timers.clearTimeout(tx.timer);
    this.timers.clearTimeout(tx.timerF);
    tx.done(result);
  }

  stop() {
    for (const tx of this.txs.values()) {
      this.timers.clearTimeout(tx.timer);
      this.timers.clearTimeout(tx.timerF);
    }
    this.txs.clear();
  }
}

export const TIMER_D = 32000; // INVITE client: absorb retransmitted finals (UDP)
export const TIMER_B = 64 * T1; // INVITE client: no response at all

/**
 * INVITE client transaction (RFC 3261 §17.1.1, with the RFC 6026 "Accepted" state for 2xx):
 * Timer A retransmits the INVITE (T1, doubling) until any response; Timer B (64·T1) with no
 * response at all → onTimeout. A non-2xx final is ACKed here (same branch, §17.1.1.3) and every
 * retransmission of it re-ACKed until Timer D. Each 2xx (first and retransmitted) is passed to
 * onResponse — the TU (call) owns the end-to-end ACK (§13.2.2.4).
 */
export class InviteClientTransaction {
  constructor({ req, dest, send, onResponse, onTimeout, logger, timers = { setTimeout, clearTimeout } }) {
    Object.assign(this, { req, dest, sendRaw: send, onResponse, onTimeout, log: logger, timers });
    this.key = transactionKey(req);
    this.state = 'calling';
    this.timerA = null;
    this.timerB = null;
    this.timerD = null;
    this.ack = null;
    this.provisional = false;
  }

  start() {
    this.sendRaw(this.req, this.dest);
    let interval = T1;
    const again = () => {
      this.timerA = this.timers.setTimeout(() => {
        if (this.state !== 'calling') return;
        this.sendRaw(this.req, this.dest);
        interval *= 2;
        again();
      }, interval);
      this.timerA.unref?.();
    };
    again();
    this.timerB = this.timers.setTimeout(() => {
      if (this.state !== 'calling') return;
      this.#stopTimers();
      this.state = 'terminated';
      this.onTimeout();
    }, TIMER_B);
    this.timerB.unref?.();
  }

  receive(res) {
    if (this.state === 'terminated') return;
    if (this.state === 'calling') {
      this.timers.clearTimeout(this.timerA);
      this.timers.clearTimeout(this.timerB);
    }
    if (res.status < 200) {
      if (this.state === 'calling') this.state = 'proceeding';
      this.provisional = true;
      return this.onResponse(res);
    }
    if (res.status < 300) {
      const first = this.state !== 'accepted';
      this.state = 'accepted';
      if (first) this.#linger();
      return this.onResponse(res, { retransmission: !first });
    }
    // non-2xx final: ACK it ourselves (hop-by-hop); retransmissions only get the ACK again.
    if (this.state === 'completed') return this.sendRaw(this.ack, this.dest);
    this.state = 'completed';
    this.ack = this.#ackFor(res);
    this.sendRaw(this.ack, this.dest);
    this.#linger();
    return this.onResponse(res);
  }

  /** RFC 3261 §17.1.1.3: ACK for a non-2xx: INVITE's Request-URI, top Via, From, Call-ID, CSeq
   *  number; To from the response (with its tag); Route as the INVITE. */
  #ackFor(res) {
    const h = this.req.headers;
    const headers = new Map([
      ['via', [h.get('via')[0]]],
      ['max-forwards', ['70']],
      ['from', h.get('from')],
      ['to', [header(res, 'to')]],
      ['call-id', h.get('call-id')],
      ['cseq', [`${parseCSeq(h.get('cseq')[0]).seq} ACK`]],
    ]);
    return { type: 'request', method: 'ACK', uri: this.req.uri, headers, body: '' };
  }

  #linger() {
    this.timerD = this.timers.setTimeout(() => {
      this.state = 'terminated';
      this.onDone?.(this);
    }, TIMER_D);
    this.timerD.unref?.();
  }

  #stopTimers() {
    this.timers.clearTimeout(this.timerA);
    this.timers.clearTimeout(this.timerB);
  }

  stop() {
    this.#stopTimers();
    this.timers.clearTimeout(this.timerD);
    this.state = 'terminated';
  }
}
