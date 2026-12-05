import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readModel, reconcile, escapeValue } from '../src/web/configEditor.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clone = (m) => structuredClone(m);

const SAMPLE = [
  '# header comment',
  '',
  '[system]',
  'name     = TARDIS        # shown in the UI',
  'logLevel = INFO',
  '',
  '# about the audio',
  '[audio]',
  'enabled = false',
  'device  = dmix:CARD=x',
  '',
  '[effectlist.hum]',
  'priority = 999',
  '[subeffect]',
  'channel   = audio',
  '# a note inside the block',
  'script    = PLAY a.wav ; \\',
  '            PLAY b.wav',
  'terminate = UNTIL channel.self | RELEASE 0',
  '[end.effectlist.hum]',
  '',
  '[mapping.hum]',
  'cause = hum.start',
  'effectList = hum',
  '',
].join('\n');

test('no edits → the file comes back byte for byte (sample, examples, fixtures, CRLF)', async () => {
  const files = [
    ['sample', SAMPLE],
    ['sample-crlf', SAMPLE.replace(/\n/g, '\r\n')],
    ...await Promise.all(['config/examples/plugins.ini', 'config/examples/mappings.ini', 'test/fixtures/config/plugins.ini',
      'test/fixtures/config/mappings.ini'].map(async (f) => [f, await readFile(path.join(root, f), 'utf8')])),
  ];
  for (const [name, text] of files) assert.equal(reconcile(text, readModel(text)), text, name);
});

test('changed value: only that line changes; spacing and inline comment kept; # escaped', () => {
  const m = readModel(SAMPLE);
  m.sections[0].entries[0].value = 'Wellhouse #2';
  const out = reconcile(SAMPLE, m);
  const diff = out.split('\n').filter((l, i) => l !== SAMPLE.split('\n')[i]);
  assert.deepEqual(diff, ['name     = Wellhouse \\#2        # shown in the UI']);
  assert.equal(escapeValue('a # b'), 'a \\# b');
  assert.equal(escapeValue('a#b'), 'a#b');
});

