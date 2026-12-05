// Line-oriented INI parser for the engine's config files (replaces npm `ini`; spec-review B1).
//
// Rules (decisions.md, 2026-11-14):
// - `[section]` headers. Section order and repeated sections (e.g. `[subeffect]`) are kept.
// - `key = value`, split at the first `=`; the value may contain `=`, `;`, `|`.
// - `#` starts a comment at line start or when preceded by whitespace; `\#` is a literal `#`.
//   `;` is never a comment (scripts are `;`-delimited).
// - A `\` at the end of a line joins the next line; the continuation's leading whitespace is
//   replaced by one space. Entry line numbers are the first physical line.
// - UTF-8 BOM stripped; LF, CRLF and CR line endings accepted.
//
// Pure and synchronous: text in, structure out. Problems are collected, not thrown, so the
// loader can report every error in one pass.

const SECTION_RE = /^\[([^\]]*)\]$/;
const KEY_RE = /^[A-Za-z0-9_.-]+$/;

/**
 * @param {string} text
 * @param {string} [file] used in error entries
 * @returns {{
 *   sections: {name: string, line: number, entries: {key: string, value: string, line: number, endLine: number}[]}[],
 *   errors: {file: string, line: number, message: string}[]
 * }}
 */
export function parseIni(text, file = '<string>') {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const lines = text.split(/\r\n|\n|\r/);
  const sections = [];
  const errors = [];
  let current = null;

  for (let i = 0; i < lines.length; i++) {
    const startLine = i + 1;
    let logical = stripComment(lines[i]).trimEnd();

    // Backslash continuation. An empty (or comment-only) continuation line ends the value.
    while (logical.endsWith('\\') && !logical.endsWith('\\\\') && i + 1 < lines.length) {
      const next = stripComment(lines[i + 1]).trim();
      if (next === '') {
        logical = logical.slice(0, -1).trimEnd();
        break;
      }
      i++;
      logical = `${logical.slice(0, -1).trimEnd()} ${next}`.trimEnd();
    }
    if (logical.endsWith('\\') && !logical.endsWith('\\\\')) {
      logical = logical.slice(0, -1).trimEnd(); // dangling continuation at EOF
    }

    logical = logical.trim();
    if (logical === '') continue;

    const header = SECTION_RE.exec(logical);
    if (header) {
      const name = header[1].trim();
      if (name === '') {
        errors.push({ file, line: startLine, message: 'empty section name' });
        current = null;
        continue;
      }
      current = { name, line: startLine, entries: [] };
      sections.push(current);
      continue;
    }
    if (logical.startsWith('[')) {
      errors.push({ file, line: startLine, message: `malformed section header: ${logical}` });
      current = null;
      continue;
    }

    const eq = logical.indexOf('=');
    if (eq < 0) {
      errors.push({ file, line: startLine, message: `expected 'key = value', got: ${logical}` });
      continue;
    }
    const key = logical.slice(0, eq).trim();
    const value = unescape(logical.slice(eq + 1).trim());
    if (!KEY_RE.test(key)) {
      errors.push({ file, line: startLine, message: `invalid key name: '${key}'` });
      continue;
    }
    if (!current) {
      errors.push({ file, line: startLine, message: `key '${key}' appears before any [section]` });
      continue;
    }
    current.entries.push({ key, value, line: startLine, endLine: i + 1 }); // endLine: last physical line (\ continuations)
  }

  return { sections, errors };
}

/** Remove a trailing comment, honouring the `\#` escape (left in place for unescape()). */
export function stripComment(line) {
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && line[i + 1] === '#') {
      i++; // escaped: skip the '#'
      continue;
    }
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function unescape(value) {
  return value.replace(/\\#/g, '#');
}
