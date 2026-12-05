import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAudioPlayer, wavDurationSec } from '../src/effects/audio.js';
import { createLogger } from '../src/lib/logger.js';

/** A minimal 16-bit PCM WAV of `seconds` silence (with an extra LIST chunk before data). */
function wav(seconds, { rate = 8000, channels = 1 } = {}) {
  const byteRate = rate * channels * 2;
  const dataSize = Math.round(seconds * byteRate);
  const list = Buffer.from('LIST\x04\x00\x00\x00INFO', 'binary');
  const b = Buffer.alloc(12 + 24 + list.length + 8 + dataSize);
  let o = 0;
  o = b.write('RIFF', o); o = b.writeUInt32LE(b.length - 8, o); o += b.write('WAVE', o);
  o += b.write('fmt ', o); o = b.writeUInt32LE(16, o); o = b.writeUInt16LE(1, o); o = b.writeUInt16LE(channels, o);
  o = b.writeUInt32LE(rate, o); o = b.writeUInt32LE(byteRate, o); o = b.writeUInt16LE(channels * 2, o); o = b.writeUInt16LE(16, o);
  o += list.copy(b, o);
  o += b.write('data', o); b.writeUInt32LE(dataSize, o);
  return b;
}

let dir;
const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });
before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'tardis-audio-'));
  await writeFile(path.join(dir, 'short.wav'), wav(0.05));
  await writeFile(path.join(dir, 'one.wav'), wav(1));
  await mkdir(path.join(dir, 'themes'));
  await writeFile(path.join(dir, 'themes', 'a.wav'), wav(0.02));
  await writeFile(path.join(dir, 'themes', 'notes.txt'), 'x');
  await mkdir(path.join(dir, 'empty'));
});
after(() => rm(dir, { recursive: true, force: true }));

test('WAV duration from the header (skips non-data chunks)', async () => {
  assert.equal(await wavDurationSec(path.join(dir, 'one.wav')), 1);
  await assert.rejects(wavDurationSec(path.join(dir, 'themes', 'notes.txt')), /not a WAV/);
});

test('mock player completes after the file\'s real length; relative paths use soundDir', async () => {
  const p = createAudioPlayer({ enabled: false, device: 'x', soundDir: dir, logger });
  const t0 = performance.now();
  const r = await p.play({ path: 'short.wav', isDir: false, range: null }).done;
  assert.equal(r.reason, 'completed');
  assert.ok(performance.now() - t0 >= 40);
});

test('mock player honours t=a:b and stop()', async () => {
  const p = createAudioPlayer({ enabled: false, device: 'x', soundDir: dir, logger });
  const h = p.play({ path: path.join(dir, 'one.wav'), isDir: false, range: { from: 0.95, to: 5 } });
  assert.equal((await h.done).reason, 'completed'); // only the last 0.05 s
  const h2 = p.play({ path: path.join(dir, 'one.wav'), isDir: false, range: null });
  h2.stop();
  assert.equal((await h2.done).reason, 'stopped');
});

test('PLAY dir/ picks a .wav from the directory; empty dir or missing file → error (no throw)', async () => {
  const p = createAudioPlayer({ enabled: false, device: 'x', soundDir: dir, logger });
  const r = await p.play({ path: 'themes/', isDir: true, range: null }).done;
  assert.equal(r.reason, 'completed');
  assert.match(r.file, /a\.wav$/);
  assert.equal((await p.play({ path: 'empty/', isDir: true, range: null }).done).reason, 'error');
  assert.equal((await p.play({ path: 'nope.wav', isDir: false, range: null }).done).reason, 'error');
});

test('real player spawns sox to the configured ALSA device and kills it on stop', async () => {
  const calls = [];
  const spawnFn = (cmd, args) => {
    const proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = (sig) => { calls.push(['kill', sig]); setImmediate(() => proc.emit('exit', null, sig)); };
    proc.stdin = { on() {}, end: (d) => { proc.fed = d; } };
    calls.push([cmd, args]);
    return proc;
  };
  const p = createAudioPlayer({ enabled: true, device: 'hw:wm8960soundcard', soundDir: dir, bufferBytes: 65536, logger, spawnFn });
  const h = p.play({ path: 'one.wav', isDir: false, range: { from: 8, to: 10 } });
  await new Promise((r) => setTimeout(r, 20));
  // no cache: sox reads the file itself
  assert.deepEqual(calls[0], ['sox', ['-V2', '--buffer', '65536', path.join(dir, 'one.wav'), '-t', 'alsa', 'hw:wm8960soundcard', 'trim', '8', '=10']]);
  h.stop();
  assert.equal((await h.done).reason, 'stopped');
  assert.deepEqual(calls[1], ['kill', 'SIGTERM']);

  const mixed = createAudioPlayer({ enabled: true, device: 'd', soundDir: dir, headroomDb: -6, logger, spawnFn });
  const m = mixed.play({ path: 'one.wav', isDir: false, range: null, gainDb: -28 });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls.at(-1)[1].slice(-2), ['gain', '-34']); // gain= plus the mix headroom
  m.stop();

  const quiet = p.play({ path: 'one.wav', isDir: false, range: null, gainDb: -30 });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls.at(-1), ['sox', ['-V2', '--buffer', '65536', path.join(dir, 'one.wav'), '-t', 'alsa', 'hw:wm8960soundcard', 'gain', '-30']]);
  quiet.stop();
  // with the head cache: sox reads the WAV from stdin, fed by cache.feed()
  const fed = [];
  const cache = { list: () => null, feed: (file, out) => fed.push([file, out]) };
  const cached = createAudioPlayer({ enabled: true, device: 'hw:wm8960soundcard', soundDir: dir, cache, logger, spawnFn });
  const d = cached.play({ path: 'one.wav', isDir: false, range: null });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls.at(-1), ['sox', ['-V2', '-t', 'wav', '-', '-t', 'alsa', 'hw:wm8960soundcard']]);
  assert.equal(fed.length, 1);
  assert.equal(fed[0][0], path.join(dir, 'one.wav'));
  d.stop();
  // a loop still reads its file (sox repeats it), cache or not
  const l = cached.play({ path: 'one.wav', isDir: false, range: null, loop: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.at(-1)[1][1], path.join(dir, 'one.wav'));
  assert.equal(fed.length, 1);
  l.stop();
});

test('PLAY … loop: sox repeats forever (repeat -, after trim, before gain); mock never completes until stopped', async () => {
  const calls = [];
  const spawnFn = (cmd, args) => {
    const proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => setImmediate(() => proc.emit('exit', null, 'SIGTERM'));
    calls.push(args);
    return proc;
  };
  const p = createAudioPlayer({ enabled: true, device: 'd', soundDir: dir, headroomDb: -6, logger, spawnFn });
  const h = p.play({ path: 'one.wav', isDir: false, range: { from: 1, to: 3 }, gainDb: -28, loop: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls[0].slice(2), ['-t', 'alsa', 'd', 'trim', '1', '=3', 'repeat', '-', 'gain', '-34']);
  h.stop();
  assert.equal((await h.done).reason, 'stopped');

  const mock = createAudioPlayer({ enabled: false, device: 'x', soundDir: dir, logger });
  const m = mock.play({ path: 'one.wav', isDir: false, range: null, loop: true });
  const early = await Promise.race([m.done, new Promise((r) => setTimeout(() => r('still playing'), 300))]);
  assert.equal(early, 'still playing');
  m.stop();
  assert.equal((await m.done).reason, 'stopped');
});
