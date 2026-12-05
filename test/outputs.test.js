import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Outputs, FULL_ON } from '../src/effects/outputs.js';
import { createLogger } from '../src/lib/logger.js';

const config = { channels: {
  linear: { kind: 'pwm', channel: 0, maxValue: 4095, gamma: 1 },
  eye: { kind: 'pwm', channel: 1, maxValue: 4095, gamma: 2.2 },
  capped: { kind: 'pwm', channel: 2, maxValue: 2867, gamma: 2.2 },
  fan: { kind: 'onoff', channel: 3, maxValue: 4095, gamma: 1 },
  stir: { kind: 'motor', motorNum: 1 },
  audio: { kind: 'audio' }, // the sound channel: not a driver output
} };

function fakePwm({ delayMs = 0, failTimes = 0 } = {}) {
  const writes = [];
  let fails = failTimes;
  return {
    writes,
    async setDuty(ch, duty) {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (fails-- > 0) throw new Error('EIO');
      writes.push([ch, duty]);
    },
    async setAllOff() { writes.push(['all', 0]); },
  };
}
const logger = () => {
  const entries = [];
  return { entries, log: createLogger({ level: 'DEBUG', stream: { write: (s) => entries.push(JSON.parse(s)) } }) };
};

test('gamma is applied first, then the maxValue cap', () => {
  const o = new Outputs({ config, pwm: fakePwm(), logger: logger().log });
  assert.equal(o.dutyFor('linear', 0.5), 2048);
  assert.equal(o.dutyFor('eye', 0.5), Math.round(0.5 ** 2.2 * 4095)); // 892: half-way *looks* half
  assert.equal(o.dutyFor('capped', 1), 2867); // the cap is the top of the curve
  assert.equal(o.dutyFor('capped', 0.5), Math.round(0.5 ** 2.2 * 2867));
  assert.equal(o.dutyFor('eye', 0), 0);
});

test('values are clamped; NaN is 0', () => {
  const o = new Outputs({ config, pwm: fakePwm(), logger: logger().log });
  assert.equal(o.dutyFor('linear', 1.7), 4095);
  assert.equal(o.dutyFor('linear', -1), 0);
  assert.equal(o.dutyFor('linear', NaN), 0);
});

test('onoff: on at >= 0.5', () => {
  const o = new Outputs({ config, pwm: fakePwm(), logger: logger().log });
  assert.equal(o.dutyFor('fan', 0.5), FULL_ON);
  assert.equal(o.dutyFor('fan', 0.49), 0);
});

test('only changed duties are written', async () => {
  const pwm = fakePwm();
  const o = new Outputs({ config, pwm, logger: logger().log });
  o.set('linear', 0.5);
  await o.settled();
  o.set('linear', 0.5);
  o.set('linear', 0.50001); // same 12-bit duty
  await o.settled();
  assert.deepEqual(pwm.writes, [[0, 2048]]);
});

test('writes in flight coalesce: only the newest pending value is written next', async () => {
  const pwm = fakePwm({ delayMs: 20 });
  const o = new Outputs({ config, pwm, logger: logger().log });
  o.set('linear', 0.1);
  o.set('linear', 0.2);
  o.set('linear', 0.3);
  o.set('linear', 0.4);
  await o.settled();
  assert.deepEqual(pwm.writes.map(([, d]) => d), [410, 1638]); // 0.1 then 0.4; 0.2/0.3 skipped
  assert.equal(o.written('linear'), 1638);
});

test('a failed write is retried once; a second failure is logged', async () => {
  let pwm = fakePwm({ failTimes: 1 });
  let o = new Outputs({ config, pwm, logger: logger().log });
  o.set('linear', 1);
  await o.settled();
  assert.deepEqual(pwm.writes, [[0, 4095]]);

  const l = logger();
  pwm = fakePwm({ failTimes: 2 });
  o = new Outputs({ config, pwm, logger: l.log });
  o.set('linear', 1);
  await o.settled();
  assert.equal(pwm.writes.length, 0);
  assert.equal(l.entries.filter((e) => e.event === 'output.writeFailed').length, 1);
});

test('motor channels report unavailable once', () => {
  const l = logger();
  const o = new Outputs({ config, pwm: fakePwm(), logger: l.log });
  assert.equal(o.set('stir', 1), null);
  o.set('stir', 0.5);
  assert.equal(l.entries.filter((e) => e.event === 'output.unavailable').length, 1);
});

test('allOff waits for writes in flight, then turns everything off', async () => {
  const pwm = fakePwm({ delayMs: 10 });
  const o = new Outputs({ config, pwm, logger: logger().log });
  o.set('eye', 1);
  await o.allOff();
  assert.deepEqual(pwm.writes, [[1, 4095], ['all', 0]]);
});

test('applySafeState: all-zero safe values = one all-off write; otherwise each channel gets its safeValue', async () => {
  const pwm = fakePwm();
  const o = new Outputs({ config, pwm, logger: logger().log });
  await o.applySafeState();
  assert.deepEqual(pwm.writes, [['all', 0]]);

  const cfg2 = { channels: {
    top: { kind: 'pwm', channel: 5, maxValue: 4095, gamma: 1, safeValue: 0.5 },
    door: { kind: 'pwm', channel: 3, maxValue: 4095, gamma: 1, safeValue: 0 },
    relay: { kind: 'onoff', channel: 7, safeValue: 1 },
    stir: { kind: 'motor', motorNum: 1 },
  } };
  const pwm2 = fakePwm({ delayMs: 5 });
  const o2 = new Outputs({ config: cfg2, pwm: pwm2, logger: logger().log });
  o2.set('door', 1); // in flight: finishes first
  await o2.applySafeState();
  assert.deepEqual(pwm2.writes, [[3, 4095], [5, 2048], [3, 0], [7, 4095]]);
  assert.equal(o2.written('top'), 2048);
});
