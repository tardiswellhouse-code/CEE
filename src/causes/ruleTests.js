// Rule tests (decisions.md 2026-11-18): what a logic or value rule row checks, and what an event
// rule's where / match rows can test a field with. Built-ins are registered here exactly as a
// plugin registers its own (manifest `ruleTests`), so new tests need no engine change and the
// editor's dropdowns pick them up.
//
// logic / value test:  { fields, needs?, edge?, check?(row) → [msgs], help, create(row, api) → handler }
//   handler: { onValue(reading, seed) , onStale?(isStale), stop?() }   (logic readings are 0 / 1)
//   api: setState(bool)  — the row is now in / out (holds, enter / leave / while emits are generic)
//        fire()          — an edge: emit the line's cause now
//        isIn()          — the row's current state (null before the first reading)
//        now()           — monotonic ms;  setTimer(ms, fn) / clearTimer(id)
//   edge: true            — the test only fires (no in / out state): a line with it fires when it happens
//   edgeFilter(row, s)    — a state test that fires only on chosen transitions (crossing)
// event test (a string test on one field of the event; decisions.md 2026-11-18):
//   { fields, needs, help, compile?(row) → state, passes(value, row, state) → bool, missingPasses? }
//   value = the row's field of the event (undefined / null when the event has none)

import { f } from '../core/schema.js';
import { compileRegex } from '../core/regex.js';

const TESTS = { logic: new Map(), value: new Map(), event: new Map() };

export function registerRuleTest(rule, name, def) {
  if (!TESTS[rule]) throw new Error(`registerRuleTest: unknown rule type '${rule}' (logic, value, event)`);
  if (!/^[a-z][A-Za-z0-9]*$/.test(name)) throw new Error(`registerRuleTest: test name '${name}' must be a lowerCamel word`);
  if (rule !== 'event' && typeof def.create !== 'function') throw new Error(`registerRuleTest ${rule}.${name}: needs create(row, api)`);
  if (rule === 'event' && typeof def.passes !== 'function') throw new Error(`registerRuleTest event.${name}: needs passes(value, row, state)`);
  TESTS[rule].set(name, { fields: {}, needs: [], help: '', ...def, name });
}
export const ruleTest = (rule, name) => TESTS[rule].get(name);
export const ruleTestNames = (rule) => [...TESTS[rule].keys()];
/** The union of every test's own fields (a rule row may carry any of them). */
export const ruleTestFields = (rule) => Object.assign({}, ...[...TESTS[rule].values()].map((t) => t.fields));
export const ruleTestHelp = (rule) => [...TESTS[rule].values()].map((t) => ({ name: t.name, help: t.help, needs: t.needs,
  fields: Object.keys(t.fields ?? {}), edge: Boolean(t.edge || t.edgeFilter),
  // each field's description (the editor's line Help): the test's fieldHelp, else the field's own help
  fieldHelp: Object.fromEntries(Object.entries(t.fields ?? {}).map(([k, d]) => [k, t.fieldHelp?.[k] ?? d.help ?? ''])) }));

// ------------------------------------------------------------------ value tests

/** A test that is just "in or out" for each reading (hysteresis widens the way out). */
const stateTest = (fn) => (row, api) => ({ onValue: (x) => api.setState(fn(row, x, api.isIn() === true)) });
const DIR = f.enum(['rising', 'falling', 'both'], { default: 'both' });
const N = () => f.number({});
const above = (r, x, was) => (was ? !(x < r.value - (r.hysteresis ?? 0)) : x >= r.value);

