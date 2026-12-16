// CEE web UI — one script for /control and /diagnostic. Live data arrives over Server-Sent
// Events (/events); buttons POST JSON. No framework, no build step.
'use strict';

const page = document.body.dataset.page;
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = String(text);
  return e;
};
const ago = (iso) => {
  if (!iso) return '—';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (!Number.isFinite(s)) return '—';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
};
const dur = (sec) => {
  const d = Math.floor(sec / 86400), h = Math.floor(sec / 3600) % 24, m = Math.floor(sec / 60) % 60;
  return d ? `${d}d ${h}h ${m}m` : h ? `${h}h ${m}m` : `${m}m ${sec % 60}s`;
};

/** A table from rows of cells; a cell is a value or {text, cls}. */
function table(head, rows) {
  if (!rows.length) return el('p', 'muted', 'none');
  const t = el('table');
  const tr = el('tr');
  for (const h of head) tr.append(el('th', null, h));
  const thead = el('thead');
  thead.append(tr); // (append() returns undefined, so it can't be chained)
  t.append(thead);
  const body = el('tbody');
  for (const r of rows) {
    const row = el('tr');
    for (const c of r) row.append(typeof c === 'object' && c !== null ? el('td', c.cls, c.text) : el('td', null, c ?? ''));
    body.append(row);
  }
  t.append(body);
  return t;
}

/** A fire reply (fire-report.js) in words. */
function describeResult(j) {
  switch (j.result) {
    case 'started': return 'started';
    case 'queued': return `queued — waiting for ${(j.blockedBy ?? []).map((b) => `${b.channel} (${b.heldBy.join(', ')})`).join(', ') || 'channels'}`;
    case 'suppressed': return `not started — ${j.reason}`;
    case 'unmapped': return 'nothing is mapped to it';
    case 'pending': return 'held (settle / count filter)';
    default: return 'sent';
  }
}

