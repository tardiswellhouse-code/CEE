import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseScript, parseTerminate } from '../src/core/scriptParser.js';
import { registerBuiltinSteps } from '../src/plugins/steps.js';

registerBuiltinSteps();

const ok = (text, kind) => {
  const r = parseScript(text, kind);
  assert.deepEqual(r.errors, [], JSON.stringify(r.errors));
  return r;
};
const err = (text, kind, re) => {
  const r = parseScript(text, kind);
  assert.ok(r.errors.some((e) => re.test(e.message)), JSON.stringify(r.errors));
  return r.errors;
};
const term = (text) => {
  const r = parseTerminate(text);
  assert.deepEqual(r.errors, [], JSON.stringify(r.errors));
  return r.terminate;
};

// ---------------------------------------------------------------- equations

test('equation completions: open, FOR n, FOR a:b (reversed), UNTIL', () => {
  const r = ok('0.75 FOR 4; 0.5*t FOR 20:0; 0.2 UNTIL channel.audio1; 1', 'pwm');
  assert.deepEqual(r.steps.map((s) => s.completion?.type ?? null), ['for', 'range', 'until', null]);
  assert.deepEqual(r.steps[1].completion, { type: 'range', from: 20, to: 0, seconds: 20 });
  assert.deepEqual(r.steps[2].completion.until, { type: 'channel', name: 'audio1' });
  assert.equal(r.steps[0].expr.value, 0.75);
  assert.equal(r.takesTime, true);
});

test('keywords are case-insensitive and whitespace is normalised', () => {
  const r = ok('  0.5   for 2 ;;  emit  x.y  ', 'pwm');
  assert.equal(r.steps.length, 2);
  assert.equal(r.steps[1].cause, 'x.y');
});

test('FOR/UNTIL inside parentheses is not a completion keyword', () => {
  // (contrived: no names called FOR exist, but the splitter must respect nesting)
  const r = ok("Math.max(0, 1) FOR 3", 'pwm');
  assert.equal(r.steps[0].completion.seconds, 3);
});

test('UNTIL expression with rm.* references', () => {
  const r = ok('0.4 UNTIL rm.channel.audio1.idle && sys.var.n > 2', 'pwm');
  assert.deepEqual(r.refs.channels.map((c) => c.name), ['audio1']);
  assert.deepEqual(r.refs.varsRead.map((v) => v.name), ['n']);
});

test('unreachable step after an open-ended equation', () => {
  err('0.5; 0.2 FOR 1', 'pwm', /unreachable: step 1 has no FOR\/UNTIL/);
});

test('equation errors carry the step and column in the script', () => {
  const [e] = err('0.5 FOR 1; 0.5 + foo FOR 2', 'pwm', /unknown name 'foo'/);
  assert.equal(e.step, 2);
  assert.equal(e.column, 18);
});

test('bad FOR values', () => {
  err('0.5 FOR 0', 'pwm', /positive number/);
  err('0.5 FOR x', 'pwm', /needs a number/);
  err('0.5 FOR 3:3', 'pwm', /two different values/);
});

// ---------------------------------------------------------------- per-channel rules

test('motor steps only on motor channels', () => {
  ok('RIGHT; 0.75 FOR 4; 0.5 FOR 3; LEFT; 0.25 FOR 2; STOP', 'motor');
  err('RIGHT; 1 FOR 1', 'pwm', /RIGHT is not allowed on a pwm channel/);
});

