// Loudness envelopes for env('file.wav', t) in formulas (decisions.md 2026-11-15): lights that
// follow their sound. Computed once at config load from the WAV itself:
//   RMS of each 25 ms window (one executor tick), mono-mixed, normalised so the loudest window
//   is 1.0. env(t) interpolates linearly; before 0 or after the end it is 0.
// 16-bit PCM only (the processed sound set, setup-notes §6C).

import { readFile } from 'node:fs/promises';

export const ENVELOPE_WINDOW_SEC = 0.025;

export class EnvelopeError extends Error {}

/** @returns {Promise<{values: Float32Array, windowSec: number, durationSec: number}>} */
export async function computeEnvelope(file) {
  let b;
  try {
    b = await readFile(file);
  } catch (err) {
    throw new EnvelopeError(err.code === 'ENOENT' ? `sound file not found: ${file}` : `${file}: ${err.message}`);
  }
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') {
    throw new EnvelopeError(`not a WAV file: ${file}`);
  }
  let fmt = null;
  let data = null;
  for (let off = 12; off + 8 <= b.length;) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      fmt = { format: b.readUInt16LE(off + 8), channels: b.readUInt16LE(off + 10), rate: b.readUInt32LE(off + 12), bits: b.readUInt16LE(off + 22) };
    } else if (id === 'data') {
      data = b.subarray(off + 8, Math.min(b.length, off + 8 + size));
      break;
    }
    off += 8 + size + (size % 2);
  }
  if (!fmt || !data) throw new EnvelopeError(`${file}: no fmt/data chunk`);
  if (fmt.format !== 1 || fmt.bits !== 16) throw new EnvelopeError(`${file}: env() needs 16-bit PCM (got format ${fmt.format}, ${fmt.bits}-bit)`);

  const frameBytes = fmt.channels * 2;
  const frames = Math.floor(data.length / frameBytes);
  const perWindow = Math.max(1, Math.round(fmt.rate * ENVELOPE_WINDOW_SEC));
  const n = Math.ceil(frames / perWindow);
  const values = new Float32Array(n);
  let max = 0;
  for (let w = 0; w < n; w++) {
    let sum = 0;
    const end = Math.min(frames, (w + 1) * perWindow);
    for (let f = w * perWindow; f < end; f++) {
      let v = 0;
      for (let c = 0; c < fmt.channels; c++) v += data.readInt16LE(f * frameBytes + c * 2);
      v /= fmt.channels;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / (end - w * perWindow));
    values[w] = rms;
    if (rms > max) max = rms;
  }
  if (max > 0) for (let w = 0; w < n; w++) values[w] /= max;
  return { values, windowSec: ENVELOPE_WINDOW_SEC, durationSec: frames / fmt.rate };
}

/** Envelope value at t seconds (linear interpolation; 0 outside the sound). */
export function envelopeAt(env, t) {
  if (!env || !(t >= 0)) return 0;
  const x = t / env.windowSec;
  const i = Math.floor(x);
  if (i >= env.values.length - 1) return i === env.values.length - 1 ? env.values[i] : 0;
  const f = x - i;
  return env.values[i] * (1 - f) + env.values[i + 1] * f;
}
