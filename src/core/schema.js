// Minimal schema system for INI sections: per-key type coercion, defaults, required keys,
// numbered groups (`condition.0.cause` → conditions[0].cause) and strict unknown/duplicate
// key detection (decisions.md, 2026-11-14: strict loader). No dependencies.

import { compileRegex } from './regex.js';

/** Field builders. Options: required, default, min, max, secret, requiredWhenEnabled, nonEmpty, pattern. */
export const f = {
  string: (o = {}) => ({ type: 'string', ...o }),
  regex: (o = {}) => ({ type: 'regex', ...o }),
  int: (o = {}) => ({ type: 'int', ...o }),
  number: (o = {}) => ({ type: 'number', ...o }),
  bool: (o = {}) => ({ type: 'bool', ...o }),
  enum: (values, o = {}) => ({ type: 'enum', values, ...o }),
  ipv4: (o = {}) => ({ type: 'ipv4', ...o }),
  intList: (o = {}) => ({ type: 'intList', ...o }),
  /** '*' or comma list of N / N-M within [min, max] → '*' | [[a, b], ...]; inclusive, a > b wraps */
  rangeList: (o = {}) => ({ type: 'rangeList', ...o }),
};

const NUMBER_RE = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
const ok = (value) => ({ ok: true, value });
const fail = (message) => ({ ok: false, message });

function inRange(field, n) {
  if (field.min !== undefined && n < field.min) return fail(`must be >= ${fmt(field, field.min)}, got ${fmt(field, n)}`);
  if (field.max !== undefined && n > field.max) return fail(`must be <= ${fmt(field, field.max)}, got ${fmt(field, n)}`);
  return ok(n);
}
const fmt = (field, n) => (field.hex ? `0x${n.toString(16)}` : String(n));

function parseInt10or16(raw) {
  if (/^[+-]?\d+$/.test(raw)) return Number.parseInt(raw, 10);
  if (/^0x[0-9a-f]+$/i.test(raw)) return Number.parseInt(raw.slice(2), 16);
  return null;
}

/** Coerce one raw string according to a field definition. */
export function coerce(field, raw) {
  switch (field.type) {
    case 'string':
      if (field.nonEmpty && raw === '') return fail('must not be empty');
      if (field.pattern && raw !== '' && !field.pattern.test(raw)) {
        return fail(field.patternMessage ?? `invalid value '${raw}'`);
      }
      return ok(raw);
    case 'regex':
      if (field.nonEmpty && raw === '') return fail('must not be empty');
      try {
        compileRegex(raw); // a leading (?i) / (?m) / (?s) is allowed (src/core/regex.js)
        return ok(raw);
      } catch (err) {
        return fail(`invalid regular expression: ${err.message}`);
      }
    case 'int': {
      const n = parseInt10or16(raw);
      if (n === null) return fail(`expected an integer, got '${raw}'`);
      return inRange(field, n);
    }
    case 'number': {
      if (!NUMBER_RE.test(raw)) return fail(`expected a number, got '${raw}'`);
      return inRange(field, Number(raw));
    }
    case 'bool': {
      const v = raw.toLowerCase();
      if (v === 'true') return ok(true);
      if (v === 'false') return ok(false);
      return fail(`expected true or false, got '${raw}'`);
    }
    case 'enum': {
      const hit = field.values.find((v) => v.toLowerCase() === raw.toLowerCase());
      return hit !== undefined ? ok(hit) : fail(`expected one of ${field.values.join(', ')}, got '${raw}'`);
    }
    case 'ipv4': {
      const parts = raw.split('.');
      const valid =
        parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
      return valid ? ok(raw) : fail(`expected an IPv4 address, got '${raw}'`);
    }
    case 'intList': {
      if (raw === '') return ok([]);
      const out = [];
      for (const item of raw.split(',').map((s) => s.trim())) {
        const n = parseInt10or16(item);
        if (n === null) return fail(`expected a comma-separated list of integers, got '${raw}'`);
        const r = inRange(field, n);
        if (!r.ok) return r;
        out.push(n);
      }
      return ok(out);
    }
    case 'rangeList': {
      if (raw === '*') return ok('*');
      const out = [];
      for (const item of raw.split(',').map((s) => s.trim())) {
        const m = /^(\d+)(?:-(\d+))?$/.exec(item);
        if (!m) return fail(`expected '*' or ranges like 7-22 or 1,3,5, got '${raw}'`);
        const a = Number(m[1]);
        const b = m[2] === undefined ? a : Number(m[2]);
        for (const n of [a, b]) {
          const r = inRange(field, n);
          if (!r.ok) return r;
        }
        // Both ends inclusive; a > b wraps around (e.g. hours 22-6 = 22:00 through 06:59).
        out.push([a, b]);
      }
      return ok(out);
    }
    default:
      throw new Error(`schema bug: unknown field type ${field.type}`);
  }
}

