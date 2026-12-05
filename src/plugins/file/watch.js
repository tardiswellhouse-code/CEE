// File plugin: one watcher per [plugin.file] watch.<name> (decisions.md 2026-11-15, engine v2).
// Polls the file every pollSec:
//   format = text   → the trimmed contents        number → Number(contents)
//   format = json   → JSON, value at `field` (dotted path, e.g. fan or status.state)
//   format = lines  → follow the file like tail -f (decisions.md 2026-12-04): each line added is an event
//                     { value: the line }. Starts at the end (old lines are not replayed); a file that is
//                     replaced (a new inode) or emptied is read again from its start; a last line without
//                     its newline waits for it (up to MAX_LINE). A file that appears after start is read whole.
// kind = event: each NEW value is published as an event { value, initial } (initial = the first
// reading after start; rules only seed from it). kind = value: the number is published.
// (kind follows from the format — text / lines: event, number: value — and is a choice only for json.)
// staleSec: the file missing, unreadable or not modified for staleSec → the input goes stale;
// a fresh reading clears it. A file already stale at start is reported stale at once.
//
// Staleness is measured on a monotonic clock from the moment the poller last SAW the file's
// mtime change — not by comparing the mtime with the wall clock, which jumps on the Pi (no RTC)
// when NTP first syncs and once raised a false "fan service down" right after a reboot
// (bench 2026-11-16). Only the first sight of the file uses its wall-clock age.

import { readFile, stat, open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

const CHUNK = 256 * 1024; // bytes read per poll at most (a burst is read over several polls)
const MAX_LINE = 64 * 1024; // a "line" that never ends is passed on at this length

export function getField(obj, dotted) {
  let v = obj;
  for (const k of dotted.split('.')) {
    if (v === null || typeof v !== 'object' || !Object.hasOwn(v, k)) return undefined;
    v = v[k];
  }
  return v;
}

/** Read and extract the value. Throws with a short reason on any problem. */
export async function readValue(def) {
  const raw = await readFile(def.path, 'utf8');
  if (def.format === 'text') return raw.trim();
  if (def.format === 'number') {
    const n = Number(raw.trim());
    if (raw.trim() === '' || !Number.isFinite(n)) throw new Error(`not a number: '${raw.trim().slice(0, 40)}'`);
    return n;
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new Error('not valid JSON');
  }
  if (!def.field) return obj;
  const v = getField(obj, def.field);
  if (v === undefined) throw new Error(`no field '${def.field}'`);
  return v;
}

const wallClock = () => Date.now();

/**
 * @param {{def: object, input: object, logger: object, clock?: () => number, mono?: () => number}} o
 *   def = the input definition (config.inputs['file.<name>']); input = its publish handle
 */
export function createFileWatch({ def, input, logger, clock = wallClock, mono = clock === wallClock ? () => performance.now() : clock }) {
  let seeded = false;
  let last;
  let timer = null;
  let stopped = false;
  let readError = null;
  let lastMtime = null;
  let changedAt = null;
  const same = (a, b) => (typeof a === 'object' ? JSON.stringify(a) === JSON.stringify(b) : a === b);
  // format = lines: where we are in the file
  const tail = { started: false, ino: null, offset: 0, partial: '', decoder: new StringDecoder('utf8') };

  async function readLines() {
    let st;
    try {
      st = await stat(def.path);
    } catch (err) {
      if (readError !== err.message) logger.warn('file.readFailed', { input: input.id, path: def.path, message: err.message });
      readError = err.message;
      if (def.staleSec === 0 && err.code === 'ENOENT') input.stale(true, 'file missing');
      tail.started = true; // it appears later: read it from its start
      tail.ino = null;
      return;
    }
    readError = null;
    if (tail.ino === null) {
      tail.offset = tail.started ? 0 : st.size; // at engine start: only lines added from now on
      tail.started = true;
      tail.ino = st.ino;
      tail.partial = '';
      tail.decoder = new StringDecoder('utf8');
    } else if (st.ino !== tail.ino || st.size < tail.offset) { // replaced (rotated) or emptied
      logger.info('file.restarted', { input: input.id, path: def.path, reason: st.ino !== tail.ino ? 'replaced' : 'emptied' });
      tail.ino = st.ino;
      tail.offset = 0;
      tail.partial = '';
      tail.decoder = new StringDecoder('utf8');
    }
    if (st.size === tail.offset) {
      input.stale(false);
      return;
    }
    const want = Math.min(st.size - tail.offset, CHUNK);
    const buf = Buffer.alloc(want);
    let got = 0;
    try { // stat needs only the folder's permission: the file itself may still be unreadable, or gone by now
      const fh = await open(def.path, 'r');
      try {
        ({ bytesRead: got } = await fh.read(buf, 0, want, tail.offset));
      } finally {
        await fh.close();
      }
    } catch (err) {
      if (readError !== err.message) logger.warn('file.readFailed', { input: input.id, path: def.path, message: err.message });
      readError = err.message;
      input.stale(true, err.code === 'EACCES' ? 'no permission to read the file' : err.message);
      return;
    }
    if (stopped) return;
    tail.offset += got;
    const parts = (tail.partial + tail.decoder.write(buf.subarray(0, got))).split('\n');
    tail.partial = parts.pop();
    if (tail.partial.length > MAX_LINE) {
      parts.push(tail.partial);
      tail.partial = '';
    }
    for (const raw of parts) {
      const line = raw.replace(/\r$/, '');
      if (line) input.event({ value: line });
    }
  }

  async function poll() {
    if (def.staleSec > 0) {
      let why = null;
      try {
        const st = await stat(def.path);
        if (st.mtimeMs !== lastMtime) {
          const age = lastMtime === null ? Math.max(0, clock() - st.mtimeMs) : 0;
          lastMtime = st.mtimeMs;
          changedAt = mono() - age;
        }
        if (mono() - changedAt > def.staleSec * 1000) why = `not modified for over ${def.staleSec} s`;
      } catch (err) {
        why = err.code === 'ENOENT' ? 'file missing' : err.message;
      }
      if (stopped) return;
      if (why !== null) {
        input.stale(true, why);
        return;
      }
    }
    if (def.format === 'lines') return readLines();
    let v;
    try {
      v = await readValue(def);
    } catch (err) {
      if (readError !== err.message) logger.warn('file.readFailed', { input: input.id, path: def.path, message: err.message });
      readError = err.message;
      if (def.staleSec === 0 && err.code === 'ENOENT') input.stale(true, 'file missing');
      return;
    }
    if (stopped) return;
    readError = null;
    if (def.kind === 'value') {
      const n = Number(v);
      if (!Number.isFinite(n)) {
        logger.warn('file.notANumber', { input: input.id, value: String(v).slice(0, 40) });
        return;
      }
      input.update(n);
    } else if (!seeded || !same(v, last)) {
      input.event({ value: v, initial: !seeded });
    } else {
      input.stale(false); // same value, but the file is alive again
    }
    seeded = true;
    last = v;
  }

  function loop() {
    if (stopped) return;
    poll()
      .catch((err) => logger.error('file.pollFailed', { input: input.id, path: def.path, message: err.message })) // never take the engine down
      .finally(() => { if (!stopped) timer = setTimeout(loop, def.pollSec * 1000); });
  }

  return {
    start() { loop(); },
    stop() { stopped = true; clearTimeout(timer); },
    poll, // tests
  };
}
