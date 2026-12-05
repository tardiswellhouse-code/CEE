// Text to speech (decisions.md 2026-11-18): PLAY "text" [voice=<name>] renders the text with a
// voice from [plugin.tts] into a WAV and plays that like any sound — on the speaker or into a call.
//
// Voices: voice.<name>.engine =
//   espeak-ng   `espeak-ng -v <voice> -s <speed> -p <pitch> -w <out> --stdin` (the standard install;
//               formant synthesis: light, instant, suitably 1980s)
//   piper       `<program> --model <voice> --output_file <out>` (neural; voice = the .onnx model)
//   command     any program: \`command\` with {out} / {voice} filled in; the text on its stdin
// The text always goes on stdin, never on a command line (no quoting / injection issues).
//
// Cache: <stateDir>/tts/<sha256 of engine, settings and text>.wav, written temp + rename, so a
// phrase is rendered once; the same phrase asked for twice at once renders once. Fixed phrases are
// rendered at start (prerender); text with placeholders is filled in when it plays, then rendered.
// Simulated (no hardware): a silent WAV of about the spoken length, so timing still works.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, stat, rename, unlink, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const BUILTIN_VOICE = { engine: 'espeak-ng', program: '', voice: 'en-gb', speed: 160, pitch: 50, command: '' };
const DEFAULT_PROGRAM = { 'espeak-ng': 'espeak-ng', piper: 'piper' };

/** The argv for a voice (text goes on stdin). */
export function voiceArgs(v, out) {
  const fill = (s) => s.replaceAll('{out}', out).replaceAll('{voice}', v.voice ?? '');
  switch (v.engine) {
    case 'espeak-ng':
      return [v.program || DEFAULT_PROGRAM['espeak-ng'], ['-v', v.voice || 'en-gb', '-s', String(v.speed ?? 160), '-p', String(v.pitch ?? 50), '-w', out, '--stdin']];
    case 'piper':
      return [v.program || DEFAULT_PROGRAM.piper, ['--model', v.voice, '--output_file', out]];
    case 'command': {
      const parts = String(v.command).trim().split(/\s+/).map(fill);
      return [parts[0], parts.slice(1)];
    }
    default:
      throw new Error(`unknown speech engine '${v.engine}'`);
  }
}

/** A silent mono 8 kHz PCM WAV of `sec` seconds (simulated speech). */
export function silentWav(sec) {
  const n = Math.max(1, Math.round(sec * 8000));
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0, 'ascii');
  b.writeUInt32LE(36 + n * 2, 4);
  b.write('WAVEfmt ', 8, 'ascii');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); // PCM
  b.writeUInt16LE(1, 22); // mono
  b.writeUInt32LE(8000, 24);
  b.writeUInt32LE(16000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36, 'ascii');
  b.writeUInt32LE(n * 2, 40);
  return b;
}

/**
 * @param {object} o
 * @param {object} o.config      [plugin.tts] values: { defaultVoice, voice: [{ key, engine, … }], timeoutSec, maxCacheFiles }
 * @param {string|null} o.cacheDir
 * @param {boolean} [o.simulate]
 */
