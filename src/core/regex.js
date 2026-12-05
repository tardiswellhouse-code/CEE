// Patterns from the config (event rules, dial patterns, …). JavaScript regexes have no inline flag
// groups, but people coming from PCRE / Python write them: a leading (?i), (?m), (?s) or a
// combination like (?is) is turned into the RegExp's flags (decisions.md 2026-11-18).
//   (?i) case-insensitive   (?m) ^ and $ at line breaks   (?s) . matches newlines

export function compileRegex(src) {
  const m = /^\(\?([ims]+)\)/.exec(src);
  if (!m) return new RegExp(src);
  return new RegExp(src.slice(m[0].length), [...new Set(m[1])].join(''));
}
