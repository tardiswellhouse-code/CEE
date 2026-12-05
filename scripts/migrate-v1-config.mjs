#!/usr/bin/env node
// One-off migration of a v1 config (hardware.ini + outputs.ini + mappings.ini) to engine v2
// (plugins.ini + mappings.ini). docs/plugin-architecture.md §8; decisions.md 2026-11-17.
//
//   node scripts/migrate-v1-config.mjs <v1 dir> <v2 dir>
//   node scripts/migrate-v1-config.mjs --secrets <v1 secrets.ini> <v2 secrets.ini>
//   node scripts/migrate-v1-config.mjs --conduits | --rules | --events | --phones <v2 dir>   (in place)
//
// Config: hardware.ini + outputs.ini → plugins.ini ([system] → [engine]; each module →
// [plugin.<id>]; outputs → pca9685 ch.N / motorhat motor.N rows; GPIO pins, DS18B20 devices and
// watched files move out of the causes into their plugins). In mappings.ini only the converted
// cause sections are rewritten (gpio_latch / gpio_momentary → logic, threshold → value, file_watch
// / syslog → event); every other line stays byte for byte. Inline comments travel with their key.
// A v1 hardware module that was disabled but used (that meant "mock" in v1) is enabled and
// [engine] simulate = true is set. Other files in the v1 directory are copied unchanged.
//
// Secrets: the same keys under the new headers ([smtp] → [plugin.smtp], [sip] → [plugin.sip],
// [web_server] adminPassword and [api] token → [plugin.web] adminPassword / apiToken). Values are
// never printed.

import { readFile, writeFile, readdir, copyFile, mkdir } from 'node:fs/promises';
import { upgrade as upgradeConfig } from './migrate-config.mjs';
import { ACCOUNT as EMAIL_ACCOUNT } from './migrate-email.mjs';
import path from 'node:path';
import { parseIni, stripComment } from '../src/core/iniParser.js';

const SEVERITIES = ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'];
const MODULES = { // v1 hardware.ini section → v2 plugin id
  gpio: 'gpio', onewire: 'onewire', smtp: 'smtp', pwm_board: 'pca9685', motor_hat: 'motorhat',
  audio: 'alsa', sip: 'sip', syslog_listener: 'syslog', web_server: 'web',
};
const HARDWARE = new Set(['gpio', 'onewire', 'pca9685', 'motorhat', 'alsa']); // "disabled" meant mock in v1

