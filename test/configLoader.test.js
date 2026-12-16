import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadConfig, ConfigError } from '../src/core/configLoader.js';
import { createLogger } from '../src/lib/logger.js';

const examples = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'config');
const NAMES = ['plugins.ini', 'mappings.ini'];
let base;
let original;
let n = 0;

before(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'tardis-config-'));
  original = Object.fromEntries(
    await Promise.all(NAMES.map(async (f) => [f, await readFile(path.join(examples, f), 'utf8')])),
  );
});
after(() => rm(base, { recursive: true, force: true }));

/**
 * Write a config dir: the examples, with per-file edits. An edit is a function of the text,
 * or { append } / { replace: [from, to] }.
 */
async function fixture(edits = {}, extraFiles = {}) {
  const dir = path.join(base, `c${n++}`);
  await mkdir(dir);
  for (const f of NAMES) {
    let text = original[f];
    for (const e of [edits[f]].flat().filter(Boolean)) {
      if (typeof e === 'function') text = e(text);
      else if (e.append) text += `\n${e.append}\n`;
      else if (e.replace) {
        assert.ok(text.includes(e.replace[0]), `fixture: '${e.replace[0]}' not found in ${f}`);
        text = text.replace(e.replace[0], e.replace[1]);
      }
    }
    if (text !== null) await writeFile(path.join(dir, f), text);
  }
  for (const [p, text] of Object.entries(extraFiles)) await writeFile(path.join(dir, p), text);
  return dir;
}

async function errorsOf(dir, opts = { secretsFile: null }) {
  const err = await loadConfig(dir, opts).then(
    () => assert.fail('expected a ConfigError'),
    (e) => e,
  );
  assert.ok(err instanceof ConfigError, err.stack);
  return err.errors;
}

/** Assert exactly one error, in `file`, whose message matches `re`; returns it. */
async function oneError(dir, file, re, opts) {
  const errs = await errorsOf(dir, opts);
  assert.equal(errs.length, 1, JSON.stringify(errs, null, 2));
  assert.equal(errs[0].file, file);
  assert.match(errs[0].message, re);
  return errs[0];
}

// ---------------------------------------------------------------- happy path

test('example config loads, typed and defaulted', async () => {
  const c = await loadConfig(examples, { secretsFile: null });
  assert.equal(c.engine.logLevel, 'INFO');
  assert.equal(c.engine.simulate, true);
  assert.equal(c.plugins.pca9685.i2cAddr, 0x40);
  assert.equal(c.plugins.pca9685.enabled, true);
  assert.equal(c.plugins.motorhat.enabled, false);
  assert.deepEqual(c.plugins.gpio.reservedPins, [2, 3, 4, 18, 19, 20, 21]);
  assert.equal(c.plugins.web.sessionTimeoutSec, 300); // default
  assert.equal(c.plugins.system.enabled, true); // on by default, no section needed
  assert.deepEqual({ ...c.channels.fan, source: undefined },
    { name: 'fan', kind: 'onoff', channel: 7, label: 'Enclosure Fan', safeValue: 0, plugin: 'pca9685', source: undefined });
  assert.equal(c.channels.topLight.gamma, 2.2);
  assert.equal(c.channels.southWindow.gamma, 1); // default
  assert.equal(c.channels.audio.plugin, 'alsa');
  assert.deepEqual([c.channels.logic.kind, c.channels.logic.conduit, c.channels.logic.plugin], ['logic', true, 'engine']); // the engine's conduit
  assert.deepEqual(Object.keys(c.inputs).sort(), ['gpio.lightSensor', 'gpio.pir', 'gpio.pumpRelay', 'onewire.wellTemp', 'system.network', 'system.socTemp', 'system.underVoltage']);
  assert.equal(c.inputs['gpio.pumpRelay'].kind, 'logic');
  assert.equal(c.inputs['gpio.pumpRelay'].pin, 17);
  assert.equal(c.inputs['gpio.pumpRelay'].activeState, 'LOW');
  assert.equal(c.inputs['gpio.pumpRelay'].bias, 'PULL_UP');
  assert.equal(c.inputs['gpio.pumpRelay'].source.file, 'plugins.ini');
  assert.deepEqual([c.inputs['onewire.wellTemp'].kind, c.inputs['onewire.wellTemp'].unit, c.inputs['onewire.wellTemp'].device],
    ['value', '°C', '28-5d55d446dc61']);
  assert.deepEqual(c.timeMasks.daytime.allowedHours, [[7, 22]]);
  assert.equal(c.timeMasks.daytime.allowedDays, '*');
  assert.equal(c.causes.pumpRelay.input, 'gpio.pumpRelay');
  assert.deepEqual(c.causes.pumpRelay.emits, ['pump.started', 'pump.stopped']);
  assert.deepEqual(c.causes.wellTemp.line[0], { when: 'below', on: 'enter', value: 3, hysteresis: 0.3, emit: 'temp.nearFreezing', for: 0, repeatSec: 0, tolerance: 0, direction: 'both' });
  assert.deepEqual(c.causes.lightSensor.line.map((l) => [l.when, l.for, l.emit]), [['rises', 30, 'dusk'], ['falls', 30, 'dawn']]);
  assert.deepEqual(c.causes.pumpStartCounter.condition, [{ cause: 'pump.started', count: 5, negate: false }]);
  assert.equal(c.causes.pumpStartCounter.active, false);
  assert.deepEqual(c.causes.phone.dialPatterns[1], { pattern: '^#$', emitCause: 'phone.hash' });
  assert.ok(c.causeNames.includes('sys.startup'));
  assert.ok(c.causeNames.includes('chime.hourly'));
  const demat = c.effectLists['phone.dematerialize'];
  assert.equal(demat.priority, 2);
  assert.equal(demat.idempotent, true);
  assert.equal(demat.subeffects.length, 3); // sound, top light, interior light (V3)
  assert.match(demat.subeffects[1].script, /^0 FOR 6\.06 ; 0\.5\*Math\.exp\(-0\.12\*t\).* FOR 0:20$/); // V3 curve
  assert.equal(demat.subeffects[1].steps.length, 2);
  assert.deepEqual([c.mappings['sys.startup'].effectList, c.mappings['sys.startup'].effectLists, c.mappings['sys.startup'].mapping], ['startup', ['startup'], 'startup']);
  assert.equal(c.mappings['phone.hash'].effectList, null);
});

test('result is deeply frozen', async () => {
  const c = await loadConfig(examples, { secretsFile: null });
  assert.ok(Object.isFrozen(c.plugins.sip));
  assert.ok(Object.isFrozen(c.inputs['gpio.pir']));
  assert.ok(Object.isFrozen(c.effectLists.idleHum.subeffects[0]));
});

test('keys are case-insensitive; enum values canonicalised', async () => {
  const dir = await fixture({ 'plugins.ini': [{ replace: ['logLevel           = INFO', 'LOGLEVEL = debug'] },
    { replace: ['[plugin.gpio]', '[Plugin.GPIO]'] }, { replace: ['pin.24.bias        = PULL_DOWN', 'PIN.24.BIAS = pull_down'] }] });
  const c = await loadConfig(dir, { secretsFile: null });
  assert.equal(c.engine.logLevel, 'DEBUG');
  assert.equal(c.inputs['gpio.pir'].bias, 'PULL_DOWN');
});

test('CRLF files edited on Windows load identically', async () => {
  const crlf = (t) => t.replace(/\n/g, '\r\n');
  const dir = await fixture({ 'plugins.ini': crlf, 'mappings.ini': crlf });
  const c = await loadConfig(dir, { secretsFile: null });
  assert.match(c.effectLists['phone.dematerialize'].subeffects[1].script, /FOR 0:20$/);
});

