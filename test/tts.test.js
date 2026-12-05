// Text to speech (src/effects/tts.js, decisions.md 2026-11-18): engines, cache, PLAY "text",
// {input.*} placeholders, config checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, writeFile, readdir, readFile, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSpeech, voiceArgs, fixedPhrases, spokenText, BUILTIN_VOICE } from '../src/effects/tts.js';
import { wavDurationSec, pickSoundFile, setSpeech } from '../src/effects/audio.js';
import { parseScript } from '../src/core/scriptParser.js';
import { registerBuiltinSteps } from '../src/plugins/steps.js';
import { createLogger } from '../src/lib/logger.js';

registerBuiltinSteps();
const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });

/** A fake engine: writes a small WAV where it was told to, records argv and stdin. */
function fakeSpawn({ fail = null } = {}) {
  const calls = [];
  const spawnFn = (cmd, args) => {
    const p = new EventEmitter();
    let stdin = '';
    p.stdin = { on() {}, end: (t) => { stdin += t; } };
    p.stderr = new EventEmitter();
    p.kill = () => {};
    calls.push({ cmd, args, stdin: () => stdin });
    setImmediate(async () => {
      if (fail === 'enoent') return p.emit('error', Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' }));
      if (fail) { p.stderr.emit('data', 'bad voice'); return p.emit('close', 1, null); }
      const out = args.includes('-w') ? args[args.indexOf('-w') + 1] : args.includes('--output_file') ? args[args.indexOf('--output_file') + 1] : args.find((a) => a.endsWith('.tmp.wav'));
      const { silentWav } = await import('../src/effects/tts.js');
      await writeFile(out, silentWav(1));
      p.emit('close', 0, null);
    });
    return p;
  };
  return { spawnFn, calls };
}

test('engines: espeak-ng / piper / command argv; the text never on the command line', () => {
  assert.deepEqual(voiceArgs(BUILTIN_VOICE, '/c/x.wav'), ['espeak-ng', ['-v', 'en-gb', '-s', '160', '-p', '50', '-w', '/c/x.wav', '--stdin']]);
  assert.deepEqual(voiceArgs({ engine: 'piper', program: '/opt/piper/piper', voice: '/m/en_GB-alan-low.onnx' }, '/c/x.wav'),
    ['/opt/piper/piper', ['--model', '/m/en_GB-alan-low.onnx', '--output_file', '/c/x.wav']]);
  assert.deepEqual(voiceArgs({ engine: 'command', command: 'mytts --voice {voice} --out {out}', voice: 'k9' }, '/c/x.wav'),
    ['mytts', ['--voice', 'k9', '--out', '/c/x.wav']]);
});

test('render: once per phrase and voice (cache), the same phrase at once renders once, text on stdin; failures explain', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tts-'));
  const { spawnFn, calls } = fakeSpawn();
  const sp = createSpeech({ config: { defaultVoice: 'robot', voice: [{ key: 'robot', ...BUILTIN_VOICE }, { key: 'k9', ...BUILTIN_VOICE, pitch: 90 }] }, cacheDir: dir, logger, spawnFn });
  const [a, b] = await Promise.all([sp.render('Hello there', null), sp.render('Hello there', 'robot')]);
  assert.equal(a, b);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].stdin(), 'Hello there\n');
  assert.ok(!calls[0].args.includes('Hello there'));
  assert.equal(await sp.render('Hello there'), a); // from the cache
  assert.equal(calls.length, 1);
  assert.notEqual(await sp.render('Hello there', 'k9'), a); // another voice: another file
  assert.equal(calls.length, 2);
  assert.ok(await wavDurationSec(a) > 0);
  await assert.rejects(sp.render('x', 'nope'), /no voice 'nope'/);
  await assert.rejects(sp.render('   '), /nothing to say/);
  const missing = createSpeech({ config: { voice: [] }, cacheDir: dir, logger, spawnFn: fakeSpawn({ fail: 'enoent' }).spawnFn });
  await assert.rejects(missing.render('new text'), /espeak-ng: not installed/);
  const broken = createSpeech({ config: { voice: [] }, cacheDir: dir, logger, spawnFn: fakeSpawn({ fail: true }).spawnFn });
  await assert.rejects(broken.render('other text'), /exit 1: bad voice/);
  assert.equal((await readdir(dir)).filter((n) => n.includes('.tmp')).length, 0); // no temp files left
});

test('simulated: a silent WAV about as long as the speech (no engine needed)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tts-'));
  const sp = createSpeech({ config: { voice: [] }, cacheDir: dir, simulate: true, logger, spawnFn: () => { throw new Error('no spawn when simulated'); } });
  const f = await sp.render('one two three four five six');
  assert.ok(Math.abs(await wavDurationSec(f) - 2.7) < 0.05);
});