const VALUE = {
  above: { needs: ['value'], fields: { value: N(), hysteresis: f.number({ default: 0, min: 0 }) },
    help: 'in while the reading is at or above value (leaving needs value − hysteresis)',
    fieldHelp: { value: 'The level, in the unit of the input.', hysteresis: 'Extra margin needed to come back out, so a reading wobbling at the edge does not fire again and again (e.g. 0.5).' }, create: stateTest(above) },
  below: { needs: ['value'], fields: { value: N(), hysteresis: f.number({ default: 0, min: 0 }) },
    help: 'in while below value (leaving needs value + hysteresis)',
    fieldHelp: { value: 'The level, in the unit of the input.', hysteresis: 'Extra margin needed to come back out, so a reading wobbling at the edge does not fire again and again (e.g. 0.5).' },
    create: stateTest((r, x, was) => (was ? !(x > r.value + (r.hysteresis ?? 0)) : x < r.value)) },
  inside: { needs: ['low', 'high'], fields: { low: N(), high: N(), hysteresis: f.number({ default: 0, min: 0 }) },
    check: (r) => (r.low !== undefined && r.high !== undefined && !(r.low < r.high) ? ['low must be below high'] : []),
    help: 'in while low ≤ reading ≤ high',
    fieldHelp: { low: 'The bottom of the band.', high: 'The top of the band.', hysteresis: 'Extra margin needed to come back out, so a reading wobbling at the edge does not fire again and again (e.g. 0.5).' }, create: stateTest((r, x, was) => {
      const h = r.hysteresis ?? 0;
      return was ? x >= r.low - h && x <= r.high + h : x >= r.low && x <= r.high;
    }) },
  outside: { needs: ['low', 'high'], fields: { low: N(), high: N(), hysteresis: f.number({ default: 0, min: 0 }) },
    check: (r) => (r.low !== undefined && r.high !== undefined && !(r.low < r.high) ? ['low must be below high'] : []),
    help: 'in while the reading is outside low…high',
    fieldHelp: { low: 'The bottom of the band.', high: 'The top of the band.', hysteresis: 'Extra margin needed to come back out, so a reading wobbling at the edge does not fire again and again (e.g. 0.5).' }, create: stateTest((r, x, was) => {
      const h = r.hysteresis ?? 0;
      return was ? !(x > r.low + h && x < r.high - h) : x < r.low || x > r.high;
    }) },
  equals: { needs: ['value'], fields: { value: N(), tolerance: f.number({ default: 0, min: 0 }), hysteresis: f.number({ default: 0, min: 0 }) },
    help: 'in while the reading is value ± tolerance',
    fieldHelp: { value: 'The reading to match.', tolerance: 'How far from value still counts (0 = exactly).', hysteresis: 'Extra margin needed to come back out, so a reading wobbling at the edge does not fire again and again (e.g. 0.5).' },
    create: stateTest((r, x, was) => Math.abs(x - r.value) <= (r.tolerance ?? 0) + (was ? r.hysteresis ?? 0 : 0)) },
  crossing: { needs: ['value'], fields: { value: N(), hysteresis: f.number({ default: 0, min: 0 }), direction: DIR },
    edgeFilter: (r, s) => r.direction === 'both' || r.direction === (s ? 'rising' : 'falling'),
    help: 'fires when the reading crosses value (direction: rising / falling / both)',
    fieldHelp: { value: 'The level to cross.', hysteresis: 'Extra margin needed to come back out, so a reading wobbling at the edge does not fire again and again (e.g. 0.5).', direction: 'rising = only going up · falling = only going down · both.' }, create: stateTest(above) },
  rate: { needs: ['perSec'], fields: { perSec: f.number({ min: 0 }), direction: DIR },
    help: 'in while the reading changes at least perSec per second (in that direction)',
    fieldHelp: { perSec: 'How fast, in the unit of the input per second.', direction: 'rising = only going up · falling = only going down · both.' },
    create: (r, api) => {
      let prev = null;
      return {
        onValue(x) {
          const t = api.now();
          const p = prev;
          prev = { x, t };
          if (!p || t <= p.t) return api.setState(api.isIn() ?? false); // one reading: no rate yet
          const rate = (x - p.x) / ((t - p.t) / 1000);
          api.setState(r.direction === 'rising' ? rate >= r.perSec : r.direction === 'falling' ? -rate >= r.perSec : Math.abs(rate) >= r.perSec);
        },
      };
    } },
  change: { needs: ['value'], edge: true, fields: { value: N(), direction: DIR },
    check: (r) => (r.value !== undefined && !(r.value > 0) ? ['test = change needs value > 0'] : []),
    help: 'fires when the reading has moved by value since it last fired',
    fieldHelp: { value: 'How far it must move (more than 0).', direction: 'rising = only going up · falling = only going down · both.' },
    create: (r, api) => {
      let ref = null;
      return {
        onValue(x) {
          if (ref === null) ref = x;
          const d = x - ref;
          if (r.direction === 'rising' ? d >= r.value : r.direction === 'falling' ? -d >= r.value : Math.abs(d) >= r.value) {
            ref = x;
            api.fire();
          }
        },
      };
    } },
  stale: { help: 'in while the input has stopped answering', create: (r, api) => ({ onValue() {}, onStale: (s) => api.setState(s) }), stale: true },
};

