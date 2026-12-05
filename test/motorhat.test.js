// Adafruit Motor HAT plugin (src/plugins/motorhat) and motor channels in the Outputs module
// (decisions.md 2026-11-19).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PINS, motorWrites, dutyBytes, plugin, create } from '../src/plugins/motorhat/index.js';
import { Outputs } from '../src/effects/outputs.js';
import { createLogger } from '../src/lib/logger.js';

const entries = [];
const logger = createLogger({ level: 'DEBUG', stream: { write: (s) => entries.push(JSON.parse(s)) } });

test('pin mapping (Adafruit): forward = IN1 on / IN2 off, backward the reverse, stop = both off; direction before speed', () => {
  assert.deepEqual(PINS[1], { pwm: 8, in1: 10, in2: 9 });
  assert.deepEqual(PINS[4], { pwm: 7, in1: 5, in2: 6 });
  assert.deepEqual(motorWrites(1, { dir: 'forward', duty: 2048 }), [[10, 4095], [9, 0], [8, 2048]]);
  assert.deepEqual(motorWrites(2, { dir: 'backward', duty: 4095 }), [[11, 0], [12, 4095], [13, 4095]]);
  assert.deepEqual(motorWrites(3, { dir: 'stop', duty: 3000 }), [[4, 0], [3, 0], [2, 0]]);
  assert.deepEqual(motorWrites(3, { dir: 'forward', duty: 0 }), [[4, 0], [3, 0], [2, 0]]); // speed 0 = coast
  assert.throws(() => motorWrites(5, { dir: 'forward', duty: 1 }), /no motor 5/);
  assert.deepEqual([dutyBytes(0), dutyBytes(4095), dutyBytes(0x123)], [[0, 0, 0, 0x10], [0, 0x10, 0, 0], [0, 0, 0x23, 0x01]]);
});

test('manifest: motor rows are motor channels with ref = the motor number; the I²C address is reserved', () => {
  const rows = [{ key: '1', name: 'turntable', label: '' }, { key: '3', name: 'winch', label: 'Winch' }];
  assert.deepEqual(plugin.provides({ motor: rows }).channels.map((c) => [c.name, c.kind, c.ref, c.label]),
    [['turntable', 'motor', 1, 'Motor M1'], ['winch', 'motor', 3, 'Winch']]);
  assert.deepEqual(plugin.reserves({ i2cBus: 1, i2cAddr: 0x60 }), ['i2c:1:0x60']);
  assert.equal(plugin.discoverRow, 'motor');
});

/** A fake I²C bus that records writes; the board answers at 0x60. */
function fakeI2c() {
  const writes = [];
  const handle = {
    readByte: async (addr) => { if (addr !== 0x60) throw Object.assign(new Error('nack'), { code: 'EREMOTEIO' }); return 0; },
    writeByte: async (addr, reg, v) => writes.push(['byte', addr, reg, v]),
    writeI2cBlock: async (addr, reg, len, buf) => writes.push(['block', addr, reg, [...buf]]),
    close: async () => writes.push(['close']),
  };
  return { writes, open: async () => handle, scan: async () => [0x40, 0x60, 0x70] };
}

