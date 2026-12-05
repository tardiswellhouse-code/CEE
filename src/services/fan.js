#!/usr/bin/env node
// cee-fan — the enclosure fan controller, deliberately independent of the engine
// (decisions.md 2026-11-15: the fan is mission-critical).
//
// Every intervalSec it reads the enclosure DS18B20, the SoC temperature and the firmware
// throttle flags, decides, drives the fan GPIO and writes a status file the engine watches
// (file_watch cause → alarm / email). It shares no state with the engine, needs only its own
// small fan.ini, and fails safe:
//   - fan ON at start, ON on any unreadable source, ON when the service stops;
//   - a missing or broken fan.ini → built-in defaults (logged), never "no fan";
//   - the GPIO is set with `pinctrl set <pin> op dh|dl`: the level is latched in the SoC, so if
//     this process dies the fan keeps its last state (ON whenever in doubt). The level is
//     re-asserted every cycle. The firmware line `gpio=26=op,dh` in config.txt makes it ON from
//     power-up, before Linux runs (setup-notes).
//
// Usage: node src/services/fan.js [--config <fan.ini>] [--once] [--log-level DEBUG]

import { spawn } from 'node:child_process';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_BASE_DIR } from '../lib/paths.js';
import { createLogger } from '../lib/logger.js';
import { writeFileAtomic } from '../lib/atomicWrite.js';
import { createSensors } from '../drivers/sensors.js';
import { parseIni } from '../core/iniParser.js';
import { applySchema, f } from '../core/schema.js';

export const FAN_SCHEMA = {
  fields: {
    pin: f.int({ default: 26, min: 0, max: 27 }),
    probe: f.string({ default: '28-000000840d91', pattern: /^28-[0-9a-f]{12}$/, patternMessage: 'not a DS18B20 id' }),
    enclosureOnC: f.number({ default: 45 }),
    enclosureOffC: f.number({ default: 38 }),
    socOnC: f.number({ default: 70 }),
    socOffC: f.number({ default: 60 }),
    intervalSec: f.number({ default: 5, min: 1, max: 60 }),
    statusFile: f.string({ default: '/run/cee/fan.json', nonEmpty: true }),
    socFile: f.string({ default: '/sys/class/thermal/thermal_zone0/temp', nonEmpty: true }),
  },
  check: (v) => [
    ...(v.enclosureOffC < v.enclosureOnC ? [] : ['enclosureOffC must be below enclosureOnC']),
    ...(v.socOffC < v.socOnC ? [] : ['socOffC must be below socOnC']),
  ],
};

export const FAN_DEFAULTS = Object.fromEntries(Object.entries(FAN_SCHEMA.fields).map(([k, v]) => [k, v.default]));

/** Throttle flag bits that mean "too hot right now" (vcgencmd get_throttled). */
export const THROTTLED_NOW = 0x4; // currently throttled
export const SOFT_TEMP_LIMIT_NOW = 0x8; // soft temperature limit active

/** fan.ini → settings; any problem → defaults for everything (logged). Never throws. */
export async function loadFanConfig(file, logger) {
  if (!file) return { ...FAN_DEFAULTS };
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    logger.warn('fan.config', { file, message: `${err.code ?? err.message}: using built-in defaults` });
    return { ...FAN_DEFAULTS };
  }
  const { sections, errors } = parseIni(text, path.basename(file));
  const section = sections.find((s) => s.name.toLowerCase() === 'fan') ?? { name: 'fan', line: 0, entries: [] };
  const r = errors.length ? { errors } : applySchema(FAN_SCHEMA, section, { file: path.basename(file) });
  if (r.errors.length) {
    for (const e of r.errors) logger.error('fan.config', { ...e, note: 'using built-in defaults for everything' });
    return { ...FAN_DEFAULTS };
  }
  return r.values;
}

/**
 * The decision, pure. readings: { enclosureC|null, socC|null, throttled|null } (null = unreadable).
 * prev: previous fan state (true/false), or null at start. Returns { on, reasons }.
 * Hysteresis: a source that switched the fan on keeps it on until it drops below its off level.
 */
export function decideFan(readings, prev, cfg) {
  const reasons = [];
  if (prev === null) reasons.push('service start');
  const temp = (name, value, onC, offC) => {
    if (value === null) reasons.push(`${name} unreadable`);
    else if (value >= onC) reasons.push(`${name} ${value.toFixed(1)} °C ≥ ${onC}`);
    else if (prev && value >= offC) reasons.push(`${name} ${value.toFixed(1)} °C, cooling to ${offC}`);
  };
  temp('enclosure', readings.enclosureC, cfg.enclosureOnC, cfg.enclosureOffC);
  temp('SoC', readings.socC, cfg.socOnC, cfg.socOffC);
  if (readings.throttled === null) reasons.push('throttle flags unreadable');
  else if (readings.throttled & (THROTTLED_NOW | SOFT_TEMP_LIMIT_NOW)) reasons.push(`firmware throttling (0x${readings.throttled.toString(16)})`);
  return { on: reasons.length > 0, reasons };
}

