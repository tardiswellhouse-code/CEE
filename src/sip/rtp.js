// RTP for one call (RFC 3550, G.711 PCMU = payload type 0 per RFC 3551): 8000 Hz, 20 ms packets
// of 160 mu-law bytes.
//
// The stream is continuous from answer to BYE: whenever no sound plays we send mu-law silence
// (0xFF), so the phone's jitter buffer never starts and stops. Packet n is due at t0 + 20n ms
// (clock-anchored, no drift); a late timer sends the packets due, at most MAX_BURST at once —
// beyond that the missed slots are skipped (timestamp jumps, sequence stays continuous, as a
// real sender that lost CPU would do). Audio is never skipped, only delayed.
//
// play(step): `sox <file> -t raw -e mu-law -b 8 -c 1 -r 8000 -` feeds a byte queue; the sound is
// done when sox has exited and its last bytes have gone out (padded with silence). The first
// packet of each sound carries the marker bit (start of a talkspurt).
//
// Incoming RTP: counted per payload type; telephone-event packets (RFC 4733, the PT negotiated in
// the SDP, normally 101) become digits — one per event, the event being identified by its RTP
// timestamp (§2.5.1.3: every packet of an event, incl. the 3 redundant end packets, shares it).
// The first packet seen with a new timestamp reports the digit, so a lost start packet still
// counts. In-band DTMF in the audio is not detected (by design).
//
// Bridge (phone-to-phone, decisions.md 2026-11-18): bridge(a, b) links two sessions. Each keeps
// its own 20 ms clock, SSRC, sequence and timestamps; instead of silence it sends the PCMU bytes
// the other leg received, through a small queue (re-clocking: jitter and the two phones' clock
// drift are absorbed there — at most RELAY_MAX_MS queued, the oldest dropped beyond; after running
// dry it waits for RELAY_PREFILL_MS before sending again). Both legs are PCMU, so no transcoding.
// A telephone-event received on one leg is re-sent on the other with that leg's SSRC, sequence
// and event PT, its timestamp fixed per event (RFC 4733 §2.5.1.3). A PLAY into a bridged call
// takes the place of the relayed audio while it lasts.

import dgram from 'node:dgram';
import { spawn } from 'node:child_process';
import { pickSoundFile } from '../effects/audio.js';

export const PTIME_MS = 20;
export const SAMPLES = 160; // per packet at 8 kHz
export const MAX_BURST = 3;
const SILENCE = 0xff; // mu-law zero
const PT_PCMU = 0;
const EVENT_CHARS = '0123456789*#ABCD'; // RFC 4733 §3.2: events 0–15
export const RELAY_MAX_MS = 120;
export const RELAY_PREFILL_MS = 40;
const RELAY_MAX = (RELAY_MAX_MS / PTIME_MS) * SAMPLES;
const RELAY_PREFILL = (RELAY_PREFILL_MS / PTIME_MS) * SAMPLES;

/** Link two sessions: each sends what the other receives. → unbridge() */
export function bridge(a, b) {
  a.peer = b;
  b.peer = a;
  a.relay = { chunks: [], queued: 0, filling: true, eventTs: new Map() };
  b.relay = { chunks: [], queued: 0, filling: true, eventTs: new Map() };
  a.log.info('rtp.bridged', { a: a.port, b: b.port });
  return () => {
    for (const x of [a, b]) {
      x.peer = null;
      x.relay = null;
    }
  };
}

/** RFC 3550 §5.1 → { pt, marker, seq, ts, ssrc, payload } or null (not RTP v2 / truncated). */
export function parseRtp(buf) {
  if (buf.length < 12 || buf[0] >> 6 !== 2) return null;
  const cc = buf[0] & 0x0f;
  let off = 12 + cc * 4;
  if (buf[0] & 0x10) { // header extension
    if (buf.length < off + 4) return null;
    off += 4 + buf.readUInt16BE(off + 2) * 4;
  }
  let end = buf.length;
  if (buf[0] & 0x20) end -= buf[buf.length - 1]; // padding
  if (off > end) return null;
  return { pt: buf[1] & 0x7f, marker: Boolean(buf[1] & 0x80), seq: buf.readUInt16BE(2), ts: buf.readUInt32BE(4),
    ssrc: buf.readUInt32BE(8), payload: buf.subarray(off, end) };
}

