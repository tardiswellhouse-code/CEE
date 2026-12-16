// Engine v2 inputs and rules: the inputs registry, the logic / value / event rules, and the
// plugins that publish inputs (gpio, onewire, file, syslog).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInputs } from '../src/core/inputs.js';
import { createLogic, createValue, createEvent, rowPasses, compileRow } from '../src/causes/rules.js';
import { ruleTest, registerRuleTest, ruleTestNames } from '../src/causes/ruleTests.js';
import { createFileWatch, getField } from '../src/plugins/file/watch.js';
import { compileExpr } from '../src/core/expr.js';
import * as builtin from '../src/plugins/builtin.js';
import { createLogger } from '../src/lib/logger.js';
import { rowToLines } from '../scripts/migrate-rule-lines.mjs';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });
let dir;
before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'tardis-rules-')); });
after(() => rm(dir, { recursive: true, force: true }));

function fakeCm() {
  const emitted = [];
  return { emitted, names: () => emitted.map((e) => e[0]), emit: (name, info) => emitted.push([name, info.section]), isActive: () => true };
}
const registry = (defs) => createInputs({ config: { inputs: defs }, logger });
const LOGIC = { 'gpio.pump': { kind: 'logic', plugin: 'gpio' } };
const VALUE = { 'onewire.well': { kind: 'value', plugin: 'onewire', unit: '°C' } };
const EVENT = { 'syslog.messages': { kind: 'event', plugin: 'syslog' } };

/** A plugin context like the host's, for one plugin. */
function ctxFor(id, inputs, { config = {}, defs = {}, simulate = true } = {}) {
  const services = {};
  return {
    id, config, engine: { simulate }, simulate, logger,
    fullConfig: { inputs: defs, causes: {} },
    input: (name) => inputs.handle(`${id}.${name}`),
    provide: (n, s) => { services[n] = s; },
    service: (n) => services[n],
    services,
  };
}

// ------------------------------------------------------------------ the registry

test('inputs registry: update / event / stale reach subscribers; snapshot; unknown input throws', () => {
  const inputs = registry({ ...LOGIC, ...EVENT });
  const seen = [];
  inputs.subscribe('gpio.pump', (m) => seen.push(['pump', m.type, m.value, m.stale]));
  inputs.subscribe('syslog.messages', (m) => seen.push(['log', m.type, m.value]));
  const pump = inputs.handle('gpio.pump');
  pump.update(1);
  pump.update(1); // no change: logic inputs only notify changes
  pump.stale(true, 'gone');
  pump.stale(true, 'still gone');
  pump.update(1); // fresh again (same level, but no longer stale)
  inputs.handle('syslog.messages').event({ value: 'hello', address: '10.0.0.1' });
  assert.deepEqual(seen, [['pump', 'value', 1, false], ['pump', 'stale', 1, true], ['pump', 'stale', 1, false], ['pump', 'value', 1, false], ['log', 'event', 'hello']]);
  const snap = inputs.snapshot().find((i) => i.id === 'gpio.pump');
  assert.equal(snap.value, 1);
  assert.equal(snap.stale, false);
  assert.ok(snap.updatedAt > 0);
  assert.throws(() => inputs.handle('gpio.nope'), /no input 'gpio.nope'/);
});

// ------------------------------------------------------------------ logic

/**
 * The old row form (test, emitOnEnter / Leave / WhileIn, holdMs / holdSec) → line.N lines, through the
 * migration itself (scripts/migrate-rule-lines.mjs): these tests also show the migration keeps behaviour.
 */
function linesOf(rule, rows) {
  return rows.flatMap((r) => rowToLines(rule, Object.fromEntries(Object.entries(r).filter(([, v]) => v !== '' && v !== undefined).map(([k, v]) => [k, { value: v }])))
    .map((l) => ({ when: l.when, on: l.on, for: l.for ?? 0, emit: l.emit, repeatSec: Number(l.repeatSec ?? 0), ...Object.fromEntries(l.params.map(([k, v]) => [k, v.value])) })));
}
const logicCfg = (...rows) => ({ input: 'gpio.pump', line: linesOf('logic', rows) });

test('logic: the level at start is not an edge; rising and falling emit', () => {
  const inputs = registry(LOGIC);
  const pump = inputs.handle('gpio.pump');
  pump.update(0);
  const cm = fakeCm();
  const r = createLogic({ name: 'pumpRelay', cfg: logicCfg({ test: 'active', emitOnEnter: 'pump.started', emitOnLeave: 'pump.stopped' }), cm, inputs, logger });
  r.start();
  assert.equal(r.level, 0);
  pump.update(1);
  pump.update(0);
  assert.deepEqual(cm.emitted, [['pump.started', 'pumpRelay'], ['pump.stopped', 'pumpRelay']]);
  r.stop();
  pump.update(1);
  assert.equal(cm.emitted.length, 2); // unsubscribed
});

