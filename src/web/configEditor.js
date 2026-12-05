// Config editor core (decisions.md 2026-11-17): read an INI file into a model the browser can
// edit, and write the edited model back WITHOUT rewriting the file — every line that wasn't
// changed (comments, blank lines, spacing, order) stays byte for byte.
//
// Model: { sections: [{ ref, name, entries: [{ key, value }] }] }
//   ref = the index of the section in the file as read (null = a new section).
// Reconcile rules:
//   - a changed value replaces that entry's lines (an inline `# comment` on its last line stays);
//   - a new key goes after the section's last entry; a removed key's lines are deleted;
//   - a removed section is deleted from its header to its last entry; consecutive removed
//     sections (an effect-list block) go together with the lines between them;
//   - a new section goes after the previous kept section in the model (or at the end), with a
//     blank line before it unless it is a [subeffect] / [end.*] inside a block;
//   - a renamed section (same ref, new name) keeps its lines; only the [header] is rewritten;
//   - a section moved out of order is written fresh at its new place (its inner comments go).

import { createHash } from 'node:crypto';
import { parseIni } from '../core/iniParser.js';

export const hashText = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** Escape a value for writing: `#` that would start a comment → `\#`. */
export function escapeValue(v) {
  return String(v).replace(/(^|\s)#/g, '$1\\#');
}

/** File text → model + the parse needed to reconcile. */
export function readModel(text) {
  const { sections } = parseIni(text);
  return {
    hash: hashText(text),
    sections: sections.map((s, i) => ({ ref: i, name: s.name, line: s.line, entries: s.entries.map(({ key, value }) => ({ key, value })) })),
  };
}

const isBlockPart = (name) => name === 'subeffect' || name.startsWith('end.');
const lastLineOf = (sec) => (sec.entries.length ? Math.max(...sec.entries.map((e) => e.endLine)) : sec.line);

/** The model (as edited) → new file text. Lines not touched are kept exactly. */
export function reconcile(text, model) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r\n|\n|\r/);
  const { sections: orig } = parseIni(text);

  // Which original sections are kept in order (others, and out-of-order ones, are rewritten).
  let lastRef = -1;
  const kept = new Map(); // orig index → model index
  for (const [mi, s] of model.sections.entries()) {
    if (s.ref === null || s.ref === undefined || !orig[s.ref]) continue;
    if (s.ref > lastRef && !kept.has(s.ref)) {
      kept.set(s.ref, mi);
      lastRef = s.ref;
    }
  }

  const replace = new Map(); // line (1-based) → replacement lines ([] = delete); only on first line
  const drop = new Set(); // lines removed (continuations of a replaced / deleted entry, deleted sections)
  const after = new Map(); // line → lines to insert after it
  const insertAfter = (line, add) => after.set(line, [...(after.get(line) ?? []), ...add]);

  // 1. Deleted sections: runs of consecutive deleted originals go together.
  for (let i = 0; i < orig.length; i++) {
    if (kept.has(i)) continue;
    let j = i;
    while (j + 1 < orig.length && !kept.has(j + 1)) j++;
    for (let l = orig[i].line; l <= lastLineOf(orig[j]); l++) drop.add(l);
    i = j;
  }

  // 2. Kept sections: renames, entry edits.
  for (const [oi, mi] of kept) {
    const o = orig[oi];
    if (model.sections[mi].name !== o.name) {
      const old = lines[o.line - 1];
      replace.set(o.line, [old.replace(/\[[^\]]*\]/, `[${model.sections[mi].name}]`)]);
    }
    const want = model.sections[mi].entries;
    const wantBy = new Map(want.map((e) => [e.key, String(e.value)]));
    for (const e of o.entries) {
      if (!wantBy.has(e.key)) {
        for (let l = e.line; l <= e.endLine; l++) drop.add(l);
      } else if (wantBy.get(e.key) !== e.value) {
        replace.set(e.line, [rewriteLine(lines, e, wantBy.get(e.key))]);
        for (let l = e.line + 1; l <= e.endLine; l++) drop.add(l);
      }
    }
    const have = new Set(o.entries.map((e) => e.key));
    const added = want.filter((e) => !have.has(e.key)).map((e) => `${e.key} = ${escapeValue(e.value)}`);
    if (added.length) {
      const survivors = o.entries.filter((e) => wantBy.has(e.key));
      insertAfter(survivors.length ? Math.max(...survivors.map((e) => e.endLine)) : o.line, added);
    }
  }

  // 3. New (and moved) sections: after the previous kept section in model order, else at the end.
  let anchor = 0; // 0 = before line 1 → handled as "end of file" when nothing is kept before
  const atEnd = [];
  for (const [mi, s] of model.sections.entries()) {
    const oi = [...kept].find(([, m]) => m === mi)?.[0];
    if (oi !== undefined) {
      // Entries added to this section were queued first, so they stay ahead of new sections here.
      anchor = lastLineOf(orig[oi]);
      continue;
    }
    const block = [...(isBlockPart(s.name) ? [] : ['']), `[${s.name}]`, ...s.entries.map((e) => `${e.key} = ${escapeValue(e.value)}`)];
    if (anchor === 0) atEnd.push(...block);
    else insertAfter(anchor, block);
  }

  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    if (replace.has(n)) out.push(...replace.get(n));
    else if (!drop.has(n)) out.push(lines[i]);
    if (after.has(n)) out.push(...after.get(n));
  }
  if (atEnd.length) {
    // before a trailing empty line (the file's final newline)
    const tail = out.length && out[out.length - 1] === '' ? out.pop() : null;
    out.push(...atEnd);
    if (tail !== null) out.push(tail);
  }
  return out.join(eol);
}

