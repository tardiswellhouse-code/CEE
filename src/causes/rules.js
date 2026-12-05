// Rules over inputs: cause types logic, value and event (schemas: src/core/configSchemas.js; the
// tests themselves: src/causes/ruleTests.js — built-ins and plugins' own). A rule subscribes to its
// input in the inputs registry (src/core/inputs.js) and emits through the Cause Manager with
// { source: section, section }, so the section's active flag and filters apply. The state found at
// start, or the first reading, only seeds a line — it is not a change — except that a level line
// (high / low / on = while) fires from it once it has held its time.

import { getField } from '../plugins/file/watch.js';
import { ruleTest } from './ruleTests.js';
import { lineTrigger } from '../core/configSchemas.js';

const perfNow = () => performance.now();

// ------------------------------------------------------------------ the line engine (logic, value)

/**
 * One state machine per line (decisions.md 2026-11-24): the line's test calls api.setState(in) /
 * api.fire(); this does the hold (`for`), the one emit and its repeats. Triggers (lineTrigger):
 *   while  a level: fires once the state has held `for` s — from start-up too — and again when the
 *          line is re-armed (its cause or section activated) while the state still holds
 *   enter / leave  a real change into / out of the state, held `for` s (never at start-up)
 *   edge   the test fires (count, pulse, change, crossing)
 */
function makeLines({ name, rule, cfg, emit, logger, mono }) {
  return cfg.line.map((l, index) => {
    const { test, on } = lineTrigger(rule, l);
    const t = ruleTest(rule, test);
    const hold = (l.for ?? 0) * 1000;
    const st = { l, on, t, inState: null, pending: null, repeat: null, rearm: null, rearmWanted: false, timers: new Set() };

    const fire = () => emit(l.emit);
    const clearRepeat = () => {
      clearInterval(st.repeat);
      st.repeat = null;
    };
    const startRepeat = () => {
      clearRepeat();
      if (on === 'while' && st.inState && l.repeatSec > 0) st.repeat = setInterval(fire, l.repeatSec * 1000);
    };
    const settle = (s) => {
      st.pending = null;
      if (s === st.inState) return;
      const seeding = st.inState === null;
      st.inState = s;
      if (!s) {
        clearTimeout(st.rearm);
        st.rearm = null;
        st.rearmWanted = false;
      }
      if (seeding) return startRepeat(); // the state found at start only seeds (a level with for = 0: below)
      logger.info('rule.state', { cause: name, input: cfg.input, line: index, when: l.when, state: s ? 'in' : 'out' });
      if (on === 'edge') {
        if (t.edgeFilter?.(l, s)) fire();
        return;
      }
      if ((on === 'enter' && s) || (on === 'leave' && !s) || (on === 'while' && s)) fire();
      startRepeat();
    };
    const propose = (s) => {
      if (st.inState === null) {
        // A level line that is already in at start-up fires once it has held `for` seconds.
        if (on === 'while' && s) {
          if (!(hold > 0)) {
            settle(true);
            return fire();
          }
          st.inState = false; // seed as out, then come in after the hold
        } else return settle(s);
      }
      if (!(hold > 0)) return settle(s);
      if (s === st.inState) {
        if (st.pending) clearTimeout(st.pending.timer);
        st.pending = null;
        if (st.rearmWanted && !st.rearm) startRearm(); // a flicker interrupted a re-arm: it starts again
        return;
      }
      if (st.pending?.state === s) return; // already waiting for this state
      if (st.pending) clearTimeout(st.pending.timer);
      st.pending = { state: s, timer: setTimeout(() => settle(s), hold) };
      if (!s) { // leaving: a re-arm needs the state to hold without a break
        clearTimeout(st.rearm);
        st.rearm = null;
      }
    };
    const api = {
      setState: (s) => propose(Boolean(s)),
      fire: () => {
        logger.info('rule.fired', { cause: name, input: cfg.input, line: index, when: l.when });
        fire();
      },
      isIn: () => st.inState,
      now: mono,
      setTimer: (ms, fn) => {
        const id = setTimeout(() => { st.timers.delete(id); fn(); }, ms);
        st.timers.add(id);
        return id;
      },
      clearTimer: (id) => {
        if (id === null || id === undefined) return;
        clearTimeout(id);
        st.timers.delete(id);
      },
    };
    st.h = t.create(l, api);
    /** Its cause / section was activated: a level line still in fires again after its hold. */
    function startRearm() {
      clearTimeout(st.rearm);
      st.rearm = setTimeout(() => {
        st.rearm = null;
        st.rearmWanted = false;
        if (!st.inState) return;
        logger.info('rule.rearmed', { cause: name, line: index, emit: l.emit });
        fire();
        startRepeat();
      }, hold);
    }
    st.rearmNow = () => {
      if (on !== 'while' || !st.inState) return;
      st.rearmWanted = true;
      if (st.pending?.state === false) return; // wavering now: starts when it settles back in
      startRearm();
    };
    st.stop = () => {
      if (st.pending) clearTimeout(st.pending.timer);
      clearTimeout(st.rearm);
      clearRepeat();
      for (const id of st.timers) clearTimeout(id);
      st.h.stop?.();
    };
    return st;
  });
}

/** Re-arm lines when their cause or their section is activated (ACTIVATE_CAUSE, or an UNTIL CAUSE). */
function watchActivation({ name, cm, lines }) {
  const onCause = (cause) => { for (const st of lines) if (st.l.emit === cause) st.rearmNow(); };
  const onSection = (section) => { if (section === name) for (const st of lines) st.rearmNow(); };
  cm.on?.('causeActivated', onCause);
  cm.on?.('activated', onSection);
  return () => {
    cm.off?.('causeActivated', onCause);
    cm.off?.('activated', onSection);
  };
}