export function createSpeech({ config, cacheDir, simulate = false, logger, spawnFn = spawn }) {
  const voices = new Map((config.voice ?? []).map((v) => [v.key, v]));
  const pending = new Map(); // cache file → Promise<file>
  const timeoutMs = (config.timeoutSec ?? 30) * 1000;

  const voiceOf = (name) => {
    const n = name || config.defaultVoice;
    if (voices.has(n)) return voices.get(n);
    if (!voices.size) return BUILTIN_VOICE; // no rows: espeak-ng, British English
    throw new Error(`no voice '${n}' in [plugin.tts] (voices: ${[...voices.keys()].join(', ')})`);
  };

  const fileFor = (v, text) => {
    const { key, line, ...settings } = v;
    const h = createHash('sha256').update(JSON.stringify({ ...settings, text, simulate })).digest('hex').slice(0, 32);
    return path.join(cacheDir, `${h}.wav`);
  };

  async function produce(v, text, file) {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp.wav`;
    if (simulate) {
      await writeFile(tmp, silentWav(Math.min(30, 0.6 + text.split(/\s+/).length * 0.35)));
    } else {
      const [cmd, args] = voiceArgs(v, tmp);
      await new Promise((resolve, reject) => {
        const p = spawnFn(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'] });
        let err = '';
        const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
        p.stderr?.on('data', (d) => (err += d));
        p.on('error', (e) => { clearTimeout(timer); reject(new Error(`${cmd}: ${e.code === 'ENOENT' ? 'not installed' : e.message}`)); });
        p.on('close', (code, signal) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(`${cmd} ${signal ? `killed (${signal}; over ${timeoutMs / 1000} s?)` : `exit ${code}`}: ${err.trim().slice(0, 200)}`));
        });
        p.stdin.on('error', () => {}); // a failing engine closing stdin early is reported by 'close'
        p.stdin.end(`${text}\n`);
      });
    }
    await rename(tmp, file).catch(async (e) => { await unlink(tmp).catch(() => {}); throw e; });
  }

  /** The WAV for this text in this voice (rendered once, then from the cache). */
  async function render(text, voiceName) {
    const clean = String(text).trim();
    if (!clean) throw new Error('nothing to say');
    if (!cacheDir) throw new Error('no state directory for the speech cache');
    const v = voiceOf(voiceName);
    const file = fileFor(v, clean);
    if (pending.has(file)) return pending.get(file);
    const job = (async () => {
      try {
        await stat(file);
        return file; // cached
      } catch { /* not yet */ }
      await mkdir(cacheDir, { recursive: true });
      const t0 = Date.now();
      await produce(v, clean, file);
      logger?.info('tts.rendered', { voice: voiceName || config.defaultVoice, engine: v.engine, chars: clean.length, ms: Date.now() - t0 });
      return file;
    })().finally(() => pending.delete(file));
    pending.set(file, job);
    return job;
  }

  /** Render fixed phrases ahead of time, one after another (start-up; failures only logged). */
  async function prerender(items) {
    let done = 0;
    for (const { text, voice } of items) {
      try {
        await render(text, voice);
        done++;
      } catch (err) {
        logger?.warn('tts.prerenderFailed', { voice, text: text.slice(0, 60), message: err.message });
      }
    }
    if (items.length) logger?.info('tts.prerendered', { phrases: done, of: items.length });
  }

  /** Keep at most maxCacheFiles (oldest dropped) — phrases with live values add up. */
  async function prune() {
    const max = config.maxCacheFiles ?? 1000;
    if (!cacheDir) return;
    let names;
    try {
      names = (await readdir(cacheDir)).filter((n) => n.endsWith('.wav'));
    } catch {
      return;
    }
    if (names.length <= max) return;
    const withTime = await Promise.all(names.map(async (n) => ({ n, t: (await stat(path.join(cacheDir, n)).catch(() => ({ mtimeMs: 0 }))).mtimeMs })));
    withTime.sort((a, b) => a.t - b.t);
    for (const { n } of withTime.slice(0, names.length - max)) await unlink(path.join(cacheDir, n)).catch(() => {});
  }

  return { render, prerender, prune };
}

/** Fixed spoken phrases in the config (no placeholders): PLAY "…" steps and IVR "…" sounds. */
export function fixedPhrases(config) {
  const out = [];
  for (const list of Object.values(config.effectLists ?? {})) {
    for (const sub of list.subeffects ?? []) {
      for (const s of sub.steps ?? []) if (s.say && !s.say.includes('{')) out.push({ text: s.say, voice: s.voice ?? null });
    }
  }
  for (const m of Object.values(config.ivrs ?? {})) {
    const fields = [m.prompt, m.invalid, m.failTarget, ...(m.key ?? []).filter((k) => k.do === 'play' || k.do === 'hangup').map((k) => k.target)];
    for (const f of fields) {
      const t = spokenText(f);
      if (t && !t.includes('{')) out.push({ text: t, voice: null });
    }
  }
  const seen = new Set();
  return out.filter((p) => { const k = `${p.voice}|${p.text}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** "text in quotes" → the text (an IVR sound written as speech), else null. */
export function spokenText(s) {
  const m = /^\s*"(.*)"\s*$/s.exec(s ?? '');
  return m ? m[1] : null;
}
