import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDriver } from '../src/drivers/index.js';
import { MockPca9685 } from '../src/drivers/mock/pca9685.js';

test('disabled hardware gets the recording mock', async () => {
  const pwm = await createDriver('pca9685', { enabled: false });
  assert.ok(pwm instanceof MockPca9685);
});

test('a missing enabled flag counts as disabled', async () => {
  const pwm = await createDriver('pca9685', {});
  assert.ok(pwm instanceof MockPca9685);
});

test('enabled hardware gets the real driver (not opened until open())', async () => {
  const { Pca9685 } = await import('../src/drivers/pca9685.js');
  const pwm = await createDriver('pca9685', { enabled: true, i2cBus: 1, i2cAddr: 0x40, frequency: 1000 });
  assert.ok(pwm instanceof Pca9685);
});

test('unknown driver kind is rejected', async () => {
  await assert.rejects(createDriver('flux-capacitor', {}), /unknown driver kind/);
});

test('mock PCA9685 records writes and validates ranges', async () => {
  const pwm = new MockPca9685();
  await assert.rejects(pwm.setDuty(0, 100), /before open/);
  await pwm.open();
  await pwm.setDuty(3, 4095);
  assert.equal(pwm.getDuty(3), 4095);
  await assert.rejects(pwm.setDuty(16, 0), RangeError);
  await assert.rejects(pwm.setDuty(0, 4096), RangeError);
  await assert.rejects(pwm.setDuty(0, 1.5), RangeError);
  await pwm.setAllOff();
  assert.equal(pwm.getDuty(3), 0);
  assert.deepEqual(pwm.writes, [
    { channel: 3, duty: 4095 },
    { channel: 'all', duty: 0 },
  ]);
});
