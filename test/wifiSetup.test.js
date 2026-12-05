import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  splitTerse, parseWifiList, securityKind, checkSsid, checkPassword, keyfileString, keyfileSsid, uuidFor,
  clientKeyfile, hotspotKeyfile, hotspotSsid, friendlyError, parseSettings, createWifiSetup, createHandler,
  clientFile, clientId, renderSetup, HOTSPOT_ID, HOTSPOT_ADDR,
} from '../scripts/wifi-setup.mjs';

test('nmcli terse lines: escaped colons and backslashes', () => {
  assert.deepEqual(splitTerse('a\\:b:70:WPA2'), ['a:b', '70', 'WPA2']);
  assert.deepEqual(splitTerse('back\\\\slash:5:'), ['back\\slash', '5', '']);
});

test('scan list: one entry per name (strongest), hidden and own setup Wi-Fi left out, strongest first', () => {
  const list = parseWifiList('Barn:40:WPA2\nHouse:80:WPA1 WPA2\nBarn:65:WPA2\n:90:WPA2\ntardis-setup:99:WPA2\nCafe:30:\n', 'tardis-setup');
  assert.deepEqual(list.map((n) => [n.ssid, n.signal, n.kind]), [['House', 80, 'psk'], ['Barn', 65, 'psk'], ['Cafe', 30, 'open']]);
});

test('security kinds', () => {
  assert.equal(securityKind(''), 'open');
  assert.equal(securityKind('--'), 'open');
  assert.equal(securityKind('WPA2'), 'psk');
  assert.equal(securityKind('WPA2 WPA3'), 'psk'); // mixed mode: WPA2 works
  assert.equal(securityKind('WPA3'), 'sae');
  assert.equal(securityKind('WPA2 802.1X'), 'unsupported');
  assert.equal(securityKind('WEP'), 'unsupported');
});

test('names and passwords Wi-Fi accepts', () => {
  assert.equal(checkSsid('Barn'), null);
  assert.match(checkSsid(''), /no network/);
  assert.match(checkSsid('x'.repeat(33)), /32 bytes/);
  assert.match(checkSsid('a\nb'), /control/);
  assert.equal(checkPassword(''), null);
  assert.equal(checkPassword('12345678'), null);
  assert.equal(checkPassword('a'.repeat(64).replace(/a/g, 'f')), null); // 64 hex = a raw key
  assert.match(checkPassword('short'), /8 to 63/);
  assert.match(checkPassword('pässwort1'), /characters/);
});

test('keyfile values: escapes, and SSIDs that could be misread go as bytes', () => {
  assert.equal(keyfileString(' lead\\x'), '\\slead\\\\x');
  assert.equal(keyfileSsid('Barn 2'), 'Barn 2');
  assert.equal(keyfileSsid('a;b'), '97;59;98;');
  assert.equal(keyfileSsid(' x'), '32;120;');
});

