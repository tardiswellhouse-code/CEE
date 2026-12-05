// The screen: what is on it, driven through a player transport (mpv's JSON IPC, or the simulated
// one). Pure logic, so it is tested with a fake transport (test/video.test.js).
//
//   show(file)              an image, full screen; stays until something replaces it
//   play(file, { loop })    a video; handle { done → { reason: 'ended' | 'error' | 'stopped' }, stop() }
//   blank()                 the idle picture (idleImage) or black
//
// A video leaves the screen blank when it ends or is stopped (decisions.md 2026-11-24).
//
// Transport: { send(command[]) → Promise<reply>, on('event', fn), on('down', fn) }. mpv numbers every
// file it loads (playlist_entry_id); a video's end is the end-file event carrying its number, so
// the end of a file that was replaced never ends the one after it.

import fs from 'node:fs';
import path from 'node:path';

/** A file under mediaDir: a directory → one of its files at random. Throws on a bad name. */
export function resolveMedia(mediaDir, name, random = Math.random) {
  const rel = name.replace(/\\/g, '/');
  if (rel.split('/').includes('..')) throw new Error(`'${name}' leaves the media folder`);
  const full = path.isAbsolute(rel) ? rel : path.join(mediaDir, rel);
  let st;
  try {
    st = fs.statSync(full);
  } catch {
    throw new Error(`no such file '${name}' in ${mediaDir}`);
  }
  if (!st.isDirectory()) return full;
  const files = fs.readdirSync(full).filter((f) => !f.startsWith('.')).sort();
  if (!files.length) throw new Error(`folder '${name}' is empty`);
  return path.join(full, files[Math.floor(random() * files.length)]);
}

export function createScreen({ transport, mediaDir, idleImage = '', logger, onPlayback = () => {}, random = Math.random }) {
  let current = null; // the loaded file: { name, file, video, entryId, finish }

  const send = (cmd) => transport.send(cmd).catch((err) => {
    logger.warn('video.commandFailed', { command: cmd[0], message: err.message });
    return null;
  });

  /** The loaded file is over (reason: ended | error | stopped): a waiting video step carries on. */
  function drop(reason = 'stopped', message = undefined) {
    const c = current;
    current = null;
    if (!c?.finish) return;
    const f = c.finish;
    c.finish = null;
    onPlayback({ value: reason, file: c.name });
    f(message ? { reason, message } : { reason });
  }

  transport.on('event', (ev) => {
    if (!current) return;
    if (ev.event === 'start-file' && current.entryId == null) current.entryId = ev.playlist_entry_id;
    else if (ev.event === 'end-file' && ev.playlist_entry_id != null && ev.playlist_entry_id === current.entryId) {
      const reason = ev.reason === 'eof' ? 'ended' : ev.reason === 'error' ? 'error' : 'stopped';
      if (reason === 'error') logger.error('video.fileError', { file: current.name, message: ev.file_error ?? 'unknown' });
      drop(reason, reason === 'error' ? (ev.file_error ?? 'unknown') : undefined);
    }
  });
  transport.on('down', () => drop('error', 'player stopped')); // the player went away

  /** Make a file the current one (throws, changing nothing, if it doesn't exist). */
  function take(name, video) {
    const file = resolveMedia(mediaDir, name, random);
    drop('stopped'); // a video still playing is replaced: it is over
    current = { name, file, video, entryId: null, finish: null };
    return current;
  }
  async function load(entry, loop) {
    await send(['set_property', 'loop-file', loop ? 'inf' : 'no']);
    const reply = await send(['loadfile', entry.file, 'replace']);
    const id = reply?.data?.playlist_entry_id; // mpv ≥ 0.38 says which entry; else start-file does
    if (id != null && entry.entryId == null) entry.entryId = id;
  }

  const screen = {
    async show(name) {
      let entry;
      try {
        entry = take(name, false);
      } catch (err) {
        return void logger.error('video.show', { file: name, message: err.message });
      }
      logger.debug('video.show', { file: name });
      await load(entry, false);
    },

    play(name, { loop = false } = {}) {
      let entry;
      try {
        entry = take(name, true);
      } catch (err) {
        logger.error('video.play', { file: name, message: err.message });
        return { done: Promise.resolve({ reason: 'error', message: err.message }), stop() {} };
      }
      const done = new Promise((resolve) => { entry.finish = resolve; });
      onPlayback({ value: 'started', file: name });
      logger.debug('video.play', { file: name, loop });
      load(entry, loop);
      return {
        done,
        stop() { // a stopped video leaves the screen blank
          if (current !== entry) return;
          drop('stopped');
          screen.blank();
        },
      };
    },

    async blank() {
      if (idleImage) {
        try {
          return await load(take(idleImage, false), false);
        } catch (err) {
          logger.warn('video.idleImage', { file: idleImage, message: err.message });
        }
      }
      drop('stopped');
      await send(['stop']);
    },

    /** What is on the screen now (diagnostics, tests). */
    get showing() {
      return current ? { file: current.name, video: current.video } : null;
    },
  };
  return screen;
}
