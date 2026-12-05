import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { mkdtemp, mkdir, writeFile, readFile, open, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSoundCache, wavLayout } from '../src/effects/soundCache.js';
import { createLogger } from '../src/lib/logger.js';

/** 16-bit PCM WAV, `seconds` long, filled with a byte pattern (so misplaced bytes show). */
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
  o += b.write('data', o); o = b.writeUInt32LE(dataSize, o);
  for (let i = o; i < b.length; i++) b[i] = (i * 7) & 0xff;
  return b;
}
const HEADER = 12 + 24 + 12 + 8; // RIFF + fmt + LIST + data headers above

/** A writable that collects everything written; .done resolves with the bytes when it is ended. */
function sink() {
  const chunks = [];
  let resolve;
  const done = new Promise((r) => (resolve = r));
  const w = new Writable({ write(c, _e, cb) { chunks.push(c); cb(); } });
  w.on('finish', () => resolve(Buffer.concat(chunks)));
  w.done = done;
  return w;
}

let dir;
const lines = [];
const logger = createLogger({ level: 'DEBUG', stream: { write: (l) => lines.push(String(l)) } });
const fs = { open, readdir }; // no watch: the tests drive changes themselves
before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'tardis-cache-'));
  await writeFile(path.join(dir, 'short.wav'), wav(0.5)); // shorter than the head: cached whole
  await writeFile(path.join(dir, 'long.wav'), wav(70)); // 1.12 MB: head + more than one read-ahead chunk
  await mkdir(path.join(dir, 'themes'));
  await writeFile(path.join(dir, 'themes', 'a.wav'), wav(3));
  await writeFile(path.join(dir, 'themes', 'b.wav'), wav(3));
  await writeFile(path.join(dir, 'themes', 'notes.txt'), 'x');
});
after(() => rm(dir, { recursive: true, force: true }));

test('wavLayout: data offset and byte rate past other chunks; null for a non-WAV', () => {
  assert.deepEqual(wavLayout(wav(1)), { dataOffset: HEADER, dataSize: 16000, byteRate: 16000 });
  assert.equal(wavLayout(Buffer.from('hello world, not a wav')), null);
});

test('warm: every .wav under soundDir, head = header + seconds of audio (whole file if shorter)', async () => {
  const c = createSoundCache({ soundDir: dir, seconds: 2, logger, fs });
  await c.warm();
  assert.equal(c.size, 4); // short, long, themes/a, themes/b (not notes.txt)
  assert.ok(c.has(path.join(dir, 'themes', 'a.wav')));
  assert.match(lines.find((l) => l.includes('audio.cacheWarm')), /files[=:"]+4/);
  assert.deepEqual(c.list(path.join(dir, 'themes')).sort(), [path.join(dir, 'themes', 'a.wav'), path.join(dir, 'themes', 'b.wav')]);
  assert.equal(c.list(path.join(dir, 'nowhere')), null);
});

test('feed: cached head then the rest from the card, byte for byte (cached, whole, and uncached)', async () => {
  const c = createSoundCache({ soundDir: dir, seconds: 2, logger, fs });
  await c.warm();
  for (const f of ['long.wav', 'short.wav']) {
    const file = path.join(dir, f);
    const out = sink();
    await c.feed(file, out);
    assert.ok((await out.done).equals(await readFile(file)), f);
  }
  const cold = createSoundCache({ soundDir: dir, seconds: 2, logger, fs }); // not warmed: nothing cached
  const out = sink();
  await cold.feed(path.join(dir, 'long.wav'), out);
  assert.ok((await out.done).equals(await readFile(path.join(dir, 'long.wav'))));
});

test('feed: the head goes out before anything is read from the card', async () => {
  const c = createSoundCache({ soundDir: dir, seconds: 2, logger, fs });
  await c.warm();
  const writes = [];
  const out = new Writable({ write(chunk, _e, cb) { writes.push(chunk.length); cb(); } });
  const p = c.feed(path.join(dir, 'long.wav'), out);
  assert.deepEqual(writes, [HEADER + 2 * 16000]); // synchronously, before feed's first await
  await p;
});

test('feed: stops reading when stopped; a changed file is noticed (cacheStale) and dropped', async () => {
  const c = createSoundCache({ soundDir: dir, seconds: 2, logger, fs });
  await c.warm();
  const file = path.join(dir, 'long.wav');
  const out = sink();
  await c.feed(file, out, () => true);
  assert.equal((await out.done).length, HEADER + 2 * 16000); // the head only, then ended

  const changed = path.join(dir, 'themes', 'b.wav');
  await writeFile(changed, wav(4));
  const out2 = sink();
  await c.feed(changed, out2);
  await out2.done;
  assert.ok(lines.some((l) => l.includes('audio.cacheStale')));
  assert.equal(c.has(changed), false);
  c.close(); // cancels the pending re-read
});
