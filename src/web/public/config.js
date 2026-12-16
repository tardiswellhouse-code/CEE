// CEE config editor (/config). Every field comes from the engine's own config schemas
// (GET /api/admin/config → schema); the page edits a model of each INI file and the engine
// writes it back line by line, so comments in the files survive (decisions.md 2026-11-17).
'use strict';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = String(text);
  return e;
};
const api = (p, body) => fetch(new URL(p, location.origin), body === undefined
  ? { credentials: 'same-origin' }
  : { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

let data = null; // { files, schema, known }
let tab = 'engine';
let dirty = false;
let errorsBySection = new Map(); // `${file}#${sectionIndex}` → [{ key, message }]

/** Cause types that need explaining in a dropdown. */
const TYPE_LABEL = {
  virtual: 'virtual (fired by EMIT from an effect)',
  logic: 'logic (an on / off input: GPIO pin …)',
  value: 'value (a number: temperature …)',
  event: 'event (text that arrives: syslog, a file, the phone …)',
  logic_function: 'logic function (AND / OR / XOR / sequence / retrigger over other causes)',
};

const TABS = [
  ['engine', 'Engine', 'plugins.ini'], // its own tab: the engine is not a plugin (owner 2026-12-04)
  ['plugins', 'Plugins', 'plugins.ini'],
  ['causes', 'Causes', 'mappings.ini'],
  ['effects', 'Effect lists', 'mappings.ini'],
  ['timemasks', 'Time masks', 'mappings.ini'],
  ['ivr', 'IVR menus', 'mappings.ini'],
];

// ------------------------------------------------------------------ model helpers
const secs = (file) => data.files[file].sections;
const get = (sec, key) => sec.entries.find((e) => e.key === key)?.value;
function set(sec, key, value) {
  const e = sec.entries.find((x) => x.key === key);
  if (e) e.value = value;
  else sec.entries.push({ key, value });
  touch();
}
function del(sec, key) {
  sec.entries = sec.entries.filter((e) => e.key !== key);
  touch();
}
function touch() {
  dirty = true;
  $('dirty').textContent = 'unsaved changes';
  $('dirty').classList.add('down');
}
const restOf = (name) => name.slice(name.indexOf('.') + 1);

/** A logic line's when → the test it stands for (decisions.md 2026-11-24). */
const LINE_ALIASES = {
  rises: { test: 'active', level: false, help: 'fires when the input goes high and stays high for `for` seconds' },
  falls: { test: 'inactive', level: false, help: 'fires when the input goes low and stays low for `for` seconds' },
  high: { test: 'active', level: true, help: 'fires once the input has been high for `for` seconds (also after a start-up, and again when its cause is switched back on)' },
  low: { test: 'inactive', level: true, help: 'fires once the input has been low for `for` seconds (also after a start-up, and again when its cause is switched back on)' },
};

// ------------------------------------------------------------------ names for dropdowns
function names() {
  const m = secs('mappings.ini');
  const causes = new Set(data.known.causes);
  for (const s of m) {
    if (!s.name.startsWith('cause.')) continue;
    causes.add(restOf(s.name));
    for (const e of s.entries) if (/emitCause$|^emitOn|\.emit$/.test(e.key) && e.value) causes.add(e.value);
  }
  const lists = new Set(data.known.effectLists);
  for (const s of m) if (s.name.startsWith('effectlist.')) lists.add(restOf(s.name));
  const masks = new Set(data.known.timeMasks);
  for (const s of m) if (s.name.startsWith('timemask.')) masks.add(restOf(s.name));
  // Channels and inputs: what the running engine knows + what the edited plugins.ini declares.
  const channels = new Map(data.known.channels.map((c) => [c.name, c.kind]));
  const inputs = new Map((data.known.inputs ?? []).map((i) => [i.id, i.kind]));
  for (const s of secs('plugins.ini')) {
    const id = s.name.toLowerCase().startsWith('plugin.') ? s.name.slice(7).toLowerCase() : null;
    for (const e of s.entries) {
      const m = /^(ch|motor|pin|device|watch)\.([^.]+)\.(name|path)$/i.exec(e.key);
      if (!m) continue;
      const [, g, k] = m;
      if (g === 'ch' && e.value) channels.set(e.value, get(s, `ch.${k}.mode`) ?? 'pwm');
      else if (g === 'motor' && e.value) channels.set(e.value, 'motor');
      else if (g === 'pin' && e.value && id === 'gpio') inputs.set(`gpio.${e.value}`, 'logic');
      else if (g === 'device' && e.value && id === 'onewire') inputs.set(`onewire.${e.value}`, 'value');
      else if (g === 'watch' && id === 'file') { // the kind follows the format (json: its own kind) — manifests.js watchKind
        const fmt = get(s, `watch.${k}.format`) ?? 'text';
        inputs.set(`file.${k}`, fmt === 'json' ? get(s, `watch.${k}.kind`) ?? 'event' : fmt === 'number' ? 'value' : 'event');
      }
    }
  }
  return { causes: [...causes].sort(), lists: [...lists].sort(), masks: [...masks], channels, inputs };
}

function datalists(n) {
  const wrap = el('div');
  wrap.hidden = true;
  const sections = secs('mappings.ini').filter((x) => x.name.startsWith('cause.')).map((x) => restOf(x.name));
  for (const [id, vals] of [['dl-cause', n.causes], ['dl-effectList', ['null', ...n.lists]], ['dl-timeMask', n.masks], ['dl-channel', [...n.channels.keys(), ...([...n.channels.values()].includes('phone') ? ['caller'] : [])]], // caller: the phone whose call started it
    ['dl-section', sections], ['dl-sound', data.known.sounds ?? []]]) {
    const dl = el('datalist');
    dl.id = id;
    for (const v of vals) {
      const o = el('option');
      o.value = v;
      dl.append(o);
    }
    wrap.append(dl);
  }
  return wrap;
}

// ------------------------------------------------------------------ one field
/** A labelled input for `key` of `sec`, from its schema descriptor. */
function field(file, sec, key, desc, label = desc.label ?? key) {
  if (desc.ui === 'mixer') return mixerBox(file, sec, key); // a sound row's mixer: sliders and a list
  const wrap = el('label', 'fld');
  wrap.dataset.key = key;
  const name = el('span', 'fld-name', label);
  if (desc.required) name.append(el('span', 'req', ' *'));
  wrap.append(name);
  const cur = get(sec, key);

  if (desc.secret) {
    wrap.append(el('span', 'muted', 'set in the secrets file (not shown here)'));
    return wrap;
  }
  let input;
  const def = desc.default === undefined || desc.default === '' ? ''
    : desc.hex ? `0x${Number(desc.default).toString(16)}` : String(desc.default);
  if (desc.type === 'bool') {
    // invert: the box says the opposite of the key (an effect list's idempotent = "restart while active")
    const on = (cur ?? String(desc.default ?? false)) === 'true';
    input = el('input');
    input.type = 'checkbox';
    input.checked = desc.invert ? !on : on;
    input.addEventListener('change', () => set(sec, key, input.checked !== Boolean(desc.invert) ? 'true' : 'false'));
  } else if (desc.type === 'enum') {
    input = el('select');
    if (cur === undefined && !desc.required) input.append(new Option(`(default: ${def || 'none'})`, ''));
    for (const v of desc.values) input.append(new Option(v, v));
    input.value = cur ?? '';
    input.addEventListener('change', () => (input.value === '' ? del(sec, key) : set(sec, key, input.value)));
  } else if (desc.ui === 'script' || desc.ui === 'terminate') {
    input = el('textarea', 'code');
    input.rows = desc.ui === 'script' ? 3 : 1;
    input.value = cur ?? '';
    input.spellcheck = false;
    input.addEventListener('input', () => set(sec, key, input.value.replace(/\s*\n\s*/g, ' ')));
  } else if (desc.ref === 'timeMask') {
    input = el('select');
    const masks = names().masks;
    if (cur && !masks.includes(cur)) input.append(new Option(`${cur} (unknown)`, cur));
    for (const m of masks) input.append(new Option(m === '*' ? '* (always)' : m, m));
    input.value = cur ?? '*';
    input.addEventListener('change', () => (input.value === '*' && cur === undefined ? del(sec, key) : set(sec, key, input.value)));
  } else if (desc.ref === 'eventField') {
    // the fields the rule's input has (pop3.inbox: subject, from, …; syslog.messages: address, …)
    const inp = (data.known.inputs ?? []).find((i) => i.id === get(sec, 'input'));
    const opts = inp?.fields ?? ['value'];
    input = el('select');
    if (cur && !opts.includes(cur)) input.append(new Option(`${cur} (not a field of ${get(sec, 'input') ?? 'the input'})`, cur));
    for (const o of opts) input.append(new Option(o === 'value' ? 'value (the main text)' : o, o));
    input.value = cur ?? 'value';
    input.addEventListener('change', () => (input.value === 'value' && cur === undefined ? del(sec, key) : set(sec, key, input.value)));
  } else if (desc.ref === 'phone') {
    // a sip_phone section: the phone (channel) whose calls it handles, or every phone
    const sipSec = secs('plugins.ini').find((x) => x.name === 'plugin.sip');
    const trunks = sipSec ? [...new Set(sipSec.entries.map((e) => /^trunk\.([A-Za-z0-9_]+)\./.exec(e.key)?.[1]).filter(Boolean))] : [];
    const phones = [...[...names().channels].filter(([, kind]) => kind === 'phone').map(([n]) => n), ...trunks];
    input = el('select');
    if (cur && cur !== '*' && !phones.includes(cur)) input.append(new Option(`${cur} (unknown)`, cur));
    input.append(new Option('* (every phone)', '*'));
    for (const p of phones) input.append(new Option(p, p));
    input.value = cur ?? '*';
    input.addEventListener('change', () => (input.value === '*' && cur === undefined ? del(sec, key) : set(sec, key, input.value)));
  } else if (desc.ref === 'effectList' || (desc.ref === 'cause' && desc.existing)) {
    // A name that must already exist: a dropdown of every one, also once set (a datalist input only
    // offers the names that start like the current value — owner 2026-12-04).
    const isList = desc.ref === 'effectList';
    const opts = isList ? [...(desc.allowNull ? ['null'] : []), ...names().lists] : names().causes;
    input = el('select');
    if (!cur) input.append(new Option(desc.required ? `(choose ${isList ? 'an effect list' : 'a cause'})` : '(none)', ''));
    if (cur && !opts.includes(cur)) input.append(new Option(`${cur} (unknown)`, cur));
    for (const o of opts) input.append(new Option(o === 'null' ? 'null (nothing to do)' : o, o));
    input.value = cur ?? '';
    input.addEventListener('change', () => (input.value === '' && !desc.required ? del(sec, key) : set(sec, key, input.value)));
  } else if (desc.ref === 'input') {
    wrap.classList.add('wide');
    input = el('select');
    const want = get(sec, 'type'); // logic / value / event rule → that kind of input
    const ins = [...names().inputs].filter(([, kind]) => kind === want).sort((a, b) => a[0].localeCompare(b[0]));
    if (!cur) input.append(new Option('(choose an input)', ''));
    if (cur && !ins.some(([id]) => id === cur)) input.append(new Option(`${cur} (unknown)`, cur));
    for (const [id, kind] of ins) input.append(new Option(`${id} (${kind})`, id));
    input.value = cur ?? '';
    input.addEventListener('change', () => set(sec, key, input.value));
  } else if (desc.ref === 'channel') {
    input = el('select');
    const chans = names().channels;
    if (cur && !chans.has(cur)) input.append(new Option(`${cur} (unknown)`, cur));
    for (const [n, kind] of chans) input.append(new Option(`${n} (${kind})`, n));
    input.value = cur ?? '';
    input.addEventListener('change', () => set(sec, key, input.value));
  } else {
    input = el('input');
    input.type = desc.type === 'int' || desc.type === 'number' ? 'number' : 'text';
    if (input.type === 'number') {
      input.step = desc.type === 'int' ? '1' : 'any';
      if (desc.min !== undefined) input.min = desc.min;
      if (desc.max !== undefined) input.max = desc.max;
    }
    if (desc.ref) input.setAttribute('list', `dl-${desc.ref}`);
    input.value = cur ?? '';
    input.placeholder = desc.hint ?? (def ? `default: ${def}` : (desc.ref ? `${desc.ref} name` : ''));
    input.addEventListener('input', () => (input.value === '' && !desc.required && cur === undefined ? del(sec, key) : set(sec, key, input.value)));
  }
  input.classList.add('fld-input');
  wrap.append(input);
  if (cur !== undefined && !desc.required && desc.type !== 'bool' && file !== 'plugins.ini') {
    const clear = el('button', 'small', '×');
    clear.type = 'button';
    clear.title = `Remove ${key} (use the default)`;
    clear.addEventListener('click', (ev) => { ev.preventDefault(); del(sec, key); render(); });
    wrap.append(clear);
  }
  for (const e of errorsBySection.get(`${file}#${secs(file).indexOf(sec)}`) ?? []) {
    if (e.key === key) wrap.append(el('span', 'fld-err', e.message));
  }
  return wrap;
}

/**
 * Fields + groups + any keys the schema doesn't know (kept, editable as text).
 * alsoKnown: keys shown elsewhere on the same card (not "not in the schema" here).
 */
function fields(file, sec, schema, alsoKnown = []) {
  const box = el('div', 'fields');
  const known = new Set([...Object.keys(schema.fields ?? {}), ...alsoKnown]);
  // showWhen: { key: [values] } — a field only for some values of another (logic_function's function)
  const shown = (d) => !d.showWhen || Object.entries(d.showWhen).every(([key, vals]) => vals.includes(get(sec, key) ?? schema.fields[key]?.default));
  const drivers = new Set(Object.values(schema.fields ?? {}).flatMap((d) => Object.keys(d.showWhen ?? {})));
  for (const [k, d] of Object.entries(schema.fields ?? {})) {
    if (d.editor === false) continue; // set in the file only (e.g. [engine] simulate, owner 2026-12-04)
    if (!shown(d)) continue;
    if (d.onlyWhenSet && get(sec, k) === undefined) continue; // an older shorthand: shown only where used
    const fl = field(file, sec, k, d);
    if (drivers.has(k)) fl.querySelector('select')?.addEventListener('change', () => render());
    box.append(fl);
  }
  for (const [g, gs] of Object.entries(schema.groups ?? {})) {
    const gbox = el('div', 'group-box');
    // keyed groups: pin.<n>, ch.<n>, device.<id>, watch.<name> (a row per key, keys typed in)
    const keyed = gs.keyed ? new RegExp(gs.keyed.regex) : null;
    gbox.append(el('div', 'fld-name', gs.label ?? (keyed ? `${g} rows — ${gs.keyMessage ?? 'one per key'}` : `${g} (one row each)`)));
    if (gs.help) gbox.append(el('p', 'muted group-help', gs.help));
    const idx = keyed
      ? [...new Set(sec.entries.map((e) => new RegExp(`^${g}\\.([A-Za-z0-9_-]+)\\.`, 'i').exec(e.key)?.[1]).filter(Boolean))]
      : [...new Set(sec.entries.map((e) => new RegExp(`^${g}\\.(\\d+)\\.`).exec(e.key)?.[1]).filter(Boolean))].map(Number).sort((a, b) => a - b);
    const rowDrivers = new Set(Object.values(gs.fields).flatMap((d) => Object.keys(d.showWhen ?? {}))); // changing one redraws the row
    for (const n of idx) {
      const row = el('div', 'group-row');
      if (keyed) row.append(el('span', 'fld-name row-key', `${g} ${n}`));
      const role = get(sec, `${g}.${n}.role`) ?? gs.fields.role?.default;
      // A line (logic / value) or an event rule / where row: only the chosen test's own fields, plus its
      // description. A logic line's when may be rises / falls / high / low (the active / inactive tests).
      const tests = g === 'line' || g === 'rule' || g === 'where' ? data.schema.RULE_TESTS?.[get(sec, 'type')] : null;
      const testKey = g === 'line' ? 'when' : 'test';
      const picked = get(sec, `${g}.${n}.${testKey}`);
      const alias = g === 'line' && get(sec, 'type') === 'logic' ? LINE_ALIASES[picked] : null;
      const chosen = alias ? { ...tests?.find((t) => t.name === alias.test), help: alias.help } : tests?.find((t) => t.name === picked);
      const onNow = get(sec, `${g}.${n}.on`) ?? 'while';
      const level = g === 'line' && !chosen?.edge && (alias ? alias.level : onNow === 'while');
      const testOnly = new Set((tests ?? []).flatMap((t) => t.fields));
      if (gs.cron) { // a time-mask cron row: six labelled boxes, written back as one pattern
        row.append(cronRow(sec, `${g}.${n}.pattern`));
        const rm = el('button', 'small stop-small', 'Remove');
        rm.type = 'button';
        rm.addEventListener('click', () => { sec.entries = sec.entries.filter((e) => !e.key.startsWith(`${g}.${n}.`)); touch(); render(); });
        row.append(rm);
        gbox.append(row);
        continue;
      }
      for (const [k, d] of Object.entries(gs.fields)) {
        if (d.showFor && !d.showFor.includes(role)) continue; // not used by this row's role
        // showWhen: { otherField: [values] } — only for those values of another field of the row (a file watch's field / kind: json only)
        if (d.showWhen && !Object.entries(d.showWhen).every(([o, vals]) => vals.includes(get(sec, `${g}.${n}.${o}`) ?? gs.fields[o]?.default))) continue;
        if (testOnly.has(k) && !(chosen?.fields ?? []).includes(k)) continue; // another test's field
        if (g === 'line' && k === 'on' && (alias || chosen?.edge)) continue; // rises / falls / high / low and edges say when
        if (g === 'line' && k === 'repeatSec' && !level) continue; // only a level line repeats
        const fl = field(file, sec, `${g}.${n}.${k}`, d, k);
        if (k === 'role' || rowDrivers.has(k) || (tests && (k === testKey || k === 'on'))) fl.querySelector('select')?.addEventListener('change', () => render());
        row.append(fl);
        if (tests && k === testKey && chosen?.help) row.append(el('p', 'muted group-help row-help', chosen.help));
        // an event line's cause: the lines naming the same one are ANDed (decisions.md 2026-12-04) — say so on each
        if (g === 'line' && k === 'emit' && get(sec, 'type') === 'event') fl.querySelector('input, select')?.addEventListener('change', () => render());
      }
      const emitNow = g === 'line' && get(sec, 'type') === 'event' ? get(sec, `line.${n}.emit`) : '';
      const partners = emitNow ? idx.filter((m) => m !== n && get(sec, `line.${m}.emit`) === emitNow) : [];
      if (partners.length) {
        row.append(el('p', 'muted group-help row-help', `AND with line${partners.length > 1 ? 's' : ''} ${partners.join(', ')}: ${emitNow} fires only when all ${partners.length + 1} pass.`));
      }
      if (tests) row.append(helpButton(g === 'where' ? 'where row' : 'line', () => testHelp(sec, g, n, testKey)));
      if (file === 'plugins.ini' && sec.name === 'plugin.sip' && g === 'phone') row.append(passwordBox({ aor: get(sec, `phone.${n}.aor`) }));
      if (file === 'plugins.ini' && sec.name === 'plugin.sip' && g === 'trunk') row.append(passwordBox({ trunk: n }));
      const rm = el('button', 'small stop-small', 'Remove');
      rm.type = 'button';
      rm.addEventListener('click', () => { sec.entries = sec.entries.filter((e) => !e.key.startsWith(`${g}.${n}.`)); touch(); render(); });
      row.append(rm);
      gbox.append(row);
    }
    const add = el('button', 'small', gs.addLabel ?? `+ ${g} row`);
    add.type = 'button';
    let newKey = null;
    if (keyed) {
      // A keyed row needs its name first: a labelled box beside the button, which stays greyed
      // until the name is valid (2026-11-19: an empty box looked like a hint, and the button errored).
      const line = el('div', 'add-row');
      line.append(el('span', 'fld-name', `New ${g}:`));
      newKey = el('input', 'fld-input key-input');
      newKey.placeholder = gs.keyMessage ?? 'key';
      const why = el('span', 'fld-err add-why');
      const check = () => {
        const k = newKey.value.trim();
        const bad = !k ? '' : idx.includes(k) ? `${g} ${k} already has a row` : !keyed.test(k) ? `not a valid name: ${gs.keyMessage ?? ''}` : '';
        why.textContent = bad;
        add.disabled = !k || Boolean(bad);
        add.textContent = k && !bad ? `+ Add ${g} ${k}` : `+ Add ${g} (type its name first)`;
      };
      newKey.addEventListener('input', check);
      newKey.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !add.disabled) { e.preventDefault(); add.click(); } });
      line.append(newKey, add, why);
      gbox.append(line);
      check();
    }
    add.addEventListener('click', () => {
      if (keyed) {
        const k = newKey.value.trim();
        if (!k || idx.includes(k) || !keyed.test(k)) return newKey.focus();
      }
      const n = keyed ? newKey.value.trim() : (idx.length ? Math.max(...idx) + 1 : 0);
      for (const [k, d] of Object.entries(gs.fields)) if (d.required) sec.entries.push({ key: `${g}.${n}.${k}`, value: gs.cron ? '* * * * * *' : '' });
      if (!Object.values(gs.fields).some((d) => d.required)) sec.entries.push({ key: `${g}.${n}.${Object.keys(gs.fields)[0]}`, value: '' });
      touch();
      render();
    });
    if (!keyed) gbox.append(add);
    box.append(gbox);
    for (const k of Object.keys(gs.fields)) known.add(`${g}.*.${k}`);
  }
  const isKnown = (k) => known.has(k) || [...known].some((p) => p.includes('*') && new RegExp(`^${p.replace(/\./g, '\\.').replace('*', '[A-Za-z0-9_-]+')}$`, 'i').test(k));
  for (const e of sec.entries) {
    if (isKnown(e.key)) continue;
    box.append(field(file, sec, e.key, { type: 'string' }, `${e.key} (not in the schema)`));
  }
  return box;
}

