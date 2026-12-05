// Config 3 → 4 (decisions.md 2026-11-24): [plugin.alsa]'s single output becomes the row sound.audio.*,
// so the channel keeps its name (audio) and no script changes. device / card / channels / maxStreams /
// mixHeadroomDb / soxBufferBytes move onto the row; the WM8960 mixer the engine used to set by itself
// (playbackVolume / headphoneVolume) becomes the row's mixer setting, written out in full. enabled and
// cacheSeconds stay. Comments on moved keys move with them; other lines are kept.

import { wm8960Mixer } from '../src/effects/mixer.js';

const MOVED = ['device', 'card', 'channels', 'maxStreams', 'mixHeadroomDb', 'soxBufferBytes'];
const OLD_DEFAULTS = { device: 'dmix:CARD=wm8960soundcard,DEV=0', card: 'wm8960soundcard' };

export function alsaRows(text) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const head = lines.findIndex((l) => /^\s*\[plugin\.alsa\]\s*(#.*)?$/i.test(l));
  if (head < 0) return text; // no section: the plugin is off by default, nothing to move
  let end = head + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
  const body = lines.slice(head + 1, end);
  const kv = (l) => /^\s*([A-Za-z]+)\s*=\s*(.*?)\s*$/.exec(l);
  const split = (v) => { const i = v.search(/\s#/); return i < 0 ? [v.trim(), ''] : [v.slice(0, i).trim(), v.slice(i).trim()]; };
  const got = {};
  for (const l of body) {
    const m = kv(l);
    if (m) got[m[1]] = split(m[2]);
  }
  if (got.sound || body.some((l) => /^\s*sound\./i.test(l))) return text; // already rows
  const val = (k) => got[k]?.[0] ?? OLD_DEFAULTS[k];
  const rows = [];
  const add = (k, v, c) => { if (v !== undefined && v !== '') rows.push([`sound.audio.${k}`, v, c]); };
  for (const k of ['device', 'card']) add(k, val(k), got[k]?.[1]);
  add('mixer', wm8960Mixer({ playbackVolume: got.playbackVolume?.[0] ?? 255, headphoneVolume: got.headphoneVolume?.[0] ?? 115 }),
    '# the WM8960 HAT (was playbackVolume / headphoneVolume)');
  for (const k of ['channels', 'maxStreams', 'mixHeadroomDb', 'soxBufferBytes']) if (got[k]) add(k, got[k][0], got[k][1]);
  const width = Math.max(...rows.map(([k]) => k.length));
  const block = rows.map(([k, v, c]) => `${k.padEnd(width)} = ${v}${c ? `   ${c}` : ''}`);
  const gone = new Set([...MOVED, 'playbackVolume', 'headphoneVolume']);
  const kept = body.filter((l) => !(kv(l) && gone.has(kv(l)[1])));
  // the rows go after the kept settings, before the blank lines that end the section
  let tail = kept.length;
  while (tail > 0 && !kept[tail - 1].trim()) tail--;
  const out = [...lines.slice(0, head + 1), ...kept.slice(0, tail), ...block, ...kept.slice(tail), ...lines.slice(end)];
  return out.join(nl);
}