test('logic holdMs: a level must persist; a bounce back cancels it (also a held button press)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const inputs = registry(LOGIC);
  const pin = inputs.handle('gpio.pump');
  const cm = fakeCm();
  const r = createLogic({ name: 'light', cfg: logicCfg({ test: 'active', holdMs: 30000, emitOnEnter: 'dusk', emitOnLeave: 'dawn' }), cm, inputs, logger });
  r.start();
  pin.update(0); // first reading seeds (no input value at start)
  pin.update(1);
  t.mock.timers.tick(10000);
  pin.update(0); // a car's headlights: back before 30 s
  t.mock.timers.tick(60000);
  assert.deepEqual(cm.names(), []);
  pin.update(1);
  t.mock.timers.tick(30000);
  assert.deepEqual(cm.names(), ['dusk']);
});

test('logic emitWhileHigh repeats every repeatSec from the start level', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const inputs = registry(LOGIC);
  inputs.handle('gpio.pump').update(1);
  const cm = fakeCm();
  const r = createLogic({ name: 'pumpRelay', cfg: logicCfg({ test: 'active', emitWhileIn: 'pump.running', repeatSec: 60 }), cm, inputs, logger });
  r.start();
  t.mock.timers.tick(125000);
  assert.deepEqual(cm.names(), ['pump.running', 'pump.running', 'pump.running']); // on the seed, then at 60 and 120 s
  inputs.handle('gpio.pump').update(0);
  t.mock.timers.tick(120000);
  assert.equal(cm.names().length, 3);
  r.stop();
});

// ------------------------------------------------------------------ value

const rule = (o) => ({ tolerance: 0, hysteresis: 0, direction: 'both', holdSec: 0, emitOnEnter: '', emitOnLeave: '', emitWhileIn: '', repeatSec: 0, ...o });
function valueRule(rules, { smooth = 'none', smoothN = 5, transform = '', mono } = {}) {
  const inputs = registry(VALUE);
  const cm = fakeCm();
  const r = createValue({ name: 'temp', cm, inputs, logger, mono,
    cfg: { input: 'onewire.well', smooth, smoothN, line: linesOf('value', rules), transformExpr: transform ? compileExpr(transform, { allowX: true, allowRm: false }) : null } });
  r.start();
  const h = inputs.handle('onewire.well');
  return { cm, r, feed: (...xs) => xs.forEach((x) => h.update(x)), h };
}

test('value below: the first reading seeds; enter at the value, leave hysteresis beyond it', () => {
  const { cm, feed } = valueRule([rule({ test: 'below', value: 3, hysteresis: 0.5, emitOnEnter: 'freezing', emitOnLeave: 'thawed' })]);
  feed(2); // seed: already below — no edge
  feed(3.2, 3.4, 2.9); // 3.2 and 3.4 are inside the band (< 3.5): still "below"
  feed(3.6, 2.99, 3.01, 2.98); // leaves at 3.6, enters at 2.99, stays
  assert.deepEqual(cm.names(), ['thawed', 'freezing']);
});

/** A value test's in / out for one reading, straight from the registry. */
function stateOf(test, row, x, was) {
  let got = null;
  const h = ruleTest('value', test).create(row, { setState: (s) => (got = s), isIn: () => was, now: () => 0, fire() {}, setTimer() {}, clearTimer() {} });
  h.onValue(x);
  return got;
}

test('value: above, inside, outside, equals with tolerance', () => {
  assert.equal(stateOf('above', { value: 10 }, 10, false), true);
  assert.equal(stateOf('above', { value: 10, hysteresis: 1 }, 9.5, true), true);
  assert.equal(stateOf('above', { value: 10, hysteresis: 1 }, 8.9, true), false);
  assert.equal(stateOf('inside', { low: 5, high: 10 }, 4.9, false), false);
  assert.equal(stateOf('inside', { low: 5, high: 10, hysteresis: 1 }, 4.5, true), true);
  assert.equal(stateOf('outside', { low: 5, high: 10 }, 11, false), true);
  assert.equal(stateOf('outside', { low: 5, high: 10, hysteresis: 1 }, 9.5, true), true); // not yet back inside by 1
  assert.equal(stateOf('outside', { low: 5, high: 10, hysteresis: 1 }, 8, true), false);
  assert.equal(stateOf('equals', { value: 20, tolerance: 0.5 }, 20.4, false), true);
  assert.equal(stateOf('equals', { value: 20, tolerance: 0.5 }, 20.6, false), false);
});

