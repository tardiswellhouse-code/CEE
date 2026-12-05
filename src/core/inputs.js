// Inputs registry (engine v2, docs/plugin-architecture.md §4). Every input a plugin provides is
// declared by the config loader (config.inputs, id = "<plugin>.<name>") and published here:
//   logic  — 0 / 1 levels (a GPIO pin)            update(level)
//   value  — numbers with a unit (a temperature)   update(number)
//   event  — things that happen (a syslog line, a file's new contents)   event(payload)
// Every input can also be stale (its source stopped answering): stale(true, why) / update clears it.
// Rules (cause types logic / value / event) subscribe; /diagnostic and /api/state read snapshot().
//
// Subscribers get { type: 'value' | 'event' | 'stale', value, payload?, stale, why? }.
// Times: updatedAt = wall clock (display), mono = performance.now() (rules; the Pi's clock jumps
// when NTP first syncs).

export function createInputs({ config, logger, mono = () => performance.now(), wall = () => Date.now() }) {
  const inputs = new Map();
  for (const [id, def] of Object.entries(config.inputs ?? {})) {
    inputs.set(id, { id, def, value: null, stale: false, why: null, updatedAt: null, mono: null, events: 0, subs: new Set() });
  }
  const get = (id) => {
    const i = inputs.get(id);
    if (!i) throw new Error(`no input '${id}'`);
    return i;
  };
  const notify = (i, msg) => {
    for (const fn of i.subs) {
      try {
        fn(msg);
      } catch (err) {
        logger.error('input.subscriberFailed', { input: i.id, err });
      }
    }
  };

  /** The handle a plugin publishes through. */
  function handle(id) {
    const i = get(id);
    return {
      id,
      def: i.def,
      update(value) {
        const changed = value !== i.value || i.stale;
        i.value = value;
        i.updatedAt = wall();
        i.mono = mono();
        if (i.stale) {
          i.stale = false;
          i.why = null;
          logger.info('input.fresh', { input: id });
          notify(i, { type: 'stale', value, stale: false });
        }
        if (changed || i.def.kind === 'value') notify(i, { type: 'value', value, stale: false });
      },
      event(payload) {
        i.value = payload.value ?? null;
        i.updatedAt = wall();
        i.mono = mono();
        i.events += 1;
        const wasStale = i.stale;
        if (wasStale) {
          i.stale = false;
          i.why = null;
          logger.info('input.fresh', { input: id });
          notify(i, { type: 'stale', value: i.value, stale: false });
        }
        notify(i, { type: 'event', value: i.value, payload, stale: false });
      },
      stale(isStale, why = null) {
        if (isStale === i.stale) {
          if (isStale) i.why = why ?? i.why;
          return;
        }
        i.stale = isStale;
        i.why = isStale ? why : null;
        logger[isStale ? 'warn' : 'info'](isStale ? 'input.stale' : 'input.fresh', { input: id, why });
        notify(i, { type: 'stale', value: i.value, stale: isStale, why });
      },
    };
  }

  return {
    has: (id) => inputs.has(id),
    handle,
    /** Current state of one input (rules seed from it). */
    current(id) {
      const i = get(id);
      return { value: i.value, stale: i.stale, why: i.why, updatedAt: i.updatedAt, mono: i.mono, seen: i.updatedAt !== null };
    },
    /** An expression's view: in.<id> → the reading (0 until the first; booleans as 1/0), in.<id>.stale. */
    read(id, prop = 'value') {
      const i = inputs.get(id);
      if (prop === 'stale') return !i || i.stale || i.updatedAt === null;
      const v = i?.value;
      if (v === null || v === undefined) return 0;
      return typeof v === 'boolean' ? Number(v) : v;
    },
    subscribe(id, fn) {
      const i = get(id);
      i.subs.add(fn);
      return () => i.subs.delete(fn);
    },
    snapshot() {
      return [...inputs.values()].map((i) => ({
        id: i.id, plugin: i.def.plugin, kind: i.def.kind, unit: i.def.unit ?? '', label: i.def.label ?? '',
        value: i.value, stale: i.stale, why: i.why, updatedAt: i.updatedAt, events: i.events,
      }));
    },
  };
}