/** RFC 4733 §2.3 payload → { event, end, volume, duration } or null. */
export function parseTelephoneEvent(payload) {
  if (payload.length < 4) return null;
  return { event: payload[0], end: Boolean(payload[1] & 0x80), volume: payload[1] & 0x3f, duration: payload.readUInt16BE(2) };
}

export function rtpHeader({ marker = false, pt = PT_PCMU, seq, ts, ssrc }) {
  const h = Buffer.alloc(12);
  h[0] = 0x80; // V=2, no padding / extension / CSRC
  h[1] = (marker ? 0x80 : 0) | (pt & 0x7f);
  h.writeUInt16BE(seq & 0xffff, 2);
  h.writeUInt32BE(ts >>> 0, 4);
  h.writeUInt32BE(ssrc >>> 0, 8);
  return h;
}

const realClock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t),
};

export class RtpSession {
  /**
   * @param {object} o
   * @param {string} o.bindAddress
   * @param {number} o.portMin
   * @param {number} o.portMax
   * @param {object} o.logger
   * @param {string} [o.soundDir]
   * @param {() => object} [o.createSocket]
   * @param {typeof spawn} [o.spawnFn]
   * @param {{now(): number, setTimeout: Function, clearTimeout: Function}} [o.clock]
   */
  constructor({ bindAddress, portMin, portMax, logger, soundDir = '', createSocket = () => dgram.createSocket('udp4'),
    spawnFn = spawn, clock = realClock }) {
    Object.assign(this, { bindAddress, portMin, portMax, log: logger, soundDir, createSocket, spawnFn, clock });
    this.socket = null;
    this.port = null;
    this.remote = null;
    this.timer = null;
    this.current = null; // the sound being played
    this.seq = Math.floor(Math.random() * 0x10000);
    this.ts0 = Math.floor(Math.random() * 0x100000000);
    this.ssrc = Math.floor(Math.random() * 0x100000000);
    this.stats = { sent: 0, skipped: 0, underruns: 0, received: 0, receivedFrom: null, receivedByPt: {}, dtmfEvents: 0 };
    this.telephoneEvent = null; // PT from the SDP
    this.onDigit = null;
    this.lastEvent = null; // { ssrc, ts } of the last event reported
    this.peer = null; // the bridged session, if any
    this.relay = null; // { chunks, queued, filling, eventTs } — audio from the peer
  }

  /** Audio the peer received (bridge): queued for our next packets. */
  feed(payload) {
    const r = this.relay;
    if (!r) return;
    r.chunks.push(Buffer.from(payload));
    r.queued += payload.length;
    while (r.queued > RELAY_MAX && r.chunks.length) { // too far behind: drop the oldest
      const c = r.chunks.shift();
      r.queued -= c.length;
      this.stats.relayDropped = (this.stats.relayDropped ?? 0) + c.length;
    }
  }

  /** A telephone-event the peer received (bridge): re-send it on this leg. */
  feedEvent(payload, srcTs, marker) {
    if (!this.relay || this.telephoneEvent === null || !this.socket || !this.remote) return;
    const m = this.relay.eventTs;
    if (!m.has(srcTs)) {
      m.set(srcTs, this.ts0 + this.n * SAMPLES); // this event's timestamp on our leg
      if (m.size > 16) m.delete(m.keys().next().value);
    }
    const head = rtpHeader({ marker, pt: this.telephoneEvent, seq: this.seq, ts: m.get(srcTs), ssrc: this.ssrc });
    this.seq = (this.seq + 1) & 0xffff;
    this.stats.relayedEvents = (this.stats.relayedEvents ?? 0) + 1;
    this.socket.send(Buffer.concat([head, payload]), this.remote.port, this.remote.address);
  }

  /** Bind an even port in [portMin, portMax] (RFC 3550 §11: RTP on even, RTCP on odd). */
  async bind() {
    const first = this.portMin + (this.portMin % 2);
    for (let port = first; port <= this.portMax; port += 2) {
      const s = this.createSocket();
      try {
        await new Promise((resolve, reject) => {
          s.once('error', reject);
          s.bind(port, this.bindAddress, () => {
            s.off('error', reject);
            resolve();
          });
        });
      } catch (err) {
        s.close?.();
        if (err.code === 'EADDRINUSE') continue;
        throw err;
      }
      s.on('error', (err) => this.log.error('rtp.socket', { err }));
      s.on('message', (buf, rinfo) => this.receive(buf, rinfo));
      this.socket = s;
      this.port = port;
      return port;
    }
    throw new Error(`no free RTP port in ${this.portMin}-${this.portMax}`);
  }

