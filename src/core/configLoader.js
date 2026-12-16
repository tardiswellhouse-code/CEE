// Config loader (spec §14, as amended in decisions.md 2026-11-14).
//
// loadConfig(configDir) reads plugins.ini and mappings.ini (+ the optional secrets file),
// validates everything, and returns one deep-frozen config object.
//   plugins.ini   [engine] + one [plugin.<id>] per installed plugin (src/plugins/manifests.js);
//                 enabled plugins provide channels and inputs from their settings
//   mappings.ini  causes (rules over inputs), effect lists, mappings, time masks It is pure: no global
// state is touched, so a reload is "load new → swap on success; on failure keep the old one".
//
// Every problem found is collected; a ConfigError lists them all with file and line.
// Scripts, terminate lines and cron probabilities are compiled here (scriptParser / expr) and
// every name they reference is checked; sub-effects carry the compiled `steps` and `terminate`.

import { registerBuiltinSteps } from '../plugins/steps.js';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { statSync } from 'node:fs';
import { parseIni } from './iniParser.js';
import { applySchema, suggest } from './schema.js';
import { parseScript, parseTerminate, registerStep, registerChannelKindSteps } from './scriptParser.js';
import { scanPluginDir, importPlugin, stubManifest } from './externalPlugins.js';
import { registerRuleTest } from '../causes/ruleTests.js';
import { compileExpr, ExprError } from './expr.js';
import { computeEnvelope, EnvelopeError } from '../effects/envelope.js';
import { parseCron } from './cron.js';
import {
  TIMEMASK, EFFECTLIST, SUBEFFECT, MAPPING, IVR,
  CAUSE_COMMON, CAUSE_TYPES, BUILTIN_CAUSES, RESERVED_CHANNELS, RETIRED_CHANNELS, CALLER_CHANNEL, NAME_PATTERN, checkCauseFilters,
} from './configSchemas.js';
import { ENGINE, BUILTIN_MANIFESTS } from '../plugins/manifests.js';
import { f } from './schema.js';
import { DEFAULT_BASE_DIR, underBase, defaultSecretsFile } from '../lib/paths.js';

const SERVICE_STATE_DIR = '/var/lib/cee'; // the cee service's StateDirectory (systemd/cee.service)
const isDir = (d) => { try { return statSync(d).isDirectory(); } catch { return false; } };

export const DEFAULT_SECRETS_FILE = defaultSecretsFile();
const FILES = { plugins: 'plugins.ini', mappings: 'mappings.ini' };

export class ConfigError extends Error {
  /** @param {{file: string, line: number, section?: string, key?: string, message: string}[]} errors */
  constructor(errors) {
    super(`${errors.length} config error${errors.length === 1 ? '' : 's'}:\n` +
      errors.map((e) => `  ${formatConfigError(e)}`).join('\n'));
    this.name = 'ConfigError';
    this.errors = errors;
  }
}

/** The config format this engine reads. 2: engine v2 (rule.N rows); 3: lines (line.N); 4: sound.<name> rows (2026-11-24). */
export const CONFIG_VERSION = 7;
const CONVERT = 'node scripts/migrate-config.mjs <config folder>';

/** Check and remove a file's [config] section: version = CONFIG_VERSION. Returns the other sections. */
function takeVersion(sections, file, errors) {
  const cfg = sections.find((s) => s.name.toLowerCase() === 'config');
  if (!cfg) {
    errors.push({ file, line: 1, message: `no [config] version: this engine reads version ${CONFIG_VERSION}. A file from before 2026-11-24 is version 2 — convert it (a backup is kept): ${CONVERT}` });
    return sections;
  }
  for (const e of cfg.entries) {
    if (e.key.toLowerCase() !== 'version') errors.push({ file, line: e.line, section: 'config', key: e.key, message: `unknown key '${e.key}' ([config] has only version)` });
  }
  const v = cfg.entries.find((e) => e.key.toLowerCase() === 'version');
  const n = Number(v?.value);
  if (!v || !Number.isInteger(n)) errors.push({ file, line: v?.line ?? cfg.line, section: 'config', key: 'version', message: `[config] version must be a whole number (this engine reads ${CONFIG_VERSION})` });
  else if (n < CONFIG_VERSION) errors.push({ file, line: v.line, section: 'config', key: 'version', message: `version ${n} is older than this engine's ${CONFIG_VERSION} — convert it (a backup is kept): ${CONVERT}` });
  else if (n > CONFIG_VERSION) errors.push({ file, line: v.line, section: 'config', key: 'version', message: `version ${n} was written for a newer engine (this one reads ${CONFIG_VERSION}) — update the engine` });
  return sections.filter((s) => s !== cfg);
}

export function formatConfigError(e) {
  const where = e.line ? `${e.file}:${e.line}` : e.file;
  const sect = e.section ? ` [${e.section}]` : '';
  return `${where}${sect} ${e.message}`;
}

/**
 * @param {string} configDir
 * @param {object} [opts]
 * @param {string|null} [opts.secretsFile] null = no secrets file
 * @param {object[]} [opts.manifests]  installed plugins (default: the built-ins)
 * @param {boolean} [opts.simulate]    override [engine] simulate (the --simulate flag)
 */
