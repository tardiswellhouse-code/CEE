#!/usr/bin/env node
// cee-wifisetup — a setup Wi-Fi for picking the box's network on site (decisions.md 2026-11-26).
//
// When the Wi-Fi interface has not been on any network for --wait seconds (default 120), this
// scans for networks, then turns the interface into an access point "<hostname>-setup" and serves a
// page at http://10.42.0.1/ (phones open it by themselves as a sign-in page). Pick a network, type
// its password, and the box joins it; if that fails, the setup Wi-Fi comes back with the reason.
// While nobody uses the page for --dwell seconds (default 300) it tries its known networks again,
// so after a power cut it finds the router once the router is back up.
//
// Runs as root under NetworkManager. Self-contained (Node built-ins only) because install.sh copies
// it to /usr/local/lib/cee: code run as root must not live in a folder shared on the network.
// Networks it adds are NetworkManager profiles "cee-wifi-<ssid>", written as keyfiles (no password
// on any command line). The setup Wi-Fi's own password: /etc/cee/wifi-setup.ini, [hotspot] password
// (8-63 characters, root-only file); without one the setup Wi-Fi is open.
//
// Usage: node wifi-setup.mjs [--iface wlan0] [--wait 120] [--dwell 300] [--settings <ini>]

import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { open, rename, readFile, unlink } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

export const HOTSPOT_ID = 'cee-setup'; // scripts/netwatch.sh leaves this connection alone
export const HOTSPOT_ADDR = '10.42.0.1';
export const CONN_DIR = '/etc/NetworkManager/system-connections';

// ---------------------------------------------------------------- pure helpers

/** One line of `nmcli -t` output → fields (`\:` is a literal colon, `\\` a backslash). */
export function splitTerse(line) {
  const out = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && i + 1 < line.length) cur += line[++i];
    else if (c === ':') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

/** `nmcli -t -f SSID,SIGNAL,SECURITY device wifi list` → one entry per name, strongest first. */
export function parseWifiList(text, skipSsid = '') {
  const best = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const [ssid, signal, security = ''] = splitTerse(line);
    if (!ssid || ssid === skipSsid) continue; // hidden networks show no name
    const e = { ssid, signal: Number(signal) || 0, security: security.trim(), kind: securityKind(security) };
    if (!best.has(ssid) || best.get(ssid).signal < e.signal) best.set(ssid, e);
  }
  return [...best.values()].sort((a, b) => b.signal - a.signal || a.ssid.localeCompare(b.ssid));
}

/** What a scan's SECURITY column means for joining: open, psk (WPA/WPA2, also WPA2/WPA3 mixed), sae (WPA3 only), or unsupported. */
export function securityKind(sec) {
  const s = (sec ?? '').toUpperCase();
  if (!s.trim() || s.trim() === '--') return 'open';
  if (s.includes('802.1X') || s.includes('EAP')) return 'unsupported'; // company log-ins
  if (/\bWPA[12]?\b/.test(s)) return 'psk';
  if (s.includes('WPA3') || s.includes('SAE')) return 'sae';
  return 'unsupported'; // WEP
}

/** null when fine, else the problem in words. */
export function checkSsid(ssid) {
  if (typeof ssid !== 'string' || !ssid) return 'no network name';
  if (Buffer.byteLength(ssid) > 32) return 'a network name is at most 32 bytes';
  if (/[\x00-\x1f\x7f]/.test(ssid)) return 'the network name has control characters';
  return null;
}

/** null when fine, else the problem in words. '' = an open network. */
export function checkPassword(psk) {
  if (psk === '') return null;
  if (/^[0-9a-fA-F]{64}$/.test(psk)) return null;
  if (!/^[\x20-\x7e]*$/.test(psk)) return 'the password has characters Wi-Fi does not allow';
  if (psk.length < 8 || psk.length > 63) return 'a Wi-Fi password is 8 to 63 characters';
  return null;
}

/** A GLib key-file string value. */
export function keyfileString(v) {
  let s = String(v).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\t/g, '\\t').replace(/\r/g, '\\r');
  if (s.startsWith(' ')) s = '\\s' + s.slice(1);
  return s;
}