/** A time-mask cron row as six labelled boxes (sec min hour day-of-month month weekday) → one pattern. */
const CRON_PARTS = [['Second', '0–59'], ['Minute', '0–59'], ['Hour', '0–23'], ['Day of month', '1–31'], ['Month', '1–12'], ['Weekday', '0 Sun – 6 Sat']];
function cronRow(sec, key) {
  const wrap = el('div', 'cron-row');
  const parts = (get(sec, key) ?? '').trim().split(/\s+/);
  const boxes = CRON_PARTS.map(([label, range], i) => {
    const f = el('label', 'fld cron-part');
    f.append(el('span', 'fld-name', label));
    const input = el('input', 'fld-input');
    input.value = parts.length === 6 ? parts[i] : '*';
    input.placeholder = range;
    input.title = `${label}: * = any, or ${range}; a-b range, a,b list, */n every n`;
    input.addEventListener('input', () => set(sec, key, boxes.map((b) => b.value.trim().replace(/\s+/g, '') || '*').join(' ')));
    f.append(input);
    wrap.append(f);
    return input;
  });
  return wrap;
}

// ------------------------------------------------------------------ cards
/** extras: shown in the header beside the name, so they stay visible while the card is folded. */
function card(file, title, sections, body, { onRename, onDelete, onDuplicate, extras = [], search = '' } = {}) {
  const c = el('section', 'card cfg-card');
  c.dataset.file = file;
  c.dataset.text = title.toLowerCase(); // also the key theme.js remembers the fold under: keep it the title
  c.dataset.search = `${title} ${search}`.toLowerCase();
  c.dataset.idx = sections.map((s) => secs(file).indexOf(s)).join(' ');
  const head = el('div', 'cfg-head');
  if (onRename) {
    const name = el('input', 'cfg-name');
    name.value = title;
    name.addEventListener('change', () => { onRename(name.value.trim()); touch(); render(); });
    head.append(name);
  } else head.append(el('h3', 'cfg-title', title));
  head.append(...extras);
  if (onDuplicate) {
    const b = el('button', 'small', 'Duplicate');
    b.type = 'button';
    b.addEventListener('click', () => { onDuplicate(); touch(); render(); });
    head.append(b);
  }
  if (onDelete) {
    const b = el('button', 'small stop-small', 'Delete');
    b.type = 'button';
    b.addEventListener('click', () => { if (confirm(`Delete ${title}?`)) { onDelete(); touch(); render(); } });
    head.append(b);
  }
  c.append(head, body);
  for (const s of sections) {
    for (const e of errorsBySection.get(`${file}#${secs(file).indexOf(s)}`) ?? []) {
      if (!e.key) c.append(el('p', 'fld-err', e.message));
    }
  }
  return c;
}