test('plugin: opens the PCA9685 (sleep, prescale for 1600 Hz, all off, wake, OUTDRV), drives a motor, all off at stop', async () => {
  const i2c = fakeI2c();
  let driver = null;
  const ctx = { config: { i2cBus: 1, i2cAddr: 0x60, frequency: 1600, motor: [{ key: '1', name: 'turntable' }] }, simulate: false, i2c, logger,
    provideOutputs: (d) => { driver = d; } };
  const p = create(ctx);
  await p.init();
  assert.deepEqual(i2c.writes, [
    ['byte', 0x60, 0x00, 0x11], // MODE1 = SLEEP | ALLCALL (prescale is only writable asleep)
    ['byte', 0x60, 0xfe, 3], // PRE_SCALE: 1600 Hz asks for 2.8 → clamped to the chip's minimum 3 (~1526 Hz)
    ['block', 0x60, 0xfa, [0, 0, 0, 0x10]], // all outputs full off
    ['byte', 0x60, 0x00, 0x21], // wake, auto-increment
    ['byte', 0x60, 0x01, 0x04], // MODE2 = OUTDRV
  ]);
  i2c.writes.length = 0;
  await driver.setMotor(1, { dir: 'backward', duty: 1000 });
  assert.deepEqual(i2c.writes, [
    ['block', 0x60, 0x06 + 4 * 10, [0, 0, 0, 0x10]], // IN1 (10) off
    ['block', 0x60, 0x06 + 4 * 9, [0, 0x10, 0, 0]], // IN2 (9) full on
    ['block', 0x60, 0x06 + 4 * 8, [0, 0, 1000 & 0xff, 1000 >> 8]], // PWM (8) = speed
  ]);
  i2c.writes.length = 0;
  await p.stop();
  assert.deepEqual(i2c.writes, [['block', 0x60, 0xfa, [0, 0, 0, 0x10]], ['close']]);
  const missing = create({ ...ctx, config: { ...ctx.config, i2cAddr: 0x61 } });
  await assert.rejects(missing.init(), /Motor HAT not found at 0x61 on I²C bus 1/);
});

test('plugin simulated: nothing opened, motor changes only logged; discover lists 0x60–0x7F but not all-call 0x70', async () => {
  let driver = null;
  const p = create({ config: { i2cBus: 1, i2cAddr: 0x60, frequency: 1600, motor: [] }, simulate: true, i2c: { open: () => { throw new Error('no bus when simulated'); } }, logger,
    provideOutputs: (d) => { driver = d; } });
  await p.init();
  await driver.setMotor(2, { dir: 'forward', duty: 500 });
  assert.ok(entries.some((e) => e.event === 'motorhat.motor' && e.motor === 2 && e.simulated));
  const r = await plugin.discover({ simulate: false, config: { i2cBus: 1, i2cAddr: 0x61 }, i2c: fakeI2c() });
  assert.deepEqual(r.found.map((f) => [f.key, f.configured, f.suggest]), [['0x60', false, { i2cAddr: '0x60' }]]);
});

test('Outputs: a motor channel → setMotor(ref, { dir, duty }); RIGHT / LEFT / STOP set the direction; forward by default; writes coalesce', async () => {
  const calls = [];
  let release;
  const driver = {
    setMotor: (ref, m) => { calls.push([ref, m.dir, m.duty]); return calls.length === 1 ? new Promise((r) => (release = r)) : Promise.resolve(); },
    setAllOff: async () => calls.push(['allOff']),
  };
  const config = { channels: { turntable: { kind: 'motor', plugin: 'motorhat', ref: 3 } } };
  const out = new Outputs({ config, pwm: { setDuty: async () => {}, setAllOff: async () => {} }, drivers: { motorhat: driver }, logger });
  assert.equal(out.set('turntable', 0.5), 2048);
  out.set('turntable', 0.6); // in flight: these coalesce …
  out.setDirection('turntable', 'backward');
  release();
  await out.settled();
  assert.deepEqual(calls, [[3, 'forward', 2048], [3, 'backward', 2457]]); // … into one write
  out.setDirection('turntable', 'stop');
  await out.settled();
  assert.deepEqual(calls.at(-1), [3, 'stop', 2457]);
  await out.allOff();
  assert.deepEqual(calls.at(-1), ['allOff']);
  const none = new Outputs({ config: { channels: { m: { kind: 'motor', plugin: 'gone', ref: 1 } } }, pwm: {}, drivers: {}, logger });
  assert.equal(none.set('m', 1), null);
  assert.ok(entries.some((e) => e.event === 'output.unavailable' && e.channel === 'm'));
});