test('value crossing: an edge in the chosen direction; emitWhileIn on entering and every repeatSec', (t) => {
  const { cm, feed } = valueRule([
    rule({ test: 'crossing', value: 50, direction: 'rising', emitOnEnter: 'hot' }),
    rule({ test: 'crossing', value: 50, direction: 'both', emitOnEnter: 'crossed' }),
  ]);
  feed(40, 55, 45, 60);
  assert.deepEqual(cm.names(), ['hot', 'crossed', 'crossed', 'hot', 'crossed']);

  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const w = valueRule([rule({ test: 'above', value: 30, emitWhileIn: 'stillHot', repeatSec: 60 })]);
  w.feed(20, 35);
  t.mock.timers.tick(130000);
  w.feed(25);
  t.mock.timers.tick(120000);
  assert.deepEqual(w.cm.names(), ['stillHot', 'stillHot', 'stillHot']);
  w.r.stop();
});

test('value rate (per second, by direction) and change (moved by N since the last emit)', () => {
  let now = 0;
  const { cm, feed } = valueRule([
    rule({ test: 'rate', perSec: 0.1, direction: 'rising', emitOnEnter: 'heatingFast', emitOnLeave: 'steady' }),
    rule({ test: 'change', value: 2, emitOnEnter: 'moved' }),
  ], { mono: () => (now += 10000) }); // a reading every 10 s
  feed(20, 20.5, 22.5, 23, 23.1); // rates 0.05, 0.2, 0.05, 0.01 /s
  assert.deepEqual(cm.names(), ['heatingFast', 'moved', 'steady']); // 22.5 is +2.5 from 20; 23.1 only +0.6 since
});

test('value holdSec: the new state must persist; stale test follows the input', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { cm, feed, h } = valueRule([
    rule({ test: 'above', value: 10, holdSec: 60, emitOnEnter: 'hot' }),
    rule({ test: 'stale', emitOnEnter: 'sensorLost', emitOnLeave: 'sensorBack' }),
  ]);
  feed(5, 12);
  t.mock.timers.tick(30000);
  feed(8); // back before 60 s
  t.mock.timers.tick(60000);
  feed(12);
  t.mock.timers.tick(60000);
  h.stale(true, 'DS18B20 not on the bus');
  feed(12); // a good reading clears it
  assert.deepEqual(cm.names(), ['hot', 'sensorLost', 'sensorBack']);
});

test('value transform (x) then smoothing (mean / median of the last N)', () => {
  const f = valueRule([rule({ test: 'above', value: 100, emitOnEnter: 'boiling' })], { transform: 'x * 1.8 + 32' });
  f.feed(30, 40); // 86 °F, 104 °F
  assert.deepEqual(f.cm.names(), ['boiling']);
  const m = valueRule([rule({ test: 'above', value: 50, emitOnEnter: 'high' })], { smooth: 'median', smoothN: 3 });
  m.feed(10, 90, 10, 10, 90, 90); // medians 10, 50(2 readings: mean of 10 and 90), 10, 10, 10, 90
  assert.deepEqual(m.cm.names(), ['high', 'high']);
  const mean = valueRule([rule({ test: 'above', value: 50, emitOnEnter: 'high' })], { smooth: 'mean', smoothN: 2 });
  mean.feed(10, 80, 30); // 10, 45, 55
  assert.deepEqual(mean.cm.names(), ['high']);
});

// ------------------------------------------------------------------ event

// rule.N / where.N rows: ft({ equals | pattern | min / max }) picks the matching test
const eventCfg = ({ match = [], ...o }) => ({ input: 'syslog.messages', emitOnChange: '', emitOnStale: '', emitOnFresh: '',
  line: match.map(({ test, emitCause, ...r }) => ({ ...r, when: test, emit: emitCause })), ...o });
const ft = ({ equals, pattern, min, max, ...o }) => ({ field: 'value', ...o,
  ...(equals !== undefined ? { test: 'equals', text: equals } : pattern !== undefined ? { test: 'pattern', pattern } : { test: 'range', min, max }) });

