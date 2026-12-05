import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { decideFan, cycle, loadFanConfig, FAN_DEFAULTS } from '../src/services/fan.js';
import { createLogger } from '../src/lib/logger.js';

const cfg = { ...FAN_DEFAULTS };
const cool = { enclosureC: 25, socC: 50, throttled: 0 };
const capture = () => {
  const entries = [];
  return { entries, logger: createLogger({ level: 'DEBUG', stream: { write: (s) => entries.push(JSON.parse(s)) } }) };
};

test('starts ON, then OFF once everything is readable and cool', () => {
  assert.equal(decideFan(cool, null, cfg).on, true); // service start
  assert.equal(decideFan(cool, true, cfg).on, false);
  assert.equal(decideFan(cool, false, cfg).on, false);
});

test('enclosure hysteresis: on at 45, stays on until below 38', () => {
  assert.equal(decideFan({ ...cool, enclosureC: 44.9 }, false, cfg).on, false);
  assert.equal(decideFan({ ...cool, enclosureC: 45 }, false, cfg).on, true);
  assert.equal(decideFan({ ...cool, enclosureC: 40 }, true, cfg).on, true); // cooling, still above 38
  assert.equal(decideFan({ ...cool, enclosureC: 37.9 }, true, cfg).on, false);
  assert.equal(decideFan({ ...cool, enclosureC: 40 }, false, cfg).on, false); // between: stays off
});

test('SoC hysteresis: on at 70, off below 60', () => {
  assert.equal(decideFan({ ...cool, socC: 70 }, false, cfg).on, true);
  assert.equal(decideFan({ ...cool, socC: 65 }, true, cfg).on, true);
  assert.equal(decideFan({ ...cool, socC: 59 }, true, cfg).on, false);
});

test('firmware throttling or soft temperature limit forces ON; under-voltage alone does not', () => {
  assert.equal(decideFan({ ...cool, throttled: 0x4 }, false, cfg).on, true);
  assert.equal(decideFan({ ...cool, throttled: 0x8 }, false, cfg).on, true);
  assert.equal(decideFan({ ...cool, throttled: 0x50005 & ~0x4 }, false, cfg).on, false); // 0x50001: under-voltage bits only
});

test('fail safe: any unreadable source → ON', () => {
  for (const k of ['enclosureC', 'socC', 'throttled']) {
    const d = decideFan({ ...cool, [k]: null }, false, cfg);
    assert.equal(d.on, true, k);
    assert.match(d.reasons.join(), /unreadable/);
  }
});

function fakeIo({ enc = 25, soc = 50, thr = 0, failGpio = false } = {}) {
  const io = { set: [], status: [] };
  const val = (v) => async () => { if (v instanceof Error) throw v; return v; };
  io.readEnclosure = val(enc);
  io.readSoc = val(soc);
  io.readThrottled = val(thr);
  io.setFan = async (on) => { if (failGpio) throw new Error('pinctrl: permission denied'); io.set.push(on); };
  io.writeStatus = async (s) => { io.status.push(s); };
  return io;
}

test('a cycle drives the GPIO every time and writes the status', async () => {
  const io = fakeIo();
  const { logger, entries } = capture();
  let prev = await cycle({ cfg, io, logger, prev: null, now: () => new Date('2026-11-15T12:00:00Z') });
  prev = await cycle({ cfg, io, logger, prev });
  prev = await cycle({ cfg, io, logger, prev });
  assert.deepEqual(io.set, [true, false, false]); // re-asserted each cycle
  assert.equal(io.status[0].fan, 'on');
  assert.equal(io.status[0].updatedAt, '2026-11-15T12:00:00.000Z');
  assert.deepEqual(io.status[1], { ...io.status[1], fan: 'off', enclosureC: 25, socC: 50, throttledHex: '0x0', sensorErrors: [], gpioError: null });
  assert.deepEqual(entries.filter((e) => /^fan\.(on|off)$/.test(e.event)).map((e) => e.event), ['fan.on', 'fan.off']);
});

test('a probe read error turns the fan ON and is reported in the status', async () => {
  const io = fakeIo({ enc: new Error('DS18B20 28-…: not on the 1-Wire bus') });
  const on = await cycle({ cfg, io, logger: capture().logger, prev: false });
  assert.equal(on, true);
  assert.equal(io.status[0].enclosureC, null);
  assert.match(io.status[0].sensorErrors[0], /enclosure: DS18B20/);
});

test('a GPIO failure is logged and reported; the cycle still completes', async () => {
  const io = fakeIo({ failGpio: true });
  const { logger, entries } = capture();
  await cycle({ cfg, io, logger, prev: false });
  assert.match(io.status[0].gpioError, /permission denied/);
  assert.ok(entries.some((e) => e.event === 'fan.gpio' && e.level === 'ERROR'));
});

let dir;
before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'tardis-fan-')); });
after(() => rm(dir, { recursive: true, force: true }));

test('fan.ini: valid values are used; a missing or broken file falls back to all defaults', async () => {
  const good = path.join(dir, 'good.ini');
  await writeFile(good, '[fan]\npin = 16\nenclosureOnC = 50\nenclosureOffC = 40\n');
  const c = await loadFanConfig(good, capture().logger);
  assert.deepEqual([c.pin, c.enclosureOnC, c.enclosureOffC, c.socOnC], [16, 50, 40, 70]);

  const { logger, entries } = capture();
  assert.deepEqual(await loadFanConfig(path.join(dir, 'missing.ini'), logger), FAN_DEFAULTS);
  const bad = path.join(dir, 'bad.ini');
  await writeFile(bad, '[fan]\nenclosureOnC = 30\nenclosureOffC = 40\npinn = 3\n');
  assert.deepEqual(await loadFanConfig(bad, logger), FAN_DEFAULTS); // never "no fan" from a typo
  assert.ok(entries.filter((e) => e.event === 'fan.config').length >= 2);
});
