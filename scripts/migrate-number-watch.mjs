// [plugin.file] number watches (decisions.md 2026-12-04, "File watch: format = lines"): before version 7 a
// watch with format = number was an event input unless it said kind = value (kind defaulted to event); now
// format = number is always a value input. So on the way to version 7 a number watch that was an event
// input becomes format = text (the same event input: the file's contents, an event on each change), and the
// kind key of a number watch goes (it no longer means anything there). Everything else is byte for byte.
// Run by scripts/migrate-config.mjs.

const SECTION = /^\s*\[([^\]]+)\]/;
const ROW = /^(\s*)watch\.([A-Za-z0-9_]+)\.(format|kind)(\s*=\s*)(.*)$/i;
const valueOf = (rest) => rest.replace(/(^|\s)#.*$/, '').trim().toLowerCase();

export function numberWatches(text) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  // pass 1: per watch in [plugin.file], its format and kind
  const rows = new Map(); // key → { format, kind }
  let inFile = false;
  for (const l of lines) {
    const s = SECTION.exec(l);
    if (s) inFile = s[1].trim().toLowerCase() === 'plugin.file';
    const m = inFile && !s ? ROW.exec(l) : null;
    if (m) rows.set(m[2], { ...rows.get(m[2]), [m[3].toLowerCase()]: valueOf(m[5]) });
  }
  // pass 2: rewrite the number watches
  inFile = false;
  const out = [];
  for (const l of lines) {
    const s = SECTION.exec(l);
    if (s) inFile = s[1].trim().toLowerCase() === 'plugin.file';
    const m = inFile && !s ? ROW.exec(l) : null;
    const w = m ? rows.get(m[2]) : null;
    if (w?.format === 'number') {
      if (m[3].toLowerCase() === 'kind') continue; // value is implicit now; event becomes format = text below
      if (w.kind !== 'value') {
        out.push(`${m[1]}watch.${m[2]}.format${m[4]}text   # was number (an event input before version 7: scripts/migrate-number-watch.mjs)`);
        continue;
      }
    }
    out.push(l);
  }
  return out.join(nl);
}