test('event: lines naming the same cause must all pass (AND); different causes fire on their own; a missing field passes min / max', () => {
  const inputs = registry(EVENT);
  const cm = fakeCm();
  const ata = createEvent({ name: 'ata', cm, inputs, logger, cfg: eventCfg({ match: [
    ft({ pattern: 'Cannot find gateway', emitCause: 'ata.networkError' }),
    ft({ pattern: 'Account \\d+ Registered', emitCause: 'ata.registered' }),
    ft({ field: 'address', equals: '192.168.10.24', emitCause: 'ata.networkError' }),
    ft({ field: 'severity', max: 6, emitCause: 'ata.registered' }),
  ] }) });
  ata.start();
  const h = inputs.handle('syslog.messages');
  h.event({ value: 'NetworkMonitor::run, Cannot find gateway c0a80a01!', address: '192.168.10.24', severity: 3 });
  h.event({ value: 'Cannot find gateway', address: '192.168.10.99', severity: 3 }); // wrong sender
  h.event({ value: 'Account 0 Registered', address: '192.168.10.24', severity: 7 }); // debug: above max 6
  h.event({ value: 'Account 3 Registered, no severity', address: '192.168.10.99', severity: null }); // unknown passes; address is only networkError's
  assert.deepEqual(cm.emitted, [['ata.networkError', 'ata'], ['ata.registered', 'ata']]);
  assert.equal(rowPasses(compileRow(ft({ field: 'a.b', min: 3 })), { a: { b: 2 } }), false);
  assert.equal(rowPasses(compileRow(ft({ equals: 'on' })), { value: 'on' }), true);
});

test('event: the value at start only seeds; emitOnChange; stale and fresh', () => {
  const inputs = registry({ 'file.fan': { kind: 'event', plugin: 'file' } });
  const cm = fakeCm();
  const r = createEvent({ name: 'fanStatus', cm, inputs, logger, cfg: eventCfg({ input: 'file.fan', emitOnChange: 'fan.changed',
    emitOnStale: 'fan.serviceDown', emitOnFresh: 'fan.serviceUp',
    match: [ft({ equals: 'on', emitCause: 'fan.on' }), ft({ equals: 'off', emitCause: 'fan.off' })] }) });
  r.start();
  const h = inputs.handle('file.fan');
  h.event({ value: 'on', initial: true });
  h.event({ value: 'off' });
  h.stale(true, 'not modified for over 30 s');
  h.event({ value: 'on' });
  assert.deepEqual(cm.names(), ['fan.changed', 'fan.off', 'fan.serviceDown', 'fan.serviceUp', 'fan.changed', 'fan.on']);
});

// ------------------------------------------------------------------ plugins that publish inputs

test('gpio plugin: active LOW inverts; the level at start is published', async () => {
  const defs = { 'gpio.pump': { kind: 'logic', plugin: 'gpio', pin: 17, bias: 'PULL_UP', activeState: 'LOW', debounceMs: 20 } };
  const inputs = registry(defs);
  const ctx = ctxFor('gpio', inputs, { config: { chip: 'gpiochip0' }, defs });
  const p = builtin.gpio.create(ctx);
  await p.init();
  const g = ctx.services.gpio;
  assert.equal(inputs.current('gpio.pump').value, 1); // mock pins read 0 = contact closed = active
  g.inject(17, 1);
  assert.equal(inputs.current('gpio.pump').value, 0);
  p.stop();
});

test('onewire plugin: one poll per device for every rule; offset; a read error makes the input stale', async (t) => {
  const defs = { 'onewire.well': { kind: 'value', plugin: 'onewire', unit: '°C', device: '28-5d55d446dc61', offset: -0.5 } };
  const inputs = registry(defs);
  const ctx = ctxFor('onewire', inputs, { config: { pollSec: 60 }, defs });
  const p = builtin.onewire.create(ctx);
  p.init();
  const reads = [];
  const values = [20, new Error('DS18B20 28-5d55d446dc61: not on the 1-Wire bus'), 21];
  ctx.services.sensors.read = async (kind, device) => { reads.push([kind, device]); const v = values.shift(); if (v instanceof Error) throw v; return v; };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  p.start();
  const settle = () => new Promise((r) => setImmediate(r));
  await settle();
  assert.equal(inputs.current('onewire.well').value, 19.5);
  t.mock.timers.tick(60000);
  await settle();
  assert.equal(inputs.current('onewire.well').stale, true);
  t.mock.timers.tick(60000);
  await settle();
  assert.deepEqual([inputs.current('onewire.well').value, inputs.current('onewire.well').stale], [20.5, false]);
  assert.deepEqual(reads, [['ds18b20', '28-5d55d446dc61'], ['ds18b20', '28-5d55d446dc61'], ['ds18b20', '28-5d55d446dc61']]);
  p.stop();
});