/**
 * Apply a schema to one parsed section.
 * @param {{fields?: object, groups?: object, check?: (values) => string[]}} schema
 *   groups: { name: { fields: {...}, min?: number, keyed?: RegExp, keyMessage? } }
 *     numbered (default): name.0.f, name.1.f … → an array, numbered 0, 1, 2… without gaps;
 *     keyed: name.<key>.f where <key> matches `keyed` (a GPIO pin, a channel, a 1-Wire id)
 *       → an array of { key, …fields } in file order (keys in any order, no gaps rule).
 * @param {{name: string, line: number, entries: {key, value, line}[]}} section
 * @param {{file: string, mode?: 'public'|'secret'}} ctx
 *   public: normal config file — secret keys rejected, defaults filled, required enforced.
 *   secret: secrets file — only secret keys allowed, nothing filled in. Secret fields of keyed
 *           groups (e.g. <group>.<key>.pin) come back as rows: { group: Map<key, values> }.
 * @returns {{values: object, errors: object[]}}
 */
export function applySchema(schema, section, { file, mode = 'public' }) {
  const fields = schema.fields ?? {};
  const groups = schema.groups ?? {};
  const errors = [];
  const values = {};
  const err = (line, key, message) =>
    errors.push({ file, line, section: section.name, key, message });

  const fieldByLower = new Map(Object.keys(fields).map((k) => [k.toLowerCase(), k]));
  const groupByLower = new Map(Object.keys(groups).map((k) => [k.toLowerCase(), k]));
  const groupData = Object.fromEntries(Object.keys(groups).map((g) => [g, new Map()]));
  const seen = new Map();
  let retiredSaid = false;
  const present = new Set(); // fields given (even if invalid): never also report them as missing

  for (const { key, value, line } of section.entries) {
    const lower = key.toLowerCase();
    if (seen.has(lower)) {
      err(line, key, `duplicate key '${key}' (first set on line ${seen.get(lower)})`);
      continue;
    }
    seen.set(lower, line);

    const gm = /^([a-z][a-z0-9_]*)\.([A-Za-z0-9_-]+)\.([a-z][a-z0-9_]*)$/i.exec(key);
    if (gm && groupByLower.has(gm[1].toLowerCase())) {
      const gName = groupByLower.get(gm[1].toLowerCase());
      const g = groups[gName];
      const fName = Object.keys(g.fields).find((k) => k.toLowerCase() === gm[3].toLowerCase());
      if (!fName) {
        err(line, key, `unknown key '${key}'${suggest(gm[3], Object.keys(g.fields), `${gName}.${gm[2]}.`)}`);
        continue;
      }
      if (g.keyed) {
        if (!g.keyed.test(gm[2])) {
          err(line, key, `'${gm[2]}' is not a valid ${gName} key${g.keyMessage ? ` (${g.keyMessage})` : ''}`);
          continue;
        }
      } else if (!/^\d+$/.test(gm[2])) {
        err(line, key, `${gName} entries are numbered: ${gName}.0.${fName}, ${gName}.1.${fName} …`);
        continue;
      } else if (gm[2].length > 1 && gm[2].startsWith('0')) {
        err(line, key, `group index must not have leading zeros: '${key}'`);
        continue;
      }
      const gField = g.fields[fName];
      if (mode === 'public' && gField.secret) {
        err(line, key, `'${key}' is a secret: it belongs in the secrets file, not here`);
        continue;
      }
      if (mode === 'secret' && (!gField.secret || !g.keyed)) {
        err(line, key, `'${key}' is not a secret and does not belong in the secrets file`);
        continue;
      }
      const idx = g.keyed ? gm[2] : Number(gm[2]);
      if (!groupData[gName].has(idx)) groupData[gName].set(idx, { line, values: {}, present: new Set() });
      groupData[gName].get(idx).present.add(fName);
      const r = coerce(g.fields[fName], value);
      if (!r.ok) err(line, key, `${key}: ${r.message}`);
      else groupData[gName].get(idx).values[fName] = r.value;
      continue;
    }

    const name = fieldByLower.get(lower);
    const retired = gm && schema.retiredGroups?.[gm[1].toLowerCase()];
    if (!name && retired) { // a group that was renamed / restructured: one message per section
      if (!retiredSaid) err(line, key, retired);
      retiredSaid = true;
      continue;
    }
    const gone = !name && schema.retiredKeys?.[lower]; // a key that was removed: say what replaces it
    if (gone) {
      err(line, key, `${key} is retired: ${gone}`);
      continue;
    }
    if (!name) {
      const known = [...Object.keys(fields), ...Object.keys(groups).map((g) => `${g}.N.*`)];
      err(line, key, `unknown key '${key}'${suggest(key, Object.keys(fields))}${knownList(known)}`);
      continue;
    }
    const field = fields[name];
    if (mode === 'public' && field.secret) {
      err(line, key, `'${name}' is a secret: it belongs in the secrets file, not here`);
      continue;
    }
    if (mode === 'secret' && !field.secret) {
      err(line, key, `'${name}' is not a secret and does not belong in the secrets file`);
      continue;
    }
    present.add(name);
    const r = coerce(field, value);
    if (!r.ok) err(line, key, `${name}: ${r.message}`);
    else values[name] = r.value;
  }

  if (mode === 'secret') {
    const rows = Object.fromEntries(Object.entries(groupData).filter(([, m]) => m.size)
      .map(([gName, m]) => [gName, new Map([...m].map(([k, item]) => [k, { line: item.line, values: item.values }]))]));
    return { values, errors, rows };
  }

  for (const [name, field] of Object.entries(fields)) {
    if (present.has(name) || field.secret) continue;
    if (field.required) err(section.line, name, `missing required key '${name}'`);
    else if ('default' in field) values[name] = field.default;
  }

  for (const [gName, g] of Object.entries(groups)) {
    const entries = g.keyed ? [...groupData[gName].entries()] : [...groupData[gName].entries()].sort((a, b) => a[0] - b[0]);
    const list = [];
    entries.forEach(([idx, item], pos) => {
      if (g.keyed) {
        item.values = { key: idx, ...item.values };
        Object.defineProperty(item.values, 'line', { value: item.line }); // for errors about this row
      }
      else if (idx !== pos) {
        err(item.line, `${gName}.${idx}`, `${gName} entries must be numbered 0, 1, 2... without gaps (expected ${gName}.${pos})`);
      }
      for (const [fName, field] of Object.entries(g.fields)) {
        if (item.present.has(fName) || field.secret) continue;
        if (field.required) err(item.line, `${gName}.${idx}.${fName}`, `missing required key '${gName}.${idx}.${fName}'`);
        else if ('default' in field) item.values[fName] = field.default;
      }
      list.push(item.values);
    });
    if (g.min && list.length < g.min && !retiredSaid) { // an old-format section: its message says it all
      err(section.line, `${gName}.0`, `at least ${g.min} ${gName} entr${g.min === 1 ? 'y is' : 'ies are'} required (${gName}.0.*)`);
    }
    values[gName] = list;
  }

  if (schema.check && errors.length === 0) {
    for (const message of schema.check(values)) err(section.line, '', message);
  }
  return { values, errors };
}

function knownList(names) {
  return names.length ? ` (known keys: ${names.join(', ')})` : ' (this section takes no keys)';
}

/** "did you mean" for typos: closest candidate within edit distance 2. */
export function suggest(word, candidates, prefix = '') {
  let best = null;
  let bestD = 3;
  for (const c of candidates) {
    const d = editDistance(word.toLowerCase(), c.toLowerCase());
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best ? ` — did you mean '${prefix}${best}'?` : '';
}

function editDistance(a, b) {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}
