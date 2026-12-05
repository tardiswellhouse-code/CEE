// Sound head cache (decisions.md 2026-11-19, "Head cache + read-ahead").
//
// The SD card can stall for seconds (measured: ~3 s of zero reads). A sound that has to wait for
// the card before it starts drifts out of step with its lights, which start at once; one that reads
// the card while it plays can break up. So, like a streaming player:
//   - at start the first `seconds` of every sound under soundDir is read into memory (the whole
//     file if it is shorter), so a PLAY can start without touching the card;
//   - while it plays, the rest of the file is read as fast as the card gives it (feed()) and queued
//     in memory ahead of sox, so a stall shorter than the cached head can't reach the speaker.
// Memory: ~1.5 MB per sound at 8 s of 48 kHz 16-bit stereo, held for the engine's life; the
// read-ahead of a playing sound is freed when it ends.
//
// A file changed or added under soundDir (the Samba share) is re-read: fs.watch where the platform
// gives recursive watching, and feed() checks size + mtime against the cached head (a mismatch:
// dropped and re-read for the next PLAY; this one plays the old head on the new file once).

import { open, readdir, watch as fsWatch } from 'node:fs/promises';
import path from 'node:path';

const FIRST_READ = 256 * 1024; // the first read of an uncached file: small, so it starts soon
const CHUNK = 1024 * 1024; // read-ahead chunk
const NON_WAV_HEAD = 2 * 1024 * 1024; // head of a file whose rate isn't known (not a PCM WAV)
const REWARM_MS = 2000; // after a change: let the copy over Samba finish first

/** Byte offset of the PCM data and the byte rate, from a WAV's RIFF header; null if not a WAV. */
export function wavLayout(b) {
  if (b.length < 12 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') return null;
  let byteRate = null;
  for (let off = 12; off + 8 <= b.length;) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === 'fmt ' && off + 20 <= b.length) byteRate = b.readUInt32LE(off + 16);
    if (id === 'data') return byteRate ? { dataOffset: off + 8, dataSize: size, byteRate } : null;
    off += 8 + size + (size % 2);
  }
  return null;
}

/**
 * @param {{soundDir: string, seconds: number, logger: object, fs?: {open: Function, readdir: Function, watch?: Function}}} o
 */
export function createSoundCache({ soundDir, seconds, logger, fs = { open, readdir, watch: fsWatch } }) {
  const entries = new Map(); // absolute file → { head: Buffer, size, mtimeMs, complete }
  const timers = new Map();
  let watcher = null;
  let closed = false;

  async function readHead(file) {
    const fh = await fs.open(file, 'r');
    try {
      const st = await fh.stat();
      const first = Buffer.alloc(Math.min(st.size, 64 * 1024));
      const { bytesRead } = await fh.read(first, 0, first.length, 0);
      const wav = wavLayout(first.subarray(0, bytesRead));
      const want = Math.min(st.size, wav ? wav.dataOffset + Math.ceil(seconds * wav.byteRate) : NON_WAV_HEAD);
      const head = Buffer.alloc(want);
      first.copy(head, 0, 0, Math.min(bytesRead, want));
      for (let off = Math.min(bytesRead, want); off < want;) {
        const r = await fh.read(head, off, want - off, off);
        if (!r.bytesRead) break;
        off += r.bytesRead;
      }
      return { head, size: st.size, mtimeMs: st.mtimeMs, complete: want >= st.size };
    } finally {
      await fh.close();
    }
  }

  async function add(file) {
    try {
      entries.set(file, await readHead(file));
    } catch (err) {
      entries.delete(file);
      if (err.code !== 'ENOENT') logger.warn('audio.cacheError', { file, message: err.message });
    }
  }

  async function* wavsUnder(dir) {
    let list;
    try {
      list = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      logger.warn('audio.cacheError', { file: dir, message: err.message });
      return;
    }
    for (const d of list) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) yield* wavsUnder(p);
      else if (/\.wav$/i.test(d.name)) yield p;
    }
  }

  /** Read the head of every .wav under soundDir (one at a time: the card isn't hammered). */
  async function warm() {
    const t0 = Date.now();
    for await (const file of wavsUnder(soundDir)) {
      if (closed) return;
      await add(file);
    }
    let bytes = 0;
    for (const e of entries.values()) bytes += e.head.length;
    logger.info('audio.cacheWarm', { files: entries.size, mb: +(bytes / 1048576).toFixed(1), ms: Date.now() - t0, seconds });
    watchDir();
  }

  function rewarmSoon(file) {
    clearTimeout(timers.get(file));
    timers.set(file, setTimeout(() => {
      timers.delete(file);
      if (!closed) add(file);
    }, REWARM_MS));
  }

  async function watchDir() {
    if (!fs.watch || closed) return;
    const ac = new AbortController();
    watcher = ac;
    try {
      for await (const ev of fs.watch(soundDir, { recursive: true, signal: ac.signal })) {
        if (!ev.filename || !/\.wav$/i.test(ev.filename)) continue;
        const file = path.join(soundDir, ev.filename);
        entries.delete(file);
        rewarmSoon(file);
      }
    } catch (err) {
      if (err.name !== 'AbortError') logger.warn('audio.cacheWatch', { message: err.message }); // feed()'s check still applies
    }
  }

  /** The cached .wav files directly in dir (for PLAY dir/), or null when none are known. */
  function list(dir) {
    const d = path.resolve(dir);
    const files = [...entries.keys()].filter((f) => path.dirname(path.resolve(f)) === d);
    return files.length ? files : null;
  }

  /**
   * Write file to a writable (sox's stdin): the cached head at once, then the rest as fast as the
   * card gives it, queued in the writable's memory ahead of sox (backpressure deliberately ignored:
   * that queue is the read-ahead buffer). Ends the writable at EOF. Resolves when everything is read
   * or isStopped() / the writable has gone; never rejects (errors are logged and end the stream).
   */
  async function feed(file, out, isStopped = () => false) {
    const alive = () => !isStopped() && !out.destroyed && !out.writableEnded;
    const e = entries.get(file);
    let offset = 0;
    if (e) {
      out.write(e.head);
      offset = e.head.length;
      if (e.complete) return void out.end();
    }
    let fh;
    try {
      fh = await fs.open(file, 'r');
      if (e) {
        const st = await fh.stat();
        if (st.size !== e.size || st.mtimeMs !== e.mtimeMs) {
          logger.warn('audio.cacheStale', { file });
          entries.delete(file);
          rewarmSoon(file);
        }
      }
      let size = e ? CHUNK : FIRST_READ;
      while (alive()) {
        const buf = Buffer.allocUnsafe(size);
        const { bytesRead } = await fh.read(buf, 0, size, offset);
        if (!bytesRead) break;
        offset += bytesRead;
        if (alive()) out.write(bytesRead === size ? buf : buf.subarray(0, bytesRead));
        size = CHUNK;
      }
    } catch (err) {
      if (alive()) logger.warn('audio.error', { file, message: err.message });
    } finally {
      await fh?.close().catch(() => {});
      if (!out.destroyed && !out.writableEnded) out.end();
    }
  }

  function close() {
    closed = true;
    watcher?.abort();
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
  }

  return { warm, feed, list, close, has: (f) => entries.has(f), get size() { return entries.size; } };
}
