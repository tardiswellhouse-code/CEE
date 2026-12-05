import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPluginHost, order, PluginError, API_VERSION } from '../src/core/pluginHost.js';
import { registerStep, parseScript } from '../src/core/scriptParser.js';
import { createLogger } from '../src/lib/logger.js';

const logger = createLogger({ level: 'ERROR', stream: { write: () => {} } });
const config = { hardware: { system: {}, a: { enabled: true } }, causes: {} };
const mod = (id, extra = {}, hooks = {}) => ({ plugin: { id, name: id, apiVersion: API_VERSION, ...extra }, create: (ctx) => hooks.create?.(ctx) ?? hooks });

test('order: by needs; unknown need, cycles, bad ids, API version and duplicates refused', () => {
  const ids = order([mod('web', { needs: ['sip'] }), mod('sip', { needs: ['system'] }), mod('system')]).map((m) => m.plugin.id);
  assert.deepEqual(ids, ['system', 'sip', 'web']);
  assert.throws(() => order([mod('web', { needs: ['nope'] })]), /needs 'nope', which isn't installed/);
  assert.throws(() => order([mod('a', { needs: ['b'] }), mod('b', { needs: ['a'] })]), /circle/);
  assert.throws(() => order([mod('Bad Id')]), /lower case/);
  assert.throws(() => order([{ plugin: { id: 'x', apiVersion: 99 }, create: () => ({}) }]), /plugin API 99; this engine speaks 1/);
  assert.throws(() => order([mod('x'), mod('x')]), /two plugins with the id 'x'/);
  assert.throws(() => order([{ plugin: { id: 'x', apiVersion: 1 } }]), /must export/);
});

test('lifecycle: init / attach / start in order, stop in reverse; services; a failing stop is logged, not thrown', async () => {
  const calls = [];
  const track = (id) => ({
    create: (ctx) => ({
      init() { calls.push(`init ${id}`); ctx.provide(`svc-${id}`, { id, saw: ctx.service('svc-a') ? 'a' : null }); },
      attach(engine) { calls.push(`attach ${id} ${engine.tag}`); },
      start() { calls.push(`start ${id}`); },
      stop() { calls.push(`stop ${id}`); if (id === 'b') throw new Error('boom'); },
    }),
  });
  const host = createPluginHost({ modules: [mod('b', { needs: ['a'] }, track('b')), mod('a', {}, track('a'))], config, logger });
  await host.init();
  await host.attach({ tag: 'E' });
  await host.start();
  await host.stop();
  assert.deepEqual(calls, ['init a', 'init b', 'attach a E', 'attach b E', 'start a', 'start b', 'stop b', 'stop a']);
  assert.equal(host.service('svc-b').saw, 'a'); // b ran after a and could use its service
});

test('a service can only be provided once; two plugins can\'t reserve the same resource', async () => {
  const dup = createPluginHost({ modules: [mod('a', {}, { create: (ctx) => ({ init() { ctx.provide('x', 1); ctx.provide('x', 2); } }) })], config, logger });
  await assert.rejects(dup.init(), /service 'x' is already provided/);
  const clash = createPluginHost({ modules: [mod('a', {}, { reserves: () => ['gpio:17'] }), mod('b', {}, { reserves: () => ['gpio:17', 'gpio:18'] })], config, logger });
  await assert.rejects(clash.init(), (e) => e instanceof PluginError && /gpio:17 is claimed by both a and b/.test(e.message));
});

test('a plugin script step: registered keyword parses (with refs and column-exact errors), only on its channel kinds', () => {
  registerStep({
    kind: 'snmpTrap', keyword: 'SNMP_TRAP', channelKinds: ['logic'], instant: true,
    parse(text, { StepError, arg1 }) {
      const m = /^oid=([\d.]+)$/.exec(arg1(text, 'SNMP_TRAP'));
      if (!m) throw new StepError('expected SNMP_TRAP oid=<dotted oid>', 11);
      return { oid: m[1] };
    },
  });
  const ok = parseScript('SNMP_TRAP oid=1.3.6.1.4.1.9999.1 ; WAIT FOR 1', 'logic');
  assert.deepEqual(ok.errors, []);
  assert.deepEqual([ok.steps[0].kind, ok.steps[0].oid], ['snmpTrap', '1.3.6.1.4.1.9999.1']);
  const bad = parseScript('SNMP_TRAP nope', 'logic');
  assert.match(bad.errors[0].message, /expected SNMP_TRAP oid=/);
  assert.equal(bad.errors[0].column, 11);
  assert.match(parseScript('SNMP_TRAP oid=1.2', 'pwm').errors[0].message, /not allowed on a pwm channel/);
  assert.throws(() => registerStep({ kind: 'other', keyword: 'SNMP_TRAP', parse: () => ({}) }), /already taken/);
  assert.throws(() => registerStep({ kind: 'x2', keyword: 'lower', parse: () => ({}) }), /UPPER_CASE/);
});