/** Entries of a section as [{key, value, comment, line, endLine}] (comment = the inline # text). */
function entries(text, sec) {
  const lines = text.split(/\r\n|\n|\r/);
  return sec.entries.map((e) => {
    const last = lines[e.endLine - 1] ?? '';
    const code = stripComment(last);
    return { ...e, comment: last.slice(code.length).trim() };
  });
}
const lower = (k) => k.toLowerCase();
const get = (es, k) => es.find((e) => lower(e.key) === lower(k));
const val = (es, k, d = undefined) => get(es, k)?.value ?? d;
const idName = (s) => s.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^[^A-Za-z]+/, '') || 'input';
const esc = (v) => String(v).replace(/(^|\s)#/g, '$1\\#');

/** A section writer that lines up `=` and keeps inline comments. */
function section(header, rows) {
  const w = Math.max(0, ...rows.map((r) => r[0].length));
  return [`[${header}]`, ...rows.map(([k, v, c]) => `${k.padEnd(w)} = ${esc(v)}${c ? `   ${c}` : ''}`)].join('\n');
}

export async function migrate(v1, v2) {
  const read = (f) => readFile(path.join(v1, f), 'utf8');
  const [hwText, outText, mapText] = await Promise.all([read('hardware.ini'), read('outputs.ini'), read('mappings.ini')]);
  const hw = parseIni(hwText, 'hardware.ini');
  const out = parseIni(outText, 'outputs.ini');
  const map = parseIni(mapText, 'mappings.ini');
  for (const r of [hw, out, map]) if (r.errors.length) throw new Error(`v1 config has syntax errors: ${r.errors.map((e) => `${e.file}:${e.line} ${e.message}`).join('; ')}`);
  const notes = [];

  // ---- plugin rows collected from hardware.ini, outputs.ini and the causes
  const plug = {}; // id → [[key, value, comment]]
  const hwSec = Object.fromEntries(hw.sections.map((s) => [lower(s.name), entries(hwText, s)]));
  const enabledV1 = (sec) => val(hwSec[sec] ?? [], 'enabled', 'false') === 'true';
  for (const [sec, id] of Object.entries(MODULES)) {
    plug[id] = (hwSec[sec] ?? []).map((e) => [e.key, e.value, e.comment]);
  }
  // [api] → [plugin.web]
  for (const e of hwSec.api ?? []) {
    const k = { auth: 'apiAuth', token: 'apiToken' }[lower(e.key)] ?? e.key;
    plug.web.push([k, e.value, e.comment]);
  }
  const used = new Set();

  // outputs.ini → pca9685 / motorhat rows
  for (const s of out.sections) {
    const [kind, ...rest] = s.name.split('.');
    const name = rest.join('.');
    const es = entries(outText, s);
    if (lower(kind) === 'motor') {
      const n = val(es, 'motorNum');
      plug.motorhat.push([`motor.${n}.name`, name]);
      for (const e of es) if (lower(e.key) !== 'motornum') plug.motorhat.push([`motor.${n}.${e.key}`, e.value, e.comment]);
      used.add('motorhat');
    } else {
      const ch = val(es, 'channel');
      plug.pca9685.push([`ch.${ch}.name`, name, '']);
      plug.pca9685.push([`ch.${ch}.mode`, lower(kind) === 'onoff' ? 'onoff' : 'pwm', '']);
      for (const e of es) if (lower(e.key) !== 'channel') plug.pca9685.push([`ch.${ch}.${e.key}`, e.value, e.comment]);
      used.add('pca9685');
    }
  }

  // ---- causes
  const replacements = []; // { from, to, text } line ranges in mappings.ini (1-based, inclusive)
  const pinName = new Map(); // pin → input name
  const deviceName = new Map();
  plug.file = [];
  const mapLines = mapText.split(/\r\n|\n|\r/);
  const eol = mapText.includes('\r\n') ? '\r\n' : '\n';
  const COMMON = new Set(['type', 'active', 'when', 'countn', 'countwindowsec', 'settlesec', 'cooldownsec', 'maxperhour',
    'controlbutton', 'controllabel', 'controlgroup']);

  for (const s of map.sections) {
    if (!/^cause\./i.test(s.name)) continue;
    const causeName = s.name.slice(6);
    const es = entries(mapText, s);
    const type = lower(val(es, 'type', ''));
    const common = es.filter((e) => COMMON.has(lower(e.key)) && lower(e.key) !== 'type').map((e) => [e.key, e.value, e.comment]);
    const keep = (k) => { const e = get(es, k); return e ? [e.key, e.value, e.comment] : null; };
    let rows = null;

    if (type === 'gpio_latch' || type === 'gpio_momentary') {
      const pin = val(es, 'pin');
      if (!pinName.has(pin)) {
        const name = idName(causeName);
        pinName.set(pin, name);
        plug.gpio.push([`pin.${pin}.name`, name, '']);
        for (const k of ['activeState', 'bias', 'debounceMs']) {
          const e = get(es, k);
          if (e) plug.gpio.push([`pin.${pin}.${k}`, e.value, e.comment]);
        }
        used.add('gpio');
      } else notes.push(`[cause.${causeName}] shares GPIO ${pin} with another cause: its pin settings come from the first one`);
      rows = [['type', 'logic'], ['input', `gpio.${pinName.get(pin)}`]];
      if (type === 'gpio_latch') {
        for (const k of ['holdMs', 'emitOnRising', 'emitOnFalling', 'emitWhileHigh', 'emitWhileLow']) { const r = keep(k); if (r) rows.push(r); }
        const ss = get(es, 'steadyStateIntervalSec');
        if (ss) rows.push(['repeatSec', ss.value, ss.comment]);
      } else {
        const d = get(es, 'debounceMs');
        rows.push(['holdMs', d?.value ?? '50', '# press must be held this long (was debounceMs)']);
        rows.push(['emitOnRising', val(es, 'emitCause') || causeName]);
      }
    } else if (type === 'threshold') {
      const src = lower(val(es, 'sourceType', ''));
      const device = val(es, 'device');
      let input;
      const transform = [];
      if (src === 'ds18b20') {
        if (!deviceName.has(device)) {
          const name = idName(causeName);
          deviceName.set(device, name);
          const d = get(es, 'device');
          plug.onewire.push([`device.${device}.name`, name, d.comment]);
          const off = get(es, 'offset');
          if (off) plug.onewire.push([`device.${device}.offset`, off.value, off.comment]);
          const poll = get(es, 'pollIntervalSec');
          if (poll && !plug.onewire.some((r) => r[0] === 'pollSec')) plug.onewire.unshift(['pollSec', poll.value, poll.comment]);
          used.add('onewire');
        }
        input = `onewire.${deviceName.get(device)}`;
      } else {
        const name = idName(causeName);
        plug.file.push([`watch.${name}.path`, device], [`watch.${name}.kind`, 'value'],
          [`watch.${name}.format`, val(es, 'field') ? 'json' : 'number']);
        if (val(es, 'field')) plug.file.push([`watch.${name}.field`, val(es, 'field')]);
        plug.file.push([`watch.${name}.pollSec`, val(es, 'pollIntervalSec', '60')]);
        input = `file.${name}`;
        const scale = Number(val(es, 'scale', '1'));
        const off = Number(val(es, 'offset', '0'));
        if (scale !== 1 || off !== 0) transform.push(`x${scale !== 1 ? ` * ${scale}` : ''}${off ? ` + ${off}` : ''}`);
      }
      rows = [['type', 'value'], ['input', input]];
      if (transform.length) rows.push(['transform', transform[0]]);
      // threshold.N → rule.M (one per emit kind)
      const n = new Set(es.map((e) => /^threshold\.(\d+)\./i.exec(e.key)?.[1]).filter(Boolean));
      let r = 0;
      for (const i of [...n].sort((a, b) => a - b)) {
        const t = (k) => get(es, `threshold.${i}.${k}`);
        const value = t('value')?.value;
        const h = t('hysteresis');
        const dir = (t('direction')?.value ?? 'BOTH').toUpperCase();
        const ss = t('steadyStateIntervalSec');
        const add = (test, emits) => {
          rows.push([`rule.${r}.test`, test], [`rule.${r}.value`, value, t('value')?.comment]);
          if (h) rows.push([`rule.${r}.hysteresis`, h.value, h.comment]);
          if (test === 'crossing') rows.push([`rule.${r}.direction`, 'both']);
          for (const [k, v] of emits) rows.push([`rule.${r}.${k}`, v]);
          if (ss && emits.some(([k]) => k === 'emitWhileIn')) rows.push([`rule.${r}.repeatSec`, ss.value, ss.comment]);
          r++;
        };
        const ec = t('emitCause')?.value;
        const below = t('emitWhileBelow')?.value;
        const above = t('emitWhileAbove')?.value;
        if (ec && dir === 'FALLING') add('below', [['emitOnEnter', ec], ...(below ? [['emitWhileIn', below]] : [])]);
        else if (ec && dir === 'RISING') add('above', [['emitOnEnter', ec], ...(above ? [['emitWhileIn', above]] : [])]);
        else if (ec) add('crossing', [['emitOnEnter', ec]]);
        if (below && !(ec && dir === 'FALLING')) add('below', [['emitWhileIn', below]]);
        if (above && !(ec && dir === 'RISING')) add('above', [['emitWhileIn', above]]);
      }
      notes.push(`[cause.${causeName}]: threshold → value rule; a hysteresis band now applies on the way out only (enter at the value, leave hysteresis beyond it)`);
    } else if (type === 'file_watch') {
      const name = idName(causeName);
      for (const k of ['path', 'format', 'field', 'staleSec']) {
        const e = get(es, k);
        if (e) plug.file.push([`watch.${name}.${k}`, e.value, e.comment]);
      }
      const poll = get(es, 'pollIntervalSec');
      if (poll) plug.file.push([`watch.${name}.pollSec`, poll.value, poll.comment]);
      rows = [['type', 'event'], ['input', `file.${name}`]];
      for (const k of ['emitOnChange', 'emitOnStale', 'emitOnFresh']) { const x = keep(k); if (x) rows.push(x); }
      const n = new Set(es.map((e) => /^value\.(\d+)\./i.exec(e.key)?.[1]).filter(Boolean));
      for (const i of [...n].sort((a, b) => a - b)) {
        const m = get(es, `value.${i}.match`);
        const p = get(es, `value.${i}.pattern`);
        if (m) rows.push([`match.${i}.equals`, m.value, m.comment]);
        if (p) rows.push([`match.${i}.pattern`, p.value, p.comment]);
        const e = get(es, `value.${i}.emitCause`);
        rows.push([`match.${i}.emitCause`, e.value, e.comment]);
      }
    } else if (type === 'syslog') {
      rows = [['type', 'event'], ['input', 'syslog.messages']];
      let w = 0;
      const sa = get(es, 'sourceAddress');
      if (sa) rows.push([`where.${w}.field`, 'address'], [`where.${w++}.equals`, sa.value, sa.comment]);
      const ms = get(es, 'minSeverity');
      if (ms && lower(ms.value) !== 'debug') {
        rows.push([`where.${w}.field`, 'severity'], [`where.${w++}.max`, String(SEVERITIES.indexOf(lower(ms.value))), `# ${ms.value} or worse${ms.comment ? ` ${ms.comment.replace(/^#\s*/, '— ')}` : ''}`]);
      }
      const p = get(es, 'pattern');
      rows.push(['match.0.pattern', p.value, p.comment], ['match.0.emitCause', val(es, 'emitCause') || causeName]);
      used.add('syslog');
    }
    if (!rows) continue;

    // Rewrite this section's lines: header + converted keys + common keys; full-line comments
    // that were inside it are kept at its top.
    const from = s.line;
    const to = Math.max(s.line, ...s.entries.map((e) => e.endLine));
    const inner = mapLines.slice(from, to).filter((l) => /^\s*#/.test(l));
    const text = [section(s.name, []).split('\n')[0], ...inner, ...section('x', [...rows, ...common]).split('\n').slice(1)].join('\n');
    replacements.push({ from, to, text });
  }

  // ---- mappings.ini: replace the converted sections, everything else unchanged
  let lines = [...mapLines];
  for (const r of [...replacements].sort((a, b) => b.from - a.from)) lines.splice(r.from - 1, r.to - r.from + 1, ...r.text.split('\n'));
  const conduits = migrateConduits(lines.join(eol));
  const events = migrateEvents(migrateRules(conduits.text).text);
  const newMap = events.text;
  for (const p of events.problems) notes.push(`mappings.ini ${p}`);
  for (const p of conduits.problems) notes.push(`mappings.ini ${p}`);
  // Sub-effects now on the sip / email conduits need those plugins loaded.
  for (const [to, id, sec] of [['sip', 'sip', 'sip'], ['email', 'smtp', 'smtp']]) {
    if (!conduits.changes.some((c) => c.to === to) || enabledV1(sec)) continue;
    const e = plug[id].find((r) => lower(r[0]) === 'enabled');
    if (e) { e[1] = 'true'; e[2] = `# was false: sub-effects use the ${to} conduit (simulated: nothing goes out)`; } else plug[id].unshift(['enabled', 'true', '']);
    notes.push(`[plugin.${id}] enabled: sub-effects use the ${to} conduit`);
  }

  // ---- plugins.ini
  if (/^\s*channel\s*=\s*audio\s*(#.*)?$/im.test(mapText)) used.add('alsa'); // the sound channel
  let simulate = false;
  for (const id of used) {
    const sec = Object.entries(MODULES).find(([, v]) => v === id)?.[0];
    if (HARDWARE.has(id) && !enabledV1(sec)) {
      simulate = true;
      const e = plug[id].find((r) => lower(r[0]) === 'enabled');
      if (e) { e[1] = 'true'; e[2] = '# was false (= simulated in v1): see [engine] simulate'; } else plug[id].unshift(['enabled', 'true', '']);
      notes.push(`[plugin.${id}] enabled (v1 had it disabled = simulated); [engine] simulate = true`);
    }
  }
  if (used.has('syslog') && !enabledV1('syslog_listener')) {
    const e = plug.syslog.find((r) => lower(r[0]) === 'enabled');
    if (e) { e[1] = 'true'; e[2] = '# was false: the syslog rules read its input (no socket when simulated)'; } else plug.syslog.unshift(['enabled', 'true', '']);
    notes.push('[plugin.syslog] enabled: the syslog rules need its input');
  }
  if (plug.file.length) plug.file.unshift(['enabled', 'true', '']);
  // Keys retired 2026-12-04 (decisions.md) are left out: bootCompleteEffect is the sys.startup mapping.
  const RETIRED = new Set(['bootcompleteeffect', 'logfile', 'logretentiondays']);
  const engineRows = (hwSec.system ?? []).filter((e) => !RETIRED.has(lower(e.key))).map((e) => [e.key, e.value, e.comment]);
  if (simulate) engineRows.push(['simulate', 'true', '# hardware plugins on simulated hardware (PC / tests)']);
  const blocks = [
    `# plugins.ini — engine v2 (docs/plugin-architecture.md). Converted from hardware.ini + outputs.ini\n# by scripts/migrate-v1-config.mjs. Secrets go in /etc/tardis/secrets.ini under the same\n# [plugin.<id>] headers.`,
    section('engine', engineRows),
  ];
  for (const id of ['gpio', 'onewire', 'file', 'pca9685', 'motorhat', 'alsa', 'smtp', 'sip', 'syslog', 'web']) {
    const rows = plug[id].filter((r) => !(id === 'web' && lower(r[0]) === 'apitoken')) // a secret
      .sort((a, b) => (lower(b[0]) === 'enabled') - (lower(a[0]) === 'enabled')); // enabled first
    if (rows.length) blocks.push(section(`plugin.${id}`, rows));
  }
  const phones = migratePhones(`${blocks.join('\n\n')}\n`, newMap);
  const plugins = phones.plugins;

  await mkdir(v2, { recursive: true });
  // then up to the current format: [config] version, rule.N → line.N (scripts/migrate-config.mjs)
  await writeFile(path.join(v2, 'plugins.ini'), upgradeConfig(eol === '\r\n' ? plugins.replace(/\n/g, '\r\n') : plugins, 'plugins.ini').text);
  await writeFile(path.join(v2, 'mappings.ini'), upgradeConfig(phones.mappings, 'mappings.ini').text);
  for (const f of await readdir(v1)) {
    if (['hardware.ini', 'outputs.ini', 'mappings.ini'].includes(f) || f.endsWith('.bak')) continue;
    await copyFile(path.join(v1, f), path.join(v2, f));
  }
  return { notes, converted: replacements.length };
}

/**
 * channel = meta → the conduit whose commands the script uses (decisions.md 2026-11-17):
 * SIP steps or PLAY (into the call) → sip; SEND_EMAIL → email; otherwise → logic. A script that
 * needs two conduits can't be moved automatically: it is reported, to be split by hand.
 * Only the channel line changes; everything else stays byte for byte.
 */
export function migrateConduits(text) {
  const lines = text.split(/\r\n|\n|\r/);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const { sections } = parseIni(text);
  const changes = [];
  const problems = [];
  for (const s of sections) {
    if (s.name !== 'subeffect') continue;
    const ch = s.entries.find((e) => lower(e.key) === 'channel');
    if (!ch || lower(ch.value) !== 'meta') continue;
    const script = s.entries.find((e) => lower(e.key) === 'script')?.value ?? '';
    const sip = /\b(SIP_CALL|SIP_ANSWER|HANGUP|WAIT_ANSWER|ON_NOANSWER|ON_HANGUP|ON_BUSY|PLAY)\b/i.test(script);
    const email = /\bSEND_EMAIL\b/i.test(script);
    if (sip && email) {
      problems.push(`line ${ch.line}: this script uses both SIP and SEND_EMAIL — split it into a sip and an email sub-effect`);
      continue;
    }
    const to = sip ? 'sip' : email ? 'email' : 'logic';
    lines[ch.line - 1] = lines[ch.line - 1].replace(/(=\s*)meta\b/i, `$1${to}`);
    changes.push({ line: ch.line, to });
  }
  return { text: lines.join(eol), changes, problems };
}

/**
 * Rules as rows and logic functions (decisions.md 2026-11-18), on a v2 mappings.ini:
 *   logic (flat keys)  → rule.N rows: test = active (emitOnRising → emitOnEnter, emitOnFalling →
 *                        emitOnLeave, emitWhileHigh → emitWhileIn) and, for emitWhileLow, a
 *                        test = inactive row; holdMs / repeatSec go on each row
 *   and_gate           → logic_function, function = and (emitOnTimeout → emitOnNoMatch)
 *   retrigger_timer    → logic_function, function = retrigger (watch → condition.0.cause)
 * Only those sections are rewritten (inline comments travel with their keys; full-line comments
 * inside them are kept at the top); everything else stays byte for byte.
 */
export function migrateRules(text) {
  const lines = text.split(/\r\n|\n|\r/);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const { sections } = parseIni(text);
  const reps = [];
  const changes = [];
  for (const s of sections) {
    if (!/^cause\./i.test(s.name)) continue;
    const es = entries(text, s);
    const type = lower(val(es, 'type', ''));
    const keepOthers = (skip) => es.filter((e) => !skip.has(lower(e.key))).map((e) => [e.key, e.value, e.comment]);
    let rows = null;
    if (type === 'logic' && !es.some((e) => /^rule\./i.test(e.key))) {
      const hold = get(es, 'holdMs');
      const rep = get(es, 'repeatSec');
      const row = (n, test, pairs) => {
        const out = [[`rule.${n}.test`, test]];
        for (const [k, e] of pairs) if (e) out.push([`rule.${n}.${k}`, e.value, e.comment]);
        if (hold) out.push([`rule.${n}.holdMs`, hold.value, hold.comment]);
        return out;
      };
      rows = [['type', 'logic'], [get(es, 'input').key, get(es, 'input').value, get(es, 'input').comment]];
      let n = 0;
      if (get(es, 'emitOnRising') || get(es, 'emitOnFalling') || get(es, 'emitWhileHigh')) {
        rows.push(...row(n++, 'active', [['emitOnEnter', get(es, 'emitOnRising')], ['emitOnLeave', get(es, 'emitOnFalling')],
          ['emitWhileIn', get(es, 'emitWhileHigh')], ['repeatSec', get(es, 'emitWhileHigh') ? rep : null]]));
      }
      if (get(es, 'emitWhileLow')) rows.push(...row(n++, 'inactive', [['emitWhileIn', get(es, 'emitWhileLow')], ['repeatSec', rep]]));
      rows.push(...keepOthers(new Set(['type', 'input', 'holdms', 'repeatsec', 'emitonrising', 'emitonfalling', 'emitwhilehigh', 'emitwhilelow'])));
    } else if (type === 'and_gate') {
      rows = [['type', 'logic_function'], ['function', 'and'],
        ...es.filter((e) => lower(e.key) !== 'type').map((e) => [lower(e.key) === 'emitontimeout' ? 'emitOnNoMatch' : e.key, e.value, e.comment])];
    } else if (type === 'retrigger_timer') {
      rows = [['type', 'logic_function'], ['function', 'retrigger'],
        ...es.filter((e) => lower(e.key) !== 'type').map((e) => [lower(e.key) === 'watch' ? 'condition.0.cause' : e.key, e.value, e.comment])];
    }
    if (!rows) continue;
    const from = s.line;
    const to = Math.max(s.line, ...s.entries.map((e) => e.endLine));
    const inner = lines.slice(from, to).filter((l) => /^\s*#/.test(l));
    reps.push({ from, to, text: [lines[from - 1], ...inner, ...section('x', rows).split('\n').slice(1)].join('\n') });
    changes.push({ section: s.name, from: type, line: from });
  }
  const out = [...lines];
  for (const r of reps.sort((a, b) => b.from - a.from)) out.splice(r.from - 1, r.to - r.from + 1, ...r.text.split('\n'));
  return { text: out.join(eol), changes };
}

/**
 * Event rules (decisions.md 2026-11-18): match.N rows → rule.N rows, and both rule.N and where.N
 * get a selectable test: equals → test = equals + text, pattern → test = pattern, min / max →
 * test = range. A row that combined two of those can't be one row any more: reported.
 */
export function migrateEvents(text) {
  const lines = text.split(/\r\n|\n|\r/);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const { sections } = parseIni(text);
  const reps = [];
  const changes = [];
  const problems = [];
  for (const s of sections) {
    if (!/^cause\./i.test(s.name)) continue;
    const es = entries(text, s);
    if (lower(val(es, 'type', '')) !== 'event' || es.some((e) => /^rule\.\d+\.test$/i.test(e.key))) continue;
    const out = [];
    const rowsOf = (g) => [...new Set(es.map((e) => new RegExp(`^${g}\\.(\\d+)\\.`, 'i').exec(e.key)?.[1]).filter(Boolean))].sort((a, b) => a - b);
    for (const e of es) if (!/^(match|where)\.\d+\./i.test(e.key)) out.push([e.key, e.value, e.comment]);
    for (const [g, to] of [['where', 'where'], ['match', 'rule']]) {
      rowsOf(g).forEach((n, i) => {
        const k = (key) => get(es, `${g}.${n}.${key}`);
        const ops = ['equals', 'pattern', 'min', 'max'].filter((o) => k(o));
        const kinds = new Set(ops.map((o) => (o === 'min' || o === 'max' ? 'range' : o)));
        if (kinds.size > 1) problems.push(`[${s.name}] ${g}.${n} tests ${ops.join(' and ')} together — split it into two rows by hand`);
        const test = [...kinds][0] ?? 'equals';
        if (k('field')) out.push([`${to}.${i}.field`, k('field').value, k('field').comment]);
        out.push([`${to}.${i}.test`, test]);
        if (test === 'equals') out.push([`${to}.${i}.text`, k('equals').value, k('equals').comment]);
        if (test === 'pattern') out.push([`${to}.${i}.pattern`, k('pattern').value, k('pattern').comment]);
        for (const o of ['min', 'max']) if (test === 'range' && k(o)) out.push([`${to}.${i}.${o}`, k(o).value, k(o).comment]);
        if (k('emitCause')) out.push([`${to}.${i}.emitCause`, k('emitCause').value, k('emitCause').comment]);
      });
    }
    const from = s.line;
    const to = Math.max(s.line, ...s.entries.map((e) => e.endLine));
    const inner = lines.slice(from, to).filter((l) => /^\s*#/.test(l));
    reps.push({ from, to, text: [lines[from - 1], ...inner, ...section('x', out).split('\n').slice(1)].join('\n') });
    changes.push({ section: s.name, line: from });
  }
  const res = [...lines];
  for (const r of reps.sort((a, b) => b.from - a.from)) res.splice(r.from - 1, r.to - r.from + 1, ...r.text.split('\n'));
  return { text: res.join(eol), changes, problems };
}

/**
 * Phones as channels (decisions.md 2026-11-18): [plugin.sip] user = X → phone.phone.aor = X (a
 * phone named "phone", so the input stays sip.phone; rename it, or write X@domain, by hand), an
 * earlier phone.<name>.user → phone.<name>.aor, and every sub-effect on channel = sip → channel =
 * phone. Listeners: bindAddress / port → listen.ata.address / port (auth = none), lanBindAddress /
 * lanPort → listen.lan.address / port (auth = digest); none at all → listen.ata = the old default
 * 192.168.10.10. Lines are changed in place; nothing else moves.
 */
export function migratePhones(pluginsText, mappingsText) {
  const changes = [];
  const pl = pluginsText.split(/\r\n|\n|\r/);
  const peol = pluginsText.includes('\r\n') ? '\r\n' : '\n';
  const inserts = []; // lines to add, applied after every in-place change
  const sipSec = parseIni(pluginsText).sections.find((s) => lower(s.name) === 'plugin.sip');
  // Listeners (decisions.md 2026-11-18): fixed address keys → listen.<name> rows.
  if (sipSec && !sipSec.entries.some((e) => /^listen\./i.test(e.key))) {
    const key = (k) => sipSec.entries.find((e) => lower(e.key) === lower(k));
    const renames = [['bindAddress', 'listen.ata.address'], ['port', 'listen.ata.port'], ['lanBindAddress', 'listen.lan.address'], ['lanPort', 'listen.lan.port']];
    for (const [from, to] of renames) {
      const e = key(from);
      if (!e) continue;
      pl[e.line - 1] = pl[e.line - 1].replace(new RegExp(`^(\\s*)${from}(\\s*)=`, 'i'), (m, a, b) => `${a}${to}${' '.repeat(Math.max(1, b.length + from.length - to.length))}=`);
      changes.push(`plugins.ini line ${e.line}: ${from} → ${to}`);
    }
    const added = [];
    if (!key('bindAddress')) added.push('listen.ata.address = 192.168.10.10   # was the default bindAddress');
    added.push('listen.ata.auth = none   # the isolated ATA segment: never challenged');
    if (key('lanBindAddress')) added.push('listen.lan.auth = digest');
    const after = Math.max(sipSec.line, ...sipSec.entries.filter((e) => /^(bindAddress|port|lanBindAddress|lanPort)$/i.test(e.key)).map((e) => e.endLine));
    inserts.push({ at: after, lines: added }); // applied last: line numbers stay valid meanwhile
    changes.push(`plugins.ini line ${after + 1}: ${added.map((a) => a.split(' =')[0]).join(', ')} added`);
  }
  for (const e of sipSec?.entries ?? []) {
    const m = /^phone\.([^.]+)\.user$/i.exec(e.key);
    if (!m) continue;
    pl[e.line - 1] = pl[e.line - 1].replace(/^(\s*phone\.[^.]+\.)user\b/i, '$1aor ');
    changes.push(`plugins.ini line ${e.line}: phone.${m[1]}.user → phone.${m[1]}.aor`);
  }
  if (sipSec && !sipSec.entries.some((e) => /^phone\./i.test(e.key))) {
    const user = sipSec.entries.find((e) => lower(e.key) === 'user');
    if (user) {
      pl[user.line - 1] = pl[user.line - 1].replace(/^(\s*)user(\s*)=/i, (m, a, b) => `${a}phone.phone.aor${b.length > 10 ? b.slice(10) : ' '}=`);
      changes.push(`plugins.ini line ${user.line}: user → phone.phone.aor`);
    } else {
      inserts.push({ at: sipSec.line, lines: ['phone.phone.aor = doctorwho   # the phone (channel "phone"); was the default user'] });
      changes.push(`plugins.ini line ${sipSec.line + 1}: phone.phone.aor = doctorwho added (the old default)`);
    }
  }
  const ml = mappingsText.split(/\r\n|\n|\r/);
  const meol = mappingsText.includes('\r\n') ? '\r\n' : '\n';
  for (const s of parseIni(mappingsText).sections) {
    if (s.name !== 'subeffect') continue;
    const ch = s.entries.find((e) => lower(e.key) === 'channel');
    if (!ch || lower(ch.value) !== 'sip') continue;
    ml[ch.line - 1] = ml[ch.line - 1].replace(/(=\s*)sip\b/i, '$1phone');
    changes.push(`mappings.ini line ${ch.line}: channel = sip → phone`);
  }
  for (const ins of inserts.sort((a, b) => b.at - a.at)) pl.splice(ins.at, 0, ...ins.lines);
  return { plugins: pl.join(peol), mappings: ml.join(meol), changes };
}

export async function migrateSecrets(inFile, outFile) {
  const text = await readFile(inFile, 'utf8');
  const r = parseIni(text, inFile);
  if (r.errors.length) throw new Error('secrets file has syntax errors');
  const out = {};
  const put = (id, k, v) => (out[id] ??= []).push([k, v]);
  for (const s of r.sections) {
    const n = lower(s.name);
    for (const e of s.entries) {
      if (n === 'api' && lower(e.key) === 'token') put('web', 'apiToken', e.value);
      // smtp → the email plugin's account "mail" (decisions.md 2026-12-04; scripts/migrate-email.mjs)
      else if (MODULES[n] === 'smtp' && lower(e.key) === 'password') put('email', `account.${EMAIL_ACCOUNT}.password`, e.value);
      else if (MODULES[n]) put(MODULES[n], e.key, e.value);
      else throw new Error(`unknown section [${s.name}] in the secrets file`);
    }
  }
  const body = Object.entries(out).map(([id, rows]) => [`[plugin.${id}]`, ...rows.map(([k, v]) => `${k} = ${esc(v)}`)].join('\n')).join('\n\n');
  await writeFile(outFile, `${body}\n`, { mode: 0o600 });
  return Object.entries(out).map(([id, rows]) => `[plugin.${id}] ${rows.map(([k]) => k).join(', ')}`);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  try {
    if (args[0] === '--conduits' && args.length === 2) {
      // A v2 config dir in place: mappings.ini → mappings.ini (a copy kept as mappings.ini.bak)
      const file = path.join(args[1], 'mappings.ini');
      const before = await readFile(file, 'utf8');
      const r = migrateConduits(before);
      for (const p of r.problems) console.log(`problem: ${p}`);
      if (r.problems.length) process.exitCode = 1;
      else {
        await writeFile(`${file}.bak`, before);
        await writeFile(file, r.text);
        for (const c of r.changes) console.log(`line ${c.line}: channel = meta → ${c.to}`);
        console.log(`${r.changes.length} sub-effect(s) moved to conduits (old file: mappings.ini.bak)`);
      }
    } else if (args[0] === '--rules' && args.length === 2) {
      // A v2 config dir in place: logic rules → rows, and_gate / retrigger_timer → logic_function
      const file = path.join(args[1], 'mappings.ini');
      const before = await readFile(file, 'utf8');
      const r = migrateRules(before);
      await writeFile(`${file}.bak`, before);
      await writeFile(file, r.text);
      for (const c of r.changes) console.log(`line ${c.line}: [${c.section}] ${c.from} → ${c.from === 'logic' ? 'logic rows' : 'logic_function'}`);
      console.log(`${r.changes.length} cause section(s) rewritten (old file: mappings.ini.bak)`);
    } else if (args[0] === '--events' && args.length === 2) {
      // A v2 config dir in place: event rules → rule.N / where.N rows with a selectable test
      const file = path.join(args[1], 'mappings.ini');
      const before = await readFile(file, 'utf8');
      const r = migrateEvents(before);
      for (const p of r.problems) console.log(`problem: ${p}`);
      if (r.problems.length) process.exitCode = 1;
      else {
        await writeFile(`${file}.bak`, before);
        await writeFile(file, r.text);
        for (const c of r.changes) console.log(`line ${c.line}: [${c.section}] event rows → rule.N / where.N with tests`);
        console.log(`${r.changes.length} event rule(s) rewritten (old file: mappings.ini.bak)`);
      }
    } else if (args[0] === '--phones' && args.length === 2) {
      // A v2 config dir in place: [plugin.sip] user → phone.phone.aor (phone.X.user → .aor); channel = sip → phone
      const pf = path.join(args[1], 'plugins.ini');
      const mf = path.join(args[1], 'mappings.ini');
      const [pb, mb] = [await readFile(pf, 'utf8'), await readFile(mf, 'utf8')];
      const r = migratePhones(pb, mb);
      await writeFile(`${pf}.before-phones`, pb);
      await writeFile(`${mf}.before-phones`, mb);
      await writeFile(pf, r.plugins);
      await writeFile(mf, r.mappings);
      for (const c of r.changes) console.log(c);
      console.log(`${r.changes.length} change(s) (old files: *.before-phones)`);
    } else if (args[0] === '--secrets' && args.length === 3) {
      for (const l of await migrateSecrets(args[1], args[2])) console.log(`secrets: ${l}`);
    } else if (args.length === 2) {
      const r = await migrate(args[0], args[1]);
      console.log(`migrated: ${r.converted} cause section(s) rewritten → ${args[1]}`);
      for (const n of r.notes) console.log(`note: ${n}`);
    } else {
      console.error('usage: migrate-v1-config.mjs <v1 dir> <v2 dir>\n       migrate-v1-config.mjs --secrets <v1 secrets.ini> <v2 secrets.ini>');
      process.exitCode = 2;
    }
  } catch (err) {
    console.error(`migration failed: ${err.message}`);
    process.exitCode = 1;
  }
}
