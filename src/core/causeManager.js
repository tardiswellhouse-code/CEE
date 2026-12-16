// Cause Manager (spec §5, §16; amended in decisions.md 2026-11-14).
//
// Routes emitted cause names to their mapped effect list, after these checks in order:
//   unknown name → source section inactive → storm guard → unmapped / mapped to null →
//   time not synced (masked lists only) → outside time mask → idempotent and already busy.
// Qualified emissions are handed to the Resource Manager through a small interface:
//   rm.isBusy(effectList) → boolean   (active or waiting in the RM queue)
//   rm.request(effectList, { cause, source })
//
// Emissions are queued and processed in order on the next tick, so `EMIT a; EMIT b` routes
// a before b and an EMIT inside an effect list never recurses on the stack.
//
// Active state is per [cause.*] section — what ACTIVATE_CAUSE / DEACTIVATE_CAUSE name. Plugins
// listen for 'activated' / 'deactivated' (e.g. the AND-gate resets its counters on activate).

import { EventEmitter } from 'node:events';
import { timeMaskAllows } from './timeMask.js';
import { BUILTIN_CAUSES, ENGINE_EVENTS } from './configSchemas.js';
import { timeParts } from './expr.js';

/** More than STORM_LIMIT emissions of one name within STORM_WINDOW_MS → suppressed. */
export const STORM_LIMIT = 20;
export const STORM_WINDOW_MS = 1000;
const HOUR_MS = 3600 * 1000;

export class CauseManager {
  /**
   * @param {object} opts
   * @param {object} opts.config     loaded config (configLoader)
   * @param {{isBusy(name: string): boolean, request(name: string, info: object): void}} opts.rm
   * @param {object} opts.logger
   * @param {{isSynced(): boolean}} [opts.timeSync]
   * @param {() => Date} [opts.clock]     wall clock, for time masks
   * @param {() => number} [opts.now]     monotonic-ish ms, for the storm guard and filters
   * @param {{get(name: string): unknown}} [opts.vars]  sys.var store, for `when` guards
   * @param {{read(id: string, prop: string): unknown}} [opts.inputs]  plugin inputs (in.* names)
   */
  constructor({ config, rm, logger, timeSync = { isSynced: () => true }, clock = () => new Date(),
    now = () => performance.now(), vars = { get: () => 0 }, inputs = null }) {
    this.vars = vars;
    this.inputs = inputs;
    this.filters = new Map(); // `section\0name` → { counts: [], lastPassed, hourly: [] }
    this.settling = new Map(); // section → { timer, item }
    this.listLimits = new Map(); // effect list → { last, hourly: [] }
    this.config = config;
    this.rm = rm;
    this.log = logger;
    this.timeSync = timeSync;
    this.clock = clock;
    this.now = now;
    this.events = new EventEmitter();

    this.known = new Set(config.causeNames);
    this.active = new Map(Object.entries(config.causes).map(([name, c]) => [name, c.active]));
    // EMIT of a virtual cause's name obeys that virtual section's active flag.
    this.virtualSection = new Map(
      Object.entries(config.causes).filter(([, c]) => c.type === 'virtual').map(([name]) => [name, name]),
    );
    // DEACTIVATE_CAUSE <cause> (decisions.md 2026-11-24): single causes switched off, wherever they come
    // from; `UNTIL CAUSE <c>` switches them (or a section) back on when c happens.
    // startsOff: a fix only watched for once its problem has been seen.
    this.offCauses = new Set(Object.values(config.causes).flatMap((c) => c.startsOff ?? []));
    this.startsOff = new Set(this.offCauses);
    this.rearmOn = new Map(); // fix → { problems: Set, fixWasOff }
    this.offSince = new Map(); // cause or section switched off while running → when (wall clock, ISO)
    this.stats = new Map();
    this.storm = new Map();
    this.queue = [];
    this.scheduled = false;
    this.stopped = false;
    this.drainWaiters = [];
  }