// ------------------------------------------------------------------ mixer editor (decisions.md 2026-12-04)
// A sound row's mixer stays one "control=value; control=value" line in the file; the editor shows it as a
// volume slider per output the card has, then any other control the card reports, picked from a list.
const MIXERS = {}; // card → 'loading' | { controls } | { error } (read once per page load)
const ADDING = new Set(); // mixer boxes with a new, not yet chosen setting (an empty one is never saved)

/** "a=1; b=on" → [['a', '1'], ['b', 'on']] (src/effects/mixer.js parseMixer). */
const parseMixer = (text) => String(text ?? '').split(';').map((x) => x.trim()).filter(Boolean).map((x) => {
  const i = x.lastIndexOf('=');
  return i > 0 ? [x.slice(0, i).trim(), x.slice(i + 1).trim()] : [x, ''];
});
const dbAt = (c, raw) => (c.dbMin === null ? null : c.dbMin + (Number(raw) - c.min) * c.dbStep);
const dbText = (db) => (db === null ? '' : `${db > 0 ? '+' : ''}${Math.round(db * 10) / 10} dB`);
/** The level as words: off at a control's muting bottom, else its dB. */
const levelText = (c, raw) => (c.mute && Number(raw) === c.min ? 'off' : dbText(dbAt(c, raw)));

function mixerBox(file, sec, key) {
  const wrap = el('div', 'fld mixer-box'); // spans the row (app.css); its own heads, no field label
  wrap.dataset.key = key;
  const prefix = key.slice(0, -'mixer'.length); // sound.<name>.
  const card = get(sec, `${prefix}card`) || /CARD=([A-Za-z0-9_-]+)/.exec(get(sec, `${prefix}device`) ?? '')?.[1];
  const pairs = parseMixer(get(sec, key));
  const save = () => set(sec, key, pairs.filter(([c, v]) => c && v !== '').map(([c, v]) => `${c}=${v}`).join('; '));
  const setPair = (control, value) => {
    const p = pairs.find((x) => x[0] === control);
    if (p) p[1] = String(value);
    else pairs.push([control, String(value)]);
    save();
  };

  // The whole line as text: always there (folded), and the only editor when the card can't be read.
  const textBox = () => {
    const det = el('details', 'sub-details');
    det.append(el('summary', null, 'Edit as text'));
    // a wrapping box, as tall as the line needs: the whole setting stays readable (one line in the file)
    const t = el('textarea', 'fld-input mixer-text');
    t.value = get(sec, key) ?? '';
    t.placeholder = 'control=value; control=value';
    t.spellcheck = false;
    t.rows = Math.max(1, Math.ceil(t.value.length / 110));
    t.addEventListener('change', () => { set(sec, key, t.value.replace(/\s*\n\s*/g, ' ').trim()); render(); });
    det.append(t);
    return det;
  };
  const errs = () => (errorsBySection.get(`${file}#${secs(file).indexOf(sec)}`) ?? []).filter((e) => e.key === key).map((e) => el('span', 'fld-err', e.message));

  if (!card) {
    wrap.append(el('p', 'muted', 'Set the card (or a device with CARD=…) to choose settings from a list.'), textBox(), ...errs());
    return wrap;
  }
  if (!MIXERS[card]) {
    MIXERS[card] = 'loading';
    api(`/api/admin/mixer?card=${encodeURIComponent(card)}`).then((r) => r.json())
      .then((j) => { MIXERS[card] = j; }, (e) => { MIXERS[card] = { error: e.message }; })
      .then(() => render());
  }
  const info = MIXERS[card];
  if (info === 'loading' || info.error) {
    wrap.append(el('p', 'muted', info === 'loading' ? `Reading the controls of ${card}…` : `${info.error} — edit the settings as text.`), textBox(), ...errs());
    return wrap;
  }
  const byName = new Map(info.controls.map((c) => [c.name, c]));

  // Volume per output (every output plays the same sound; 0 = that output silent)
  const outs = info.controls.filter((c) => c.output);
  const vol = el('div', 'mixer-outputs');
  vol.append(el('span', 'mixer-head', 'Volume'));
  if (!outs.length) {
    const r = el('span', 'mixer-out');
    const s = el('input');
    s.type = 'range';
    s.disabled = true;
    s.value = '100';
    r.append(s, el('span', 'muted', '100% — no volume control here: the display or amplifier sets it'));
    vol.append(r);
  }
  for (const c of outs) {
    const r = el('span', 'mixer-out');
    const set0 = pairs.find((x) => x[0] === c.name)?.[1];
    const cur = Number(set0 ?? c.values[0] ?? c.min);
    const s = el('input');
    s.type = 'range';
    [s.min, s.max, s.step, s.value] = [c.min, c.max, 1, cur];
    const read = el('span', 'mixer-read');
    const show = (v) => {
      const pct = Math.round(((v - c.min) / (c.max - c.min)) * 100);
      read.textContent = `${pct}%${levelText(c, v) ? ` · ${levelText(c, v)}` : ''}${set0 === undefined && v === cur ? ' (not set: the card\'s level now)' : ''}`;
    };
    show(cur);
    s.addEventListener('input', () => { show(Number(s.value)); setPair(c.name, s.value); });
    r.append(el('span', 'mixer-label', c.output), s, read);
    vol.append(r);
  }
  wrap.append(vol);

  // Every other setting: pick a control the card reports (outputs first; input controls only if already set)
  const more = el('div', 'mixer-more');
  more.append(el('span', 'mixer-head', 'Mixer'));
  const order = { out: 0, other: 1, in: 2 };
  const choices = info.controls.filter((c) => !c.output).sort((a, b) => order[a.direction] - order[b.direction] || a.name.localeCompare(b.name));
  const addKey = `${secs(file).indexOf(sec)}|${key}`;
  if (ADDING.has(addKey)) pairs.push(['', '']); // the new one, until a setting is chosen
  pairs.forEach((p, i) => {
    if (byName.get(p[0])?.output) return; // shown as a slider above
    const c = byName.get(p[0]);
    const r = el('span', 'mixer-chip');
    const pick = el('select', 'fld-input');
    if (!p[0]) pick.append(new Option('(choose a setting)', ''));
    if (p[0] && !c) pick.append(new Option(`${p[0]} (not on this card)`, p[0]));
    let group = null;
    for (const o of choices) {
      if (o.direction === 'in' && o.name !== p[0]) continue;
      if (o.direction !== group) {
        group = o.direction;
        pick.append(Object.assign(document.createElement('optgroup'), { label: { out: 'Output', other: 'Other', in: 'Input' }[group] }));
      }
      pick.lastElementChild.append(new Option(o.name, o.name));
    }
    pick.value = p[0];
    pick.addEventListener('change', () => {
      const n = byName.get(pick.value);
      pairs[i] = [pick.value, n ? n.values[0] ?? '' : '']; // starts at the card's value now
      ADDING.delete(addKey);
      save();
      render();
    });
    r.append(pick, mixerValue(c, p, save));
    const rm = el('button', 'small stop-small', '×');
    rm.type = 'button';
    rm.title = `Remove ${p[0] || 'this setting'}`;
    rm.addEventListener('click', () => { if (!p[0]) ADDING.delete(addKey); pairs.splice(i, 1); save(); render(); });
    r.append(rm);
    more.append(r);
  });
  const add = el('button', 'small', '+ Add');
  add.title = 'Add another setting the card reports';
  add.type = 'button';
  add.addEventListener('click', () => { ADDING.add(addKey); render(); });
  more.append(add);
  wrap.append(more, textBox(), ...errs());
  return wrap;
}

