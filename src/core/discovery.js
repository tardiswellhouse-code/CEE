// Discovery (engine v2 item 3): what is attached to the Pi, so the config editor can offer real
// devices instead of typed ids. On demand only (GET /api/admin/discover), never at start-up.
// The parsers are pure (text in, structure out); runDiscovery() gives a plugin's discover hook
// an environment with the reads it may need.

import { readFile, readdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';

/**
 * `gpioinfo -c gpiochip0` (libgpiod 2.x) → [{ line, name, pin, direction, consumer, flags }].
 * pin = the BCM number for lines named GPIO<n>, else null.
 *   line   4:	"GPIO4"         	output drive=open-drain consumer="onewire@4"
 */
export function parseGpioinfo(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*line\s+(\d+):\s+"([^"]*)"\s+(\S+)(.*)$/.exec(raw);
    if (!m) continue;
    const [, line, name, direction, rest] = m;
    const consumer = /consumer="([^"]*)"/.exec(rest)?.[1] ?? null;
    const flags = rest.replace(/consumer="[^"]*"/, '').trim().split(/\s+/).filter(Boolean);
    const pin = /^GPIO(\d+)$/.exec(name);
    out.push({ line: Number(line), name, pin: pin ? Number(pin[1]) : null, direction, consumer, flags });
  }
  return out;
}

/** `/proc/asound/cards` → [{ index, id, driver, name }]. */
export function parseAsoundCards(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+\[(\S+)\s*\]:\s+(\S+)\s+-\s+(.*)$/.exec(raw);
    if (m) out.push({ index: Number(m[1]), id: m[2], driver: m[3], name: m[4].trim() });
  }
  return out;
}

/** `aplay -l` / `arecord -l` → [{ card, cardId, device, name }]. */
export function parseAlsaDevices(text) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = /^card (\d+): (\S+) \[[^\]]*\], device (\d+): (.*?) \[/.exec(raw);
    if (m) out.push({ card: Number(m[1]), cardId: m[2], device: Number(m[3]), name: m[4] });
  }
  return out;
}

/** 1-Wire device ids in /sys/bus/w1/devices: family 28 = DS18B20. */
export const w1Devices = (names) => names.filter((n) => /^[0-9a-f]{2}-[0-9a-f]{12}$/.test(n));

const run = (cmd, args) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 5000 }, (err, stdout) => resolve(err ? { error: err.message, stdout: '' } : { stdout }));
});

/**
 * Run one plugin's discover hook. Returns { plugin, found: [...], notes: [...] } or
 * { plugin, unsupported: true } for a plugin without one.
 * @param {object} manifest
 * @param {{ config: object, i2c: object, simulate: boolean, env?: object }} o
 */
export async function runDiscovery(manifest, { config, i2c, simulate, env = {} }) {
  if (!manifest.discover) return { plugin: manifest.id, unsupported: true };
  const e = {
    simulate,
    config: config.plugins?.[manifest.id] ?? {},
    fullConfig: config,
    i2c,
    readFile: (p) => readFile(p, 'utf8'),
    readdir: (p) => readdir(p),
    run,
    ...env,
  };
  try {
    const r = await manifest.discover(e);
    return { plugin: manifest.id, found: r.found ?? [], notes: r.notes ?? [] };
  } catch (err) {
    return { plugin: manifest.id, found: [], notes: [`discovery failed: ${err.message}`] };
  }
}
