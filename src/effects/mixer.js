// Mixer set-up at engine start, per sound output (decisions.md 2026-11-24; was WM8960-only, D3).
// A row's mixer setting lists amixer controls: "Playback Volume=255; Headphone Playback Volume=115".
// Codecs can boot with outputs muted and alsactl state can be lost (once a false "dead amp"
// diagnosis on the WM8960), so the engine sets what it depends on, every start. Any failure is an
// error: running with an unknown amp level is worse than not starting.

import { spawn as nodeSpawn } from 'node:child_process';

/** "a=1; b=on" → [['a', '1'], ['b', 'on']] (empty → []). */
export function parseMixer(text) {
  return String(text ?? '').split(';').map((x) => x.trim()).filter(Boolean).map((x) => {
    const i = x.lastIndexOf('=');
    return [x.slice(0, i).trim(), x.slice(i + 1).trim()];
  });
}

/** What is wrong with a mixer setting (for the config check). */
export function mixerProblems(text) {
  return String(text ?? '').split(';').map((x) => x.trim()).filter(Boolean)
    .filter((x) => { const i = x.lastIndexOf('='); return i <= 0 || !x.slice(i + 1).trim(); })
    .map((x) => `'${x}' is not control=value`);
}

/** The WM8960 HAT's settings as they were before 2026-11-24 (the migration writes these). */
export function wm8960Mixer({ playbackVolume = 255, headphoneVolume = 115 } = {}) {
  return `Left Output Mixer PCM Playback Switch=on; Right Output Mixer PCM Playback Switch=on; Playback Volume=${playbackVolume}; Headphone Playback Volume=${headphoneVolume}; Speaker Playback Volume=0`;
}

function amixer(spawnFn, args) {
  return new Promise((resolve, reject) => {
    const p = spawnFn('amixer', args);
    let err = '';
    p.stderr?.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`amixer ${args.join(' ')} failed (${code}): ${err.trim()}`))));
  });
}

/** Apply a row's mixer settings to its card, in order. */
export async function applyMixer({ card, mixer, channel, logger, spawnFn = nodeSpawn }) {
  const controls = parseMixer(mixer);
  for (const [control, value] of controls) {
    await amixer(spawnFn, ['-c', card, '-q', 'cset', `name=${control}`, value]);
  }
  if (controls.length) logger.info('audio.mixer', { channel, card, controls: controls.length });
}

// ------------------------------------------------------------------ reading a card's controls (the editor)
// decisions.md 2026-12-04: the config page's mixer editor lists what the card itself reports
// (`amixer -c <card> contents`): every control's type, range, dB scale, choices and current value.

/** Output (playback), input (capture) or other, from the control's name (ALSA naming conventions;
 *  codec drivers often do not declare a direction, so the name is the better guide). */
export function controlDirection(name) {
  if (/Capture|ADC|Mic|ALC|Noise Gate|[LR]INPUT\d|Input|Bypass/i.test(name)) return 'in';
  if (/Playback|Headphone|Speaker|DAC|Output|PCM|3D|Mono|Master/i.test(name)) return 'out';
  return 'other';
}

/** `amixer contents` → [{ name, type, count, min, max, items, values, dbMin, dbStep, direction, output }].
 *  output: the output's name for a per-output volume ("Headphone" for 'Headphone Playback Volume'). */
export function parseMixerContents(text) {
  const out = [];
  let cur = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const head = /^numid=(\d+),iface=(\w+),name='(.*)'\s*$/.exec(line);
    if (head) {
      cur = { iface: head[2], name: head[3], type: null, count: 1, min: null, max: null, items: [], values: [], dbMin: null, dbStep: null, mute: false };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    const t = /^\s*; type=(\w+),access=[^,]*,values=(\d+)(?:,min=(-?\d+),max=(-?\d+))?/.exec(line);
    if (t) {
      cur.type = t[1];
      cur.count = Number(t[2]);
      if (t[3] !== undefined) [cur.min, cur.max] = [Number(t[3]), Number(t[4])];
      continue;
    }
    const item = /^\s*; Item #\d+ '(.*)'\s*$/.exec(line);
    if (item) { cur.items.push(item[1]); continue; }
    const v = /^\s*: values=(.*)$/.exec(line);
    if (v) { cur.values = v[1].split(','); continue; }
    const db = /dBscale-min=(-?[\d.]+)dB,step=(-?[\d.]+)dB(?:,mute=(\d))?/.exec(line);
    if (db) [cur.dbMin, cur.dbStep, cur.mute] = [Number(db[1]), Number(db[2]), db[3] === '1']; // mute: the bottom is silence
  }
  return out.filter((c) => c.iface === 'MIXER' && c.type).map(({ iface, ...c }) => {
    const direction = controlDirection(c.name);
    const vol = /^(\S.*) Playback Volume$/.exec(c.name);
    return { ...c, direction, output: vol && c.type === 'INTEGER' && direction === 'out' ? vol[1] : null };
  });
}

/** The controls of one card (its ALSA name), or { error }. */
export function readMixer(card, { execFn } = {}) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(card ?? ''))) return Promise.resolve({ error: `not a card name: '${card}'` });
  return new Promise((resolve) => {
    const run = execFn ?? ((cmd, args, cb) => import('node:child_process').then((cp) => cp.execFile(cmd, args, { timeout: 5000 }, cb)));
    run('amixer', ['-c', card, 'contents'], (err, stdout) => {
      if (err) return resolve({ error: `amixer could not read card '${card}': ${String(err.message).split('\n')[0]}` });
      resolve({ card, controls: parseMixerContents(stdout) });
    });
  });
}