/** An SSID for a keyfile: plain when it cannot be misread, else NetworkManager's byte-list form. */
export function keyfileSsid(ssid) {
  if (/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(ssid) && !/[;\\]/.test(ssid)) return ssid;
  return [...Buffer.from(ssid)].map((b) => `${b};`).join('');
}

/** A stable UUID per connection name, so rewriting a profile keeps NetworkManager's identity for it. */
export function uuidFor(id) {
  const h = createHash('sha256').update(`cee-wifi:${id}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export const clientId = (ssid) => `cee-wifi-${ssid}`;
export const clientFile = (ssid, dir = CONN_DIR) =>
  path.posix.join(dir, `cee-wifi-${createHash('sha256').update(ssid).digest('hex').slice(0, 12)}.nmconnection`);

/** The NetworkManager profile for joining a network. kind: open | psk | sae. */
export function clientKeyfile({ ssid, psk, kind, hidden, iface }) {
  const id = clientId(ssid);
  const l = ['[connection]', `id=${keyfileString(id)}`, `uuid=${uuidFor(id)}`, 'type=wifi', `interface-name=${iface}`,
    'autoconnect=true', '', '[wifi]', 'mode=infrastructure', `ssid=${keyfileSsid(ssid)}`];
  if (hidden) l.push('hidden=true');
  l.push('powersave=2', ''); // brcmfmac drops links with power saving on (setup-notes §3.2)
  // WPA2 (also on a WPA2/WPA3 network): pmf=1 (off) keeps NetworkManager from adding WPA3 (SAE) to
  // wpa-psk; on a mixed network the supplicant then picks SAE, which the Pi's brcmfmac radio does
  // badly or not at all.
  if (kind === 'psk') l.push('[wifi-security]', 'key-mgmt=wpa-psk', 'pmf=1', `psk=${keyfileString(psk)}`, '');
  if (kind === 'sae') l.push('[wifi-security]', 'key-mgmt=sae', `psk=${keyfileString(psk)}`, '');
  l.push('[ipv4]', 'method=auto', 'may-fail=false', '', '[ipv6]', 'method=auto', ''); // "connected" means it has an IPv4 address
  return l.join('\n');
}

/** The setup Wi-Fi: an access point with DHCP and DNS from NetworkManager ("shared"). */
export function hotspotKeyfile({ ssid, psk, iface }) {
  const l = ['[connection]', `id=${HOTSPOT_ID}`, `uuid=${uuidFor(HOTSPOT_ID)}`, 'type=wifi', `interface-name=${iface}`,
    'autoconnect=false', '', '[wifi]', 'mode=ap', 'band=bg', `ssid=${keyfileSsid(ssid)}`, 'powersave=2', ''];
  // wps-method=1: no WPS (Windows asks for a router PIN instead of the password when WPS is offered)
  if (psk) l.push('[wifi-security]', 'key-mgmt=wpa-psk', 'proto=rsn', 'pairwise=ccmp', 'group=ccmp', 'wps-method=1', `psk=${keyfileString(psk)}`, '');
  l.push('[ipv4]', 'method=shared', `address1=${HOTSPOT_ADDR}/24`, '', '[ipv6]', 'method=disabled', '');
  return l.join('\n');
}

/** "<hostname>-setup", cut to fit the 32-byte SSID limit. */
export function hotspotSsid(hostname = os.hostname()) {
  let base = hostname.split('.')[0] || 'cee';
  while (Buffer.byteLength(`${base}-setup`) > 32) base = base.slice(0, -1);
  return `${base}-setup`;
}

/** nmcli's complaint → words for the page. */
export function friendlyError(stderr) {
  const s = String(stderr ?? '');
  if (/secrets were required|no secrets|psk|4-way|authenticat|wrong password/i.test(s)) return "the password was not accepted (or the box could not use this network's security)";
  if (/no network with ssid|not found|no suitable/i.test(s)) return 'the network was not found (out of range?)';
  if (/ip configuration could not be reserved|dhcp|ip-config/i.test(s)) return 'the network did not give the box an address';
  if (/timeout|timed out/i.test(s)) return 'no answer in time (weak signal or wrong password?)';
  const line = s.split('\n').map((x) => x.replace(/^Error:\s*/, '').trim()).find(Boolean);
  return line ? line.slice(0, 200) : 'it did not connect';
}

/** The [hotspot] password from the settings file ('' if none). Only whole-line comments. */
export function parseSettings(text) {
  let section = '';
  const out = { password: '' };
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) { section = sec[1].trim().toLowerCase(); continue; }
    const eq = line.indexOf('=');
    if (eq > 0 && section === 'hotspot' && line.slice(0, eq).trim().toLowerCase() === 'password') out.password = line.slice(eq + 1).trim();
  }
  return out;
}

export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ---------------------------------------------------------------- the controller

/**
 * @param {object} o
 * @param {string} o.iface
 * @param {{run: Function, writeFile: Function, readFile: Function, unlink: Function, now: Function}} o.sys
 * @param {{info: Function, warn: Function}} o.log
 * @param {string} o.ssid the setup Wi-Fi's name
 * @param {string} o.psk  the setup Wi-Fi's password ('' = open)
 * @param {number} [o.waitSec] off any network this long → setup Wi-Fi
 * @param {number} [o.dwellSec] setup page unused this long, and no device on the setup Wi-Fi → try the known
 *                              networks again (with a device on it but the page unused: after 3 × dwellSec)
 * @param {(up: boolean) => void|Promise<void>} [o.onHotspot] the setup Wi-Fi came up / went down
 */
export function createWifiSetup({ iface, sys, log, ssid, psk, waitSec = 120, dwellSec = 300, connDir = CONN_DIR, onHotspot = () => {} }) {
  const st = {
    mode: 'starting', // client | lost | hotspot | busy
    lostSince: sys.now(),
    hotspotSince: 0,
    lastActivity: 0,
    networks: [],
    scannedAt: 0,
    known: [],
    stations: 0,
    last: null, // { ssid, ok, message, at }
  };
  let busy = false;
  let hotspotUp = false;
  const nmcli = (args, ms = 30000) => sys.run('nmcli', args, ms);

  const setHotspot = async (up) => {
    if (hotspotUp === up) return;
    hotspotUp = up;
    await onHotspot(up);
  };

  async function device() {
    const r = await nmcli(['-g', 'GENERAL.STATE,GENERAL.CONNECTION', 'device', 'show', iface]);
    const [state = '', conn = ''] = r.stdout.split('\n').map((l) => splitTerse(l).join(':').trim());
    const code = parseInt(state, 10) || 0;
    const up = code === 100 && conn !== '' && conn !== '--';
    // 40-90: NetworkManager is in the middle of joining a network (prepare … secondaries)
    const joining = code >= 40 && code < 100 && conn !== '' && conn !== '--' && conn !== HOTSPOT_ID;
    return { connected: up && conn !== HOTSPOT_ID, hotspot: up && conn === HOTSPOT_ID, joining, conn };
  }

  async function scan() {
    const r = await nmcli(['-t', '-f', 'SSID,SIGNAL,SECURITY', 'device', 'wifi', 'list', 'ifname', iface, '--rescan', 'yes'], 45000);
    if (r.code === 0) { st.networks = parseWifiList(r.stdout, ssid); st.scannedAt = sys.now(); }
    else log.warn('wifisetup.scan', { message: friendlyError(r.stderr) });
    const k = await nmcli(['-t', '-f', 'NAME,TYPE,AUTOCONNECT', 'connection', 'show']);
    st.known = k.code === 0
      ? k.stdout.split('\n').map(splitTerse).filter(([n, t]) => n && n !== HOTSPOT_ID && t === '802-11-wireless').map(([n, , a]) => ({ name: n, auto: a === 'yes' }))
      : [];
  }

  async function hotspotOn() {
    await scan();
    const file = path.posix.join(connDir, `${HOTSPOT_ID}.nmconnection`);
    const text = hotspotKeyfile({ ssid, psk, iface });
    if ((await sys.readFile(file)) !== text) {
      await sys.writeFile(file, text);
      await nmcli(['connection', 'load', file]);
    }
    const r = await nmcli(['--wait', '20', 'connection', 'up', 'id', HOTSPOT_ID, 'ifname', iface], 30000);
    if (r.code !== 0) {
      log.warn('wifisetup.hotspot.failed', { message: friendlyError(r.stderr) });
      st.mode = 'lost';
      st.lostSince = sys.now(); // try again after another wait
      return false;
    }
    st.mode = 'hotspot';
    st.hotspotSince = sys.now();
    st.lastActivity = 0;
    log.info('wifisetup.hotspot.on', { ssid, open: !psk, networks: st.networks.length });
    await setHotspot(true);
    return true;
  }

  async function hotspotOff() {
    await setHotspot(false);
    await nmcli(['--wait', '10', 'connection', 'down', 'id', HOTSPOT_ID], 20000);
  }

  /** Devices joined to the setup Wi-Fi right now. */
  async function stations() {
    const r = await sys.run('iw', ['dev', iface, 'station', 'dump'], 10000);
    return r.code === 0 ? (r.stdout.match(/^Station /gm) ?? []).length : 0;
  }

  /** Known Wi-Fi profiles whose network is in range (or hidden), strongest first. */
  async function knownInRange() {
    const visible = new Map(st.networks.map((n) => [n.ssid, n.signal]));
    const out = [];
    for (const k of st.known.filter((x) => x.auto)) {
      const r = await nmcli(['-g', '802-11-wireless.ssid,802-11-wireless.hidden', 'connection', 'show', 'id', k.name]);
      const [s = '', hidden = ''] = r.stdout.split('\n').map((l) => splitTerse(l).join(':'));
      if (visible.has(s) || hidden.trim() === 'yes') out.push({ name: k.name, signal: visible.get(s) ?? -1 });
    }
    return out.sort((a, b) => b.signal - a.signal);
  }

  async function tryKnown() {
    await hotspotOff();
    await scan();
    for (const k of await knownInRange()) {
      log.info('wifisetup.try', { connection: k.name });
      const r = await nmcli(['--wait', '45', 'connection', 'up', 'id', k.name, 'ifname', iface], 60000);
      if (r.code === 0) { st.mode = 'client'; log.info('wifisetup.client', { connection: k.name }); return true; }
    }
    if ((await device()).connected) { st.mode = 'client'; return true; } // NetworkManager found one itself
    return hotspotOn();
  }

  // One thing at a time: a page request waits for a check in progress; a check is skipped while busy.
  let chain = Promise.resolve();
  const exclusive = (fn) => {
    const p = chain.then(async () => {
      busy = true;
      try { return await fn(); } finally { busy = false; }
    });
    chain = p.catch(() => {});
    return p;
  };

  return {
    state: st,
    get busy() { return busy; },
    touch(info) {
      const t = sys.now();
      if (info && (st.lastActivity === 0 || t - st.lastActivity > 60000)) log.info('wifisetup.page', info); // someone is on the page
      st.lastActivity = t;
    },

    /** Called every few seconds. */
    tick: () => (busy ? Promise.resolve(false) : exclusive(async () => {
      const d = await device();
      const t = sys.now();
      if (d.hotspot) {
        if (st.mode !== 'hotspot') { st.mode = 'hotspot'; st.hotspotSince = t; await setHotspot(true); } // up from before a restart
        const idle = t - Math.max(st.hotspotSince, st.lastActivity);
        if (idle >= dwellSec * 1000) {
          // Someone joined but has not opened the page yet (2026-11-26: a laptop was cut off 11 s after it
          // joined). A phone that rejoins by itself must not keep the box off its networks for ever, though.
          const n = await stations();
          if (n > 0 && n !== st.stations) log.info('wifisetup.stations', { count: n });
          st.stations = n;
          if (n === 0 || idle >= 3 * dwellSec * 1000) {
            log.info('wifisetup.retry', { message: 'setup page unused; trying the known networks', stations: n });
            await tryKnown();
          }
        }
        return;
      }
      await setHotspot(false);
      if (d.connected) {
        if (st.mode !== 'client') log.info('wifisetup.client', { connection: d.conn });
        st.mode = 'client';
        st.lostSince = null;
        return;
      }
      if (st.mode !== 'lost' && st.mode !== 'starting') st.lostSince = t;
      if (st.mode === 'client') log.warn('wifisetup.lost', { message: `${iface} is on no network` });
      st.mode = 'lost';
      st.lostSince ??= t;
      if (t - st.lostSince >= waitSec * 1000 && !d.joining) await hotspotOn(); // never cut a join short
    })),

    /** Join a network picked on the page (the caller has answered the page already). */
    connect: ({ ssid: target, psk: pass, hidden }) => exclusive(async () => {
      const seen = st.networks.find((n) => n.ssid === target);
      const kind = pass === '' ? 'open' : seen?.kind === 'sae' ? 'sae' : 'psk';
      const id = clientId(target);
      const file = clientFile(target, connDir);
      log.info('wifisetup.connect', { ssid: target, hidden: !!hidden });
      await hotspotOff();
      const before = await sys.readFile(file);
      await sys.writeFile(file, clientKeyfile({ ssid: target, psk: pass, kind, hidden: !!hidden || !seen, iface }));
      await nmcli(['connection', 'load', file]);
      const r = await nmcli(['--wait', '45', 'connection', 'up', 'id', id, 'ifname', iface], 60000);
      if (r.code === 0) {
        st.last = { ssid: target, ok: true, at: sys.now() };
        st.mode = 'client';
        st.lostSince = null;
        log.info('wifisetup.connected', { ssid: target });
        return true;
      }
      const message = friendlyError(r.stderr);
      st.last = { ssid: target, ok: false, message, at: sys.now() };
      log.warn('wifisetup.connect.failed', { ssid: target, message });
      if (before !== null) { await sys.writeFile(file, before); await nmcli(['connection', 'load', file]); } // the old profile back
      else { await nmcli(['connection', 'delete', 'id', id]); await sys.unlink(file); }
      if ((await device()).connected) { st.mode = 'client'; return false; } // fell back to a known network
      await hotspotOn();
      return false;
    }),

    rescan: () => exclusive(async () => { await hotspotOff(); return hotspotOn(); }),
  };
}

// ---------------------------------------------------------------- the page

const CSS = `:root{--bg:#f6f7f9;--fg:#15181d;--muted:#5b6470;--card:#fff;--line:#d7dbe0;--accent:#1d5fd1;--bad:#b3261e;--good:#1b7a3a}
@media (prefers-color-scheme:dark){:root{--bg:#121417;--fg:#e8eaed;--muted:#9aa3ad;--card:#1c1f24;--line:#33383f;--accent:#7aa7ff;--bad:#ff8a80;--good:#7ed69b}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.45 system-ui,sans-serif}
main{max-width:34rem;margin:0 auto;padding:16px}h1{font-size:1.3rem;margin:.2rem 0 1rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin:0 0 14px}
label.net{display:flex;align-items:center;gap:10px;padding:9px 2px;border-bottom:1px solid var(--line)}label.net:last-of-type{border-bottom:0}
.name{flex:1;overflow-wrap:anywhere}.meta{color:var(--muted);font-size:.85rem;white-space:nowrap}
input[type=text],input[type=password]{width:100%;font:inherit;padding:10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg)}
button{font:inherit;padding:11px 16px;border-radius:8px;border:0;background:var(--accent);color:#fff;width:100%;margin-top:10px}
button.plain{background:transparent;color:var(--accent);border:1px solid var(--line)}
.bad{color:var(--bad)}.good{color:var(--good)}.muted{color:var(--muted);font-size:.9rem}`;

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${CSS}</style></head><body><main>${body}</main></body></html>`;

const bars = (s) => (s >= 70 ? 'strong' : s >= 45 ? 'good' : s >= 25 ? 'weak' : 'very weak');

/** The setup page. */
export function renderSetup(st, { hostname, error = '' } = {}) {
  const now = Date.now();
  const nets = st.networks.map((n, i) => {
    const can = n.kind !== 'unsupported';
    return `<label class="net"><input type="radio" name="pick" value="net:${escapeHtml(n.ssid)}"${can ? '' : ' disabled'}${i === 0 && can ? ' checked' : ''}>`
      + `<span class="name">${escapeHtml(n.ssid)}</span><span class="meta">${bars(n.signal)} · ${n.kind === 'open' ? 'open' : can ? 'password' : 'not supported'}</span></label>`;
  }).join('');
  const last = st.last && !st.last.ok
    ? `<div class="card bad">Could not join <b>${escapeHtml(st.last.ssid)}</b>: ${escapeHtml(st.last.message)}.</div>` : '';
  const known = st.known.length ? `<p class="muted">Already known: ${st.known.map((k) => escapeHtml(k.name)).join(', ')}</p>` : '';
  const ago = st.scannedAt ? Math.max(0, Math.round((now - st.scannedAt) / 60000)) : null;
  return page(`${hostname} Wi-Fi setup`, `<h1>${escapeHtml(hostname)} — pick a Wi-Fi network</h1>${last}
${error ? `<div class="card bad">${escapeHtml(error)}</div>` : ''}
<form method="post" action="/connect" class="card">
${nets || '<p class="muted">No networks were found. Move closer to a router or repeater, then scan again.</p>'}
<label class="net"><input type="radio" name="pick" value="other"${nets ? '' : ' checked'}><span class="name">Another (hidden) network:</span></label>
<input type="text" name="other" placeholder="network name" autocapitalize="off" autocorrect="off" spellcheck="false">
<p style="margin:12px 0 4px">Password <span class="muted">(leave empty for an open network)</span></p>
<input type="password" name="password" autocomplete="off">
<button type="submit">Connect</button>
</form>
<form method="post" action="/rescan"><button class="plain" type="submit">Scan again</button></form>
<p class="muted">${ago === null ? '' : `Scanned ${ago === 0 ? 'just now' : `${ago} min ago`}. `}Scanning or connecting turns this setup Wi-Fi off for a moment.
Once the box is on a network this setup Wi-Fi goes away by itself. If nobody uses this page for a few minutes, the box tries the networks it already knows.</p>
${known}`);
}

export function renderTrying(target, hostname) {
  return page('Connecting…', `<h1>Joining ${escapeHtml(target)}…</h1><div class="card">
<p>This setup Wi-Fi turns off now. Put your phone back on your usual network.</p>
<p class="good">If it worked, the box is on <b>${escapeHtml(target)}</b> within a minute: <b>http://${escapeHtml(hostname)}.local:8080/</b></p>
<p>If the <b>${escapeHtml(hotspotSsid(hostname))}</b> Wi-Fi comes back within about two minutes, it did not work: join it again to see why.</p></div>`);
}

export function renderScanning() {
  return page('Scanning…', `<h1>Scanning…</h1><div class="card"><p>The setup Wi-Fi is off for about 20 seconds while the box looks for networks.
Your phone may join it again by itself; then reload this page.</p></div>`);
}

const readBody = (req, limit = 4096) => new Promise((resolve, reject) => {
  let size = 0;
  const parts = [];
  req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else parts.push(c); });
  req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
  req.on('error', reject);
});

/** The HTTP handler. Any host name other than the box's → a redirect to the page (that is what makes phones show it). */
export function createHandler(ctrl, { hostname, later = (fn) => setTimeout(fn, 1500) }) {
  const ours = new Set([HOTSPOT_ADDR, hostname.toLowerCase(), `${hostname.toLowerCase()}.local`]);
  const send = (res, code, html) => { res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(html); };
  return async (req, res) => {
    try {
      const host = String(req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
      const url = new URL(req.url ?? '/', 'http://x');
      if (!ours.has(host)) {
        res.writeHead(302, { Location: `http://${HOTSPOT_ADDR}/`, 'Cache-Control': 'no-store' });
        return res.end();
      }
      ctrl.touch({ path: url.pathname, from: req.socket?.remoteAddress });
      if (req.method === 'GET' && url.pathname === '/') return send(res, 200, renderSetup(ctrl.state, { hostname }));
      if (req.method === 'POST' && url.pathname === '/rescan') {
        send(res, 200, renderScanning());
        return later(() => ctrl.rescan());
      }
      if (req.method === 'POST' && url.pathname === '/connect') {
        const f = new URLSearchParams(await readBody(req));
        const pick = f.get('pick') ?? '';
        const other = pick === 'other';
        const net = other ? null : ctrl.state.networks.find((n) => `net:${n.ssid}` === pick);
        const target = other ? (f.get('other') ?? '').trim() : net?.ssid;
        const psk = f.get('password') ?? '';
        const problem = (!other && !net ? (pick ? 'that network is no longer in the list: scan again' : 'pick a network') : checkSsid(target))
          ?? (net?.kind === 'unsupported' ? 'that kind of network (company log-in or WEP) is not supported' : null)
          ?? (net && net.kind !== 'open' && psk === '' ? 'that network needs a password' : null)
          ?? checkPassword(psk);
        if (problem) return send(res, 400, renderSetup(ctrl.state, { hostname, error: problem }));
        send(res, 200, renderTrying(target, hostname));
        return later(() => ctrl.connect({ ssid: target, psk, hidden: other }));
      }
      send(res, 404, page('Not found', '<p>Not found. <a href="/">Wi-Fi setup</a></p>'));
    } catch {
      if (!res.headersSent) send(res, 400, page('Error', '<p>That did not work. <a href="/">Back</a></p>'));
    }
  };
}

// ---------------------------------------------------------------- the service

async function writeFileAtomic(file, data) { // temp + fsync + rename: power is cut uncleanly on site
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(4).toString('hex')}.tmp`);
  const fh = await open(tmp, 'wx', 0o600);
  try { await fh.writeFile(data); await fh.sync(); } finally { await fh.close(); }
  await rename(tmp, file);
  const d = await open(path.dirname(file), 'r');
  try { await d.sync(); } finally { await d.close(); }
}

const realSys = () => ({
  run: (cmd, args, timeout = 30000) => new Promise((resolve) => {
    execFile(cmd, args, { timeout, encoding: 'utf8' }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: stdout ?? '', stderr: stderr || (err ? err.message : '') }));
  }),
  writeFile: writeFileAtomic,
  readFile: (p) => readFile(p, 'utf8').catch(() => null),
  unlink: (p) => unlink(p).catch(() => {}),
  now: () => Date.now(),
});

const jsonLog = (level) => (event, fields = {}) => process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields })}\n`);

async function main() {
  const { values: a } = parseArgs({ options: {
    iface: { type: 'string', default: 'wlan0' },
    wait: { type: 'string', default: '120' },
    dwell: { type: 'string', default: '300' },
    settings: { type: 'string', default: '/etc/cee/wifi-setup.ini' },
    port: { type: 'string', default: '80' },
  } });
  const log = { info: jsonLog('INFO'), warn: jsonLog('WARN') };
  const hostname = os.hostname().split('.')[0];
  let { password } = parseSettings(await readFile(a.settings, 'utf8').catch(() => ''));
  if (password && checkPassword(password)) { log.warn('wifisetup.settings', { message: `${a.settings}: ${checkPassword(password)}; the setup Wi-Fi is open` }); password = ''; }
  else if (!password) log.warn('wifisetup.settings', { message: `no [hotspot] password in ${a.settings}: the setup Wi-Fi is open` });

  let server = null;
  const ctrl = createWifiSetup({
    iface: a.iface, sys: realSys(), log, ssid: hotspotSsid(hostname), psk: password,
    waitSec: Number(a.wait), dwellSec: Number(a.dwell),
    onHotspot: async (up) => {
      if (!up) { if (server) { const s = server; server = null; s.closeAllConnections?.(); await new Promise((r) => s.close(() => r())); } return; }
      if (server) return;
      for (let i = 0; i < 10 && !server; i++) { // the address appears a moment after the connection is up
        const s = createServer(createHandler(ctrl, { hostname }));
        const ok = await new Promise((r) => { s.once('error', () => r(false)); s.listen(Number(a.port), HOTSPOT_ADDR, () => r(true)); });
        if (ok) server = s; else await new Promise((r) => setTimeout(r, 1000));
      }
      if (!server) log.warn('wifisetup.page', { message: `could not listen on ${HOTSPOT_ADDR}:${a.port}` });
    },
  });
  log.info('wifisetup.start', { iface: a.iface, waitSec: Number(a.wait), dwellSec: Number(a.dwell), ssid: hotspotSsid(hostname) });
  const stop = () => { server?.close(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  for (;;) {
    await ctrl.tick().catch((err) => log.warn('wifisetup.error', { message: err.message }));
    await new Promise((r) => setTimeout(r, 10000));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