// ------------------------------------------------------------------ file watches (file plugin)

const watchDef = (o) => ({ kind: 'event', format: 'text', field: '', pollSec: 5, staleSec: 0, ...o });
function watch(def, extra = {}) {
  const inputs = registry({ 'file.w': { ...def, plugin: 'file' } });
  const events = [];
  inputs.subscribe('file.w', (m) => events.push(m.type === 'event' ? [m.value, m.payload.initial === true] : [m.type, m.stale]));
  const w = createFileWatch({ def, input: inputs.handle('file.w'), logger, ...extra });
  return { w, events, inputs };
}

test('file watch, format lines: follows the file like tail -f (decisions.md 2026-12-04)', async () => {
  const { appendFile, writeFile: put, rename } = await import('node:fs/promises');
  const file = path.join(dir, 'app.log');
  await put(file, 'old 1\nold 2\n');
  const { w, events } = watch(watchDef({ path: file, format: 'lines' }));
  await w.poll(); // at start: the end of the file — old lines are not replayed
  assert.deepEqual(events, []);
  await appendFile(file, 'ERROR disk full\r\nok\npart');
  await w.poll(); // two whole lines (CRLF too); the unfinished one waits
  assert.deepEqual(events, [['ERROR disk full', false], ['ok', false]]);
  await appendFile(file, 'ial line\n\n');
  await w.poll(); // the rest of it arrives; an empty line is not an event
  assert.deepEqual(events.slice(2), [['partial line', false]]);
  await put(file, 'after emptying\n'); // shorter than where we were: emptied and rewritten → from its start
  await w.poll();
  assert.deepEqual(events.slice(3), [['after emptying', false]]);
  const next = path.join(dir, 'app.log.new');
  await put(next, 'rotated 1\n');
  await rename(next, file); // replaced by a new file (another inode) → from its start
  await w.poll();
  assert.deepEqual(events.slice(4), [['rotated 1', false]]);
});

test('file watch, format lines: a file that appears after start is read whole', async () => {
  const { writeFile: put } = await import('node:fs/promises');
  const file = path.join(dir, 'later.log');
  const { w, events } = watch(watchDef({ path: file, format: 'lines' }));
  await w.poll(); // missing
  await put(file, 'first\nsecond\n');
  await w.poll();
  assert.deepEqual(events.filter((e) => typeof e[0] === 'string' && e[0] !== 'stale'), [['first', false], ['second', false]]);
});

test('file watch: json field; an event per new value, the first marked initial', async () => {
  const file = path.join(dir, 'fan.json');
  const { w, events } = watch(watchDef({ path: file, format: 'json', field: 'fan' }));
  await writeFile(file, JSON.stringify({ fan: 'on' }));
  await w.poll();
  await writeFile(file, JSON.stringify({ fan: 'off' }));
  await w.poll();
  await w.poll(); // still off: no event
  await writeFile(file, JSON.stringify({ fan: 'on', reason: 'enclosure 46 °C' }));
  await w.poll();
  assert.deepEqual(events, [['on', true], ['off', false], ['on', false]]);
  assert.equal(getField({ a: { b: { c: 3 } } }, 'a.b.c'), 3);
  assert.equal(getField({ a: 1 }, 'a.__proto__'), undefined);
});

test('file watch: stale when missing or not modified for staleSec; fresh again on a new write', async () => {
  const file = path.join(dir, 'status.json');
  let now = Date.now();
  const { w, events } = watch(watchDef({ path: file, format: 'json', field: 'fan', staleSec: 30 }), { clock: () => now });
  await w.poll(); // missing at start: a fault, reported
  await w.poll();
  await writeFile(file, JSON.stringify({ fan: 'on' }));
  await w.poll();
  now += 31_000; // the service stopped updating
  await w.poll();
  assert.deepEqual(events, [['stale', true], ['stale', false], ['on', true], ['stale', true]]);
});

test('file watch: staleness uses a monotonic clock — a wall-clock jump (NTP after boot) is not staleness', async () => {
  const file = path.join(dir, 'jump.json');
  let wall = Date.now();
  let mono = 1000;
  const { w, events } = watch(watchDef({ path: file, format: 'json', field: 'fan', staleSec: 30 }), { clock: () => wall, mono: () => mono });
  await writeFile(file, JSON.stringify({ fan: 'off' }));
  await w.poll();
  wall += 10 * 60_000; // NTP: the wall clock jumps 10 min forward
  mono += 5000;
  await w.poll();
  const t = new Date(Date.now() + 1000);
  await utimes(file, t, t);
  mono += 5000;
  await w.poll();
  mono += 31_000; // then really stops
  await w.poll();
  assert.deepEqual(events, [['off', true], ['stale', true]]);
});