test('PLAY: files, directories, t-range; audio and phone channels only', () => {
  const r = ok('PLAY /s/a.wav; PLAY /s/themes/; PLAY /s/b.WAV t=8:10; WAIT FOR 1', 'audio');
  assert.deepEqual(r.steps.map((s) => [s.path, s.isDir, s.range]), [
    ['/s/a.wav', false, null],
    ['/s/themes/', true, null],
    ['/s/b.WAV', false, { from: 8, to: 10 }],
    [undefined, undefined, undefined],
  ]);
  err('PLAY /s/a.mp3', 'audio', /plays .wav files/);
  err('PLAY /s/a.wav t=5:2', 'audio', /0 <= a < b/);
  err('PLAY /s/a.wav', 'pwm', /PLAY is not allowed on a pwm channel/);
  ok('SIP_ANSWER; PLAY /s/doctor_warning.wav; HANGUP', 'phone');
  err('PLAY /s/a.wav', 'logic', /PLAY is not allowed on a logic channel/);
  const g = ok('PLAY /s/hum.wav gain=-30; PLAY /s/b.wav t=1:2 gain=-6dB; PLAY /s/c.wav gain=-3 t=0:1', 'audio').steps;
  assert.deepEqual(g.map((s) => [s.path, s.gainDb, s.range]), [['/s/hum.wav', -30, null], ['/s/b.wav', -6, { from: 1, to: 2 }], ['/s/c.wav', -3, { from: 0, to: 1 }]]);
  err('PLAY /s/a.wav gain=6', 'audio', /only make a sound quieter/);
});

test('equations are not allowed on audio or conduits', () => {
  err('0.5 FOR 1', 'audio', /an equation step is not allowed on an audio channel/);
  err('0.5 FOR 1', 'logic', /not allowed on a logic channel/);
  err('0.5 FOR 1', 'email', /not allowed on a email channel/);
});

test('SIP steps only on phone channels; SEND_EMAIL only on the email conduit; logic steps everywhere', () => {
  ok('SIP_CALL sip:100@192.168.10.24; WAIT_ANSWER timeout=30; ON_NOANSWER emit=phone.noAnswer; ' +
    'ON_HANGUP emit=phone.hungUp; PLAY /s/x.wav; HANGUP', 'phone');
  err('SIP_ANSWER', 'logic', /not allowed on a logic channel/);
  err('SEND_EMAIL to=a@b.c subject=x body=y', 'phone', /not allowed on a phone channel/);
  ok('EMIT x; WAIT 1; SET_VAR n = 1', 'email');
  assert.equal(ok('SIP_CALL', 'phone').steps[0].uri, null); // this channel's phone
  err('SIP_ANSWER', 'audio', /not allowed on an audio channel/);
  err('SIP_CALL 100', 'phone', /sip: or sips: URI \(got '100'\)/);
  assert.equal(ok('SIP_CALL sips:200@192.168.10.10', 'phone').steps[0].uri, 'sips:200@192.168.10.10');
  err('WAIT_ANSWER 30', 'phone', /timeout=/);
});

// ---------------------------------------------------------------- logic steps

test('logic steps parse to structured steps with refs', () => {
  const r = ok('EMIT a.b AFTER 2.5; CANCEL_EFFECT pumpAlarm IMMEDIATE; CANCEL_CHANNEL topLight; ' +
    'SET_VAR n = sys.var.n + 1; ACTIVATE_CAUSE pumpStartCounter; DEACTIVATE_CAUSE pumpStartCounter; WAIT 2', 'logic');
  const [emit, cancel, cancelCh, setVar] = r.steps;
  assert.deepEqual([emit.cause, emit.afterSec], ['a.b', 2.5]);
  assert.deepEqual([cancel.name, cancel.immediate], ['pumpAlarm', true]);
  assert.equal(cancelCh.name, 'topLight');
  assert.equal(setVar.name, 'n');
  assert.deepEqual(r.refs.causes.map((c) => c.name), ['a.b']);
  assert.deepEqual(r.refs.causeTargets.map((c) => c.name), ['pumpStartCounter', 'pumpStartCounter']);
  assert.deepEqual(r.refs.varsSet.map((v) => v.name), ['n']);
  assert.deepEqual(r.refs.varsRead.map((v) => v.name), ['n']);
  assert.equal(r.steps.at(-1).completion.seconds, 2);
});

test('logic steps are allowed on output and audio channels', () => {
  ok('EMIT x; 1 FOR 2; EMIT y', 'pwm');
  ok('PLAY /s/a.wav; EMIT done', 'audio');
});