test('continuation value replaced by one line; the comment inside the block survives', () => {
  const m = readModel(SAMPLE);
  const sub = m.sections.find((s) => s.name === 'subeffect');
  sub.entries.find((e) => e.key === 'script').value = 'PLAY c.wav loop';
  const out = reconcile(SAMPLE, m);
  assert.match(out, /# a note inside the block\nscript    = PLAY c\.wav loop\nterminate =/);
  assert.doesNotMatch(out, /PLAY b\.wav/);
});

test('add and remove keys', () => {
  const m = readModel(SAMPLE);
  const audio = m.sections.find((s) => s.name === 'audio');
  audio.entries = audio.entries.filter((e) => e.key !== 'device');
  audio.entries.push({ key: 'maxStreams', value: '3' });
  const out = reconcile(SAMPLE, m);
  assert.match(out, /# about the audio\n\[audio\]\nenabled = false\nmaxStreams = 3\n\n\[effectlist\.hum\]/);
});

test('remove a whole effect-list block (with the comment inside it); remove a section', () => {
  const m = readModel(SAMPLE);
  m.sections = m.sections.filter((s) => !['effectlist.hum', 'subeffect', 'end.effectlist.hum', 'mapping.hum'].includes(s.name));
  const out = reconcile(SAMPLE, m);
  assert.doesNotMatch(out, /hum|a note inside|subeffect/);
  assert.match(out, /^# header comment\n\n\[system\]/);
});

test('add sections: a new cause after a kept one, a new effect-list block at the end', () => {
  const m = readModel(SAMPLE);
  const iAudio = m.sections.findIndex((s) => s.name === 'audio');
  m.sections.splice(iAudio + 1, 0, { ref: null, name: 'cause.button', entries: [{ key: 'type', value: 'webui_button' }, { key: 'displayName', value: 'Go' }] });
  m.sections.push(
    { ref: null, name: 'effectlist.go', entries: [{ key: 'priority', value: '5' }] },
    { ref: null, name: 'subeffect', entries: [{ key: 'channel', value: 'logic' }, { key: 'script', value: 'EMIT x' }, { key: 'terminate', value: 'UNTIL channel.self' }] },
    { ref: null, name: 'end.effectlist.go', entries: [] },
  );
  const out = reconcile(SAMPLE, m);
  assert.match(out, /device  = dmix:CARD=x\n\n\[cause\.button\]\ntype = webui_button\ndisplayName = Go\n\n\[effectlist\.hum\]/);
  assert.match(out, /effectList = hum\n\n\[effectlist\.go\]\npriority = 5\n\[subeffect\]\nchannel = logic\nscript = EMIT x\nterminate = UNTIL channel\.self\n\[end\.effectlist\.go\]\n$/);
  // and what was written reads back as the model
  const back = readModel(out).sections.map((s) => s.name);
  assert.deepEqual(back, m.sections.map((s) => s.name));
});

test('a section moved out of order is written fresh at its new place', () => {
  const m = readModel(SAMPLE);
  const [map] = m.sections.splice(m.sections.findIndex((s) => s.name === 'mapping.hum'), 1);
  m.sections.splice(1, 0, map); // move [mapping.hum] right after [system]
  const out = reconcile(SAMPLE, m);
  assert.deepEqual(readModel(out).sections.map((s) => s.name), m.sections.map((s) => s.name));
});

// ---------------------------------------------------------------- service

import { mkdtemp, writeFile, readFile as rf, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createConfigService, schemaJson, FILES } from '../src/web/configEditor.js';
import { loadConfig } from '../src/core/configLoader.js';
import { createLogger } from '../src/lib/logger.js';

const quiet = createLogger({ level: 'ERROR', stream: { write: () => {} } });
async function service() {
  const dir = await mkdtemp(path.join(tmpdir(), 'tardis-cfged-'));
  for (const f of FILES) await cp(path.join(root, 'test/fixtures/config', f), path.join(dir, f));
  const current = await loadConfig(dir, { secretsFile: null });
  let restarts = 0;
  const svc = createConfigService({ configDir: dir, secretsFile: null, current: () => current, restart: () => restarts++, logger: quiet });
  return { dir, svc, restarts: () => restarts };
}

test('schema JSON: no functions, field descriptors with refs for dropdowns', () => {
  const s = schemaJson();
  const text = JSON.stringify(s);
  assert.doesNotMatch(text, /=>|function\s*\(/); // no code (the word "function" is a logic_function key)
  assert.equal(s.MAPPING.fields.effectList.ref, 'effectList');
  assert.equal(s.SUBEFFECT.fields.channel.ref, 'channel');
  assert.equal(s.CAUSE_COMMON.controlButton.type, 'bool');
  assert.ok(s.CAUSE_TYPES.sip_phone.groups.dialPatterns.fields.emitCause.ref === 'cause');
});

test('service: load, check (errors mapped to section + key), save (.bak, comments kept), conflict', async () => {
  const { dir, svc } = await service();
  const loaded = await svc.load();
  assert.ok(loaded.files['mappings.ini'].sections.length > 5);
  assert.ok(loaded.known.channels.some((c) => c.name === 'logic'));

  // A bad value → error pointing at the section and key; nothing written.
  const bad = structuredClone(loaded.files);
  const list = bad['mappings.ini'].sections.find((s) => s.name.startsWith('effectlist.'));
  list.entries.find((e) => e.key === 'priority').value = 'high';
  const chk = await svc.check(bad);
  const before = await rf(path.join(dir, 'mappings.ini'), 'utf8');
  assert.equal(chk.errors.length, 1);
  assert.equal(chk.errors[0].key, 'priority');
  assert.equal(bad['mappings.ini'].sections[chk.errors[0].sectionIndex].name, list.name);
  const refused = await svc.save(bad);
  assert.deepEqual(refused.saved, []);
  assert.equal(await rf(path.join(dir, 'mappings.ini'), 'utf8'), before);

  // A good change → saved, .bak kept, only that line differs.
  const good = structuredClone(loaded.files);
  good['mappings.ini'].sections.find((s) => s.name === list.name).entries.find((e) => e.key === 'priority').value = '7';
  const r = await svc.save(good);
  assert.deepEqual([r.saved, r.errors], [['mappings.ini'], []]);
  const after = await rf(path.join(dir, 'mappings.ini'), 'utf8');
  assert.equal(await rf(path.join(dir, 'mappings.ini.bak'), 'utf8'), before);
  const changedLines = after.split('\n').filter((l, i) => l !== before.split('\n')[i]);
  assert.equal(changedLines.length, 1);
  assert.match(changedLines[0], /^priority\s*=\s*7/);

  // The old model (stale hash) → conflict.
  await assert.rejects(svc.save(good), (e) => e.code === 'conflict');
});

test('service: restart only under systemd; check-script errors with field and column', async () => {
  const { svc, restarts } = await service();
  const files = (await svc.load()).files;
  const m = structuredClone(files);
  const sec = m['plugins.ini'].sections.find((s) => s.name === 'engine');
  const name = sec.entries.find((e) => e.key === 'name') ?? (sec.entries.push({ key: 'name', value: '' }), sec.entries.at(-1));
  name.value = 'Renamed TARDIS';
  const was = process.env.INVOCATION_ID;
  process.env.INVOCATION_ID = 'test';
  const r = await svc.save(m);
  if (was === undefined) delete process.env.INVOCATION_ID; else process.env.INVOCATION_ID = was;
  assert.equal(r.restarting, true);
  await new Promise((res) => setTimeout(res, 400));
  assert.equal(restarts(), 1);

  const e = svc.checkScript({ channel: 'logic', script: 'EMIT ; SIP_CALL nope', terminate: 'UNTIL channel.self | RELEASE x' });
  assert.ok(e.errors.some((x) => x.field === 'script'));
  assert.ok(e.errors.some((x) => x.field === 'terminate' && /RELEASE/.test(x.message)));
  assert.match(svc.checkScript({ channel: 'nope', script: 'EMIT a', terminate: 'UNTIL channel.self' }).errors[0].message, /unknown channel/);
  assert.deepEqual(svc.checkScript({ channel: 'logic', script: 'WAIT FOR 1', terminate: 'UNTIL channel.self | RELEASE 0' }).errors, []);
});

test('renaming a section keeps its lines and comments; only the header changes', () => {
  const m = readModel(SAMPLE);
  for (const s of m.sections) {
    if (s.name === 'effectlist.hum') s.name = 'effectlist.drone';
    if (s.name === 'end.effectlist.hum') s.name = 'end.effectlist.drone';
  }
  const out = reconcile(SAMPLE, m);
  const diff = out.split('\n').filter((l, i) => l !== SAMPLE.split('\n')[i]);
  assert.deepEqual(diff, ['[effectlist.drone]', '[end.effectlist.drone]']);
  assert.match(out, /# a note inside the block/);
});
