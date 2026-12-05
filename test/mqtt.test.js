// MQTT plugin (src/plugins/mqtt; decisions.md 2026-11-24): the 3.1.1 packets, topic filters, readings, the
// client against a small broker made here, and the plugin end to end with a fake host context.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { encodeLength, createDecoder, connectPacket, publishPacket, parsePublish, topicMatches, packet, TYPE, createMqttClient } from '../src/plugins/mqtt/client.js';
import { plugin, create, reading, jsonField } from '../src/plugins/mqtt/index.js';
import { parseScript } from '../src/core/scriptParser.js';
import { registerBuiltinSteps } from '../src/plugins/steps.js';
import { createLogger } from '../src/lib/logger.js';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });

test('packets: remaining length (§2.2.3), CONNECT flags, PUBLISH at QoS 0 / 1, a decoder that waits for whole packets', () => {
  assert.deepEqual([...encodeLength(0)], [0]);
  assert.deepEqual([...encodeLength(127)], [0x7f]);
  assert.deepEqual([...encodeLength(128)], [0x80, 0x01]);
  assert.deepEqual([...encodeLength(16383)], [0xff, 0x7f]);
  const c = connectPacket({ clientId: 'x', username: 'u', password: 'p', keepaliveSec: 30, will: { topic: 's', payload: 'offline', retain: true, qos: 1 } });
  assert.equal(c[0], 0x10);
  assert.equal(c[2 + 6 + 1], 0x80 | 0x40 | 0x20 | (1 << 3) | 0x04 | 0x02); // after "MQTT" + level 4: the flags
  const got = [];
  const feed = createDecoder((p) => got.push(p));
  const pub = publishPacket('a/b', 'hello', { qos: 1, id: 7, retain: true });
  feed(pub.subarray(0, 3));
  assert.equal(got.length, 0);
  feed(Buffer.concat([pub.subarray(3), packet(TYPE.PINGRESP, 0)]));
  assert.deepEqual(got.map((p) => p.type), [TYPE.PUBLISH, TYPE.PINGRESP]);
  const m = parsePublish(got[0]);
  assert.deepEqual([m.topic, String(m.payload), m.qos, m.retain, m.id], ['a/b', 'hello', 1, true, 7]);
});

test('topic filters: + is one level, # the rest', () => {
  assert.equal(topicMatches('home/+/temp', 'home/well/temp'), true);
  assert.equal(topicMatches('home/+/temp', 'home/well/deep/temp'), false);
  assert.equal(topicMatches('home/#', 'home/well/deep/temp'), true);
  assert.equal(topicMatches('home/well', 'home/well/temp'), false);
  assert.equal(topicMatches('#', 'anything/at/all'), true);
});

test('readings: event text, a number (or a JSON field), on / off as 1 / 0', () => {
  assert.deepEqual(reading({ kind: 'event' }, 't', 'hi'), ['event', { value: 'hi', topic: 't' }]);
  assert.deepEqual(reading({ kind: 'value' }, 't', ' 21.5 '), ['value', 21.5]);
  assert.deepEqual(reading({ kind: 'value', field: 'temp.c' }, 't', '{"temp":{"c":3}}'), ['value', 3]);
  assert.equal(reading({ kind: 'value' }, 't', 'warm'), null);
  assert.deepEqual(reading({ kind: 'logic' }, 't', 'ON'), ['logic', 1]);
  assert.deepEqual(reading({ kind: 'logic', field: 'state' }, 't', '{"state":"closed"}'), ['logic', 0]);
  assert.equal(jsonField('not json', 'a'), undefined);
});