test('SEND_EMAIL: fields with spaces, placeholders', () => {
  const r = ok('SEND_EMAIL to=admin@example.com subject=Pump Alert body=Pump ran {sys.var.runs} times at {sys.time.hour}:00', 'email');
  assert.deepEqual([r.steps[0].to, r.steps[0].subject, r.steps[0].body],
    [[{ address: 'admin@example.com' }], 'Pump Alert', 'Pump ran {sys.var.runs} times at {sys.time.hour}:00']);
  assert.deepEqual(r.refs.varsRead.map((v) => v.name), ['runs']);
  // several recipients; a bare name is a contact ([plugin.email] contact.<name>, checked by the loader)
  const many = ok('SEND_EMAIL to=owner, b@example.com subject=x', 'email');
  assert.deepEqual(many.steps[0].to, [{ contact: 'owner' }, { address: 'b@example.com' }]);
  assert.deepEqual(many.refs.contacts.map((c) => c.name), ['owner']);
  err('SEND_EMAIL to=no body@x subject=x', 'email', /neither an email address nor a contact name/);
  err('SEND_EMAIL subject=x', 'email', /expected SEND_EMAIL/);
  err('SEND_EMAIL to=a@b.c subject=x body={rm.channel.fan.idle}', 'email', /unknown placeholder/);
});

test('\\; is a literal semicolon inside a step', () => {
  const r = ok('SEND_EMAIL to=a@b.c subject=Pump\\; well body=Check\\; then reset; EMIT done', 'email');
  assert.equal(r.steps.length, 2);
  assert.equal(r.steps[0].subject, 'Pump; well');
  assert.equal(r.steps[0].body, 'Check; then reset');
  assert.equal(ok('PLAY /s/odd\\;name.wav', 'audio').steps[0].path, '/s/odd;name.wav');
  err('0.5 + 1\\;2 FOR 1', 'pwm', /';' cannot appear/); // still never valid in an expression
});

test('malformed logic steps', () => {
  err('EMIT', 'logic', /expected EMIT/);
  err('EMIT a b', 'logic', /expected EMIT/);
  err('SET_VAR x', 'logic', /expected SET_VAR/);
  err('SET_VAR x = t', 'logic', /'t' is only available in equation steps/);
  err('WAIT', 'logic', /WAIT needs/);
  err('WAIT FOR 1:2', 'logic', /t-range/);
  err('IF x THEN y', 'logic', /write IF <condition> ; <steps> ; END IF/);
  err('HANGUP now', 'phone', /takes no arguments/);
});

test('instant-only scripts take no time', () => {
  assert.equal(ok('EMIT a; EMIT b', 'logic').takesTime, false);
  assert.equal(ok('EMIT a; WAIT 1', 'logic').takesTime, true);
});

// ---------------------------------------------------------------- terminate

test('terminate conditions (spec §7.10)', () => {
  assert.deepEqual(term('UNTIL channel.self | RELEASE 0'), { condition: { type: 'self' }, releaseSec: 0 });
  assert.deepEqual(term('UNTIL channel.audio1 | RELEASE 0.5'), { condition: { type: 'channel', name: 'audio1' }, releaseSec: 0.5 });
  assert.deepEqual(term('UNTIL effectList.phone.dematerialize').condition, { type: 'effectList', name: 'phone.dematerialize' });
  assert.equal(term('UNTIL rm.channel.audio1.idle || sys.var.x > 1 | RELEASE 1').condition.type, 'expr');
  assert.deepEqual(term('LOOP').condition, { type: 'loop', count: null });
  assert.deepEqual(term('LOOP 0 | RELEASE 1').condition, { type: 'loop', count: null });
  assert.deepEqual(term('LOOP 3').condition, { type: 'loop', count: 3 });
  assert.deepEqual(term('LOOP FOR 30').condition, { type: 'loopFor', seconds: 30 });
  assert.deepEqual(term('LOOP UNTIL channel.audio1').condition, { type: 'loopUntil', until: { type: 'channel', name: 'audio1' } });
  assert.equal(term('loop until sys.var.n >= 3').condition.until.type, 'expr');
});

test('LOOP <expression> for chimes (decisions.md)', () => {
  const c = term('LOOP sys.time.hour12 | RELEASE 0').condition;
  assert.equal(c.type, 'loopExpr');
  assert.equal(c.expr.fn({ time: { hour12: 9 } }), 9);
});

