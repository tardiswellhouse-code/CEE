import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { computeEnvelope, envelopeAt, EnvelopeError } from '../src/effects/envelope.js';
import { compileExpr, ExprError } from '../src/core/expr.js';

/** 16-bit stereo WAV at 8 kHz: 0.1 s silence, 0.1 s at amplitude A, 0.1 s at A/2. */
function wav(rate = 8000) {
  const seg = Math.round(rate * 0.1);
  const frames = seg * 3;
  const b = Buffer.alloc(44 + frames * 4);
  b.write('RIFF', 0); b.writeUInt32LE(b.length - 8, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(frames * 4, 40);
  for (let i = 0; i < frames; i++) {
    const a = i < seg ? 0 : i < 2 * seg ? 16000 : 8000;
    const v = i % 2 ? a : -a; // square wave: RMS = amplitude
    b.writeInt16LE(v, 44 + i * 4);
    b.writeInt16LE(v, 46 + i * 4);
  }
  return b;
}

let dir;
before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'tardis-env-'));
  await writeFile(path.join(dir, 'steps.wav'), wav());
  await writeFile(path.join(dir, 'bad.wav'), 'nope');
});
after(() => rm(dir, { recursive: true, force: true }));

test('envelope: 25 ms RMS windows normalised to the loudest = 1', async () => {
  const e = await computeEnvelope(path.join(dir, 'steps.wav'));
  assert.equal(e.windowSec, 0.025);
  assert.ok(Math.abs(e.durationSec - 0.3) < 1e-9);
  assert.equal(envelopeAt(e, 0.05), 0);
  assert.ok(Math.abs(envelopeAt(e, 0.15) - 1) < 1e-6);
  assert.ok(Math.abs(envelopeAt(e, 0.25) - 0.5) < 1e-6);
  assert.equal(envelopeAt(e, -1), 0); // before the sound
  assert.equal(envelopeAt(e, 5), 0); // after it
  assert.equal(envelopeAt(undefined, 0.15), 0); // file not loaded (software mode)
});

test('envelope errors', async () => {
  await assert.rejects(computeEnvelope(path.join(dir, 'nope.wav')), (e) => e instanceof EnvelopeError && /not found/.test(e.message));
  await assert.rejects(computeEnvelope(path.join(dir, 'bad.wav')), /not a WAV/);
});

test("env('file', t) in a formula calls the context and records the file", () => {
  const e = compileExpr("0.1 + 0.9 * env('tardis_takeoff.wav', t - 0.25) * Math.exp(-0.06*t)", { allowT: true });
  assert.deepEqual(e.refs.envelopes, [{ file: 'tardis_takeoff.wav', column: 13 }]);
  assert.equal(e.constant, false);
  const seen = [];
  const v = e.fn({ t: 1.25, env: (f, t) => { seen.push([f, t]); return 0.5; } });
  assert.deepEqual(seen, [['tardis_takeoff.wav', 1]]);
  assert.ok(Math.abs(v - (0.1 + 0.9 * 0.5 * Math.exp(-0.075))) < 1e-12);
});

test('env() syntax errors', () => {
  const bad = (s, re) => assert.throws(() => compileExpr(s, { allowT: true }), (e) => e instanceof ExprError && re.test(e.message));
  bad('env(t)', /sound file name in quotes/);
  bad("env('x.mp3', t)", /takes a .wav file/);
  bad("env('x.wav')", /expected ','/);
  bad('env', /unknown name 'env'/);
});