  /** One incoming datagram (public for tests). */
  receive(buf, rinfo) {
    this.stats.received++;
    this.stats.receivedFrom ??= `${rinfo.address}:${rinfo.port}`;
    const p = parseRtp(buf);
    if (!p) return;
    this.stats.receivedByPt[p.pt] = (this.stats.receivedByPt[p.pt] ?? 0) + 1;
    if (this.peer) {
      if (p.pt === PT_PCMU) this.peer.feed(p.payload);
      else if (this.telephoneEvent !== null && p.pt === this.telephoneEvent) this.peer.feedEvent(p.payload, p.ts, p.marker);
    }
    if (this.telephoneEvent === null || p.pt !== this.telephoneEvent) return;
    const ev = parseTelephoneEvent(p.payload);
    if (!ev) return;
    if (this.lastEvent && this.lastEvent.ssrc === p.ssrc && this.lastEvent.ts === p.ts) return; // same event
    this.lastEvent = { ssrc: p.ssrc, ts: p.ts };
    this.stats.dtmfEvents++;
    const digit = EVENT_CHARS[ev.event] ?? null;
    this.log.info('rtp.dtmf', { digit, event: ev.event, ts: p.ts, end: ev.end, durationMs: ev.duration / 8 });
    if (digit !== null) this.onDigit?.(digit);
  }

  /** Start the 20 ms stream to the offer's address/port; telephone-event PT and digit callback. */
  start({ address, port, telephoneEvent = null, onDigit = null }) {
    this.telephoneEvent = telephoneEvent;
    this.onDigit = onDigit;
    this.remote = { address, port };
    this.t0 = this.clock.now();
    this.n = 0; // packet slots elapsed (sent or skipped)
    this.#schedule();
    this.log.info('rtp.start', { local: this.port, remote: `${address}:${port}`, ssrc: this.ssrc });
  }

  #schedule() {
    const due = this.t0 + this.n * PTIME_MS;
    this.timer = this.clock.setTimeout(() => this.#onTimer(), Math.max(0, due - this.clock.now()));
  }

