// MQTT — built in, off by default ([plugin.mqtt] enabled = false), provisional like the motor HAT: the
// common language of hobby and home-automation devices (Home Assistant, Node-RED, ESP32 sensors), not
// yet tried against a real broker on the Pi (decisions.md 2026-11-24). Public plugin API only.
//
//   sub.<name>.topic = home/garage/door       a topic (+ and # wildcards allowed) → the input mqtt.<name>
//   sub.<name>.kind  = event | value | logic   event: { value: text, topic }; value: a number (the text, or
//                                              a JSON field with sub.<name>.field = a.b); logic: 1 for
//                                              on / 1 / true / open / yes, else 0
//   mqtt.connected (logic)                    the broker connection
//   MQTT_PUBLISH topic=<topic> [qos=1] [retain] payload=<text>   on the mqtt conduit (steps.js)
//   statusTopic (optional): "online" published retained on connect, "offline" as the will.
// The password is a secret ([plugin.mqtt] password in the secrets file). Simulated: no connection;
// publishes are logged.

import { createMqttClient, topicMatches } from './client.js';
import { MQTT_STEPS, mqttRuntimes } from './steps.js';

const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const lineOf = (r) => r.line ?? 0;
const TRUE = /^(1|on|true|yes|open|high)$/i;

/** A field of a JSON text by a dotted path ('a.b'); undefined if absent or not JSON. */
export function jsonField(text, field) {
  try {
    return field.split('.').reduce((o, k) => (o == null ? undefined : o[k]), JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** A received message → what its input publishes: ['event', payload] | ['value', n] | ['logic', 0|1] | null. */
export function reading(sub, topic, text) {
  if (sub.kind === 'event') return ['event', { value: text, topic }];
  const raw = sub.field ? jsonField(text, sub.field) : text.trim();
  if (sub.kind === 'logic') return ['logic', TRUE.test(String(raw ?? '').trim()) ? 1 : 0];
  const n = Number(raw);
  return Number.isFinite(n) && String(raw ?? '').trim() !== '' ? ['value', n] : null;
}

export const plugin = {
  id: 'mqtt',
  name: 'MQTT (subscribe and publish)',
  apiVersion: 1,
  // The editor's Help popup (decisions.md 2026-12-04).
  help: 'Talks to an MQTT broker (home automation): each subscription row makes a topic an input (mqtt.<name>), and '
    + 'MQTT_PUBLISH on channel mqtt sends a message.',
  schema: {
    fields: {
      enabled: { type: 'bool', default: false, help: 'Ticked: the plugin is loaded. Unticked: it is not loaded at all.' },
      host: { type: 'string', default: '', requiredWhenEnabled: true, hint: 'the broker: a host name or IPv4 address', help: 'The broker: a host name or address.' },
      port: { type: 'int', default: 1883, min: 1, max: 65535, help: '1883 plain, 8883 with TLS.' },
      tls: { type: 'bool', default: false, help: 'Encrypted connection.' },
      clientId: { type: 'string', default: 'cee', help: 'The name the box connects as (unique on the broker).' },
      username: { type: 'string', default: '', help: 'The login, if the broker needs one.' },
      password: { type: 'string', secret: true, help: 'In the secrets file.' },
      keepaliveSec: { type: 'int', default: 30, min: 0, max: 3600, help: 'Seconds between keep-alive messages.' },
      statusTopic: { type: 'string', default: '', hint: 'online / offline (retained) here; empty = none', help: 'A topic where the box says online / offline (empty = none).' },
    },
    groups: {
      sub: { keyed: NAME, keyMessage: 'the input name: letters, digits and _', label: 'Subscriptions — one row per input (mqtt.<name>)', fields: {
        topic: { type: 'string', required: true, nonEmpty: true, help: 'The topic; + matches one level, # the rest (at the end).' },
        kind: { type: 'enum', values: ['event', 'value', 'logic'], default: 'event', help: 'event = text; value = a number; logic = on / off.' },
        field: { type: 'string', default: '', hint: 'value / logic: a JSON field (a.b); empty = the whole text', help: 'For JSON messages: the field holding the value (a.b); empty = the whole message.' },
        qos: { type: 'int', default: 0, min: 0, max: 1, help: '0 = at most once; 1 = at least once.' },
      } },
    },
    check: (v) => (v.sub ?? []).filter((s) => /#./.test(s.topic) || /[^/]#|[^/]\+|\+[^/]/.test(s.topic))
      .map((s) => `sub.${s.key}.topic: '${s.topic}' — + and # stand alone between slashes, # only at the end`),
  },
  steps: MQTT_STEPS,
  provides: (v) => ({
    channels: [{ name: 'mqtt', kind: 'mqtt', conduit: true, label: 'MQTT (MQTT_PUBLISH)' }],
    inputs: [
      { name: 'connected', kind: 'logic', label: `MQTT broker ${v.host || '(none)'}` },
      ...(v.sub ?? []).map((s) => ({ name: s.key, kind: s.kind, label: `MQTT ${s.topic}`, ...(s.kind === 'event' ? { fields: ['value', 'topic'] } : {}), line: lineOf(s) })),
    ],
  }),
};

export function create(ctx) {
  const cfg = ctx.config;
  const log = ctx.logger;
  let client = null;
  const subs = cfg.sub ?? [];
  const will = cfg.statusTopic ? { topic: cfg.statusTopic, payload: 'offline', retain: true, qos: 1 } : null;
  const publish = (topic, payload, opts) => (client ? client.publish(topic, payload, opts) : false);

  return {
    attach({ executor }) {
      for (const [kind, rt] of Object.entries(mqttRuntimes({ publish, simulate: ctx.simulate, logger: log }))) executor.registerStepRuntime(kind, rt);
    },
    async start() {
      const connected = ctx.input('connected');
      connected.update(0);
      if (ctx.simulate) return log.info('mqtt.simulated', { host: cfg.host, subscriptions: subs.length });
      client = createMqttClient({ host: cfg.host, port: cfg.port, tls: cfg.tls, clientId: cfg.clientId, username: cfg.username,
        password: cfg.password ?? '', keepaliveSec: cfg.keepaliveSec, will, subscriptions: subs.map((s) => ({ topic: s.topic, qos: s.qos })), logger: log });
      client.on('connected', () => {
        connected.update(1);
        if (cfg.statusTopic) client.publish(cfg.statusTopic, 'online', { qos: 1, retain: true });
      });
      client.on('disconnected', () => connected.update(0));
      client.on('message', (m) => {
        const text = m.payload.toString('utf8');
        for (const s of subs) {
          if (!topicMatches(s.topic, m.topic)) continue;
          const r = reading(s, m.topic, text);
          if (!r) {
            log.debug('mqtt.notANumber', { input: `mqtt.${s.key}`, topic: m.topic });
            continue;
          }
          const h = ctx.input(s.key);
          if (r[0] === 'event') h.event(r[1]);
          else h.update(r[1]);
        }
      });
      client.start();
    },
    stop() {
      if (client?.connected && cfg.statusTopic) client.publish(cfg.statusTopic, 'offline', { qos: 1, retain: true });
      client?.stop();
    },
  };
}
