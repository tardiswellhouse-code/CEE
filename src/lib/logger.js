// Structured JSON-lines logger (spec §12): one object per line on a writable stream.
// Writes to stdout by default; under systemd that lands in journald. The final backend
// (journald vs files, spec-review B11) is decided in the logger step; callers only use
// this interface: log.debug|info|warn|error(event, fields) and log.child(fields).

export const LEVELS = Object.freeze({ DEBUG: 10, INFO: 20, WARN: 30, ERROR: 40 });

/** JSON.stringify drops Error properties; keep what is useful in a log. */
function replacer(_key, value) {
  if (value instanceof Error) {
    const out = { name: value.name, message: value.message, stack: value.stack };
    if (value.code !== undefined) out.code = value.code;
    if (value.cause !== undefined) out.cause = value.cause;
    return out;
  }
  if (typeof value === 'bigint') return value.toString();
  return value;
}

/**
 * @param {object} [opts]
 * @param {'DEBUG'|'INFO'|'WARN'|'ERROR'} [opts.level='INFO']
 * @param {{write(s: string): unknown}} [opts.stream=process.stdout]
 * @param {object} [opts.fields] fields added to every entry (e.g. { module: 'rm' })
 * @param {() => Date} [opts.clock] injectable for tests
 * @param {Set<(line: string, entry: object) => void>} [opts.taps] shared with children (log.tap)
 */
export function createLogger({
  level = 'INFO',
  stream = process.stdout,
  fields = {},
  clock = () => new Date(),
  taps = new Set(),
} = {}) {
  const levelName = String(level).toUpperCase();
  const threshold = LEVELS[levelName];
  if (threshold === undefined) throw new RangeError(`unknown log level: ${level}`);

  function write(lvl, event, data) {
    if (LEVELS[lvl] < threshold) return;
    const head = { ts: clock().toISOString(), level: lvl, event };
    // ts / level / event always win: a field with one of those names can't corrupt the entry.
    const entry = { ...head, ...fields, ...data, ...head };
    const line = JSON.stringify(entry, replacer);
    stream.write(line + '\n');
    for (const fn of taps) {
      try {
        fn(line, entry);
      } catch { /* a tap must never break logging */ }
    }
  }

  return Object.freeze({
    level: levelName,
    debug: (event, data) => write('DEBUG', event, data),
    info: (event, data) => write('INFO', event, data),
    warn: (event, data) => write('WARN', event, data),
    error: (event, data) => write('ERROR', event, data),
    child: (extra) => createLogger({ level: levelName, stream, fields: { ...fields, ...extra }, clock, taps }),
    /** Also hand every written line to fn (the web UI's live log). Returns an unsubscribe. */
    tap: (fn) => {
      taps.add(fn);
      return () => taps.delete(fn);
    },
  });
}