/** The value box for one control, by the type the card reports. */
function mixerValue(c, p, save) {
  const change = (v) => { p[1] = String(v); save(); };
  if (!c) { // not on this card: as written
    const t = el('input', 'fld-input');
    t.value = p[1];
    t.addEventListener('input', () => change(t.value.trim()));
    return t;
  }
  if (c.type === 'BOOLEAN') {
    const s = el('select', 'fld-input');
    for (const v of ['on', 'off']) s.append(new Option(v, v));
    s.value = /^(on|1|yes|true)$/i.test(p[1]) ? 'on' : 'off';
    s.addEventListener('change', () => change(s.value));
    return s;
  }
  if (c.type === 'ENUMERATED') { // stored as the item's number: some names hold ';' (the line's separator)
    const s = el('select', 'fld-input');
    c.items.forEach((it, i) => s.append(new Option(it, String(i))));
    s.value = /^\d+$/.test(p[1]) ? p[1] : String(Math.max(0, c.items.indexOf(p[1])));
    s.addEventListener('change', () => change(s.value));
    return s;
  }
  const box = el('span', 'mixer-int');
  const n = el('input', 'fld-input');
  n.type = 'number';
  if (c.min !== null) [n.min, n.max] = [c.min, c.max];
  n.value = p[1];
  const hint = el('span', 'muted');
  const show = () => { hint.textContent = `${c.min ?? ''}–${c.max ?? ''}${n.value !== '' && levelText(c, n.value) ? ` · ${levelText(c, n.value)}` : ''}`; };
  show();
  n.addEventListener('input', () => { show(); change(n.value); });
  box.append(n, hint);
  return box;
}

// ------------------------------------------------------------------ help popups (decisions.md 2026-12-04)
// Each schema field may carry `help` (and a plugin / section its own `help`); the popup lists them.

/** A scrolling popup with a title and the given nodes. */
function openHelp(title, nodes) {
  const dlg = el('dialog', 'helper help-pop');
  const close = el('button', 'small', 'Close');
  close.type = 'button';
  close.addEventListener('click', () => dlg.close());
  const head = el('div', 'help-pop-head');
  head.append(el('h3', null, title), close);
  const body = el('div', 'help-pop-body');
  body.append(...nodes);
  dlg.append(head, body);
  dlg.addEventListener('close', () => dlg.remove());
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); }); // a click outside closes it
  document.body.append(dlg);
  dlg.showModal();
}

function helpButton(title, build) {
  const b = el('button', 'small help-btn', 'Help');
  b.type = 'button';
  b.title = `What the ${title} settings do`;
  b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openHelp(`Help: ${title}`, build()); });
  return b;
}

/** A checkbox in a card's header (a plugin's enabled, a cause's active). */
function headToggle(sec, key, desc, label, onChange) {
  const lab = el('label', 'head-toggle');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = (get(sec, key) ?? String(desc?.default ?? false)) === 'true';
  box.addEventListener('change', () => { set(sec, key, box.checked ? 'true' : 'false'); onChange?.(); });
  lab.append(box, el('span', null, label));
  if (desc?.help) lab.title = desc.help;
  return lab;
}

/** "one of …; default …" for a field. */
function describe(d) {
  const out = [];
  if (d.type === 'enum') out.push(`one of: ${d.values.join(', ')}`);
  if (d.secret) out.push('kept in the secrets file');
  else if (d.required) out.push('required');
  const def = d.type === 'bool' && d.invert ? !d.default : d.default; // as the box shows it
  if (d.type === 'bool' && def !== undefined) out.push(`default: ${def ? 'ticked' : 'unticked'}`);
  else if (def !== undefined && def !== '' && !(Array.isArray(def) && !def.length)) {
    out.push(`default: ${d.hex ? `0x${Number(def).toString(16)}` : Array.isArray(def) ? def.join(', ') : def}`);
  }
  return out.join(' · ');
}

/** rows [[name, text, note?]] → a two-column table. */
function helpTable(rows) {
  const t = el('table', 'help-table');
  for (const [k, text, note] of rows) {
    const tr = el('tr');
    const td = el('td');
    td.append(el('div', null, text || '(no description)'));
    if (note) td.append(el('div', 'muted help-note', note));
    tr.append(el('td', 'code-cell', k), td);
    t.append(tr);
  }
  return t;
}

/** A schema's fields (and its groups' fields) as help tables; skip = field / group names left out. */
function schemaHelp(schema, skip = []) {
  const nodes = [];
  const rows = Object.entries(schema.fields ?? {}).filter(([k, d]) => d.editor !== false && !skip.includes(k))
    .map(([k, d]) => [d.label ? `${d.label} (${k})` : k, d.help, describe(d)]);
  if (rows.length) nodes.push(helpTable(rows));
  for (const [g, gs] of Object.entries(schema.groups ?? {})) {
    if (skip.includes(g)) continue;
    nodes.push(el('h4', null, gs.label ?? `${g} rows`));
    if (gs.help) nodes.push(el('p', null, gs.help));
    nodes.push(helpTable(Object.entries(gs.fields ?? {}).map(([k, d]) => [`${g}.<n>.${k}`, d.help, describe(d)])));
  }
  return nodes;
}

/** A line / where row's Help: the chosen test, the row's own keys, then every test. */
function testHelp(sec, g, n, testKey) {
  const type = get(sec, 'type');
  const tests = data.schema.RULE_TESTS?.[type] ?? [];
  const picked = get(sec, `${g}.${n}.${testKey}`);
  const alias = g === 'line' && type === 'logic' ? LINE_ALIASES[picked] : null;
  const t = tests.find((x) => x.name === (alias ? alias.test : picked));
  const nodes = [el('p', null, g === 'where'
    ? 'A where row is a filter: an event is only looked at when it passes every where row.'
    : type === 'event'
      ? 'A line is one test on the event, and the cause it fires. Lines that name the same cause must all pass for it to fire (AND); '
        + 'lines naming different causes fire on their own. For "but not …", use a line with notPattern.'
      : 'A line is one test on the input, and the cause it fires when the test passes.')];
  if (picked) {
    nodes.push(el('h4', null, `This row: ${testKey} = ${picked}`), el('p', null, (alias ? alias.help : t?.help) || '(no description)'));
    const own = (t?.fields ?? []).map((k) => [k, t.fieldHelp?.[k]]);
    if (own.length) nodes.push(helpTable(own));
  }
  const keys = g === 'where' ? ['field', 'test'] : type === 'event' ? ['field', 'when', 'emit'] : ['when', 'on', 'for', 'emit', 'repeatSec'];
  nodes.push(el('h4', null, g === 'where' ? 'Every where row' : 'Every line'), helpTable(keys.map((k) => [k, data.schema.LINE_HELP?.[k]])));
  const all = g === 'line' && type === 'logic'
    ? [...Object.entries(LINE_ALIASES).map(([k, a]) => [k, a.help]), ...tests.filter((x) => x.name !== 'active' && x.name !== 'inactive').map((x) => [x.name, x.help])]
    : tests.map((x) => [x.name, x.help]);
  nodes.push(el('h4', null, `The tests (${testKey})`), helpTable(all));
  return nodes;
}

/** Insert new sections after the last section matching `test` (or at the end). */
function insertAfterLast(file, test, newSecs) {
  const list = secs(file);
  let at = -1;
  list.forEach((s, i) => { if (test(s)) at = i; });
  list.splice(at < 0 ? list.length : at + 1, 0, ...newSecs);
}
const newSec = (name, entries = []) => ({ ref: null, name, entries });
const copy = (s, name) => ({ ref: null, name, entries: s.entries.map((e) => ({ ...e })) });
function uniqueName(base, taken) {
  let n = base;
  for (let i = 2; taken.has(n); i++) n = `${base}${i}`;
  return n;
}

// ------------------------------------------------------------------ what starts what (decisions.md 2026-12-04)
// No Mappings tab: each cause name shows the effect lists it starts beside the emit that fires it (and in
// the folded header). The file keeps its [mapping.*] sections; these helpers write them.
const EMIT_KEY = /(^|\.)emit$|emitCause$|^emitOn[A-Z]\w*$|noMatchCause$/;
const mappingSecs = () => secs('mappings.ini').filter((s) => s.name.startsWith('mapping.'));
const startsOf = (cause) => mappingSecs().filter((m) => get(m, 'cause') === cause);

/** The cause names a cause section fires: its emit keys, or its own name (virtual; emitCause left empty). */
function emitNames(s) {
  const type = get(s, 'type') ?? '';
  const out = [];
  const own = restOf(s.name);
  if (type === 'virtual') out.push(own);
  else if (data.schema.CAUSE_TYPES[type]?.fields?.emitCause && !get(s, 'emitCause')) out.push(own);
  for (const e of s.entries) if (EMIT_KEY.test(e.key) && e.value && !out.includes(e.value)) out.push(e.value);
  return out;
}

/** The cause sections that fire `cause` (several may). */
const firedBy = (cause) => secs('mappings.ini').filter((s) => s.name.startsWith('cause.') && emitNames(s).includes(cause));

/** Point every mapping of `from` at `to` (an emit renamed) — only if nothing else still fires `from`. */
function renameStarts(from, to) {
  if (!from || !to || from === to || firedBy(from).length) return;
  for (const m of startsOf(from)) set(m, 'cause', to);
}

/** cause → list: add a [mapping.*] section (after the others). */
function addStart(cause, list) {
  const taken = new Set(secs('mappings.ini').map((x) => restOf(x.name)));
  const base = cause.replace(/[^A-Za-z0-9]+(.)?/g, (_, c) => (c ? c.toUpperCase() : '')) || 'mapping';
  insertAfterLast('mappings.ini', (x) => x.name.startsWith('mapping.'),
    [newSec(`mapping.${uniqueName(base, taken)}`, [{ key: 'cause', value: cause }, { key: 'effectList', value: list }])]);
  touch();
}

const listLabel = (l) => (l === 'null' ? 'nothing (on purpose)' : l);

/** The effect lists `cause` starts, each removable, and a dropdown to add one. compact: header text only. */
function startsBox(cause, { compact = false } = {}) {
  const box = el('span', compact ? 'starts starts-compact' : 'starts');
  if (!cause) return box;
  const maps = startsOf(cause);
  if (compact) {
    box.append(el('span', 'starts-cause', cause), el('span', 'starts-arrow', ' → '),
      maps.length ? el('span', 'starts-lists', maps.map((m) => listLabel(get(m, 'effectList'))).join(', ')) : el('span', 'muted', 'nothing'));
    return box;
  }
  box.append(el('span', 'fld-name', 'starts'));
  for (const m of maps) {
    const chip = el('span', 'start-chip', listLabel(get(m, 'effectList')));
    const x = el('button', 'chip-x', '×');
    x.type = 'button';
    x.title = `${cause} no longer starts ${get(m, 'effectList')}`;
    x.addEventListener('click', () => { secs('mappings.ini').splice(secs('mappings.ini').indexOf(m), 1); touch(); render(); });
    chip.append(x);
    box.append(chip);
  }
  const have = new Set(maps.map((m) => get(m, 'effectList')));
  const sel = el('select', 'start-add');
  sel.append(new Option(maps.length ? '+ another…' : '+ effect list…', ''));
  for (const l of names().lists) if (!have.has(l)) sel.append(new Option(l, l));
  if (!have.has('null')) sel.append(new Option('nothing (on purpose: not "unmapped")', 'null'));
  sel.addEventListener('change', () => { if (sel.value) { addStart(cause, sel.value); render(); } });
  box.append(sel);
  const others = firedBy(cause).length > 1 ? firedBy(cause).map((x) => restOf(x.name)) : [];
  if (others.length) box.append(el('span', 'muted starts-note', `also fired by ${others.join(', ')}: this is for the name, so it applies to all`));
  for (const m of maps) {
    for (const e of errorsBySection.get(`mappings.ini#${secs('mappings.ini').indexOf(m)}`) ?? []) if (e.key) box.append(el('span', 'fld-err', e.message));
  }
  return box;
}