// ------------------------------------------------------------------ logic

export function createLogic({ name, cfg, cm, inputs, logger, mono = perfNow }) {
  const emit = (cause) => cause && cm.emit(cause, { source: name, section: name });
  const rows = makeLines({ name, rule: 'logic', cfg, emit, logger, mono });
  let unsub = null;
  let unwatch = null;
  let seeded = false;
  let level = null;
  const onValue = (raw) => {
    const v = raw ? 1 : 0;
    const seed = !seeded;
    seeded = true;
    level = v;
    for (const st of rows) st.h.onValue(v, seed);
  };
  return {
    start() {
      unwatch = watchActivation({ name, cm, lines: rows });
      unsub = inputs.subscribe(cfg.input, (m) => { if (m.type === 'value') onValue(m.value); });
      const cur = inputs.current(cfg.input);
      if (cur.seen && cur.value !== null) onValue(cur.value);
    },
    stop() {
      unsub?.();
      unwatch?.();
      for (const st of rows) st.stop();
    },
    get level() { return level; },
    get states() { return rows.map((st) => st.inState); },
  };
}

// ------------------------------------------------------------------ value

export function createValue({ name, cfg, cm, inputs, logger, vars, mono = perfNow, clock = () => new Date() }) {
  const emit = (cause) => cause && cm.emit(cause, { source: name, section: name });
  const rows = makeLines({ name, rule: 'value', cfg, emit, logger, mono });
  const window = [];
  let unsub = null;
  let unwatch = null;

  function transform(raw) {
    if (!cfg.transformExpr) return raw;
    const d = clock();
    const h = d.getHours();
    return Number(cfg.transformExpr.fn({
      x: raw,
      time: { hour: h, hour12: h % 12 || 12, minute: d.getMinutes(), second: d.getSeconds(), dayOfWeek: d.getDay() },
      var: (n) => vars?.get(n) ?? 0,
      input: (id, prop) => inputs?.read(id, prop) ?? (prop === 'stale' ? true : 0),
    }));
  }
  function smooth(x) {
    if (cfg.smooth === 'none') return x;
    window.push(x);
    if (window.length > cfg.smoothN) window.shift();
    if (cfg.smooth === 'mean') return window.reduce((a, b) => a + b, 0) / window.length;
    const s = [...window].sort((a, b) => a - b);
    const mid = s.length >> 1;
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }
  function onValue(raw) {
    let x = transform(raw);
    if (!Number.isFinite(x)) {
      logger.warn('rule.badValue', { cause: name, input: cfg.input, raw, value: x });
      return;
    }
    x = smooth(x);
    for (const st of rows) st.h.onValue(x, false);
  }
  const onStale = (s) => { for (const st of rows) st.h.onStale?.(s); };

  return {
    start() {
      unwatch = watchActivation({ name, cm, lines: rows });
      unsub = inputs.subscribe(cfg.input, (m) => {
        if (m.type === 'value') onValue(m.value);
        else if (m.type === 'stale') onStale(m.stale);
      });
      const cur = inputs.current(cfg.input);
      onStale(cur.stale); // a stale test's first state only seeds
      if (cur.seen && cur.value !== null && !cur.stale) onValue(cur.value);
    },
    stop() {
      unsub?.();
      unwatch?.();
      for (const st of rows) st.stop();
    },
    onValue, // tests
    get states() { return rows.map((st) => st.inState); },
  };
}

// ------------------------------------------------------------------ event

/** A where row (test) or a line (when): its test from the registry, compiled once (a regex, …). */
function compileRow(row) {
  const test = ruleTest('event', row.when ?? row.test);
  return { row, test, field: row.field ?? 'value', state: test.compile ? test.compile(row) : null };
}

/** Does this compiled row pass for the event? (a missing field fails, except where the test says so) */
export function rowPasses(c, payload) {
  const v = c.field === 'value' ? payload.value : getField(payload, c.field);
  if ((v === undefined || v === null) && c.test.missingPasses) return true;
  return c.test.passes(v, c.row, c.state);
}

export function createEvent({ name, cfg, cm, inputs, logger }) {
  const emit = (cause) => cause && cm.emit(cause, { source: name, section: name });
  // lines that fire the same cause are ANDed (decisions.md 2026-12-04): one group per cause, in first-line order
  const groups = new Map();
  for (const t of cfg.line) groups.set(t.emit, [...(groups.get(t.emit) ?? []), compileRow(t)]);
  let unsub = null;

  function onEvent(payload) {
    if (payload.initial) return; // the value found at start only seeds
    logger.debug('rule.event', { cause: name, input: cfg.input, value: String(payload.value ?? '').slice(0, 200) });
    emit(cfg.emitOnChange);
    for (const [cause, rows] of groups) if (rows.every((r) => rowPasses(r, payload))) emit(cause);
  }

  return {
    start() {
      unsub = inputs.subscribe(cfg.input, (m) => {
        if (m.type === 'event') onEvent(m.payload);
        else if (m.type === 'stale') emit(m.stale ? cfg.emitOnStale : cfg.emitOnFresh);
      });
      if (inputs.current(cfg.input).stale) emit(cfg.emitOnStale);
    },
    stop() { unsub?.(); },
    onEvent, // tests
  };
}

export { compileRow };
