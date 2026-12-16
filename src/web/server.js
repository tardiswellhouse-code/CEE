// Web UI and REST (spec §11 / §31, decisions.md 2026-11-16): node:http only — no Express, no ws.
//
//   GET  /                      → redirect to /control
//   GET  /control, /diagnostic  → pages (a fixed allow-list of files in ./public, read at start)
//   GET  /api/state             → JSON snapshot of the engine
//   GET  /events[?log=1]        → Server-Sent Events: `status` every second, `log` lines (the last
//                                 LOG_REPLAY replayed first) when ?log=1
//   POST /api/button/<section>  → fire a webui_button cause (the reply says fired / suppressed + why)
//   POST /api/cancel/<list>     → cancel a running effect list (normal end, with its RELEASE)
//   GET|POST /cause/<section>   → fire a rest cause (its httpMethod)
//   POST /api/admin/clear/<cause> → (admin) a cause a script switched off is watched again now
//   GET  /admin, /api/admin/causes, POST /api/admin/emit/<cause>   → password-protected (HTTP
//                                 Basic, [web_server] adminPassword from secrets.ini); a forced emit
//                                 skips the cause section's filters but not the effect list's rules.
//                                 No password configured → 404 (never open).
//   External API (open unless [api] auth = token → Authorization: Bearer <token>):
//   GET  /api/config            → what is configured (causes, effect lists, channels, buttons, REST)
//   GET  /api/state             → the live snapshot (also: phone idle / ringing / inCall / unavailable)
//   POST /api/causes/<cause>    → fire any cause as a real event; the reply says started / queued
//                                 (+ blockedBy) / suppressed (+ reason) / unmapped / pending
//   GET|POST /api/subscriptions, GET|DELETE /api/subscriptions/<id>   → webhooks (subscriptions.js)
//   Style (style.js): GET /api/style, GET /style/<image> → open (every page applies them);
//   GET /style (the page), POST /api/admin/style (JSON), POST /api/admin/style/image?name=<file>
//   (the image as the body, Content-Type image/*) → admin.
//
// Open on the home LAN by owner decision, so it guards against the two ways a web page you
// visit could reach it: the Host header must name this box (DNS rebinding), and button / REST
// POSTs must be Content-Type application/json (a cross-site form can't send that without a CORS
// preflight, which is never approved). Pages can't be framed (clickjacking). It binds only to
// [web_server] interface's IPv4 (wlan0 on the Pi) — never the phone segment — and retries every
// 30 s if that interface isn't up; when that address changes (another network) it moves to the new one. Errors in a handler → 500 + log, never a crash.

import http from 'node:http';
import https from 'node:https';
import { timingSafeEqual, createHash } from 'node:crypto';
import os from 'node:os';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { defaultHostnames } from '../lib/paths.js';
import { resolveAddress, isIpv4 } from '../lib/listen.js';
import { fileURLToPath } from 'node:url';
import { AOR_RE } from '../sip/credentials.js';
import { IMAGE_MAX, StyleError } from './style.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const PAGES = {
  '/control': ['control.html', 'text/html; charset=utf-8'],
  '/diagnostic': ['diagnostic.html', 'text/html; charset=utf-8'],
  '/system': ['diagnostic.html', 'text/html; charset=utf-8'], // the page's name since 2026-12-04 (/diagnostic kept for bookmarks)
  '/admin': ['admin.html', 'text/html; charset=utf-8'],
  '/config': ['config.html', 'text/html; charset=utf-8'],
  '/config.js': ['config.js', 'text/javascript; charset=utf-8'],
  '/style': ['style.html', 'text/html; charset=utf-8'],
  '/style.js': ['style.js', 'text/javascript; charset=utf-8'],
  '/theme.js': ['theme.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
};
export const BODY_LIMIT = 16 * 1024;
export const CONFIG_BODY_LIMIT = 1024 * 1024; // a whole config model
export const LOG_REPLAY = 200;
export const STATUS_MS = 1000;
const RETRY_MS = 30000;

/** Buttons and REST causes register here (src/causes/webui-button.js, rest.js). */
export function createWebRegistry() {
  return { buttons: new Map(), rests: new Map() };
}