// ---------------------------------------------------------------- files

test('missing config directory', async () => {
  await assert.rejects(loadConfig(path.join(base, 'nope'), { secretsFile: null }), /config directory not found/);
});

test('missing file is reported with its path', async () => {
  const dir = await fixture({ 'plugins.ini': () => null });
  await oneError(dir, 'plugins.ini', /file not found/);
});

test('syntax errors from several files are all reported', async () => {
  const dir = await fixture({
    'plugins.ini': { append: 'garbage line' },
    'mappings.ini': { append: '[broken' },
  });
  const errs = await errorsOf(dir);
  assert.deepEqual(errs.map((e) => e.file).sort(), ['mappings.ini', 'plugins.ini']);
});

// ---------------------------------------------------------------- strictness

test('unknown key is an error, with a did-you-mean', async () => {
  let dir = await fixture({ 'plugins.ini': { replace: ['pollSec                       = 60', 'pollSc = 60'] } });
  const e = await oneError(dir, 'plugins.ini', /unknown key 'pollSc'.*did you mean 'pollSec'/);
  assert.equal(e.section, 'plugin.onewire');
  assert.ok(e.line > 0);
  dir = await fixture({ 'plugins.ini': { replace: ['ch.5.gamma = 2.2', 'ch.5.gama = 2.2'] } });
  await oneError(dir, 'plugins.ini', /unknown key 'ch.5.gama'.*did you mean 'ch.5.gamma'/);
});

test('duplicate key is an error naming the first line', async () => {
  const dir = await fixture({ 'plugins.ini': { replace: ['ch.7.mode  = onoff', 'ch.7.mode  = onoff\nCh.7.Mode = pwm'] } });
  await oneError(dir, 'plugins.ini', /duplicate key 'Ch.7.Mode' \(first set on line \d+\)/);
});

test('duplicate section is an error; case-only difference too', async () => {
  let dir = await fixture({ 'plugins.ini': { append: '[plugin.gpio]\nenabled = true' } });
  await oneError(dir, 'plugins.ini', /duplicate section \(first defined on line \d+\)/);
  dir = await fixture({ 'plugins.ini': { append: '[PLUGIN.gpio]\nenabled = true' } });
  await oneError(dir, 'plugins.ini', /duplicate section/);
});

test('unknown plugin or section is an error', async () => {
  let dir = await fixture({ 'plugins.ini': { append: '[plugin.gpoi]\nenabled = false' } });
  await oneError(dir, 'plugins.ini', /no plugin 'gpoi' is installed — did you mean 'gpio'\?/);
  dir = await fixture({ 'plugins.ini': { append: '[pwm_board]\nenabled = false' } });
  await oneError(dir, 'plugins.ini', /unknown section \[pwm_board\].*expected \[engine\] or \[plugin.<id>\]/);
});

test('bad types and ranges', async () => {
  const dir = await fixture({
    'plugins.ini': [
      { replace: ['i2cAddr    = 0x40', 'i2cAddr = 0x99'] },
      { replace: ['listen.ata.address = 192.168.10.10', 'listen.ata.address = 192.168.10.300'] },
      { replace: ['[plugin.motorhat]\nenabled = false', '[plugin.motorhat]\nenabled = maybe'] },
    ],
  });
  const msgs = (await errorsOf(dir)).map((e) => e.message);
  assert.equal(msgs.length, 3, msgs.join('\n'));
  assert.ok(msgs.some((m) => /i2cAddr: must be <= 0x77, got 0x99/.test(m)));
  assert.ok(msgs.some((m) => /listen.ata.address '192.168.10.300' is neither an IPv4 address/.test(m)));
  assert.ok(msgs.some((m) => /enabled: expected true or false/.test(m)));
});

test('cross-field check: rtpPortMin above rtpPortMax', async () => {
  const dir = await fixture({ 'plugins.ini': { replace: ['rtpPortMin  = 10000', 'rtpPortMin = 20000'] } });
  await oneError(dir, 'plugins.ini', /rtpPortMin \(20000\) is above rtpPortMax/);
});

// ---------------------------------------------------------------- secrets

test('secret in plugins.ini is rejected', async () => {
  const dir = await fixture({ 'plugins.ini': { replace: ['account.mail.smtpPort = 587', 'account.mail.smtpPort = 587\naccount.mail.password = hunter2'] } });
  await oneError(dir, 'plugins.ini', /'account.mail.password' is a secret/);
});

test('secrets file merges over plugins.ini and only accepts secret keys', async () => {
  const dir = await fixture({}, { 'secrets.ini': '[plugin.email]\naccount.mail.password = s3cret\n[plugin.web]\napiToken = t0k\n' });
  const c = await loadConfig(dir, { secretsFile: path.join(dir, 'secrets.ini') });
  assert.equal(c.plugins.email.account[0].password, 's3cret');
  assert.equal(c.plugins.web.apiToken, 't0k');

  const bad = await fixture({}, { 'secrets.ini': '[plugin.email]\naccount.mail.smtpHost = evil.example\n' });
  const secrets = path.join(bad, 'secrets.ini');
  await oneError(bad, secrets, /not a secret/, { secretsFile: secrets });
  const v1 = await fixture({}, { 'secrets.ini': '[smtp]\npassword = x\n' }); // a v1 header
  await oneError(v1, path.join(v1, 'secrets.ini'), /unknown section \[smtp\]/, { secretsFile: path.join(v1, 'secrets.ini') });
});

