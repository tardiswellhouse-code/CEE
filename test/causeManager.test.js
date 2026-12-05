import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadConfig } from '../src/core/configLoader.js';
import { CauseManager, STORM_LIMIT } from '../src/core/causeManager.js';
import { createLogger } from '../src/lib/logger.js';

const examples = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'config');
let config;
before(async () => {
  config = await loadConfig(examples, { secretsFile: null });
});

/** Build a CauseManager with a fake RM and captured log. */
function setup({ cfg = config, busy = new Set(), synced = true, at = new Date(2026, 10, 16, 12, 0), now } = {}) {
  const entries = [];
  const logger = createLogger({ level: 'DEBUG', stream: { write: (s) => entries.push(JSON.parse(s)) } });
  const requests = [];
  const rm = { isBusy: (n) => busy.has(n), request: (n, info) => requests.push({ effectList: n, ...info }) };
  let clockTime = at;
  const cm = new CauseManager({
    config: cfg, rm, logger, timeSync: { isSynced: () => synced }, clock: () => clockTime, now,
  });
  const events = (name) => entries.filter((e) => e.event === name);
  const reasons = () => events('cause.suppressed').map((e) => e.reason);
  return { cm, requests, entries, events, reasons, setClock: (d) => (clockTime = d) };
}

test('a mapped cause is routed to its effect list', async () => {
  const { cm, requests, events } = setup();
  cm.emit('phone.dematerialize', { source: 'webDemat', section: 'webDemat' });
  await cm.drain();
  assert.deepEqual(requests, [{ effectList: 'phone.dematerialize', cause: 'phone.dematerialize', source: 'webDemat' }]);
  assert.equal(events('cause.fired').length, 1);
  assert.equal(cm.getState().causes['phone.dematerialize'].fired, 1);
});

test('emissions are queued and routed in order, never synchronously', async () => {
  const { cm, requests } = setup();
  cm.emit('fan.start', { source: 'emit' });
  cm.emit('idleHum.start', { source: 'emit' });
  assert.equal(requests.length, 0); // nothing yet: processed on the next tick
  await cm.drain();
  assert.deepEqual(requests.map((r) => r.effectList), ['fanOn', 'idleHum']);
});

test('an EMIT fired while routing is processed after the current one', async () => {
  const order = [];
  const { cm } = setup();
  cm.rm = {
    isBusy: () => false,
    request: (n) => {
      order.push(n);
      if (n === 'startup') cm.emit('fan.start', { source: 'emit' }); // as the startup list would
    },
  };
  cm.emit('sys.startup', { source: 'engine' });
  cm.emit('idleHum.start', { source: 'emit' });
  await cm.drain();
  assert.deepEqual(order, ['startup', 'idleHum', 'fanOn']);
});

test('unknown cause names are warned about and dropped', async () => {
  const { cm, requests, events } = setup();
  cm.emit('no.such.cause', { source: 'rest' });
  await cm.drain();
  assert.equal(requests.length, 0);
  assert.equal(events('cause.unknown').length, 1);
});

test('inactive source section suppresses; activate/deactivate notify listeners', async () => {
  const { cm, requests, reasons } = setup();
  const seen = [];
  cm.on('activated', (s) => seen.push(['on', s])).on('deactivated', (s) => seen.push(['off', s]));

  cm.emit('pump.excessive', { source: 'pumpStartCounter', section: 'pumpStartCounter' }); // active=false in config
  await cm.drain();
  assert.deepEqual(reasons(), ['inactive']);

  assert.equal(cm.activate('pumpStartCounter'), true);
  cm.emit('pump.excessive', { source: 'pumpStartCounter', section: 'pumpStartCounter' });
  await cm.drain();
  assert.deepEqual(requests.map((r) => r.effectList), ['pumpAlarm']);

  cm.deactivate('pumpStartCounter');
  cm.activate('pumpStartCounter'); // re-activation still notifies (AND-gate reset, spec §5.1)
  assert.deepEqual(seen, [['on', 'pumpStartCounter'], ['off', 'pumpStartCounter'], ['on', 'pumpStartCounter']]);
  assert.equal(cm.activate('nope'), false);
});