// ------------------------------------------------------------------ discovery (engine v2 item 3)
const discovered = {}; // plugin id → last /api/admin/discover result (kept across re-renders)

/** Discover button + what was found, each with Add (a keyed row, or the section's own fields). */
function discoverBox(p, sec) {
  const box = el('div', 'discover');
  const btn = el('button', 'small', discovered[p.id] ? 'Discover again' : 'Discover');
  btn.type = 'button';
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = 'Looking…';
    try {
      const r = await api(`/api/admin/discover?plugin=${encodeURIComponent(p.id)}`);
      discovered[p.id] = await r.json();
    } catch (e) {
      discovered[p.id] = { found: [], notes: [`failed: ${e.message}`] };
    }
    render();
  });
  box.append(btn);
  const r = discovered[p.id];
  if (!r) return box;
  for (const n of r.notes ?? []) box.append(el('p', 'muted', n));
  if (!r.found?.length) return box;
  const t = el('table', 'discover-table');
  const head = el('tr');
  for (const h of [p.id === 'gpio' ? 'Pin' : 'Found', 'Details', 'Status', '']) head.append(el('th', null, h));
  t.append(head);
  for (const x of r.found) {
    const tr = el('tr');
    tr.append(el('td', null, x.label), el('td', null, x.detail ?? ''));
    // configuredAs: the plugin may say (a sound row's name); else a keyed row's name field
    const configuredAs = x.configured ? x.configuredAs ?? (p.discoverRow ? get(sec, `${p.discoverRow}.${x.key}.name`) : null) : null;
    const status = x.configured ? `configured${configuredAs ? ` as ${configuredAs}` : ''}`
      : x.inUse ? `in use: ${x.inUse}` : x.reserved ? 'reserved' : x.hwPwm ? 'hardware PWM (left alone)' : 'free';
    tr.append(el('td', x.configured ? 'yes' : x.inUse || x.reserved || x.hwPwm ? 'no' : null, status));
    const act = el('td');
    if (x.suggest && !x.configured) {
      const add = el('button', 'small', p.discoverRow ? 'Add' : 'Use');
      add.type = 'button';
      add.addEventListener('click', () => {
        // rowKey: the new row's name when it is not the found item's key (a sound row is named for its channel)
        for (const [k, v] of Object.entries(x.suggest)) set(sec, p.discoverRow ? `${p.discoverRow}.${x.rowKey ?? x.key}.${k}` : k, String(v));
        x.configured = true;
        render();
      });
      act.append(add);
    }
    tr.append(act);
    t.append(tr);
  }
  const wrap = el('div', 'scroll');
  wrap.append(t);
  box.append(wrap);
  return box;
}

// ------------------------------------------------------------------ provides / used by (item 4)
/** Resources a plugin's settings declare (as edited now), mirroring the manifests' provides(). */
const FIXED_RESOURCES = {
  system: [['input', 'socTemp', 'value']],
  syslog: [['input', 'messages', 'event']],
};
function providedBy(id, sec) {
  const out = (FIXED_RESOURCES[id] ?? []).map(([type, name, kind]) => ({ type, name, kind }));
  const rows = new Map(); // "group.key" → { field: value }
  for (const e of sec.entries) {
    const m = /^([a-z]+)\.([A-Za-z0-9_-]+)\.([A-Za-z]+)$/i.exec(e.key);
    if (m) rows.set(`${m[1]}.${m[2]}`, { ...(rows.get(`${m[1]}.${m[2]}`) ?? {}), [m[3]]: e.value });
  }
  for (const [gk, r] of rows) {
    const [g, key] = gk.split('.');
    if (id === 'gpio' && g === 'pin' && r.name) {
      const role = r.role ?? 'input';
      out.push(role === 'input' ? { type: 'input', name: r.name, kind: 'logic', where: `GPIO ${key}` }
        : { type: 'channel', name: r.name, kind: role === 'pwm' ? 'pwm' : 'onoff', where: `GPIO ${key}` });
    } else if (id === 'onewire' && g === 'device' && r.name) out.push({ type: 'input', name: r.name, kind: 'value', where: key });
    else if (id === 'file' && g === 'watch') out.push({ type: 'input', name: key, kind: r.kind ?? 'event', where: r.path ?? '' });
    else if (id === 'pca9685' && g === 'ch' && r.name) out.push({ type: 'channel', name: r.name, kind: r.mode ?? 'pwm', where: `ch ${key}` });
    else if (id === 'sip' && g === 'trunk') { /* a path, not a channel or input (decisions.md 2026-11-18) */ }
    else if (id === 'sip' && g === 'phone') out.push({ type: 'channel', name: key, kind: 'phone', where: r.aor ?? '' }, { type: 'input', name: key, kind: 'event', where: r.aor ?? '' });
    else if (id === 'motorhat' && g === 'motor' && r.name) out.push({ type: 'channel', name: r.name, kind: 'motor', where: `motor ${key}` });
    else if (id === 'syslog' && g === 'source') out.push({ type: 'input', name: key, kind: 'event', where: r.address || 'any sender' });
    else if (id === 'alsa' && g === 'sound') out.push({ type: 'channel', name: key, kind: 'audio', where: r.device ?? '' });
  }
  if (id === 'video') {
    out.push({ type: 'channel', name: get(sec, 'channel') || 'screen', kind: 'screen', where: get(sec, 'connector') || 'HDMI-A-1' },
      { type: 'input', name: 'connected', kind: 'logic', where: '' }, { type: 'input', name: 'playback', kind: 'event', where: '' });
  }
  return out;
}

/** Who uses a resource: cause sections reading an input; effect lists with a sub-effect on a channel. */
function usersOf(id, res) {
  if (res.type === 'input') {
    const full = `${id}.${res.name}`;
    return secs('mappings.ini').filter((s) => s.name.startsWith('cause.') && get(s, 'input') === full).map((s) => `cause ${restOf(s.name)}`);
  }
  return effectBlocks().filter((b) => b.subs.some((s) => get(s, 'channel') === res.name)).map((b) => `effect list ${b.name}`);
}

function providesBox(p, sec) {
  const box = el('div');
  const res = providedBy(p.id, sec);
  if (!res.length) return box;
  const on = (get(sec, 'enabled') ?? String(p.schema.fields?.enabled?.default ?? false)) === 'true';
  const rows = res.map((r) => ({ r, users: usersOf(p.id, r) }));
  const used = rows.filter((x) => x.users.length);
  if (!on && used.length) {
    box.append(el('p', 'fld-err', `Disabled, but in use: ${used.map((x) => `${x.r.name} (${x.users.join(', ')})`).join('; ')}. `
      + 'A disabled plugin is not loaded, so these will be config errors.'));
  }
  const det = el('details', 'sub-details');
  det.append(el('summary', null, `Provides ${res.length} resource${res.length === 1 ? '' : 's'} — ${used.length} in use`));
  const t = el('table');
  const head = el('tr');
  for (const h of ['Provides', 'Kind', 'Where', 'Used by']) head.append(el('th', null, h));
  t.append(head);
  for (const { r, users } of rows) {
    const tr = el('tr');
    tr.append(el('td', null, r.type === 'input' ? `${p.id}.${r.name}` : r.name), el('td', null, `${r.kind} ${r.type}`),
      el('td', 'muted', r.where ?? ''), el('td', users.length ? null : 'muted', users.join(', ') || 'unused'));
    t.append(tr);
  }
  const wrap = el('div', 'scroll');
  wrap.append(t);
  det.append(wrap);
  box.append(det);
  return box;
}

/** The config.txt lines the gpio pwm pins need (the engine never edits config.txt). */
function pwmOverlayNote(sec) {
  const pins = sec.entries.filter((e) => /^pin\.\d+\.role$/i.test(e.key) && e.value === 'pwm').map((e) => e.key.split('.')[1]);
  const box = el('div');
  if (!pins.length) return box;
  box.append(el('p', 'muted', 'Software PWM pins need these lines in /boot/firmware/config.txt (then reboot):'));
  const pre = el('pre', 'code', pins.map((n) => `dtoverlay=pwm-gpio,gpio=${n}`).join('\n'));
  box.append(pre);
  return box;
}

// ------------------------------------------------------------------ tabs
function renderPlugins(root) {
  const f = 'plugins.ini';
  const S = data.schema;
  const find = (n) => secs(f).find((x) => x.name.toLowerCase() === n);
  for (const p of S.PLUGINS) {
    const sec = find(`plugin.${p.id}`);
    if (!sec) continue;
    const body = el('div');
    body.append(el('p', 'muted', p.external ? `${p.name} — external plugin${p.version ? ` v${p.version}` : ''}${p.description ? `. ${p.description}` : ''}` : p.name));
    if (p.opaque) body.append(el('p', 'muted', 'Not loaded (disabled): tick enabled and Save & restart to load it — its settings form comes with its code. Until then its keys are shown as written.'));
    if (p.discover) body.append(discoverBox(p, sec));
    if (p.id === 'gpio') body.append(pwmOverlayNote(sec));
    body.append(providesBox(p, sec));
    // enabled is in the header (visible folded); the body has the rest
    const rest = { ...p.schema, fields: Object.fromEntries(Object.entries(p.schema.fields ?? {}).filter(([k]) => k !== 'enabled')) };
    body.append(fields(f, sec, rest, ['enabled']));
    const extras = [
      // enabling / disabling changes the "used but disabled" warning: redraw
      headToggle(sec, 'enabled', p.schema.fields?.enabled ?? { default: false }, 'enabled', () => render()),
      helpButton(p.name, () => [el('p', null, p.help || p.description || 'This plugin has no description.'), ...schemaHelp(p.schema)]),
    ];
    root.append(card(f, `plugin.${p.id}`, [sec], body, { extras }));
  }
  for (const sec of secs(f)) {
    const n = sec.name.toLowerCase();
    if (n === 'config') continue; // [config] version = the file format (scripts/migrate-config.mjs), not a plugin
    if (n !== 'engine' && !S.PLUGINS.some((p) => `plugin.${p.id}` === n)) root.append(card(f, sec.name, [sec], el('p', 'muted', 'no such plugin is installed')));
  }
  const missing = S.PLUGINS.filter((p) => !find(`plugin.${p.id}`));
  if (missing.length) root.append(addBar(missing.map((p) => [`+ ${p.id}`, () => secs(f).push(newSec(`plugin.${p.id}`, [{ key: 'enabled', value: 'true' }]))])));
}

