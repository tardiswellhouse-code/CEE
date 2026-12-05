// Local audio playback for the pooled audio channel (spec §7.7, §29; decisions.md D3).
//
// Real player: one `sox <file> -q -t alsa <device> [trim a =b]` per PLAY, killed on stop.
// (No live volume control by design — D3. The ALSA device / dmix setup is done in the audio
// hardware step; `device` comes from hardware.ini [audio].)
// Mock player (audio disabled): reads the WAV header and "plays" for the file's real duration,
// so effect timing can be exercised on the PC.
//
// play() never throws and its `done` promise never rejects: a missing file or a sox failure
// resolves with reason 'error' (logged), and the caller decides what that means.

import { spawn } from 'node:child_process';
import { open, readdir } from 'node:fs/promises';
import path from 'node:path';

/**
 * @param {{enabled: boolean, device: string, soundDir: string, logger: object, spawnFn?: typeof spawn}} opts
 * @returns {{ play(step: {path: string, isDir: boolean, range: {from:number,to:number}|null}, label?: object):
 *             { done: Promise<{reason: 'completed'|'stopped'|'error', file?: string}>, stop(): void } }}
 */
export function createAudioPlayer({ enabled, device, soundDir = '', headroomDb = 0, bufferBytes = null, cache = null, logger, spawnFn = spawn }) {
  const pickFile = (step) => pickSoundFile(step, soundDir, cache ? (d) => cache.list(d) : null);

  function play(step, label = {}) {
    let stopFn = null;
    let stopped = false;
    let resolveDone;
    const done = new Promise((r) => (resolveDone = r));
    const finish = (result) => {
      if (!resolveDone) return;
      const r = resolveDone;
      resolveDone = null;
      r(result);
    };

    (async () => {
      let file;
      try {
        file = await pickFile(step);
        if (stopped) return finish({ reason: 'stopped', file });
        if (enabled) {
          // -V2: warnings on (sox reports ALSA under-runs there), no progress display. --buffer: sox's
          // I/O buffer; larger rides out short stalls (decisions.md 2026-11-18: gaps in the takeoff).
          // cache (src/effects/soundCache.js, decisions.md 2026-11-19): sox reads stdin, fed the cached
          // head at once and the rest read ahead into memory, so a stalling SD card (seconds,
          // measured) neither delays the start nor breaks the sound up. A loop reads its (small,
          // page-cached) file itself: sox repeats it.
          const streamed = !!cache && !step.loop;
          const type = (path.extname(file).slice(1) || 'wav').toLowerCase();
          const args = ['-V2', ...(bufferBytes ? ['--buffer', String(bufferBytes)] : []), ...(streamed ? ['-t', type, '-'] : [file]), '-t', 'alsa', device];
          if (step.range) args.push('trim', String(step.range.from), `=${step.range.to}`);
          if (step.loop) args.push('repeat', '-'); // gapless: one sox repeats forever until stopped
          // Fixed level: the PLAY's own gain= plus the mixing headroom (decisions.md 2026-11-15).
          const gain = (step.gainDb ?? 0) + headroomDb;
          if (gain) args.push('gain', String(gain));
          const proc = spawnFn('sox', args, { stdio: [streamed ? 'pipe' : 'ignore', 'ignore', 'pipe'] });
          if (streamed && proc.stdin) {
            proc.stdin.on('error', () => {}); // sox stopped early (stop(), an error): its exit reports it
            cache.feed(file, proc.stdin, () => stopped);
          }
          let stderr = '';
          proc.stderr?.on('data', (d) => {
            stderr += d;
            for (const line of String(d).split(/[\r\n]+/)) {
              // An under-run means the sound actually broke up: always worth a warning.
              if (/under-?run|xrun/i.test(line)) logger.warn('audio.underrun', { ...label, file, detail: line.trim().slice(0, 160) });
            }
          });
          proc.on('error', (err) => {
            logger.error('audio.error', { ...label, file, err });
            finish({ reason: 'error', file });
          });
          proc.on('exit', (code, signal) => {
            if (stopped) return finish({ reason: 'stopped', file });
            if (code === 0) return finish({ reason: 'completed', file });
            logger.error('audio.error', { ...label, file, code, signal, stderr: stderr.trim().slice(0, 300) });
            finish({ reason: 'error', file });
          });
          stopFn = () => proc.kill('SIGTERM');
        } else {
          const total = await wavDurationSec(file);
          const from = step.range ? Math.min(step.range.from, total) : 0;
          const to = step.range ? Math.min(step.range.to, total) : total;
          // loop: never completes by itself (like the real player), only stop() ends it.
          const timer = step.loop ? null : setTimeout(() => finish({ reason: 'completed', file }), Math.max(0, to - from) * 1000);
          stopFn = () => {
            clearTimeout(timer);
            finish({ reason: 'stopped', file });
          };
        }
        logger.debug('audio.play', { ...label, file, mock: !enabled });
        if (stopped) stopFn();
      } catch (err) {
        logger.warn('audio.error', { ...label, file: file ?? step.path, message: err.message });
        finish({ reason: 'error', file });
      }
    })();

    return {
      done,
      stop() {
        stopped = true;
        stopFn?.();
      },
    };
  }

  return { play };
}

// Text to speech (src/effects/tts.js): set by the tts plugin; PLAY "text" steps render through it.
let speech = null;
export function setSpeech(s) {
  speech = s;
}

/**
 * The file a PLAY step means: its path (relative to soundDir), a random .wav in a directory, or speech.
 * listFn(dir) → the cached .wav files in dir (no read of the card), or null: the directory is listed.
 */
export async function pickSoundFile(step, soundDir = '', listFn = null) {
  if (step.say !== undefined && step.say !== null) {
    if (!speech) throw new Error('text to speech is off ([plugin.tts] is not enabled)');
    return speech.render(step.say, step.voice);
  }
  const p = path.isAbsolute(step.path) || step.path.startsWith('/') ? step.path : path.join(soundDir, step.path);
  if (!step.isDir) return p;
  const cached = listFn?.(p);
  if (cached) return cached[Math.floor(Math.random() * cached.length)];
  const wavs = (await readdir(p)).filter((f) => /\.wav$/i.test(f));
  if (!wavs.length) throw new Error(`no .wav files in ${p}`);
  return path.join(p, wavs[Math.floor(Math.random() * wavs.length)]);
}

/** Duration of a PCM WAV file from its RIFF header (fmt byte rate, data chunk size). */
export async function wavDurationSec(file) {
  const fh = await open(file, 'r');
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(4096), 0, 4096, 0);
    const b = buffer.subarray(0, bytesRead);
    if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error(`not a WAV file: ${file}`);
    }
    let byteRate = null;
    for (let off = 12; off + 8 <= b.length;) {
      const id = b.toString('ascii', off, off + 4);
      const size = b.readUInt32LE(off + 4);
      if (id === 'fmt ') byteRate = b.readUInt32LE(off + 8 + 8);
      if (id === 'data') {
        if (!byteRate) throw new Error(`WAV data before fmt chunk: ${file}`);
        return size / byteRate;
      }
      off += 8 + size + (size % 2);
    }
    throw new Error(`no data chunk in the first 4 KB: ${file}`);
  } finally {
    await fh.close();
  }
}
