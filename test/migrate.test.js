// The one-off v1 → v2 config migration (scripts/migrate-v1-config.mjs) on the v1 example
// config (test/fixtures/v1 = config/examples at tag v1-final).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { migrate, migrateSecrets } from '../scripts/migrate-v1-config.mjs';
import { loadConfig } from '../src/core/configLoader.js';
import { parseIni } from '../src/core/iniParser.js';
import { BUILTIN_CAUSES } from '../src/core/configSchemas.js';

const v1 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'v1');
let base;
before(async () => { base = await mkdtemp(path.join(tmpdir(), 'tardis-migrate-')); });
after(() => rm(base, { recursive: true, force: true }));

/** Cause names a v1 mappings.ini emits, read straight from its text (independent of either loader). */
function v1Emits(text) {
  const names = new Set(BUILTIN_CAUSES);
  for (const s of parseIni(text).sections) {
    if (!/^cause\./i.test(s.name)) continue;
    const emits = s.entries.filter((e) => /(^|\.)(emit\w*|nomatchcause)$/i.test(e.key) && e.value).map((e) => e.value);
    const type = s.entries.find((e) => e.key === 'type')?.value;
    // v1: these emit their own section name unless emitCause says otherwise
    const selfNamed = ['virtual', 'gpio_momentary', 'cron', 'syslog', 'rest', 'webui_button'].includes(type);
    if (selfNamed && !s.entries.some((e) => e.key === 'emitCause' && e.value)) names.add(s.name.slice(6));
    for (const n of emits) names.add(n);
  }
  return [...names].sort();
}

test('the v1 example config migrates to a v2 config that loads and emits the same causes', async () => {
  const out = path.join(base, 'v2');
  const r = await migrate(v1, out);
  assert.equal(r.converted, 7); // pumpRelay, lightSensor, pir, wellTemp, ataNetwork, ataRegistered, fanStatus
  assert.deepEqual((await readdir(out)).sort(), ['fan.ini', 'mappings.ini', 'plugins.ini']);
  const c = await loadConfig(out, { secretsFile: null });
  const v1Map = await readFile(path.join(v1, 'mappings.ini'), 'utf8');
  assert.deepEqual(c.causeNames, v1Emits(v1Map));
  assert.deepEqual(Object.keys(c.inputs).sort(),
    ['file.fanStatus', 'gpio.lightSensor', 'gpio.pir', 'gpio.pumpRelay', 'onewire.wellTemp', 'sip.phone', 'syslog.messages', 'system.network', 'system.socTemp', 'system.underVoltage']);
  assert.deepEqual(Object.keys(c.channels).sort(),
    ['audio', 'doorLeft', 'doorRight', 'file', 'interiorLight', 'logic', 'mail', 'northWindow', 'phone', 'southWindow', 'syslog', 'topLight', 'westWindow']);
  // the meta sub-effects went to the conduits their commands need (SIP ones: the phone channel); the email
  // conduit is now the email plugin's account "mail" (version 5, decisions.md 2026-12-04)
  const conduitOf = (list) => c.effectLists[list].subeffects.map((s) => s.channel).filter((ch) => c.channels[ch].conduit || c.channels[ch].kind === 'phone');
  assert.deepEqual([conduitOf('startup'), conduitOf('phone.dematerialize'), conduitOf('pumpAlarm')], [['mail'], ['phone'], ['mail']]);
  assert.equal(c.engine.simulate, true); // the v1 example ran everything simulated
  assert.deepEqual([c.inputs['gpio.pumpRelay'].pin, c.inputs['gpio.pumpRelay'].activeState, c.inputs['gpio.pumpRelay'].debounceMs], [17, 'LOW', 20]);
  // the v1 sourceAddress / minSeverity became where rows, then (version 7) lines ANDed with the pattern's
  assert.deepEqual(c.causes.ataRegistered.line.map((l) => [l.field, l.when, l.text ?? l.max ?? l.pattern, l.emit]), [
    ['value', 'pattern', 'Account \\d+ Registered', 'ata.registered'], ['address', 'equals', '192.168.10.24', 'ata.registered'], ['severity', 'range', 6, 'ata.registered']]);
  assert.deepEqual(c.causes.fanStatus.line.map((m) => [m.when, m.text, m.emit]), [['equals', 'on', 'fan.on'], ['equals', 'off', 'fan.off']]);
  assert.equal(c.inputs['file.fanStatus'].staleSec, 30);

  // Everything outside the converted cause sections is unchanged, line for line.
  const v2Full = await readFile(path.join(out, 'mappings.ini'), 'utf8');
  assert.match(v2Full, /^\[config\]\nversion = 7\b/); // the converted file says its format
  const v2Map = v2Full.replace(/^\[config\]\n.*\n\n/, ''); // compare the rest line for line
  const strip = (text, types) => {
    const lines = text.split('\n');
    const drop = new Set();
    for (const s of parseIni(text).sections) {
      const t = s.entries.find((e) => e.key === 'type')?.value;
      if (/^cause\./.test(s.name) && types.includes(t)) for (let i = s.line; i <= Math.max(s.line, ...s.entries.map((e) => e.endLine)); i++) drop.add(i);
    }
    // a sub-effect's channel = meta → its conduit (or the phone channel) is the one other expected change
    return lines.filter((_, i) => !drop.has(i + 1)).map((l) => l.replace(/^(channel\s*=\s*)(meta|logic|sip|phone|email|mail)\b/, '$1<conduit>')).join('\n');
  };
  assert.equal(strip(v2Map, ['logic', 'value', 'event', 'logic_function']), strip(v1Map, ['gpio_latch', 'gpio_momentary', 'threshold', 'file_watch', 'syslog', 'and_gate', 'retrigger_timer']));
});

test('secrets: the same values under the new headers; [api] token → [plugin.web] apiToken', async () => {
  const inF = path.join(base, 'secrets-v1.ini');
  const outF = path.join(base, 'secrets-v2.ini');
  await writeFile(inF, '[smtp]\npassword = app pass # word\n[web_server]\nadminPassword = a\n[api]\ntoken = t\n');
  const summary = await migrateSecrets(inF, outF);
  assert.deepEqual(summary, ['[plugin.email] account.mail.password', '[plugin.web] adminPassword, apiToken']);
  const dir = path.join(base, 'v2');
  const c = await loadConfig(dir, { secretsFile: outF });
  assert.equal(c.plugins.email.account[0].password, 'app pass');
  assert.equal(c.plugins.web.adminPassword, 'a');
  assert.equal(c.plugins.web.apiToken, 't');
});

test('--phones: [plugin.sip] user → phone.phone.aor; channel = sip → phone', async () => {
  const { migratePhones } = await import('../scripts/migrate-v1-config.mjs');
  const r = migratePhones('[plugin.sip]\nenabled = true\nuser    = doctorwho   # the HT801\n', '[subeffect]\nchannel = sip\nscript = HANGUP\n[subeffect]\nchannel = sipx\n');
  assert.equal(r.plugins, '[plugin.sip]\nlisten.ata.address = 192.168.10.10   # was the default bindAddress\nlisten.ata.auth = none   # the isolated ATA segment: never challenged\nenabled = true\nphone.phone.aor = doctorwho   # the HT801\n');
  assert.equal(r.mappings, '[subeffect]\nchannel = phone\nscript = HANGUP\n[subeffect]\nchannel = sipx\n');
  assert.equal(migratePhones(r.plugins, r.mappings).changes.length, 0); // twice is harmless
  assert.match(migratePhones('[plugin.sip]\nenabled = true\n', '').plugins, /phone.phone.aor = doctorwho/);
});
