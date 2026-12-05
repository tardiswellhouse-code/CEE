// {sys.var.name} / {sys.time.hour|hour12|minute|second|dayOfWeek|year|month|day|date|clock} /
// {input.<plugin>.<name>} placeholders in a step's text (SEND_EMAIL, WRITE_FILE, APPEND_FILE, SYSLOG,
// PLAY "…"). Checked when the config loads (an input must exist); filled in by run.interpolate() when
// the step runs. date = 2026-12-04, clock = 14:05:09 (decisions.md 2026-12-04: data logs).

const TIME = ['hour', 'hour12', 'minute', 'second', 'dayOfWeek', 'year', 'month', 'day', 'date', 'clock'];

/**
 * Throw a StepError for an unknown placeholder; record variable reads in refs.
 * sysOnly: only {sys.…} counts as a placeholder (JSON, whose own braces are literal).
 */
export function checkPlaceholders(text, { StepError, refs }, keyword, { sysOnly = false } = {}) {
  for (const ph of text.matchAll(sysOnly ? /\{((?:sys|input)\.[^}]*)\}/g : /\{([^}]*)\}/g)) {
    const inp = /^input\.([A-Za-z0-9_]+\.[A-Za-z0-9_]+)$/.exec(ph[1]);
    if (inp) {
      refs.inputs?.push({ name: inp[1], column: 1 });
      continue;
    }
    const p = /^sys\.(var|time)\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(ph[1]);
    if (!p || (p[1] === 'time' && !TIME.includes(p[2]))) {
      throw new StepError(`${keyword}: unknown placeholder {${ph[1]}} (use {sys.var.name}, {sys.time.hour} etc. or {input.<plugin>.<name>})`, 1);
    }
    if (p[1] === 'var') refs.varsRead.push({ name: p[2], column: 1 });
  }
}

/** Split "KEYWORD k1=… k2=…" into fields (values run to the next known key). */
export function keyFields(text, keyword, keys, StepError) {
  const args = text.slice(keyword.length);
  const re = new RegExp(`(^|\\s)(${keys.join('|')})=`, 'gi');
  const marks = [];
  let m;
  while ((m = re.exec(args))) marks.push({ key: m[2].toLowerCase(), start: m.index + m[1].length, valueStart: re.lastIndex });
  const fields = {};
  marks.forEach((mk, i) => {
    if (fields[mk.key] !== undefined) throw new StepError(`${keyword}: '${mk.key}=' given twice`, 1);
    fields[mk.key] = args.slice(mk.valueStart, i + 1 < marks.length ? marks[i + 1].start : args.length).trim();
  });
  return fields;
}