/** IPv4 address of a network interface, or null. '' → 127.0.0.1 (development). */
export function interfaceAddress(name, nets = os.networkInterfaces()) {
  if (!name) return '127.0.0.1';
  return (nets[name] ?? []).find((a) => a.family === 'IPv4' || a.family === 4)?.address ?? null;
}

/**
 * @param {object} o
 * @param {{port: number, interface: string}} o.cfg   hardware.ini [web_server]
 * @param {ReturnType<typeof createWebRegistry>} o.registry
 * @param {() => object} o.getState
 * @param {object} o.logger            the engine logger (its tap() feeds the live log)
 * @param {string} [o.host]            bind address override (tests)
 */
export function createWebServer({ cfg, registry, getState, cancel = () => false, clear = () => false, adminCauses = () => [], forceEmit = async () => ({ result: 'unmapped' }),
  api = { auth: 'open' }, getConfig = () => ({}), fireCause = async () => ({ result: 'unknown' }), subs = null, config = null,
  discover = async () => null, sipCredentials = null, style = null, tls = null,
  restart = null, // () => void: the engine exits and systemd starts it again (null: not offered)
  graphs = null, // data-log graphs (src/plugins/file/graph.js): /api/graphs, the System page's Graphs card
  readMixer = null, // async (card) => { card, controls } | { error }: the config page's mixer editor
  logger, host = null, hostnames = defaultHostnames() }) {
  const log = logger.child({ module: 'web' });
  const files = {};
  const logRing = [];
  const clients = new Set(); // { res, log }
  // Listen rows (decisions.md 2026-12-04): one HTTP(S) server per row, all with the same handler. A row's
  // address is an IPv4 address, 0.0.0.0, or an interface name (followed when its address changes).
  // Tests pass `host`; the old interface / port settings still work (no rows: 127.0.0.1:8080, development).
  const rows = host !== null ? [{ key: 'test', address: host, port: cfg.port ?? 0 }]
    : cfg.listen?.length ? cfg.listen
      : [{ key: 'main', address: cfg.interface || '127.0.0.1', port: cfg.port ?? 8080 }];
  const listeners = rows.map((row) => ({ row, server: null, bound: null, retry: null })); // bound: { address, port }
  let statusTimer = null;
  let addrTimer = null;
  let untap = null;
  let stopped = false;

  // ------------------------------------------------------------ live log
  function onLogLine(line, entry) {
    if (entry.module === 'web' && entry.event === 'web.request') return; // don't echo our own noise
    logRing.push(line);
    if (logRing.length > LOG_REPLAY) logRing.shift();
    for (const c of clients) if (c.log) send(c.res, 'log', line);
  }

  // ------------------------------------------------------------ SSE
  function send(res, event, data) {
    res.write(`event: ${event}\ndata: ${data}\n\n`);
  }

  function broadcastStatus() {
    if (!clients.size) return;
    let json;
    try {
      json = JSON.stringify(getState());
    } catch (err) {
      return log.error('web.stateFailed', { err });
    }
    for (const c of clients) send(c.res, 'status', json);
  }

  function openEvents(req, res, url) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    const c = { res, log: url.searchParams.get('log') === '1' };
    clients.add(c);
    if (c.log) for (const line of logRing) send(res, 'log', line);
    send(res, 'status', JSON.stringify(getState()));
    if (!statusTimer) {
      statusTimer = setInterval(broadcastStatus, STATUS_MS);
      statusTimer.unref?.();
    }
    req.on('close', () => {
      clients.delete(c);
      if (!clients.size && statusTimer) {
        clearInterval(statusTimer);
        statusTimer = null;
      }
    });
  }

  // ------------------------------------------------------------ helpers
  function reply(res, status, body, type = 'application/json; charset=utf-8') {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(text) });
    res.end(text);
  }

  /** Read and discard the body (capped); resolves false if it was too big. */
  function drainBody(req) {
    return new Promise((resolve) => {
      let size = 0;
      let over = false;
      req.on('data', (d) => {
        size += d.length;
        if (size > BODY_LIMIT && !over) {
          over = true;
          resolve(false);
        }
      });
      req.on('end', () => { if (!over) resolve(true); });
      req.on('error', () => resolve(false));
    });
  }

  function hostAllowed(req) {
    const h = String(req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    const own = listeners.map((l) => l.bound?.address).filter(Boolean);
    // a 0.0.0.0 row answers on every address the box has
    const any = own.includes('0.0.0.0') && Object.values(os.networkInterfaces()).flat().some((a) => a?.address === h);
    return own.includes(h) || any || h === 'localhost' || h === '127.0.0.1' || hostnames.includes(h);
  }

  async function fire(entry, section, req, res, kind) {
    const ip = req.socket.remoteAddress;
    const r = await entry.fire(ip);
    log.info('web.fired', { kind, section, from: ip, ...r });
    if (r.result === 'inactive') return reply(res, 409, { ok: false, error: `cause ${section} is not active`, ...r });
    return reply(res, 200, { ok: true, section, ...r });
  }

  async function postGuard(req, res) {
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) {
      reply(res, 415, { ok: false, error: 'POST needs Content-Type: application/json' });
      return false;
    }
    if (!(await drainBody(req))) {
      reply(res, 413, { ok: false, error: 'body too large' });
      return false;
    }
    return true;
  }

  /** Read a JSON body (capped). → object, or null after replying with the error. */
  async function readJson(req, res, limit = BODY_LIMIT) {
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) {
      reply(res, 415, { ok: false, error: 'POST needs Content-Type: application/json' });
      return null;
    }
    const chunks = [];
    let size = 0;
    for await (const d of req) {
      size += d.length;
      if (size > limit) {
        reply(res, 413, { ok: false, error: 'body too large' });
        return null;
      }
      chunks.push(d);
    }
    try {
      const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch { /* fall through */ }
    reply(res, 400, { ok: false, error: 'body is not a JSON object' });
    return null;
  }

  // ------------------------------------------------------------ external API auth
  /** true = allowed; otherwise a 401 has been sent. Open unless [api] auth = token. */
  function apiOk(req, res) {
    if (api.auth !== 'token') return true;
    const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''));
    if (m && timingSafeEqual(digest(m[1]), digest(api.token))) return true;
    log.warn('web.apiAuthFailed', { from: req.socket.remoteAddress, url: req.url, hadToken: Boolean(m) });
    res.setHeader('WWW-Authenticate', 'Bearer realm="CEE API"');
    reply(res, 401, { ok: false, error: 'this API needs Authorization: Bearer <token> ([api] auth = token)' });
    return false;
  }

  // ------------------------------------------------------------ admin auth
  const digest = (v) => createHash('sha256').update(String(v)).digest();
  /** true = authorised; otherwise the reply (404 or 401) has been sent. */
  function adminOk(req, res) {
    if (!cfg.adminPassword) {
      reply(res, 404, { ok: false, error: 'admin is off (no [web_server] adminPassword in the secrets file)' });
      return false;
    }
    const m = /^Basic\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''));
    let user = '';
    let pass = '';
    if (m) {
      const dec = Buffer.from(m[1], 'base64').toString('utf8');
      const i = dec.indexOf(':');
      user = i >= 0 ? dec.slice(0, i) : dec;
      pass = i >= 0 ? dec.slice(i + 1) : '';
    }
    // Compare fixed-length digests, so neither length nor content leaks through timing.
    const good = timingSafeEqual(digest(user), digest(cfg.adminUser || 'admin')) & timingSafeEqual(digest(pass), digest(cfg.adminPassword));
    if (good) return true;
    if (m) log.warn('web.authFailed', { from: req.socket.remoteAddress, user });
    else if (req.method === 'POST') log.warn('web.authMissing', { from: req.socket.remoteAddress, url: req.url }); // a page request without the login
    res.setHeader('WWW-Authenticate', 'Basic realm="CEE admin", charset="UTF-8"');
    reply(res, 401, { ok: false, error: 'login required' });
    return false;
  }

  // ------------------------------------------------------------ config editor (admin login)
  /** Read a raw body up to limit bytes → Buffer, or null after replying 413. */
  function readRaw(req, res, limit) {
    return new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      let over = false;
      req.on('data', (d) => {
        size += d.length;
        if (size > limit) over = true;
        else chunks.push(d);
      });
      req.on('end', () => {
        if (!over) return resolve(Buffer.concat(chunks));
        reply(res, 413, { ok: false, error: `body too large (${limit / 1048576} MB at most)` });
        resolve(null);
      });
      req.on('error', () => resolve(null));
    });
  }

  async function handleStyle(req, res, p, m) {
    if (!style) return reply(res, 404, { ok: false, error: 'style is not available' });
    try {
      if (p === '/api/admin/style') {
        if (m !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });
        const body = await readJson(req, res);
        if (!body) return;
        return reply(res, 200, { ok: true, ...(await style.save(body)) });
      }
      if (m !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });
      // A cross-site form can't send image/* without a CORS preflight (never approved): same guard as JSON.
      if (!/^image\//i.test(String(req.headers['content-type'] ?? ''))) return reply(res, 415, { ok: false, error: 'POST the image with Content-Type image/…' });
      const name = new URL(req.url, 'http://x').searchParams.get('name') ?? '';
      const data = await readRaw(req, res, IMAGE_MAX);
      if (!data) return;
      return reply(res, 200, { ok: true, ...(await style.saveImage(name, data)) });
    } catch (err) {
      if (!(err instanceof StyleError)) throw err;
      return reply(res, 400, { ok: false, error: err.message });
    }
  }

  async function handleConfig(req, res, p, m) {
    if (!config) return reply(res, 404, { ok: false, error: 'the config editor is not available' });
    try {
      if (p === '/api/admin/config' && m === 'GET') return reply(res, 200, await config.load());
      if (m !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });
      const body = await readJson(req, res, CONFIG_BODY_LIMIT);
      if (!body) return;
      if (p === '/api/admin/config/check') return reply(res, 200, await config.check(body.files));
      if (p === '/api/admin/config/check-script') return reply(res, 200, config.checkScript(body));
      if (p === '/api/admin/config/save') {
        const r = await config.save(body.files);
        log.info('web.configSave', { from: req.socket.remoteAddress, saved: r.saved, errors: r.errors.length, restarting: r.restarting });
        return reply(res, r.errors.length ? 422 : 200, r);
      }
      return reply(res, 404, { ok: false, error: 'not found' });
    } catch (err) {
      if (err.code === 'conflict') return reply(res, 409, { ok: false, error: err.message });
      throw err;
    }
  }

  // ------------------------------------------------------------ SIP passwords (admin login)
  // GET: which AORs have a password (never a password or hash). POST { aor, password }: set it
  // (stored as digest hashes only); an empty password clears it. Takes effect at once.
  async function handleSipCredentials(req, res, m) {
    if (!sipCredentials) return reply(res, 404, { ok: false, error: 'the SIP plugin is not loaded' });
    if (m === 'GET') return reply(res, 200, { ok: true, realm: sipCredentials.realm, set: sipCredentials.aors(), trunks: sipCredentials.trunks?.() ?? [], persistent: sipCredentials.persistent });
    if (m !== 'POST') return reply(res, 405, { ok: false, error: 'GET or POST' });
    const body = await readJson(req, res, 4096); // JSON only: a cross-site form can't post it
    if (!body) return;
    const { aor, trunk, password = '' } = body;
    if (trunk !== undefined) { // a trunk's password (kept as-is: we answer the provider's challenges)
      if (typeof trunk !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(trunk)) return reply(res, 400, { ok: false, error: 'trunk must be a trunk name' });
      if (typeof password !== 'string' || password.length > 128 || /[\r\n]/.test(password)) return reply(res, 400, { ok: false, error: 'password: up to 128 characters, one line (empty clears it)' });
      try {
        await sipCredentials.setTrunk(trunk, password);
      } catch (err) {
        log.error('web.sipCredentials', { trunk, message: err.message });
        return reply(res, 500, { ok: false, error: 'could not save the password' });
      }
      log.info('web.sipCredentials', { trunk, action: password ? 'set' : 'cleared', from: req.socket.remoteAddress });
      return reply(res, 200, { ok: true, trunk, set: Boolean(password) });
    }
    if (typeof aor !== 'string' || !AOR_RE.test(aor)) return reply(res, 400, { ok: false, error: 'aor must be user@domain or a user' });
    if (typeof password !== 'string' || (password && (password.length < 4 || password.length > 128))) {
      return reply(res, 400, { ok: false, error: 'password: 4 to 128 characters (empty clears it)' });
    }
    try {
      await sipCredentials.set(aor, password);
    } catch (err) {
      log.error('web.sipCredentials', { aor, message: err.message });
      return reply(res, 500, { ok: false, error: 'could not save the password' });
    }
    log.info('web.sipCredentials', { aor, action: password ? 'set' : 'cleared', from: req.socket.remoteAddress }); // never the password
    return reply(res, 200, { ok: true, aor, set: Boolean(password) });
  }

  // ------------------------------------------------------------ router
  async function handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'");
    if (!hostAllowed(req)) return reply(res, 403, { ok: false, error: 'unexpected Host header' });
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const m = req.method;

    if (p === '/' && m === 'GET') {
      res.writeHead(302, { Location: '/control' });
      return res.end();
    }
    if (p === '/admin' || p === '/config' || p === '/config.js' || p === '/style' || p === '/style.js' || p.startsWith('/api/admin/')) {
      if (!adminOk(req, res)) return;
      if (p === '/api/admin/style' || p === '/api/admin/style/image') return handleStyle(req, res, p, m);
      if (p.startsWith('/api/admin/config')) return handleConfig(req, res, p, m);
      if (p === '/api/admin/causes') {
        if (m !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
        return reply(res, 200, adminCauses());
      }
      if (p === '/api/admin/sip/credentials') return handleSipCredentials(req, res, m);
      if (p === '/api/admin/mixer') { // a sound card's controls, for the mixer editor (decisions.md 2026-12-04)
        if (m !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
        if (!readMixer) return reply(res, 200, { error: 'no sound hardware here (simulated)' });
        return reply(res, 200, await readMixer(new URL(req.url, 'http://x').searchParams.get('card') ?? ''));
      }
      if (p === '/api/admin/restart') { // the System page's Restart button (decisions.md 2026-12-04)
        if (m !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });
        if (!restart) return reply(res, 409, { ok: false, error: 'not running as a service: restart it by hand' });
        log.info('web.restart', { from: req.socket.remoteAddress });
        reply(res, 200, { ok: true, restarting: true });
        setTimeout(restart, 300); // after the reply has gone out
        return;
      }
      if (p === '/api/admin/discover') {
        if (m !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
        const plugin = new URL(req.url, 'http://x').searchParams.get('plugin') ?? '';
        const r = await discover(plugin);
        return r ? reply(res, 200, r) : reply(res, 404, { ok: false, error: `no plugin ${plugin}` });
      }
      const cl = /^\/api\/admin\/clear\/([^/]+)$/.exec(p);
      if (cl) { // a cause a script switched off (e.g. a problem waiting for its fix): watch it again now
        if (m !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });
        if (!(await postGuard(req, res))) return;
        const cause = decodeURIComponent(cl[1]);
        const done = clear(cause);
        log.info('web.clear', { cause, from: req.socket.remoteAddress, cleared: done });
        return done ? reply(res, 200, { ok: true, cause }) : reply(res, 404, { ok: false, error: `${cause} is not switched off` });
      }
      const em = /^\/api\/admin\/emit\/([^/]+)$/.exec(p);
      if (em) {
        if (m !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });
        if (!(await postGuard(req, res))) return;
        const cause = decodeURIComponent(em[1]);
        const r = await forceEmit(cause, req.socket.remoteAddress);
        log.info('web.forced', { cause, from: req.socket.remoteAddress, ...r });
        if (r.result === 'unknown') return reply(res, 404, { ok: false, error: `no cause ${cause}` });
        return reply(res, 200, { ok: true, cause, ...r });
      }
    }
    if (PAGES[p]) {
      if (m !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
      const [name, type] = PAGES[p];
      return reply(res, 200, files[name], type);
    }
    if (p === '/api/style') {
      if (m !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
      return style ? reply(res, 200, await style.get()) : reply(res, 404, { ok: false, error: 'style is not available' });
    }
    const im = /^\/style\/([^/]+)$/.exec(p);
    if (im) {
      if (m !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
      const img = style ? await style.readImage(decodeURIComponent(im[1])) : null;
      if (!img) return reply(res, 404, { ok: false, error: 'no such image' });
      res.writeHead(200, { 'Content-Type': img.type, 'Content-Length': img.data.length, 'Cache-Control': 'max-age=300' });
      return res.end(img.data);
    }
    if (p === '/api/state' || p === '/api/config') {
      if (m !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
      if (!apiOk(req, res)) return;
      return reply(res, 200, p === '/api/state' ? getState() : getConfig());
    }
    // Data-log graphs (decisions.md 2026-12-08): GET /api/graphs → the shown graphs; /api/graphs/<name> → its points.
    const gm = /^\/api\/graphs(?:\/([^/]+))?$/.exec(p);
    if (gm) {
      if (m !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
      if (!apiOk(req, res)) return;
      if (!gm[1]) return reply(res, 200, { graphs: graphs?.list() ?? [] });
      const g = graphs ? await graphs.read(decodeURIComponent(gm[1])) : null;
      return g ? reply(res, 200, g) : reply(res, 404, { ok: false, error: 'no such graph' });
    }
    let am =/^\/api\/causes\/([^/]+)$/.exec(p);
    if (am) {
      if (m !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });
      if (!apiOk(req, res)) return;
      if (!(await postGuard(req, res))) return;
      const cause = decodeURIComponent(am[1]);
      const r = await fireCause(cause, req.socket.remoteAddress);
      log.info('web.apiFired', { cause, from: req.socket.remoteAddress, ...r });
      if (r.result === 'unknown') return reply(res, 404, { ok: false, error: `no cause ${cause}` });
      if (r.result === 'inactive') return reply(res, 409, { ok: false, cause, ...r });
      return reply(res, 200, { ok: true, cause, ...r });
    }
    if (p === '/api/subscriptions' || p.startsWith('/api/subscriptions/')) {
      if (!subs) return reply(res, 404, { ok: false, error: 'subscriptions are not available' });
      if (!apiOk(req, res)) return;
      am = /^\/api\/subscriptions\/([0-9a-f]+)$/.exec(p);
      if (p === '/api/subscriptions' && m === 'GET') return reply(res, 200, subs.list());
      if (p === '/api/subscriptions' && m === 'POST') {
        const body = await readJson(req, res);
        if (!body) return;
        try {
          return reply(res, 201, await subs.add(body));
        } catch (err) {
          if (err.name !== 'SubscriptionError' && err.constructor?.name !== 'SubscriptionError') throw err;
          return reply(res, 400, { ok: false, error: err.message });
        }
      }
      if (am && m === 'GET') {
        const s = subs.get(am[1]);
        return s ? reply(res, 200, s) : reply(res, 404, { ok: false, error: 'no such subscription' });
      }
      if (am && m === 'DELETE') {
        return subs.remove(am[1]) ? reply(res, 200, { ok: true, removed: am[1] }) : reply(res, 404, { ok: false, error: 'no such subscription' });
      }
      return reply(res, 405, { ok: false, error: 'GET / POST /api/subscriptions, GET / DELETE /api/subscriptions/<id>' });
    }
    if (p === '/events') {
      if (m !== 'GET') return reply(res, 405, { ok: false, error: 'GET only' });
      return openEvents(req, res, url);
    }
    let mm = /^\/api\/button\/([^/]+)$/.exec(p);
    if (mm) {
      if (m !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });
      const section = decodeURIComponent(mm[1]);
      const entry = registry.buttons.get(section);
      if (!entry) return reply(res, 404, { ok: false, error: `no webui_button cause ${section}` });
      if (!(await postGuard(req, res))) return;
      return fire(entry, section, req, res, 'button');
    }
    mm = /^\/api\/cancel\/([^/]+)$/.exec(p);
    if (mm) {
      if (m !== 'POST') return reply(res, 405, { ok: false, error: 'POST only' });
      if (!(await postGuard(req, res))) return;
      const list = decodeURIComponent(mm[1]);
      const done = cancel(list);
      log.info('web.cancel', { effectList: list, from: req.socket.remoteAddress, cancelled: done });
      return done ? reply(res, 200, { ok: true, effectList: list }) : reply(res, 404, { ok: false, error: `${list} is not running` });
    }
    mm = /^\/cause\/([^/]+)$/.exec(p);
    if (mm) {
      const section = decodeURIComponent(mm[1]);
      const entry = registry.rests.get(section);
      if (!entry) return reply(res, 404, { ok: false, error: `no rest cause ${section}` });
      if (m !== entry.method) return reply(res, 405, { ok: false, error: `${section} takes ${entry.method}` });
      if (!apiOk(req, res)) return;
      if (m === 'POST' && !(await postGuard(req, res))) return;
      return fire(entry, section, req, res, 'rest');
    }
    return reply(res, 404, { ok: false, error: 'not found' });
  }

  // ------------------------------------------------------------ lifecycle
  const follows = (row) => !isIpv4(row.address); // an interface name: its address can change

  async function listen(l) {
    if (stopped) return;
    const address = resolveAddress(l.row.address);
    try {
      if (!address) throw new Error(`interface ${l.row.address} has no IPv4 address (yet)`);
      await new Promise((resolve, reject) => {
        l.server.once('error', reject);
        l.server.listen(l.row.port, address, () => {
          l.server.off('error', reject);
          resolve();
        });
      });
      l.bound = { address, port: l.server.address().port };
      log.info('web.listening', { listen: l.row.key, url: `${tls ? 'https' : 'http'}://${address}:${l.bound.port}/`, interface: follows(l.row) ? l.row.address : undefined });
    } catch (err) {
      log.error('web.bindFailed', { listen: l.row.key, address: l.row.address, port: l.row.port, message: err.message, retryInSec: RETRY_MS / 1000 });
      l.retry = setTimeout(() => listen(l), RETRY_MS);
      l.retry.unref?.();
    }
  }

  /** An interface row got another address (or lost it): close it and listen again on the new one. */
  async function rebindIfMoved(l) {
    if (stopped || !l.bound) return;
    const now = resolveAddress(l.row.address);
    if (now === l.bound.address) return;
    log.info('web.addressChanged', { listen: l.row.key, from: l.bound.address, to: now ?? 'none' });
    l.bound = null;
    for (const c of clients) c.res.end(); // the pages reconnect on the new address
    clients.clear();
    await new Promise((resolve) => { l.server.close(() => resolve()); l.server.closeAllConnections?.(); });
    clearTimeout(l.retry);
    await listen(l);
  }

  return {
    async start() {
      for (const [name] of Object.values(PAGES)) files[name] = await readFile(path.join(PUBLIC, name), 'utf8');
      untap = logger.tap?.(onLogLine) ?? null;
      const onRequest = (req, res) => {
        handle(req, res).catch((err) => {
          log.error('web.handlerError', { url: req.url, err });
          if (!res.headersSent) reply(res, 500, { ok: false, error: 'internal error' });
          else res.end();
        });
      };
      for (const l of listeners) {
        l.server = tls ? https.createServer(tls, onRequest) : http.createServer(onRequest); // tls: { key, cert } (HTTPS)
        l.server.requestTimeout = 10000;
        await listen(l);
      }
      if (host === null && listeners.some((l) => follows(l.row))) {
        addrTimer = setInterval(() => { for (const l of listeners) if (follows(l.row)) rebindIfMoved(l); }, RETRY_MS);
        addrTimer.unref?.();
      }
    },
    /** The first row's bound address (tests); every row: addresses(). */
    address: () => listeners[0]?.bound ?? null,
    addresses: () => listeners.map((l) => l.bound).filter(Boolean),
    stop() {
      stopped = true;
      clearInterval(addrTimer);
      if (statusTimer) clearInterval(statusTimer);
      statusTimer = null;
      untap?.();
      for (const c of clients) c.res.end();
      clients.clear();
      for (const l of listeners) {
        clearTimeout(l.retry);
        l.server?.closeAllConnections?.();
        l.server?.close();
      }
    },
  };
}
