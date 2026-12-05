// CEE web UI — /style: the header name and the background image. Changes preview on this page
// at once (theme.js applyStyle); Save writes style.json on the Pi (POST /api/admin/style).
'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  let saved = null; // the style as on the Pi
  let draft = null; // { title, background, mode } being edited

  const toast = (text, err = false) => { $('toast').textContent = text; $('toast').className = err ? 'toast err' : 'toast'; };
  const same = (a, b) => a.title === b.title && a.background === b.background && a.mode === b.mode && a.opacity === b.opacity;
  /** What the pages would show for this draft (an empty name → the engine's name). */
  const shown = (d) => ({ ...d, title: d.title.trim() || saved.defaultTitle });

  function refresh() {
    const dirty = !same(draft, { title: saved.titleSet ? saved.title : '', background: saved.background, mode: saved.mode, opacity: saved.opacity });
    $('opacityVal').textContent = `${Math.round(draft.opacity * 100)} %`;
    $('dirty').textContent = dirty ? 'unsaved changes' : 'no changes';
    $('save').disabled = !dirty;
    $('revert').disabled = !dirty;
    window.applyStyle(shown(draft));
    for (const b of document.querySelectorAll('.style-thumb')) b.setAttribute('aria-pressed', String(b.dataset.image === draft.background));
  }

  function thumb(name, label) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'style-thumb';
    b.dataset.image = name;
    const sw = document.createElement('span');
    sw.className = 'sw';
    if (name) sw.style.backgroundImage = `url("/style/${encodeURIComponent(name)}")`;
    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.textContent = label;
    b.append(sw, nm);
    b.addEventListener('click', () => { draft.background = name; refresh(); });
    return b;
  }

  function render(s) {
    saved = s;
    draft = { title: s.titleSet ? s.title : '', background: s.background, mode: s.mode, opacity: s.opacity };
    $('opacity').value = String(Math.round(s.opacity * 100));
    $('name').value = draft.title;
    $('name').placeholder = s.defaultTitle;
    $('nameHint').textContent = `Empty: the engine's name from the config (“${s.defaultTitle}”).`;
    for (const r of document.querySelectorAll('input[name="mode"]')) r.checked = r.value === draft.mode;
    const grid = $('images');
    grid.replaceChildren(thumb('', 'None'), ...s.images.map((n) => thumb(n, n)));
    if (!s.images.length) {
      const p = document.createElement('p');
      p.className = 'muted';
      p.textContent = 'No images yet: upload one, or copy it into the web folder on the Pi.';
      grid.append(p);
    }
    refresh();
  }

  async function call(url, opts) {
    const r = await fetch(new URL(url, location.origin), { credentials: 'same-origin', ...opts });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j;
  }

  async function load() {
    try {
      render(await call('/api/style'));
    } catch (err) {
      toast(`Couldn't load the style: ${err.message}`, true);
    }
  }

  $('name').addEventListener('input', () => { draft.title = $('name').value; refresh(); });
  for (const r of document.querySelectorAll('input[name="mode"]')) r.addEventListener('change', () => { draft.mode = r.value; refresh(); });
  $('opacity').addEventListener('input', () => { draft.opacity = Number($('opacity').value) / 100; refresh(); });
  $('revert').addEventListener('click', () => { render(saved); toast(''); });
  $('save').addEventListener('click', async () => {
    try {
      $('save').disabled = true;
      render(await call('/api/admin/style', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft) }));
      toast('Saved: every page uses it from its next load.');
    } catch (err) {
      toast(`Not saved: ${err.message}`, true);
      refresh();
    }
  });
  $('upload').addEventListener('change', async () => {
    const f = $('upload').files[0];
    if (!f) return;
    const name = f.name.replace(/[^A-Za-z0-9 _.-]/g, '_').replace(/^[^A-Za-z0-9_]+/, '');
    try {
      const keep = draft;
      const s = await call(`/api/admin/style/image?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'Content-Type': f.type || 'application/octet-stream' }, body: f });
      render(s);
      draft = { ...keep, background: name }; // keep the edits so far, and pick the new image
      $('name').value = draft.title;
      for (const r of document.querySelectorAll('input[name="mode"]')) r.checked = r.value === draft.mode;
      $('opacity').value = String(Math.round(draft.opacity * 100));
      refresh();
      toast(`Uploaded ${name}: Save to use it on every page.`);
    } catch (err) {
      toast(`Upload failed: ${err.message}`, true);
    }
    $('upload').value = '';
  });
  load();
})();
