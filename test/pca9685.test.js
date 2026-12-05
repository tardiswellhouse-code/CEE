import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pca9685, prescaleFor, dutyBytes } from '../src/drivers/pca9685.js';

/** Fake i2c-bus PromisifiedBus recording every operation. */
function fakeBus({ present = true, delayMs = 0 } = {}) {
  const ops = [];
  let active = 0;
  let maxActive = 0;
  const op = async (rec) => {
    active++;
    maxActive = Math.max(maxActive, active);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    ops.push(rec);
    active--;
  };
  return {
    ops,
    maxActive: () => maxActive,
    async readByte(addr, reg) {
      if (!present) throw Object.assign(new Error('Remote I/O error'), { code: 'EREMOTEIO' });
      ops.push(['read', addr, reg]);
      return 0x11;
    },
    writeByte: (addr, reg, v) => op(['byte', addr, reg, v]),
    writeI2cBlock: (addr, reg, len, buf) => op(['block', addr, reg, [...buf.subarray(0, len)]]),
    async close() { ops.push(['close']); },
  };
}
const make = (bus, o = {}) => new Pca9685({ i2cBus: 1, i2cAddr: 0x40, frequency: 1000, openBus: async () => bus, ...o });

test('prescale for 1000 Hz is 5 (≈1017 Hz), as on the bench', () => {
  assert.equal(prescaleFor(1000), 5);
  assert.equal(prescaleFor(200), 30); // the chip's power-on value
  assert.equal(prescaleFor(1526), 3); // fastest allowed
  assert.equal(prescaleFor(24), 253);
});

test('duty → register bytes: full-off, mid, full-on', () => {
  assert.deepEqual(dutyBytes(0), [0, 0, 0, 0x10]);
  assert.deepEqual(dutyBytes(2048), [0, 0, 0x00, 0x08]);
  assert.deepEqual(dutyBytes(1234), [0, 0, 1234 & 0xff, 1234 >> 8]);
  assert.deepEqual(dutyBytes(4095), [0, 0x10, 0, 0]); // true 100 %
});

test('open: presence check, then the init sequence in datasheet order', async () => {
  const bus = fakeBus();
  await make(bus).open();
  assert.deepEqual(bus.ops, [
    ['read', 0x40, 0x00],
    ['byte', 0x40, 0x00, 0x11], // MODE1 sleep + allcall
    ['byte', 0x40, 0xfe, 5], // PRE_SCALE
    ['block', 0x40, 0xfa, [0, 0, 0, 0x10]], // ALL_LED full-off
    ['byte', 0x40, 0x00, 0x21], // wake + auto-increment + allcall
    ['byte', 0x40, 0x01, 0x04], // MODE2 totem-pole
  ]);
});

test('missing chip gives a clear error and closes the bus', async () => {
  const bus = fakeBus({ present: false });
  await assert.rejects(make(bus).open(), /PCA9685 not found at 0x40 on I2C bus 1 \(EREMOTEIO\)/);
  assert.deepEqual(bus.ops.at(-1), ['close']);
});

test('setDuty writes one 4-byte block to the channel registers', async () => {
  const bus = fakeBus();
  const p = make(bus);
  await p.open();
  bus.ops.length = 0;
  await p.setDuty(3, 4095);
  await p.setDuty(15, 0);
  assert.deepEqual(bus.ops, [
    ['block', 0x40, 0x06 + 12, [0, 0x10, 0, 0]],
    ['block', 0x40, 0x06 + 60, [0, 0, 0, 0x10]],
  ]);
  assert.equal(p.getDuty(3), 4095);
  await assert.rejects(p.setDuty(16, 0), RangeError);
  await assert.rejects(p.setDuty(0, 5000), RangeError);
});

test('bus operations never overlap, even when issued together', async () => {
  const bus = fakeBus({ delayMs: 5 });
  const p = make(bus);
  await p.open();
  await Promise.all([p.setDuty(0, 100), p.setDuty(1, 200), p.setDuty(2, 300), p.setAllOff()]);
  assert.equal(bus.maxActive(), 1);
  assert.deepEqual(bus.ops.slice(-4).map((o) => o[2]), [0x06, 0x0a, 0x0e, 0xfa]); // in issue order
});

test('use before open, and close', async () => {
  const bus = fakeBus();
  const p = make(bus);
  await assert.rejects(p.setDuty(0, 1), /not open/);
  await p.open();
  await p.close();
  assert.deepEqual(bus.ops.at(-1), ['close']);
  await assert.rejects(p.setDuty(0, 1), /not open/);
});
