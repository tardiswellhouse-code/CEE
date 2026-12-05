import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createGpio } from '../src/drivers/gpio.js';
import { createLogger } from '../src/lib/logger.js';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });

/** Fake spawn: gpioget prints `level`; stdbuf/gpiomon stays running with a writable stdout. */
function fakeSpawn({ level = '1' } = {}) {
  const calls = [];
  const monitors = [];
  const spawnFn = (cmd, args) => {
    calls.push([cmd, args]);
    const p = new EventEmitter();
    p.stdout = new PassThrough();
    p.stderr = new PassThrough();
    p.kill = () => { p.killed = true; setImmediate(() => p.emit('close', null, 'SIGTERM')); };
    if (cmd === 'gpioget') {
      setImmediate(() => { p.stdout.end(`${level}\n`); p.emit('close', 0); });
    } else {
      monitors.push(p);
    }
    return p;
  };
  return { spawnFn, calls, monitors };
}
const tick = () => new Promise((r) => setTimeout(r, 10));

test('initial level from gpioget, then edges from gpiomon (under stdbuf -oL)', async () => {
  const f = fakeSpawn({ level: '1' });
  const gpio = createGpio({ enabled: true, logger, spawnFn: f.spawnFn });
  const input = gpio.input({ pin: 17, bias: 'PULL_UP', debounceMs: 10 });
  const changes = [];
  input.on('change', (l) => changes.push(l));
  assert.equal(await input.start(), 1);
  assert.deepEqual(f.calls[0], ['gpioget', ['-c', 'gpiochip0', '--numeric', '-b', 'pull-up', '17']]);
  assert.deepEqual(f.calls[1], ['stdbuf', ['-oL', 'gpiomon', '-c', 'gpiochip0', '-b', 'pull-up', '-e', 'both',
    '-F', '%e %S', '-p', '10ms', '17']]);
  f.monitors[0].stdout.write('2 1763222400.123456789\n1 1763222401.5\n1 1763222401.6\n');
  await tick();
  assert.deepEqual(changes, [0, 1]); // the repeated rising edge is not a change
  input.stop();
});

test('bias NONE disables pulls; garbage lines are ignored', async () => {
  const f = fakeSpawn({ level: '0' });
  const input = createGpio({ enabled: true, logger, spawnFn: f.spawnFn }).input({ pin: 24 });
  const changes = [];
  input.on('change', (l) => changes.push(l));
  await input.start();
  assert.ok(f.calls[0][1].includes('disabled'));
  f.monitors[0].stdout.write('hello\n\n1 99.0\n');
  await tick();
  assert.deepEqual(changes, [1]);
  input.stop();
});

test('if gpiomon dies it is restarted and the level re-read', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fakeSpawn({ level: '1' });
  const input = createGpio({ enabled: true, logger, spawnFn: f.spawnFn }).input({ pin: 23 });
  await new Promise((resolve) => { input.start().then(resolve); t.mock.timers.runAll(); });
  f.monitors[0].emit('close', 1, null);
  t.mock.timers.tick(1000);
  t.mock.timers.runAll();
  await new Promise((r) => setImmediate(r));
  t.mock.timers.runAll();
  await new Promise((r) => setImmediate(r));
  assert.equal(f.monitors.length, 2);
  input.stop();
});

test('gpiomon ended by SIGTERM (systemd stopping the whole service) is not restarted', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fakeSpawn({ level: '1' });
  const input = createGpio({ enabled: true, logger, spawnFn: f.spawnFn }).input({ pin: 23 });
  await new Promise((resolve) => { input.start().then(resolve); t.mock.timers.runAll(); });
  f.monitors[0].emit('close', null, 'SIGTERM');
  t.mock.timers.tick(10000);
  t.mock.timers.runAll();
  await new Promise((r) => setImmediate(r));
  assert.equal(f.monitors.length, 1);
  input.stop();
});

test('mock GPIO: inject levels before and after start', async () => {
  const gpio = createGpio({ enabled: false, logger });
  gpio.inject(17, 1);
  const input = gpio.input({ pin: 17 });
  const changes = [];
  input.on('change', (l) => changes.push(l));
  assert.equal(await input.start(), 1);
  gpio.inject(17, 1);
  gpio.inject(17, 0);
  assert.deepEqual(changes, [0]);
});