  /** Events: 'cause' (name, {source}) for every emission past the active/storm checks;
   *  'activated' / 'deactivated' (section). */
  on(event, fn) {
    this.events.on(event, fn);
    return this;
  }

  off(event, fn) {
    this.events.off(event, fn);
    return this;
  }

  /**
   * Queue a cause emission.
   * @param {string} name   emitted cause name
   * @param {{source?: string, section?: string}} [info]
   *   source: who fired it (plugin section, 'emit', 'rest', 'web', 'engine')
   *   section: the [cause.*] section that emitted it — its active flag applies
   */
  /**
   * force: an admin "fire this cause" (decisions.md 2026-11-16) — no cause section is looked up,
   * so the section's active flag and filters (when, count, settle, cooldown, maxPerHour) don't
   * apply; the storm guard and every effect-list rule (idempotent, time mask, list cooldown) do.
   */
  emit(name, { source = 'unknown', section, settled = false, force = false, phone } = {}) {
    if (this.stopped) return;
    // phone: the phone whose call this is (SIP), for effect lists with channel = caller
    this.queue.push({ name, source, section: force ? undefined : section, settled, force, phone });
    if (!this.scheduled) {
      this.scheduled = true;
      setImmediate(() => this.#drain());
    }
  }

  /** Resolves once every queued emission (including ones queued while draining) is processed. */
  drain() {
    if (!this.scheduled && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.drainWaiters.push(resolve));
  }

  #drain() {
    this.scheduled = false;
    while (this.queue.length && !this.stopped) {
      const item = this.queue.shift();
      try {
        this.#process(item);
      } catch (err) {
        this.log.error('cause.error', { cause: item.name, err });
      }
    }
    if (this.queue.length === 0 || this.stopped) {
      const waiters = this.drainWaiters.splice(0);
      for (const w of waiters) w();
    }
  }

  #process({ name, source, section, settled, force, phone }) {
    if (!this.known.has(name)) {
      this.log.warn('cause.unknown', { cause: name, source });
      return;
    }
    const stat = this.#stat(name);
    if (force) this.log.info('cause.forced', { cause: name, source });

    const sec = force ? undefined : section ?? this.virtualSection.get(name);
    if (sec && !this.isActive(sec)) return this.#suppress(stat, name, 'inactive', { source, section: sec }, 'debug');
    if (!force && this.offCauses.has(name)) return this.#suppress(stat, name, 'deactivated', { source }, 'debug');
    // The section's own time mask (decisions.md 2026-11-17); a forced emit has no section.
    const mask = sec ? this.config.causes[sec]?.timeMask : undefined;
    if (mask && mask !== '*') {
      if (!this.timeSync.isSynced()) return this.#suppress(stat, name, 'timeNotSynced', { source, section: sec });
      if (!timeMaskAllows(this.config.timeMasks[mask], this.clock())) {
        return this.#suppress(stat, name, 'causeTimeMask', { source, section: sec, timeMask: mask }, 'debug');
      }
    }

