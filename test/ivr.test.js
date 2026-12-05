// IVR menus (src/sip/ivr.js, decisions.md 2026-11-18): the menu engine with a fake phone, the
// [ivr.*] config checks and the IVR step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runIvr } from '../src/sip/ivr.js';

const tick = (n = 3) => new Promise((r) => { let i = 0; const go = () => (++i >= n ? r() : setImmediate(go)); setImmediate(go); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A phone the IVR talks to: plays finish on demand; keys are pressed with press(). */
function fakeSip({ answers = true } = {}) {
  const s = { plays: [], watcher: null, hungUp: false, bridgeResult: { reason: 'bridgeEnded' }, bridged: [] };
  s.answer = () => answers;
  s.watch = (owner, line, w) => { s.watcher = w; return () => { if (s.watcher === w) s.watcher = null; }; };
  s.play = (step) => {
    let resolve;
    const p = { path: step.path, isDir: step.isDir, stopped: false, done: new Promise((r) => (resolve = r)) };
    p.stop = () => { p.stopped = true; resolve({ reason: 'stopped' }); };
    p.finish = (reason = 'completed') => resolve({ reason });
    s.plays.push(p);
    return p;
  };
  s.hangup = () => { s.hungUp = true; s.watcher?.onEnd('callEnded'); };
  s.bridge = (run, line, target) => { s.bridged.push(target); return { done: Promise.resolve(s.bridgeResult) }; };
  s.press = (d) => s.watcher.onDigit(d);
  s.lastPlay = () => s.plays.at(-1);
  return s;
}

const MENUS = {
  main: { prompt: 'main.wav', timeoutSec: 0.03, retries: 1, invalid: 'invalid.wav', failDo: 'hangup', failTarget: 'bye.wav',
    key: [
      { key: '1', do: 'emit', target: 'phone.dematerialize' },
      { key: '2', do: 'menu', target: 'stories' },
      { key: '3', do: 'play', target: 'bell.wav' },
      { key: '4', do: 'play', target: '/s/doctor' },
      { key: '9', do: 'bridge', target: 'outside' },
      { key: '0', do: 'hangup', target: 'bye.wav' },
    ] },
  stories: { prompt: 'stories.wav', timeoutSec: 0.03, retries: 0, invalid: '', failDo: 'back', failTarget: '',
    key: [{ key: 'star', do: 'back', target: '' }, { key: 'hash', do: 'repeat', target: '' }] },
};

function start(sip, menus = MENUS) {
  const emitted = [];
  const logs = [];
  const h = runIvr({ sip, run: { label: {} }, line: 'tardis', menus, start: 'main', emit: (c) => emitted.push(c),
    log: (level, event, fields) => logs.push([event, fields]) });
  return { h, emitted, logs };
}

test('IVR: the prompt plays; a key during it stops it (barge-in) and acts; emit stays in the menu quietly', async () => {
  const sip = fakeSip();
  const { h, emitted } = start(sip);
  await tick();
  assert.equal(sip.lastPlay().path, 'main.wav');
  sip.press('1');
  await tick();
  assert.equal(sip.plays[0].stopped, true);
  assert.deepEqual(emitted, ['phone.dematerialize']);
  assert.equal(sip.plays.length, 1); // no prompt straight after the emit
  await sleep(50); // no key: the prompt again (not counted as a failure)
  assert.equal(sip.lastPlay().path, 'main.wav');
  assert.equal(sip.plays.length, 2);
  h.stop();
  assert.deepEqual(await h.done, { reason: 'stopped' });
});

test('IVR: menu → sub-menu; star = back; hash = repeat', async () => {
  const sip = fakeSip();
  const { h } = start(sip);
  await tick();
  sip.press('2');
  await tick();
  assert.equal(sip.lastPlay().path, 'stories.wav');
  sip.press('#');
  await tick();
  assert.equal(sip.lastPlay().path, 'stories.wav');
  assert.equal(sip.plays.length, 3);
  sip.press('*');
  await tick();
  assert.equal(sip.lastPlay().path, 'main.wav');
  h.stop();
});

test('IVR: play a sound, then the prompt again; a directory plays one file picked at random', async () => {
  const sip = fakeSip();
  const { h } = start(sip);
  await tick();
  sip.press('4');
  await tick();
  assert.deepEqual([sip.lastPlay().path, sip.lastPlay().isDir], ['/s/doctor', true]);
  sip.lastPlay().finish();
  await tick();
  sip.press('3');
  await tick();
  assert.equal(sip.lastPlay().path, 'bell.wav');
  assert.equal(sip.lastPlay().isDir, false);
  sip.lastPlay().finish();
  await tick();
  assert.equal(sip.lastPlay().path, 'main.wav');
  h.stop();
});

test('IVR: an unassigned key plays the invalid sound; retries run out → the fail action (goodbye, hang up)', async () => {
  const sip = fakeSip();
  const { h } = start(sip);
  await tick();
  sip.press('7');
  await tick();
  assert.equal(sip.lastPlay().path, 'invalid.wav');
  sip.lastPlay().finish();
  await tick();
  assert.equal(sip.lastPlay().path, 'main.wav'); // retry 1
  sip.lastPlay().finish();
  await sleep(50); // timeout: retries (1) used up → failDo hangup with failTarget bye.wav
  assert.equal(sip.lastPlay().path, 'bye.wav');
  sip.lastPlay().finish();
  assert.deepEqual(await h.done, { reason: 'hangup' });
  assert.equal(sip.hungUp, true);
});

test('IVR: 0 = goodbye and hang up; 9 = bridge (ends with it; busy → the prompt again)', async () => {
  const sip = fakeSip();
  const { h } = start(sip);
  await tick();
  sip.press('0');
  await tick();
  sip.lastPlay().finish();
  assert.deepEqual(await h.done, { reason: 'hangup' });

  const sip2 = fakeSip();
  sip2.bridgeResult = { reason: 'busy' };
  const b = start(sip2);
  await tick();
  sip2.press('9');
  await tick(6);
  assert.deepEqual(sip2.bridged, ['outside']);
  assert.equal(sip2.lastPlay().path, 'main.wav'); // busy: back to the menu
  sip2.bridgeResult = { reason: 'bridgeEnded' };
  sip2.lastPlay().stop();
  sip2.press('9');
  assert.deepEqual(await b.h.done, { reason: 'bridgeEnded' });
});

test('IVR: the call taken over or hung up ends the menu; no call → noCall', async () => {
  const sip = fakeSip();
  const { h } = start(sip);
  await tick();
  sip.watcher.onEnd('callTaken');
  assert.deepEqual(await h.done, { reason: 'callTaken' });
  assert.equal(sip.plays[0].stopped, true);
  const none = start(fakeSip({ answers: false }));
  assert.deepEqual(await none.h.done, { reason: 'noCall' });
});

// ---------------------------------------------------------------- config and step

test('[ivr.*] sections load; targets are checked; the IVR step names a menu', async () => {
  const { loadConfig } = await import('../src/core/configLoader.js');
  const { mkdtemp, cp, readFile, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = (await import('node:path')).default;
  const { fileURLToPath } = await import('node:url');
  const fixture = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'config');
  const dir = await mkdtemp(path.join(tmpdir(), 'ivr-'));
  await cp(fixture, dir, { recursive: true });
  const plugins = path.join(dir, 'plugins.ini');
  await writeFile(plugins, (await readFile(plugins, 'utf8')).replace(/\[plugin\.sip\]\r?\nenabled\s*=\s*false/, '[plugin.sip]\nenabled = true'));
  const map = path.join(dir, 'mappings.ini');
  const base = await readFile(map, 'utf8');
  const menu = (extra = '') => `\n[ivr.main]\nprompt = /s/main.wav\nkey.1.do = emit\nkey.1.target = ${extra || 'sys.startup'}\nkey.2.do = menu\nkey.2.target = sub\nkey.star.do = repeat\n\n[ivr.sub]\nprompt = /s/sub.wav\nkey.star.do = back\n` +
    '\n[effectlist.ivrTest]\npriority = 5\n[subeffect]\nchannel = phone\nscript = IVR main ; HANGUP\nterminate = UNTIL channel.self | RELEASE 0\n[end.effectlist.ivrTest]\n';
  await writeFile(map, base + menu());
  const c = await loadConfig(dir, { secretsFile: null });
  assert.deepEqual(c.ivrs.main.key.map((k) => [k.key, k.do, k.target]), [['1', 'emit', 'sys.startup'], ['2', 'menu', 'sub'], ['star', 'repeat', '']]);
  assert.deepEqual([c.ivrs.main.timeoutSec, c.ivrs.main.retries, c.ivrs.main.failDo], [8, 2, 'hangup']);
  assert.equal(c.effectLists.ivrTest.subeffects[0].steps[0].menu, 'main');
  const errorsOf = async (text) => (await loadConfig(dir, { secretsFile: null }).then(() => null, (e) => e)).errors.map((e) => e.message).join(' | ');
  await writeFile(map, base + menu('no.such.cause'));
  assert.match(await errorsOf(), /unknown cause 'no\.such\.cause'/);
  await writeFile(map, base + menu().replace('key.2.target = sub', 'key.2.target = subb').replace('IVR main', 'IVR mian'));
  const e = await errorsOf();
  assert.match(e, /unknown IVR menu 'subb' — did you mean 'sub'\?/);
  assert.match(e, /script: unknown IVR menu 'mian' — did you mean 'main'\?/);
  await writeFile(map, base + menu().replace('key.star.do = repeat', 'key.star.do = menu').replace('key.5', ''));
  assert.match(await errorsOf(), /key\.star: do = menu needs a target/);
  await writeFile(map, base + menu().replace('key.star.do', 'key.x.do'));
  assert.match(await errorsOf(), /'x' is not a valid key key \(a key: 0–9, star or hash\)/);
});