// ------------------------------------------------------------------ logic tests (readings 0 / 1)

const LOGIC = {
  active: { help: 'in while the input is active (enter = rising, leave = falling)', create: (r, api) => ({ onValue: (v) => api.setState(v === 1) }) },
  inactive: { help: 'in while the input is inactive', create: (r, api) => ({ onValue: (v) => api.setState(v === 0) }) },
  retrigger: { needs: ['holdSec'], fields: { holdSec: f.number({ min: 0.1 }) },
    help: 'in at the first activation; every activation keeps it in for holdSec more; out when quiet (occupancy)',
    fieldHelp: { holdSec: 'Seconds it stays in after the last activation.' },
    create: (r, api) => {
      let timer = null;
      let last = null;
      return {
        onValue(v, seed) {
          const rising = v === 1 && last === 0;
          last = v;
          if (seed) return api.setState(false); // nobody yet: the first activation is an edge
          if (!rising) return;
          api.clearTimer(timer);
          api.setState(true);
          timer = api.setTimer(r.holdSec * 1000, () => { timer = null; api.setState(false); });
        },
        stop: () => api.clearTimer(timer),
      };
    } },
  count: { needs: ['count', 'windowSec'], edge: true, fields: { count: f.int({ min: 1 }), windowSec: f.number({ min: 0.1 }) },
    help: 'fires when the input has become active count times within windowSec (then counts afresh)',
    fieldHelp: { count: 'How many activations.', windowSec: 'Within how many seconds.' },
    create: (r, api) => {
      const times = [];
      let last = null;
      return {
        onValue(v, seed) {
          const rising = v === 1 && last === 0;
          last = v;
          if (seed || !rising) return;
          const t = api.now();
          times.push(t);
          while (times.length && t - times[0] > r.windowSec * 1000) times.shift();
          if (times.length >= r.count) {
            times.length = 0;
            api.fire();
          }
        },
      };
    } },
  onTime: { needs: ['onSec', 'windowSec'], fields: { onSec: f.number({ min: 0.1 }), windowSec: f.number({ min: 0.1 }) },
    check: (r) => (r.onSec > 0 && r.windowSec > 0 && !(r.onSec <= r.windowSec) ? ['onSec must not be more than windowSec'] : []),
    help: 'in while the input has been active for onSec or more in total within the last windowSec (a sliding window: '
      + 'e.g. a pump on for over 30 minutes of any hour, in one run or many)',
    fieldHelp: { onSec: 'Seconds of on-time, added up, that puts it in.', windowSec: 'Over how many seconds back (a sliding window).' },
    create: (r, api) => {
      const W = r.windowSec * 1000;
      const need = r.onSec * 1000;
      const runs = []; // [start, end | null] — end null: on now
      let timer = null;
      const total = (t) => runs.reduce((s, [a, b]) => s + Math.max(0, Math.min(b ?? t, t) - Math.max(a, t - W)), 0);
      const check = () => {
        api.clearTimer(timer);
        timer = null;
        const t = api.now();
        while (runs.length && runs[0][1] !== null && runs[0][1] <= t - W) runs.shift();
        const sum = total(t);
        api.setState(sum >= need);
        // The total changes at a constant rate until the next break point (a run's start or end
        // leaving the window): wake at that point or where the total crosses `need`, whichever is first.
        const on = runs.length && runs.at(-1)[1] === null ? 1 : 0;
        const dropping = runs.some(([a, b]) => a <= t - W && (b === null || b > t - W)) ? 1 : 0;
        const rate = on - dropping;
        const next = runs.flatMap(([a, b]) => [a + W, b === null ? Infinity : b + W]).filter((x) => x > t);
        let when = Math.min(...next);
        if (rate > 0 && sum < need) when = Math.min(when, t + (need - sum) / rate);
        if (rate < 0 && sum >= need) when = Math.min(when, t + (sum - need) / -rate + 1);
        if (Number.isFinite(when)) timer = api.setTimer(Math.max(1, Math.ceil(when - t)), check);
      };
      return {
        onValue(v) {
          const t = api.now();
          const open = runs.length && runs.at(-1)[1] === null;
          if (v === 1 && !open) runs.push([t, null]);
          else if (v === 0 && open) runs.at(-1)[1] = t;
          check();
        },
        stop: () => api.clearTimer(timer),
      };
    } },
  pulse: { needs: ['maxMs'], edge: true, fields: { maxMs: f.int({ min: 1 }) },
    help: 'fires when the input is active for less than maxMs and then released (a short press)',
    fieldHelp: { maxMs: 'The longest press, in milliseconds, that still counts as a short one.' },
    create: (r, api) => {
      let since = null;
      let last = null;
      return {
        onValue(v, seed) {
          const was = last;
          last = v;
          if (seed) return;
          if (v === 1 && was === 0) since = api.now();
          else if (v === 0 && was === 1 && since !== null) {
            if (api.now() - since < r.maxMs) api.fire();
            since = null;
          }
        },
      };
    } },
};