    // Generic per-section filters (decisions.md 2026-11-15), in order:
    // when → countN/countWindowSec → settleSec → cooldownSec → maxPerHour.
    // A section with settleSec / countN is expected to burst, so the storm guard applies to what
    // comes out of its filters; for everything else the guard comes first, as before.
    const secCfg = sec ? this.config.causes[sec] : undefined;
    const burstFiltered = Boolean(secCfg && (secCfg.settleSec > 0 || secCfg.countN > 1));
    if (!burstFiltered && this.#stormy(name)) return this.#suppress(stat, name, 'storm', { source }, 'debug');
    if (secCfg && !this.#passesFilters(secCfg, sec, { name, source, section, phone }, stat, settled)) return;
    if (burstFiltered && this.#stormy(name)) return this.#suppress(stat, name, 'storm', { source }, 'debug');

    this.#rearm(name); // DEACTIVATE_CAUSE … UNTIL CAUSE <this>
    // Watchers (AND-gate, retrigger timer, UNTIL CAUSE terminates) see every live emission, mapped or not.
    this.events.emit('cause', name, { source });

    const mapping = this.config.mappings[name];
    if (!mapping) {
      stat.unmapped++;
      this.log.info('cause.unmapped', { cause: name, source });
      return;
    }
    if (mapping.effectList === null) {
      stat.discarded++;
      this.log.debug('cause.discarded', { cause: name, source });
      return;
    }
    // Every list the cause starts, in priority order then by name (decisions.md 2026-11-24): each is
    // checked on its own (time mask, already running, rate limits); the RM then sorts out shared channels.
    for (const listName of mapping.effectLists ?? [mapping.effectList]) this.#route(name, listName, source, stat, phone);
  }

  /** One effect list a cause starts: its own rules, then the request to the RM. */
  #route(name, listName, source, stat, phone) {
    const list = this.config.effectLists[listName];
    if (list.timeMask !== '*') {
      if (!this.timeSync.isSynced()) {
        return this.#suppress(stat, name, 'timeNotSynced', { source, effectList: listName });
      }
      if (!timeMaskAllows(this.config.timeMasks[list.timeMask], this.clock())) {
        return this.#suppress(stat, name, 'timeMask', { source, effectList: listName, timeMask: list.timeMask });
      }
    }
    if (list.idempotent && this.rm.isBusy(listName)) {
      return this.#suppress(stat, name, 'idempotent', { source, effectList: listName });
    }
    // Rate limits on the effect list itself, whatever cause requests it.
    if (list.cooldownSec > 0 || list.maxPerHour > 0) {
      const t = this.now();
      const l = this.listLimits.get(listName) ?? { last: -Infinity, hourly: [] };
      this.listLimits.set(listName, l);
      if (t - l.last < list.cooldownSec * 1000) {
        return this.#suppress(stat, name, 'effectListCooldown', { source, effectList: listName });
      }
      while (l.hourly.length && l.hourly[0] <= t - HOUR_MS) l.hourly.shift();
      if (list.maxPerHour > 0 && l.hourly.length >= list.maxPerHour) {
        return this.#suppress(stat, name, 'effectListRateLimit', { source, effectList: listName, maxPerHour: list.maxPerHour });
      }
      l.last = t;
      l.hourly.push(t);
    }

    stat.fired++;
    stat.lastFired = this.clock().toISOString();
    this.log.info('cause.fired', { cause: name, effectList: listName, source });
    this.rm.request(listName, { cause: name, source, ...(phone ? { phone } : {}) });
  }

  /** true = carry on routing; false = suppressed or held back (settle). */
  #passesFilters(c, sec, item, stat, settled) {
    const { name, source } = item;
    const key = `${sec}\u0000${name}`;
    const st = this.filters.get(key) ?? { counts: [], lastPassed: -Infinity, hourly: [] };
    this.filters.set(key, st);
    const t = this.now();

    if (!settled) {
      if (c.whenExpr && !this.#guard(c.whenExpr, name)) {
        this.#suppress(stat, name, 'when', { source, section: sec }, 'debug');
        return false;
      }
      if (c.countN > 1) {
        st.counts.push(t);
        while (st.counts.length && st.counts[0] <= t - c.countWindowSec * 1000) st.counts.shift();
        if (st.counts.length < c.countN) {
          this.#suppress(stat, name, 'count', { source, section: sec, seen: st.counts.length, needed: c.countN }, 'debug');
          return false;
        }
        st.counts.length = 0;
      }
      if (c.settleSec > 0) {
        // Hold it: a later emission from the same section replaces it and restarts the wait.
        const pending = this.settling.get(sec);
        if (pending) clearTimeout(pending.timer);
        const timer = setTimeout(() => {
          this.settling.delete(sec);
          this.emit(item.name, { source: item.source, section: item.section, settled: true, phone: item.phone });
        }, c.settleSec * 1000);
        this.settling.set(sec, { timer, item });
        this.log.debug('cause.settling', { cause: name, section: sec, settleSec: c.settleSec });
        return false;
      }
    }
    if (c.cooldownSec > 0 && t - st.lastPassed < c.cooldownSec * 1000) {
      this.#suppress(stat, name, 'cooldown', { source, section: sec }, 'debug');
      return false;
    }
    while (st.hourly.length && st.hourly[0] <= t - HOUR_MS) st.hourly.shift();
    if (c.maxPerHour > 0 && st.hourly.length >= c.maxPerHour) {
      this.#suppress(stat, name, 'rateLimit', { source, section: sec, maxPerHour: c.maxPerHour });
      return false;
    }
    st.lastPassed = t;
    st.hourly.push(t);
    return true;
  }