test('EMIT of a virtual cause obeys the virtual section; built-ins are always active', async () => {
  const { cm, requests, reasons } = setup();
  cm.deactivate('fan.start');
  cm.emit('fan.start', { source: 'emit' });
  cm.emit('sys.startup', { source: 'engine' });
  await cm.drain();
  assert.deepEqual(reasons(), ['inactive']);
  assert.deepEqual(requests.map((r) => r.effectList), ['startup']);
  assert.equal(cm.isActive('sys.startup'), true);
});

test('unmapped and null-mapped causes', async () => {
  const { cm, requests, events } = setup();
  cm.emit('pump.started', { source: 'pumpRelay', section: 'pumpRelay' }); // no mapping
  cm.emit('phone.hash', { source: 'phone', section: 'phone' }); // effectList = null
  await cm.drain();
  assert.equal(requests.length, 0);
  assert.equal(events('cause.unmapped').length, 1);
  assert.equal(events('cause.discarded').length, 1);
});

test('time mask: inside, outside, wrap-around via clock', async () => {
  const s = setup({ at: new Date(2026, 10, 16, 22, 59) }); // daytime = 7-22 inclusive
  s.cm.emit('chime.hourly', { source: 'chime', section: 'chime' });
  await s.cm.drain();
  assert.equal(s.requests.length, 1);
  s.setClock(new Date(2026, 10, 16, 23, 0));
  s.cm.emit('chime.hourly', { source: 'chime', section: 'chime' });
  await s.cm.drain();
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.reasons(), ['timeMask']);

  const night = { ...config, timeMasks: { ...config.timeMasks, daytime: { allowedHours: [[22, 6]], allowedDays: '*' } } };
  const n = setup({ cfg: night, at: new Date(2026, 10, 17, 3, 0) });
  n.cm.emit('chime.hourly', { source: 'chime', section: 'chime' });
  await n.cm.drain();
  assert.equal(n.requests.length, 1);
});

test('before NTP sync, time-masked lists are dropped; unmasked lists still run', async () => {
  const { cm, requests, reasons } = setup({ synced: false });
  cm.emit('chime.hourly', { source: 'chime', section: 'chime' }); // timeMask = daytime
  cm.emit('pump.excessive', { source: 'emit' }); // timeMask = *
  await cm.drain();
  assert.deepEqual(reasons(), ['timeNotSynced']);
  assert.deepEqual(requests.map((r) => r.effectList), ['pumpAlarm']);
});

test('idempotent: suppressed while the list is busy; non-idempotent passes through', async () => {
  const busy = new Set(['phone.dematerialize']);
  const a = setup({ busy });
  a.cm.emit('phone.dematerialize', { source: 'web' });
  await a.cm.drain();
  assert.deepEqual(a.reasons(), ['idempotent']);
  assert.equal(a.requests.length, 0);

  const el = config.effectLists['phone.dematerialize'];
  const cfg = { ...config, effectLists: { ...config.effectLists, 'phone.dematerialize': { ...el, idempotent: false } } };
  const b = setup({ cfg, busy });
  b.cm.emit('phone.dematerialize', { source: 'web' });
  await b.cm.drain();
  assert.equal(b.requests.length, 1);
});

test('storm guard: more than STORM_LIMIT per second is suppressed with one warning', async () => {
  let t = 0;
  const { cm, requests, events } = setup({ now: () => t });
  for (let i = 0; i < STORM_LIMIT + 5; i++) cm.emit('fan.start', { source: 'emit' });
  await cm.drain();
  assert.equal(requests.length, STORM_LIMIT);
  assert.equal(events('cause.storm').length, 1);
  t = 1000; // next window
  cm.emit('fan.start', { source: 'emit' });
  await cm.drain();
  assert.equal(requests.length, STORM_LIMIT + 1);
});

