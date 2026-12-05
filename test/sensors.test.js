import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSensors } from '../src/drivers/sensors.js';

let w1Dir;
before(async () => {
  w1Dir = await mkdtemp(path.join(tmpdir(), 'tardis-w1-'));
  const probe = async (id, text) => {
    await mkdir(path.join(w1Dir, id));
    await writeFile(path.join(w1Dir, id, 'temperature'), text);
  };
  await probe('28-000000840d91', '22187\n');
  await probe('28-0000000000aa', '-1250\n');
  await probe('28-0000000000bb', '85000\n');
  await probe('28-0000000000cc', '127000\n');
  await probe('28-0000000000dd', '\n');
  await writeFile(path.join(w1Dir, 'soc_temp'), '55844\n');
});
after(() => rm(w1Dir, { recursive: true, force: true }));

test('DS18B20 milli-degrees → °C, including below zero', async () => {
  const s = createSensors({ onewireEnabled: true, w1Dir });
  assert.equal(await s.read('ds18b20', '28-000000840d91'), 22.187);
  assert.equal(await s.read('ds18b20', '28-0000000000aa'), -1.25);
});

test('DS18B20 read errors: 85 °C power-on value, out of range, empty, missing probe', async () => {
  const s = createSensors({ onewireEnabled: true, w1Dir });
  await assert.rejects(s.read('ds18b20', '28-0000000000bb'), /85.000 °C power-on value/);
  await assert.rejects(s.read('ds18b20', '28-0000000000cc'), /outside the sensor's range/);
  await assert.rejects(s.read('ds18b20', '28-0000000000dd'), /unreadable/);
  await assert.rejects(s.read('ds18b20', '28-0000000000ee'), /not on the 1-Wire bus/);
});

test('file source returns the raw number (scale is applied by the cause)', async () => {
  const s = createSensors({ onewireEnabled: true, w1Dir });
  assert.equal(await s.read('file', path.join(w1Dir, 'soc_temp')), 55844);
  await assert.rejects(s.read('file', path.join(w1Dir, 'nope')), /not found/);
});

test('mock DS18B20 when 1-Wire is disabled', async () => {
  const s = createSensors({ onewireEnabled: false, w1Dir });
  assert.equal(await s.read('ds18b20', '28-000000840d91'), 20);
  s.setMock('28-000000840d91', 2.5);
  assert.equal(await s.read('ds18b20', '28-000000840d91'), 2.5);
});