test('missing secrets file is fine; an enabled email account without its password is not (unless simulated)', async () => {
  const absent = path.join(base, 'no-such-secrets.ini');
  await loadConfig(examples, { secretsFile: absent });
  const emailOn = { replace: ['[plugin.email]   # was [plugin.smtp] + [plugin.pop3] (scripts/migrate-email.mjs, decisions.md 2026-12-04)\nenabled = false',
    '[plugin.email]\nenabled = true'] };
  await loadConfig(await fixture({ 'plugins.ini': emailOn }), { secretsFile: absent }); // simulated: sends nothing
  const dir = await fixture({ 'plugins.ini': [emailOn, { replace: ['simulate           = true', 'simulate = false'] }] });
  await oneError(dir, 'plugins.ini', /\[plugin.email\] account.mail has no password \(expected in the secrets file .*as account.mail.password under \[plugin.email\]/,
    { secretsFile: absent });
  await loadConfig(dir, { secretsFile: absent, simulate: true }); // --simulate
});

test('email: each account is a channel and, with inbox, an input; SEND_EMAIL takes addresses and contacts', async () => {
  const acc = '[plugin.email]\nenabled = true\naccount.home.address = Box <box@example.com>\naccount.home.inbox = true\naccount.alerts.address = alerts@example.com\ncontact.owner.address = a@example.com, b@example.com\n';
  const dir = await fixture({ 'plugins.ini': { replace: ['[plugin.email]   # was [plugin.smtp] + [plugin.pop3] (scripts/migrate-email.mjs, decisions.md 2026-12-04)\nenabled = false', acc] },
    'mappings.ini': { append: '\n[effectlist.mailTest]\npriority = 5\n[subeffect]\nchannel = alerts\nscript = SEND_EMAIL to=owner, c@example.com subject=hi\nterminate = UNTIL channel.self\n[end.effectlist.mailTest]\n' } });
  const c = await loadConfig(dir, { secretsFile: null });
  assert.equal(c.channels.home.kind, 'email');
  assert.equal(c.channels.alerts.kind, 'email');
  assert.equal(c.inputs['email.home'].kind, 'event');
  assert.equal(c.inputs['email.alerts'], undefined); // no inbox checked
  const bad = await fixture({ 'plugins.ini': { replace: ['[plugin.email]   # was [plugin.smtp] + [plugin.pop3] (scripts/migrate-email.mjs, decisions.md 2026-12-04)\nenabled = false', acc] },
    'mappings.ini': { append: '\n[effectlist.mailTest]\npriority = 5\n[subeffect]\nchannel = alerts\nscript = SEND_EMAIL to=ownr subject=hi\nterminate = UNTIL channel.self\n[end.effectlist.mailTest]\n' } });
  await oneError(bad, 'mappings.ini', /unknown contact .*ownr.*owner/);
});

// ---------------------------------------------------------------- outputs

test('a channel name used twice; a channel number twice is a duplicate key', async () => {
  let dir = await fixture({ 'plugins.ini': { replace: ['ch.7.name  = fan', 'ch.7.name = topLight'] } });
  let errs = await errorsOf(dir);
  assert.ok(errs.some((e) => e.file === 'plugins.ini' && /channel 'topLight' is already provided by \[plugin.pca9685\]/.test(e.message)), JSON.stringify(errs));
  dir = await fixture({ 'plugins.ini': { replace: ['[plugin.motorhat]\nenabled = false', '[plugin.motorhat]\nenabled = true\nmotor.1.name = TOPLIGHT'] } });
  errs = await errorsOf(dir);
  assert.ok(errs.some((e) => /channel 'TOPLIGHT' is already provided by \[plugin.pca9685\]/.test(e.message)), JSON.stringify(errs));
  dir = await fixture({ 'plugins.ini': { replace: ['ch.7.name  = fan', 'ch.7.name  = fan\nch.7.name = spare'] } });
  errs = await errorsOf(dir);
  assert.ok(errs.some((e) => /duplicate key 'ch.7.name'/.test(e.message)));
});

test('reserved and invalid channel names; channel numbers checked', async () => {
  let dir = await fixture({ 'plugins.ini': { replace: ['ch.7.name  = fan', 'ch.7.name  = fan\nch.12.name = meta'] } });
  await oneError(dir, 'plugins.ini', /'meta' is a reserved channel name/);
  dir = await fixture({ 'plugins.ini': { replace: ['ch.7.name  = fan', 'ch.7.name  = fan\nch.12.name = top.light'] } });
  await oneError(dir, 'plugins.ini', /ch.12.name: .*letters, digits and _/);
  dir = await fixture({ 'plugins.ini': { replace: ['ch.7.name  = fan', 'ch.7.name  = fan\nch.16.name = spare'] } });
  await oneError(dir, 'plugins.ini', /'16' is not a valid ch key \(a channel number 0–15\)/);
});

// ---------------------------------------------------------------- effect lists (spec §14.5)

test('mismatched [end.effectlist.*] is an error', async () => {
  const dir = await fixture({ 'mappings.ini': { replace: ['[end.effectlist.fanOn]', '[end.effectlist.fanOff]'] } });
  await oneError(dir, 'mappings.ini', /\[end.effectlist.fanOff\] does not match the open effect list 'fanOn'/);
});

test('missing [end.effectlist.*] is reported once at the next section', async () => {
  const dir = await fixture({ 'mappings.ini': { replace: ['[end.effectlist.fanOn]\n', ''] } });
  await oneError(dir, 'mappings.ini', /inside effect list 'fanOn' — missing \[end.effectlist.fanOn\]/);
});

test('two sub-effects of one list on the same channel (conduits excepted); meta is retired', async () => {
  const dir = await fixture({ 'mappings.ini': { replace: ['[end.effectlist.fanOn]',
    '[subeffect]\nchannel = fan\nscript = 0\nterminate = LOOP 0\n[subeffect]\nchannel = logic\nscript = WAIT 1\nterminate = LOOP 1\n[end.effectlist.fanOn]'] } });
  await oneError(dir, 'mappings.ini', /channel 'fan' is already used by another sub-effect of 'fanOn'/);
  const old = await fixture({ 'mappings.ini': { replace: ['[end.effectlist.fanOn]', '[subeffect]\nchannel = meta\nscript = WAIT 1\nterminate = LOOP 1\n[end.effectlist.fanOn]'] } });
  await oneError(old, 'mappings.ini', /channel 'meta' no longer exists: renamed .*use channel = logic, or the conduit/);
});

test('effect list without sub-effects', async () => {
  const dir = await fixture({ 'mappings.ini': { append: '[effectlist.empty]\npriority = 5\n[end.effectlist.empty]' } });
  await oneError(dir, 'mappings.ini', /'empty' has no \[subeffect\]/);
});

test('[subeffect] outside an effect list; missing terminate', async () => {
  let dir = await fixture({ 'mappings.ini': { append: '[subeffect]\nchannel = logic\nscript = EMIT x\nterminate = LOOP 1' } });
  await oneError(dir, 'mappings.ini', /outside an effect list/);
  dir = await fixture({ 'mappings.ini': { replace: ['script    = 1\nterminate = LOOP 0 | RELEASE 0\n', 'script = 1\n'] } });
  await oneError(dir, 'mappings.ini', /missing required key 'terminate'/);
});

test('unterminated effect list at end of file', async () => {
  const dir = await fixture({ 'mappings.ini': { append: '[effectlist.tail]\npriority = 5\n[subeffect]\nchannel = logic\nscript = WAIT 1\nterminate = LOOP 1' } });
  await oneError(dir, 'mappings.ini', /'tail' has no \[end.effectlist.tail\]/);
});

test('unknown channel and unknown time mask', async () => {
  const dir = await fixture({
    'mappings.ini': [
      { replace: ['channel   = fan', 'channel = fna'] },
      { replace: ['timeMask = daytime', 'timeMask = nightime'] },
    ],
  });
  const msgs = (await errorsOf(dir)).map((e) => e.message);
  assert.equal(msgs.length, 2, msgs.join('\n'));
  assert.ok(msgs.some((m) => /unknown channel 'fna'.*did you mean 'fan'/.test(m)));
  assert.ok(msgs.some((m) => /unknown time mask 'nightime'/.test(m)));
});

// ---------------------------------------------------------------- scripts (step 4)

test('scripts are compiled onto sub-effects', async () => {
  const c = await loadConfig(examples, { secretsFile: null });
  const [audio, light] = c.effectLists['phone.dematerialize'].subeffects;
  assert.equal(audio.steps[0].kind, 'play');
  assert.equal(light.steps[0].kind, 'equation');
  assert.deepEqual(light.terminateSpec.condition, { type: 'audioSelf' });
  assert.equal(light.terminateSpec.releaseSec, 0.5);
  assert.equal(c.causes.chime.probabilityExpr.value, 1);
});

test('script error points at the script line, step and column', async () => {
  const dir = await fixture({ 'mappings.ini': { replace: ['script    = EMIT fan.start ; EMIT idleHum.start',
    'script = EMIT fan.start ; EMIT idleHum.strat'] } });
  const e = await oneError(dir, 'mappings.ini', /script: unknown cause 'idleHum.strat'.*did you mean 'idleHum.start'/);
  assert.equal(e.key, 'script');
  const lines = original['mappings.ini'].split('\n');
  assert.match(lines[e.line - 1], /^script\s+= EMIT fan.start/);
});

test('step not allowed on the channel kind', async () => {
  const dir = await fixture({ 'mappings.ini': { replace: ['script    = PLAY /home/doctor/tardis/sounds/tardis_inflight.wav',
    'script = 0.5 FOR 2'] } });
  await oneError(dir, 'mappings.ini', /equation step is not allowed on an audio channel/);
});

test('equation errors are reported with the step', async () => {
  const dir = await fixture({ 'mappings.ini': { replace: ['0.5*Math.exp(-0.12*t)*(1 - Math.cos(2*Math.PI*t/1.6958)) - 0.005*t FOR 0:20',
    '0.5 + 0.5*Math.sine(t) FOR 0:20'] } });
  await oneError(dir, 'mappings.ini', /step 2 '0.5 \+ 0.5\*Math.sine\(t\) FOR 0:20': Math.sine is not an allowed function/);
});

test('terminate referring to an unknown channel; own channel must use channel.self', async () => {
  let dir = await fixture({ 'mappings.ini': { replace: ['terminate = UNTIL audio.self | RELEASE 0.5', 'terminate = UNTIL channel.audio3'] } });
  await oneError(dir, 'mappings.ini', /terminate: unknown channel 'audio3'/);
  dir = await fixture({ 'mappings.ini': { replace: ['terminate = UNTIL audio.self | RELEASE 0.5', 'terminate = UNTIL channel.topLight'] } });
  await oneError(dir, 'mappings.ini', /own channel — use channel.self/);
});

test('ACTIVATE_ / DEACTIVATE_CAUSE take a section or a cause; UNTIL CAUSE names a cause; anything else is an error', async () => {
  let dir = await fixture({ 'mappings.ini': { replace: ['script    = EMIT fan.start ; EMIT idleHum.start',
    'script = ACTIVATE_CAUSE pumpStartCounter ; ACTIVATE_CAUSE pump.started ; DEACTIVATE_CAUSE dusk UNTIL CAUSE dawn ; WAIT 1'] } });
  await loadConfig(dir, { secretsFile: null });
  dir = await fixture({ 'mappings.ini': { replace: ['script    = EMIT fan.start ; EMIT idleHum.start',
    'script = DEACTIVATE_CAUSE nope.nothing ; WAIT 1'] } });
  await oneError(dir, 'mappings.ini', /unknown cause or cause section 'nope.nothing'.*a cause or a \[cause\.\*\] section name/);
  dir = await fixture({ 'mappings.ini': { replace: ['script    = EMIT fan.start ; EMIT idleHum.start',
    'script = DEACTIVATE_CAUSE dusk UNTIL CAUSE dwan ; WAIT 1'] } });
  await oneError(dir, 'mappings.ini', /unknown cause 'dwan'/);
});

test('LOOP over a script that takes no time is rejected', async () => {
  const dir = await fixture({ 'mappings.ini': { replace: ['terminate = UNTIL channel.self | RELEASE 0\n[end.effectlist.startup]',
    'terminate = LOOP 3\n[end.effectlist.startup]'] } });
  await oneError(dir, 'mappings.ini', /would spin/);
});

test('reading a variable nobody sets is an error; SET_VAR makes it valid', async () => {
  let dir = await fixture({ 'mappings.ini': { replace: ['terminate = LOOP 0 | RELEASE 0\n[end.effectlist.fanOn]',
    'terminate = LOOP UNTIL sys.var.tooHot == 0\n[end.effectlist.fanOn]'] } });
  await oneError(dir, 'mappings.ini', /sys.var.tooHot is never set by any SET_VAR/);
  dir = await fixture({ 'mappings.ini': [
    { replace: ['terminate = LOOP 0 | RELEASE 0\n[end.effectlist.fanOn]', 'terminate = LOOP UNTIL sys.var.tooHot == 0\n[end.effectlist.fanOn]'] },
    { replace: ['script    = EMIT fan.start ; EMIT idleHum.start', 'script = SET_VAR tooHot = 1 ; EMIT fan.start ; EMIT idleHum.start'] },
  ] });
  await loadConfig(dir, { secretsFile: null });
});

test('cron probability is an expression over sys.* only', async () => {
  let dir = await fixture({ 'mappings.ini': { replace: ['emitCause = chime.hourly', 'emitCause = chime.hourly\nprobability = sys.time.hour > 7 ? 1 : 0.5'] } });
  await loadConfig(dir, { secretsFile: null });
  dir = await fixture({ 'mappings.ini': { replace: ['emitCause = chime.hourly', 'emitCause = chime.hourly\nprobability = rm.channel.fan.idle'] } });
  await oneError(dir, 'mappings.ini', /probability: rm.\* is not available here/);
});

// ---------------------------------------------------------------- causes & mappings

test('unknown cause type, with suggestion', async () => {
  const dir = await fixture({ 'mappings.ini': { replace: ['type              = logic_function', 'type = logicfunction'] } });
  const errs = await errorsOf(dir);
  assert.match(errs[0].message, /unknown cause type 'logicfunction'.*did you mean 'logic_function'/);
});

test('type-specific checks: a logic line with no emit; the old rule.N form names the migration; bad DS18B20 id', async () => {
  const dir = await fixture({
    'mappings.ini': { replace: ['line.0.emit = pir.motion', ''] },
    'plugins.ini': { replace: ['device.28-5d55d446dc61.name   = wellTemp', 'device.28-xyz.name = wellTemp'] },
  });
  const msgs = (await errorsOf(dir)).map((e) => e.message);
  assert.ok(msgs.some((m) => /missing required key 'line.0.emit'/.test(m)), msgs.join('\n'));
  assert.ok(msgs.some((m) => /'28-xyz' is not a valid device key \(a DS18B20 id/.test(m)), msgs.join('\n'));
  const old = await fixture({ 'mappings.ini': { replace: ['line.0.when = rises\nline.0.emit = pir.motion', 'rule.0.test = active\nrule.0.emitOnEnter = pir.motion'] } });
  await oneError(old, 'mappings.ini', /rule.N.\* .* is replaced by line.N.\* .*migrate-config.mjs/);
});

test('rules: unknown input, input of the wrong kind, input of a disabled plugin', async () => {
  let dir = await fixture({ 'mappings.ini': { replace: ['input              = gpio.pir', 'input = gpio.pri'] } });
  await oneError(dir, 'mappings.ini', /unknown input 'gpio.pri' — did you mean 'gpio.pir'/);
  dir = await fixture({ 'mappings.ini': { replace: ['input              = gpio.pir', 'input = onewire.wellTemp'] } });
  await oneError(dir, 'mappings.ini', /input 'onewire.wellTemp' is a value input; a logic rule needs a logic input/);
  dir = await fixture({ 'plugins.ini': { replace: ['enabled                       = true', 'enabled = false'] } });
  await oneError(dir, 'mappings.ini', /unknown input 'onewire.wellTemp' \(\[plugin.onewire\] is not enabled\)/);
});

test('value rules: what each test needs; transform is an expression of x', async () => {
  const add = (body) => fixture({ 'mappings.ini': { append: `[cause.t]\ntype = value\ninput = system.socTemp\n${body}` } });
  const c = await loadConfig(await add('transform = x * 1.8 + 32\nline.0.when = inside\nline.0.on = leave\nline.0.low = 40\nline.0.high = 60\nline.0.emit = hot'), { secretsFile: null });
  assert.equal(c.causes.t.transformExpr.fn({ x: 100 }), 212);
  await oneError(await add('line.0.when = above\nline.0.emit = a'), 'mappings.ini', /line.0: when = above needs value/);
  await oneError(await add('line.0.when = inside\nline.0.low = 5\nline.0.high = 1\nline.0.emit = a'), 'mappings.ini', /low must be below high/);
  await oneError(await add('line.0.when = rate\nline.0.emit = a'), 'mappings.ini', /needs perSec/);
  await oneError(await add('line.0.when = crossing\nline.0.value = 3\nline.0.on = leave\nline.0.emit = a'), 'mappings.ini', /fires when it happens — on does not apply/);
  await oneError(await add('line.0.when = above\nline.0.value = 3\nline.0.on = enter\nline.0.repeatSec = 5\nline.0.emit = a'), 'mappings.ini', /repeatSec only applies to a level line/);
  await oneError(await add('line.0.when = stale'), 'mappings.ini', /missing required key 'line.0.emit'/);
  await oneError(await add('transform = t * 2\nline.0.when = stale\nline.0.emit = a'), 'mappings.ini', /transform: 't' is only available in equation steps/);
  await oneError(await add('smooth = mean\nsmoothN = 1\nline.0.when = stale\nline.0.emit = a'), 'mappings.ini', /smoothN: must be >= 2/);
});

test('numbered groups must start at 0 without gaps', async () => {
  const dir = await fixture({
    'mappings.ini': { replace: ['dialPatterns.1.pattern   = ^#$\ndialPatterns.1.emitCause = phone.hash',
      'dialPatterns.2.pattern = ^#$\ndialPatterns.2.emitCause = phone.hash'] },
  });
  const errs = await errorsOf(dir);
  assert.ok(errs.some((e) => /without gaps \(expected dialPatterns.1\)/.test(e.message)), JSON.stringify(errs));
});

test('invalid regex in a dial pattern', async () => {
  const dir = await fixture({ 'mappings.ini': { replace: ['dialPatterns.0.pattern   = ^1$', 'dialPatterns.0.pattern = ^(1$'] } });
  await oneError(dir, 'mappings.ini', /invalid regular expression/);
});

test('GPIO pins: reserved, a bad pin number, two pins with one name', async () => {
  const pin = (row) => ({ 'plugins.ini': { replace: ['pin.17.name        = pumpRelay', `pin.17.name        = pumpRelay\n${row}`] } });
  await oneError(await fixture(pin('pin.18.name = spare')), 'plugins.ini', /GPIO 18 \('spare'\) is reserved/);
  await oneError(await fixture(pin('pin.28.name = spare')), 'plugins.ini', /'28' is not a valid pin key \(a BCM GPIO number 0–27\)/);
  await oneError(await fixture(pin('pin.25.name = PIR')), 'plugins.ini', /two pins are named 'pir'/);
});

test('AND-gate / retrigger watching an unknown cause', async () => {
  const dir = await fixture({ 'mappings.ini': { replace: ['condition.0.cause = pir.motion', 'condition.0.cause = pir.motoin'] } });
  await oneError(dir, 'mappings.ini', /watches unknown cause 'pir.motoin'.*did you mean 'pir.motion'/);
});

test('built-in causes cannot be redefined', async () => {
  const dir = await fixture({ 'mappings.ini': { append: '[cause.sys.startup]\ntype = virtual' } });
  await oneError(dir, 'mappings.ini', /built-in cause/);
});

test('mapping to unknown cause or effect list', async () => {
  const dir = await fixture({
    'mappings.ini': [
      { replace: ['cause      = chime.hourly', 'cause = chime.hourley'] },
      { replace: ['effectList = pumpAlarm', 'effectList = pumpAlram'] },
    ],
  });
  const msgs = (await errorsOf(dir)).map((e) => e.message);
  assert.equal(msgs.length, 2, msgs.join('\n'));
  assert.ok(msgs.some((m) => /unknown cause 'chime.hourley'/.test(m)));
  assert.ok(msgs.some((m) => /unknown effect list 'pumpAlram'.*did you mean 'pumpAlarm'/.test(m)));
});

test('CUE: a wait nothing else sends, and two sub-effects waiting on each other, are config errors', async () => {
  const list = (a, b) => `[effectlist.cueTest]\npriority = 5\n[subeffect]\nchannel = logic\nscript = ${a}\nterminate = UNTIL channel.self\n[subeffect]\nchannel = logic\nscript = ${b}\nterminate = UNTIL channel.self\n[end.effectlist.cueTest]`;
  let dir = await fixture({ 'mappings.ini': { append: list('CUE ringing ; WAIT FOR 1', 'WAIT CUE ringin') } });
  await oneError(dir, 'mappings.ini', /no other sub-effect of 'cueTest' sends CUE ringin.*did you mean 'ringing'/);
  dir = await fixture({ 'mappings.ini': { append: list('WAIT CUE b ; CUE a', 'WAIT CUE a ; CUE b') } });
  const errs = await errorsOf(dir);
  assert.equal(errs.length, 2);
  assert.ok(errs.every((e) => /can never be sent/.test(e.message)));
});

test('a cause may start several effect lists: priority order, ties by name; clashes warn; null and repeats are errors', async () => {
  const add = (more) => fixture({ 'mappings.ini': { append: more } });
  const list = (name, prio, ch) => `[effectlist.${name}]\npriority = ${prio}\n[subeffect]\nchannel = ${ch}\nscript = LEVEL 1\nterminate = UNTIL channel.self\n[end.effectlist.${name}]\n`;
  const map = (n, l) => `[mapping.${n}]\ncause = sys.startup\neffectList = ${l}\n`;
  const c = await loadConfig(await add(list('glowB', 50, 'topLight') + list('glowA', 50, 'topLight') + list('glowHigh', 10, 'topLight')
    + map('m1', 'glowB') + map('m2', 'glowA') + map('m3', 'glowHigh')), { secretsFile: null });
  assert.deepEqual(c.mappings['sys.startup'].effectLists, ['startup', 'glowHigh', 'glowA', 'glowB']); // startup is priority 1
  assert.equal(c.mappings['sys.startup'].effectList, 'startup');
  const msgs = c.warnings.map((w) => w.message);
  assert.ok(msgs.some((m) => /starts 'glowA' and 'glowB' at the same priority \(50\) on topLight: decided by name — 'glowA' goes first. Discouraged/.test(m)), msgs.join('\n'));
  assert.ok(msgs.some((m) => /starts 'glowHigh' and 'glowA', which both use topLight: 'glowHigh' \(priority 10\) goes first/.test(m)), msgs.join('\n'));
  await oneError(await add(map('again', 'startup')), 'mappings.ini', /already starts 'startup'/);
  await oneError(await add(map('drop', 'null')), 'mappings.ini', /cannot also start effect lists/);
});

test('a retired [engine] key names its replacement (bootCompleteEffect → map sys.startup)', async () => {
  const dir = await fixture({ 'plugins.ini': { replace: ['[engine]', '[engine]\nbootCompleteEffect = startup'] } });
  await oneError(dir, 'plugins.ini', /bootCompleteEffect is retired: pick the effect list sys\.startup starts/);
});

test('time masks: wrap-around ranges load; bad syntax and out-of-range hours do not', async () => {
  let dir = await fixture({ 'mappings.ini': { replace: ['allowedHours = 7-22', 'allowedHours = 22-6'] } });
  const c = await loadConfig(dir, { secretsFile: null });
  assert.deepEqual(c.timeMasks.daytime.allowedHours, [[22, 6]]);
  dir = await fixture({ 'mappings.ini': { replace: ['allowedHours = 7-22', 'allowedHours = 7-24'] } });
  await oneError(dir, 'mappings.ini', /must be <= 23/);
  dir = await fixture({ 'mappings.ini': { replace: ['allowedHours = 7-22', 'allowedHours = 7 to 22'] } });
  await oneError(dir, 'mappings.ini', /expected '\*' or ranges/);
});

test('many errors are reported together', async () => {
  const dir = await fixture({
    'plugins.ini': [{ replace: ['port    = 8080', 'port = 99999'] }, { replace: ['ch.5.gamma = 2.2', 'ch.5.gamma = 9'] }],
    'mappings.ini': { replace: ['priority = 999', 'priority = 0'] },
  });
  const errs = await errorsOf(dir);
  assert.deepEqual(errs.map((e) => e.file).sort(), ['mappings.ini', 'plugins.ini', 'plugins.ini']);
});

test('a channel label defaults to its name', async () => {
  const dir = await fixture({ 'plugins.ini': { replace: ['ch.7.name  = fan', 'ch.7.name  = fan\nch.12.name = spare'] } });
  const c = await loadConfig(dir, { secretsFile: null });
  assert.equal(c.channels.spare.label, 'spare');
  assert.equal(c.channels.spare.kind, 'pwm'); // default mode
});

// ---------------------------------------------------------------- pooled audio + env() (step 11)

test('audio1 / audio2 are retired with a hint; audio may appear twice in a list', async () => {
  let dir = await fixture({ 'mappings.ini': { replace: ['channel   = audio\nscript    = PLAY /home/doctor/tardis/sounds/Cloister_Bell.wav',
    'channel   = audio1\nscript    = PLAY /home/doctor/tardis/sounds/Cloister_Bell.wav'] } });
  await oneError(dir, 'mappings.ini', /channel 'audio1' no longer exists: use channel = audio/);
  dir = await fixture({ 'mappings.ini': { replace: ['[end.effectlist.pumpAlarm]',
    '[subeffect]\nchannel = audio\nscript = PLAY /home/doctor/tardis/sounds/tardis_hum.wav\nterminate = UNTIL channel.self\n[end.effectlist.pumpAlarm]'] } });
  await loadConfig(dir, { secretsFile: null });
});

test('UNTIL audio.self needs an audio sub-effect in the same list', async () => {
  const dir = await fixture({ 'mappings.ini': { replace: ['terminate = LOOP 0 | RELEASE 0\n[end.effectlist.fanOn]',
    'terminate = UNTIL audio.self\n[end.effectlist.fanOn]'] } });
  await oneError(dir, 'mappings.ini', /UNTIL audio.self needs an audio sub-effect in effect list 'fanOn'/);
});

test('env() file missing: warning when simulated, error with real sound', async () => {
  const envLight = { replace: ['terminate = UNTIL audio.self | RELEASE 0.5\n[subeffect]\n# V3: interior',
    "terminate = UNTIL audio.self | RELEASE 0.5\n[subeffect]\nchannel = southWindow\nscript = env('tardis_takeoff.wav', t) FOR 0:26\nterminate = UNTIL audio.self\n[subeffect]\n# V3: interior"] };
  let dir = await fixture({ 'mappings.ini': envLight });
  const c = await loadConfig(dir, { secretsFile: null }); // no sounds on the PC
  assert.ok(c.warnings.some((w) => /env\('tardis_takeoff.wav'\): sound file not found.*reads 0/.test(w.message)));
  dir = await fixture({ 'mappings.ini': envLight, 'plugins.ini': { replace: ['simulate           = true', 'simulate = false'] } });
  await oneError(dir, 'mappings.ini', /env\('tardis_takeoff.wav'\): sound file not found/);
});

test('sound outputs: one channel per sound.<name> row, its own pool and mixer; HAT + HDMI side by side', async () => {
  const c = await loadConfig(examples, { secretsFile: null });
  const [audio] = c.plugins.alsa.sound;
  assert.deepEqual([audio.key, audio.maxStreams, audio.mixHeadroomDb], ['audio', 3, -6]);
  assert.match(audio.mixer, /Headphone Playback Volume=115/);
  assert.deepEqual([c.channels.audio.kind, c.channels.audio.maxStreams], ['audio', 3]);
  const two = await fixture({ 'plugins.ini': { replace: ['[plugin.alsa]\n', '[plugin.alsa]\nsound.hdmi.device = plughw:CARD=vc4hdmi,DEV=0\nsound.hdmi.maxStreams = 2\n'] },
    'mappings.ini': { append: '[effectlist.both]\npriority = 5\n[subeffect]\nchannel = audio\nscript = PLAY /s/a.wav\nterminate = UNTIL channel.self\n[subeffect]\nchannel = hdmi\nscript = PLAY /s/b.wav\nterminate = UNTIL channel.self\n[subeffect]\nchannel = hdmi\nscript = PLAY /s/c.wav\nterminate = UNTIL channel.self\n[end.effectlist.both]\n' } });
  const c2 = await loadConfig(two, { secretsFile: null });
  assert.deepEqual([c2.channels.hdmi.kind, c2.channels.hdmi.maxStreams], ['audio', 2]);
  const { ResourceManager } = await import('../src/core/resourceManager.js');
  const rm = new ResourceManager({ config: c2, runner: { start: () => ({ stop() {} }) }, logger: createLogger({ level: 'ERROR', stream: { write() {} } }) });
  rm.request('both');
  assert.equal(rm.effectList('both').state, 'active'); // A on the HAT, B and C mixed on HDMI, all at once
  assert.deepEqual([rm.getState().channels.audio.holders.length, rm.getState().channels.hdmi.holders.length], [1, 2]);
  const errs = (await errorsOf(await fixture({ 'plugins.ini': { replace: ['[plugin.alsa]\n', '[plugin.alsa]\nsound.usb.device = x\nsound.usb.mixer = Volume\n'] } }))).map((e) => e.message);
  assert.deepEqual(errs, ['sound.usb: mixer needs card (the ALSA card name for amixer)', "sound.usb.mixer: 'Volume' is not control=value"]);
});

// ---------------------------------------------------------------- step 12: filters; event rules

test('filter keys on any cause, with their cross-checks; effect-list rate limits', async () => {
  let dir = await fixture({ 'mappings.ini': { replace: ['line.0.for  = 0.2\nline.0.emit = pump.started', 'line.0.for  = 0.2\nline.0.emit = pump.started\ncooldownSec = 5\nmaxPerHour = 10\nwhen = sys.time.hour >= 6'] } });
  const c = await loadConfig(dir, { secretsFile: null });
  assert.equal(c.causes.pumpRelay.cooldownSec, 5);
  assert.equal(c.causes.pumpRelay.whenExpr.constant, false);
  assert.equal(c.effectLists.pumpAlarm.cooldownSec, 0); // default
  dir = await fixture({ 'mappings.ini': { replace: ['line.0.for  = 0.2\nline.0.emit = pump.started', 'line.0.for  = 0.2\nline.0.emit = pump.started\ncountN = 3'] } });
  await oneError(dir, 'mappings.ini', /countN needs countWindowSec > 0/);
  dir = await fixture({ 'mappings.ini': { replace: ['line.0.for  = 0.2\nline.0.emit = pump.started', 'line.0.for  = 0.2\nline.0.emit = pump.started\nwhen = rm.channel.nope.idle'] } });
  await oneError(dir, 'mappings.ini', /when: unknown channel 'nope'/);
});

test('event rules and file watches: config checks', async () => {
  const watch = { 'plugins.ini': { append: '[plugin.file]\nwatch.x.path = /run/x.json\nwatch.x.format = json\nwatch.x.field = a.b\nwatch.x.staleSec = 10' } };
  const add = (body, pl = watch) => fixture({ ...pl, 'mappings.ini': { append: `[cause.watch]\ntype = event\ninput = file.x\n${body}` } });
  const c = await loadConfig(await add('line.0.when = equals\nline.0.text = on\nline.0.emit = x.on\nemitOnStale = x.stale\nline.1.when = range\nline.1.min = 3\nline.1.emit = x.on'), { secretsFile: null });
  assert.deepEqual([...c.causes.watch.emits].sort(), ['x.on', 'x.stale']);
  assert.deepEqual({ ...c.inputs['file.x'], source: undefined }, { name: 'x', kind: 'event', unit: '', label: '/run/x.json', path: '/run/x.json', fields: ['value'],
    format: 'json', field: 'a.b', pollSec: 5, staleSec: 10, plugin: 'file', source: undefined });
  await oneError(await add('line.0.when = contains\nline.0.emit = y'), 'mappings.ini', /line.0: when = contains needs text/);
  await oneError(await add('line.0.when = range\nline.0.emit = y'), 'mappings.ini', /line.0: \w+ = range needs min and\/or max/);
  await oneError(await add('where.0.test = range\nemitOnChange = y'), 'mappings.ini', /where.N.\* filter rows are now lines.*migrate-config/);
  await oneError(await add(''), 'mappings.ini', /an event cause needs line.N, emitOnChange or emitOnStale/);
  await oneError(await add('emitOnChange = y', { 'plugins.ini': { append: '[plugin.file]\nwatch.x.path = run/x' } }), 'plugins.ini', /watch.x.path must be an absolute path/);
  // The kind follows the format (decisions.md 2026-12-04): number → a value input; kind counts only for json.
  const kindErrs = await errorsOf(await add('emitOnChange = y', { 'plugins.ini': { append: '[plugin.file]\nwatch.x.path = /x\nwatch.x.format = number' } }));
  assert.ok(kindErrs.some((e) => /input 'file.x' is a value input; an event rule needs an event input/.test(e.message)));
  const lines = await loadConfig(await add('line.0.when = pattern\nline.0.pattern = ERROR\nline.0.emit = x.err',
    { 'plugins.ini': { append: '[plugin.file]\nwatch.x.path = /var/log/x.log\nwatch.x.format = lines\nwatch.x.kind = value' } }), { secretsFile: null });
  assert.equal(lines.inputs['file.x'].kind, 'event'); // kind = value ignored: lines are events
});

test('time masks: cron rows checked; a cause\'s timeMask must exist', async () => {
  let dir = await fixture({ 'mappings.ini': { append: '[timemask.weekends]\nmatch.0.pattern = * * 9-23 * * 0,6\nmatch.1.pattern = 0 0 12 25 12 *' } });
  const c = await loadConfig(dir, { secretsFile: null });
  assert.equal(c.timeMasks.weekends.matchers.length, 2);
  assert.equal(c.timeMasks.weekends.allowedHours, '*'); // the shorthand is optional now
  dir = await fixture({ 'mappings.ini': { append: '[timemask.bad]\nmatch.0.pattern = * * 25 * * *' } });
  await oneError(dir, 'mappings.ini', /match\.0\.pattern '\* \* 25 \* \* \*'/);
  dir = await fixture({ 'mappings.ini': { replace: ['line.0.emit = pir.motion', 'line.0.emit = pir.motion\ntimeMask = dayTime'] } });
  await oneError(dir, 'mappings.ini', /unknown time mask 'dayTime'.*did you mean 'daytime'/);
});

test('logic_function: what each function needs; logic rows: what each test needs', async () => {
  const add = (body) => fixture({ 'mappings.ini': { append: `[cause.f]\ntype = logic_function\ncondition.0.cause = pir.motion\n${body}` } });
  await oneError(await add('function = xor\nemitOnMatch = a'), 'mappings.ini', /function = xor needs windowSec > 0/);
  await oneError(await add('function = retrigger\nemitOnStart = a'), 'mappings.ini', /function = retrigger needs holdSec/);
  await oneError(await add('function = and\nwindowSec = 5'), 'mappings.ini', /needs emitOnMatch and\/or emitOnNoMatch/);
  await loadConfig(await add('function = sequence\nwindowSec = 30\ncondition.1.cause = dusk\nemitOnMatch = a'), { secretsFile: null });
  const logic = (body) => fixture({ 'mappings.ini': { append: `[cause.l]\ntype = logic\ninput = gpio.pir\n${body}` } });
  await oneError(await logic('line.0.when = count\nline.0.windowSec = 60\nline.0.emit = a'), 'mappings.ini', /line.0: when = count needs count/);
  await oneError(await logic('line.0.when = pulse\nline.0.maxMs = 300\nline.0.on = leave\nline.0.emit = a'), 'mappings.ini', /when = pulse fires when it happens — on does not apply/);
  await oneError(await logic('line.0.when = high\nline.0.on = enter\nline.0.emit = a'), 'mappings.ini', /when = high already says when it fires/);
  await oneError(await logic('line.0.when = blink\nline.0.emit = a'), 'mappings.ini', /line.0.when: .*blink/);
});

test('event rules: a field must be one the input has', async () => {
  const dir = await fixture({ 'mappings.ini': { append: '[cause.mail]\ntype = event\ninput = system.socTemp\nemitOnChange = x' } });
  await oneError(dir, 'mappings.ini', /input 'system.socTemp' is a value input; an event rule needs an event input/);
  const add = (body) => fixture({
    'plugins.ini': { append: '[plugin.file]\nwatch.st.path = /run/x.txt' },
    'mappings.ini': { append: `[cause.w]\ntype = event\ninput = file.st\n${body}` },
  });
  await oneError(await add('line.0.field = subject\nline.0.when = equals\nline.0.text = x\nline.0.emit = y'), 'mappings.ini', /input 'file.st' has no field 'subject' .*its fields: value/);
});

test('phones: a sip_phone section names a phone (or *); sip.<phone>.* names one', async () => {
  const sipOn = { replace: ['[plugin.sip]\nenabled     = false', '[plugin.sip]\nenabled     = true\nphone.soft.aor = 200'] };
  const dial = (extra) => fixture({ 'plugins.ini': sipOn, 'mappings.ini': { append: `[cause.dial2]\ntype = sip_phone\n${extra}dialPatterns.0.pattern = ^9$\ndialPatterns.0.emitCause = x.nine` } });
  await oneError(await dial('phone = phnoe\n'), 'mappings.ini', /'phnoe' is not a phone — did you mean 'phone'\? \(phones: soft, phone; or \* for every phone\)/);
  const ok = await loadConfig(await dial('phone = phone\n'), { secretsFile: null });
  assert.equal(ok.causes.dial2.phone, 'phone');
  assert.deepEqual([ok.channels.phone.kind, ok.channels.soft.kind, ok.channels.soft.aor], ['phone', 'phone', '200']);
  assert.ok(ok.inputs['sip.phone'] && ok.inputs['sip.soft']);
  // never contested by the RM: an in-call digit's list must reach the call the menu list holds (bench 2026-11-18)
  assert.equal(ok.channels.phone.conduit, true);
  await oneError(await fixture({ 'plugins.ini': sipOn, 'mappings.ini': { append: '[cause.v]\ntype = virtual\nwhen = sip.phnoe.ringing' } }), 'mappings.ini', /phnoe/);
  await oneError(await fixture({ 'plugins.ini': [sipOn, { replace: ['phone.soft.aor = 200', 'phone.soft.aor = 100'] }] }), 'plugins.ini', /'100' already names phone soft/);
});

test('secret fields of keyed rows: only in the secrets file, joined to the row of the same key; AOR / alias / LAN address checks', async () => {
  // No built-in plugin has one now (phone passwords moved to /config, decisions.md 2026-11-18):
  // a sip manifest with a secret per-phone 'pin' stands in.
  const { BUILTIN_MANIFESTS } = await import('../src/plugins/manifests.js');
  const { f } = await import('../src/core/schema.js');
  const manifests = BUILTIN_MANIFESTS.map((m) => (m.id !== 'sip' ? m : { ...m, schema: { ...m.schema,
    groups: { ...m.schema.groups, phone: { ...m.schema.groups.phone, fields: { ...m.schema.groups.phone.fields, pin: f.string({ secret: true }) } } } } }));
  const sipOn = { replace: ['[plugin.sip]\nenabled     = false', '[plugin.sip]\nenabled     = true'] };
  const load = (dir) => loadConfig(dir, { secretsFile: path.join(dir, 'secrets.ini'), manifests });
  const c = await load(await fixture({ 'plugins.ini': sipOn }, { 'secrets.ini': '[plugin.sip]\nphone.phone.pin = 1234\n' }));
  assert.equal(c.plugins.sip.phone.find((p) => p.key === 'phone').pin, '1234');
  assert.equal(c.channels.phone.pin, undefined); // never copied into the channel
  const errOf = async (d) => (await load(d).then(() => null, (e) => e)).errors.map((e) => e.message).join(' | ');
  assert.match(await errOf(await fixture({}, { 'secrets.ini': '[plugin.sip]\nphone.nope.pin = 1\n' })), /there is no phone\.nope row/);
  assert.match(await errOf(await fixture({ 'plugins.ini': { replace: ['phone.phone.aor  = 100', 'phone.phone.aor  = 100\nphone.phone.pin = oops'] } }, { 'secrets.ini': '' })), /'phone\.phone\.pin' is a secret/);
  assert.match(await errOf(await fixture({}, { 'secrets.ini': '[plugin.sip]\nphone.phone.aor = 9\n' })), /not a secret/);
  const same = await fixture({ 'plugins.ini': { replace: ['[plugin.sip]\nenabled     = false', '[plugin.sip]\nenabled     = true\nlisten.lan.address = 192.168.10.10'] } });
  await oneError(same, 'plugins.ini', /listen\.(lan|ata): 192\.168\.10\.10:5060 is already listen\.(ata|lan)/);
  const all = await fixture({ 'plugins.ini': { replace: ['[plugin.sip]\nenabled     = false', '[plugin.sip]\nenabled     = true\nlisten.lan.address = 0.0.0.0'] } });
  await oneError(all, 'plugins.ini', /0\.0\.0\.0 on port 5060 takes every interface/);
  const other = await loadConfig(await fixture({ 'plugins.ini': { replace: ['[plugin.sip]\nenabled     = false', '[plugin.sip]\nenabled     = true\nlisten.lan.address = 0.0.0.0\nlisten.lan.port = 5070'] } }), { secretsFile: null });
  assert.deepEqual(other.plugins.sip.listen.map((l) => [l.key, l.address, l.port, l.auth]), [['lan', '0.0.0.0', 5070, 'digest'], ['ata', '192.168.10.10', 5060, 'none']]);
  await oneError(await fixture({ 'plugins.ini': [sipOn, { replace: ['phone.phone.aor  = 100', 'phone.phone.aor  = 100@x y'] }] }), 'plugins.ini', /is not an AOR/);
  const clash = await fixture({ 'plugins.ini': [sipOn, { replace: ['phone.phone.aor  = 100', 'phone.phone.aor  = 100\nphone.two.aor = 200\nphone.two.alias = 100'] }] });
  await oneError(clash, 'plugins.ini', /'100' already names phone phone/);
});

test('in.<input> names: known inputs load; a typo is an error with a suggestion', async () => {
  const ok = await fixture({ 'mappings.ini': { replace: ['script    = 1\nterminate = LOOP 0 | RELEASE 0', 'script    = in.onewire.wellTemp > 30 ? 1 : 0 FOR 1\nterminate = LOOP 0 | RELEASE 0'] } });
  await loadConfig(ok, { secretsFile: null });
  const bad = await fixture({ 'mappings.ini': { replace: ['type        = webui_button', 'type        = webui_button\nwhen        = in.gpio.pri.stale'] } });
  await oneError(bad, 'mappings.ini', /when: unknown input 'in\.gpio\.pri'.*gpio\.pir/);
  const bad2 = await fixture({ 'mappings.ini': { replace: ['script    = 1\nterminate = LOOP 0 | RELEASE 0', 'script    = in.gpio.pri FOR 1\nterminate = LOOP 0 | RELEASE 0'] } });
  await oneError(bad2, 'mappings.ini', /unknown input 'gpio\.pri'.*gpio\.pir/);
});

test('startsOff names causes the section emits', async () => {
  const ok = await fixture({ 'mappings.ini': { replace: ['line.1.emit = dawn', 'line.1.emit = dawn\nstartsOff   = dawn'] } });
  const c = await loadConfig(ok, { secretsFile: null });
  assert.deepEqual(c.causes.lightSensor.startsOff, ['dawn']);
  const bad = await fixture({ 'mappings.ini': { replace: ['line.1.emit = dawn', 'line.1.emit = dawn\nstartsOff   = dawn, daylight'] } });
  await oneError(bad, 'mappings.ini', /startsOff: 'daylight' is not a cause this section emits \(it emits: dusk, dawn\)/);
});

test('[config] version: missing, older or newer is refused before anything else, naming what to do', async () => {
  let dir = await fixture({ 'mappings.ini': (t) => t.replace(/^\[config\]\nversion = 7[^\n]*\n/, '') });
  let errs = await errorsOf(dir);
  assert.equal(errs.length, 1, JSON.stringify(errs));
  assert.match(errs[0].message, /no \[config\] version: this engine reads version 7.*migrate-config\.mjs/);
  dir = await fixture({ 'plugins.ini': (t) => t.replace(/^(version = )7/m, "$16") });
  await oneError(dir, 'plugins.ini', /version 6 is older than this engine's 7 — convert it.*migrate-config\.mjs/);
  dir = await fixture({ 'plugins.ini': (t) => t.replace(/^(version = )7/m, "$18") });
  await oneError(dir, 'plugins.ini', /version 8 was written for a newer engine/);
});

test('migrate-config: a version-2 folder (no [config]) converts to 3 and loads; a current one is left alone', async () => {
  const { upgrade, versionOf } = await import('../scripts/migrate-config.mjs');
  const v2 = original['mappings.ini'].replace(/^\[config\]\nversion = 7[^\n]*\n\n/, '')
    .replace('line.0.when = rises\nline.0.emit = pir.motion', 'rule.0.test        = active\nrule.0.emitOnEnter = pir.motion');
  assert.equal(versionOf(v2), 2);
  const r = upgrade(v2, 'mappings.ini');
  assert.deepEqual([r.from, r.to, versionOf(r.text)], [2, 7, 7]);
  assert.match(r.text, /line\.0\.when = rises\nline\.0\.emit = pir\.motion/);
  const dir = await fixture({ 'mappings.ini': () => r.text });
  await loadConfig(dir, { secretsFile: null });
  assert.equal(upgrade(original['mappings.ini'], 'mappings.ini').text, original['mappings.ini']);
});

test('channel = caller: allowed when there is a phone, checked as a phone script; a reserved name', async () => {
  const sipOn = { replace: ['[plugin.sip]\nenabled     = false', '[plugin.sip]\nenabled     = true'] };
  const list = (script) => ({ append: `[effectlist.answerIt]\npriority = 4\n[subeffect]\nchannel = caller\nscript = ${script}\nterminate = UNTIL channel.self\n[end.effectlist.answerIt]` });
  const ok = await loadConfig(await fixture({ 'plugins.ini': sipOn, 'mappings.ini': list('SIP_ANSWER ; WAIT FOR 1 ; HANGUP') }), { secretsFile: null });
  assert.equal(ok.effectLists.answerIt.subeffects[0].channel, 'caller');
  await oneError(await fixture({ 'mappings.ini': list('SIP_ANSWER') }), 'mappings.ini', /channel = caller needs a phone/);
  const errs = await errorsOf(await fixture({ 'plugins.ini': sipOn, 'mappings.ini': list('SET_PWM 1') }));
  assert.ok(errs.length >= 1, 'a light step on a phone is refused');
});
