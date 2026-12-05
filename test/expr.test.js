import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileExpr, ExprError } from '../src/core/expr.js';

const ctx = {
  t: 2,
  time: { hour: 14, hour12: 2, minute: 30, second: 5, dayOfWeek: 6 },
  var: (n) => ({ count: 3, level: 0.25 })[n] ?? 0,
  channel: (n) => ({ idle: n === 'audio1', priority: 7, queueDepth: 1 }),
  effectList: (n) => ({ state: n === 'phone.dematerialize' ? 'active' : 'inactive', active: n === 'phone.dematerialize' }),
};
const ev = (src, opts = { allowT: true }) => compileExpr(src, opts).fn(ctx);
const fails = (src, re, opts = { allowT: true }) =>
  assert.throws(() => compileExpr(src, opts), (e) => e instanceof ExprError && re.test(e.message));

test('arithmetic and JS precedence', () => {
  assert.equal(ev('1 + 2 * 3'), 7);
  assert.equal(ev('(1 + 2) * 3'), 9);
  assert.equal(ev('10 - 4 - 3'), 3); // left-assoc
  assert.equal(ev('2 ** 3 ** 2'), 512); // right-assoc
  assert.equal(ev('-2 + 5'), 3);
  assert.equal(ev('(-2) ** 2'), 4);
  assert.equal(ev('7 % 4'), 3);
  assert.equal(ev('.5 + 1e-1'), 0.6);
  assert.equal(ev('1 / 0'), Infinity); // executor turns non-finite into equation.error
});

test('comparison, logic, ternary', () => {
  assert.equal(ev('1 < 2 && 2 <= 2 && 3 > 2 && 3 >= 4'), false);
  assert.equal(ev('1 == 1 && 1 != 2 && 1 === 1 && 1 !== 2'), true);
  assert.equal(ev("1 == '1'"), false); // strict
  assert.equal(ev('!true || false'), false);
  assert.equal(ev('t > 1 ? 10 : 20'), 10);
  assert.equal(ev('false ? 1 : true ? 2 : 3'), 2);
});

test('the V3 equations from spec Appendix B', () => {
  const demat = '0.5*Math.exp(-0.12*t)*(Math.cos(t*2*Math.PI/Math.sqrt(1.7*1.7-0.12*0.12))+1)';
  const e = compileExpr(demat, { allowT: true });
  assert.ok(Math.abs(e.fn({ t: 0 }) - 1) < 1e-12);
  assert.ok(e.fn({ t: 0.85 }) < 0.01);
  const interior = 'Math.max(0, 0.4*Math.exp(-0.12*t)*(Math.cos(t*2*Math.PI/Math.sqrt(1.7*1.7-0.12*0.12))+1)+0.2-0.06*t)';
  assert.equal(compileExpr(interior, { allowT: true }).fn({ t: 20 }), 0);
});

test('Math whitelist, constants and arity', () => {
  assert.equal(ev('Math.max(1, 5, 3)'), 5);
  assert.equal(ev('Math.atan2(0, 1)'), 0);
  assert.equal(ev('Math.round(Math.PI * 100) / 100'), 3.14);
  assert.ok(ev('Math.random()') < 1);
  fails('Math.eval(1)', /not an allowed function/);
  fails('Math.constructor', /unknown Math member/);
  fails('Math.toString()', /not an allowed function/);
  fails('Math.__proto__', /unknown Math member/);
  fails('Math.hasOwnProperty("x")', /not an allowed function/);
  fails('Math.sin', /is a function/);
  fails('Math.sin(1, 2)', /takes 1 argument/);
  fails('Math.max()', /at least one argument/);
});

test('sys.* and rm.* names resolve through the context', () => {
  assert.equal(ev('sys.time.hour12'), 2);
  assert.equal(ev('sys.var.count + 1'), 4);
  assert.equal(ev('rm.channel.audio1.idle'), true);
  assert.equal(ev('rm.channel.topLight.queueDepth'), 1);
  assert.equal(ev("rm.effectList.phone.dematerialize.state == 'active'"), true);
  assert.equal(ev('rm.effectList.phone.dematerialize.active'), true);
});

test('references are collected with columns', () => {
  const e = compileExpr('sys.var.a + rm.channel.fan.idle + rm.effectList.chime.1am.active', {});
  assert.deepEqual(e.refs.vars, [{ name: 'a', column: 1 }]);
  assert.deepEqual(e.refs.channels, [{ name: 'fan', column: 13 }]);
  assert.deepEqual(e.refs.effectLists, [{ name: 'chime.1am', column: 35 }]);
  assert.equal(e.constant, false);
});

