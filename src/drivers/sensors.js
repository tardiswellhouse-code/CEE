// Numeric sensor sources for threshold causes (spec §6.9, §26.1):
//   ds18b20  /sys/bus/w1/devices/<id>/temperature (milli-°C) → °C
//   file     any file holding one number (e.g. /sys/class/thermal/thermal_zone0/temp, m°C)
// All reads are async (fs/promises). A DS18B20 conversion blocks a libuv worker thread for
// ~750 ms, never the event loop.
//
// DS18B20 sanity checks (Maxim datasheet): range −55…+125 °C; 85.000 °C is the power-on reset
// value of the scratchpad, read when no conversion happened (power glitch, bad contact) — it is
// rejected as a read error, since a wellhouse probe never legitimately reads exactly 85 °C.
//
// createSensors({ onewireEnabled }) — with 1-Wire disabled, ds18b20 reads come from a mock
// (default 20 °C, settable); `file` sources are always read from the file.

import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const W1_DIR = '/sys/bus/w1/devices';

export class SensorError extends Error {}

export function createSensors({ onewireEnabled, w1Dir = W1_DIR }) {
  const mockValues = new Map();

  async function readDs18b20(id) {
    if (!onewireEnabled) return mockValues.get(id) ?? 20;
    let raw;
    try {
      raw = (await readFile(path.join(w1Dir, id, 'temperature'), 'utf8')).trim();
    } catch (err) {
      throw new SensorError(`DS18B20 ${id}: ${err.code === 'ENOENT' ? 'not on the 1-Wire bus' : err.message}`);
    }
    if (!/^-?\d+$/.test(raw)) throw new SensorError(`DS18B20 ${id}: unreadable value '${raw}'`);
    const c = Number(raw) / 1000;
    if (Number(raw) === 85000) throw new SensorError(`DS18B20 ${id}: 85.000 °C power-on value (no conversion)`);
    if (c < -55 || c > 125) throw new SensorError(`DS18B20 ${id}: ${c} °C is outside the sensor's range`);
    return c;
  }

  async function readNumberFile(file, field) {
    let raw;
    try {
      raw = (await readFile(file, 'utf8')).trim();
    } catch (err) {
      throw new SensorError(`${file}: ${err.code === 'ENOENT' ? 'not found' : err.message}`);
    }
    if (field) {
      let obj;
      try {
        obj = JSON.parse(raw);
      } catch {
        throw new SensorError(`${file}: not valid JSON`);
      }
      let v = obj;
      for (const k of field.split('.')) v = v !== null && typeof v === 'object' && Object.hasOwn(v, k) ? v[k] : undefined;
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new SensorError(`${file}: field '${field}' is not a number`);
      return v;
    }
    const v = Number(raw);
    if (raw === '' || !Number.isFinite(v)) throw new SensorError(`${file}: not a number ('${raw.slice(0, 40)}')`);
    return v;
  }

  return {
    mock: !onewireEnabled,
    /** @returns {Promise<number>} the raw reading (before the cause's scale and offset) */
    read(sourceType, device, field = '') {
      return sourceType === 'ds18b20' ? readDs18b20(device) : readNumberFile(device, field);
    },
    /** Mock only: set a DS18B20's temperature in °C. */
    setMock(id, celsius) {
      mockValues.set(id, celsius);
    },
  };
}