test('an RM error is logged and does not stop later emissions', async () => {
  const { cm, events } = setup();
  const got = [];
  cm.rm = { isBusy: () => false, request: (n) => { if (n === 'fanOn') throw new Error('boom'); got.push(n); } };
  cm.emit('fan.start', { source: 'emit' });
  cm.emit('idleHum.start', { source: 'emit' });
  await cm.drain();
  assert.deepEqual(got, ['idleHum']);
  assert.equal(events('cause.error').length, 1);
});

test('stop() drops pending emissions and ignores new ones', async () => {
  const { cm, requests } = setup();
  cm.emit('fan.start', { source: 'emit' });
  cm.stop();
  cm.emit('idleHum.start', { source: 'emit' });
  await cm.drain();
  await new Promise((r) => setImmediate(r));
  assert.equal(requests.length, 0);
});

// ---------------------------------------------------------------- generic filters (step 12)

/** The fixture config with filter settings merged into one cause section / effect list. */
function withFilters(sectionPatch = {}, listPatch = {}, section = 'pumpRelay', list = 'pumpAlarm') {
  return {
    ...config,
    causes: { ...config.causes, [section]: { ...config.causes[section], ...sectionPatch } },
    effectLists: { ...config.effectLists, [list]: { ...config.effectLists[list], ...listPatch } },
    mappings: { ...config.mappings, 'pump.started': { effectList: list, mapping: 't', source: {} } },
  };
}
const fire = async (s, n = 1) => {
  for (let i = 0; i < n; i++) s.cm.emit('pump.started', { source: 'pumpRelay', section: 'pumpRelay' });
  await s.cm.drain();
};

test('countN within countWindowSec: only every N-th emission passes', async () => {
  let t = 0;
  const s = setup({ cfg: withFilters({ countN: 3, countWindowSec: 60 }), now: () => t });
  await fire(s, 2);
  assert.equal(s.requests.length, 0);
  await fire(s);
  assert.equal(s.requests.length, 1);
  t = 120000; // window passed: the old ones don't count
  await fire(s, 2);
  assert.equal(s.requests.length, 1);
  assert.deepEqual([...new Set(s.reasons())], ['count']);
});

test('cooldownSec: repeats ignored until the cooldown expires', async () => {
  let t = 0;
  const s = setup({ cfg: withFilters({ cooldownSec: 10 }), now: () => t });
  await fire(s, 3);
  t = 9999;
  await fire(s);
  assert.equal(s.requests.length, 1);
  t = 10000;
  await fire(s);
  assert.equal(s.requests.length, 2);
});

test('maxPerHour caps the rate', async () => {
  let t = 0;
  const s = setup({ cfg: withFilters({ maxPerHour: 2 }), now: () => t });
  for (let i = 0; i < 5; i++) { t += 60000; await fire(s); }
  assert.equal(s.requests.length, 2);
  t += 3600 * 1000;
  await fire(s);
  assert.equal(s.requests.length, 3);
});

test('settleSec: a burst of 100 becomes one emission after the section is quiet', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = setup({ cfg: withFilters({ settleSec: 2 }) });
  for (let i = 0; i < 100; i++) s.cm.emit('pump.started', { source: 'pumpRelay', section: 'pumpRelay' });
  await new Promise((r) => setImmediate(r));
  assert.equal(s.requests.length, 0);
  t.mock.timers.tick(2000);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(s.requests.length, 1);
});

test('when guard: suppressed unless the expression is true', async () => {
  const { compileExpr } = await import('../src/core/expr.js');
  const vars = new Map([['armed', 0]]);
  const s = setup({ cfg: withFilters({ whenExpr: compileExpr('sys.var.armed == 1', {}) }) });
  s.cm.vars = { get: (n) => vars.get(n) ?? 0 };
  await fire(s);
  vars.set('armed', 1);
  await fire(s);
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.reasons(), ['when']);
});