/** The Engine tab: [engine] and the causes the engine fires itself (decisions.md 2026-12-04). */
function renderEngine(root) {
  const f = 'plugins.ini';
  const S = data.schema;
  const engine = secs(f).find((x) => x.name.toLowerCase() === 'engine');
  if (engine) {
    root.append(card(f, 'engine', [engine], fields(f, engine, S.ENGINE),
      { extras: [helpButton('engine', () => [el('p', null, S.ENGINE.help ?? ''), ...schemaHelp(S.ENGINE)])] }));
  } else root.append(addBar([['+ [engine]', () => secs(f).unshift(newSec('engine'))]]));
  const body = el('div');
  body.append(el('p', 'muted', 'The engine fires these causes itself. Pick the effect lists each one starts, as on the Causes tab; '
    + 'the System page shows when each last fired. To restart the engine from a script (after a goodbye show), end it with '
    + 'ENGINE_RESTART on channel logic.'));
  const events = S.ENGINE_EVENTS ?? [];
  const rows = el('div', 'group-box');
  for (const e of events) {
    const row = el('div', 'group-row engine-event');
    row.append(el('b', 'mono', e.name), el('p', 'muted group-help row-help', e.help), startsBox(e.name));
    rows.append(row);
  }
  body.append(rows);
  const maps = el('div', 'head-maps');
  for (const e of events) if (startsOf(e.name).length) maps.append(startsBox(e.name, { compact: true }));
  const c = card('mappings.ini', 'engine events', events.flatMap((e) => startsOf(e.name)), body, { extras: [maps] });
  root.append(c);
}

function renderCauses(root) {
  const f = 'mappings.ini';
  const S = data.schema;
  for (const s of secs(f).filter((x) => x.name.startsWith('cause.'))) {
    const type = get(s, 'type') ?? '';
    const typeSchema = S.CAUSE_TYPES[type] ?? { fields: {} };
    const common = { ...S.CAUSE_COMMON };
    const body = el('div');
    // type first: changing it swaps the fields
    const t = field(f, s, 'type', common.type);
    for (const o of t.querySelectorAll('option')) if (TYPE_LABEL[o.value]) o.textContent = TYPE_LABEL[o.value];
    t.querySelector('select').addEventListener('change', () => render());
    body.append(t);
    delete common.type;
    const typeKeys = [...Object.keys(typeSchema.fields ?? {}),
      ...Object.entries(typeSchema.groups ?? {}).flatMap(([g, gs]) => Object.keys(gs.fields).map((k) => `${g}.*.${k}`))];
    // Filter groups (an event rule's where.N rows) go with the cause's other filters.
    const groupsBy = (filter) => Object.fromEntries(Object.entries(typeSchema.groups ?? {}).filter(([, g]) => Boolean(g.filter) === filter));
    const filterKeys = Object.entries(groupsBy(true)).flatMap(([g, gs]) => Object.keys(gs.fields).map((k) => `${g}.*.${k}`));
    body.append(fields(f, s, { fields: typeSchema.fields, groups: groupsBy(false) }, ['type', ...Object.keys(common), ...filterKeys]));
    // The Control-page button: ticked in the header (seen folded); its text and heading in the body.
    const { active: activeDesc, controlButton: buttonDesc, controlLabel, controlGroup, ...filterFields } = common;
    const BUTTON_KEYS = ['controlButton', 'controlLabel', 'controlGroup'];
    const hasButton = type !== 'webui_button' && get(s, 'controlButton') === 'true';
    if (hasButton) {
      const bbox = el('div', 'group-box');
      bbox.append(el('div', 'fld-name', 'Control-page button'),
        el('p', 'muted group-help', `Pressing it fires ${emitNames(s)[0] ?? 'this cause'} as a real event (this cause's filters apply).`),
        fields(f, s, { fields: { controlLabel, controlGroup } }, ['type', ...Object.keys(common), ...typeKeys]));
      body.append(bbox);
    }
    const filt = el('details', 'sub-details');
    filt.append(el('summary', null, 'Filters'));
    filt.append(fields(f, s, { fields: filterFields, groups: groupsBy(true) }, ['type', 'active', ...BUTTON_KEYS, ...typeKeys.filter((k) => !filterKeys.includes(k))]));
    body.append(filt);
    // What each name starts, beside the emit that fires it; renaming an emit takes its effect lists along.
    for (const fl of body.querySelectorAll('[data-key]')) {
      const key = fl.dataset.key;
      if (!EMIT_KEY.test(key)) continue;
      fl.after(startsBox(get(s, key)));
      const inp = fl.querySelector('input, select');
      let before = get(s, key);
      inp?.addEventListener('focus', () => { before = get(s, key); });
      inp?.addEventListener('change', () => { renameStarts(before, get(s, key)); render(); });
    }
    const own = restOf(s.name);
    if (emitNames(s).includes(own) && !s.entries.some((e) => EMIT_KEY.test(e.key) && e.value === own)) {
      const row = el('div', 'own-starts');
      row.append(el('span', 'muted', `Fires ${own} (its own name) — `), startsBox(own));
      t.after(row);
    }
    // Header (visible folded): type · input, active, Help for everything but the lines (they have their own).
    const input = get(s, 'input');
    const help = () => [
      el('p', null, S.CAUSE_COMMON_HELP ?? ''),
      el('h4', null, `Type: ${type || '(none)'}`), el('p', null, typeSchema.help ?? ''),
      ...schemaHelp({ fields: typeSchema.fields, groups: typeSchema.groups }, ['line']),
      el('h4', null, 'Every cause: active, filters and the Control button'),
      ...schemaHelp({ fields: S.CAUSE_COMMON }),
    ];
    const note = el('span', 'head-note', input ? `${type} · ${input}` : type);
    body.querySelector('[data-key="input"] select')?.addEventListener('change', (e) => { note.textContent = `${type} · ${e.target.value}`; });
    const maps = el('div', 'head-maps');
    for (const n of emitNames(s)) maps.append(startsBox(n, { compact: true }));
    const buttonToggle = type === 'webui_button' ? []
      : [headToggle(s, 'controlButton', buttonDesc, hasButton ? `button “${get(s, 'controlLabel') || restOf(s.name)}”` : 'button', () => render())];
    const extras = [note, headToggle(s, 'active', activeDesc, 'active'), ...buttonToggle, helpButton(`cause ${restOf(s.name)}`, help), maps];
    // the search box finds a cause by the names it fires and the effect lists they start, too
    const searchable = emitNames(s).flatMap((n) => [n, ...startsOf(n).map((m) => get(m, 'effectList'))]).join(' ').toLowerCase();
    const cardSections = [s, ...emitNames(s).flatMap((n) => startsOf(n))]; // a mapping's errors show on its cause
    root.append(card(f, restOf(s.name), cardSections, body, {
      extras,
      search: searchable,
      onRename: (n) => { s.name = `cause.${n}`; renameStarts(own, n); },
      onDelete: () => secs(f).splice(secs(f).indexOf(s), 1),
      onDuplicate: () => insertAfterLast(f, (x) => x === s, [copy(s, `cause.${uniqueName(`${restOf(s.name)}Copy`, new Set(secs(f).map((x) => restOf(x.name))))}`)]),
    }));
  }
  // Mappings for a name nothing fires any more (a line or cause removed, a typo in the file): shown so they can go.
  const fired = new Set([...secs(f).filter((x) => x.name.startsWith('cause.')).flatMap(emitNames), ...(S.ENGINE_EVENTS ?? []).map((e) => e.name)]);
  const orphans = mappingSecs().filter((m) => !fired.has(get(m, 'cause')));
  if (orphans.length) {
    const body = el('div');
    body.append(el('p', 'muted', 'No cause fires these names any more (a line or cause was removed or renamed), so they start nothing. '
      + 'Remove them, or fire the name again from a cause.'));
    for (const m of orphans) {
      const row = el('div', 'orphan-row');
      const rm = el('button', 'small stop-small', 'Remove');
      rm.type = 'button';
      rm.addEventListener('click', () => { secs(f).splice(secs(f).indexOf(m), 1); touch(); render(); });
      row.append(el('span', 'mono', `${get(m, 'cause') ?? '?'} → ${listLabel(get(m, 'effectList') ?? '?')}`), rm);
      body.append(row);
    }
    const c = card(f, `starts with no cause (${orphans.length})`, orphans, body);
    c.dataset.fold = 'open';
    root.append(c);
  }
  const sel = el('select');
  for (const k of Object.keys(S.CAUSE_TYPES)) sel.append(new Option(TYPE_LABEL[k] ?? k, k));
  const add = el('button', 'small', '+ Add cause');
  add.type = 'button';
  add.addEventListener('click', () => {
    const taken = new Set(secs(f).map((x) => restOf(x.name)));
    insertAfterLast(f, (x) => x.name.startsWith('cause.'), [newSec(`cause.${uniqueName('newCause', taken)}`, [{ key: 'type', value: sel.value }])]);
    touch();
    render();
  });
  const bar = el('div', 'add-bar');
  bar.append(el('span', 'muted', 'New cause of type'), sel, add);
  root.append(bar);
}

function effectBlocks() {
  const list = secs('mappings.ini');
  const out = [];
  for (let i = 0; i < list.length; i++) {
    if (!list[i].name.startsWith('effectlist.')) continue;
    const name = restOf(list[i].name);
    const block = [list[i]];
    let j = i + 1;
    while (j < list.length && (list[j].name === 'subeffect' || list[j].name === `end.effectlist.${name}`)) {
      block.push(list[j]);
      if (list[j].name.startsWith('end.')) break;
      j++;
    }
    out.push({ name, head: list[i], subs: block.filter((s) => s.name === 'subeffect'), all: block });
    i = j;
  }
  return out;
}

