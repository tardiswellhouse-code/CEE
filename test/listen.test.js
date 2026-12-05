// Listen rows (decisions.md 2026-12-04): syslog and the web on one or more addresses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dgram from 'node:dgram';
import { resolveAddress, listenProblems, discoverListen } from '../src/lib/listen.js';
import { createSyslogListener } from '../src/drivers/syslog.js';
import { createWebRegistry, createWebServer } from '../src/web/server.js';
import { listenRows } from '../scripts/migrate-listen.mjs';
import { whereToLines } from '../scripts/migrate-where.mjs';
import { createLogger } from '../src/lib/logger.js';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });
const NETS = { lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
  eth0: [{ family: 'IPv4', address: '192.168.10.10', cidr: '192.168.10.10/24' }], wlan0: [{ family: 'IPv4', address: '10.10.42.53', cidr: '10.10.42.53/24' }] };

test('an address is an IPv4 address (as written) or an interface name (its address now)', () => {
  assert.equal(resolveAddress('192.168.10.10', NETS), '192.168.10.10');
  assert.equal(resolveAddress('0.0.0.0', NETS), '0.0.0.0');
  assert.equal(resolveAddress('wlan0', NETS), '10.10.42.53');
  assert.equal(resolveAddress('wlan1', NETS), null);
  assert.deepEqual(listenProblems([{ key: 'a', address: '0.0.0.0', port: 5140 }, { key: 'b', address: 'eth0', port: 5140 }, { key: 'c', address: '1.2.3', port: 1 }]),
    ['listen.c.address \'1.2.3\' is neither an IPv4 address (0.0.0.0 = all) nor an interface name',
      'listen.b and listen.a: 0.0.0.0 on port 5140 takes every interface — use another port for the other row']);
  const d = discoverListen([{ key: 'ata', address: '192.168.10.10', port: 5140 }], 5140, NETS);
  assert.deepEqual(d.found.map((f) => [f.label, f.configured]), [['eth0 192.168.10.10', true], ['wlan0 10.10.42.53', false], ['all interfaces', false]]);
  assert.deepEqual(d.found[1].suggest, { address: '10.10.42.53', port: 5140 });
});

test('syslog: a socket per row; lines from each arrive as one stream', async () => {
  const ports = [];
  for (let i = 0; i < 2; i++) { // two free UDP ports
    const s = dgram.createSocket('udp4');
    await new Promise((r) => s.bind(0, '127.0.0.1', r));
    ports.push(s.address().port);
    s.close();
  }
  const l = createSyslogListener({ enabled: true, listen: ports.map((port, i) => ({ key: `r${i}`, address: '127.0.0.1', port })), logger });
  const got = [];
  l.subscribe((m) => got.push(m.text));
  await l.start();
  const send = (port, text) => new Promise((r) => { const c = dgram.createSocket('udp4'); c.send(text, port, '127.0.0.1', () => { c.close(); r(); }); });
  await send(ports[0], 'one');
  await send(ports[1], 'two');
  await new Promise((r) => setTimeout(r, 100));
  l.stop();
  assert.deepEqual(got.sort(), ['one', 'two']);
});

test('web: the same pages on every listen row', async () => {
  const s = createWebServer({ cfg: { listen: [{ key: 'a', address: '127.0.0.1', port: 0 }, { key: 'b', address: '127.0.0.1', port: 0 }] },
    registry: createWebRegistry(), logger, getState: () => ({ engine: {} }) });
  await s.start();
  const ports = s.addresses().map((b) => b.port);
  assert.equal(ports.length, 2);
  const get = (port) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/control', headers: { Host: `127.0.0.1:${port}` } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.deepEqual([await get(ports[0]), await get(ports[1])], [200, 200]);
  s.stop();
});

test('config 5 → 6: bindAddress / udpPort and interface / port become listen.main rows; missing ones keep the old default', () => {
  assert.equal(listenRows('[plugin.syslog]\nbindAddress = 0.0.0.0\nudpPort = 5140   # HT801\n[plugin.web]\ninterface = wlan0\nport = 8080\n'),
    '[plugin.syslog]\nlisten.main.address = 0.0.0.0\nlisten.main.port = 5140   # HT801\n[plugin.web]\nlisten.main.address = wlan0\nlisten.main.port = 8080\n');
  assert.equal(listenRows('[plugin.web]\nenabled = true\ninterface =\n'), '[plugin.web]\nenabled = true\nlisten.main.address = 127.0.0.1\n');
  assert.match(listenRows('[plugin.syslog]\nenabled = true\n'), /listen\.main\.address = 0\.0\.0\.0 {3}# was the default/);
});

test('config 6 → 7: an event cause\'s where rows become lines for every cause it fires (emitOnChange too, which goes)', () => {
  const v6 = ['[cause.mail]', 'type = event', 'input = email.mail', 'where.0.field = fromAddress', 'where.0.test = equals',
    'where.0.text = me@example.com   # only mine', 'line.0.when = contains', 'line.0.text = demat', 'line.0.emit = fx.demat',
    'line.1.when = contains', 'line.1.text = ring', 'line.1.emit = fx.ring', '', '[cause.all]', 'type = event', 'input = syslog.messages',
    'emitOnChange = any.line', 'where.0.field = address', 'where.0.test = equals', 'where.0.text = 10.0.0.1', '',
    '[cause.pir]', 'type = logic', 'where.0.test = kept', ''].join('\n');
  assert.equal(whereToLines(v6), ['[cause.mail]', 'type = event', 'input = email.mail', 'line.0.when = contains', 'line.0.text = demat',
    'line.0.emit = fx.demat', 'line.1.when = contains', 'line.1.text = ring', 'line.1.emit = fx.ring',
    'line.2.field = fromAddress', 'line.2.when = equals', 'line.2.text = me@example.com   # only mine', 'line.2.emit = fx.demat',
    'line.3.field = fromAddress', 'line.3.when = equals', 'line.3.text = me@example.com   # only mine', 'line.3.emit = fx.ring', '',
    '[cause.all]', 'type = event', 'input = syslog.messages', 'line.0.field = address', 'line.0.when = equals', 'line.0.text = 10.0.0.1',
    'line.0.emit = any.line', '', '[cause.pir]', 'type = logic', 'where.0.test = kept', ''].join('\n'));
});
