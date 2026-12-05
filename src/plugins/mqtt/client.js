// A small MQTT 3.1.1 client (OASIS MQTT Version 3.1.1, 2014) — no dependencies, like the rest of the
// engine's network code. What the mqtt plugin needs and no more: CONNECT (clean session, keepalive,
// username / password, a will), SUBSCRIBE, PUBLISH at QoS 0 and 1 both ways (PUBACK), PINGREQ, and
// reconnecting with back-off. QoS 2 is not supported (asked for, QoS 1 is used).
//
// createMqttClient({ host, port, tls, clientId, username, password, keepaliveSec, will, subscriptions,
//                    logger, connectFn }) → { start(), stop(), publish(topic, payload, { qos, retain }),
//                    on('message' | 'connected' | 'disconnected', fn), connected }

import net from 'node:net';
import tlsLib from 'node:tls';
import { EventEmitter } from 'node:events';

export const TYPE = { CONNECT: 1, CONNACK: 2, PUBLISH: 3, PUBACK: 4, SUBSCRIBE: 8, SUBACK: 9, PINGREQ: 12, PINGRESP: 13, DISCONNECT: 14 };

// ------------------------------------------------------------------ packets (§2, §3)

const str = (s) => {
  const b = Buffer.from(String(s), 'utf8');
  return Buffer.concat([Buffer.from([b.length >> 8, b.length & 0xff]), b]);
};
const u16 = (n) => Buffer.from([(n >> 8) & 0xff, n & 0xff]);

/** Remaining Length (§2.2.3): 7 bits per byte, high bit = more. */
export function encodeLength(n) {
  const out = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return Buffer.from(out);
}

export function packet(type, flags, body = Buffer.alloc(0)) {
  return Buffer.concat([Buffer.from([(type << 4) | flags]), encodeLength(body.length), body]);
}

export function connectPacket({ clientId, username = '', password = '', keepaliveSec = 30, will = null }) {
  let flags = 0x02; // clean session
  if (will) flags |= 0x04 | ((will.qos ?? 0) << 3) | (will.retain ? 0x20 : 0);
  if (password) flags |= 0x40;
  if (username) flags |= 0x80;
  const body = [str('MQTT'), Buffer.from([4, flags]), u16(keepaliveSec), str(clientId)];
  if (will) body.push(str(will.topic), str(will.payload));
  if (username) body.push(str(username));
  if (password) body.push(str(password));
  return packet(TYPE.CONNECT, 0, Buffer.concat(body));
}

export function publishPacket(topic, payload, { qos = 0, retain = false, id = 0 } = {}) {
  const body = [str(topic)];
  if (qos > 0) body.push(u16(id));
  body.push(Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8'));
  return packet(TYPE.PUBLISH, (qos << 1) | (retain ? 1 : 0), Buffer.concat(body));
}

export const subscribePacket = (id, subs) =>
  packet(TYPE.SUBSCRIBE, 0x02, Buffer.concat([u16(id), ...subs.flatMap((s) => [str(s.topic), Buffer.from([s.qos ?? 0])])]));

/** Bytes from the socket → whole packets { type, flags, body }; partial ones wait for more. */
export function createDecoder(onPacket) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (buf.length < 2) return;
      let len = 0;
      let mult = 1;
      let i = 1;
      for (;; i++) {
        if (i >= buf.length) return; // length not complete yet
        len += (buf[i] & 0x7f) * mult;
        mult *= 128;
        if (!(buf[i] & 0x80)) break;
        if (i >= 4) throw new Error('malformed remaining length');
      }
      const start = i + 1;
      if (buf.length < start + len) return;
      onPacket({ type: buf[0] >> 4, flags: buf[0] & 0x0f, body: buf.subarray(start, start + len) });
      buf = buf.subarray(start + len);
    }
  };
}

/** A PUBLISH body → { topic, payload (Buffer), qos, retain, id }. */
export function parsePublish({ flags, body }) {
  const tlen = body.readUInt16BE(0);
  const topic = body.subarray(2, 2 + tlen).toString('utf8');
  const qos = (flags >> 1) & 0x03;
  let off = 2 + tlen;
  let id = 0;
  if (qos > 0) {
    id = body.readUInt16BE(off);
    off += 2;
  }
  return { topic, payload: body.subarray(off), qos, retain: Boolean(flags & 1), id };
}