test('pickSoundFile: PLAY "…" goes through the speech renderer; off → a clear error', async () => {
  setSpeech({ render: async (text, voice) => `/cache/${voice}/${text}.wav` });
  assert.equal(await pickSoundFile({ say: 'hi', voice: 'k9' }), '/cache/k9/hi.wav');
  setSpeech(null);
  await assert.rejects(pickSoundFile({ say: 'hi' }), /\[plugin.tts\] is not enabled/);
});

test('prune keeps the newest maxCacheFiles; fixedPhrases finds PLAY "…" without placeholders and quoted IVR sounds', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tts-'));
  for (let i = 0; i < 5; i++) await writeFile(path.join(dir, `${i}.wav`), 'x');
  await createSpeech({ config: { voice: [], maxCacheFiles: 3 }, cacheDir: dir, logger }).prune();
  assert.equal((await readdir(dir)).length, 3);
  const config = {
    effectLists: { a: { subeffects: [{ steps: [{ say: 'Fixed text', voice: 'k9' }, { say: 'It is {sys.time.hour}' }, { path: 'x.wav' }] }] } },
    ivrs: { m: { prompt: '"Press 1"', invalid: 'x.wav', failTarget: '', key: [{ do: 'play', target: '"Bye"' }, { do: 'emit', target: 'c' }] } },
  };
  assert.deepEqual(fixedPhrases(config), [{ text: 'Fixed text', voice: 'k9' }, { text: 'Press 1', voice: null }, { text: 'Bye', voice: null }]);
  assert.equal(spokenText(' "Hi, there" '), 'Hi, there');
  assert.equal(spokenText('/s/x.wav'), null);
});

test('PLAY "text" [voice=] [gain=]: parsed; escapes; placeholders checked; bad options refused', () => {
  const ok = (t, kind = 'audio') => {
    const r = parseScript(t, kind);
    assert.deepEqual(r.errors, [], t);
    return r;
  };
  const r = ok('PLAY "Hello, press 1 for the Doctor\\; 2 for dematerialisation" voice=robot gain=-6');
  assert.deepEqual([r.steps[0].say, r.steps[0].voice, r.steps[0].gainDb], ['Hello, press 1 for the Doctor; 2 for dematerialisation', 'robot', -6]);
  assert.deepEqual(r.refs.voices.map((v) => v.name), ['robot']);
  const p = ok('PLAY "The well is {input.onewire.wellTemp} degrees at {sys.time.hour}"', 'phone');
  assert.deepEqual(p.refs.inputs.map((i) => i.name), ['onewire.wellTemp']);
  assert.match(parseScript('PLAY "x" speed=3', 'audio').errors[0].message, /unknown option 'speed=3'/);
  assert.match(parseScript('PLAY "{sys.nope}"', 'audio').errors[0].message, /unknown placeholder/);
  assert.match(parseScript('PLAY ""', 'audio').errors[0].message, /needs some text/);
  assert.match(parseScript('PLAY "x" gain=3', 'audio').errors[0].message, /between -90 and 0/);
  assert.equal(ok('PLAY /s/a.wav').steps[0].say, undefined); // files unchanged
});

test('config: tts is on by default (built-in espeak-ng); an unknown voice or input is a load error', async () => {
  const { loadConfig } = await import('../src/core/configLoader.js');
  const fixture = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'config');
  const dir = await mkdtemp(path.join(tmpdir(), 'ttscfg-'));
  await cp(fixture, dir, { recursive: true });
  const map = path.join(dir, 'mappings.ini');
  const base = await readFile(map, 'utf8');
  const list = (script) => `\n[effectlist.say]\npriority = 5\n[subeffect]\nchannel = audio\nscript = ${script}\nterminate = UNTIL audio.self | RELEASE 0\n[end.effectlist.say]\n`;
  await writeFile(map, base + list('PLAY "Hello from the TARDIS"'));
  const c = await loadConfig(dir, { secretsFile: null });
  assert.equal(c.plugins.tts.enabled, true);
  assert.equal(c.effectLists.say.subeffects[0].steps[0].say, 'Hello from the TARDIS');
  const errOf = async () => (await loadConfig(dir, { secretsFile: null }).then(() => null, (e) => e)).errors.map((e) => e.message).join(' | ');
  await writeFile(map, base + list('PLAY "Hi" voice=robot'));
  assert.match(await errOf(), /unknown voice \(\[plugin.tts\] voice.<name>\) 'robot'/);
  const plugins = path.join(dir, 'plugins.ini');
  await writeFile(plugins, `${await readFile(plugins, 'utf8')}\n[plugin.tts]\nvoice.robot.engine = espeak-ng\nvoice.robot.voice = en-gb+m3\n`);
  await loadConfig(dir, { secretsFile: null }); // now known
  await writeFile(map, base + list('PLAY "It is {input.onewire.nope} degrees"'));
  assert.match(await errOf(), /unknown input 'onewire.nope'/);
});
