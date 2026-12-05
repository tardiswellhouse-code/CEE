// 6-field cron schedules: `sec min hour day-of-month month day-of-week` (spec §6.3).
// Each field: `*`, a number, a range `a-b`, a step `*/n`, `a-b/n` or `a/n` (a to the field's
// maximum), or a comma list of those. Day-of-week 0–7 (0 and 7 = Sunday).
// Day rule (classic cron): if both day-of-month and day-of-week are restricted, a day matches
// when EITHER matches; if one is `*`, only the other counts.
// No month/day names. Used by the config loader (validation) and the cron cause plugin.

const FIELDS = [
  { name: 'second', min: 0, max: 59 },
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day-of-week', min: 0, max: 7 },
];

export class CronError extends Error {}

function parseField(text, { name, min, max }) {
  const set = new Set();
  for (const part of text.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new CronError(`${name}: cannot read '${part}'`);
    let lo = min;
    let hi = max;
    if (m[1] !== '*') {
      lo = Number(m[2]);
      hi = m[3] !== undefined ? Number(m[3]) : m[4] !== undefined ? max : lo;
    }
    const step = m[4] !== undefined ? Number(m[4]) : 1;
    if (lo < min || hi > max) throw new CronError(`${name}: '${part}' is outside ${min}-${max}`);
    if (lo > hi) throw new CronError(`${name}: range '${part}' runs backwards`);
    if (step < 1) throw new CronError(`${name}: step must be at least 1`);
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  return set;
}

/**
 * @param {string} schedule
 * @returns {{ matches(date: Date): boolean, source: string }}
 */
export function parseCron(schedule) {
  const parts = schedule.trim().split(/\s+/);
  if (parts.length !== 6) throw new CronError(`expected 6 fields (sec min hour dom month dow), got ${parts.length}`);
  const [sec, min, hour, dom, month, dow] = parts.map((p, i) => parseField(p, FIELDS[i]));
  if (dow.has(7)) dow.add(0);
  const domRestricted = parts[3] !== '*';
  const dowRestricted = parts[5] !== '*';
  return {
    source: schedule,
    matches(d) {
      if (!sec.has(d.getSeconds()) || !min.has(d.getMinutes()) || !hour.has(d.getHours())) return false;
      if (!month.has(d.getMonth() + 1)) return false;
      const domOk = dom.has(d.getDate());
      const dowOk = dow.has(d.getDay());
      if (domRestricted && dowRestricted) return domOk || dowOk;
      return domOk && dowOk;
    },
  };
}
