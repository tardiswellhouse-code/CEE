// Video screen plugin (src/plugins/video; decisions.md 2026-11-24).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseScript } from '../src/core/scriptParser.js';
import { registerBuiltinSteps } from '../src/plugins/steps.js';
import { createScreen, resolveMedia } from '../src/plugins/video/screen.js';
import { mpvArgs, createIpcCodec, HDMI_AUDIO } from '../src/plugins/video/mpv.js';
import { plugin } from '../src/plugins/video/index.js';
import { loadConfig } from '../src/core/configLoader.js';
import { startEngine } from '../src/engine.js';
import { createLogger } from '../src/lib/logger.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entries = [];
const logger = createLogger({ level: 'DEBUG', stream: { write: (s) => entries.push(JSON.parse(s)) } });
const tick = () => new Promise((r) => setImmediate(r));
let media;

before(async () => {
  media = await mkdtemp(path.join(tmpdir(), 'tardis-media-'));
  await mkdir(path.join(media, 'loops'));
  for (const f of ['logo.png', 'idle.png', 'intro.mp4', 'loops/a.mp4', 'loops/b.mp4']) await writeFile(path.join(media, f), '');
});
after(() => rm(media, { recursive: true, force: true }));

test('steps: SHOW, PLAY_VIDEO [loop], BLANK, DISPLAY ON|OFF on a screen channel only', () => {
  registerBuiltinSteps();
  const ok = parseScript('SHOW logo.png ; PLAY_VIDEO "my clip.mp4" loop ; BLANK ; DISPLAY off ; WAIT FOR 1 ; CUE shown', 'screen');
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.steps.slice(0, 4).map((s) => [s.kind, s.file, s.loop, s.on]),
    [['videoShow', 'logo.png', undefined, undefined], ['videoPlay', 'my clip.mp4', true, undefined], ['videoBlank', undefined, undefined, undefined], ['videoDisplay', undefined, undefined, false]]);
  assert.equal(parseScript('PLAY_VIDEO intro.mp4', 'screen').steps[0].loop, false);
  for (const bad of ['SHOW', 'PLAY_VIDEO a.mp4 twice', 'BLANK now', 'DISPLAY dim']) assert.equal(parseScript(bad, 'screen').errors.length, 1, bad);
  assert.equal(parseScript('SHOW logo.png', 'pwm').errors.length, 1); // not a light's step
});

/** A fake mpv: records commands, numbers files like mpv, sends events on demand. */
function fakeMpv() {
  const ev = new EventEmitter();
  const sent = [];
  let id = 0;
  return {
    sent, emit: (e) => ev.emit('event', e), down: () => ev.emit('down'),
    get lastId() { return id; },
    on: (n, fn) => ev.on(n, fn),
    async send(cmd) {
      sent.push(cmd);
      if (cmd[0] === 'loadfile') return { error: 'success', data: { playlist_entry_id: ++id } };
      return { error: 'success' };
    },
  };
}

test('screen: an image is loaded and stays; a video ends on its own end-file; a replaced file never ends the next', async () => {
  const mpv = fakeMpv();
  const playback = [];
  const s = createScreen({ transport: mpv, mediaDir: media, logger, onPlayback: (e) => playback.push(e) });
  await s.show('logo.png');
  assert.deepEqual(mpv.sent, [['set_property', 'loop-file', 'no'], ['loadfile', path.join(media, 'logo.png'), 'replace']]);
  assert.deepEqual(s.showing, { file: 'logo.png', video: false });

  const h = s.play('intro.mp4');
  await tick();
  const introId = mpv.lastId;
  mpv.emit({ event: 'end-file', reason: 'stop', playlist_entry_id: introId - 1 }); // the logo's end: not ours
  let done = null;
  h.done.then((r) => { done = r; });
  await tick();
  assert.equal(done, null);
  mpv.emit({ event: 'end-file', reason: 'eof', playlist_entry_id: introId });
  await tick();
  assert.deepEqual(done, { reason: 'ended' });
  assert.equal(s.showing, null);
  assert.deepEqual(playback.map((p) => p.value), ['started', 'ended']);
});

