// [engine] settings retired on 2026-12-04 (decisions.md "Engine events, ENGINE_RESTART, data logs"):
// logFile and logRetentionDays go (the engine logs to the system log); bootCompleteEffect = X becomes
// the mapping sys.startup → X in mappings.ini (unless sys.startup is mapped already).
// Run by scripts/migrate-config.mjs on the way to version 7.

const RETIRED = new Set(['bootcompleteeffect', 'logfile', 'logretentiondays']);

/** plugins.ini text → { text (without the retired [engine] keys), bootEffect: the old bootCompleteEffect or '' } */
export function dropRetiredEngineKeys(text) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  let inEngine = false;
  let bootEffect = '';
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const sec = /^\s*\[([^\]]+)\]/.exec(line);
    if (sec) inEngine = sec[1].trim().toLowerCase() === 'engine';
    const kv = inEngine && !sec ? /^\s*([A-Za-z]+)\s*=\s*(.*)$/.exec(line) : null;
    if (kv && RETIRED.has(kv[1].toLowerCase())) {
      if (kv[1].toLowerCase() === 'bootcompleteeffect') bootEffect = kv[2].replace(/(^|\s)#.*$/, '').trim();
      continue;
    }
    out.push(line);
  }
  return { text: out.join(nl), bootEffect };
}

/** mappings.ini text + the old bootCompleteEffect → the text with a sys.startup mapping for it (if needed). */
export function bootMapping(text, effect) {
  if (!effect || /^\s*cause\s*=\s*sys\.startup\s*(#.*)?$/im.test(text)) return text;
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const tail = text.endsWith(nl) ? '' : nl;
  return `${text}${tail}${nl}# was [engine] bootCompleteEffect (scripts/migrate-engine-keys.mjs)${nl}[mapping.startup]${nl}`
    + `cause      = sys.startup${nl}effectList = ${effect}${nl}`;
}