export async function loadConfig(configDir, { secretsFile = DEFAULT_SECRETS_FILE, manifests = BUILTIN_MANIFESTS, simulate } = {}) {
  registerBuiltinSteps(); // plugin steps (SIP_*, SEND_EMAIL, …) before scripts are parsed
  const dir = path.resolve(configDir);
  const errors = [];

  const st = await stat(dir).catch(() => null);
  if (!st?.isDirectory()) throw new ConfigError([{ file: dir, line: 0, message: 'config directory not found' }]);

  // The secrets file must not be readable by every user (decisions.md 2026-11-24). POSIX only.
  if (secretsFile && process.platform !== 'win32') {
    const st = await stat(secretsFile).catch(() => null);
    if (st?.isFile() && (st.mode & 0o004)) { // a real file (not /dev/null, the "no secrets" stand-in)
      throw new ConfigError([{ file: secretsFile, line: 0, message: `the secrets file is readable by every user (mode ${(st.mode & 0o777).toString(8)}): chmod o-rwx ${secretsFile}` }]);
    }
  }
  const [plText, mapText, secretText] = await Promise.all([
    readText(path.join(dir, FILES.plugins), FILES.plugins, errors),
    readText(path.join(dir, FILES.mappings), FILES.mappings, errors),
    secretsFile ? readText(secretsFile, secretsFile, errors, { optional: true }) : null,
  ]);

  const parse = (text, file) => {
    if (text === null) return null;
    const r = parseIni(text, file);
    errors.push(...r.errors);
    return r.errors.length ? null : r.sections; // a file with syntax errors is not interpreted
  };
  let plSections = parse(plText, FILES.plugins);
  let mapSections = parse(mapText, FILES.mappings);
  const secretSections = secretText === null ? [] : parse(secretText, secretsFile);

  // [config] version (decisions.md 2026-11-24): an older or newer file is refused before anything in it
  // is read, with the one command that converts it — not a page of errors about keys that moved.
  const versionErrors = [];
  plSections = plSections && takeVersion(plSections, FILES.plugins, versionErrors);
  mapSections = mapSections && takeVersion(mapSections, FILES.mappings, versionErrors);
  if (versionErrors.length) throw new ConfigError([...errors, ...versionErrors]);

  // Third-party plugins: listed from their plugin.json; code imported only when enabled.
  const ext = plSections ? await loadExternals(plSections, manifests, errors) : { manifests: [], info: [] };
  const all = [...manifests, ...ext.manifests];
  const plugins = plSections && secretSections ? loadPlugins(plSections, secretSections, secretsFile, all, errors, simulate) : null;
  const mappings = mapSections ? loadMappings(mapSections, errors) : null;

  const warnings = [];
  if (plugins && mappings) {
    crossCheck({ plugins, mappings }, errors, warnings);
  }
  if (errors.length) throw new ConfigError(errors);

  // env('file.wav', t): load each referenced sound's envelope (async, once per file).
  // A missing file is an error when audio is enabled; in software-only mode it is a warning
  // and env() reads 0 (the sounds usually aren't on the PC).
  const envelopes = {};
  const byFile = new Map();
  for (const ref of mappings.envelopeRefs) {
    if (!byFile.has(ref.file)) byFile.set(ref.file, []);
    byFile.get(ref.file).push(ref.at);
  }
  await Promise.all([...byFile].map(async ([name, ats]) => {
    const full = path.isAbsolute(name) || name.startsWith('/') ? name : path.join(plugins.engine.soundDir, name);
    try {
      envelopes[name] = await computeEnvelope(full);
    } catch (err) {
      if (!(err instanceof EnvelopeError)) throw err;
      const entry = { ...ats[0], message: `env('${name}'): ${err.message}` };
      if (plugins.values.alsa?.enabled && !plugins.engine.simulate) errors.push(entry);
      else warnings.push({ ...entry, message: `${entry.message} — env() reads 0 (no real sound)` });
    }
  }));
  if (errors.length) throw new ConfigError(errors);

  return deepFreeze({
    configDir: dir,
    engine: plugins.engine,
    plugins: plugins.values, // id → settings, every installed plugin (enabled or not)
    externalPlugins: ext.info, // [{ id, name, version, description, loaded, problem? }]
    channels: plugins.channels, // name → { kind, plugin, … } of enabled plugins (audio included)
    inputs: plugins.inputs, // "<plugin>.<name>" → { kind, unit, plugin, … } of enabled plugins
    timeMasks: mappings.timeMasks,
    ivrs: mappings.ivrs,
    causes: mappings.causes,
    causeNames: mappings.causeNames,
    effectLists: mappings.effectLists,
    mappings: mappings.mappings,
    envelopes,
    warnings,
  });
}

