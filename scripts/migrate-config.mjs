#!/usr/bin/env node
// Bring a config folder (plugins.ini + mappings.ini) up to the format this engine reads
// ([config] version, decisions.md 2026-11-24). Each file is converted step by step from its version
// (no [config] section = version 2) and gets a backup first: <file>.bak-v<old version>.
//   2 → 3: logic / value / event rule.N rows → line.N lines (scripts/migrate-rule-lines.mjs)
//   3 → 4: [plugin.alsa]'s output → the row sound.audio.* with its mixer (scripts/migrate-alsa-rows.mjs)
//   4 → 5: [plugin.smtp] + [plugin.pop3] → [plugin.email] account row "mail" (scripts/migrate-email.mjs);
//          the secrets file is not touched: the note printed says what to change there
//   5 → 6: [plugin.syslog] bindAddress / udpPort and [plugin.web] interface / port → listen.main.* rows
//          (scripts/migrate-listen.mjs)
//   6 → 7: event causes' where.N filter rows → lines, one per cause name the section fires (lines that fire
//          the same cause are ANDed) (scripts/migrate-where.mjs); the [engine] keys retired on 2026-12-04 go:
//          logFile, logRetentionDays, and bootCompleteEffect = X → a sys.startup → X mapping (scripts/migrate-engine-keys.mjs);
//          a number file watch that was an event input → format = text (scripts/migrate-number-watch.mjs);
//          event lines that fired one cause each on their own (OR) → a section each (migrate-where.mjs)
//
// usage: node scripts/migrate-config.mjs <config folder>
// On the Pi: node ~/tardis/engine/scripts/migrate-config.mjs ~/tardis/config  (then restart the engine)

import fs from 'node:fs';
import path from 'node:path';
import { migrate as ruleLines } from './migrate-rule-lines.mjs';
import { alsaRows } from './migrate-alsa-rows.mjs';
import { emailSection, emailMappings, secretsNote } from './migrate-email.mjs';
import { listenRows } from './migrate-listen.mjs';
import { whereToLines } from './migrate-where.mjs';
import { dropRetiredEngineKeys, bootMapping } from './migrate-engine-keys.mjs';
import { numberWatches } from './migrate-number-watch.mjs';

export const CURRENT = 7;
const STEPS = { // from version → (text, file, other = the other file's text as it was) → text
  2: (text, file) => (file === 'mappings.ini' ? ruleLines(text).text : text),
  3: (text, file) => (file === 'plugins.ini' ? alsaRows(text) : text),
  4: (text, file, other) => (file === 'plugins.ini' ? emailSection(text) : emailMappings(text, other)),
  5: (text, file) => (file === 'plugins.ini' ? listenRows(text) : text),
  6: (text, file, other) => (file === 'mappings.ini'
    ? bootMapping(whereToLines(text), dropRetiredEngineKeys(other ?? '').bootEffect)
    : numberWatches(dropRetiredEngineKeys(text).text)),
};

/** The file's [config] version (no section: 2). */
export function versionOf(text) {
  const m = /^\s*\[config\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/im.exec(text);
  if (!m) return 2;
  const v = /^\s*version\s*=\s*(\d+)/im.exec(m[1]);
  return v ? Number(v[1]) : 2;
}

/** Set [config] version = n: replace it in place, or add the section at the top. */
export function setVersion(text, n) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  if (/^\s*\[config\]\s*$/im.test(text)) return text.replace(/^(\s*version\s*=\s*)\d+/im, `$1${n}`);
  return `[config]${nl}version = ${n}   # the config format: the engine refuses another one (scripts/migrate-config.mjs)${nl}${nl}${text}`;
}

/** One file's text (and the other file's, for steps that need both) → { text, from, to }. */
export function upgrade(text, file, other = '') {
  const from = versionOf(text);
  let out = text;
  for (let v = from; v < CURRENT; v++) out = STEPS[v](out, file, other);
  return { text: from === CURRENT ? text : setVersion(out, CURRENT), from, to: CURRENT };
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: node scripts/migrate-config.mjs <config folder>');
    process.exit(2);
  }
  const original = Object.fromEntries(['plugins.ini', 'mappings.ini'].map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
  for (const file of ['plugins.ini', 'mappings.ini']) {
    const p = path.join(dir, file);
    const text = original[file];
    const r = upgrade(text, file, original[file === 'plugins.ini' ? 'mappings.ini' : 'plugins.ini']);
    if (r.from > CURRENT) {
      console.error(`${file}: version ${r.from} is newer than this converter (${CURRENT}) — update the engine`);
      process.exitCode = 1;
      continue;
    }
    if (r.from === CURRENT) {
      console.log(`${file}: already version ${CURRENT}`);
      continue;
    }
    let bak = `${p}.bak-v${r.from}`;
    if (fs.existsSync(bak)) bak = `${bak}-${Date.now()}`;
    fs.copyFileSync(p, bak);
    const tmp = `${p}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    fs.writeSync(fd, r.text);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.renameSync(tmp, p);
    console.log(`${file}: version ${r.from} → ${r.to} (backup ${path.basename(bak)})`);
    if (file === 'plugins.ini' && r.from < 5 && /^\s*\[plugin\.email\]/m.test(r.text)) console.log(secretsNote(original['plugins.ini']));
  }
}
