// Sound output mixer settings (src/effects/mixer.js; decisions.md 2026-11-24): any card's amixer controls,
// listed per sound.<name> row, set in order at start; a failure is an error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { applyMixer, parseMixer, mixerProblems, wm8960Mixer } from '../src/effects/mixer.js';
import { alsaRows } from '../scripts/migrate-alsa-rows.mjs';
import { createLogger } from '../src/lib/logger.js';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });

/** A fake spawn: records amixer calls; exits with `code`. */
function fakeSpawn(code = 0) {
  const calls = [];
  return { calls, spawnFn: (cmd, args) => {
    calls.push([cmd, ...args]);
    const p = new EventEmitter();
    p.stderr = new EventEmitter();
    setImmediate(() => { if (code) p.stderr.emit('data', 'no such control'); p.emit('close', code); });
    return p;
  } };
}

test('mixer setting: "control=value; …" in order; problems reported', () => {
  assert.deepEqual(parseMixer('Playback Volume=255; Headphone Playback Volume = 115 ;'), [['Playback Volume', '255'], ['Headphone Playback Volume', '115']]);
  assert.deepEqual(parseMixer(''), []);
  assert.deepEqual(mixerProblems('A=1; nonsense; B='), ["'nonsense' is not control=value", "'B=' is not control=value"]);
  assert.deepEqual(parseMixer(wm8960Mixer({ playbackVolume: 255, headphoneVolume: 109 })).map((c) => c[0]),
    ['Left Output Mixer PCM Playback Switch', 'Right Output Mixer PCM Playback Switch', 'Playback Volume', 'Headphone Playback Volume', 'Speaker Playback Volume']);
});

test('applyMixer: each control on the row\'s card; none for an empty setting; a failing control rejects', async () => {
  const f = fakeSpawn();
  await applyMixer({ card: 'vc4hdmi', mixer: 'PCM Playback Volume=0', channel: 'hdmi', logger, spawnFn: f.spawnFn });
  assert.deepEqual(f.calls, [['amixer', '-c', 'vc4hdmi', '-q', 'cset', 'name=PCM Playback Volume', '0']]);
  const none = fakeSpawn();
  await applyMixer({ card: '', mixer: '', channel: 'usb', logger, spawnFn: none.spawnFn });
  assert.deepEqual(none.calls, []);
  await assert.rejects(applyMixer({ card: 'x', mixer: 'Nope=1', channel: 'a', logger, spawnFn: fakeSpawn(1).spawnFn }), /amixer .* failed \(1\): no such control/);
});

test('config 3 → 4: [plugin.alsa] becomes the row sound.audio with the WM8960 mixer it used to get', () => {
  const v3 = '[engine]\nsimulate = false\n\n[plugin.alsa]\nenabled         = true\ndevice          = dmix:CARD=wm8960soundcard,DEV=0   # dmix by card name\ncard            = wm8960soundcard\nplaybackVolume  = 255\nheadphoneVolume = 109   # the master cap\nmaxStreams      = 3\ncacheSeconds    = 8\n\n[plugin.web]\nenabled = true\n';
  const v4 = alsaRows(v3);
  assert.match(v4, /\[plugin\.alsa\]\nenabled {9}= true\ncacheSeconds {4}= 8\nsound\.audio\.device +=  ?dmix:CARD=wm8960soundcard,DEV=0   # dmix by card name\n/);
  assert.match(v4, /sound\.audio\.mixer +=  ?Left Output Mixer PCM Playback Switch=on; .*Headphone Playback Volume=109; Speaker Playback Volume=0/);
  assert.match(v4, /sound\.audio\.maxStreams +=  ?3\n\n\[plugin\.web\]/);
  assert.doesNotMatch(v4, /^(device|card|playbackVolume|headphoneVolume|maxStreams) /m);
  assert.equal(alsaRows(v4), v4); // already rows: unchanged
  assert.equal(alsaRows('[engine]\nsimulate = true\n'), '[engine]\nsimulate = true\n'); // no section: nothing
});
