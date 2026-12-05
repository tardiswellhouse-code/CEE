import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startEngine } from '../src/engine.js';
import { createLogger } from '../src/lib/logger.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const examples = path.join(root, 'config', 'examples');
const noSecrets = path.join(root, 'no-such-secrets.ini');

function captureLogger() {
  const entries = [];
  const logger = createLogger({
    level: 'DEBUG',
    stream: { write: (s) => entries.push(JSON.parse(s)) },
  });
  return { entries, logger };
}

test('starts and stops in software-only mode', async () => {
  const { entries, logger } = captureLogger();
  const engine = await startEngine({ configDir: examples, secretsFile: null, logger });
  await Promise.all([engine.stop('test'), engine.stop('test-again')]); // idempotent
  await engine.done;
  const events = entries.map((e) => e.event);
  assert.ok(events.includes('engine.start'));
  assert.ok(events.includes('engine.ready'));
  assert.equal(events.filter((e) => e === 'engine.shutdown').length, 1);
});

test('software mode end to end: startup → hum started, fan watched not driven, a dematerialise lights up', async () => {
  const { entries, logger } = captureLogger();
  const engine = await startEngine({ configDir: examples, secretsFile: null, logger });
  const { rm, pwm, config } = engine;
  const top = config.channels.topLight.channel;
  try {
    await new Promise((r) => setTimeout(r, 300)); // let the 25 ms tick run for a while
    assert.equal(config.channels.fan, undefined); // the fan belongs to the tardis-fan service now
    assert.equal(config.causes.fanStatus.type, 'event');
    assert.equal(config.causes.fanStatus.input, 'file.fanStatus');
    assert.ok(engine.inputs.snapshot().some((i) => i.id === 'gpio.pir' && i.value === 0)); // simulated pin, published at start
    assert.equal(rm.effectList('idleHum').state, 'inactive'); // no sound files on the PC
    assert.ok(entries.some((e) => e.event === 'subeffect.error' && e.effectList === 'idleHum'));
    engine.causeManager.emit('phone.dematerialize', { source: 'test' });
    await new Promise((r) => setTimeout(r, 300));
    const interior = config.channels.interiorLight.channel;
    // V3: interior light full on at takeoff start (on the PC the sound file is missing, so the
    // sound ends at once and both lights are already in their 0.5 s release by now).
    assert.ok(pwm.writes.some((w) => w.channel === interior && w.duty === 4095));
    const topWrites = pwm.writes.filter((w) => w.channel === top);
    assert.ok(topWrites.every((w) => w.duty === 0), 'top light stays dark through the opening crash');
  } finally {
    await engine.stop('test'); // always: a running engine would keep the test process alive
  }
  assert.equal(rm.effectList('phone.dematerialize').state, 'inactive');
  assert.equal(pwm.getDuty(top), 0); // shutdown placeholder safe state: everything off
});

test('sys.startup fires after engine.ready; sys.shutdown on stop', async () => {
  const { entries, logger } = captureLogger();
  const requests = [];
  const rmStub = { isBusy: () => false, request: (n, info) => requests.push([n, info.cause]) };
  const engine = await startEngine({ configDir: examples, secretsFile: null, logger, rmStub });
  assert.deepEqual(requests, [['startup', 'sys.startup']]);
  await engine.stop('test');
  const events = entries.map((e) => e.event);
  assert.ok(events.indexOf('engine.ready') < events.indexOf('cause.fired'));
  // sys.shutdown is not mapped in the example config: routed and logged as unmapped.
  assert.ok(entries.some((e) => e.event === 'cause.unmapped' && e.cause === 'sys.shutdown'));
});

test('refuses to start without a config directory', async () => {
  const { logger } = captureLogger();
  await assert.rejects(
    startEngine({ configDir: path.join(root, 'no-such-dir'), secretsFile: null, logger }),
    /config directory not found/,
  );
});

test('CLI --once runs end to end and exits 0', async () => {
  const child = spawn(process.execPath, ['src/engine.js', '--once', '--config', examples, '--secrets', noSecrets], {
    cwd: root,
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 0);
  const events = out.trim().split('\n').map((l) => JSON.parse(l).event);
  assert.equal(events[0], 'engine.start');
  assert.equal(events.at(-1), 'engine.shutdown');
});

test('CLI without --config exits 2', async () => {
  const env = { ...process.env };
  delete env.TARDIS_CONFIG_DIR;
  const child = spawn(process.execPath, ['src/engine.js', '--once'], { cwd: root, env });
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 2);
});

test('CLI with an invalid config logs every error and exits 1', async () => {
  const { mkdtemp, cp, appendFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(path.join(tmpdir(), 'tardis-badcfg-'));
  try {
    await cp(examples, dir, { recursive: true });
    await appendFile(path.join(dir, 'plugins.ini'), '\n[plugin.nope]\nenabled = true\n[hardware]\n');
    const child = spawn(process.execPath, ['src/engine.js', '--once', '--config', dir, '--secrets', noSecrets], { cwd: root });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    const code = await new Promise((resolve) => child.on('exit', resolve));
    assert.equal(code, 1);
    const entries = out.trim().split('\n').map((l) => JSON.parse(l));
    const configErrors = entries.filter((e) => e.event === 'config.error');
    assert.equal(configErrors.length, 2);
    assert.ok(configErrors.every((e) => e.file === 'plugins.ini' && e.line > 0));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('UNTIL CAUSE end to end: a light held until a cause; that cause turns it off (| OFF); an unknown cause is a config error', async () => {
  const { mkdtemp, readFile, writeFile, rm: rmDir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { loadConfig } = await import('../src/core/configLoader.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'tardis-uc-'));
  const list = (end) => `
[cause.glow.on]
type = virtual
[cause.glow.off]
type = virtual
[mapping.glow.on]
cause      = glow.on
effectList = glow
[effectlist.glow]
priority         = 700
preemptionPolicy = RESTART_WHEN_CLEAR
[subeffect]
channel   = topLight
script    = 1
terminate = UNTIL CAUSE ${end} | OFF
[end.effectlist.glow]
`;
  await writeFile(path.join(dir, 'plugins.ini'), await readFile(path.join(examples, 'plugins.ini'), 'utf8'));
  await writeFile(path.join(dir, 'mappings.ini'), `${await readFile(path.join(examples, 'mappings.ini'), 'utf8')}${list('glow.nope')}`);
  const err = await loadConfig(dir, { secretsFile: null }).then(() => null, (e) => e);
  assert.ok(err?.errors.some((e) => /unknown cause 'glow.nope'/.test(e.message)), JSON.stringify(err?.errors));
  await writeFile(path.join(dir, 'mappings.ini'), `${await readFile(path.join(examples, 'mappings.ini'), 'utf8')}${list('glow.off')}`);
  const { logger } = captureLogger();
  const engine = await startEngine({ configDir: dir, secretsFile: null, logger });
  const top = engine.config.channels.topLight.channel;
  try {
    engine.causeManager.emit('glow.on', { source: 'test' });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(engine.rm.effectList('glow').state, 'active'); // the script ended; the light holds
    assert.equal(engine.pwm.getDuty(top), 4095);
    engine.causeManager.emit('glow.off', { source: 'test' }); // unmapped: only ends the light
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(engine.rm.effectList('glow').state, 'inactive');
    assert.equal(engine.pwm.getDuty(top), 0);
  } finally {
    await engine.stop('test');
    await rmDir(dir, { recursive: true, force: true });
  }
});
