import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parseSyslog, severityIndex, createSyslogListener, sourceFilter, sourceProblems } from '../src/drivers/syslog.js';
import { createLogger } from '../src/lib/logger.js';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });
const HT801 = '192.168.10.24';
const GS = (sev, text) => `HT801 [c0:74:ad:ed:8d:01] [1.0.65.3] GS_ATA: USER.${sev}  ${text}\n`;

test('parseSyslog: RFC 3164 and RFC 5424 PRI', () => {
  assert.deepEqual(parseSyslog('<134>Nov 16 15:13:07 host app: hello'), { text: 'Nov 16 15:13:07 host app: hello', severity: 6, facility: 16, hostname: 'host', app: 'app' });
  assert.deepEqual(parseSyslog('<11>1 2026-11-16T15:13:07Z host app - - - boom'), { text: '1 2026-11-16T15:13:07Z host app - - - boom', severity: 3, facility: 1, hostname: 'host', app: 'app' });
});

test('parseSyslog: Grandstream FACILITY.SEVERITY token, no PRI (HT801 1.0.65.3)', () => {
  assert.equal(parseSyslog(GS('ERR   ', 'NetworkMonitor::run, Cannot find gateway c0a80a01!')).severity, severityIndex('err'));
  assert.equal(parseSyslog(GS('INFO  ', 'SigCtrl::processSigRegistered, Account 0 Registered')).severity, 6);
  assert.equal(parseSyslog(GS('DEBUG ', 'x')).severity, 7);
  const p = parseSyslog('plain text, no severity\r\n');
  assert.deepEqual(p, { text: 'plain text, no severity', severity: null, facility: null, hostname: null, app: null });
  assert.equal(parseSyslog('<999>out of range').severity, null); // PRI > 191 is not a PRI
});

test('socket: binds only when enabled with subscribers; datagrams carry the sender address', async () => {
  const sockets = [];
  const createSocket = () => {
    const s = new EventEmitter();
    s.bind = (port, addr, cb) => { s.bound = [port, addr]; cb(); };
    s.close = () => { s.closed = true; };
    sockets.push(s);
    return s;
  };
  const idle = createSyslogListener({ enabled: true, udpPort: 5140, logger, createSocket });
  await idle.start();
  assert.equal(sockets.length, 0); // nothing subscribed

  const sl = createSyslogListener({ enabled: true, udpPort: 5140, bindAddress: '192.168.10.10', logger, createSocket });
  const got = [];
  sl.subscribe((m) => got.push([m.address, m.severity, /gateway/.test(m.text)]));
  await sl.start();
  assert.deepEqual(sockets[0].bound, [5140, '192.168.10.10']);
  sockets[0].emit('message', Buffer.from(GS('ERR   ', 'Cannot find gateway c0a80a01!')), { address: HT801, port: 36697 });
  sockets[0].emit('message', Buffer.from([0xff, 0xfe, 0x00]), { address: HT801, port: 36697 }); // junk: no match, no throw
  assert.deepEqual(got[0], [HT801, 3, true]);
  assert.equal(got.length, 2); // junk is still a line (no match, no throw)
  sl.stop();
  assert.equal(sockets[0].closed, true);

  const off = createSyslogListener({ enabled: false, udpPort: 5140, logger, createSocket });
  off.subscribe(() => {});
  await off.start();
  assert.equal(sockets.length, 1); // disabled: never binds
});

test('parseSyslog: hostname and app from the header (Grandstream, RFC 3164 with a tag only, RFC 5424 nil)', () => {
  const g = parseSyslog(GS('INFO  ', 'SigCtrl::processSigRegistered, Account 0 Registered'));
  assert.deepEqual([g.hostname, g.app, g.facility, g.severity], ['HT801', 'GS_ATA', 1, 6]); // USER.INFO
  assert.deepEqual(['hostname', 'app'].map((k) => parseSyslog('<13>Nov 16 15:13:07 cron[123]: x')[k]), [null, 'cron']);
  assert.deepEqual(['hostname', 'app'].map((k) => parseSyslog('<11>1 2026-11-16T15:13:07Z - - - - - boom')[k]), [null, null]);
});

test('sources: address / subnet, severity names, facility, hostname, app — each a comma list, blank = any', () => {
  const ht = { address: HT801, severity: 3, facility: 1, hostname: 'HT801', app: 'GS_ATA' };
  assert.equal(sourceFilter({})(ht), true);
  assert.equal(sourceFilter({ address: '0.0.0.0' })(ht), true);
  assert.equal(sourceFilter({ address: '192.168.10.0/24' })(ht), true);
  assert.equal(sourceFilter({ address: '10.0.0.0/8, 192.168.10.24' })(ht), true);
  assert.equal(sourceFilter({ address: '192.168.11.0/24' })(ht), false);
  assert.equal(sourceFilter({ severity: 'warning, error' })(ht), true); // error = err
  assert.equal(sourceFilter({ severity: 'info,debug' })(ht), false);
  assert.equal(sourceFilter({ severity: 'err' })({ ...ht, severity: null }), false); // no level: only a blank list takes it
  assert.equal(sourceFilter({ facility: 'user' })(ht), true);
  assert.equal(sourceFilter({ facility: '16' })(ht), false);
  assert.equal(sourceFilter({ hostname: 'ht801', app: 'gs_ata' })(ht), true);
  assert.equal(sourceFilter({ app: 'cron' })(ht), false);
  assert.deepEqual(sourceProblems([{ key: 'messages' }, { key: 'a', address: '1.2.3/8, 10.0.0.0/33', severity: 'err, loud', facility: 'local9' }]), [
    'source.messages: the name messages is taken (syslog.messages is every line)',
    "source.a.address '1.2.3/8' is not an IPv4 address or subnet (a.b.c.d/n)",
    "source.a.address '10.0.0.0/33' is not an IPv4 address or subnet (a.b.c.d/n)",
    "source.a.severity 'loud' is not a level: emerg, alert, crit, err, warning, notice, info, debug",
    "source.a.facility 'local9' is not a facility (a name such as user or local0, or 0–23)",
  ]);
});