test('file watch: a value input publishes numbers; unreadable values are skipped', async () => {
  const file = path.join(dir, 'n.txt');
  const { w, inputs } = watch(watchDef({ path: file, kind: 'value', format: 'number' }));
  await writeFile(file, '41\n');
  await w.poll();
  await writeFile(file, 'garbage');
  await w.poll();
  assert.equal(inputs.current('file.w').value, 41);
  await writeFile(file, '42');
  await w.poll();
  assert.equal(inputs.current('file.w').value, 42);
});

// ------------------------------------------------------------------ syslog plugin → event rule

test('syslog plugin: each line is an event with text, address and severity', () => {
  const defs = { 'syslog.messages': { kind: 'event', plugin: 'syslog' } };
  const inputs = registry(defs);
  const ctx = ctxFor('syslog', inputs, { config: { udpPort: 5140, bindAddress: '0.0.0.0' }, defs });
  const p = builtin.syslog.create(ctx);
  p.init();
  const got = [];
  inputs.subscribe('syslog.messages', (m) => got.push(m.payload));
  ctx.services.syslog.inject('HT801 [c0:74:ad:ed:8d:01] [1.0.65.3] GS_ATA: USER.ERR    NetworkMonitor::run, Cannot find gateway\n', '192.168.10.24');
  assert.equal(got.length, 1);
  assert.match(got[0].value, /Cannot find gateway/);
  assert.equal(got[0].address, '192.168.10.24');
  assert.equal(got[0].severity, 3);
});

test('syslog plugin: a source row is its own input, syslog.<source>, with only the lines it picks', () => {
  const defs = { 'syslog.messages': { kind: 'event', plugin: 'syslog' }, 'syslog.ata': { kind: 'event', plugin: 'syslog' } };
  const inputs = registry(defs);
  const ctx = ctxFor('syslog', inputs, { config: { udpPort: 5140, bindAddress: '0.0.0.0',
    source: [{ key: 'ata', address: '192.168.10.0/24', severity: 'err, info', hostname: '', app: 'GS_ATA', facility: '' }] }, defs });
  const p = builtin.syslog.create(ctx);
  p.init();
  const all = [];
  const ata = [];
  inputs.subscribe('syslog.messages', (m) => all.push(m.payload));
  inputs.subscribe('syslog.ata', (m) => ata.push(m.payload));
  const line = (sev) => `HT801 [c0:74:ad:ed:8d:01] [1.0.65.3] GS_ATA: USER.${sev}    x\n`;
  ctx.services.syslog.inject(line('ERR'), '192.168.10.24');
  ctx.services.syslog.inject(line('DEBUG'), '192.168.10.24'); // a level it does not take
  ctx.services.syslog.inject(line('INFO'), '10.10.42.1'); // another sender
  assert.equal(all.length, 3);
  assert.deepEqual(ata.map((m) => [m.severity, m.hostname, m.app]), [[3, 'HT801', 'GS_ATA']]);
});

// ------------------------------------------------------------------ logic tests beyond active / inactive

function logicRig(t, ...rows) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const inputs = registry(LOGIC);
  const h = inputs.handle('gpio.pump');
  h.update(0);
  const cm = fakeCm();
  const r = createLogic({ name: 'pir', cfg: logicCfg(...rows), cm, inputs, logger, mono: () => clock.now });
  const clock = { now: 0 };
  r.start();
  const pulse = (ms) => { h.update(1); clock.now += ms; t.mock.timers.tick(ms); h.update(0); };
  return { cm, r, h, clock, pulse };
}

test('logic retrigger: in at the first activation, each one extends holdSec, out when quiet (occupancy)', (t) => {
  const { cm, r, clock, pulse } = logicRig(t, { test: 'retrigger', holdSec: 120, emitOnEnter: 'occupied', emitOnLeave: 'vacant' });
  pulse(2000);
  t.mock.timers.tick(100000);
  clock.now += 100000;
  pulse(2000); // still there: extends
  t.mock.timers.tick(100000);
  assert.deepEqual(cm.names(), ['occupied']);
  t.mock.timers.tick(30000);
  assert.deepEqual(cm.names(), ['occupied', 'vacant']);
  r.stop();
});

