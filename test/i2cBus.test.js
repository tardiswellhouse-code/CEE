import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createI2cService } from '../src/core/i2cBus.js';
import { Pca9685 } from '../src/drivers/pca9685.js';

/** A raw bus that records transfers and lets the test control their timing. */
function slowRaw() {
  const log = [];
  let opens = 0;
  let closes = 0;
  const raw = {
    async writeByte(addr, reg, v) { log.push(`w ${addr}:${reg}=${v} start`); await new Promise((r) => setTimeout(r, 5)); log.push(`w ${addr}:${reg} end`); },
    async readByte() { return 0; },
    async writeI2cBlock(addr, reg, len) { log.push(`b ${addr}:${reg}x${len}`); },
    async scan() { return [0x40, 0x70]; },
    async close() { closes++; },
  };
  return { raw, log, open: async () => { opens++; return raw; }, counts: () => ({ opens, closes }) };
}

test('one bus opened once for several devices; transfers never overlap; closes after the last handle', async () => {
  const r = slowRaw();
  const i2c = createI2cService({ openRaw: r.open });
  const a = await i2c.open(1);
  const b = await i2c.open(1);
  await Promise.all([a.writeByte(0x40, 1, 1), b.writeByte(0x60, 2, 2), a.writeByte(0x40, 3, 3)]);
  assert.deepEqual(r.log, ['w 64:1=1 start', 'w 64:1 end', 'w 96:2=2 start', 'w 96:2 end', 'w 64:3=3 start', 'w 64:3 end']);
  assert.equal(r.counts().opens, 1);
  await a.close();
  assert.equal(r.counts().closes, 0);
  await b.close();
  assert.equal(r.counts().closes, 1);
});

test('a failed transfer rejects for its caller only; scan lists addresses', async () => {
  const r = slowRaw();
  r.raw.readByte = async () => { throw Object.assign(new Error('nak'), { code: 'EREMOTEIO' }); };
  const i2c = createI2cService({ openRaw: r.open });
  const h = await i2c.open(1);
  await assert.rejects(h.readByte(0x41, 0), /nak/);
  await h.writeI2cBlock(0x40, 6, 4, Buffer.alloc(4)); // still works
  assert.deepEqual(await i2c.scan(1), [0x40, 0x70]);
  await h.close();
});

test('the PCA9685 driver runs on the service (shared bus), in software mode on the mock bus', async () => {
  const i2c = createI2cService({ mock: true });
  const probe = await i2c.open(1);
  await probe.close();
  const scanned = await i2c.scan(1);
  assert.deepEqual(scanned, []); // nothing on a fresh mock bus

  const real = createI2cService({ openRaw: async () => {
    const regs = new Map();
    return {
      async readByte(addr, reg) { if (addr !== 0x40) throw Object.assign(new Error('nak'), { code: 'EREMOTEIO' }); return regs.get(reg) ?? 0; },
      async writeByte(addr, reg, v) { regs.set(reg, v); },
      async writeI2cBlock(addr, reg, len, buf) { regs.set(reg, [...buf]); },
      async close() {},
    };
  } });
  const pwm = new Pca9685({ i2cBus: 1, i2cAddr: 0x40, openBus: (n) => real.open(n) });
  await pwm.open();
  await pwm.setDuty(5, 2048);
  assert.equal(pwm.getDuty(5), 2048);
  await pwm.close();
  const missing = new Pca9685({ i2cBus: 1, i2cAddr: 0x41, openBus: (n) => real.open(n) });
  await assert.rejects(missing.open(), /PCA9685 not found at 0x41/);
});
