// MQTT_PUBLISH on the mqtt conduit (decisions.md 2026-11-24):
//   MQTT_PUBLISH topic=<topic> [qos=0|1] [retain] payload=<text — the rest of the step>
// {sys.var.x} / {sys.time.x} / {input.<plugin>.<name>} placeholders are filled in, in the topic and the payload.
// Not connected: logged, the script carries on (a publish is fire-and-forget).

import { checkPlaceholders } from '../placeholders.js';

export const MQTT_STEPS = [{
  kind: 'mqttPublish', keyword: 'MQTT_PUBLISH', channelKinds: ['mqtt'], instant: true,
  help: {
    syntax: 'MQTT_PUBLISH topic={topic} [qos={qos}] [retain] payload={text}',
    description: 'Publish a message to the MQTT broker in [plugin.mqtt]. payload= takes the rest of the step; retain keeps it on the broker for later subscribers.',
    args: { topic: 'e.g. cee/state', qos: '0 or 1', text: 'e.g. materialised at {sys.time.hour}:{sys.time.minute}' },
  },
  parse(text, { StepError, refs }) {
    const m = /^MQTT_PUBLISH\s+(.*?)\s*payload=(.*)$/is.exec(text);
    if (!m) throw new StepError('expected MQTT_PUBLISH topic=<topic> [qos=1] [retain] payload=<text>', 1);
    let topic = null;
    let qos = 0;
    let retain = false;
    for (const opt of m[1].split(/\s+/).filter(Boolean)) {
      const o = /^(topic|qos)=(\S+)$/i.exec(opt);
      if (o && o[1].toLowerCase() === 'topic') topic = o[2];
      else if (o) {
        if (!/^[01]$/.test(o[2])) throw new StepError('MQTT_PUBLISH qos= is 0 or 1', 1);
        qos = Number(o[2]);
      } else if (/^retain$/i.test(opt)) retain = true;
      else throw new StepError(`MQTT_PUBLISH: unknown option '${opt}' (topic=, qos=, retain, payload=)`, 1);
    }
    if (!topic) throw new StepError('MQTT_PUBLISH needs topic=<topic>', 1);
    if (/[+#]/.test(topic)) throw new StepError('MQTT_PUBLISH: a topic to publish to has no + or # wildcards', 1);
    checkPlaceholders(topic, { StepError, refs }, 'MQTT_PUBLISH');
    checkPlaceholders(m[2], { StepError, refs }, 'MQTT_PUBLISH');
    return { topic, qos, retain, payload: m[2] };
  },
}];

export function mqttRuntimes({ publish, simulate, logger }) {
  return {
    mqttPublish: {
      onEnter(run, step) {
        const topic = run.interpolate(step.topic);
        const payload = run.interpolate(step.payload);
        if (simulate) return void run.log('info', 'mqtt.simulated', { topic, payload, qos: step.qos, retain: step.retain });
        if (!publish(topic, payload, { qos: step.qos, retain: step.retain })) logger.warn('mqtt.notConnected', { topic, step: step.text });
      },
    },
  };
}