  #onTimer() {
    this.timer = null;
    if (!this.socket) return;
    const slots = Math.floor((this.clock.now() - this.t0) / PTIME_MS) + 1; // slots due by now
    let behind = slots - this.n;
    if (behind > MAX_BURST) {
      this.stats.skipped += behind - MAX_BURST;
      this.n += behind - MAX_BURST;
      behind = MAX_BURST;
    }
    for (let i = 0; i < behind; i++) this.#sendPacket();
    this.#schedule();
  }

  #sendPacket() {
    const { payload, marker } = this.#nextPayload();
    const head = rtpHeader({ marker, seq: this.seq, ts: this.ts0 + this.n * SAMPLES, ssrc: this.ssrc });
    this.seq = (this.seq + 1) & 0xffff;
    this.n++;
    this.stats.sent++;
    this.socket.send(Buffer.concat([head, payload]), this.remote.port, this.remote.address);
  }

  /** The next 160 bytes of relayed audio (bridge), or null (none ready: silence). */
  #relayPayload() {
    const r = this.relay;
    if (!r) return null;
    if (r.filling) {
      if (r.queued < RELAY_PREFILL) return null;
      r.filling = false;
    }
    if (r.queued < SAMPLES) {
      r.filling = true; // ran dry: let it fill again
      this.stats.relayUnderruns = (this.stats.relayUnderruns ?? 0) + 1;
      return null;
    }
    const payload = Buffer.alloc(SAMPLES, SILENCE);
    let off = 0;
    while (off < SAMPLES && r.chunks.length) {
      const c = r.chunks[0];
      const n = Math.min(SAMPLES - off, c.length);
      c.copy(payload, off, 0, n);
      off += n;
      if (n === c.length) r.chunks.shift();
      else r.chunks[0] = c.subarray(n);
    }
    r.queued -= off;
    return payload;
  }

  #nextPayload() {
    const cur = this.current;
    if (!cur || !cur.started) {
      const relayed = this.#relayPayload();
      return { payload: relayed ?? Buffer.alloc(SAMPLES, SILENCE), marker: false };
    }
    const marker = !cur.markerSent;
    if (cur.queued >= SAMPLES || (cur.exited && cur.queued > 0)) {
      cur.markerSent = true;
      const payload = Buffer.alloc(SAMPLES, SILENCE);
      let off = 0;
      while (off < SAMPLES && cur.chunks.length) {
        const c = cur.chunks[0];
        const n = Math.min(SAMPLES - off, c.length);
        c.copy(payload, off, 0, n);
        off += n;
        if (n === c.length) cur.chunks.shift();
        else cur.chunks[0] = c.subarray(n);
      }
      cur.queued -= off;
      if (cur.exited && cur.queued === 0) this.#endSound(cur, cur.exitReason);
      return { payload, marker };
    }
    if (cur.exited) this.#endSound(cur, cur.exitReason); // nothing (more) to send
    else if (cur.markerSent) this.stats.underruns++; // sox is behind real time: send silence
    return { payload: Buffer.alloc(SAMPLES, SILENCE), marker: false };
  }

  /** Play a PLAY step into the call; a new play replaces the current one. → { done, stop } */
  play(step, label = {}, { replacedReason = 'stopped' } = {}) {
    if (this.current) this.#endSound(this.current, replacedReason);
    let resolveDone;
    const done = new Promise((r) => (resolveDone = r));
    const cur = { chunks: [], queued: 0, started: false, exited: false, exitReason: 'completed', markerSent: false,
      resolve: resolveDone, proc: null, file: null, label };
    this.current = cur;

    (async () => {
      try {
        cur.file = await pickSoundFile(step, this.soundDir);
      } catch (err) {
        this.log.warn('rtp.play.error', { ...label, file: step.path, message: err.message });
        return this.#endSound(cur, 'error');
      }
      if (cur.ended) return;
      const args = ['-V1', cur.file, '-t', 'raw', '-e', 'mu-law', '-b', '8', '-c', '1', '-r', '8000', '-'];
      if (step.range) args.push('trim', String(step.range.from), `=${step.range.to}`);
      if (step.loop) args.push('repeat', '-'); // gapless loop into the call
      if (step.gainDb) args.push('gain', String(step.gainDb));
      const proc = this.spawnFn('sox', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      cur.proc = proc;
      cur.started = true;
      let stderr = '';
      proc.stdout.on('data', (d) => {
        cur.chunks.push(d);
        cur.queued += d.length;
      });
      proc.stderr?.on('data', (d) => (stderr += d));
      proc.on('error', (err) => {
        this.log.error('rtp.play.error', { ...label, file: cur.file, err });
        this.#endSound(cur, 'error');
      });
      proc.on('close', (code) => {
        cur.exited = true;
        if (code !== 0 && !cur.ended) {
          this.log.error('rtp.play.error', { ...label, file: cur.file, code, stderr: stderr.trim().slice(0, 300) });
          cur.exitReason = cur.queued > 0 ? 'completed' : 'error';
          if (cur.queued === 0) this.#endSound(cur, 'error');
        }
      });
      this.log.debug('rtp.play', { ...label, file: cur.file });
    })();

    return { done, stop: () => this.#endSound(cur, 'stopped') };
  }

  #endSound(cur, reason) {
    if (cur.ended) return;
    cur.ended = true;
    if (this.current === cur) this.current = null;
    if (cur.proc && !cur.exited) cur.proc.kill('SIGTERM');
    cur.resolve({ reason, file: cur.file });
  }

  /** End of call: stop the stream and any sound (its PLAY ends with reason 'callEnded'). */
  close() {
    if (this.current) this.#endSound(this.current, 'callEnded');
    if (this.peer) {
      this.peer.peer = null;
      this.peer.relay = null;
    }
    this.peer = null;
    this.relay = null;
    if (this.timer) this.clock.clearTimeout(this.timer);
    this.timer = null;
    if (this.socket) {
      this.log.info('rtp.stop', { local: this.port, ...this.stats });
      this.socket.close();
    }
    this.socket = null;
  }
}