test('screen: loop; stop() blanks (idle image or black); a missing file and a dead player are errors', async () => {
  let mpv = fakeMpv();
  let s = createScreen({ transport: mpv, mediaDir: media, logger });
  const h = s.play('loops', { loop: true, random: () => 0 });
  await tick();
  assert.deepEqual(mpv.sent[0], ['set_property', 'loop-file', 'inf']);
  assert.match(mpv.sent[1][1], /loops[\\/][ab]\.mp4$/); // a folder: one of its files
  h.stop();
  assert.deepEqual(await h.done, { reason: 'stopped' });
  await tick();
  assert.deepEqual(mpv.sent.at(-1), ['stop']);

  mpv = fakeMpv();
  s = createScreen({ transport: mpv, mediaDir: media, idleImage: 'idle.png', logger });
  const h2 = s.play('intro.mp4');
  await tick();
  h2.stop();
  await tick();
  assert.deepEqual(mpv.sent.at(-1), ['loadfile', path.join(media, 'idle.png'), 'replace']);
  assert.deepEqual(s.showing, { file: 'idle.png', video: false });

  assert.deepEqual(await s.play('nope.mp4').done, { reason: 'error', message: `no such file 'nope.mp4' in ${media}` });
  assert.deepEqual(s.showing, { file: 'idle.png', video: false }); // unchanged
  const h3 = s.play('intro.mp4');
  mpv.down();
  assert.deepEqual(await h3.done, { reason: 'error', message: 'player stopped' });
  assert.throws(() => resolveMedia(media, '../etc/passwd'), /leaves the media folder/);
});

test('mpv: command line per audio setting; IPC lines split into replies and events', () => {
  const a = (audio) => mpvArgs({ socket: '/tmp/s', audio, alsaDevice: 'dmix:CARD=x,DEV=0', extraArgs: '--vo=drm' });
  assert.ok(a('').includes('--aid=no'));
  assert.ok(a('hdmi').includes(`--audio-device=${HDMI_AUDIO}`));
  assert.ok(a('alsa').includes('--audio-device=alsa/dmix:CARD=x,DEV=0'));
  assert.equal(a('').at(-1), '--vo=drm'); // extra options last: they win
  assert.ok(a('').includes('--input-ipc-server=/tmp/s'));
  const replies = [];
  const events = [];
  const feed = createIpcCodec((r) => replies.push(r), (e) => events.push(e));
  feed('{"request_id":1,"error":"success"}\n{"event":"end-f');
  feed('ile","reason":"eof","playlist_entry_id":3}\nnot json\n');
  assert.deepEqual(replies, [{ request_id: 1, error: 'success' }]);
  assert.deepEqual(events, [{ event: 'end-file', reason: 'eof', playlist_entry_id: 3 }]);
});

test('manifest: one screen channel; its inputs', () => {
  const p = plugin.provides({ channel: 'tv', connector: 'HDMI-A-1' });
  assert.deepEqual(p.channels.map((c) => [c.name, c.kind]), [['tv', 'screen']]);
  assert.deepEqual(p.inputs.map((i) => i.name), ['connected', 'playback']);
});

/** The example config with the video plugin on and a list driving the screen. */
async function videoConfig(script, terminate) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tardis-video-'));
  const ex = path.join(root, 'config', 'examples');
  const plugins = (await readFile(path.join(ex, 'plugins.ini'), 'utf8'))
    .replace(/\[plugin\.video\]\r?\nenabled = false[^\n]*/, `[plugin.video]\nenabled = true\nmediaDir = ${media.replace(/\\/g, '/')}`);
  assert.match(plugins, /enabled = true\nmediaDir/);
  await writeFile(path.join(dir, 'plugins.ini'), plugins);
  await writeFile(path.join(dir, 'mappings.ini'), `${await readFile(path.join(ex, 'mappings.ini'), 'utf8')}
[cause.tv.go]
type = virtual
[mapping.tv.go]
cause      = tv.go
effectList = tv
[effectlist.tv]
priority = 50
[subeffect]
channel   = screen
script    = ${script}
terminate = ${terminate}
[end.effectlist.tv]
`);
  return dir;
}