test('effect-list cooldown / maxPerHour apply whatever cause requests the list', async () => {
  let t = 0;
  const cfg = withFilters({}, { cooldownSec: 600, maxPerHour: 4, idempotent: false });
  const s = setup({ cfg, now: () => t });
  await fire(s);
  t = 60000;
  s.cm.emit('pump.excessive', { source: 'emit' }); // another cause, same list
  await s.cm.drain();
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.reasons(), ['effectListCooldown']);
  for (let i = 0; i < 6; i++) { t += 600000; await fire(s); }
  assert.equal(s.requests.length, 5); // never more than 4 in any hour (the window slides)
});

test('forced emit (admin): skips the section active flag, but a busy effect list is still idempotent', async () => {
  const { cm, requests, reasons, events } = setup({ busy: new Set(['idleHum']) });
  cm.deactivate('webDemat');
  cm.emit('phone.dematerialize', { source: 'webDemat', section: 'webDemat' });
  await cm.drain();
  assert.deepEqual(requests, []); // a real press: the section is inactive
  assert.deepEqual(reasons(), ['inactive']);
  cm.emit('phone.dematerialize', { source: 'admin:10.0.0.1', section: 'webDemat', force: true });
  await cm.drain();
  assert.deepEqual(requests.map((r) => r.effectList), ['phone.dematerialize']); // forced: fires
  assert.equal(events('cause.forced').length, 1);
  cm.emit('idleHum.start', { source: 'admin', force: true });
  await cm.drain();
  assert.equal(reasons().at(-1), 'idempotent'); // effect-list rules still apply
});

test('a cause section\'s own time mask: outside it the cause is suppressed; before time sync too; forced emits skip it', async () => {
  const cfg = withFilters({ timeMask: 'daytime' }); // daytime = 7-22 in the fixture
  let s = setup({ cfg, at: new Date(2026, 10, 16, 3, 0) });
  await fire(s);
  assert.deepEqual([s.requests.length, s.reasons()], [0, ['causeTimeMask']]);
  s = setup({ cfg, at: new Date(2026, 10, 16, 12, 0) });
  await fire(s);
  assert.equal(s.requests.length, 1);
  s = setup({ cfg, synced: false });
  await fire(s);
  assert.deepEqual(s.reasons(), ['timeNotSynced']);
  s = setup({ cfg, at: new Date(2026, 10, 16, 3, 0) });
  s.cm.emit('pump.started', { source: 'admin', force: true });
  await s.cm.drain();
  assert.equal(s.requests.length, 1);
});

test('DEACTIVATE_CAUSE <cause>: only that cause is switched off, the rest of its section keeps working; UNTIL CAUSE switches it back on', async () => {
  const { cm, reasons, events } = setup();
  const seen = [];
  cm.on('causeActivated', (c) => seen.push(['on', c])).on('causeDeactivated', (c) => seen.push(['off', c]));
  const fired = () => events('cause.unmapped').map((e) => e.cause).concat(events('cause.fired').map((e) => e.cause));
  assert.equal(cm.deactivate('dusk', { until: 'dawn' }), true);
  assert.equal(cm.isCauseOn('dusk'), false);
  assert.equal(cm.isActive('lightSensor'), true); // the section is untouched
  cm.emit('dusk', { source: 'lightSensor', section: 'lightSensor' });
  await cm.drain();
  assert.deepEqual(reasons(), ['deactivated']);
  cm.emit('dawn', { source: 'lightSensor', section: 'lightSensor' }); // the same section's other cause still fires…
  await cm.drain();
  assert.equal(cm.isCauseOn('dusk'), true); // …and switches dusk back on
  cm.emit('dusk', { source: 'lightSensor', section: 'lightSensor' });
  await cm.drain();
  assert.deepEqual(fired(), ['dawn', 'dusk']);
  assert.deepEqual(seen, [['off', 'dusk'], ['on', 'dusk']]);
  assert.deepEqual(cm.getState().deactivated, []);
  // a section name still means the whole section; an unknown name is refused
  cm.deactivate('lightSensor');
  assert.equal(cm.isActive('lightSensor'), false);
  assert.equal(cm.deactivate('no.such.thing'), false);
  // a forced (admin) emit ignores a switched-off cause
  cm.deactivate('pir.motion');
  cm.emit('pir.motion', { source: 'admin', force: true });
  await cm.drain();
  assert.ok(!reasons().slice(1).includes('deactivated'));
});