/** Does a topic match a subscription filter (+ one level, # the rest; §4.7)? */
export function topicMatches(filter, topic) {
  const f = filter.split('/');
  const t = topic.split('/');
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

// ------------------------------------------------------------------ the client

const CONNACK_CODES = { 1: 'unacceptable protocol version', 2: 'client id rejected', 3: 'server unavailable', 4: 'bad user name or password', 5: 'not authorised' };

export function createMqttClient({ host, port = 1883, tls = false, clientId, username = '', password = '', keepaliveSec = 30, will = null,
  subscriptions = [], logger, connectFn = null, retryMs = [1000, 5000, 30000] }) {
  const ev = new EventEmitter();
  let socket = null;
  let connected = false;
  let stopped = false;
  let nextId = 1;
  let failures = 0;
  let pingTimer = null;
  let retryTimer = null;
  const id = () => { nextId = (nextId % 65535) + 1; return nextId; };
  const open = connectFn ?? (() => (tls ? tlsLib.connect({ host, port, servername: host }) : net.connect({ host, port })));

  function send(buf) {
    if (socket && !socket.destroyed) socket.write(buf);
  }
  function scheduleRetry() {
    if (stopped) return;
    const ms = retryMs[Math.min(failures, retryMs.length - 1)];
    failures++;
    retryTimer = setTimeout(connect, ms);
  }
  function down(why) {
    clearInterval(pingTimer);
    pingTimer = null;
    const was = connected;
    connected = false;
    socket = null;
    if (was) {
      logger.warn('mqtt.disconnected', { host, reason: why });
      ev.emit('disconnected', why);
    }
    scheduleRetry();
  }
  function onPacket(p) {
    if (p.type === TYPE.CONNACK) {
      const rc = p.body[1];
      if (rc !== 0) {
        logger.error('mqtt.refused', { host, reason: CONNACK_CODES[rc] ?? `code ${rc}` });
        socket?.destroy();
        return;
      }
      connected = true;
      failures = 0;
      logger.info('mqtt.connected', { host, port, subscriptions: subscriptions.length });
      if (subscriptions.length) send(subscribePacket(id(), subscriptions));
      if (keepaliveSec > 0) pingTimer = setInterval(() => send(packet(TYPE.PINGREQ, 0)), keepaliveSec * 1000 * 0.75);
      ev.emit('connected');
    } else if (p.type === TYPE.PUBLISH) {
      const m = parsePublish(p);
      if (m.qos === 1) send(packet(TYPE.PUBACK, 0, u16(m.id)));
      ev.emit('message', m);
    } else if (p.type === TYPE.SUBACK) {
      const failed = [...p.body.subarray(2)].map((c, i) => [c, subscriptions[i]?.topic]).filter(([c]) => c === 0x80);
      for (const [, topic] of failed) logger.warn('mqtt.subscribeRefused', { topic });
    }
  }
  function connect() {
    retryTimer = null;
    if (stopped) return;
    const s = open();
    socket = s;
    const decode = createDecoder(onPacket);
    s.on(tls ? 'secureConnect' : 'connect', () => send(connectPacket({ clientId, username, password, keepaliveSec, will })));
    s.on('data', (chunk) => {
      try {
        decode(chunk);
      } catch (err) {
        logger.warn('mqtt.badPacket', { message: err.message });
        s.destroy();
      }
    });
    s.on('error', (err) => {
      if (!connected) logger.debug('mqtt.connectFailed', { host, port, message: err.message });
    });
    s.on('close', () => { if (socket === s) down('connection closed'); });
  }

  return {
    on: (name, fn) => ev.on(name, fn),
    get connected() { return connected; },
    start() { stopped = false; connect(); },
    publish(topic, payload, { qos = 0, retain = false } = {}) {
      if (!connected) return false;
      send(publishPacket(topic, payload, { qos: Math.min(qos, 1), retain, id: qos > 0 ? id() : 0 }));
      return true;
    },
    stop() {
      stopped = true;
      clearTimeout(retryTimer);
      clearInterval(pingTimer);
      if (socket && !socket.destroyed) {
        if (connected) socket.write(packet(TYPE.DISCONNECT, 0));
        socket.end();
      }
      connected = false;
      socket = null;
    },
  };
}