test('loader: the screen channel exists only with the plugin on; a screen step elsewhere is an error', async () => {
  const dir = await videoConfig('SHOW logo.png ; WAIT FOR 1', 'UNTIL channel.self | OFF');
  const c = await loadConfig(dir, { secretsFile: null });
  assert.equal(c.channels.screen.kind, 'screen');
  assert.equal(c.plugins.video.mediaDir, media.replace(/\\/g, '/'));
  const bad = await videoConfig('PLAY_VIDEO intro.mp4 ; 1 FOR 2', 'UNTIL channel.self');
  const err = await loadConfig(bad, { secretsFile: null }).then(() => null, (e) => e);
  assert.equal(err?.errors.length, 1, JSON.stringify(err?.errors));
  assert.match(err.errors[0].message, /screen/);
  const off = await loadConfig(path.join(root, 'config', 'examples'), { secretsFile: null });
  assert.equal(off.channels.screen, undefined); // plugin off: no screen channel
  await rm(dir, { recursive: true, force: true });
  await rm(bad, { recursive: true, force: true });
});

test('engine (simulated): SHOW then a looped video; cancelling stops it and | OFF blanks the screen', async () => {
  const dir = await videoConfig('SHOW logo.png ; WAIT FOR 0.1 ; PLAY_VIDEO intro.mp4 loop', 'UNTIL CANCELLED | OFF');
  const seen = [];
  const log = createLogger({ level: 'DEBUG', stream: { write: (s) => seen.push(JSON.parse(s)) } });
  const engine = await startEngine({ configDir: dir, secretsFile: null, logger: log });
  try {
    engine.causeManager.emit('tv.go', { source: 'test' });
    await new Promise((r) => setTimeout(r, 400));
    const sim = () => seen.filter((e) => e.event === 'video.simulated').map((e) => `${e.action}${e.file ? ` ${path.basename(e.file)}` : ''}${e.loop ? ' loop' : ''}`);
    assert.deepEqual(sim(), ['show logo.png', 'play intro.mp4 loop']);
    assert.equal(engine.rm.effectList('tv').state, 'active');
    assert.equal(engine.inputs.snapshot().find((i) => i.id === 'video.connected').value, 1);
    engine.rm.cancelEffectList('tv');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(sim().at(-1), 'blank');
    assert.equal(engine.rm.effectList('tv').state, 'inactive');
    const pb = engine.inputs.snapshot().find((i) => i.id === 'video.playback');
    assert.equal(pb.value?.value ?? pb.value, 'stopped');
  } finally {
    await engine.stop('test');
    await rm(dir, { recursive: true, force: true });
  }
});

test('engine (simulated): an image holds after its script; | OFF blanks it at the end, without OFF it stays', async () => {
  for (const [terminate, want] of [['UNTIL CANCELLED | OFF', ['show logo.png', 'blank']], ['UNTIL CANCELLED | RELEASE 0', ['show logo.png']]]) {
    const dir = await videoConfig('SHOW logo.png', terminate);
    const seen = [];
    const log = createLogger({ level: 'DEBUG', stream: { write: (s) => seen.push(JSON.parse(s)) } });
    const engine = await startEngine({ configDir: dir, secretsFile: null, logger: log });
    try {
      engine.causeManager.emit('tv.go', { source: 'test' });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(engine.rm.effectList('tv').state, 'active', terminate); // UNTIL CANCELLED holds the screen
      engine.rm.cancelEffectList('tv');
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(seen.filter((e) => e.event === 'video.simulated').map((e) => `${e.action}${e.file ? ` ${path.basename(e.file)}` : ''}`), want, terminate);
    } finally {
      await engine.stop('test');
      await rm(dir, { recursive: true, force: true });
    }
  }
});