async function readText(fullPath, label, errors, { optional = false } = {}) {
  try {
    return await readFile(fullPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' && optional) return null;
    const message = err.code === 'ENOENT' ? `file not found: ${fullPath}` : `cannot read ${fullPath}: ${err.message}`;
    errors.push({ file: label, line: 0, message });
    return null;
  }
}

function splitSection(name) {
  const dot = name.indexOf('.');
  return dot < 0
    ? { kind: name.toLowerCase(), name: '' }
    : { kind: name.slice(0, dot).toLowerCase(), name: name.slice(dot + 1) };
}

/** Names unique within a kind; names differing only in case are treated as duplicates. */
function uniqueNames(file, errors) {
  const seen = new Map();
  return (kind, name, section) => {
    const k = `${kind}\u0000${name.toLowerCase()}`;
    const prev = seen.get(k);
    if (prev) {
      const how = prev.name === name ? 'duplicate' : `differs only in case from [${kind}.${prev.name}]`;
      errors.push({ file, line: section.line, section: section.name,
        message: `${how} section (first defined on line ${prev.line})` });
      return false;
    }
    seen.set(k, { name, line: section.line });
    return true;
  };
}

// ---------------------------------------------------------------- plugins.ini

/** Raw value of a key in a section (before any schema), case-insensitive. */
function rawValue(sections, section, key) {
  const s = sections.find((x) => x.name.toLowerCase() === section);
  return { section: s, value: s?.entries.find((e) => e.key.toLowerCase() === key.toLowerCase())?.value };
}

/** Scan [engine] pluginDir; import the enabled third-party plugins, stub the rest. */
async function loadExternals(sections, builtins, errors) {
  const base = path.resolve(rawValue(sections, 'engine', 'baseDir').value || DEFAULT_BASE_DIR);
  const dir = underBase(base, rawValue(sections, 'engine', 'pluginDir').value || ENGINE.fields.pluginDir.default);
  const manifests = [];
  const info = [];
  for (const p of await scanPluginDir(dir)) {
    const { section, value } = rawValue(sections, `plugin.${p.id}`, 'enabled');
    const at = { file: FILES.plugins, line: section?.line ?? 0, section: `plugin.${p.id}` };
    if (builtins.some((m) => m.id === p.id)) {
      errors.push({ ...at, message: `the plugin in ${p.dir} uses the id of a built-in plugin ('${p.id}')` });
      continue;
    }
    const wanted = String(value ?? '').toLowerCase() === 'true';
    const entry = { id: p.id, name: p.name, version: p.version, description: p.description, dir: p.dir, loaded: false, ...(p.problem ? { problem: p.problem } : {}) };
    info.push(entry);
    if (!wanted || p.problem) {
      if (wanted) errors.push({ ...at, key: 'enabled', message: `plugin ${p.id}: ${p.problem}` });
      manifests.push(stubManifest(p));
      continue;
    }
    try {
      const mod = await importPlugin(p);
      for (const s of mod.plugin.steps ?? []) registerStep(s);
      for (const t of mod.plugin.ruleTests ?? []) registerRuleTest(t.rule, t.name, t); // its own rule tests
      manifests.push({ ...mod.plugin, external: true, version: p.version, description: p.description });
      entry.loaded = true;
    } catch (err) {
      errors.push({ ...at, key: 'enabled', message: `plugin ${p.id}: ${err.message}` });
      entry.problem = err.message;
      manifests.push(stubManifest(p));
    }
  }
  return { manifests, info };
}

function loadPlugins(sections, secretSections, secretsFile, manifests, errors, simulate) {
  const file = FILES.plugins;
  const byId = new Map(manifests.map((m) => [m.id, m]));
  const known = ['engine', ...manifests.map((m) => `plugin.${m.id}`)];
  const schemaOf = (m) => {
    const sc = m.schema ?? { fields: {} };
    return sc.fields?.enabled ? sc : { ...sc, fields: { enabled: f.bool({ default: false }), ...sc.fields } };
  };
  const keyOf = (s, label) => {
    const lower = s.name.toLowerCase();
    if (lower === 'engine') return 'engine';
    if (lower.startsWith('plugin.')) {
      const id = lower.slice(7);
      if (byId.has(id)) return id;
      errors.push({ file: label, line: s.line, section: s.name,
        message: `no plugin '${s.name.slice(7)}' is installed${suggest(s.name.slice(7), [...byId.keys()])} (installed: ${[...byId.keys()].join(', ')})` });
      return null;
    }
    errors.push({ file: label, line: s.line, section: s.name,
      message: `unknown section [${s.name}]${suggest(s.name, known)} (expected [engine] or [plugin.<id>])` });
    return null;
  };

  const bySection = new Map();
  for (const s of sections) {
    const key = keyOf(s, file);
    if (!key) continue;
    if (bySection.has(key)) {
      errors.push({ file, line: s.line, section: s.name, message: `duplicate section (first defined on line ${bySection.get(key).line})` });
      continue;
    }
    bySection.set(key, s);
  }
  const empty = (name) => ({ name, line: 0, entries: [] });
  const r = applySchema(ENGINE, bySection.get('engine') ?? empty('engine'), { file });
  errors.push(...r.errors);
  const engine = r.values;
  if (simulate !== undefined) engine.simulate = simulate; // --simulate
  const values = {};
  for (const m of manifests) {
    // A plugin whose code isn't loaded: its keys are kept as written, not validated.
    const res = m.opaque ? { values: { enabled: false }, errors: [] } : applySchema(schemaOf(m), bySection.get(m.id) ?? empty(`plugin.${m.id}`), { file });
    errors.push(...res.errors);
    values[m.id] = res.values;
  }

  // Paths (decisions.md 2026-11-25): a field marked path: true that isn't absolute counts from baseDir.
  engine.baseDir = path.resolve(engine.baseDir || DEFAULT_BASE_DIR);
  const resolvePaths = (fields, vals) => {
    for (const [k, def] of Object.entries(fields ?? {})) if (def.path && typeof vals[k] === 'string') vals[k] = underBase(engine.baseDir, vals[k]);
  };
  resolvePaths(ENGINE.fields, engine);
  // Empty stateDir: systemd's StateDirectory; run by hand, the service's own /var/lib/cee where the box has one
  // (never the base folder, which is often a network share: phone passwords live here); else <baseDir>/state (a PC).
  if (!engine.stateDir) {
    engine.stateDir = process.env.STATE_DIRECTORY?.split(':')[0]
      || (isDir(SERVICE_STATE_DIR) ? SERVICE_STATE_DIR : path.join(engine.baseDir, 'state'));
  }
  for (const m of manifests) if (!m.opaque) resolvePaths(m.schema?.fields, values[m.id]);

  // Secrets: the same [plugin.<id>] headers, only keys marked secret; merged over plugins.ini.
  const seenSecret = new Set();
  for (const s of secretSections) {
    const key = keyOf(s, secretsFile);
    if (!key || key === 'engine' || seenSecret.has(key)) continue;
    seenSecret.add(key);
    const res = applySchema(schemaOf(byId.get(key)), s, { file: secretsFile, mode: 'secret' });
    errors.push(...res.errors);
    Object.assign(values[key], res.values);
    // secret fields of keyed rows (e.g. a per-row PIN) join the row of the same key
    for (const [g, rows] of Object.entries(res.rows ?? {})) {
      for (const [k, r] of rows) {
        const row = values[key][g]?.find((x) => x.key === k);
        if (row) Object.assign(row, r.values);
        else errors.push({ file: secretsFile, line: r.line, section: s.name, key: `${g}.${k}`, message: `there is no ${g}.${k} row in [${s.name}] of plugins.ini` });
      }
    }
  }

  // The engine's own conduit: logic steps only (was 'meta'). Plugins add theirs (email, sip, …).
  const channels = { logic: { name: 'logic', kind: 'logic', conduit: true, plugin: 'engine', label: 'Logic (no output)', source: { file, line: 0 } } };
  const inputs = {};
  const reservedBy = new Map();
  for (const m of manifests) {
    const v = values[m.id];
    if (v.enabled !== true) continue;
    const sec = bySection.get(m.id);
    const at = (line) => ({ file, line: line || sec?.line || 0, section: `plugin.${m.id}` });
    for (const [name, field] of Object.entries(schemaOf(m).fields)) {
      // Simulated plugins talk to nothing, so the Pi's settings run on a PC without its secrets.
      if (field.requiredWhenEnabled && !engine.simulate && (v[name] === undefined || v[name] === '')) {
        const where = field.secret ? `the secrets file (${secretsFile ?? 'none configured'})` : file;
        errors.push({ ...at(0), key: name, message: `[plugin.${m.id}] is enabled but '${name}' is not set (expected in ${where})` });
      }
    }
    // The same for keyed rows (an email account's password, decisions.md 2026-12-04).
    for (const [g, gs] of Object.entries(schemaOf(m).groups ?? {})) {
      for (const [name, field] of Object.entries(gs.fields ?? {})) {
        if (!field.requiredWhenEnabled || engine.simulate) continue;
        for (const row of v[g] ?? []) {
          if (row[name] !== undefined && row[name] !== '') continue;
          const where = field.secret ? `the secrets file (${secretsFile ?? 'none configured'}), as ${g}.${row.key}.${name} under [plugin.${m.id}]` : file;
          errors.push({ ...at(row.line), key: `${g}.${row.key}.${name}`, message: `[plugin.${m.id}] ${g}.${row.key} has no ${name} (expected in ${where})` });
        }
      }
    }
    // Resources are registered even when a setting is bad, so mappings.ini doesn't get a cascade
    // of 'unknown channel' errors; the bad setting itself is already reported.
    let p = {};
    try {
      p = m.provides?.(v) ?? {};
    } catch {
      continue; // values too broken to describe its resources
    }
    for (const c of p.channels ?? []) {
      if (typeof c.name !== 'string') continue; // its name is invalid: already reported
      const lower = c.name.toLowerCase();
      if (RESERVED_CHANNELS.includes(lower)) {
        errors.push({ ...at(c.line), message: `'${c.name}' is a reserved channel name` });
      } else if (Object.keys(channels).some((n) => n.toLowerCase() === lower)) {
        const prev = Object.entries(channels).find(([n]) => n.toLowerCase() === lower)[1];
        errors.push({ ...at(c.line), message: `channel '${c.name}' is already provided by [plugin.${prev.plugin}]` });
      } else {
        const { line, ...rest } = c;
        channels[c.name] = { ...rest, plugin: m.id, source: { file, line: line || sec?.line || 0 } };
        if (c.conduit) registerChannelKindSteps(c.kind); // its steps + the common logic steps
      }
    }
    for (const i of p.inputs ?? []) {
      if (typeof i.name !== 'string') continue;
      const { line, ...rest } = i;
      inputs[`${m.id}.${i.name}`] = { ...rest, plugin: m.id, source: { file, line: line || sec?.line || 0 } };
    }
    let reserves = [];
    try {
      reserves = m.reserves?.(v) ?? [];
    } catch {
      // a bad address / port: already reported
    }
    for (const res of reserves) {
      if (reservedBy.has(res)) errors.push({ ...at(0), message: `${res} is also used by [plugin.${reservedBy.get(res)}]` });
      else reservedBy.set(res, m.id);
    }
  }
  return { engine, values, channels, inputs };
}

// ---------------------------------------------------------------- mappings.ini

function loadMappings(sections, errors) {
  const file = FILES.mappings;
  const unique = uniqueNames(file, errors);
  const timeMasks = {};
  const ivrs = {};
  const causes = {};
  const effectLists = {};
  const mappingList = [];
  let open = null; // effect list currently collecting [subeffect]s (spec §14.5)

  const err = (s, message, key) => errors.push({ file, line: s.line, section: s.name, key, message });
  const checkName = (s, name, what) => {
    if (NAME_PATTERN.test(name)) return true;
    err(s, `invalid ${what} name '${name}'`);
    return false;
  };

  for (const s of sections) {
    const { kind, name } = splitSection(s.name);

    if (open && kind !== 'subeffect' && kind !== 'end') {
      err(s, `[${s.name}] inside effect list '${open.name}' — missing [end.effectlist.${open.name}]?`);
      closeList(open);
      open = null;
    }

    switch (kind) {
      case 'effectlist': {
        // (an unterminated previous list was already reported and closed above)
        if (!checkName(s, name, 'effect list') || !unique('effectlist', name, s)) break;
        const r = applySchema(EFFECTLIST, s, { file });
        errors.push(...r.errors);
        open = { name, line: s.line, values: r.values, subeffects: [] };
        break;
      }
      case 'subeffect': {
        if (name !== '') err(s, '[subeffect] takes no name');
        if (!open) {
          err(s, '[subeffect] outside an effect list');
          break;
        }
        const r = applySchema(SUBEFFECT, s, { file });
        errors.push(...r.errors);
        const keyLine = (k) => s.entries.find((e) => e.key.toLowerCase() === k)?.line ?? s.line;
        open.subeffects.push({
          ...r.values,
          source: { file, line: s.line, scriptLine: keyLine('script'), terminateLine: keyLine('terminate') },
        });
        break;
      }
      case 'end': {
        const m = /^effectlist\.(.+)$/i.exec(name);
        if (!m) {
          err(s, `unknown section [${s.name}] (expected [end.effectlist.<name>])`);
          break;
        }
        if (s.entries.length) err(s, '[end.effectlist.*] takes no keys', s.entries[0].key);
        if (!open) {
          err(s, `[${s.name}] without a matching [effectlist.${m[1]}]`);
          break;
        }
        if (m[1] !== open.name) {
          err(s, `[${s.name}] does not match the open effect list '${open.name}' (line ${open.line})`);
        }
        closeList(open);
        open = null;
        break;
      }
      case 'timemask': {
        if (!checkName(s, name, 'time mask') || !unique('timemask', name, s)) break;
        const r = applySchema(TIMEMASK, s, { file });
        errors.push(...r.errors);
        timeMasks[name] = { ...r.values, source: { file, line: s.line },
          matchers: r.errors.length ? [] : (r.values.match ?? []).map((m) => parseCron(m.pattern)) };
        break;
      }
      case 'ivr': {
        if (!checkName(s, name, 'IVR menu') || !unique('ivr', name, s)) break;
        const r = applySchema(IVR, s, { file });
        errors.push(...r.errors);
        ivrs[name] = { ...r.values, source: { file, line: s.line } };
        break;
      }
      case 'cause': {
        if (!checkName(s, name, 'cause') || !unique('cause', name, s)) break;
        if (BUILTIN_CAUSES.some((b) => b.toLowerCase() === name.toLowerCase())) {
          err(s, `'${name}' is a built-in cause and cannot be redefined`);
          break;
        }
        const cause = loadCause(s, name, errors);
        if (cause) causes[name] = cause;
        break;
      }
      case 'mapping': {
        if (!checkName(s, name, 'mapping') || !unique('mapping', name, s)) break;
        const r = applySchema(MAPPING, s, { file });
        errors.push(...r.errors);
        if (!r.errors.length) mappingList.push({ name, ...r.values, line: s.line, section: s.name });
        break;
      }
      default:
        err(s, `unknown section kind '${kind}' (expected timemask, cause, effectlist, subeffect, end.effectlist, mapping or ivr)`);
    }
  }
  if (open) {
    errors.push({ file, line: open.line, section: `effectlist.${open.name}`,
      message: `effect list '${open.name}' has no [end.effectlist.${open.name}]` });
    closeList(open);
  }

  function closeList(list) {
    if (list.subeffects.length === 0) {
      errors.push({ file, line: list.line, section: `effectlist.${list.name}`,
        message: `effect list '${list.name}' has no [subeffect]` });
    }
    effectLists[list.name] = { ...list.values, subeffects: list.subeffects, source: { file, line: list.line } };
  }

  // Emitted cause names: everything a mapping, AND-gate or EMIT step may refer to.
  const causeNames = new Set(BUILTIN_CAUSES);
  for (const c of Object.values(causes)) for (const n of c.emits) causeNames.add(n);

  return { timeMasks, ivrs, causes, effectLists, mappingList, causeNames: [...causeNames].sort() };
}

function loadCause(s, name, errors) {
  const file = FILES.mappings;
  const typeEntry = s.entries.find((e) => e.key.toLowerCase() === 'type');
  if (!typeEntry) {
    errors.push({ file, line: s.line, section: s.name, key: 'type', message: "missing required key 'type'" });
    return null;
  }
  const typeName = CAUSE_COMMON.type.values.find((t) => t.toLowerCase() === typeEntry.value.toLowerCase());
  if (!typeName) {
    errors.push({ file, line: typeEntry.line, section: s.name, key: 'type',
      message: `unknown cause type '${typeEntry.value}'${suggest(typeEntry.value, CAUSE_COMMON.type.values)} ` +
        `(known: ${CAUSE_COMMON.type.values.join(', ')})` });
    return null;
  }
  const t = CAUSE_TYPES[typeName];
  const schema = { fields: { ...CAUSE_COMMON, ...t.fields }, groups: t.groups, retiredGroups: t.retiredGroups,
    check: (v) => [...checkCauseFilters(v), ...(t.check ? t.check(v) : [])] };
  const r = applySchema(schema, s, { file });
  errors.push(...r.errors);
  // Even with errors, register what the cause emits (from the raw text where needed) so
  // mappings and AND-gates that refer to it don't produce cascade "unknown cause" errors.
  const emits = r.errors.length ? rawEmits(name, s, t, r.values) : t.emits(name, r.values);
  const startsOff = String(r.values.startsOff ?? '').split(/[\s,]+/).filter(Boolean);
  if (!r.errors.length) {
    const line = s.entries.find((e) => e.key.toLowerCase() === 'startsoff')?.line ?? s.line;
    for (const c of startsOff.filter((x) => !emits.includes(x))) {
      errors.push({ file, line, section: s.name, key: 'startsOff',
        message: `startsOff: '${c}' is not a cause this section emits (it emits: ${[...new Set(emits)].join(', ') || 'nothing'})` });
    }
  }
  return {
    ...r.values,
    startsOff,
    valid: r.errors.length === 0,
    emits: [...new Set(emits)],
    watches: r.errors.length || !t.watches ? [] : t.watches(r.values),
    source: { file, line: s.line },
  };
}

/** Best-effort emitted names for a cause whose section has errors. */
function rawEmits(name, s, t, values) {
  try {
    const got = t.emits(name, values).filter(Boolean);
    if (got.length) return got;
  } catch {
    // groups or fields missing: below
  }
  // Take every emit-like key's raw value instead (also an old-format section, e.g. rule.N.emitOnEnter).
  const names = s.entries
    .filter((e) => /(^|\.)(emit\w*|nomatchcause)$/i.test(e.key) && e.value !== '')
    .map((e) => e.value.replace(/\s+#.*$/, '').trim());
  return names.length ? names : [name];
}

// ---------------------------------------------------------------- cross-file checks

function crossCheck({ plugins, mappings }, errors, warnings = []) {
  const file = FILES.mappings;
  const { timeMasks, causes, effectLists, mappingList } = mappings;
  const known = new Set(mappings.causeNames);
  const channelNames = new Set(Object.keys(plugins.channels));
  const RULE_KIND = { logic: 'logic', value: 'value', event: 'event' };

  // Causes: watched causes exist; rules read an input of the right kind.
  for (const [name, c] of Object.entries(causes)) {
    const at = { file, line: c.source.line, section: `cause.${name}` };
    if (!c.valid) continue; // its own errors are already reported
    for (const w of c.watches) {
      if (!known.has(w)) errors.push({ ...at, message: `watches unknown cause '${w}'${suggest(w, [...known])}` });
    }
    if (c.timeMask !== '*' && !timeMasks[c.timeMask]) {
      errors.push({ ...at, key: 'timeMask', message: `unknown time mask '${c.timeMask}'${suggest(c.timeMask, Object.keys(timeMasks))}` });
    }
    if (RULE_KIND[c.type]) {
      const input = plugins.inputs[c.input];
      const pluginId = c.input.split('.')[0];
      if (!input) {
        const off = plugins.values[pluginId] && plugins.values[pluginId].enabled !== true ? ` ([plugin.${pluginId}] is not enabled)` : '';
        errors.push({ ...at, key: 'input', message: `unknown input '${c.input}'${off || suggest(c.input, Object.keys(plugins.inputs))}` });
      } else if (input.kind !== RULE_KIND[c.type]) {
        errors.push({ ...at, key: 'input', message: `input '${c.input}' is ${an(input.kind)} input; ${an(c.type)} rule needs ${an(RULE_KIND[c.type])} input` });
      }
    }
    const trunkNames = plugins.values.sip?.enabled ? (plugins.values.sip.trunk ?? []).map((t) => t.key) : [];
    if (c.type === 'sip_phone' && c.phone !== '*' && plugins.channels[c.phone]?.kind !== 'phone' && !trunkNames.includes(c.phone)) {
      const phones = [...Object.keys(plugins.channels).filter((n) => plugins.channels[n].kind === 'phone'), ...trunkNames];
      errors.push({ ...at, key: 'phone', message: `'${c.phone}' is not a phone${suggest(c.phone, phones)} (phones: ${phones.join(', ') || 'none — [plugin.sip] phone.<name>.aor'}; or * for every phone)` });
    }
    if (c.type === 'event' && plugins.inputs[c.input]?.fields) {
      const have = plugins.inputs[c.input].fields;
      for (const [g, rows] of [['line', c.line]]) {
        rows.forEach((r, i) => {
          if (!have.includes(r.field)) errors.push({ ...at, key: `${g}.${i}.field`, message: `input '${c.input}' has no field '${r.field}'${suggest(r.field, have)} (its fields: ${have.join(', ')})` });
        });
      }
    }
    if (c.type === 'value' && c.transform) {
      try {
        c.transformExpr = compileExpr(c.transform, { allowX: true, allowRm: false });
        checkInputRefs(c.transformExpr, { ...at, key: 'transform' }, 'transform', plugins.inputs, errors);
      } catch (err) {
        if (!(err instanceof ExprError)) throw err;
        errors.push({ ...at, key: 'transform', message: `transform: ${err.message}` });
      }
    }
  }

  // Effect lists: time mask exists; every sub-effect channel exists; scripts compile and every
  // name they reference exists.
  const varReads = []; // { name, at, where } — checked against SET_VAR assignments at the end
  const envelopeRefs = []; // { file, at } — env() sound files, loaded after the sync checks
  mappings.envelopeRefs = envelopeRefs;
  const varsSet = new Set();
  // IVR menus: their targets exist (a cause, a menu, a phone).
  for (const [name, m] of Object.entries(mappings.ivrs)) {
    const at = { file, line: m.source.line, section: `ivr.${name}` };
    const phones = Object.keys(plugins.channels).filter((n) => plugins.channels[n].kind === 'phone');
    const checkTarget = (doWhat, target, key) => {
      if (doWhat === 'emit' && target && !known.has(target)) errors.push({ ...at, key, message: `unknown cause '${target}'${suggest(target, [...known])}` });
      if (doWhat === 'menu' && target && !mappings.ivrs[target]) errors.push({ ...at, key, message: `unknown IVR menu '${target}'${suggest(target, Object.keys(mappings.ivrs))}` });
      if (doWhat === 'bridge' && target && !phones.includes(target)) errors.push({ ...at, key, message: `'${target}' is not a phone${suggest(target, phones)} (phones: ${phones.join(', ') || 'none'})` });
    };
    for (const k of m.key ?? []) checkTarget(k.do, k.target, `key.${k.key}.target`);
    checkTarget(m.failDo, m.failTarget, 'failTarget');
  }

  const ttsVoices = plugins.values.tts?.enabled ? (plugins.values.tts.voice ?? []).map((v) => v.key) : [];
  const names = {
    ivrs: new Set(Object.keys(mappings.ivrs)),
    voices: new Set(ttsVoices),
    trunks: new Set(plugins.values.sip?.enabled ? (plugins.values.sip.trunk ?? []).map((t) => t.key) : []),
    contacts: new Set((plugins.values.email?.contact ?? []).map((c) => c.key)), // SEND_EMAIL to=<contact>
    inputs: new Set(Object.keys(plugins.inputs)),
    channels: channelNames,
    effectLists: new Set(Object.keys(effectLists)),
    causes: known,
    causeTargets: new Set([...Object.keys(causes), ...known]), // ACTIVATE_ / DEACTIVATE_CAUSE: a section or a cause
  };
  for (const [name, el] of Object.entries(effectLists)) {
    if (el.timeMask !== '*' && !timeMasks[el.timeMask]) {
      errors.push({ file, line: el.source.line, section: `effectlist.${name}`, key: 'timeMask',
        message: `unknown time mask '${el.timeMask}'${suggest(el.timeMask, Object.keys(timeMasks))}` });
    }
    const usedBy = new Map(); // single-slot channel → first sub-effect line in this list
    const isSound = (ch) => ch === 'audio' || plugins.channels[ch]?.kind === 'audio';
    const hasAudio = el.subeffects.some((s) => isSound(s.channel));
    for (const sub of el.subeffects) {
      const at = { file, line: sub.source.line, section: 'subeffect' };
      if (sub.channel && !isSound(sub.channel) && !plugins.channels[sub.channel]?.conduit) {
        if (usedBy.has(sub.channel)) {
          errors.push({ ...at, key: 'channel', message: `channel '${sub.channel}' is already used by another ` +
            `sub-effect of '${name}' (line ${usedBy.get(sub.channel)}); only sound outputs (audio …) and conduits (logic, email, …) may appear more than once` });
        } else usedBy.set(sub.channel, sub.source.line);
      }
      const isCaller = sub.channel === CALLER_CHANNEL;
      if (isCaller && !Object.values(plugins.channels).some((c) => c.kind === 'phone')) {
        errors.push({ ...at, key: 'channel', message: 'channel = caller needs a phone ([plugin.sip] phone.<name>.aor)' });
      } else if (RETIRED_CHANNELS[sub.channel]) {
        errors.push({ ...at, key: 'channel', message: `channel '${sub.channel}' no longer exists: ${RETIRED_CHANNELS[sub.channel]}` });
      } else if (!isCaller && !channelNames.has(sub.channel)) {
        errors.push({ ...at, key: 'channel',
          message: `unknown channel '${sub.channel}' in effect list '${name}'${suggest(sub.channel, [...channelNames])}` });
      }
      if (sub.script === undefined || sub.terminate === undefined) continue; // already reported
      compileSubeffect(sub, name, isCaller ? 'phone' : channelKind(sub.channel, plugins.channels), names, errors, varReads, varsSet, hasAudio, envelopeRefs);
    }
    checkCues(name, el.subeffects, errors);
  }

  // cron probability: an expression over sys.* only.
  for (const [name, c] of Object.entries(causes)) {
    if (c.type !== 'cron' || !c.valid) continue;
    const at = { file, line: c.source.line, section: `cause.${name}`, key: 'probability' };
    try {
      const expr = compileExpr(c.probability, { allowRm: false });
      checkInputRefs(expr, at, 'probability', plugins.inputs, errors);
      for (const v of expr.refs.vars) varReads.push({ name: v.name, at, where: 'probability' });
      c.probabilityExpr = expr;
    } catch (err) {
      if (!(err instanceof ExprError)) throw err;
      errors.push({ ...at, message: `probability: ${err.message}` });
    }
  }

  // `when` guards on any cause: expression over sys.* and rm.*; names must exist.
  for (const [name, c] of Object.entries(causes)) {
    if (!c.valid || !c.when) continue;
    const at = { file, line: c.source.line, section: `cause.${name}`, key: 'when' };
    try {
      const expr = compileExpr(c.when, {});
      checkInputRefs(expr, at, 'when', plugins.inputs, errors);
      for (const v of expr.refs.vars) varReads.push({ name: v.name, at, where: 'when' });
      for (const ch of expr.refs.channels) {
        if (!names.channels.has(ch.name)) errors.push({ ...at, message: `when: unknown channel '${ch.name}'${suggest(ch.name, [...names.channels])}` });
      }
      for (const l of expr.refs.effectLists) {
        if (!names.effectLists.has(l.name)) errors.push({ ...at, message: `when: unknown effect list '${l.name}'${suggest(l.name, [...names.effectLists])}` });
      }
      c.whenExpr = expr;
    } catch (err) {
      if (!(err instanceof ExprError)) throw err;
      errors.push({ ...at, message: `when: ${err.message}` });
    }
  }

  // Reading a variable no SET_VAR ever assigns is a typo (decisions.md 2026-11-14).
  for (const r of varReads) {
    if (!varsSet.has(r.name)) {
      errors.push({ ...r.at, message: `${r.where}: sys.var.${r.name} is never set by any SET_VAR` +
        `${suggest(r.name, [...varsSet], 'sys.var.')}` });
    }
  }

  // Mappings: cause and effect list exist. A cause may start several effect lists (decisions.md
  // 2026-11-24, replacing one-per-cause of 2026-11-14): they are requested in priority order, ties by
  // name, so the Resource Manager gives a shared channel to the most important (then alphabetical).
  const byCause = {};
  for (const m of mappingList) {
    const at = { file, line: m.line, section: m.section };
    if (!known.has(m.cause)) {
      errors.push({ ...at, key: 'cause', message: `unknown cause '${m.cause}'${suggest(m.cause, [...known])}` });
      continue;
    }
    const target = m.effectList === 'null' ? null : m.effectList;
    if (target !== null && !effectLists[target]) {
      errors.push({ ...at, key: 'effectList',
        message: `unknown effect list '${target}'${suggest(target, Object.keys(effectLists))}` });
      continue;
    }
    const prev = byCause[m.cause];
    if (prev && (target === null || prev.discard)) {
      errors.push({ ...at, key: 'effectList', message: `cause '${m.cause}' is also mapped by [mapping.${prev.mapping}] (line ${prev.source.line}); ` +
        'a cause mapped to null (discarded) cannot also start effect lists' });
      continue;
    }
    if (prev?.effectLists.includes(target)) {
      errors.push({ ...at, key: 'effectList', message: `cause '${m.cause}' already starts '${target}' ([mapping.${prev.mapping}], line ${prev.source.line})` });
      continue;
    }
    if (!prev) byCause[m.cause] = { effectLists: [], discard: target === null, mapping: m.name, source: { file, line: m.line }, lines: {} };
    if (target !== null) {
      byCause[m.cause].effectLists.push(target);
      byCause[m.cause].lines[target] = { mapping: m.name, line: m.line };
    }
  }
  // Priority order (lower number first), ties alphabetical; effectList = the first (the one that wins).
  const channelsOf = (list) => [...new Set(effectLists[list].subeffects.map((s) => s.channel)
    .filter((ch) => plugins.channels[ch]?.kind !== 'audio' && ch !== 'audio' && !plugins.channels[ch]?.conduit))];
  for (const [cause, m] of Object.entries(byCause)) {
    m.effectLists.sort((a, b) => effectLists[a].priority - effectLists[b].priority || a.localeCompare(b));
    m.effectList = m.discard ? null : m.effectLists[0];
    // Two lists started by one cause on the same channel: allowed, but one will wait or be pre-empted.
    for (let i = 0; i < m.effectLists.length; i++) {
      for (let j = i + 1; j < m.effectLists.length; j++) {
        const [a, b] = [m.effectLists[i], m.effectLists[j]];
        const shared = channelsOf(a).filter((ch) => channelsOf(b).includes(ch));
        if (!shared.length) continue;
        const tie = effectLists[a].priority === effectLists[b].priority;
        warnings.push({ file, line: m.lines[b].line, section: `mapping.${m.lines[b].mapping}`,
          message: tie
            ? `cause '${cause}' starts '${a}' and '${b}' at the same priority (${effectLists[a].priority}) on ${shared.join(', ')}: ` +
              `decided by name — '${a}' goes first. Discouraged: give them different priorities`
            : `cause '${cause}' starts '${a}' and '${b}', which both use ${shared.join(', ')}: '${a}' (priority ${effectLists[a].priority}) ` +
              `goes first and '${b}' (priority ${effectLists[b].priority}) waits for those channels or is pre-empted by its policy` });
      }
    }
  }
  mappings.mappings = byCause;
}

/** in.<input> names in an expression outside a script (scripts go through REF_KINDS). */
function checkInputRefs(expr, at, where, inputs, errors) {
  for (const r of expr.refs.inputs) {
    if (!inputs[r.name]) errors.push({ ...at, message: `${where}: unknown input 'in.${r.name}'${suggest(r.name, Object.keys(inputs), 'in.')}` });
  }
}

const an = (w) => `${/^[aeiou]/i.test(w) ? 'an' : 'a'} ${w}`;

function channelKind(channel, channels) {
  return channels[channel]?.kind ?? null;
}

const REF_KINDS = [
  ['ivrs', 'IVR menu'],
  ['voices', 'voice ([plugin.tts] voice.<name>)'],
  ['trunks', 'trunk ([plugin.sip] trunk.<name>)'],
  ['contacts', 'contact ([plugin.email] contact.<name>)'],
  ['inputs', 'input'],
  ['channels', 'channel'],
  ['effectLists', 'effect list'],
  ['causes', 'cause'],
  ['causeTargets', 'cause or cause section'],
];

/** A step's cue wait (WAIT CUE x, <equation> UNTIL CUE x), or null. */
const stepCueWait = (step) => (step.completion?.until?.type === 'cue' ? step.completion.until.name : null);

/** Every cue waited on has a sender in another sub-effect, and the waits can't deadlock. */
function checkCues(listName, subs, errors) {
  const file = FILES.mappings;
  const sent = [...new Set(subs.flatMap((s) => s.cues?.sent ?? []))];
  // Which cues can really be sent: a sender whose earlier WAIT CUEs can all be met (to a fixed point).
  const reachable = new Set();
  for (let changed = true; changed;) {
    changed = false;
    for (const s of subs) {
      const before = [];
      for (const step of s.steps ?? []) {
        if (step.kind === 'cue' && !reachable.has(step.name) && before.every((c) => reachable.has(c))) {
          reachable.add(step.name);
          changed = true;
        }
        const w = stepCueWait(step);
        if (w) before.push(w);
      }
    }
  }
  for (const s of subs) {
    for (const { name, key } of s.cues?.waited ?? []) {
      const at = { file, line: key === 'script' ? s.source.scriptLine : s.source.terminateLine, section: 'subeffect', key };
      if (!subs.some((o) => o !== s && o.cues?.sent.includes(name))) {
        errors.push({ ...at, message: `${key}: no other sub-effect of '${listName}' sends CUE ${name}${suggest(name, sent)}` });
      } else if (!reachable.has(name)) {
        errors.push({ ...at, message: `${key}: CUE ${name} can never be sent in '${listName}': its sub-effects are each waiting for the other` });
      }
    }
  }
}

/** Compile one sub-effect's script and terminate line, check its references, attach results. */
function compileSubeffect(sub, listName, kind, names, errors, varReads, varsSet, listHasAudio, envelopeRefs) {
  const file = FILES.mappings;
  const scriptAt = { file, line: sub.source.scriptLine, section: 'subeffect', key: 'script' };
  const termAt = { file, line: sub.source.terminateLine, section: 'subeffect', key: 'terminate' };
  const script = parseScript(sub.script, kind);
  const term = parseTerminate(sub.terminate);

  for (const e of script.errors) {
    const col = e.column ? ` (column ${e.column})` : '';
    errors.push({ ...scriptAt, message: `step ${e.step} '${e.text}': ${e.message}${col}` });
  }
  for (const e of term.errors) {
    errors.push({ ...termAt, message: `${e.message}${e.column ? ` (column ${e.column})` : ''}` });
  }

  const checkRefs = (refs, at, where) => {
    for (const [kindKey, label] of REF_KINDS) {
      for (const r of refs[kindKey]) {
        if (names[kindKey].has(r.name)) continue;
        const hint = kindKey === 'causeTargets' ? ' (ACTIVATE_/DEACTIVATE_CAUSE take a cause or a [cause.*] section name)' : '';
        errors.push({ ...at, message: `${where}: unknown ${label} '${r.name}'${suggest(r.name, [...names[kindKey]])}${hint}` });
      }
    }
    for (const r of refs.channels) {
      if (r.until && r.name === sub.channel) {
        errors.push({ ...at, message: `${where}: UNTIL channel.${r.name} is this sub-effect's own channel — use channel.self` });
      }
    }
    for (const v of refs.varsRead) varReads.push({ name: v.name, at, where });
    for (const v of refs.varsSet) varsSet.add(v.name);
    if (refs.audioSelf && !listHasAudio) {
      errors.push({ ...at, message: `${where}: UNTIL audio.self needs an audio sub-effect in effect list '${listName}'` });
    }
    for (const e of refs.envelopes) envelopeRefs.push({ file: e.file, at });
  };
  checkRefs(script.refs, scriptAt, 'script');
  checkRefs(term.refs, termAt, 'terminate');

  const loops = term.terminate && term.terminate.condition.type.startsWith('loop');
  if (loops && script.errors.length === 0 && !script.takesTime) {
    errors.push({ ...termAt, message: `LOOP in effect list '${listName}' repeats a script that takes no time ` +
      '(only instant steps) — it would spin; add a WAIT or a timed step' });
  }

  sub.cues = {
    sent: [...new Set(script.refs.cuesSent.map((c) => c.name))],
    waited: [...script.refs.cuesWaited.map((c) => ({ name: c.name, key: 'script' })), ...term.refs.cuesWaited.map((c) => ({ name: c.name, key: 'terminate' }))],
  };
  sub.steps = script.steps;
  sub.terminateSpec = term.terminate;
}

function deepFreeze(obj) {
  if (ArrayBuffer.isView(obj)) return obj; // typed arrays (envelopes) cannot be frozen
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}