  #guard(expr, name) {
    const d = this.clock();
    const h = d.getHours();
    const ctx = {
      t: 0,
      time: timeParts(d),
      var: (n) => this.vars.get(n),
      channel: (n) => this.rm.channel?.(n) ?? { idle: true, priority: 0, queueDepth: 0, streams: 0 },
      effectList: (n) => this.rm.effectList?.(n) ?? { state: 'inactive', active: false },
      env: () => 0,
      input: (id, prop) => this.inputs?.read(id, prop) ?? (prop === 'stale' ? true : 0),
    };
    try {
      return Boolean(expr.fn(ctx));
    } catch (err) {
      this.log.warn('cause.whenError', { cause: name, expr: expr.src, message: err.message });
      return false;
    }
  }

  #suppress(stat, name, reason, fields, level = 'info') {
    stat.suppressed[reason] = (stat.suppressed[reason] ?? 0) + 1;
    this.log[level]('cause.suppressed', { cause: name, reason, ...fields });
  }

  #stormy(name) {
    const t = this.now();
    let s = this.storm.get(name);
    if (!s || t - s.windowStart >= STORM_WINDOW_MS) {
      s = { windowStart: t, count: 0, warned: false };
      this.storm.set(name, s);
    }
    s.count++;
    if (s.count <= STORM_LIMIT) return false;
    if (!s.warned) {
      s.warned = true;
      this.log.warn('cause.storm', { cause: name, limit: STORM_LIMIT, windowMs: STORM_WINDOW_MS });
    }
    return true;
  }

  #stat(name) {
    let s = this.stats.get(name);
    if (!s) {
      s = { fired: 0, lastFired: null, unmapped: 0, discarded: 0, suppressed: {} };
      this.stats.set(name, s);
    }
    return s;
  }

  isActive(section) {
    if (BUILTIN_CAUSES.includes(section)) return true;
    return this.active.get(section) === true;
  }

  /**
   * ACTIVATE_CAUSE <name>: a [cause.*] section (all it emits), or else one cause by name — wherever it
   * comes from. Returns false (and warns) for an unknown name.
   */
  activate(name) {
    if (this.active.has(name)) return this.#setActive(name, true);
    if (!this.known.has(name)) return this.#unknown(name, 'activate');
    const was = this.offCauses.delete(name);
    this.offSince.delete(name);
    this.log.info('cause.activated', { cause: name, ...(was ? {} : { already: true }) });
    this.events.emit('causeActivated', name); // level lines that emit it fire again if their state holds
    return true;
  }

  /**
   * DEACTIVATE_CAUSE <name> [UNTIL CAUSE <fix>] — a section or a single cause, as for activate.
   * With UNTIL: the problem is off and its fix is watched for — switched on now if it was off; when
   * the fix happens the problem is switched back on and the fix goes back off (decisions.md 2026-11-24).
   */
  deactivate(name, { until = null } = {}) {
    let ok;
    if (this.active.has(name)) ok = this.#setActive(name, false);
    else if (!this.known.has(name)) return this.#unknown(name, 'deactivate');
    else {
      this.offCauses.add(name);
      if (!this.offSince.has(name)) this.offSince.set(name, this.clock().toISOString());
      this.log.info('cause.deactivated', { cause: name, ...(until ? { until } : {}) });
      this.events.emit('causeDeactivated', name);
      ok = true;
    }
    if (ok && until) {
      const fixWasOff = this.offCauses.has(until) || (this.active.has(until) && !this.isActive(until));
      if (!this.rearmOn.has(until)) this.rearmOn.set(until, { problems: new Set(), fixWasOff: false });
      const w = this.rearmOn.get(until);
      w.problems.add(name);
      w.fixWasOff ||= fixWasOff;
      if (fixWasOff) this.activate(until); // start watching for the fix
    }
    return ok;
  }

  /**
   * What is switched off while running (a problem waiting for its fix, or a plain DEACTIVATE_CAUSE):
   * [{ name, waitingFor (the fix, or null), since }] — not the fixes resting in startsOff.
   */
  latched() {
    const fixOf = (name) => [...this.rearmOn].find(([, w]) => w.problems.has(name))?.[0] ?? null;
    return [...this.offSince].filter(([name]) => !this.startsOff.has(name) || fixOf(name))
      .map(([name, since]) => ({ name, waitingFor: fixOf(name), since }))
      .sort((a, b) => a.since.localeCompare(b.since));
  }

  /** Clear a latch by hand (/diagnostic): watch the problem again now; its fix goes back to resting. */
  clear(name) {
    if (!this.offSince.has(name)) return false;
    for (const [fix, w] of [...this.rearmOn]) {
      if (!w.problems.delete(name) || w.problems.size) continue;
      this.rearmOn.delete(fix);
      if (w.fixWasOff) this.deactivate(fix);
    }
    this.log.info('cause.cleared', { cause: name });
    return this.activate(name);
  }

  /** Is this single cause switched on? (sections: isActive) */
  isCauseOn(name) {
    return !this.offCauses.has(name);
  }

  /** The fix happened: its problems are watched again, and the fix goes back off if it started off. */
  #rearm(cause) {
    const w = this.rearmOn.get(cause);
    if (!w) return;
    this.rearmOn.delete(cause);
    for (const p of w.problems) this.activate(p);
    if (w.fixWasOff) this.deactivate(cause);
  }

  #unknown(name, action) {
    this.log.warn('cause.unknownSection', { section: name, action });
    return false;
  }

  #setActive(section, value) {
    if (!this.active.has(section)) {
      this.log.warn('cause.unknownSection', { section, action: value ? 'activate' : 'deactivate' });
      return false;
    }
    // Activating an already-active cause still notifies plugins: spec §5.1 says reactivation
    // resets AND-gate counters (Appendix A relies on DEACTIVATE + ACTIVATE to reset).
    this.active.set(section, value);
    if (value) this.offSince.delete(section);
    else if (!this.offSince.has(section)) this.offSince.set(section, this.clock().toISOString());
    this.log.info(value ? 'cause.activated' : 'cause.deactivated', { section });
    this.events.emit(value ? 'activated' : 'deactivated', section);
    return true;
  }

  /** Snapshot for /diagnostic and tests. */
  getState() {
    const sections = {};
    for (const [name, c] of Object.entries(this.config.causes)) {
      sections[name] = { type: c.type, active: this.isActive(name) };
    }
    const causes = {};
    for (const [name, s] of this.stats) causes[name] = structuredClone(s);
    return { sections, causes, engineEvents: ENGINE_EVENTS, deactivated: [...this.offCauses], latched: this.latched(), startsOff: [...this.startsOff], queued: this.queue.length };
  }

  /** Stop routing; pending emissions are dropped. */
  stop() {
    this.stopped = true;
    for (const p of this.settling.values()) clearTimeout(p.timer);
    this.settling.clear();
    this.queue.length = 0;
    const waiters = this.drainWaiters.splice(0);
    for (const w of waiters) w();
  }
}