/** POST to the engine's API by origin (never relative: see loadAdmin), with credentials. */
function post(pathname) {
  return fetch(new URL(pathname, location.origin), {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
}

// ------------------------------------------------------------------ connection
let last = null;
function connect() {
  const es = new EventSource(page === 'diagnostic' ? '/events?log=1' : '/events');
  es.addEventListener('open', () => { $('conn').textContent = 'live'; $('conn').classList.remove('down'); });
  es.addEventListener('error', () => { $('conn').textContent = 'disconnected — retrying'; $('conn').classList.add('down'); });
  es.addEventListener('status', (e) => {
    const s = JSON.parse(e.data);
    // The engine restarted (e.g. after a deploy): reload, so the page's own script is current too.
    if (last && s.engine.startedAt && last.engine.startedAt && s.engine.startedAt !== last.engine.startedAt) return location.reload();
    last = s;
    $('title').textContent = window.CEE_TITLE || last.engine.name || 'CEE'; // theme.js: the /style name
    if (page === 'control') renderControl(last);
    else if (page === 'admin') renderAdminStates(last);
    else renderDiagnostic(last);
  });
  es.addEventListener('log', (e) => addLog(JSON.parse(e.data)));
}

// ------------------------------------------------------------------ control
let builtButtons = '';
function renderControl(s) {
  const now = $('now');
  now.replaceChildren();
  const running = Object.entries(s.rm?.effectLists ?? {}).filter(([, l]) => l.state === 'active' || l.state === 'waiting')
    .sort((a, b) => a[1].priority - b[1].priority);
  for (const [name, l] of running) {
    // Tap a running effect to cancel it (with a confirmation).
    const chip = el('button', `chip chip-btn state-${l.state}`, name);
    chip.type = 'button';
    chip.title = `Cancel ${name}`;
    chip.addEventListener('click', () => { if (confirm(`Cancel ${name}?`)) cancelList(name); });
    now.append(chip);
  }
  const call = s.sip?.call;
  if (call) now.append(el('span', 'chip call', `phone: ${call.direction === 'out' ? 'calling' : 'call'} ${call.state} (${call.digits})`));
  if (!now.children.length) now.append(el('span', 'muted', 'idle'));

  const sig = JSON.stringify(s.buttons.map((b) => [b.section, b.displayName, b.group]));
  if (sig !== builtButtons) {
    builtButtons = sig;
    const wrap = $('buttons');
    wrap.replaceChildren();
    if (!s.buttons.length) wrap.append(el('p', 'muted', 'No buttons configured: tick button on a cause in Config → Causes.'));
    const groups = new Map();
    for (const b of s.buttons) {
      if (!groups.has(b.group)) groups.set(b.group, []);
      groups.get(b.group).push(b);
    }
    for (const [g, list] of groups) {
      const sec = el('section', 'group');
      if (g) sec.append(el('h2', null, g));
      const grid = el('div', 'btns');
      for (const b of list) {
        const cell = el('div', 'btn-cell');
        const btn = el('button', 'go', b.displayName);
        btn.type = 'button';
        btn.dataset.section = b.section;
        btn.addEventListener('click', () => press(b.section, b.displayName, btn));
        cell.append(btn);
        if (b.effectList) {
          const stop = el('button', 'stop', 'Stop');
          stop.type = 'button';
          stop.dataset.stopFor = b.effectList;
          stop.hidden = true;
          stop.title = `Stop ${b.effectList}`;
          stop.addEventListener('click', () => cancelList(b.effectList));
          cell.append(stop);
        }
        grid.append(cell);
      }
      sec.append(grid);
      wrap.append(sec);
    }
  }
  const lists = s.rm?.effectLists ?? {};
  for (const b of s.buttons) {
    const btn = document.querySelector(`button[data-section="${CSS.escape(b.section)}"]`);
    if (btn) btn.disabled = !b.active;
  }
  for (const stop of document.querySelectorAll('button[data-stop-for]')) {
    const st = lists[stop.dataset.stopFor]?.state;
    stop.hidden = !(st === 'active' || st === 'waiting');
  }
}

async function press(section, label, btn) {
  const toast = $('toast');
  btn.disabled = true;
  try {
    const r = await post(`/api/button/${encodeURIComponent(section)}`);
    const j = await r.json().catch(() => ({}));
    const okText = describeResult(j);
    toast.className = r.ok && j.result !== 'suppressed' ? 'toast' : 'toast err';
    toast.textContent = r.ok ? `${label}: ${okText}` : `${label}: ${j.error || r.status}`;
  } catch {
    toast.className = 'toast err';
    toast.textContent = `${label}: no connection`;
  } finally {
    setTimeout(() => { btn.disabled = false; }, 600);
  }
}

async function cancelList(name) {
  const toast = $('toast');
  try {
    const r = await post(`/api/cancel/${encodeURIComponent(name)}`);
    const j = await r.json().catch(() => ({}));
    if (toast) {
      toast.className = r.ok ? 'toast' : 'toast err';
      toast.textContent = r.ok ? `${name}: cancelled` : `${name}: ${j.error || r.status}`;
    }
  } catch {
    if (toast) { toast.className = 'toast err'; toast.textContent = `${name}: no connection`; }
  }
}

async function clearLatch(name) {
  const toast = $('toast');
  try {
    const r = await post(`/api/admin/clear/${encodeURIComponent(name)}`);
    const j = await r.json().catch(() => ({}));
    if (toast) {
      toast.className = r.ok ? 'toast' : 'toast err';
      toast.textContent = r.ok ? `${name}: watched again` : `${name}: ${j.error || r.status}`;
    }
  } catch {
    if (toast) { toast.className = 'toast err'; toast.textContent = `${name}: no connection`; }
  }
}

// ------------------------------------------------------------------ diagnostic
function renderDiagnostic(s) {
  const e = s.engine;
  const kv = $('engine');
  kv.replaceChildren();
  for (const [k, v] of [['Name', e.name], ['Version', e.version], ['Uptime', dur(e.uptimeSec)], ['Plugins', (e.enabled || []).join(', ') || 'none'], ['Hardware', e.simulate ? 'simulated' : 'real'], ['Causes queued', s.causes?.queued ?? 0]]) {
    kv.append(el('dt', null, k), el('dd', null, v));
  }

  // Inputs (engine v2): every input a plugin provides, its current value and who reads it.
  const shown = (i) => {
    if (i.value === null || i.value === undefined) return '—';
    if (i.kind === 'logic') return i.value ? '1 (active)' : '0';
    const v = typeof i.value === 'object' ? JSON.stringify(i.value) : String(i.value);
    const text = v.length > 48 ? `${v.slice(0, 47)}…` : v; // long syslog lines would push the column wide
    return i.unit ? `${text} ${i.unit}` : text;
  };
  $('inputs').replaceChildren(table(['Input', 'Kind', 'Value', 'Updated', 'State', 'Used by'], (s.inputs ?? []).map((i) => [
    { text: i.id, cls: null }, i.kind, { text: shown(i), cls: i.kind === 'value' ? 'value' : null }, ago(i.updatedAt),
    i.stale ? { text: `stale${i.why ? `: ${i.why}` : ''}`, cls: 'stale' } : { text: i.updatedAt ? 'ok' : 'waiting', cls: i.updatedAt ? 'yes' : 'no' },
    (i.usedBy ?? []).join(', ') || '—',
  ])));

  const sip = $('sip');
  sip.replaceChildren();
  if (!s.sip) sip.append(el('p', 'muted', 'SIP disabled'));
  else {
    const regs = s.sip.registrations ?? [];
    const calls = s.sip.calls ?? (s.sip.call ? [s.sip.call] : []);
    const phones = s.sip.phones ?? [];
    sip.append(table(['Phone', 'AOR (aliases)', 'State', 'Contact', 'Expires'], phones.map((p) => {
      const r = regs.find((x) => x.aor === (p.aor ?? p.user));
      return [p.name, `${p.aor ?? p.user}${p.aliases?.length ? ` (${p.aliases.join(', ')})` : ''}`, { text: s.phones?.[p.name] ?? (p.registered ? 'idle' : 'unavailable'), cls: p.registered ? 'yes' : 'no' }, r ? `${r.contact}${r.via === 'lan' ? ' (LAN)' : ''}` : '—', r ? `${r.expiresInSec}s` : '—'];
    })));
    const trunks = s.sip.trunks ?? [];
    if (trunks.length) {
      sip.append(table(['Trunk', 'Account', 'Registered', 'Expires', 'Password'], trunks.map((t) => [
        t.name, `${t.user}@${t.host}${t.ip && t.ip !== t.host ? ` (${t.ip})` : ''}`,
        { text: t.register === false ? 'not registering' : t.registered ? 'yes' : `no${t.lastStatus ? ` (${t.lastStatus})` : ''}`, cls: t.registered || t.register === false ? 'yes' : 'no' },
        t.expiresInSec !== null && t.expiresInSec !== undefined ? `${t.expiresInSec}s` : '—', t.password ? 'set' : 'not set',
      ])));
    }
    const strays = regs.filter((r) => !phones.some((p) => (p.aor ?? p.user) === r.aor)); // registered, but no phone row
    if (strays.length) sip.append(el('p', 'muted', `Also registered (no phone row): ${strays.map((r) => r.aor).join(', ')}`));
    if (!calls.length) sip.append(el('p', 'muted', 'No call'));
    for (const c of calls) {
      sip.append(el('p', 'yes', `${c.phone ?? 'phone'}: ${c.direction} ${c.state}, ${c.digits}${c.owner ? `, owner ${c.owner}` : ''}${c.answeredSec !== null ? `, ${c.answeredSec}s` : ''}`));
    }
  }

  const mail = $('mail');
  mail.replaceChildren();
  if (!s.mail.enabled) mail.append(el('p', 'muted', 'Email disabled (or simulated)'));
  else mail.append(table(['From', 'Subject', 'To', 'Tries', 'Next try'], s.mail.pending.map((m) => [m.account ?? '', m.subject, m.to, { text: m.attempts, cls: 'num' }, new Date(m.nextAt).toLocaleTimeString()])));

  renderNames(s.names ?? []);

  const lists = Object.entries(s.rm?.effectLists ?? {}).sort((a, b) => a[1].priority - b[1].priority || a[0].localeCompare(b[0]));
  // A narrow column per channel (vertical heading), in config order; only channels some list uses.
  const used = new Set(lists.flatMap(([, l]) => l.subChannels ?? []));
  const chCols = [...(s.rm?.channelOrder ?? []).filter((c) => used.has(c)), ...[...used].filter((c) => !(s.rm?.channelOrder ?? []).includes(c))];
  const MARK = { running: '●', releasing: '◐', pending: '○', done: '▪' };
  const lt = table(['Effect list', 'State', 'Priority', ...chCols, ''],
    lists.map(([n, l]) => [n, { text: l.state, cls: `state-${l.state}` }, { text: l.priority, cls: 'num' },
      ...chCols.map((c) => {
        const subs = (l.subChannels ?? []).map((ch, i) => [ch, i]).filter(([ch]) => ch === c).map(([, i]) => l.subs[i]);
        const live = subs.find((st) => st !== 'done');
        return { text: subs.map((st) => MARK[st] ?? '?').join(''), cls: `ch-cell${live ? ` state-${live === 'running' ? 'active' : live}` : ''}` };
      }), '']));
  lt.classList.add('ch-grid');
  lt.querySelectorAll('thead th').forEach((th, i) => {
    if (i < 3 || i >= 3 + chCols.length) return;
    th.className = 'ch-head';
    th.replaceChildren(el('span', null, chCols[i - 3]));
    th.title = chCols[i - 3];
  });
  lt.querySelectorAll('tbody tr').forEach((tr, i) => {
    const l = lists[i][1];
    chCols.forEach((c, k) => {
      const td = tr.children[3 + k];
      const subs = (l.subChannels ?? []).map((ch, j) => [ch, j]).filter(([ch]) => ch === c);
      if (subs.length) td.title = `${lists[i][0]} → ${c}: ${subs.map(([, j]) => `sub-effect ${j + 1} ${l.subs[j] === 'done' ? 'idle' : l.subs[j]}`).join(', ')}`;
    });
  });
  // A Cancel button on every list that is running or waiting.
  lt.querySelectorAll?.('tbody tr').forEach((tr, i) => {
    const [n, l] = lists[i];
    if (l.state === 'inactive') return;
    const b = el('button', 'small', 'Cancel');
    b.type = 'button';
    b.addEventListener('click', () => cancelList(n));
    tr.lastChild.append(b);
  });
  $('lists').replaceChildren(lt, el('p', 'muted ch-legend', 'One mark per sub-effect on that channel: ● running · ◐ releasing · ○ waiting for the channel · ▪ idle. Hover a mark for its sub-effect.'));

  const ch = Object.entries(s.rm?.channels ?? {});
  $('channels').replaceChildren(table(['Channel', 'Held by', 'Queue'],
    ch.map(([n, c]) => [n, c.holders.map((h) => `${h.sub}${h.releasing ? ' (releasing)' : ''}`).join(', ') || '—', c.queue.join(', ') || '—'])));

  // Cause sections (type, active) and, separately, the cause names they emitted (CauseManager
  // keeps its counters per emitted name).
  const sections = Object.entries(s.causes?.sections ?? {}).sort((a, b) => a[0].localeCompare(b[0]));
  const emitted = Object.entries(s.causes?.causes ?? {}).sort((a, b) => String(b[1].lastFired ?? '').localeCompare(String(a[1].lastFired ?? '')));
  $('causes').replaceChildren(
    table(['Cause section', 'Type', 'Active'], sections.map(([n, c]) => [n, c.type, { text: c.active ? 'yes' : 'no', cls: c.active ? 'yes' : 'no' }])),
    el('h2', 'sub', 'Emitted'),
    table(['Cause', 'Fired', 'Unmapped', 'Last fired'], emitted.map(([n, st]) => [n, { text: st.fired, cls: 'num' }, { text: st.unmapped || '', cls: 'num' }, ago(st.lastFired)])),
    // The engine's own causes (decisions.md 2026-12-04): always listed, fired or not, so they can be found and mapped.
    el('h2', 'sub', 'Engine events — causes the engine fires itself (map them on the Config page)'),
    table(['Cause', 'When', 'Fired', 'Last fired'], (s.causes?.engineEvents ?? []).map((e) => {
      const st = s.causes?.causes?.[e.name];
      return [e.name, { text: e.help, cls: 'wrap' }, { text: st?.fired ?? 0, cls: 'num' }, st ? ago(st.lastFired) : '—'];
    })),
  );
}

// ------------------------------------------------------------------ admin
let adminRows = [];
async function loadAdmin() {
  try {
    await buildAdmin();
  } catch (err) {
    $('admin').replaceChildren(el('p', 'toast err', `Could not load the cause list: ${err.message}`));
  }
}
async function buildAdmin() {
  // By origin, never relative: a page opened as http://user:pass@host/ can't fetch relative URLs.
  const r = await fetch(new URL('/api/admin/causes', location.origin), { credentials: 'same-origin' });
  if (!r.ok) {
    $('admin').replaceChildren(el('p', 'toast err', r.status === 404 ? 'Admin is off: no adminPassword in the secrets file.' : `Error ${r.status}`));
    return;
  }
  adminRows = await r.json();
  // Actions first, so they're on screen however wide the table gets.
  const t = table(['', 'Cause', 'Watching', 'Section', 'Type', 'Effect list', 'State'],
    adminRows.map((c) => ['', c.cause, '', c.section ?? '—', c.type, (c.effectLists?.length ? c.effectLists.join(', ') : c.effectList) ?? '(unmapped)', '']));
  t.classList.add('admin-table');
  t.querySelectorAll('tbody tr').forEach((tr, i) => {
    const c = adminRows[i];
    tr.dataset.text = `${c.cause} ${c.section ?? ''} ${c.effectList ?? ''} ${c.type}`.toLowerCase();
    tr.dataset.list = c.effectList ?? '';
    tr.dataset.cause = c.cause;
    tr.dataset.section = c.section ?? '';
    tr.children[6].className = 'state';
    const actions = tr.firstChild;
    actions.className = 'actions';
    const fire = el('button', 'small', 'Fire');
    fire.type = 'button';
    fire.addEventListener('click', () => forceEmit(c.cause, tr));
    actions.append(fire);
    // Switched off by a script (e.g. a problem waiting for its fix): watch it again now.
    const watch = el('button', 'small', 'Watch');
    watch.type = 'button';
    watch.hidden = true;
    watch.dataset.watch = c.cause;
    watch.addEventListener('click', () => clearLatch(c.cause));
    actions.append(' ', watch);
    if (c.effectList) {
      const stop = el('button', 'small stop-small', 'Stop');
      stop.type = 'button';
      stop.hidden = true;
      stop.dataset.stopFor = c.effectList;
      stop.addEventListener('click', () => cancelList(c.effectList));
      actions.append(' ', stop);
    }
  });
  $('admin').replaceChildren(t);
  if (last) renderAdminStates(last);
  filterAdmin();
}
function filterAdmin() {
  const f = $('adminFilter').value.trim().toLowerCase();
  for (const tr of document.querySelectorAll('#admin tbody tr')) tr.hidden = Boolean(f) && !tr.dataset.text.includes(f);
}
function renderAdminStates(s) {
  const lists = s.rm?.effectLists ?? {};
  // Watching: is this cause switched on? Off with "until <fix>" = a problem already seen, waiting for its
  // fix; "not yet — watched after <problem>" = a fix that starts off (startsOff) and is watched only while
  // its problem stands (the problem named from the scripts' DEACTIVATE_CAUSE … UNTIL CAUSE lines).
  const off = new Set(s.causes?.deactivated ?? []);
  const waiting = new Map((s.causes?.latched ?? []).map((x) => [x.name, x]));
  const resting = new Set(s.causes?.startsOff ?? []);
  for (const tr of document.querySelectorAll('#admin tbody tr')) {
    const cause = tr.dataset.cause;
    const sectionOn = !tr.dataset.section || s.causes?.sections?.[tr.dataset.section]?.active !== false;
    const latch = waiting.get(cause) ?? waiting.get(tr.dataset.section);
    const w = tr.children[2];
    const fixFor = (s.causes?.latched ?? []).filter((x) => x.waitingFor === cause).map((x) => x.name);
    const problems = s.causes?.fixes?.[cause] ?? [];
    if (latch) w.textContent = `no — until ${latch.waitingFor ?? 'switched on'}`;
    else if (fixFor.length && !off.has(cause)) w.textContent = fixFor.length === 1 ? `yes — ends ${fixFor[0]}'s wait` : `yes — ends the wait of ${fixFor.join(', ')}`;
    else if (!sectionOn) w.textContent = 'no — section off';
    else if (off.has(cause) && resting.has(cause)) w.textContent = problems.length ? `not yet — watched after ${problems.join(' or ')}` : 'not yet — starts off';
    else if (off.has(cause)) w.textContent = 'no';
    else w.textContent = 'yes';
    w.className = latch || (!sectionOn) || (off.has(cause) && !resting.has(cause)) ? 'no' : off.has(cause) ? 'muted' : 'yes';
    const watchBtn = tr.querySelector('button[data-watch]');
    if (watchBtn) watchBtn.hidden = !latch;
    const st = tr.dataset.list ? lists[tr.dataset.list]?.state ?? '' : '';
    const cell = tr.children[6];
    cell.textContent = st;
    cell.className = `state state-${st}`;
    const stop = tr.querySelector('button[data-stop-for]');
    if (stop) stop.hidden = !(st === 'active' || st === 'waiting');
  }
}
/** Fire a cause; the result shows in the row itself (and in the line at the top). */
async function forceEmit(cause, tr) {
  const toast = $('toast');
  let text;
  let bad = false;
  try {
    const r = await post(`/api/admin/emit/${encodeURIComponent(cause)}`);
    const j = await r.json().catch(() => ({}));
    bad = !r.ok || j.result === 'suppressed';
    text = r.ok ? describeResult(j) : `${j.error || 'HTTP ' + r.status}`;
  } catch (err) {
    bad = true;
    text = `failed: ${err.message}`;
  }
  toast.className = bad ? 'toast err' : 'toast';
  toast.textContent = `${cause}: ${text}`;
  if (tr) {
    let note = tr.querySelector('.row-note');
    if (!note) {
      note = el('span', 'row-note');
      tr.firstChild.append(note);
    }
    note.className = bad ? 'row-note err' : 'row-note';
    note.textContent = text;
    clearTimeout(note.timer);
    note.timer = setTimeout(() => { note.textContent = ''; }, 8000);
  }
}

// ------------------------------------------------------------------ live log
const LEVELS = { DEBUG: 10, INFO: 20, WARN: 30, ERROR: 40 };
const MAX_LINES = 500;
let paused = false;
const held = [];
function lineMatches(entry, text) {
  if (LEVELS[entry.level] < LEVELS[$('logLevel').value]) return false;
  const f = $('logFilter').value.trim().toLowerCase();
  return !f || text.toLowerCase().includes(f);
}
function addLog(entry) {
  if (paused) {
    held.push(entry);
    return;
  }
  const { ts, level, event, ...rest } = entry;
  const text = JSON.stringify(rest);
  const li = el('li', level);
  li.dataset.text = `${event} ${text}`;
  li.dataset.level = level;
  li.append(el('span', 't', new Date(ts).toLocaleTimeString()), el('span', 'ev', event), el('span', null, text));
  li.hidden = !lineMatches(entry, li.dataset.text);
  const list = $('log');
  const atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 8;
  list.append(li);
  while (list.children.length > MAX_LINES) list.firstChild.remove();
  if (atBottom) list.scrollTop = list.scrollHeight;
}
function refilter() {
  for (const li of $('log').children) li.hidden = !lineMatches({ level: li.dataset.level }, li.dataset.text);
}

if (page === 'diagnostic') {
  $('logLevel').addEventListener('change', refilter);
  $('logFilter').addEventListener('input', refilter);
  $('logPause').addEventListener('click', () => {
    paused = !paused;
    $('logPause').textContent = paused ? 'Resume' : 'Pause';
    if (!paused) for (const e of held.splice(0)) addLog(e);
  });
  $('logClear').addEventListener('click', () => $('log').replaceChildren());
  // Restart the engine (decisions.md 2026-12-04): click twice within 4 s — no browser dialog. The
  // admin login applies (the browser asks once); the page reconnects by itself when it is back.
  let armed = null;
  $('restart').addEventListener('click', async () => {
    const btn = $('restart');
    const say = (t) => { $('restartNote').textContent = t; };
    if (!armed) {
      btn.textContent = 'Click again to restart';
      armed = setTimeout(() => { armed = null; btn.textContent = 'Restart the engine'; }, 4000);
      return;
    }
    clearTimeout(armed);
    armed = null;
    btn.textContent = 'Restart the engine';
    try {
      const r = await post('/api/admin/restart');
      const j = await r.json().catch(() => ({}));
      say(r.ok ? 'Restarting… the lights and sound stop for about 10 seconds; this page reconnects by itself.'
        : r.status === 401 ? 'Not restarted: the admin login is needed.' : `Not restarted: ${j.error ?? r.status}`);
    } catch {
      say('Not restarted: the box did not answer.');
    }
  });
}

if (page === 'admin') {
  $('adminFilter').addEventListener('input', filterAdmin);
  loadAdmin();
}

connect();

// /diagnostic "Names for scripts": grouped, filtered by #namesFilter (redrawn with every status).
let lastNames = [];
function renderNames(names) {
  lastNames = names;
  const box = document.getElementById('names');
  if (!box) return;
  const q = (document.getElementById('namesFilter')?.value ?? '').trim().toLowerCase();
  const rows = names.filter((n) => !q || n.name.toLowerCase().includes(q) || n.group.toLowerCase().includes(q));
  box.replaceChildren(rows.length ? table(['', 'Name', 'Value now'], rows.map((n, i) => [i && rows[i - 1].group === n.group ? '' : n.group, { text: n.name, cls: 'mono' }, { text: String(n.value), cls: 'mono' }]))
    : el('p', 'muted', q ? 'No name matches.' : 'No names yet.'));
}
document.getElementById('namesFilter')?.addEventListener('input', () => renderNames(lastNames));

// /diagnostic Graphs (decisions.md 2026-12-08): the data logs a [plugin.file] graph row shows, one at a
// time (a radio button each), drawn from the file as it stands. Redrawn every minute and on resize.
if (page === 'diagnostic') {
  const SVG = 'http://www.w3.org/2000/svg';
  const svgEl = (tag, attrs) => {
    const e = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs ?? {})) e.setAttribute(k, v);
    return e;
  };
  const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private window */ } } };
  let graphs = [];
  let current = null; // the drawn graph's data
  const chosen = () => document.querySelector('input[name="graph"]:checked')?.value ?? null;

  /** About n round steps covering [lo, hi]. */
  const ticks = (lo, hi, n = 5) => {
    const span = hi - lo || 1;
    const raw = span / n;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((s) => s * mag).find((s) => s >= raw);
    const out = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Number(v.toPrecision(12)));
    return out;
  };
  const pad2 = (n) => String(n).padStart(2, '0');
  const timeLabel = (ms, span) => {
    const d = new Date(ms);
    const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    return span > 2 * 86400000 ? `${d.getMonth() + 1}/${d.getDate()}${span < 10 * 86400000 ? ` ${hm}` : ''}` : hm;
  };
  const fmtY = (v) => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : String(Number(v.toFixed(3))));

  function draw() {
    const box = $('graph');
    box.replaceChildren();
    $('graphTable').replaceChildren();
    if (!current) return;
    const g = current;
    const spanH = Number($('graphSpan').value);
    let pts = g.points;
    if (g.axis === 'time' && spanH > 0) {
      const since = Date.now() - spanH * 3600000;
      pts = pts.filter((p) => p[0] >= since);
    }
    $('graphSpan').disabled = g.axis !== 'time';
    const notes = [];
    if (g.error) notes.push(g.error);
    else notes.push(`${pts.length} point${pts.length === 1 ? '' : 's'} from ${g.file}`);
    if (g.skipped) notes.push(`${g.skipped} line${g.skipped === 1 ? '' : 's'} without a number skipped`);
    if (g.axis === 'line' && g.points.length) notes.push('X: the lines in order');
    $('graphNote').textContent = notes.join(' · ');
    if (!pts.length) {
      box.append(el('p', 'muted', g.error ? 'Nothing to draw yet.' : 'No readings in this span.'));
      return;
    }

    if (!box.clientWidth) return; // folded: drawn when it opens (the ResizeObserver below)
    const W = Math.max(280, box.clientWidth), H = 260;
    const m = { l: 48, r: 12, t: 10, b: 26 };
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    let x0 = Math.min(...xs), x1 = Math.max(...xs);
    if (g.axis === 'time' && spanH > 0) { x1 = Math.max(x1, Date.now()); x0 = Math.min(x0, x1 - spanH * 3600000); }
    if (x0 === x1) { x0 -= 1; x1 += 1; }
    let y0 = Math.min(...ys), y1 = Math.max(...ys);
    const yPad = (y1 - y0) * 0.08 || Math.abs(y0) * 0.05 || 1;
    y0 -= yPad; y1 += yPad;
    const yt = ticks(y0, y1);
    y0 = Math.min(y0, yt[0]); y1 = Math.max(y1, yt[yt.length - 1]);
    const X = (v) => m.l + ((v - x0) / (x1 - x0)) * (W - m.l - m.r);
    const Y = (v) => m.t + (1 - (v - y0) / (y1 - y0)) * (H - m.t - m.b);

    const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${g.label}${g.unit ? ` (${g.unit})` : ''}` });
    for (const v of yt) {
      svg.append(svgEl('line', { class: 'grid', x1: m.l, x2: W - m.r, y1: Y(v), y2: Y(v) }));
      const t = svgEl('text', { class: 'axis', x: m.l - 6, y: Y(v) + 4, 'text-anchor': 'end' });
      t.textContent = fmtY(v);
      svg.append(t);
    }
    if (g.unit) {
      const u = svgEl('text', { class: 'axis', x: m.l - 6, y: m.t - 0, 'text-anchor': 'end' });
      u.textContent = g.unit;
      svg.append(u);
    }
    // X ticks: times, numbers or line numbers.
    const nx = Math.max(2, Math.floor((W - m.l - m.r) / 90));
    let xt;
    if (g.axis === 'time') {
      const steps = [60, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 172800, 604800].map((s) => s * 1000);
      const step = steps.find((s) => (x1 - x0) / s <= nx) ?? 604800000;
      const off = new Date(x0).getTimezoneOffset() * 60000; // round to local hours / days
      xt = [];
      for (let v = Math.ceil((x0 - off) / step) * step + off; v <= x1; v += step) xt.push(v);
    } else {
      xt = ticks(x0, x1, nx).filter((v) => v >= x0 && v <= x1 && (g.axis !== 'line' || Number.isInteger(v)));
    }
    for (const v of xt) {
      const t = svgEl('text', { class: 'axis', x: X(v), y: H - 6, 'text-anchor': 'middle' });
      t.textContent = g.axis === 'time' ? timeLabel(v, x1 - x0) : String(v);
      svg.append(t);
    }
    // The line, broken where the log has a gap (the engine was off): more than 5× the usual spacing.
    const gaps = xs.slice(1).map((v, i) => v - xs[i]).filter((d) => d > 0).sort((a, b) => a - b);
    const usual = gaps.length ? gaps[Math.floor(gaps.length / 2)] : Infinity;
    let d = '';
    pts.forEach((p, i) => { d += `${i && p[0] - pts[i - 1][0] <= usual * 5 ? 'L' : 'M'}${X(p[0]).toFixed(1)},${Y(p[1]).toFixed(1)}`; });
    svg.append(svgEl('path', { class: 'series', d }));
    if (pts.length === 1) svg.append(svgEl('circle', { class: 'dot', cx: X(pts[0][0]), cy: Y(pts[0][1]), r: 4 }));

    // Hover: crosshair, a dot on the nearest reading, its value and X.
    const cross = svgEl('line', { class: 'cross', y1: m.t, y2: H - m.b, visibility: 'hidden' });
    const dot = svgEl('circle', { class: 'dot', r: 4, visibility: 'hidden' });
    svg.append(cross, dot);
    const tip = el('div', 'tip');
    tip.hidden = true;
    const hit = svgEl('rect', { x: m.l, y: m.t, width: W - m.l - m.r, height: H - m.t - m.b, fill: 'transparent' });
    svg.append(hit);
    const show = (ev) => {
      const r = svg.getBoundingClientRect();
      const px = ((ev.clientX - r.left) / r.width) * W;
      const xv = x0 + ((px - m.l) / (W - m.l - m.r)) * (x1 - x0);
      let lo = 0, hi = pts.length - 1;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (pts[mid][0] < xv) lo = mid; else hi = mid; }
      const p = Math.abs(pts[lo][0] - xv) <= Math.abs(pts[hi][0] - xv) ? pts[lo] : pts[hi];
      const cx = X(p[0]), cy = Y(p[1]);
      cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.setAttribute('visibility', 'visible');
      dot.setAttribute('cx', cx); dot.setAttribute('cy', cy); dot.setAttribute('visibility', 'visible');
      tip.replaceChildren(el('b', null, `${p[1]}${g.unit ? ` ${g.unit}` : ''}`), document.createTextNode(`  ${g.axis === 'line' ? `line ${p[0]}` : p[2]}`));
      tip.hidden = false;
      tip.style.left = `${(cx / W) * r.width}px`;
      tip.style.top = `${(cy / H) * r.height}px`;
    };
    const hide = () => { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); tip.hidden = true; };
    hit.addEventListener('pointermove', show);
    hit.addEventListener('pointerdown', show);
    hit.addEventListener('pointerleave', hide);
    box.append(svg, tip);

    const last = pts.slice(-50).reverse();
    $('graphTable').replaceChildren(table([g.axis === 'line' ? 'Line' : 'X', `${g.label}${g.unit ? ` (${g.unit})` : ''}`],
      last.map((p) => [g.axis === 'line' ? p[0] : p[2], { text: String(p[1]), cls: 'num' }])));
  }

  async function loadGraph() {
    const key = chosen();
    if (!key) return;
    try {
      const r = await fetch(new URL(`/api/graphs/${encodeURIComponent(key)}`, location.origin), { credentials: 'same-origin' });
      current = r.ok ? await r.json() : { label: key, file: '', points: [], error: `not read (${r.status})` };
    } catch {
      current = { label: key, file: '', points: [], error: 'the box did not answer' };
    }
    if (chosen() === key) draw();
  }

  async function loadGraphs() {
    try {
      const r = await fetch(new URL('/api/graphs', location.origin), { credentials: 'same-origin' });
      graphs = r.ok ? (await r.json()).graphs ?? [] : [];
    } catch {
      graphs = [];
    }
    $('graphsCard').hidden = !graphs.length;
    if (!graphs.length) return;
    const pick = $('graphPick');
    const want = store.get('cee.graph');
    const sel = graphs.some((g) => g.key === want) ? want : graphs[0].key;
    pick.replaceChildren(...graphs.map((g) => {
      const lab = el('label');
      const inp = el('input');
      inp.type = 'radio';
      inp.name = 'graph';
      inp.value = g.key;
      inp.checked = g.key === sel;
      inp.addEventListener('change', () => { store.set('cee.graph', g.key); current = null; draw(); loadGraph(); });
      lab.append(inp, document.createTextNode(g.label));
      return lab;
    }));
    const span = store.get('cee.graphSpan');
    if (span !== null && [...$('graphSpan').options].some((o) => o.value === span)) $('graphSpan').value = span;
    loadGraph();
  }

  $('graphSpan').addEventListener('change', () => { store.set('cee.graphSpan', $('graphSpan').value); draw(); });
  $('graphRefresh').addEventListener('click', loadGraph);
  // Redraw at the new width: a window resize, or the card opened (a folded card has no width).
  let resizeTimer = null;
  let lastW = 0;
  new ResizeObserver(() => {
    const w = $('graph').clientWidth;
    if (w === lastW) return;
    lastW = w;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(draw, w && !$('graph').childElementCount ? 0 : 150);
  }).observe($('graph'));
  setInterval(() => { if (!document.hidden && graphs.length) loadGraph(); }, 60000);
  loadGraphs();
}