test('MQTT_PUBLISH parses on the mqtt conduit; bad options and wildcard topics are refused', () => {
  registerBuiltinSteps();
  const r = parseScript('MQTT_PUBLISH topic=tardis/state qos=1 retain payload=materialised at {sys.time.hour}', 'mqtt');
  assert.deepEqual(r.errors, []);
  assert.deepEqual([r.steps[0].topic, r.steps[0].qos, r.steps[0].retain, r.steps[0].payload], ['tardis/state', 1, true, 'materialised at {sys.time.hour}']);
  assert.match(parseScript('MQTT_PUBLISH payload=x', 'mqtt').errors[0].message, /needs topic=/);
  assert.match(parseScript('MQTT_PUBLISH topic=a/# payload=x', 'mqtt').errors[0].message, /no \+ or # wildcards/);
  assert.match(parseScript('MQTT_PUBLISH topic=a qos=2 payload=x', 'mqtt').errors[0].message, /qos= is 0 or 1/);
  assert.equal(parseScript('MQTT_PUBLISH topic=a payload=x', 'pwm').errors.length, 1);
});

test('manifest: inputs per subscription plus connected; a conduit; wildcard placement checked', () => {
  const p = plugin.provides({ host: 'h', sub: [{ key: 'door', topic: 'home/door', kind: 'logic' }, { key: 'note', topic: 'home/#', kind: 'event' }] });
  assert.deepEqual(p.inputs.map((i) => [i.name, i.kind]), [['connected', 'logic'], ['door', 'logic'], ['note', 'event']]);
  assert.deepEqual(p.channels.map((c) => [c.name, c.conduit]), [['mqtt', true]]);
  assert.deepEqual(plugin.schema.check({ sub: [{ key: 'a', topic: 'home/#/x' }, { key: 'b', topic: 'home/ab+' }, { key: 'c', topic: 'home/+/x' }] }),
    ["sub.a.topic: 'home/#/x' — + and # stand alone between slashes, # only at the end", "sub.b.topic: 'home/ab+' — + and # stand alone between slashes, # only at the end"]);
});

/** A broker with just enough MQTT for the client: records what it gets, can send PUBLISHes. */
async function fakeBroker() {
  const seen = [];
  const clients = new Set();
  const server = net.createServer((sock) => {
    clients.add(sock);
    sock.on('data', createDecoder((p) => {
      seen.push(p);
      if (p.type === TYPE.CONNECT) sock.write(packet(TYPE.CONNACK, 0, Buffer.from([0, 0])));
      if (p.type === TYPE.SUBSCRIBE) sock.write(packet(TYPE.SUBACK, 0, Buffer.concat([p.body.subarray(0, 2), Buffer.from([0])])));
      if (p.type === TYPE.PINGREQ) sock.write(packet(TYPE.PINGRESP, 0));
    }));
    sock.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, seen, send: (buf) => { for (const c of clients) c.write(buf); },
    drop: () => { for (const c of clients) c.destroy(); clients.clear(); }, // the connection, not the server
    close: () => { for (const c of clients) c.destroy(); server.close(); } };
}
const until = async (fn, ms = 2000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); } };

test('client: connects, subscribes, takes a message (PUBACK for QoS 1), publishes; reconnects after the broker drops it', async () => {
  const b = await fakeBroker();
  const c = createMqttClient({ host: '127.0.0.1', port: b.port, clientId: 't', subscriptions: [{ topic: 'home/#', qos: 1 }], logger, retryMs: [50] });
  const msgs = [];
  c.on('message', (m) => msgs.push([m.topic, String(m.payload)]));
  c.start();
  await until(() => c.connected && b.seen.some((p) => p.type === TYPE.SUBSCRIBE));
  b.send(publishPacket('home/door', 'open', { qos: 1, id: 9 }));
  await until(() => msgs.length === 1);
  await until(() => b.seen.some((p) => p.type === TYPE.PUBACK));
  assert.deepEqual(msgs, [['home/door', 'open']]);
  assert.equal(c.publish('tardis/state', 'on', { qos: 0 }), true);
  await until(() => b.seen.some((p) => p.type === TYPE.PUBLISH));
  assert.equal(String(parsePublish(b.seen.find((p) => p.type === TYPE.PUBLISH)).payload), 'on');
  const connects = () => b.seen.filter((p) => p.type === TYPE.CONNECT).length;
  b.drop(); // the broker drops it…
  await until(() => connects() === 2 && c.connected); // …and it comes back, subscriptions and all
  await until(() => b.seen.filter((p) => p.type === TYPE.SUBSCRIBE).length === 2);
  c.stop();
  b.close();
});

test('plugin end to end: a subscription becomes its input; MQTT_PUBLISH reaches the broker; status online', async () => {
  const b = await fakeBroker();
  const inputs = {};
  const handle = (name) => (inputs[name] ??= { values: [], events: [], update(v) { this.values.push(v); }, event(e) { this.events.push(e); } });
  const ctx = { config: { host: '127.0.0.1', port: b.port, tls: false, clientId: 't', username: '', keepaliveSec: 30, statusTopic: 'tardis/status',
    sub: [{ key: 'well', topic: 'sensors/well', kind: 'value', field: 'c', qos: 0 }, { key: 'door', topic: 'home/door', kind: 'logic', field: '', qos: 0 }] },
  simulate: false, logger, input: handle };
  const p = create(ctx);
  const runtimes = {};
  p.attach({ executor: { registerStepRuntime: (k, rt) => { runtimes[k] = rt; } } });
  await p.start();
  await until(() => inputs.connected.values.at(-1) === 1);
  await until(() => b.seen.some((x) => x.type === TYPE.PUBLISH && parsePublish(x).topic === 'tardis/status'));
  b.send(publishPacket('sensors/well', '{"c": 0.25}'));
  b.send(publishPacket('home/door', 'on'));
  await until(() => inputs.well?.values.length && inputs.door?.values.length);
  assert.deepEqual([inputs.well.values, inputs.door.values], [[0.25], [1]]);
  runtimes.mqttPublish.onEnter({ interpolate: (t) => t.replace('{sys.var.n}', '3'), log() {} }, { topic: 'tardis/count', payload: 'n={sys.var.n}', qos: 0, retain: false, text: 'x' });
  await until(() => b.seen.some((x) => x.type === TYPE.PUBLISH && parsePublish(x).topic === 'tardis/count'));
  assert.equal(String(parsePublish(b.seen.find((x) => x.type === TYPE.PUBLISH && parsePublish(x).topic === 'tardis/count')).payload), 'n=3');
  p.stop();
  b.close();
});