// ------------------------------------------------------------------ event tests (strings)


const TEXT = () => f.string({});
const fold = (row, x) => (row.ignoreCase ? String(x).toLowerCase() : String(x));
const textTest = (help, fn) => ({
  needs: ['text'], fields: { text: TEXT(), ignoreCase: f.bool({ default: false }) }, help,
  fieldHelp: { text: 'The text to look for.', ignoreCase: 'Ticked: capitals and small letters count as the same.' },
  passes: (v, row) => v !== undefined && v !== null && fn(fold(row, v), fold(row, row.text)),
});
const EVENT = {
  equals: textTest('the field is exactly this text', (v, t) => v === t),
  contains: textTest('the field contains this text', (v, t) => v.includes(t)),
  startsWith: textTest('the field starts with this text', (v, t) => v.startsWith(t)),
  endsWith: textTest('the field ends with this text', (v, t) => v.endsWith(t)),
  pattern: { needs: ['pattern'], fields: { pattern: f.regex({}) }, help: 'the field matches this regular expression ((?i) at the start: any case)',
    fieldHelp: { pattern: 'A regular expression, e.g. Account \\d+ Registered (\\d+ = one or more digits; . = any character; ^ = the start; $ = the end).' },
    compile: (row) => compileRegex(row.pattern), passes: (v, row, re) => v !== undefined && v !== null && re.test(String(v)) },
  notPattern: { needs: ['pattern'], fields: { pattern: f.regex({}) }, help: 'the field does NOT match this regular expression',
    fieldHelp: { pattern: 'A regular expression; the row passes when the field does not match it.' },
    compile: (row) => compileRegex(row.pattern), passes: (v, row, re) => v === undefined || v === null || !re.test(String(v)) },
  range: { fields: { min: f.number({}), max: f.number({}) }, missingPasses: true,
    check: (r) => (r.min === undefined && r.max === undefined ? ['test = range needs min and/or max'] : []),
    help: 'the field, read as a number, is within min…max (either may be left out); an event without the field passes',
    fieldHelp: { min: 'The lowest number that passes (empty = no lower limit).', max: 'The highest number that passes (empty = no upper limit).' },
    passes: (v, row) => {
      const n = Number(v);
      return Number.isFinite(n) && (row.min === undefined || n >= row.min) && (row.max === undefined || n <= row.max);
    } },
};

for (const [name, def] of Object.entries(VALUE)) registerRuleTest('value', name, def);
for (const [name, def] of Object.entries(LOGIC)) registerRuleTest('logic', name, def);
for (const [name, def] of Object.entries(EVENT)) registerRuleTest('event', name, def);