function run(cmd, args, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args);
    let out = '';
    let err = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(new Error(`${cmd} ${args.join(' ')} exited ${code}: ${err.trim()}`));
    });
  });
}

/** Real hardware access; replaced by fakes in tests. */
export function createFanIo(cfg) {
  const sensors = createSensors({ onewireEnabled: true });
  return {
    async readEnclosure() { return sensors.read('ds18b20', cfg.probe); },
    async readSoc() { return (await sensors.read('file', cfg.socFile)) / 1000; },
    async readThrottled() {
      const m = /throttled=0x([0-9a-f]+)/i.exec(await run('vcgencmd', ['get_throttled']));
      if (!m) throw new Error('unexpected vcgencmd output');
      return Number.parseInt(m[1], 16);
    },
    async setFan(on) { await run('pinctrl', ['set', String(cfg.pin), 'op', on ? 'dh' : 'dl']); },
    async writeStatus(status) {
      await mkdir(path.dirname(cfg.statusFile), { recursive: true }).catch(() => {});
      await writeFileAtomic(cfg.statusFile, `${JSON.stringify(status)}\n`);
    },
  };
}

/** One control cycle. Returns the new state. Never throws. */
export async function cycle({ cfg, io, logger, prev, now = () => new Date() }) {
  const settle = async (p) => { try { return await p; } catch (err) { return { error: err.message }; } };
  const [enc, soc, thr] = await Promise.all([settle(io.readEnclosure()), settle(io.readSoc()), settle(io.readThrottled())]);
  const val = (r) => (typeof r === 'number' && Number.isFinite(r) ? r : null);
  const readings = { enclosureC: val(enc), socC: val(soc), throttled: val(thr) };
  const sensorErrors = [['enclosure', enc], ['soc', soc], ['throttled', thr]]
    .filter(([, r]) => val(r) === null).map(([n, r]) => `${n}: ${r?.error ?? 'not a number'}`);

  const { on, reasons } = decideFan(readings, prev, cfg);
  let gpioError = null;
  try {
    await io.setFan(on); // re-asserted every cycle
  } catch (err) {
    gpioError = err.message;
    logger.error('fan.gpio', { pin: cfg.pin, message: err.message });
  }
  if (on !== prev) logger.info(on ? 'fan.on' : 'fan.off', { reasons, ...readings });
  for (const e of sensorErrors) logger.debug('fan.sensor', { error: e });

  const status = {
    fan: on ? 'on' : 'off',
    reason: reasons.join('; ') || 'all sources below their off levels',
    enclosureC: readings.enclosureC,
    socC: readings.socC === null ? null : Math.round(readings.socC * 10) / 10,
    throttledHex: readings.throttled === null ? null : `0x${readings.throttled.toString(16)}`,
    sensorErrors,
    gpioError,
    updatedAt: now().toISOString(),
  };
  try {
    await io.writeStatus(status);
  } catch (err) {
    logger.error('fan.status', { file: cfg.statusFile, message: err.message });
  }
  return on;
}

const DEFAULT_FAN_INI = path.join(DEFAULT_BASE_DIR, 'config', 'fan.ini');

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: 'string', default: DEFAULT_FAN_INI },
      once: { type: 'boolean', default: false },
      'log-level': { type: 'string', default: 'INFO' },
    },
  });
  const logger = createLogger({ level: values['log-level'], fields: { service: 'cee-fan' } });
  const cfg = await loadFanConfig(values.config, logger);
  const io = createFanIo(cfg);
  logger.info('fan.start', { pin: cfg.pin, probe: cfg.probe, enclosure: [cfg.enclosureOnC, cfg.enclosureOffC], soc: [cfg.socOnC, cfg.socOffC] });

  let prev = null;
  let timer = null;
  let stopping = false;
  const loop = async () => {
    prev = await cycle({ cfg, io, logger, prev });
    if (!stopping && !values.once) timer = setTimeout(loop, cfg.intervalSec * 1000);
  };
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer);
    // Fail safe: leave the fan running when the controller is not.
    try { await io.setFan(true); } catch (err) { logger.error('fan.gpio', { message: err.message }); }
    logger.info('fan.stop', { signal, fan: 'on (left on: service stopped)' });
    process.exit(0);
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
  await loop();
}

if (import.meta.main) await main(process.argv.slice(2));