test('stable UUIDs in v4 form', () => {
  assert.equal(uuidFor('a'), uuidFor('a'));
  assert.notEqual(uuidFor('a'), uuidFor('b'));
  assert.match(uuidFor('a'), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('client profile: WPA2, WPA3, open, hidden; needs IPv4 to count as connected', () => {
  const k = clientKeyfile({ ssid: 'Barn', psk: 'pass word1', kind: 'psk', hidden: false, iface: 'wlan0' });
  assert.match(k, /^id=cee-wifi-Barn$/m);
  assert.match(k, /^interface-name=wlan0$/m);
  assert.match(k, /^key-mgmt=wpa-psk$/m);
  assert.match(k, /^psk=pass word1$/m);
  assert.match(k, /^pmf=1$/m); // WPA2 only, also on a WPA2/WPA3 network
  assert.match(k, /^powersave=2$/m);
  assert.match(k, /^may-fail=false$/m);
  assert.doesNotMatch(k, /hidden/);
  assert.match(clientKeyfile({ ssid: 'B', psk: '12345678', kind: 'sae', iface: 'wlan0' }), /^key-mgmt=sae$/m);
  const open = clientKeyfile({ ssid: 'Cafe', psk: '', kind: 'open', hidden: true, iface: 'wlan0' });
  assert.doesNotMatch(open, /wifi-security/);
  assert.match(open, /^hidden=true$/m);
});

test('setup Wi-Fi profile: access point, shared, 10.42.0.1, never autoconnects', () => {
  const k = hotspotKeyfile({ ssid: 'tardis-setup', psk: 'letmein123', iface: 'wlan0' });
  for (const l of [`id=${HOTSPOT_ID}`, 'mode=ap', 'autoconnect=false', 'method=shared', `address1=${HOTSPOT_ADDR}/24`, 'psk=letmein123', 'key-mgmt=wpa-psk']) {
    assert.ok(k.split('\n').includes(l), l);
  }
  assert.doesNotMatch(hotspotKeyfile({ ssid: 's', psk: '', iface: 'wlan0' }), /wifi-security/);
});

test('setup Wi-Fi name from the host name, within 32 bytes', () => {
  assert.equal(hotspotSsid('tardis'), 'tardis-setup');
  assert.equal(hotspotSsid('box.example.com'), 'box-setup');
  assert.equal(Buffer.byteLength(hotspotSsid('x'.repeat(40))), 32);
});

test('nmcli errors in words', () => {
  assert.match(friendlyError('Error: Connection activation failed: Secrets were required, but not provided.'), /password/);
  assert.match(friendlyError('Error: No network with SSID \'X\' found.'), /not found/);
  assert.equal(friendlyError('Error: something odd'), 'something odd');
});

test('settings: [hotspot] password, whole-line comments only (a ; in a password stays)', () => {
  assert.equal(parseSettings('# c\n[hotspot]\npassword = ab;cd#ef12\n').password, 'ab;cd#ef12');
  assert.equal(parseSettings('[other]\npassword = x\n').password, '');
  assert.equal(parseSettings('').password, '');
});

// ------------------------------------------------------------ the controller, against a fake nmcli

function rig({ known = [], scan = 'Barn:70:WPA2\nHouse:50:WPA2\n', up = () => ({ code: 0 }), joined = () => 0 } = {}) {
  let t = 0;
  const dev = { state: '30 (disconnected)', conn: '' };
  const files = new Map();
  const calls = [];
  const hot = [];
  const sys = {
    now: () => t,
    readFile: async (p) => files.get(p) ?? null,
    writeFile: async (p, d) => { files.set(p, d); },
    unlink: async (p) => { files.delete(p); },
    run: async (cmd, args) => {
      const a = args.join(' ');
      calls.push(a);
      if (cmd === 'iw') return { code: 0, stdout: 'Station aa:bb:cc:dd:ee:ff (on wlan0)\n\tinactive time: 10 ms\n'.repeat(joined()), stderr: '' };
      if (a.includes('device show')) return { code: 0, stdout: `${dev.state}\n${dev.conn}\n`, stderr: '' };
      if (a.includes('device wifi list')) return { code: 0, stdout: scan, stderr: '' };
      if (a.startsWith('-t -f NAME,TYPE,AUTOCONNECT connection show')) {
        return { code: 0, stdout: [...known.map((k) => `${k.name}:802-11-wireless:yes`), 'ata:802-3-ethernet:yes', `${HOTSPOT_ID}:802-11-wireless:no`].join('\n'), stderr: '' };
      }
      if (a.startsWith('-g 802-11-wireless.ssid')) {
        const k = known.find((x) => a.endsWith(`id ${x.name}`));
        return { code: 0, stdout: `${k?.ssid ?? ''}\n${k?.hidden ? 'yes' : 'no'}\n`, stderr: '' };
      }
      const m = /connection up id (\S+)/.exec(a);
      if (m) {
        if (m[1] === HOTSPOT_ID) { Object.assign(dev, { state: '100 (connected)', conn: HOTSPOT_ID }); return { code: 0, stdout: '', stderr: '' }; }
        const r = { stdout: '', stderr: '', ...up(m[1]) };
        if (r.code === 0) Object.assign(dev, { state: '100 (connected)', conn: m[1] });
        else Object.assign(dev, { state: '30 (disconnected)', conn: '' });
        return r;
      }
      if (a.includes('connection down')) { Object.assign(dev, { state: '30 (disconnected)', conn: '' }); }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  const log = { info: () => {}, warn: () => {} };
  const ctrl = createWifiSetup({ iface: 'wlan0', sys, log, ssid: 'tardis-setup', psk: 'letmein123', waitSec: 120, dwellSec: 300,
    connDir: '/nm', onHotspot: (u) => hot.push(u) });
  return { ctrl, dev, files, calls, hot, advance: (s) => { t += s * 1000; } };
}

test('on a network: nothing happens', async () => {
  const r = rig();
  Object.assign(r.dev, { state: '100 (connected)', conn: 'Orwickle' });
  r.advance(600);
  await r.ctrl.tick();
  assert.equal(r.ctrl.state.mode, 'client');
  assert.ok(!r.calls.some((c) => c.includes(HOTSPOT_ID)));
});

test('off every network for the wait → scan, then the setup Wi-Fi with its page', async () => {
  const r = rig();
  r.advance(60);
  await r.ctrl.tick();
  assert.equal(r.ctrl.state.mode, 'lost');
  r.advance(60);
  await r.ctrl.tick();
  assert.equal(r.ctrl.state.mode, 'hotspot');
  assert.deepEqual(r.hot, [true]);
  assert.deepEqual(r.ctrl.state.networks.map((n) => n.ssid), ['Barn', 'House']);
  assert.match(r.files.get(`/nm/${HOTSPOT_ID}.nmconnection`), /mode=ap/);
  const order = r.calls.map((c) => (c.includes('wifi list') ? 'scan' : c.includes(`up id ${HOTSPOT_ID}`) ? 'ap' : null)).filter(Boolean);
  assert.deepEqual(order, ['scan', 'ap']); // the radio cannot scan well once it is an access point
});

test('the wait starts again after being on a network', async () => {
  const r = rig();
  Object.assign(r.dev, { state: '100 (connected)', conn: 'Orwickle' });
  await r.ctrl.tick();
  r.advance(500);
  Object.assign(r.dev, { state: '30 (disconnected)', conn: '' });
  await r.ctrl.tick();
  r.advance(100);
  await r.ctrl.tick();
  assert.equal(r.ctrl.state.mode, 'lost'); // only 100 s off the network
  r.advance(20);
  await r.ctrl.tick();
  assert.equal(r.ctrl.state.mode, 'hotspot');
});

test('setup page unused for the dwell → known networks in range are tried, strongest first', async () => {
  const tried = [];
  const r = rig({
    known: [{ name: 'House', ssid: 'House' }, { name: 'Barn', ssid: 'Barn' }, { name: 'Far', ssid: 'Elsewhere' }],
    up: (id) => { tried.push(id); return id === 'House' ? { code: 0 } : { code: 4, stderr: 'Error: timeout' }; },
  });
  r.advance(120);
  await r.ctrl.tick();
  assert.equal(r.ctrl.state.mode, 'hotspot');
  r.advance(200);
  r.ctrl.touch(); // someone opened the page
  r.advance(200);
  await r.ctrl.tick();
  assert.equal(r.ctrl.state.mode, 'hotspot'); // only 200 s since the page was used
  r.advance(100);
  await r.ctrl.tick();
  assert.deepEqual(tried, ['Barn', 'House']); // Barn 70 before House 50; Elsewhere is out of range
  assert.equal(r.ctrl.state.mode, 'client');
  assert.deepEqual(r.hot, [true, false]);
});

test('no known network answers → the setup Wi-Fi comes back', async () => {
  const r = rig({ known: [{ name: 'Barn', ssid: 'Barn' }], up: () => ({ code: 4, stderr: 'Error: timeout' }) });
  r.advance(120);
  await r.ctrl.tick();
  r.advance(300);
  await r.ctrl.tick();
  assert.equal(r.ctrl.state.mode, 'hotspot');
  assert.deepEqual(r.hot, [true, false, true]);
});

test('joining a picked network: profile written as a file (no password on a command line), kept on success', async () => {
  const r = rig();
  r.advance(120);
  await r.ctrl.tick();
  assert.equal(await r.ctrl.connect({ ssid: 'Barn', psk: 'secret123', hidden: false }), true);
  assert.equal(r.ctrl.state.mode, 'client');
  assert.ok(r.ctrl.state.last.ok);
  const k = r.files.get(clientFile('Barn', '/nm'));
  assert.match(k, /^psk=secret123$/m);
  assert.doesNotMatch(k, /hidden/);
  assert.ok(!r.calls.some((c) => c.includes('secret123')));
  assert.ok(r.calls.includes(`--wait 45 connection up id ${clientId('Barn')} ifname wlan0`));
});

test('a wrong password: the new profile is removed, the reason kept, the setup Wi-Fi back', async () => {
  const r = rig({ up: () => ({ code: 4, stderr: 'Error: Connection activation failed: Secrets were required, but not provided.' }) });
  r.advance(120);
  await r.ctrl.tick();
  assert.equal(await r.ctrl.connect({ ssid: 'Barn', psk: 'wrongpass', hidden: false }), false);
  assert.equal(r.files.has(clientFile('Barn', '/nm')), false);
  assert.ok(r.calls.includes(`connection delete id ${clientId('Barn')}`));
  assert.equal(r.ctrl.state.last.ok, false);
  assert.match(r.ctrl.state.last.message, /^the password was not accepted/);
  assert.equal(r.ctrl.state.mode, 'hotspot');
  assert.match(renderSetup(r.ctrl.state, { hostname: 'tardis' }), /Could not join <b>Barn<\/b>: the password was not accepted/);
});

test('a failed retry of a network added before puts the earlier profile back', async () => {
  const r = rig({ up: () => ({ code: 4, stderr: 'Error: timeout' }) });
  r.files.set(clientFile('Barn', '/nm'), 'the earlier profile');
  r.advance(120);
  await r.ctrl.tick();
  await r.ctrl.connect({ ssid: 'Barn', psk: 'newpass12', hidden: false });
  assert.equal(r.files.get(clientFile('Barn', '/nm')), 'the earlier profile');
  assert.ok(!r.calls.some((c) => c.includes('connection delete')));
});

test('a network typed in (not in the scan) is saved as hidden', async () => {
  const r = rig();
  r.advance(120);
  await r.ctrl.tick();
  await r.ctrl.connect({ ssid: 'Secret Barn', psk: '', hidden: true });
  const k = r.files.get(clientFile('Secret Barn', '/nm'));
  assert.match(k, /^hidden=true$/m);
  assert.doesNotMatch(k, /wifi-security/);
});

// ------------------------------------------------------------ the page

function fakeRes() {
  return { code: 0, headers: {}, body: '', headersSent: false,
    writeHead(c, h) { this.code = c; this.headers = h ?? {}; this.headersSent = true; }, end(b = '') { this.body += b; } };
}
function fakeReq(method, url, host, body = '') {
  const handlers = {};
  const req = { method, url, headers: { host }, on: (ev, fn) => { handlers[ev] = fn; return req; }, destroy() {} };
  queueMicrotask(() => { if (body) handlers.data?.(Buffer.from(body)); handlers.end?.(); });
  return req;
}
const pageRig = () => {
  const done = [];
  const ctrl = {
    state: { networks: [{ ssid: '<b>Barn</b>', signal: 70, kind: 'psk' }, { ssid: 'Cafe', signal: 30, kind: 'open' }, { ssid: 'Corp', signal: 60, kind: 'unsupported' }], known: [{ name: 'Orwickle' }], last: null, scannedAt: 0 },
    touched: 0, touch() { this.touched++; },
    connect: (a) => done.push(['connect', a]), rescan: () => done.push(['rescan']),
  };
  return { ctrl, done, handle: createHandler(ctrl, { hostname: 'tardis', later: (fn) => fn() }) };
};
const post = async (handle, body, path = '/connect') => { const res = fakeRes(); await handle(fakeReq('POST', path, HOTSPOT_ADDR, body), res); return res; };

test('a phone checking for internet is sent to the page', async () => {
  const { handle, ctrl } = pageRig();
  const res = fakeRes();
  await handle(fakeReq('GET', '/generate_204', 'connectivitycheck.gstatic.com'), res);
  assert.equal(res.code, 302);
  assert.equal(res.headers.Location, `http://${HOTSPOT_ADDR}/`);
  assert.equal(ctrl.touched, 0); // a phone's own check is not someone using the page
});

test('the page lists the networks, escaped; unsupported ones cannot be picked', async () => {
  const { handle, ctrl } = pageRig();
  const res = fakeRes();
  await handle(fakeReq('GET', '/', 'tardis.local'), res);
  assert.equal(res.code, 200);
  assert.ok(res.body.includes('&lt;b&gt;Barn&lt;/b&gt;'));
  assert.ok(!res.body.includes('<b>Barn</b>'));
  assert.match(res.body, /value="net:Corp" disabled/);
  assert.match(res.body, /Already known: Orwickle/);
  assert.equal(ctrl.touched, 1);
});

test('connect: checks first, then answers and joins', async () => {
  const { handle, done } = pageRig();
  assert.match((await post(handle, 'pick=net%3A%3Cb%3EBarn%3C%2Fb%3E&password=')).body, /needs a password/);
  assert.match((await post(handle, 'pick=net%3A%3Cb%3EBarn%3C%2Fb%3E&password=short')).body, /8 to 63/);
  assert.match((await post(handle, 'pick=net%3ACorp&password=whatever1')).body, /not supported/);
  assert.match((await post(handle, 'pick=net%3AGone&password=whatever1')).body, /scan again/);
  assert.equal(done.length, 0);
  const ok = await post(handle, 'pick=net%3A%3Cb%3EBarn%3C%2Fb%3E&password=secret123');
  assert.equal(ok.code, 200);
  assert.match(ok.body, /tardis-setup/);
  assert.deepEqual(done, [['connect', { ssid: '<b>Barn</b>', psk: 'secret123', hidden: false }]]);
});

test('connect: an open network, and a hidden one typed in', async () => {
  const { handle, done } = pageRig();
  await post(handle, 'pick=net%3ACafe&password=');
  await post(handle, 'pick=other&other=+Hidden+Barn+&password=secret123');
  assert.deepEqual(done, [['connect', { ssid: 'Cafe', psk: '', hidden: false }], ['connect', { ssid: 'Hidden Barn', psk: 'secret123', hidden: true }]]);
});

test('scan again', async () => {
  const { handle, done } = pageRig();
  const res = await post(handle, '', '/rescan');
  assert.match(res.body, /Scanning/);
  assert.deepEqual(done, [['rescan']]);
});

test('the setup Wi-Fi waits while NetworkManager is joining a network', async () => {
  const r = rig();
  r.advance(130);
  Object.assign(r.dev, { state: '70 (connecting (getting IP configuration))', conn: 'Orwickle' });
  await r.ctrl.tick();
  assert.equal(r.ctrl.state.mode, 'lost');
  Object.assign(r.dev, { state: '30 (disconnected)', conn: '' });
  await r.ctrl.tick();
  assert.equal(r.ctrl.state.mode, 'hotspot'); // the join failed: no further wait
});

test('a device on the setup Wi-Fi keeps it up even before the page is opened, up to 3 × the dwell', async () => {
  const r = rig({ known: [{ name: 'Barn', ssid: 'Barn' }], joined: () => 1 });
  r.advance(120);
  await r.ctrl.tick();
  r.advance(300);
  await r.ctrl.tick();
  assert.equal(r.ctrl.state.mode, 'hotspot'); // the laptop that has just joined is not cut off
  r.advance(500);
  await r.ctrl.tick();
  assert.equal(r.ctrl.state.mode, 'hotspot');
  r.advance(100); // 900 s = 3 × dwell with nobody on the page
  await r.ctrl.tick();
  assert.equal(r.ctrl.state.mode, 'client');
});

test('the setup Wi-Fi offers no WPS', () => {
  assert.match(hotspotKeyfile({ ssid: 's', psk: 'letmein123', iface: 'wlan0' }), /^wps-method=1$/m);
});
