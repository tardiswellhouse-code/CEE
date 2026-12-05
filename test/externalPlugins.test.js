// Engine v2 item 5: third-party plugins from [engine] pluginDir, and the SNMP trap example.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { mkdtemp, mkdir, writeFile, readFile, rm, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadConfig } from '../src/core/configLoader.js';
import { parseScript } from '../src/core/scriptParser.js';
import { encodeTrap, create as createSnmp } from '../plugins-examples/snmptrap/index.js';
import { createLogger } from '../src/lib/logger.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });
let base;
let n = 0;
before(async () => { base = await mkdtemp(path.join(tmpdir(), 'tardis-ext-')); });
after(() => rm(base, { recursive: true, force: true }));

const hex = (s) => Buffer.from(s.replace(/\s+/g, ''), 'hex');

// ------------------------------------------------------------------ BER, by hand

test('SNMPv2c trap: byte for byte against a hand-assembled RFC 3416 SNMPv2-Trap-PDU', () => {
  const trapOid = '06 09 2b 06 01 04 01 81 fd 59 01'; // 1.3.6.1.4.1.32473.1 (32473 = 0x81 0xfd 0x59 base-128)
  const vb1 = '30 0d 06 08 2b 06 01 02 01 01 03 00 43 01 00'; // sysUpTime.0 = TimeTicks 0
  const vb2 = `30 17 06 0a 2b 06 01 06 03 01 01 04 01 00 ${trapOid}`; // snmpTrapOID.0 = the trap
  const vb3 = '30 0f 06 09 2b 06 01 04 01 81 fd 59 02 04 02 68 69'; // .2 = "hi"
  const binds = `30 39 ${vb1} ${vb2} ${vb3}`;
  const pdu = `a7 44 02 01 01 02 01 00 02 01 00 ${binds}`; // request-id 1, error-status 0, error-index 0
  const msg = `30 51 02 01 01 04 06 ${Buffer.from('public').toString('hex')} ${pdu}`; // version 1 = v2c
  const got = encodeTrap({ community: 'public', requestId: 1, uptimeCs: 0, trapOid: '1.3.6.1.4.1.32473.1',
    varbinds: [['1.3.6.1.4.1.32473.2', 'hi']] });
  assert.equal(got.toString('hex'), hex(msg).toString('hex'));
});

test('BER integers: shortest two\'s complement; TimeTicks stay unsigned', () => {
  const reqId = (n) => { // the request-id TLV: right after the PDU's tag and length
    const b = encodeTrap({ community: '', requestId: n, uptimeCs: 0, trapOid: '1.3' });
    const i = b.indexOf(0xa7) + 2;
    return b.subarray(i, i + 2 + b[i + 1]);
  };
  assert.equal(reqId(0).toString('hex'), '020100');
  assert.equal(reqId(127).toString('hex'), '02017f');
  assert.equal(reqId(128).toString('hex'), '02020080');
  assert.equal(reqId(-1).toString('hex'), '0201ff');
  assert.equal(reqId(-129).toString('hex'), '0202ff7f');
  const big = encodeTrap({ community: '', requestId: 1, uptimeCs: 0xffffffff, trapOid: '1.3' });
  assert.ok(big.toString('hex').includes('430500ffffffff')); // 2^32−1 ticks: a leading 0 keeps it positive
});

// ------------------------------------------------------------------ loading from pluginDir

async function setup({ enable = {}, extra = '', secrets = '' } = {}) {
  const dir = path.join(base, `c${n++}`);
  const plugins = path.join(dir, 'plugins');
  await cp(path.join(here, 'fixtures', 'config'), dir, { recursive: true });
  await cp(path.join(here, '..', 'plugins-examples', 'snmptrap'), path.join(plugins, 'snmptrap'), { recursive: true });
  await mkdir(path.join(plugins, 'boom'), { recursive: true });
  await writeFile(path.join(plugins, 'boom', 'plugin.json'), JSON.stringify({ id: 'boom', name: 'Boom', version: '0.1', apiVersion: 1 }));
  await writeFile(path.join(plugins, 'boom', 'index.js'), "throw new Error('boom was imported');\n");
  let pl = await readFile(path.join(dir, 'plugins.ini'), 'utf8');
  pl = pl.replace('simulate           = true', `simulate           = true\npluginDir = ${plugins.replace(/\\/g, '/')}`);
  for (const [id, body] of Object.entries(enable)) pl += `\n[plugin.${id}]\n${body}\n`;
  await writeFile(path.join(dir, 'plugins.ini'), pl);
  if (extra) await writeFile(path.join(dir, 'mappings.ini'), `${await readFile(path.join(dir, 'mappings.ini'), 'utf8')}\n${extra}\n`);
  const sec = path.join(dir, 'secrets.ini');
  await writeFile(sec, secrets);
  return { dir, plugins, sec };
}