test('logic count: N activations within windowSec fire once, then counting starts afresh', (t) => {
  const { cm, r, clock, pulse } = logicRig(t, { test: 'count', count: 3, windowSec: 600, emitOnEnter: 'pump.excessive' });
  for (let i = 0; i < 2; i++) { pulse(1000); clock.now += 400000; } // 2 in the first window…
  pulse(1000); // …the first has dropped out: only 2 in the last 600 s
  assert.deepEqual(cm.names(), []);
  pulse(1000);
  assert.deepEqual(cm.names(), ['pump.excessive']);
  pulse(1000);
  assert.deepEqual(cm.names(), ['pump.excessive']);
  r.stop();
});

test('logic pulse: a short press fires, a long one does not', (t) => {
  const { cm, r, pulse } = logicRig(t, { test: 'pulse', maxMs: 500, emitOnEnter: 'tap' }, { test: 'active', holdMs: 2000, emitOnEnter: 'held' });
  pulse(200);
  pulse(3000);
  assert.deepEqual(cm.names(), ['tap', 'held']);
  r.stop();
});

test('a plugin can add a test: registered, offered by the schema, and run by the rule engine', async () => {
  registerRuleTest('value', 'aboveAverage', {
    needs: ['factor'], fields: { factor: { type: 'number', min: 1 } },
    help: 'in while the reading is factor × its running average',
    create: (row, api) => {
      let sum = 0;
      let n = 0;
      return { onValue(x) { sum += x; n += 1; api.setState(x >= row.factor * (sum / n)); } };
    },
  });
  const { CAUSE_TYPES } = await import('../src/core/configSchemas.js');
  assert.ok(CAUSE_TYPES.value.groups.line.fields.when.values.includes('aboveAverage'));
  assert.ok('factor' in CAUSE_TYPES.value.groups.line.fields);
  assert.ok(ruleTestNames('value').includes('aboveAverage'));
  const { cm, feed } = valueRule([rule({ test: 'aboveAverage', factor: 1.5, emitOnEnter: 'spike' })]);
  feed(10, 10, 10, 30);
  assert.deepEqual(cm.names(), ['spike']);
});

test('patterns accept a leading (?i) / (?m) / (?s) like PCRE (JavaScript has no inline flags)', async () => {
  const { compileRegex } = await import('../src/core/regex.js');
  assert.equal(compileRegex('(?i)dematerial').test('Please DEMATERIALISE'), true);
  assert.equal(compileRegex('dematerial').test('DEMATERIALISE'), false);
  assert.equal(compileRegex('(?is)a.b').flags, 'is');
  assert.equal(rowPasses(compileRow(ft({ field: 'subject', pattern: '(?i)^dematerial' })), { subject: 'Dematerialise now' }), true);
});

test('event string tests: contains, startsWith, endsWith (ignoreCase), notPattern, range; a missing field', () => {
  const p = (row, payload) => rowPasses(compileRow({ field: 'value', ...row }), payload);
  assert.equal(p({ test: 'contains', text: 'gateway' }, { value: 'Cannot find gateway c0a8' }), true);
  assert.equal(p({ test: 'contains', text: 'GATEWAY' }, { value: 'gateway' }), false);
  assert.equal(p({ test: 'contains', text: 'GATEWAY', ignoreCase: true }, { value: 'gateway' }), true);
  assert.equal(p({ test: 'startsWith', text: 'HT801' }, { value: 'HT801 [c0:74]' }), true);
  assert.equal(p({ test: 'endsWith', text: '.wav' }, { value: 'hum.WAV' }), false);
  assert.equal(p({ test: 'notPattern', pattern: 'DEBUG' }, { value: 'USER.INFO x' }), true);
  assert.equal(p({ test: 'notPattern', pattern: 'DEBUG' }, { value: 'USER.DEBUG x' }), false);
  assert.equal(p({ test: 'range', min: 2, max: 4 }, { value: '3' }), true);
  assert.equal(p({ test: 'range', max: 6 }, { value: 'seven' }), false);
  assert.equal(p({ field: 'severity', test: 'range', max: 6 }, { value: 'x' }), true); // no severity at all: passes
  assert.equal(p({ field: 'from', test: 'equals', text: 'a' }, { value: 'x' }), false); // a text test needs the field
});

// ------------------------------------------------------------------ lines (decisions.md 2026-11-24)

