import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createLogger } from '../src/lib/logger.js';
import { compileExpr } from '../src/core/expr.js';
import { Variables } from '../src/core/variables.js';
import * as cronTimer from '../src/causes/cron-timer.js';
import * as logicFunction from '../src/causes/logic-function.js';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });

/** Fake Cause Manager: records emits; 'cause' events fire synchronously for watcher tests. */
function fakeCm(inactive = []) {
  const ev = new EventEmitter();
  const off = new Set(inactive);
  const emitted = [];
  return {
    emitted,
    names: () => emitted.map((e) => e[0]),
    emit: (name, info) => { emitted.push([name, info.section]); },
    isActive: (s) => !off.has(s),
    activate: (s) => { off.delete(s); ev.emit('activated', s); },
    deactivate: (s) => { off.add(s); ev.emit('deactivated', s); },
    fire: (name) => ev.emit('cause', name, { source: 'test' }),
    on: (e, f) => ev.on(e, f),
    off: (e, f) => ev.off(e, f),
  };
}

// ------------------------------------------------------------------ cron

test('cron: waits for NTP, fires on schedule, probability, oneShot', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date(2026, 10, 16, 14, 59, 58).getTime() });
  let synced;
  const whenSynced = new Promise((r) => (synced = r));
  const timeSync = { isSynced: () => false, whenSynced: () => whenSynced };
  const cm = fakeCm();
  const cfg = { schedule: '0 0 * * * *', probabilityExpr: compileExpr('1', {}), oneShot: false, emits: ['chime.hourly'] };
  const p = cronTimer.create({ name: 'chime', cfg, cm, timeSync, vars: new Variables(), logger });
  await p.start();
  t.mock.timers.tick(5000); // 15:00:03 — but not synced yet
  assert.deepEqual(cm.names(), []);

  t.mock.timers.setTime(new Date(2026, 10, 16, 15, 59, 58).getTime());
  synced();
  await whenSynced;
  await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 4; i++) t.mock.timers.tick(1000);
  assert.deepEqual(cm.names(), ['chime.hourly']);
  p.stop();
});

test('cron: probability 0 never fires; oneShot deactivates after one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date(2026, 10, 16, 12, 0, 0).getTime() });
  const timeSync = { isSynced: () => true, whenSynced: () => Promise.resolve() };
  const cm = fakeCm();
  const never = cronTimer.create({ name: 'n', cfg: { schedule: '* * * * * *', probabilityExpr: compileExpr('0', {}), oneShot: false, emits: ['x'] },
    cm, timeSync, vars: new Variables(), logger });
  const once = cronTimer.create({ name: 'o', cfg: { schedule: '* * * * * *', probabilityExpr: compileExpr('sys.time.hour == 12 ? 1 : 0', {}), oneShot: true, emits: ['y'] },
    cm, timeSync, vars: new Variables(), logger });
  await never.start();
  await once.start();
  await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 5; i++) t.mock.timers.tick(1000);
  assert.deepEqual(cm.names(), ['y']);
  assert.equal(cm.isActive('o'), false);
  never.stop();
});

test('cron: a large clock jump does not fire a burst of missed seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date(2026, 10, 16, 12, 0, 0).getTime() });
  const cm = fakeCm();
  const p = cronTimer.create({ name: 'c', cfg: { schedule: '* * * * * *', probabilityExpr: compileExpr('1', {}), oneShot: false, emits: ['s'] },
    cm, timeSync: { isSynced: () => true, whenSynced: () => Promise.resolve() }, vars: new Variables(), logger });
  await p.start();
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(1000);
  const n = cm.emitted.length;
  t.mock.timers.setTime(Date.now() + 3600 * 1000); // NTP steps the clock an hour
  t.mock.timers.tick(1000);
  assert.ok(cm.emitted.length - n <= 2, `fired ${cm.emitted.length - n}`);
  p.stop();
});

// ------------------------------------------------------------------ logic_function: and

const gateCfg = (o = {}) => ({ function: 'and', windowSec: 600, emitOnMatch: 'pump.excessive', emitOnNoMatch: 'pump.normal', resetOnEmit: true,
  condition: [{ cause: 'pump.started', count: 5, negate: false }], ...o });

test('logic_function and: 5 starts inside the window → match, then reset', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 0;
  const cm = fakeCm();
  const g = logicFunction.create({ name: 'counter', cfg: gateCfg(), cm, logger, now: () => clock });
  await g.start();
  for (let i = 0; i < 5; i++) { clock += 60000; cm.fire('pump.started'); }
  assert.deepEqual(cm.names(), ['pump.excessive']);
  cm.fire('pump.started');
  assert.deepEqual(cm.names(), ['pump.excessive']); // counting restarted
  g.stop();
});

test('logic_function and: old events fall out of the moving window', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 0;
  const cm = fakeCm();
  const g = logicFunction.create({ name: 'counter', cfg: gateCfg({ windowSec: 0 }), cm, logger, now: () => clock });
  const g2 = logicFunction.create({ name: 'c2', cfg: gateCfg({ emitOnMatch: 'm2', condition: [{ cause: 'x', count: 2, negate: false }], windowSec: 10 }), cm, logger, now: () => clock });
  await g.start();
  await g2.start();
  cm.fire('x');
  clock += 11000;
  cm.fire('x'); // first one is 11 s old: dropped
  assert.ok(!cm.names().includes('m2'));
  clock += 1000;
  cm.fire('x');
  assert.ok(cm.names().includes('m2'));
  g.stop();
  g2.stop();
});