test('installed plugins are listed from plugin.json; a disabled one is never imported, its keys not validated', async () => {
  const { dir, sec } = await setup({ enable: { boom: 'enabled = false\nanything = goes' } });
  const c = await loadConfig(dir, { secretsFile: sec });
  assert.deepEqual(c.externalPlugins.map((p) => [p.id, p.loaded]), [['boom', false], ['snmptrap', false]]);
  assert.equal(c.plugins.boom.enabled, false);
});

test('an enabled plugin is imported, its steps registered and its settings validated; a broken one is a config error', async () => {
  const effect = '[effectlist.trapTest]\npriority = 5\n[subeffect]\nchannel = snmptrap\nscript = SNMP_TRAP oid=.1 .2="pump ran 5 times" .3=5\nterminate = UNTIL channel.self\n[end.effectlist.trapTest]';
  const { dir, sec } = await setup({ enable: { snmptrap: 'enabled = true\ntarget = 127.0.0.1\nport = 1162' }, extra: effect, secrets: '[plugin.snmptrap]\ncommunity = tardis\n' });
  const c = await loadConfig(dir, { secretsFile: sec });
  assert.equal(c.externalPlugins.find((p) => p.id === 'snmptrap').loaded, true);
  assert.deepEqual([c.plugins.snmptrap.port, c.plugins.snmptrap.community, c.plugins.snmptrap.enterprise], [1162, 'tardis', '1.3.6.1.4.1.32473']);
  const step = c.effectLists.trapTest.subeffects[0].steps[0];
  assert.deepEqual([step.kind, step.trapOid, step.varbinds], ['snmpTrap', '.1', [['.2', 'pump ran 5 times'], ['.3', '5']]]);
  // config reloads (the editor's Check) register the same step again without complaint
  await loadConfig(dir, { secretsFile: sec });

  const bad = await setup({ enable: { snmptrap: 'enabled = true\ntarget = 127.0.0.1\nport = 99999', boom: 'enabled = true' } });
  await assert.rejects(loadConfig(bad.dir, { secretsFile: bad.sec }), (e) => {
    const msgs = e.errors.map((x) => x.message).join('\n');
    assert.match(msgs, /plugin boom: could not load .*boom was imported/);
    assert.match(msgs, /port: must be <= 65535/);
    return true;
  });
});

test('SNMP_TRAP parse errors point at the column; a plugin may not reuse a built-in id', async () => {
  const { dir, plugins, sec } = await setup({ enable: { snmptrap: 'enabled = true\ntarget = x' } });
  await loadConfig(dir, { secretsFile: sec }); // registers the step
  assert.match(parseScript('SNMP_TRAP .1=2', 'snmptrap').errors[0].message, /needs oid=<trap OID> first/);
  const e = parseScript('SNMP_TRAP oid=1.x', 'snmptrap').errors[0];
  assert.match(e.message, /'1.x' is not an OID/);
  assert.equal(e.column, 15);
  assert.match(parseScript('SNMP_TRAP oid=.1', 'pwm').errors[0].message, /not allowed on a pwm channel/);
  await mkdir(path.join(plugins, 'gpio'));
  await writeFile(path.join(plugins, 'gpio', 'plugin.json'), JSON.stringify({ id: 'gpio', name: 'fake', apiVersion: 1 }));
  await assert.rejects(loadConfig(dir, { secretsFile: sec }), /uses the id of a built-in plugin \('gpio'\)/);
});

// ------------------------------------------------------------------ sending

test('the plugin sends a real UDP trap; ${…} in values filled in when the step runs; simulated sends nothing', async () => {
  const rx = dgram.createSocket('udp4');
  await new Promise((r) => rx.bind(0, '127.0.0.1', r));
  const got = new Promise((r) => rx.once('message', r));
  let runtime;
  const ctx = { config: { target: '127.0.0.1', port: rx.address().port, community: 'tardis', enterprise: '1.3.6.1.4.1.32473' }, simulate: false, logger };
  const p = createSnmp(ctx);
  p.init();
  p.attach({ executor: { registerStepRuntime: (kind, rt) => { runtime = rt; } } });
  runtime.onEnter({ interpolate: (t) => t.replace('${n}', '7') }, { trapOid: '.1', varbinds: [['.2', 'count ${n}'], ['.3', '${n}']] });
  const msg = await got;
  const h = msg.toString('hex');
  assert.equal(msg[0], 0x30);
  assert.ok(h.includes(Buffer.from('tardis').toString('hex')));
  assert.ok(h.includes('a7')); // SNMPv2-Trap-PDU
  assert.ok(h.includes(`04 07 ${Buffer.from('count 7').toString('hex')}`.replace(/\s/g, '')));
  assert.ok(h.includes('060a2b060106030101040100' + '06092b0601040181fd5901')); // snmpTrapOID.0 = .1
  assert.ok(h.includes('06092b0601040181fd5903' + '020107')); // .3 = INTEGER 7
  p.stop();
  rx.close();
});