function renderEffects(root) {
  const f = 'mappings.ini';
  const S = data.schema;
  // Most important first (the lowest priority number), ties by name; the file keeps its own order.
  const prio = (b) => { const n = Number(get(b.head, 'priority')); return Number.isFinite(n) ? n : Infinity; };
  const effectHelp = () => [el('p', null, S.EFFECTLIST.help ?? ''), ...schemaHelp(S.EFFECTLIST),
    el('h4', null, 'Sub-effects'), el('p', null, S.SUBEFFECT.help ?? ''), ...schemaHelp(S.SUBEFFECT)];
  for (const b of effectBlocks().sort((x, y) => prio(x) - prio(y) || x.name.localeCompare(y.name))) {
    const body = el('div');
    body.append(fields(f, b.head, S.EFFECTLIST));
    // Priority in the header, editable folded (owner 2026-12-04); the body's own priority box goes. On change the
    // list moves to its new place in the order.
    body.querySelector('[data-key="priority"]')?.remove();
    const chip = el('label', 'head-toggle head-prio');
    const prioIn = el('input', 'prio-in');
    prioIn.type = 'number';
    prioIn.min = '1';
    prioIn.step = '1';
    prioIn.value = get(b.head, 'priority') ?? '';
    prioIn.title = S.EFFECTLIST.fields.priority.help ?? '';
    prioIn.addEventListener('change', () => { set(b.head, 'priority', prioIn.value.trim()); render(); });
    chip.append('priority', prioIn);
    for (const e of errorsBySection.get(`${f}#${secs(f).indexOf(b.head)}`) ?? []) if (e.key === 'priority') chip.append(el('span', 'fld-err', e.message));
    // which causes start it (the names and their causes), so the list reads both ways
    const by = mappingSecs().filter((m) => get(m, 'effectList') === b.name).map((m) => get(m, 'cause'));
    const started = el('span', 'head-note head-started', by.length ? `started by ${[...new Set(by)].join(', ')}` : 'started by nothing');
    b.subs.forEach((sub, k) => {
      const box = el('div', 'sub-box');
      box.dataset.sub = String(secs(f).indexOf(sub));
      const head = el('div', 'sub-head');
      head.append(el('b', null, `Sub-effect ${k + 1}`));
      for (const [label, fn] of [['↑', () => move(f, sub, -1, b)], ['↓', () => move(f, sub, +1, b)], ['Remove', () => secs(f).splice(secs(f).indexOf(sub), 1)]]) {
        const btn = el('button', label === 'Remove' ? 'small stop-small' : 'small', label);
        btn.type = 'button';
        btn.addEventListener('click', () => { fn(); touch(); render(); });
        head.append(btn);
      }
      box.append(head, fields(f, sub, S.SUBEFFECT));
      // Help: the commands this sub-effect's channel / conduit accepts, with a form for each.
      const scriptBox = box.querySelector('[data-key="script"] textarea');
      if (scriptBox) {
        const help = el('button', 'small', 'Help…');
        help.type = 'button';
        help.title = 'Commands for this channel, with their arguments';
        help.addEventListener('click', () => scriptHelper(sub, scriptBox));
        scriptBox.closest('[data-key="script"]').append(help);
      }
      const out = el('div', 'script-check');
      box.append(out);
      const check = debounce(() => checkScript(sub, out), 400);
      box.addEventListener('input', check);
      box.addEventListener('change', check);
      checkScript(sub, out);
      body.append(box);
    });
    const addSub = el('button', 'small', '+ Sub-effect');
    addSub.type = 'button';
    addSub.addEventListener('click', () => {
      const last = b.subs.at(-1) ?? b.head;
      secs(f).splice(secs(f).indexOf(last) + 1, 0, newSec('subeffect', [{ key: 'channel', value: 'logic' }, { key: 'script', value: '' }, { key: 'terminate', value: 'UNTIL channel.self | RELEASE 0' }]));
      touch();
      render();
    });
    body.append(addSub);
    root.append(card(f, b.name, b.all, body, {
      extras: [chip, helpButton(`effect list ${b.name}`, effectHelp), started],
      search: by.join(' '),
      onRename: (n) => {
        b.head.name = `effectlist.${n}`;
        const end = b.all.find((s) => s.name.startsWith('end.'));
        if (end) end.name = `end.effectlist.${n}`;
        for (const m of mappingSecs()) if (get(m, 'effectList') === b.name) set(m, 'effectList', n); // its causes keep starting it
      },
      onDelete: () => {
        for (const s of b.all) secs(f).splice(secs(f).indexOf(s), 1);
        for (const m of mappingSecs()) if (get(m, 'effectList') === b.name) secs(f).splice(secs(f).indexOf(m), 1); // nothing starts a list that is gone
      },
      onDuplicate: () => {
        const n = uniqueName(`${b.name}Copy`, new Set(effectBlocks().map((x) => x.name)));
        const block = [copy(b.head, `effectlist.${n}`), ...b.subs.map((s) => copy(s, 'subeffect')), newSec(`end.effectlist.${n}`)];
        insertAfterLast(f, (x) => x === b.all.at(-1), block);
      },
    }));
  }
  const add = el('button', 'small', '+ Add effect list');
  add.type = 'button';
  add.addEventListener('click', () => {
    const n = uniqueName('newEffect', new Set(effectBlocks().map((x) => x.name)));
    insertAfterLast(f, (x) => x.name.startsWith('end.effectlist.'), [
      newSec(`effectlist.${n}`, [{ key: 'priority', value: '5' }]),
      newSec('subeffect', [{ key: 'channel', value: 'logic' }, { key: 'script', value: 'WAIT FOR 1' }, { key: 'terminate', value: 'UNTIL channel.self | RELEASE 0' }]),
      newSec(`end.effectlist.${n}`),
    ]);
    touch();
    render();
  });
  root.append(addBar([], add));
}

function move(f, sub, dir, block) {
  const list = secs(f);
  const i = list.indexOf(sub);
  const j = i + dir;
  if (j < 0 || j >= list.length || list[j].name !== 'subeffect' || !block.subs.includes(list[j])) return;
  [list[i], list[j]] = [list[j], list[i]];
}

function renderSimple(root, prefix, schema, label) {
  const f = 'mappings.ini';
  const help = () => [el('p', null, schema.help ?? ''), ...schemaHelp(schema)];
  for (const s of secs(f).filter((x) => x.name.startsWith(`${prefix}.`))) {
    const c = card(f, restOf(s.name), [s], fields(f, s, schema), {
      extras: prefix === 'mapping' ? [] : [helpButton(`${label} ${restOf(s.name)}`, help)], // a mapping row: Help in the add bar
      onRename: (n) => { s.name = `${prefix}.${n}`; },
      onDelete: () => secs(f).splice(secs(f).indexOf(s), 1),
    });
    if (prefix === 'mapping') { // a mapping is one line: no fold arrow, nothing to hide
      c.dataset.fold = 'never';
      c.classList.add('map-row');
    }
    root.append(c);
  }
  const add = el('button', 'small', `+ Add ${label}`);
  add.type = 'button';
  add.addEventListener('click', () => {
    const n = uniqueName(`new${label[0].toUpperCase()}${label.slice(1).replace(/\s+/g, '')}`, new Set(secs(f).map((x) => restOf(x.name))));
    // a new time mask starts with one cron row (every box *), ready to fill in
    const first = prefix === 'timemask' ? [{ key: 'match.0.pattern', value: '* * * * * *' }] : [];
    insertAfterLast(f, (x) => x.name.startsWith(`${prefix}.`), [newSec(`${prefix}.${n}`, first)]);
    touch();
    render();
  });
  root.append(addBar([], add, ...(prefix === 'mapping' ? [helpButton('mappings', help)] : [])));
}

function addBar(items, ...extra) {
  const bar = el('div', 'add-bar');
  for (const [label, fn] of items) {
    const b = el('button', 'small', label);
    b.type = 'button';
    b.addEventListener('click', () => { fn(); touch(); render(); });
    bar.append(b);
  }
  bar.append(...extra);
  return bar;
}

// ------------------------------------------------------------------ script check
const debounce = (fn, ms) => { let t; return () => { clearTimeout(t); t = setTimeout(fn, ms); }; };
// ------------------------------------------------------------------ script helper (decisions.md 2026-11-17)
// A command's syntax: {arg} = a value to fill in; [ … ] = optional, kept when its {args} are
// filled in (or, with no args, when its box is ticked).
const ARG_LISTS = { cause: 'dl-cause', effectList: 'dl-effectList', channel: 'dl-channel', section: 'dl-section', sound: 'dl-sound' };

function buildCommand(syntax, values, ticks) {
  let i = 0;
  const optional = syntax.replace(/\[([^\]]*)\]/g, (_, inner) => {
    const n = i++;
    const args = [...inner.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
    const keep = args.length ? args.every((a) => values[a]) : ticks[n];
    return keep ? inner : '';
  });
  return optional.replace(/\{(\w+)\}/g, (_, a) => values[a] || `<${a}>`).replace(/\s+/g, ' ').trim();
}

/** What scripts can read (docs/scripting.md), with this config's own names filled in. */
function namesReference() {
  const n = names();
  const det = el('details', 'sub-details');
  det.append(el('summary', null, 'Names you can use in expressions and text'));
  const rows = [
    ['t', 'equations: seconds since the step started (or the t-range value)'],
    ['sys.time.hour · hour12 · minute · second · dayOfWeek', 'the clock (dayOfWeek 0 = Sunday)'],
    ['sys.var.<name>', 'variables set by SET_VAR (0 until set); e.g. sys.var.runs + 1'],
    ['rm.channel.<channel>.idle · priority · queueDepth', `channels: ${data.known.channels.filter((c) => !c.conduit).map((c) => c.name).join(', ')}`],
    ['rm.effectList.<list>.state · active', "state is 'inactive', 'waiting' or 'active'"],
    ['sip.registered · calling · ringing · inCall · incoming', 'the phone (true / false)'],
    ['in.<input>  ·  in.<input>.stale', `a plugin input's reading (0 until the first; .stale = no good reading): ${(data.known.inputs ?? []).map((i) => `in.${i.id}`).join(', ') || 'none'}`],
    ["env('<sound>.wav', t)", 'a sound file\'s loudness at time t (0–1): lights that follow the sound'],
    ['Math.sin, cos, exp, abs, min, max, round, random … Math.PI', 'maths'],
    ['{sys.var.<name>}  {sys.time.hour} …', 'in SEND_EMAIL / WRITE_FILE / APPEND_FILE / SYSLOG text: filled in when it runs'],
  ];
  const t = el('table');
  for (const [a, b] of rows) {
    const tr = el('tr');
    tr.append(el('td', 'code-cell', a), el('td', 'muted', b));
    t.append(tr);
  }
  det.append(t, el('p', 'muted', 'Expressions are where a step takes a condition or value: equations, WAIT UNTIL, terminate, SET_VAR, a cause\'s when. Full list: docs/scripting.md.'));
  return det;
}