test('terminate errors', () => {
  const bad = (text, re) => {
    const r = parseTerminate(text);
    assert.ok(r.errors.some((e) => re.test(e.message)), JSON.stringify(r.errors));
  };
  bad('RELEASE 1', /expected UNTIL/);
  bad('UNTIL channel.self | RELEASE -1', /non-negative/);
  bad('UNTIL channel.self | RELEASE x', /non-negative/);
  bad('UNTIL a | b', /expected '<condition> \| RELEASE/);
  bad('LOOP FOR 0', /positive number/);
  bad('UNTIL', /needs a condition/);
  bad('LOOP t * 2', /'t' is only available/);
  bad('UNTIL channel.self extra', /unknown name|invalid channel/);
});

test('channel.self is only valid in terminate', () => {
  err('0.5 UNTIL channel.self', 'pwm', /only valid in a terminate line/);
});

test('PLAY … loop: any order with t= and gain=; not with a directory', () => {
  const s = ok('PLAY /s/hum.wav gain=-28 loop; PLAY /s/b.wav loop t=1:2; PLAY /s/c.wav', 'audio').steps;
  assert.deepEqual(s.map((x) => [x.path, x.loop, x.gainDb, x.range]),
    [['/s/hum.wav', true, -28, null], ['/s/b.wav', true, 0, { from: 1, to: 2 }], ['/s/c.wav', false, 0, null]]);
  err('PLAY /s/themes/ loop', 'audio', /needs a single \.wav file/);
});

test('UNTIL CAUSE / LOOP UNTIL CAUSE in terminate lines only; the cause is a checked name', () => {
  const t = parseTerminate('UNTIL CAUSE dawn | OFF');
  assert.deepEqual(t.errors, []);
  assert.deepEqual(t.terminate.condition, { type: 'cause', name: 'dawn' });
  assert.equal(t.terminate.off, true);
  assert.deepEqual(t.refs.causes.map((c) => c.name), ['dawn']);
  assert.deepEqual(parseTerminate('LOOP UNTIL CAUSE night.end').terminate.condition, { type: 'loopUntil', until: { type: 'cause', name: 'night.end' } });
  assert.match(parseTerminate('UNTIL CAUSE').errors[0].message, /expected CAUSE <name>/);
  assert.match(parseScript('WAIT UNTIL CAUSE dawn', 'logic').errors[0].message, /only valid in a terminate line/);
});

test('LEVEL <value> [FOR | UNTIL]: an equation step with a name; only where equations are', () => {
  const r = parseScript('LEVEL 0.5 FOR 3 ; LEVEL 1', 'pwm');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.steps.map((s) => [s.kind, s.level, s.expr.fn({}), s.completion?.seconds ?? null]), [['equation', true, 0.5, 3], ['equation', true, 1, null]]);
  assert.equal(parseScript('LEVEL sys.var.dim UNTIL sys.var.dim == 0', 'onoff').errors.length, 0);
  assert.match(parseScript('LEVEL', 'pwm').errors[0].message, /LEVEL needs a value/);
  assert.match(parseScript('LEVEL 1 ; LEVEL 0', 'pwm').errors[0].message, /unreachable/);
  assert.equal(parseScript('LEVEL 1', 'audio').errors.length, 1); // not a sound's step
});

test('ENGINE_RESTART: logic only, no arguments; date / clock placeholders are known', () => {
  assert.deepEqual(parseScript('PLAY bye.wav', 'audio').errors, []);
  const ok = parseScript('WAIT FOR 2 ; ENGINE_RESTART', 'logic');
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.steps.at(-1).kind, 'engineRestart');
  assert.match(parseScript('ENGINE_RESTART now', 'logic').errors[0].message, /takes no arguments/);
  assert.match(parseScript('ENGINE_RESTART', 'pwm').errors[0].message, /ENGINE_RESTART|not allowed|channel/i);
  assert.deepEqual(parseScript('APPEND_FILE name=x.csv text={sys.time.date},{sys.time.clock},{sys.time.year}', 'file').errors, []);
  assert.match(parseScript('APPEND_FILE name=x.csv text={sys.time.week}', 'file').errors[0].message, /unknown placeholder/);
});