test('constant expressions are folded', () => {
  const e = compileExpr('0.25 * 2', {});
  assert.equal(e.constant, true);
  assert.equal(e.value, 0.5);
  assert.equal(compileExpr('Math.random()', {}).constant, false);
});

test('t only where allowed; rm.* only where allowed', () => {
  fails('t > 1', /only available in equation steps/, {});
  fails('rm.channel.fan.idle', /not available here/, { allowRm: false });
});

test('anything outside the grammar is rejected', () => {
  fails('process.exit(1)', /unknown name 'process.exit'|not a function/);
  fails('require', /unknown name 'require'/);
  fails('this', /unknown name 'this'/);
  fails('constructor', /unknown name/);
  fails('sys.var.__proto__.x', /unknown name/);
  fails('x = 1', /assignment/);
  fails('a[0]', /unexpected character '\['/);
  fails('1; 2', /';' cannot appear/);
  fails('() => 1', /unexpected|assignment/);
  fails('`x`', /unexpected character/);
  fails('rm.channel.fan.idel', /unknown channel property 'idel'/);
  fails('sys.time.hours', /unknown sys.time property/);
  fails('-2 ** 2', /parentheses before '\*\*'/);
  fails('', /empty expression/);
  fails('1 +', /unexpected end of expression/);
  fails('(1 + 2', /expected '\)'/);
  fails("'open", /unterminated string/);
  fails('2x', /after number/);
});

test('errors carry a column', () => {
  try {
    compileExpr('1 + foo', { allowT: true });
    assert.fail();
  } catch (e) {
    assert.equal(e.column, 5);
  }
});

test('flicker(t [, rate [, seed]]): 0–1, repeatable for the same t (so lights flicker in unison), smooth, seed changes the pattern', async () => {
  const { compileExpr, flicker } = await import('../src/core/expr.js');
  const e = compileExpr('flicker(t)', { allowT: true });
  const vals = Array.from({ length: 200 }, (_, i) => e.fn({ t: i * 0.025 }));
  assert.ok(vals.every((v) => v >= 0 && v <= 1));
  assert.equal(e.fn({ t: 1.234 }), e.fn({ t: 1.234 }));
  assert.ok(Math.max(...vals) - Math.min(...vals) > 0.4, 'it does flicker');
  assert.ok(vals.slice(1).every((v, i) => Math.abs(v - vals[i]) < 0.5), 'no jumps between 25 ms ticks at rate 8');
  assert.notEqual(flicker(1.3, 8, 1), flicker(1.3, 8, 0));
  assert.equal(compileExpr('0.3 + 0.7*flicker(t, 12, 2)', { allowT: true }).constant, false);
  assert.throws(() => compileExpr('flicker(t, 1, 2, 3)', { allowT: true }), /1 to 3 arguments/);
});

test('in.<input>: a plugin input reading, and .stale', () => {
  const c = compileExpr('in.onewire.wellTemp < 2 && !in.onewire.wellTemp.stale');
  assert.deepEqual(c.refs.inputs.map((r) => r.name), ['onewire.wellTemp', 'onewire.wellTemp']);
  assert.equal(c.constant, false);
  const read = (id, p) => (p === 'stale' ? false : { 'onewire.wellTemp': 1.5 }[id]);
  assert.equal(c.fn({ ...ctx, input: read }), true);
  assert.equal(compileExpr('in.gpio.pir + 1').fn({ ...ctx, input: () => 1 }), 2);
  // a dotted input id still works; only a final .stale is the stale flag
  assert.equal(compileExpr('in.file.a.b').refs.inputs[0].name, 'file.a.b');
  // no inputs (a context without them): 0, and stale
  assert.equal(compileExpr('in.gpio.pir').fn(ctx), 0);
  assert.equal(compileExpr('in.gpio.pir.stale').fn(ctx), true);
  fails('in.pir', /full name/);
});

test('timeParts: year / month / day numbers; date and clock as text', async () => {
  const { timeParts } = await import('../src/core/expr.js');
  const t = timeParts(new Date(2026, 11, 4, 9, 5, 7));
  assert.deepEqual([t.year, t.month, t.day, t.hour, t.hour12, t.dayOfWeek], [2026, 12, 4, 9, 9, 5]);
  assert.equal(t.date, '2026-12-04');
  assert.equal(t.clock, '09:05:07');
});
