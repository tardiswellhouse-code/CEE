#!/usr/bin/env node
// Convert logic / value causes from rule.N.* rows (emitOnEnter / emitOnLeave / emitWhileIn, holdMs /
// holdSec) to line.N.* lines — one when / for / emit per line (decisions.md 2026-11-24). Comments and
// everything else in the file are kept; behaviour is unchanged:
//   emitOnEnter → a change into the state  (logic active: rises, inactive: falls; other tests: on = enter)
//   emitOnLeave → a change out of it       (logic active: falls, inactive: rises; other tests: on = leave)
//   emitWhileIn → the level                (logic active: high, inactive: low; other tests: on while),
//                 with its repeatSec
//   holdMs (ms) / holdSec → for (seconds); the test's own fields go on every line made from the row.
// Event causes: rule.N.test → line.N.when, rule.N.emitCause → line.N.emit (the rest unchanged).
//
// usage: node scripts/migrate-rule-lines.mjs <mappings.ini> [out.ini]   (no out: rewrites the file)

import fs from 'node:fs';
import { ruleTest } from '../src/causes/ruleTests.js';

const EMITS = ['emitOnEnter', 'emitOnLeave', 'emitWhileIn'];
// the row's hold: holdMs (logic) / holdSec (value); a logic test's own holdSec (retrigger) is a parameter
const NOT_PARAMS = { logic: new Set(['test', ...EMITS, 'holdMs', 'repeatSec']), value: new Set(['test', ...EMITS, 'holdSec', 'repeatSec']) };

/** One row → the lines it becomes: [{ when, on?, for?, emit, repeatSec?, params, comments }]. */
export function rowToLines(rule, row) {
  const get = (k) => row[k]?.value;
  const test = get('test');
  const edge = Boolean(ruleTest(rule, test)?.edge || ruleTest(rule, test)?.edgeFilter);
  const hold = rule === 'logic' ? (get('holdMs') !== undefined ? Number(get('holdMs')) / 1000 : 0) : Number(get('holdSec') ?? 0);
  const holdComment = rule === 'logic' ? row.holdMs?.comment : row.holdSec?.comment;
  const params = Object.entries(row).filter(([k]) => !NOT_PARAMS[rule].has(k)).map(([k, v]) => [k, v]);
  const out = [];
  for (const kind of EMITS) {
    const emit = get(kind);
    if (!emit) continue;
    let when = test;
    let on;
    if (rule === 'logic' && (test === 'active' || test === 'inactive')) {
      const hi = test === 'active';
      when = kind === 'emitOnEnter' ? (hi ? 'rises' : 'falls') : kind === 'emitOnLeave' ? (hi ? 'falls' : 'rises') : (hi ? 'high' : 'low');
    } else if (!edge) on = kind === 'emitOnEnter' ? 'enter' : kind === 'emitOnLeave' ? 'leave' : undefined;
    const repeat = kind === 'emitWhileIn' && Number(get('repeatSec') ?? 0) > 0 ? get('repeatSec') : undefined;
    out.push({ when, on, for: hold > 0 ? hold : undefined, emit, repeatSec: repeat, params,
      comments: { when: row.test?.comment, emit: row[kind]?.comment, for: holdComment, repeatSec: row.repeatSec?.comment } });
  }
  return out;
}

const fmtNum = (n) => String(Math.round(n * 1000) / 1000);

/** The whole file: returns { text, converted: [section names] }. */
export function migrate(text) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const out = [];
  const converted = [];
  let i = 0;
  while (i < lines.length) {
    const h = /^\s*\[cause\.([^\]]+)\]/.exec(lines[i]);
    if (!h) {
      out.push(lines[i++]);
      continue;
    }
    // the section: up to the next [header]
    let j = i + 1;
    while (j < lines.length && !/^\s*\[/.test(lines[j])) j++;
    const body = lines.slice(i + 1, j);
    const type = body.map((l) => /^\s*type\s*=\s*([A-Za-z_]+)/.exec(l)?.[1]).find(Boolean);
    const isRule = (l) => /^\s*rule\.\d+\.[A-Za-z]+\s*=/.test(l);
    if (type === 'event' && body.some(isRule)) { // rename in place: test → when, emitCause → emit
      out.push(lines[i]);
      for (const l of body) {
        out.push(isRule(l) ? l.replace(/^(\s*)rule\.(\d+)\.(test|emitCause)(\s*=)/, (_, sp, n, k, eq) => `${sp}line.${n}.${k === 'test' ? 'when' : 'emit'}${eq}`).replace(/^(\s*)rule\./, '$1line.') : l);
      }
      converted.push(h[1]);
      i = j;
      continue;
    }
    if ((type !== 'logic' && type !== 'value') || !body.some(isRule)) {
      out.push(...lines.slice(i, j));
      i = j;
      continue;
    }
    const rows = new Map();
    for (const l of body.filter(isRule)) {
      const m = /^\s*rule\.(\d+)\.([A-Za-z]+)\s*=\s*(.*)$/.exec(l);
      const hash = m[3].search(/\s#/);
      const value = (hash >= 0 ? m[3].slice(0, hash) : m[3]).trim();
      const comment = hash >= 0 ? m[3].slice(hash).trim() : undefined;
      if (!rows.has(Number(m[1]))) rows.set(Number(m[1]), {});
      rows.get(Number(m[1]))[m[2]] = { value, comment };
    }
    const made = [...rows.keys()].sort((a, b) => a - b).flatMap((k) => rowToLines(type, rows.get(k)));
    const kv = [];
    made.forEach((ln, n) => {
      const add = (k, v, c) => { if (v !== undefined && v !== '') kv.push([`line.${n}.${k}`, String(v), c]); };
      add('when', ln.when, ln.comments.when);
      add('on', ln.on);
      add('for', ln.for !== undefined ? fmtNum(ln.for) : undefined, ln.comments.for);
      for (const [k, v] of ln.params) add(k, v.value, v.comment);
      add('emit', ln.emit, ln.comments.emit);
      add('repeatSec', ln.repeatSec, ln.comments.repeatSec);
    });
    const width = Math.max(...kv.map(([k]) => k.length));
    const block = kv.map(([k, v, c]) => `${k.padEnd(width)} = ${v}${c ? `   ${c}` : ''}`);
    out.push(lines[i]);
    let placed = false;
    for (const l of body) {
      if (!isRule(l)) out.push(l);
      else if (!placed) {
        out.push(...block);
        placed = true;
      }
    }
    converted.push(h[1]);
    i = j;
  }
  return { text: out.join(nl), converted };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  const [, , inFile, outFile = inFile] = process.argv;
  if (!inFile) {
    console.error('usage: node scripts/migrate-rule-lines.mjs <mappings.ini> [out.ini]');
    process.exit(2);
  }
  const { text, converted } = migrate(fs.readFileSync(inFile, 'utf8'));
  const tmp = `${outFile}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, outFile);
  console.log(converted.length ? `converted: ${converted.join(', ')}` : 'nothing to convert');
}