test('lines: high / low are levels (from start-up too, after their for); rises / falls need a change', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const inputs = registry(LOGIC);
  const pin = inputs.handle('gpio.pump');
  pin.update(1); // dark at start-up
  const cm = fakeCm();
  const cfg = { input: 'gpio.pump', line: [
    { when: 'high', for: 120, emit: 'dusk', repeatSec: 0 },
    { when: 'falls', for: 120, emit: 'dawn', repeatSec: 0 },
    { when: 'rises', for: 0, emit: 'gotDark', repeatSec: 0 },
  ] };
  const r = createLogic({ name: 'lightSensor', cfg, cm, inputs, logger });
  r.start();
  t.mock.timers.tick(119000);
  assert.deepEqual(cm.names(), []); // not yet 2 minutes
  t.mock.timers.tick(1000);
  assert.deepEqual(cm.names(), ['dusk']); // the level, found at start-up, held 2 minutes; no rises
  pin.update(0);
  t.mock.timers.tick(120000);
  assert.deepEqual(cm.names(), ['dusk', 'dawn']);
  pin.update(1);
  t.mock.timers.tick(120000);
  assert.deepEqual(cm.names(), ['dusk', 'dawn', 'gotDark', 'dusk']);
  r.stop();
});

test('lines: activating a line\'s cause (or its section) re-arms a level that still holds; an edge line is not re-armed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { EventEmitter } = await import('node:events');
  const ev = new EventEmitter();
  const inputs = registry(LOGIC);
  const pin = inputs.handle('gpio.pump');
  pin.update(1);
  const cm = { ...fakeCm(), on: (e, f) => ev.on(e, f), off: (e, f) => ev.off(e, f) };
  const base = fakeCm();
  cm.emitted = base.emitted;
  cm.emit = base.emit;
  cm.names = base.names;
  const cfg = { input: 'gpio.pump', line: [
    { when: 'high', for: 10, emit: 'dusk', repeatSec: 0 },
    { when: 'rises', for: 0, emit: 'edge', repeatSec: 0 },
  ] };
  const r = createLogic({ name: 'lightSensor', cfg, cm, inputs, logger });
  r.start();
  t.mock.timers.tick(10000);
  assert.deepEqual(cm.names(), ['dusk']);
  ev.emit('causeActivated', 'dusk'); // ACTIVATE_CAUSE dusk (or an UNTIL CAUSE) while still dark
  t.mock.timers.tick(10000);
  assert.deepEqual(cm.names(), ['dusk', 'dusk']);
  ev.emit('causeActivated', 'edge');
  ev.emit('activated', 'lightSensor'); // the section: every level line
  t.mock.timers.tick(5000);
  pin.update(0); // gone light before the hold: no re-fire
  t.mock.timers.tick(10000);
  assert.deepEqual(cm.names(), ['dusk', 'dusk']);
  r.stop();
});

test('logic onTime: in once the input has been on onSec in total within the last windowSec (runs add up; old ones slide out)', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const inputs = registry(LOGIC);
  const pin = inputs.handle('gpio.pump');
  const cm = fakeCm();
  const line = (on, emit) => ({ when: 'onTime', on, for: 0, emit, repeatSec: 0, onSec: 1800, windowSec: 3600 });
  const r = createLogic({ name: 'pumpDuty', cfg: { input: 'gpio.pump', line: [line('enter', 'pump.overworked'), line('leave', 'pump.rested')] },
    cm, inputs, logger, mono: () => Date.now() });
  r.start();
  const MIN = 60000;
  pin.update(0);
  // on 0–12, 20–32, 40–50 (minutes): 24 min by minute 40, so 30 min of any hour is reached at minute 46
  pin.update(1); t.mock.timers.tick(12 * MIN); pin.update(0); t.mock.timers.tick(8 * MIN);
  pin.update(1); t.mock.timers.tick(12 * MIN); pin.update(0); t.mock.timers.tick(8 * MIN);
  pin.update(1); t.mock.timers.tick(5.9 * MIN);
  assert.deepEqual(cm.names(), []);
  t.mock.timers.tick(0.2 * MIN);
  assert.deepEqual(cm.names(), ['pump.overworked']);
  t.mock.timers.tick(3.9 * MIN); pin.update(0); // off at minute 50: 34 min in the last hour
  // from minute 60 the first run slides out of the window: below 30 min just after minute 64
  t.mock.timers.tick(13.9 * MIN);
  assert.deepEqual(cm.names(), ['pump.overworked']);
  t.mock.timers.tick(0.2 * MIN);
  assert.deepEqual(cm.names(), ['pump.overworked', 'pump.rested']);
  r.stop();
});
