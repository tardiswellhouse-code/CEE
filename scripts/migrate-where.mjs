// Config version 6 → 7 (decisions.md 2026-12-04): event causes lose their where.N filter rows. Lines that
// fire the same cause must now all pass (AND), so each where row becomes a line for every cause name the
// section fires: once per distinct line emit, and once for emitOnChange (which then goes, as its lines now
// say when it fires). where.N.test → line.N.when; the row's other keys and comments are kept. The new
// lines follow the section's last line.N key, numbered on from it. Everything else is byte for byte.

const SECTION = /^\s*\[([^\]]+)\]/;
const KEY = /^(\s*)([A-Za-z0-9_.]+)(\s*=\s*)(.*)$/;
const valueOf = (rest) => rest.replace(/\s+#.*$/, '').trim();

/** One section's lines (an array, edited) → converted or as it was. */
function convertSection(lines) {
  const keyed = lines.map((l, i) => ({ i, m: KEY.exec(l) })).filter((x) => x.m);
  const get = (k) => keyed.find((x) => x.m[2].toLowerCase() === k.toLowerCase());
  if (valueOf(get('type')?.m[4] ?? '').toLowerCase() !== 'event') return lines;
  const where = new Map(); // N → [{ key, eq, rest, indent }]
  for (const x of keyed) {
    const w = /^where\.(\d+)\.([A-Za-z]+)$/i.exec(x.m[2]);
    if (w) where.set(Number(w[1]), [...(where.get(Number(w[1])) ?? []), { key: w[2], eq: x.m[3], rest: x.m[4], indent: x.m[1] }]);
  }
  if (!where.size) return lines;
  const lineKeys = keyed.filter((x) => /^line\.\d+\./i.test(x.m[2]));
  const emits = [...new Set(lineKeys.filter((x) => /^line\.\d+\.emit$/i.test(x.m[2])).map((x) => valueOf(x.m[4])).filter(Boolean))];
  const change = get('emitOnChange');
  const onChange = change ? valueOf(change.m[4]) : '';
  if (onChange && !emits.includes(onChange)) emits.push(onChange);
  let n = lineKeys.reduce((mx, x) => Math.max(mx, Number(/^line\.(\d+)\./i.exec(x.m[2])[1]) + 1), 0);
  const added = [];
  for (const emit of emits) {
    for (const [, row] of [...where.entries()].sort((a, b) => a[0] - b[0])) {
      const indent = row[0].indent;
      for (const r of row) added.push(`${indent}line.${n}.${r.key.toLowerCase() === 'test' ? 'when' : r.key}${r.eq}${r.rest}`);
      added.push(`${indent}line.${n}.emit = ${emit}`);
      n++;
    }
  }
  const drop = new Set(keyed.filter((x) => /^where\.\d+\./i.test(x.m[2])).map((x) => x.i));
  if (onChange && change) drop.add(change.i);
  const after = lineKeys.length ? lineKeys[lineKeys.length - 1].i : Math.min(...drop);
  const out = [];
  lines.forEach((l, i) => {
    if (!drop.has(i)) out.push(l);
    if (i === after) out.push(...added);
  });
  return out;
}

/**
 * Before version 7 every event line fired on its own (OR); now lines that fire the same cause are ANDed.
 * So a section with several lines naming one cause keeps the first of them, and each further one moves to
 * a section of its own (a copy of the section's settings, its line as line.0, its where rows), placed right
 * after it: separate sections fire independently, so the OR stays. The copies drop emitOnChange and
 * startsOff (the original keeps them); filters such as cooldownSec are copied and count per section.
 */
function splitOr(lines, taken) {
  const keyed = lines.map((l, i) => ({ i, m: KEY.exec(l) })).filter((x) => x.m);
  const type = keyed.find((x) => x.m[2].toLowerCase() === 'type');
  if (valueOf(type?.m[4] ?? '').toLowerCase() !== 'event') return [lines];
  const byLine = new Map(); // N → its keyed entries
  for (const x of keyed) {
    const l = /^line\.(\d+)\./i.exec(x.m[2]);
    if (l) byLine.set(Number(l[1]), [...(byLine.get(Number(l[1])) ?? []), x]);
  }
  const emitOf = (xs) => valueOf(xs.find((x) => /^line\.\d+\.emit$/i.test(x.m[2]))?.m[4] ?? '');
  const seen = new Set();
  const moved = []; // [N, entries] of lines that repeat an emit
  for (const [n, xs] of [...byLine.entries()].sort((a, b) => a[0] - b[0])) {
    const e = emitOf(xs);
    if (e && seen.has(e)) moved.push([n, xs]);
    else if (e) seen.add(e);
  }
  if (!moved.length) return [lines];
  const name = SECTION.exec(lines[0])[1].trim();
  const movedIdx = new Set(moved.flatMap(([, xs]) => xs.map((x) => x.i)));
  // what every copy keeps: the section's own keys except lines, emitOnChange and startsOff (comments go)
  const shared = keyed.filter((x) => !/^line\.\d+\./i.test(x.m[2]) && !/^(emitOnChange|startsOff)$/i.test(x.m[2])).map((x) => lines[x.i]);
  const out = [lines.filter((_, i) => !movedIdx.has(i))];
  // the original's trailing blank lines go after the last copy
  while (out[0].length > 1 && !out[0][out[0].length - 1].trim()) out[0].pop();
  for (const [, xs] of moved) {
    let k = 2;
    while (taken.has(`${name}.or${k}`.toLowerCase())) k++;
    const copy = `${name}.or${k}`;
    taken.add(copy.toLowerCase());
    out.push(['', `# split from [${name}] by scripts/migrate-where.mjs: before version 7 its lines that fired`,
      `# ${emitOf(xs)} each fired on their own (OR); in one section they would now all have to pass (AND)`,
      `[${copy}]`, ...shared, ...xs.map((x) => `${x.m[1]}${x.m[2].replace(/^line\.\d+\./i, 'line.0.')}${x.m[3]}${x.m[4]}`)]);
  }
  out[out.length - 1].push('');
  return out;
}

export function whereToLines(text) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const all = text.split(/\r?\n/);
  const out = [];
  const taken = new Set(all.map((l) => SECTION.exec(l)?.[1].trim().toLowerCase()).filter(Boolean));
  let cur = null; // the current [cause.*] section's lines
  const flush = () => {
    if (cur) for (const sec of splitOr(cur, taken)) out.push(...convertSection(sec));
    cur = null;
  };
  for (const l of all) {
    const h = SECTION.exec(l);
    if (h) {
      flush();
      if (/^cause\./i.test(h[1].trim())) {
        cur = [l];
        continue;
      }
    }
    if (cur) cur.push(l);
    else out.push(l);
  }
  flush();
  return out.join(nl);
}