function scriptHelper(sub, textarea) {
  const channel = get(sub, 'channel') ?? '';
  const kind = names().channels.get(channel);
  const cmds = (data.schema.STEPS ?? []).filter((c) => c.kinds === '*' || (kind && c.kinds.includes(kind)));
  const dlg = el('dialog', 'helper');
  dlg.append(el('h3', null, kind ? `Commands for ${channel} (${kind})` : 'Pick the sub-effect\'s channel first'));
  const pick = el('select', 'fld-input');
  for (const c of cmds) pick.append(new Option(c.keyword, c.keyword));
  const descr = el('p', 'muted');
  const syn = el('pre', 'code');
  const form = el('div', 'fields');
  const preview = el('pre', 'code');
  const values = {};
  const ticks = {};
  const update = () => {
    const c = cmds.find((x) => x.keyword === pick.value);
    preview.textContent = c ? buildCommand(c.syntax, values, ticks) : '';
  };
  const show = () => {
    const c = cmds.find((x) => x.keyword === pick.value);
    for (const k of Object.keys(values)) delete values[k];
    for (const k of Object.keys(ticks)) delete ticks[k];
    descr.textContent = c?.description ?? '';
    syn.textContent = c?.syntax ?? '';
    form.replaceChildren();
    if (!c) return update();
    for (const [a, hint] of Object.entries(c.args ?? {})) {
      const lab = el('label', 'fld');
      lab.append(el('span', 'fld-name', a));
      const inp = el('input', 'fld-input');
      inp.placeholder = hint;
      if (ARG_LISTS[a]) inp.setAttribute('list', ARG_LISTS[a]);
      inp.addEventListener('input', () => { values[a] = inp.value.trim(); update(); });
      lab.append(inp);
      form.append(lab);
    }
    let n = 0;
    for (const m of c.syntax.matchAll(/\[([^\]]*)\]/g)) {
      const idx = n++;
      if (/\{\w+\}/.test(m[1])) continue;
      const lab = el('label', 'fld');
      const box = el('input');
      box.type = 'checkbox';
      box.addEventListener('change', () => { ticks[idx] = box.checked; update(); });
      lab.append(box, el('span', null, ` include ${m[1].trim()}`));
      form.append(lab);
    }
    update();
  };
  pick.addEventListener('change', show);
  const insert = el('button', 'small', 'Insert');
  insert.type = 'button';
  insert.addEventListener('click', () => {
    const cmd = preview.textContent;
    if (!cmd) return;
    const cur = textarea.value.trim();
    textarea.value = cur ? `${cur} ; ${cmd}` : cmd;
    textarea.dispatchEvent(new Event('input', { bubbles: true })); // updates the model + the live check
    dlg.close();
  });
  const close = el('button', 'small', 'Close');
  close.type = 'button';
  close.addEventListener('click', () => dlg.close());
  const bar = el('div', 'add-bar');
  bar.append(insert, close, el('span', 'muted', 'Inserted at the end of the script, after " ; ".'));
  dlg.append(pick, descr, el('div', 'fld-name', 'Syntax'), syn, form, el('div', 'fld-name', 'Will insert'), preview, bar, namesReference());
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  show();
  dlg.showModal();
}

async function checkScript(sub, out) {
  const body = { channel: get(sub, 'channel') ?? '', script: get(sub, 'script') ?? '', terminate: get(sub, 'terminate') ?? '' };
  try {
    const j = await (await api('/api/admin/config/check-script', body)).json();
    out.replaceChildren(...(j.errors ?? []).map((e) => el('div', 'fld-err', `${e.field}${e.step ? ` step ${e.step}` : ''}${e.column ? `, column ${e.column}` : ''}: ${e.message}`)));
    if (!j.errors?.length) out.append(el('span', 'ok-note', '✓ script and terminate parse'));
  } catch {
    out.replaceChildren(el('div', 'fld-err', 'could not check'));
  }
}

// ------------------------------------------------------------------ render
function render() {
  const panel = $('panel');
  const tabs = $('tabs');
  tabs.replaceChildren();
  for (const [id, label] of TABS) {
    const b = el('button', id === tab ? 'tab on' : 'tab', label);
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.addEventListener('click', () => { tab = id; toast(''); render(); }); // a message belongs to the tab it came from
    tabs.append(b);
  }
  const root = el('div', 'cfg-cards');
  root.append(datalists(names()));
  const S = data.schema;
  if (tab === 'engine') renderEngine(root);
  else if (tab === 'plugins') renderPlugins(root);
  else if (tab === 'causes') renderCauses(root);
  else if (tab === 'effects') renderEffects(root);
  else if (tab === 'ivr') renderSimple(root, 'ivr', S.IVR, 'IVR menu');
  else renderSimple(root, 'timemask', S.TIMEMASK, 'time mask');
  panel.replaceChildren(root);
  $('help').hidden = tab !== 'effects'; // script help: only where scripts are written
  filter();
}

function filter() {
  const q = $('cfgFilter').value.trim().toLowerCase();
  for (const c of document.querySelectorAll('.cfg-card')) c.hidden = Boolean(q) && !(c.dataset.search ?? c.dataset.text).includes(q);
}

// ------------------------------------------------------------------ check / save
const models = () => Object.fromEntries(Object.entries(data.files).map(([f, m]) => [f, { hash: m.hash, sections: m.sections.map(({ ref, name, entries }) => ({ ref, name, entries })) }]));

function showErrors(errors) {
  errorsBySection = new Map();
  for (const e of errors) {
    const k = `${e.file}#${e.sectionIndex}`;
    errorsBySection.set(k, [...(errorsBySection.get(k) ?? []), e]);
  }
  const box = $('errors');
  box.hidden = !errors.length;
  box.replaceChildren(...errors.map((e) => {
    const s = data.files[e.file]?.sections[e.sectionIndex];
    const line = el('div', 'fld-err', `${e.file}${s ? ` [${s.name}]` : ''}${e.key ? ` ${e.key}` : ''}: ${e.message}`);
    if (s) {
      line.classList.add('link');
      line.addEventListener('click', () => goTo(e.file, s));
    }
    return line;
  }));
  render();
}

function goTo(file, s) {
  const name = s.name;
  tab = file === 'plugins.ini' ? 'plugins'
    : name.startsWith('cause.') ? 'causes' : name.startsWith('mapping.') ? (/^sys\./.test(get(s, 'cause') ?? '') ? 'engine' : 'causes') : name.startsWith('timemask.') ? 'timemasks' : name.startsWith('ivr.') ? 'ivr' : 'effects';
  render();
  const idx = String(secs(file).indexOf(s));
  const c = [...document.querySelectorAll(`.cfg-card[data-file="${file}"]`)].find((x) => x.dataset.idx.split(' ').includes(idx));
  c?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  c?.classList.add('flash');
}

// ------------------------------------------------------------------ SIP passwords (write-only)
// A phone's password goes straight to the engine (POST /api/admin/sip/credentials), which keeps
// only its digest hashes; it is never shown again, and is not part of Save & restart.
let sipCreds = null; // Promise<{ set: [aor], persistent, realm }>
const loadSipCreds = () => (sipCreds ??= api('/api/admin/sip/credentials').then((r) => (r.ok ? r.json() : { set: [], unavailable: true })).catch(() => ({ set: [], unavailable: true })));

function passwordBox({ aor = null, trunk = null }) {
  const box = el('div', 'fld wide pw-box');
  box.append(el('span', 'fld-name', 'password'));
  const status = el('span', 'muted', '…');
  const input = el('input', 'fld-input');
  input.type = 'password';
  input.autocomplete = 'new-password';
  input.placeholder = 'new password';
  const setBtn = el('button', 'small', 'Set');
  const clearBtn = el('button', 'small stop-small', 'Clear');
  setBtn.type = 'button';
  clearBtn.type = 'button';
  box.append(input, setBtn, clearBtn, status);
  const send = async (password) => {
    if (!aor && !trunk) return toast('enter the aor first', true);
    const r = await api('/api/admin/sip/credentials', trunk ? { trunk, password } : { aor, password });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return toast(j.error ?? `error ${r.status}`, true);
    input.value = '';
    sipCreds = null; // reload the markers
    toast(password ? `password set for ${trunk ? `trunk ${trunk}` : aor}` : `password cleared for ${trunk ? `trunk ${trunk}` : aor}`);
    show();
  };
  setBtn.addEventListener('click', () => send(input.value));
  clearBtn.addEventListener('click', () => send(''));
  const show = async () => {
    const c = await loadSipCreds();
    if (c.unavailable) {
      status.textContent = 'SIP plugin not running';
      for (const x of [input, setBtn, clearBtn]) x.disabled = true;
      return;
    }
    const isSet = trunk ? (c.trunks ?? []).includes(trunk) : Boolean(aor) && c.set.includes(aor);
    status.textContent = `${isSet ? 'set' : 'not set'}${c.persistent ? '' : ' (simulated: memory only)'}`;
    status.title = trunk ? 'The account password at the provider. Kept on the Pi (outside the share) to answer its challenges; never shown again.'
      : 'Needed for registering on a digest listener. Stored only as digest hashes; never shown again.';
    status.className = isSet ? 'yes' : 'muted';
    clearBtn.hidden = !isSet;
  };
  show();
  return box;
}

function toast(text, bad = false) {
  $('toast').className = bad ? 'toast err' : 'toast';
  $('toast').textContent = text;
}

async function check() {
  const r = await api('/api/admin/config/check', { files: models() });
  const j = await r.json();
  if (r.status === 409) return toast(j.error, true);
  showErrors(j.errors ?? []);
  toast(j.errors?.length ? `${j.errors.length} problem(s) — nothing saved` : `No problems${j.changed?.length ? ` · would change ${j.changed.join(', ')}` : ' · no changes'}`, Boolean(j.errors?.length));
  return j;
}

async function save() {
  const pre = await check();
  if (!pre || pre.errors?.length) return;
  if (!pre.changed?.length) return toast('Nothing to save');
  if (!confirm(`Save ${pre.changed.join(', ')} and restart the engine? Effects that are running will stop.`)) return;
  const r = await api('/api/admin/config/save', { files: models() });
  const j = await r.json();
  if (r.status === 409) return toast(j.error, true);
  if (r.status === 422) return showErrors(j.errors);
  dirty = false;
  if (!j.restarting) {
    toast(`Saved ${j.saved.join(', ')}. Restart the engine to apply (not running under systemd).`);
    return load();
  }
  toast(`Saved ${j.saved.join(', ')} — the engine is restarting…`);
  await waitForRestart();
  location.reload();
}

async function waitForRestart() {
  const before = await (await fetch(new URL('/api/state', location.origin)).catch(() => null))?.json?.().catch(() => null);
  const t0 = Date.now();
  while (Date.now() - t0 < 60000) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const s = await (await fetch(new URL('/api/state', location.origin))).json();
      if (!before || s.engine.startedAt !== before.engine?.startedAt) return;
    } catch { /* down while restarting */ }
  }
}

async function load() {
  const r = await api('/api/admin/config');
  if (!r.ok) {
    $('panel').replaceChildren(el('p', 'toast err', r.status === 404 ? 'The editor is off: no adminPassword in the secrets file.' : `Error ${r.status}`));
    return;
  }
  data = await r.json();
  dirty = false;
  $('dirty').textContent = 'no changes';
  $('dirty').classList.remove('down');
  errorsBySection = new Map();
  $('errors').hidden = true;
  render();
}

$('btnCheck').addEventListener('click', () => check().catch((e) => toast(`check failed: ${e.message}`, true)));
$('btnSave').addEventListener('click', () => save().catch((e) => toast(`save failed: ${e.message}`, true)));
$('btnDiscard').addEventListener('click', () => { if (!dirty || confirm('Discard all unsaved changes?')) load(); });
$('cfgFilter').addEventListener('input', filter);
window.addEventListener('beforeunload', (e) => { if (dirty) e.preventDefault(); });
load().catch((e) => $('panel').replaceChildren(el('p', 'toast err', `Could not load: ${e.message}`)));
