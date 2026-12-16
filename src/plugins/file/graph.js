// Graphs of data logs (decisions.md 2026-12-08). A data log is a text file APPEND_FILE writes in
// writeDir, a line per reading, e.g.
//   APPEND_FILE name=wellTemp.csv text={sys.time.date} {sys.time.clock},{input.onewire.wellTemp}
// A [plugin.file] graph row names the file and which columns are X and Y; with `show` ticked the
// System page's Graphs card offers it and draws it from the file as it stands (its last maxLines lines).
//
// Columns count from 1. x = 0: no X column, the line's order is X. y = 0: the last column (a log of
// just the value). An X column that reads as a date / time ("2026-12-08 14:05:09", ISO, or ms since
// 1970) makes a time axis, and so does a date column followed by a time column (2026-12-08,14:05:09);
// numbers make a number axis. Lines whose Y isn't a number ("unknown") are skipped.

import { open } from 'node:fs/promises';
import path from 'node:path';

export const SEPARATORS = { comma: ',', tab: '\t', semicolon: ';', space: /\s+/ };

/** A date / time in ms, or NaN. "2026-12-08 14:05:09" is local time (as {sys.time.date} {sys.time.clock}). */
export function parseTime(s) {
  const t = s.trim();
  if (/^\d{12,}$/.test(t)) return Number(t); // ms since 1970
  if (!/^\d{4}-\d{2}-\d{2}([ T]\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?$/.test(t)) return NaN;
  return Date.parse(t.replace(' ', 'T'));
}

/**
 * Points from a data log's text.
 * @returns {{ axis: 'time'|'number'|'line', points: [x, y, text][], skipped: number }}
 */
export function parseLog(text, { separator = 'comma', x = 0, y = 0 }) {
  const sep = SEPARATORS[separator] ?? ',';
  const rows = [];
  let skipped = 0;
  let line = 0;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    line += 1;
    const cols = raw.trim().split(sep).map((c) => c.trim());
    const yText = y > 0 ? cols[y - 1] : cols[cols.length - 1];
    const yv = yText === undefined || yText === '' ? NaN : Number(yText);
    if (!Number.isFinite(yv) || (x > 0 && cols[x - 1] === undefined)) {
      skipped += 1;
      continue;
    }
    let xText = x > 0 ? cols[x - 1] : String(line);
    // A date column with the time in the next one ({sys.time.date},{sys.time.clock}): one X.
    if (x > 0 && /^\d{4}-\d{2}-\d{2}$/.test(xText) && /^\d{1,2}:\d{2}(:\d{2})?$/.test(cols[x] ?? '')) xText = `${xText} ${cols[x]}`;
    rows.push({ line, xText, y: yv });
  }
  if (x === 0) return { axis: 'line', points: rows.map((r) => [r.line, r.y, r.xText]), skipped };
  // The axis: every X a time, else every X a number, else the line order.
  if (rows.length && rows.every((r) => Number.isFinite(parseTime(r.xText)))) {
    return { axis: 'time', points: rows.map((r) => [parseTime(r.xText), r.y, r.xText]), skipped };
  }
  if (rows.length && rows.every((r) => r.xText !== '' && Number.isFinite(Number(r.xText)))) {
    return { axis: 'number', points: rows.map((r) => [Number(r.xText), r.y, r.xText]), skipped };
  }
  return { axis: 'line', points: rows.map((r) => [r.line, r.y, r.xText]), skipped };
}

/** The last `maxLines` lines of a file (reads only the end: a long log stays cheap). */
async function tail(file, maxLines) {
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    const want = Math.min(size, maxLines * 200); // generous per line
    const { buffer } = await fh.read(Buffer.alloc(want), 0, want, size - want);
    let text = buffer.toString('utf8');
    if (want < size) text = text.slice(text.indexOf('\n') + 1); // drop the cut first line
    const lines = text.split('\n');
    return { text: lines.slice(Math.max(0, lines.length - maxLines - 1)).join('\n'), size };
  } finally {
    await fh.close();
  }
}

/** The service the web reads: list() → the shown graphs; read(key) → one graph's points. */
export function createGraphs({ writeDir, rows }) {
  const shown = rows.filter((r) => r.show);
  const byKey = new Map(shown.map((r) => [r.key, r]));
  return {
    list: () => shown.map((r) => ({ key: r.key, label: r.label || r.key, file: r.file, unit: r.unit })),
    async read(key) {
      const r = byKey.get(key);
      if (!r) return null;
      const base = { key, label: r.label || key, file: r.file, unit: r.unit };
      let got;
      try {
        got = await tail(path.join(writeDir, r.file), r.maxLines);
      } catch (err) {
        return { ...base, axis: 'line', points: [], skipped: 0, error: err.code === 'ENOENT' ? 'the file is not there yet' : err.message };
      }
      return { ...base, bytes: got.size, ...parseLog(got.text, r) };
    },
  };
}