/** `key = old  # note` → `key = new  # note` (the key's own spacing and the comment kept). */
function rewriteLine(lines, entry, value) {
  const first = lines[entry.line - 1];
  const last = lines[entry.endLine - 1];
  const head = /^(\s*[^=]+?\s*=\s*)/.exec(first)?.[1] ?? `${entry.key} = `;
  const comment = /(\s+#(?!\\).*)$/.exec(stripEscapes(last))?.index;
  const tail = comment !== undefined ? last.slice(comment) : '';
  return `${head}${escapeValue(value)}${tail}`;
}
const stripEscapes = (s) => s.replace(/\\#/g, '__');

// ------------------------------------------------------------------ service (endpoints)

import { mkdtemp, readFile, readdir, rm, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../lib/atomicWrite.js';
import { loadConfig, ConfigError } from '../core/configLoader.js';
import { parseScript, parseTerminate } from '../core/scriptParser.js';
import * as SCHEMAS from '../core/configSchemas.js';
import { stepCatalog } from '../core/scriptParser.js';
import { ruleTestHelp } from '../causes/ruleTests.js';
import { ENGINE, BUILTIN_MANIFESTS } from '../plugins/manifests.js';
import { importPlugin, stubManifest } from '../core/externalPlugins.js';

export const FILES = ['plugins.ini', 'mappings.ini'];

/** The config schemas as plain JSON for the browser (functions dropped, RegExps as source). */
export function schemaJson(manifests = BUILTIN_MANIFESTS) {
  const pick = ['TIMEMASK', 'EFFECTLIST', 'SUBEFFECT', 'MAPPING', 'IVR', 'CAUSE_COMMON', 'CAUSE_COMMON_HELP', 'LINE_HELP', 'CAUSE_TYPES', 'BUILTIN_CAUSES', 'ENGINE_EVENTS'];
  const out = {
    ...Object.fromEntries(pick.map((k) => [k, SCHEMAS[k]])),
    ENGINE,
    STEPS: stepCatalog(), // the script helper's commands
    RULE_TESTS: Object.fromEntries(['logic', 'value', 'event'].map((r) => [r, ruleTestHelp(r)])), // help + fields per test
    PLUGINS: manifests.map((m) => ({ id: m.id, name: m.name, schema: m.schema ?? { fields: {} },
      discover: Boolean(m.discover), discoverRow: m.discoverRow ?? { gpio: 'pin', onewire: 'device', sip: 'listen' }[m.id] ?? null,
      external: Boolean(m.external), opaque: Boolean(m.opaque), version: m.version ?? '', description: m.description ?? '',
      help: m.help ?? '' })), // the editor's Help popup (decisions.md 2026-12-04)
  };
  return JSON.parse(JSON.stringify(out, (k, v) => {
    if (typeof v === 'function') return undefined;
    if (v instanceof RegExp) return { regex: v.source };
    return v;
  }));
}

/**
 * @param {object} o
 * @param {string} o.configDir
 * @param {string|null} o.secretsFile
 * @param {() => object} o.current    the running config (known names for dropdowns)
 * @param {() => void} o.restart      called after a save (engine exits; systemd restarts it)
 * @param {object} o.logger
 */
export function createConfigService({ configDir, secretsFile, current, restart, logger }) {
  const log = logger.child ? logger.child({ module: 'config' }) : logger;
  const readAll = async () => Object.fromEntries(await Promise.all(FILES.map(async (f) => [f, await readFile(path.join(configDir, f), 'utf8')])));

  function known() {
    const c = current();
    return {
      channels: [...Object.entries(c.channels).map(([n, ch]) => ({ name: n, kind: ch.kind, plugin: ch.plugin, conduit: Boolean(ch.conduit) }))],
      inputs: Object.entries(c.inputs).map(([id, i]) => ({ id, kind: i.kind, plugin: i.plugin, unit: i.unit ?? '', fields: i.fields ?? null })),
      causes: [...c.causeNames].sort(),
      effectLists: Object.keys(c.effectLists).sort(),
      timeMasks: ['*', ...Object.keys(c.timeMasks ?? {}).filter((n) => n !== '*').sort()],
    };
  }

  async function sounds() {
    const dir = current().engine.soundDir;
    try {
      return (await readdir(dir)).filter((f) => /\.wav$/i.test(f)).sort().map((f) => path.posix.join(dir.replace(/\\/g, '/'), f));
    } catch {
      return [];
    }
  }

  /** Models → candidate texts (+ which files changed). Throws 'conflict' if a file changed under us. */
  async function candidates(models) {
    const now = await readAll();
    const out = {};
    const changed = [];
    for (const f of FILES) {
      const m = models?.[f];
      if (!m) {
        out[f] = now[f];
        continue;
      }
      if (m.hash !== hashText(now[f])) {
        const e = new Error(`${f} changed since you opened it — reload`);
        e.code = 'conflict';
        throw e;
      }
      out[f] = reconcile(now[f], m);
      if (out[f] !== now[f]) changed.push(f);
    }
    return { texts: out, changed };
  }

  /** Load the candidate files with the real loader; errors mapped to model sections and keys. */
  async function validate(texts) {
    const dir = await mkdtemp(path.join(tmpdir(), 'cee-config-'));
    try {
      for (const f of FILES) await writeFileAtomic(path.join(dir, f), texts[f]);
      await loadConfig(dir, { secretsFile, simulate: current().engine?.simulate ? true : undefined }); // as the engine runs (--simulate)
      return [];
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      return err.errors.map((e) => {
        const file = path.basename(e.file ?? '');
        const where = FILES.includes(file) ? locate(texts[file], e.line) : {};
        return { file, line: e.line, message: e.message, section: e.section, key: e.key, ...where };
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  return {
    async load() {
      const texts = await readAll();
      return {
        files: Object.fromEntries(FILES.map((f) => [f, readModel(texts[f])])),
        schema: schemaJson([...BUILTIN_MANIFESTS, ...await externalManifests(current())]),
        known: { ...known(), sounds: await sounds() },
      };
    },

    async check(models) {
      const { texts, changed } = await candidates(models);
      return { errors: await validate(texts), changed };
    },

    async save(models) {
      const { texts, changed } = await candidates(models);
      const errors = await validate(texts);
      if (errors.length) return { saved: [], errors };
      for (const f of changed) {
        const p = path.join(configDir, f);
        await copyFile(p, `${p}.bak`);
        await writeFileAtomic(p, texts[f]);
      }
      log.info('config.saved', { files: changed });
      const restarting = changed.length > 0 && Boolean(process.env.INVOCATION_ID); // running under systemd
      if (restarting) setTimeout(restart, 300); // after the reply has gone out
      return { saved: changed, errors: [], restarting };
    },

    /** One sub-effect's script + terminate through the real parser (column-exact errors). */
    checkScript({ channel, script = '', terminate = '' }) {
      const ch = known().channels.find((c) => c.name === channel);
      const out = [];
      if (!ch) out.push({ field: 'channel', message: `unknown channel '${channel}'` });
      if (ch) for (const e of parseScript(script, ch.kind).errors) out.push({ field: 'script', ...e });
      for (const e of parseTerminate(terminate).errors) out.push({ field: 'terminate', ...e });
      return { errors: out };
    },
  };
}

/** Third-party plugins as the editor shows them: loaded → their manifest; not loaded → a stub. */
export async function externalManifests(config) {
  return Promise.all((config.externalPlugins ?? []).map(async (p) => {
    if (!p.loaded) return { ...stubManifest(p), problem: p.problem };
    const mod = await importPlugin(p); // cached by import()
    return { ...mod.plugin, external: true, version: p.version, description: p.description };
  }));
}

/** A line number in a file's text → { sectionIndex, key } (sections in file order). */
function locate(text, line) {
  if (!line) return {};
  const { sections } = parseIni(text);
  let sectionIndex = -1;
  for (const [i, s] of sections.entries()) if (s.line <= line) sectionIndex = i;
  if (sectionIndex < 0) return {};
  const e = sections[sectionIndex].entries.find((x) => x.line <= line && line <= x.endLine);
  return { sectionIndex, ...(e ? { key: e.key } : {}) };
}