test('logic_function and: timeout emits and restarts; inactive ignores; activate clears', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 0;
  const cm = fakeCm(['counter']);
  const g = logicFunction.create({ name: 'counter', cfg: gateCfg(), cm, logger, now: () => clock });
  await g.start();
  for (let i = 0; i < 5; i++) cm.fire('pump.started');
  clock += 600000;
  t.mock.timers.tick(600000);
  assert.deepEqual(cm.names(), []); // inactive: nothing at all
  cm.activate('counter');
  for (let i = 0; i < 4; i++) cm.fire('pump.started');
  clock += 600000;
  t.mock.timers.tick(600000);
  assert.deepEqual(cm.names(), ['pump.normal']);
  cm.fire('pump.started');
  assert.deepEqual(cm.names(), ['pump.normal']); // those four have aged out: only 1 now
  g.stop();
});

test('logic_function and: events on both sides of the no-match timer still count together', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 0;
  const cm = fakeCm();
  const g = logicFunction.create({ name: 'counter', cfg: gateCfg(), cm, logger, now: () => clock });
  await g.start();
  const at = (sec) => { t.mock.timers.tick(sec * 1000 - clock); clock = sec * 1000; };
  for (const sec of [540, 560, 580]) { at(sec); cm.fire('pump.started'); }
  clock = 600000;
  t.mock.timers.tick(600000 - 580000); // the timer closes between the third and fourth start
  for (const sec of [610, 630]) { at(sec); cm.fire('pump.started'); }
  assert.deepEqual(cm.names(), ['pump.normal', 'pump.excessive']);
  g.stop();
});

test('logic_function and: negate condition and resetOnEmit = false deactivates', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cm = fakeCm();
  const g = logicFunction.create({ name: 'g', cm, logger, now: () => 0, cfg: gateCfg({ resetOnEmit: false, emitOnMatch: 'm',
    condition: [{ cause: 'a', count: 1, negate: false }, { cause: 'b', count: 1, negate: true }] }) });
  await g.start();
  cm.fire('a');
  assert.deepEqual(cm.names(), ['m']);
  assert.equal(cm.isActive('g'), false);
  g.stop();
});

// ------------------------------------------------------------------ logic_function: retrigger

test('logic_function retrigger: start once, every trigger extends, expire after holdSec', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cm = fakeCm();
  const r = logicFunction.create({ name: 'occupancy', cfg: { function: 'retrigger', condition: [{ cause: 'pir.motion', count: 1, negate: false }], holdSec: 120, emitOnStart: 'occupied', emitOnExpire: 'vacant' }, cm, logger });
  await r.start();
  cm.fire('pir.motion');
  t.mock.timers.tick(100000);
  cm.fire('pir.motion'); // still there
  t.mock.timers.tick(100000);
  assert.deepEqual(cm.names(), ['occupied']);
  t.mock.timers.tick(20000);
  assert.deepEqual(cm.names(), ['occupied', 'vacant']);
  cm.fire('pir.motion');
  assert.deepEqual(cm.names(), ['occupied', 'vacant', 'occupied']);
  cm.deactivate('occupancy'); // cancels silently
  t.mock.timers.tick(200000);
  assert.deepEqual(cm.names(), ['occupied', 'vacant', 'occupied']);
  r.stop();
});

// ------------------------------------------------------------------ logic_function: or / xor / nand / nor / sequence

const fnCfg = (fn, o = {}) => ({ function: fn, windowSec: 10, emitOnMatch: 'yes', emitOnNoMatch: 'no', resetOnEmit: true,
  condition: [{ cause: 'a', count: 1, negate: false }, { cause: 'b', count: 1, negate: false }], ...o });
async function gate(t, fn, o) {
  try { t.mock.timers.enable({ apis: ['setTimeout'] }); } catch { /* already on in this test */ }
  const cm = fakeCm();
  const g = logicFunction.create({ name: 'g', cfg: fnCfg(fn, o), cm, logger, now: () => 0 });
  await g.start();
  return { cm, g, close: () => t.mock.timers.tick(10000) };
}

test('logic_function or: any condition → match at once', async (t) => {
  const { cm, g } = await gate(t, 'or');
  cm.fire('b');
  assert.deepEqual(cm.names(), ['yes']);
  g.stop();
});

test('logic_function xor: exactly one condition in the window, decided when it closes', async (t) => {
  const { cm, g, close } = await gate(t, 'xor');
  cm.fire('a');
  assert.deepEqual(cm.names(), []); // not decided yet
  close();
  cm.fire('a');
  cm.fire('b');
  close();
  close(); // an empty window: none met → no match either
  assert.deepEqual(cm.names(), ['yes', 'no', 'no']);
  g.stop();
});

test('logic_function nand / nor at the window close', async (t) => {
  const n = await gate(t, 'nand');
  n.cm.fire('a');
  n.close(); // not both → match
  n.cm.fire('a');
  n.cm.fire('b');
  n.close(); // both → no match
  assert.deepEqual(n.cm.names(), ['yes', 'no']);
  n.g.stop();
  const r = await gate(t, 'nor');
  r.close(); // neither → match
  r.cm.fire('b');
  r.close();
  assert.deepEqual(r.cm.names(), ['yes', 'no']);
  r.g.stop();
});

test('logic_function sequence: in the listed order within the window; out of order starts again', async (t) => {
  const { cm, g, close } = await gate(t, 'sequence', { condition: [{ cause: 'a', count: 1, negate: false }, { cause: 'b', count: 1, negate: false }, { cause: 'c', count: 1, negate: false }] });
  cm.fire('a');
  cm.fire('c'); // out of order
  cm.fire('b');
  assert.deepEqual(cm.names(), []);
  cm.fire('a');
  cm.fire('b');
  cm.fire('c');
  assert.deepEqual(cm.names(), ['yes']);
  cm.fire('a');
  close(); // started but not finished in time
  assert.deepEqual(cm.names(), ['yes', 'no']);
  g.stop();
});
