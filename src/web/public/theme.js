// CEE web UI — the look set on /style, applied on every page: the header name and the background
// image (GET /api/style). Also keeps --bar-h at the sticky header's height, so other sticky bits
// (toasts, the config bar) sit just under it.
'use strict';

(() => {
  const root = document.documentElement;
  const bar = document.querySelector('.bar');
  const setBarH = () => bar && root.style.setProperty('--bar-h', `${bar.offsetHeight}px`);
  setBarH();
  if (bar && 'ResizeObserver' in window) new ResizeObserver(setBarH).observe(bar);

  /** Apply a style ({ title, background, mode }); /style calls this for its live preview too. */
  window.applyStyle = (s) => {
    window.CEE_TITLE = s.title;
    const h = document.getElementById('title');
    if (h) h.textContent = s.title;
    // "CEE Control" → "<name> Control": the page's own word stays.
    const word = document.title.replace(/^CEE\s*/, '').replace(/^.*\s(?=\S+$)/, '');
    document.title = word && word !== document.title ? `${s.title} ${word}` : s.title;
    const b = document.body;
    b.classList.toggle('has-bg', Boolean(s.background));
    b.classList.toggle('bg-tile', Boolean(s.background) && s.mode !== 'cover');
    b.classList.toggle('bg-cover', Boolean(s.background) && s.mode === 'cover');
    b.style.backgroundImage = s.background ? `url("/style/${encodeURIComponent(s.background)}")` : '';
    b.style.setProperty('--glass', String(s.opacity ?? 0.6)); // how solid the boxes are over the picture
  };

  // The last style seen is remembered in this browser and applied at once, so switching pages doesn't
  // flash the plain look while /api/style is fetched; the fetch then brings any change.
  const KEY = 'cee.style';
  if (document.body.dataset.page !== 'style') { // /style loads and previews it itself
    try {
      const cached = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (cached) window.applyStyle(cached);
    } catch { /* no storage: fetch only */ }
  }
  // Fold boxes: on a page with several boxes (.card, or a Control button .group), the box's title
  // opens and closes it; this browser remembers each box per page. Boxes start folded (data-fold="open" in
  // the HTML = starts open). Boxes the pages draw later (Control groups, Config cards) are picked up too.
  const FOLD = `cee.fold.${document.body.dataset.page || 'page'}.`;
  const foldGet = (k) => { try { return localStorage.getItem(FOLD + k); } catch { return null; } };
  const foldSet = (k, v) => { try { localStorage.setItem(FOLD + k, v); } catch { /* ignore */ } };
  function foldBox(box) {
    if (box.dataset.foldReady || box.dataset.fold === 'never') return;
    const head = box.firstElementChild;
    if (!head || !(head.matches('h2') || head.classList.contains('cfg-head'))) return;
    const siblings = box.parentElement ? [...box.parentElement.children].filter((c) => c.matches('.card, .group')) : [];
    if (siblings.length < 2) return; // a page with one box: nothing to fold
    box.dataset.foldReady = '1';
    const key = box.dataset.text || head.textContent.trim();
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fold-btn';
    head.classList.add('fold-head');
    head.prepend(btn);
    const set = (closed, save) => {
      box.classList.toggle('folded', closed);
      btn.setAttribute('aria-expanded', String(!closed));
      btn.setAttribute('aria-label', `${closed ? 'Open' : 'Close'} ${key}`);
      if (save) foldSet(key, closed ? 'closed' : 'open');
    };
    // Folded unless this browser opened it before (owner, 2026-11-19); a box showing an error opens.
    const saved = foldGet(key);
    const hasError = Boolean(box.querySelector('.fld-err:not(:empty), .flash')) || box.classList.contains('flash');
    set(hasError ? false : saved ? saved === 'closed' : box.dataset.fold !== 'open', false);
    const toggle = () => set(!box.classList.contains('folded'), true);
    btn.addEventListener('click', (e) => { e.stopPropagation(); toggle(); });
    if (head.matches('h2')) head.addEventListener('click', toggle); // the whole title; Config cards: the arrow only
  }
  const foldAll = () => document.querySelectorAll('main .card, main .group').forEach(foldBox);
  foldAll();
  let foldQueued = false;
  new MutationObserver(() => {
    if (foldQueued) return;
    foldQueued = true;
    requestAnimationFrame(() => { foldQueued = false; foldAll(); });
  }).observe(document.querySelector('main') || document.body, { childList: true, subtree: true });

  fetch('/api/style', { credentials: 'same-origin' })
    .then((r) => (r.ok ? r.json() : null))
    .then((s) => {
      if (!s) return;
      try { localStorage.setItem(KEY, JSON.stringify({ title: s.title, background: s.background, mode: s.mode, opacity: s.opacity })); } catch { /* ignore */ }
      if (document.body.dataset.page === 'style') return;
      window.CEE_STYLE = s;
      window.applyStyle(s);
    })
    .catch(() => {}); // no style: the plain look
})();