test('startsOff + DEACTIVATE_CAUSE <problem> UNTIL CAUSE <fix>: the fix is watched only while the problem is off, then they swap back', async () => {
  const cfg = { ...config, causes: { ...config.causes, lightSensor: { ...config.causes.lightSensor, startsOff: ['dawn'] } } };
  const { cm, reasons, events } = setup({ cfg });
  const passed = () => events('cause.unmapped').map((e) => e.cause).concat(events('cause.fired').map((e) => e.cause));
  const fire = async (c) => { cm.emit(c, { source: 'lightSensor', section: 'lightSensor' }); await cm.drain(); };
  await fire('dawn'); // not watched yet
  assert.deepEqual(reasons(), ['deactivated']);
  await fire('dusk'); // the problem…
  cm.deactivate('dusk', { until: 'dawn' }); // …its effect: stop watching it, watch for the fix
  assert.deepEqual([cm.isCauseOn('dusk'), cm.isCauseOn('dawn')], [false, true]);
  await fire('dusk'); // already known: ignored
  await fire('dawn'); // the fix: passes, and swaps them back
  assert.deepEqual([cm.isCauseOn('dusk'), cm.isCauseOn('dawn')], [true, false]);
  await fire('dawn');
  assert.deepEqual(passed(), ['dusk', 'dawn']);
  assert.deepEqual(reasons(), ['deactivated', 'deactivated', 'deactivated']);
});

test('latched(): a problem waiting for its fix, with since; clear() watches it again and rests the fix', async () => {
  const cfg = { ...config, causes: { ...config.causes, lightSensor: { ...config.causes.lightSensor, startsOff: ['dawn'] } } };
  const { cm } = setup({ cfg });
  assert.deepEqual(cm.latched(), []); // a fix resting in startsOff is not latched
  cm.deactivate('dusk', { until: 'dawn' });
  assert.deepEqual(cm.latched().map((x) => [x.name, x.waitingFor]), [['dusk', 'dawn']]);
  assert.match(cm.getState().latched[0].since, /^\d{4}-\d\d-\d\dT/);
  cm.deactivate('pumpStartCounter'); // a plain section switch-off is listed too, with no fix
  assert.deepEqual(cm.latched().map((x) => [x.name, x.waitingFor]), [['dusk', 'dawn'], ['pumpStartCounter', null]]);
  assert.equal(cm.clear('dusk'), true);
  assert.deepEqual([cm.isCauseOn('dusk'), cm.isCauseOn('dawn')], [true, false]); // the fix back to resting
  assert.equal(cm.clear('dusk'), false); // not latched any more
  assert.equal(cm.clear('pumpStartCounter'), true);
  assert.equal(cm.isActive('pumpStartCounter'), true);
  assert.deepEqual(cm.latched(), []);
});

test('a cause with several effect lists requests each in the mapping order; one held back does not stop the others', async () => {
  const cfg = { ...config, mappings: { ...config.mappings, 'fan.start': { effectLists: ['fanOn', 'idleHum'], effectList: 'fanOn' } } };
  const { cm, requests, reasons } = setup({ cfg, busy: new Set(['fanOn']) }); // fanOn already running (idempotent)
  cm.emit('fan.start', { source: 'test' });
  await cm.drain();
  assert.deepEqual(requests.map((r) => r.effectList), ['idleHum']);
  assert.deepEqual(reasons(), ['idempotent']);
  const two = setup({ cfg });
  two.cm.emit('fan.start', { source: 'test' });
  await two.cm.drain();
  assert.deepEqual(two.requests.map((r) => r.effectList), ['fanOn', 'idleHum']);
});
