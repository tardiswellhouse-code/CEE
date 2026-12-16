import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm as rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/core/configLoader.js';
import { ResourceManager } from '../src/core/resourceManager.js';
import { EffectExecutor } from '../src/core/effectExecutor.js';
import { Variables } from '../src/core/variables.js';
import { createLogger } from '../src/lib/logger.js';
import { sipRuntimes } from '../src/plugins/sip/steps.js';
import { emailRuntimes } from '../src/plugins/email/steps.js';

const PLUGINS = '[config]\nversion = 7\n[engine]\nsimulate = true\n[plugin.email]\nenabled = true\naccount.email.address = box@example.com\ncontact.owner.address = a@example.com, b@example.com\n[plugin.sip]\nenabled = true\nphone.phone.aor = doctorwho\nlisten.ata.address = 192.168.10.10\nlisten.ata.auth = none\n[plugin.pca9685]\nenabled = true\nch.0.name = a\nch.1.name = b\nch.2.name = fan\nch.2.mode = onoff\n[plugin.alsa]\nenabled = true\nsound.audio.device = dmix:CARD=x,DEV=0\n';
const DEMAT = '0.5*Math.exp(-0.12*t)*(Math.cos(t*2*Math.PI/Math.sqrt(1.7*1.7-0.12*0.12))+1)';

let base;
let n = 0;
before(async () => { base = await mkdtemp(path.join(tmpdir(), 'tardis-ex-')); });
after(() => rmdir(base, { recursive: true, force: true }));

/** lists: { name: [priority, [[channel, script, terminate], ...]] } */
async function configFor(lists) {
  let text = '';
  for (const [name, [priority, subs]] of Object.entries(lists)) {
    text += `[effectlist.${name}]\npriority = ${priority}\n`;
    for (const [channel, script, terminate = 'UNTIL channel.self'] of subs) {
      text += `[subeffect]\nchannel = ${channel}\nscript = ${script}\nterminate = ${terminate}\n`;
    }
    text += `[end.effectlist.${name}]\n`;
  }
  text += '[cause.go]\ntype = virtual\n[cause.later]\ntype = virtual\n[cause.gate]\ntype = virtual\n';
  const dir = path.join(base, `c${n++}`);
  await mkdir(dir);
  await writeFile(path.join(dir, 'plugins.ini'), PLUGINS);
  await writeFile(path.join(dir, 'mappings.ini'), `[config]\nversion = 7\n${text}`);
  return loadConfig(dir, { secretsFile: null });
}

class FakeAudio {
  constructor() { this.plays = []; }
  play(step) {
    let resolve;
    const p = { step, done: new Promise((r) => (resolve = r)), stopped: false };
    p.finish = (reason = 'completed') => resolve({ reason, file: step.path });
    p.stop = () => { p.stopped = true; resolve({ reason: 'stopped' }); };
    this.plays.push(p);
    return p;
  }
}

async function setup(lists, { hour = 12, sip = { available: false }, wallClock = null } = {}) {
  const config = await configFor(lists);
  const entries = [];
  const logger = createLogger({ level: 'DEBUG', stream: { write: (s) => entries.push(JSON.parse(s)) } });
  const values = {};
  const outputs = { set: (ch, v) => { values[ch] = v; return v; } };
  const audio = new FakeAudio();
  const vars = new Variables();
  const emails = [];
  const notifier = { send: async (m) => { emails.push(m); } };
  let now = 0;
  const ex = new EffectExecutor({
    config, outputs, audio, vars, logger,
    now: () => now, wallClock: wallClock ?? (() => new Date(2026, 10, 16, hour, 0)), autoTick: false,
  });
  const sipSteps = sipRuntimes(sip.available ? sip : null);
  for (const [k, rt] of Object.entries(sipSteps.runtimes)) ex.registerStepRuntime(k, rt);
  ex.setMetaPlayer(sipSteps.metaPlayer);
  ex.onRunEnd(sipSteps.onRunEnd);
  const contacts = new Map([['owner', 'a@example.com, b@example.com']]);
  for (const [k, rt] of Object.entries(emailRuntimes({ notifiers: new Map([['email', notifier]]), contacts }))) ex.registerStepRuntime(k, rt);
  const rm = new ResourceManager({ config, runner: ex, logger });
  const emitted = [];
  const cm = {
    emit: (c, info) => emitted.push([c, info.source]),
    activate: (s) => emitted.push(['activate', s]),
    deactivate: (s) => emitted.push(['deactivate', s]),
  };
  ex.attach({ rm, cm });
  const at = (ms) => { now = ms; ex.tick(now); };
  const ev = (name) => entries.filter((e) => e.event === name);
  return { ex, rm, values, audio, vars, emitted, emails, at, ev, state: (l) => rm.effectList(l).state };
}
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);
const flush = () => new Promise((r) => setImmediate(r));

// ------------------------------------------------------------------ equations

test('equation is written at start and every tick; open-ended runs until terminated', async () => {
  const s = await setup({ fx: [5, [['a', '0.5 + 0.5*Math.sin(t*2*Math.PI/2)', 'UNTIL sys.var.done == 1']]],
    setter: [9, [['logic', 'SET_VAR done = 1; WAIT 1']]] });
  s.rm.request('fx');
  near(s.values.a, 0.5); // t = 0, written immediately
  s.at(500);
  near(s.values.a, 1); // quarter period
  s.at(1500);
  near(s.values.a, 0);
  s.vars.set('done', 1);
  s.at(1525);
  assert.equal(s.state('fx'), 'inactive');
});

test('FOR steps chain without drift; light holds its last value (RELEASE 0)', async () => {
  const s = await setup({ fx: [5, [['a', '0.75 FOR 1; 0.25 FOR 1']]] });
  s.rm.request('fx');
  s.at(990);
  assert.equal(s.values.a, 0.75);
  s.at(1030); // a late tick: step 2 began at exactly 1000
  assert.equal(s.values.a, 0.25);
  s.at(2000);
  assert.equal(s.state('fx'), 'inactive');
  assert.equal(s.values.a, 0.25); // owner decision: hold, no snap to 0
});

test('t-range: V3 materialize (FOR 20:0) runs the demat equation backwards and lands on t = 0', async () => {
  const s = await setup({ mat: [5, [['a', `${DEMAT} FOR 20:0`]]] });
  s.rm.request('mat');
  const atT20 = s.values.a;
  assert.ok(atT20 < 0.1, `starts dim: ${atT20}`);
  s.at(10000); // halfway: t = 10
  const eq = (t) => 0.5 * Math.exp(-0.12 * t) * (Math.cos(t * 2 * Math.PI / Math.sqrt(1.7 * 1.7 - 0.12 * 0.12)) + 1);
  near(s.values.a, eq(10));
  s.at(20000);
  near(s.values.a, 1); // full brightness exactly at the end
});

test('equation errors log once and output 0 (spec §18.7)', async () => {
  const s = await setup({ fx: [5, [['a', '1 / sys.var.z FOR 1']]], setter: [9, [['logic', 'SET_VAR z = 0; WAIT 1']]] });
  s.rm.request('fx');
  s.at(100);
  s.at(200);
  assert.equal(s.values.a, 0);
  assert.equal(s.ev('equation.error').length, 1);
});

test('onoff channel: on at >= 0.5', async () => {
  const s = await setup({ fan: [5, [['fan', '1 FOR 1; 0.4 FOR 1']]] });
  s.rm.request('fan');
  assert.equal(s.values.fan, 1);
  s.at(1000);
  assert.equal(s.values.fan, 0.4); // Outputs maps < 0.5 to off; see outputs.test
});

// ------------------------------------------------------------------ RELEASE

test('RELEASE N fades linearly from the last value to 0, then ends', async () => {
  const s = await setup({ fx: [5, [['a', '0.8 FOR 1', 'UNTIL channel.self | RELEASE 2']]] });
  s.rm.request('fx');
  s.at(1000);
  near(s.values.a, 0.8);
  assert.equal(s.state('fx'), 'active');
  s.at(2000);
  near(s.values.a, 0.4);
  s.at(3000);
  assert.equal(s.values.a, 0);
  assert.equal(s.state('fx'), 'inactive');
});

test('cascade from the RM: lights release when their own sound finishes (UNTIL audio.self)', async () => {
  const s = await setup({
    demat: [2, [['audio', 'PLAY /s/takeoff.wav'], ['a', `${DEMAT} FOR 0:20`, 'UNTIL audio.self | RELEASE 0.5'],
      ['b', '0.4 + 0.4*Math.sin(t*2*Math.PI/1.7)', 'UNTIL audio.self | RELEASE 0.5']]],
  });
  s.rm.request('demat');
  s.at(5000);
  const before = s.values.b;
  s.audio.plays[0].finish();
  await flush();
  s.at(5000);
  s.at(5250);
  near(s.values.b, before * 0.5);
  s.at(5500);
  assert.equal(s.values.b, 0);
  assert.equal(s.state('demat'), 'inactive');
});

// ------------------------------------------------------------------ LOOP

test('LOOP 3 repeats the script three times, on schedule even with sparse ticks', async () => {
  const s = await setup({ fx: [5, [['a', '0.5 FOR 1', 'LOOP 3']]] });
  s.rm.request('fx');
  s.at(2500); // first tick in 2.5 s: passes 1 and 2 are over, pass 3 began at 2000
  assert.equal(s.state('fx'), 'active');
  s.at(2999);
  assert.equal(s.state('fx'), 'active');
  s.at(3000);
  assert.equal(s.state('fx'), 'inactive');
  assert.equal(s.ev('subeffect.looped').length, 2);
});

test('LOOP sys.time.hour12 at 3 o\'clock chimes 3 times (decisions.md)', async () => {
  const s = await setup({ chime: [10, [['audio', 'PLAY /s/chime.wav', 'LOOP sys.time.hour12']]] }, { hour: 15 });
  s.rm.request('chime');
  for (let i = 0; i < 5 && s.state('chime') === 'active'; i++) {
    s.audio.plays.at(-1).finish();
    await flush();
  }
  assert.equal(s.audio.plays.length, 3);
  assert.equal(s.state('chime'), 'inactive');
});

test('a list started just after the hour reads the new hour, not the last tick\'s (1 pm chimed 12, 2026-12-11)', async () => {
  let wall = new Date(2026, 11, 11, 12, 59, 59, 995);
  const s = await setup({ chime: [10, [['audio', 'PLAY /s/chime.wav', 'LOOP sys.time.hour12']]] }, { wallClock: () => wall });
  s.at(1); // a tick (another list's light running) …
  assert.equal(s.ex.sysTime().hour12, 12); // … whose formula read the clock at 12:59:59.995
  wall = new Date(2026, 11, 11, 13, 0, 0, 6); // the cron fires at 13:00:00.006, before the next tick
  s.rm.request('chime');
  for (let i = 0; i < 13 && s.state('chime') === 'active'; i++) {
    s.audio.plays.at(-1).finish();
    await flush();
  }
  assert.equal(s.audio.plays.length, 1);
});

test('sys.time is read from the clock at every use, inside a running list too (decisions.md 2026-12-16)', async () => {
  let wall = new Date(2026, 11, 16, 12, 59, 59, 990);
  const s = await setup({ fx: [5, [['logic', 'WAIT UNTIL sys.time.hour == 13; SET_VAR rang = 1; WAIT 1']]] }, { wallClock: () => wall });
  s.rm.request('fx');
  s.at(10);
  const ctx = s.ex.context();
  assert.equal(ctx.time.hour, 12);
  assert.equal(s.vars.get('rang'), 0);
  wall = new Date(2026, 11, 16, 13, 0, 0, 0);
  assert.equal(ctx.time.hour, 13); // a context kept across the hour reads the new hour
  s.at(20); // the next tick sees 13 at once
  assert.equal(s.vars.get('rang'), 1);
});

test('LOOP <expression> below 1 plays nothing', async () => {
  const s = await setup({ fx: [5, [['audio', 'PLAY /s/x.wav', 'LOOP sys.var.n']]], setter: [9, [['logic', 'SET_VAR n = 0; WAIT 1']]] });
  s.rm.request('fx');
  assert.equal(s.audio.plays.length, 0);
  assert.equal(s.state('fx'), 'inactive');
  assert.equal(s.ev('subeffect.skipped').length, 1);
});

test('LOOP FOR stops mid-iteration and releases; LOOP UNTIL checks every tick', async () => {
  const s = await setup({
    a1: [5, [['a', '0.6 FOR 1; 0.2 FOR 1', 'LOOP FOR 2.5 | RELEASE 1']]],
    b1: [5, [['b', '0.3 FOR 1', 'LOOP UNTIL sys.var.stop == 1']]],
    setter: [9, [['logic', 'SET_VAR stop = 1; WAIT 1']]],
  });
  s.rm.request('a1');
  s.rm.request('b1');
  s.at(2400);
  near(s.values.a, 0.6); // third pass, first step
  s.at(2500); // LOOP FOR 2.5 → RELEASE from 0.6 over 1 s
  s.at(3000);
  near(s.values.a, 0.3);
  s.vars.set('stop', 1);
  s.at(3025);
  assert.equal(s.state('b1'), 'inactive');
});

// ------------------------------------------------------------------ meta steps

test('meta steps: EMIT, SET_VAR then WAIT UNTIL, ACTIVATE/DEACTIVATE, CANCEL_EFFECT of itself', async () => {
  const s = await setup({
    m: [5, [['logic', 'EMIT go; SET_VAR x = 1; WAIT UNTIL sys.var.x == 1; ACTIVATE_CAUSE gate; ' +
      'DEACTIVATE_CAUSE gate; WAIT 1; CANCEL_EFFECT m IMMEDIATE; EMIT later']]],
  });
  s.rm.request('m');
  assert.deepEqual(s.emitted, [['go', 'm#0'], ['activate', 'gate'], ['deactivate', 'gate']]);
  assert.equal(s.vars.get('x'), 1);
  s.at(1000);
  assert.equal(s.state('m'), 'inactive');
  assert.equal(s.emitted.length, 3); // EMIT later did not run after the list cancelled itself
});

test('EMIT … AFTER fires even after its sub-effect was stopped (owner)', async () => {
  const s = await setup({ m: [5, [['logic', 'EMIT later AFTER 0.02; WAIT 10']]] });
  s.rm.request('m');
  s.rm.cancelEffectList('m', { immediate: true });
  assert.equal(s.emitted.length, 0);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(s.emitted, [['later', 'm#0']]);
});

test('executor shutdown drops pending EMIT … AFTER', async () => {
  const s = await setup({ m: [5, [['logic', 'EMIT later AFTER 0.02']]] });
  s.rm.request('m');
  s.ex.shutdown();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.emitted.length, 0);
});

test('SEND_EMAIL fills placeholders', async () => {
  const s = await setup({ m: [5, [['email', 'SET_VAR runs = 6; SEND_EMAIL to=a@b.c subject=Pump\\; alert body={sys.var.runs} starts by {sys.time.hour}:00']]] }, { hour: 9 });
  s.rm.request('m');
  await flush();
  assert.deepEqual(s.emails, [{ to: 'a@b.c', subject: 'Pump; alert', body: '6 starts by 9:00' }]);
});

// ------------------------------------------------------------------ audio

test('PLAY blocks until the sound ends; a broken sound ends the sub-effect (no spin)', async () => {
  const s = await setup({ snd: [5, [['audio', 'PLAY /s/hum.wav', 'LOOP 0']]] });
  s.rm.request('snd');
  s.audio.plays[0].finish();
  await flush();
  assert.equal(s.audio.plays.length, 2); // looped
  s.audio.plays[1].finish('error');
  await flush();
  assert.equal(s.state('snd'), 'inactive');
  assert.equal(s.ev('subeffect.error').length, 1);
});

test('audio RELEASE N plays on for N seconds, then stops (D3)', async () => {
  const s = await setup({ snd: [5, [['audio', 'PLAY /s/bell.wav', 'UNTIL sys.var.quiet == 1 | RELEASE 1']]],
    setter: [9, [['logic', 'SET_VAR quiet = 1; WAIT 1']]] });
  s.rm.request('snd');
  s.vars.set('quiet', 1);
  s.at(100);
  assert.equal(s.audio.plays[0].stopped, false);
  s.at(1100);
  assert.equal(s.audio.plays[0].stopped, true);
  assert.equal(s.state('snd'), 'inactive');
});

// ------------------------------------------------------------------ preemption

test('preempted mid-step: run stops at once; the winner writes its own value', async () => {
  const s = await setup({ low: [9, [['a', '0.3']]], high: [1, [['a', '0.9 FOR 1']]] });
  s.rm.request('low');
  s.at(100);
  s.rm.request('high');
  assert.equal(s.values.a, 0.9);
  assert.equal(s.state('low'), 'inactive');
  s.at(200);
  assert.equal(s.values.a, 0.9); // the stopped run no longer writes
});

// ------------------------------------------------------------------ SIP (phase 2)

class FakeSip {
  constructor() { this.available = true; this.calls = []; this.audio = new FakeAudio(); this.pending = true; this.owner = null; }
  answer(run) { this.calls.push('answer'); if (!this.pending) return false; this.pending = false; this.owner = run; return true; }
  play(step, label, run) { this.calls.push('play'); this.owner = run; return this.audio.play(step, label); }
  hangup(run) { if (this.owner && run !== this.owner) return; this.calls.push('hangup'); this.owner = null; }
  release(run) { if (run === this.owner) { this.calls.push('release'); this.owner = null; } }
}

test('meta SIP_ANSWER; PLAY; HANGUP: answers, streams into the call (not local audio), hangs up', async () => {
  const sip = new FakeSip();
  const s = await setup({ call: [2, [['phone', 'ON_HANGUP emit=later; SIP_ANSWER; PLAY greet.wav; HANGUP']]] }, { sip });
  s.rm.request('call');
  assert.deepEqual(sip.calls, ['answer', 'play']);
  assert.equal(s.audio.plays.length, 0);
  sip.audio.plays[0].finish('completed');
  await flush();
  assert.deepEqual(sip.calls, ['answer', 'play', 'hangup']);
  assert.equal(s.state('call'), 'inactive');
  assert.deepEqual(s.emitted, []);
});

test('phone hangs up first: PLAY ends (callEnded), ON_HANGUP fires; a cancelled run releases (BYE) its call', async () => {
  const sip = new FakeSip();
  const s = await setup({ call: [2, [['phone', 'ON_HANGUP emit=later; SIP_ANSWER; PLAY greet.wav; HANGUP']]] }, { sip });
  s.rm.request('call');
  sip.owner.remoteHangup();
  sip.audio.plays[0].finish('callEnded');
  await flush();
  assert.deepEqual(s.emitted, [['later', 'call#0']]);
  assert.equal(s.state('call'), 'inactive');

  const sip2 = new FakeSip();
  const s2 = await setup({ call: [2, [['phone', 'SIP_ANSWER; PLAY greet.wav; HANGUP']]] }, { sip: sip2 });
  s2.rm.request('call');
  s2.rm.cancelEffectList('call', { immediate: true });
  assert.deepEqual(sip2.calls, ['answer', 'play', 'release']);
  assert.equal(sip2.audio.plays[0].stopped, true);
});

test('SIP_ANSWER with no call waiting: WARN sip.noCall, script carries on', async () => {
  const sip = new FakeSip();
  sip.pending = false;
  const s = await setup({ call: [2, [['phone', 'SIP_ANSWER; SET_VAR x = 1']]] }, { sip });
  s.rm.request('call');
  assert.equal(s.ev('sip.noCall').length, 1);
  assert.equal(s.vars.get('x'), 1);
});

test('a meta PLAY that loses the call (callTaken) ends that sub-effect: the menu never reaches its HANGUP', async () => {
  const sip = new FakeSip();
  const s = await setup({ menu: [2, [['phone', 'SIP_ANSWER; PLAY chimes.wav; WAIT FOR 10; HANGUP'], ['a', '1 FOR 60']]] }, { sip });
  s.rm.request('menu');
  sip.owner = { other: true }; // another list took the call
  sip.audio.plays[0].finish('callTaken');
  await flush();
  assert.deepEqual(sip.calls, ['answer', 'play']); // no hangup
  assert.equal(s.ev('subeffect.callGone').length, 1);
  assert.equal(s.state('menu'), 'active'); // the light sub-effect carries on
  assert.equal(s.values.a, 1);
});

test('WAIT in a call script is just a wait (no sip.unavailable log)', async () => {
  const sip = new FakeSip();
  const s = await setup({ menu: [2, [['phone', 'SIP_ANSWER; WAIT FOR 1; HANGUP']]] }, { sip });
  s.rm.request('menu');
  s.at(1000);
  assert.deepEqual(sip.calls, ['answer', 'hangup']);
  assert.equal(s.ev('sip.unavailable').length, 0);
});

test('SIP_CALL / WAIT_ANSWER: answered → script carries on; no answer → ON_NOANSWER, ends; busy → ON_BUSY', async () => {
  const mk = (outcome, callStatus = 'calling') => {
    const sip = new FakeSip();
    sip.dial = (uri, run) => { sip.calls.push(`call ${uri} p${run.priority}`); if (callStatus === 'calling') sip.owner = run; return { status: callStatus }; };
    sip.waitAnswer = () => { sip.calls.push('wait'); return { done: Promise.resolve({ reason: outcome }), stop() {} }; };
    return sip;
  };
  const script = 'SIP_CALL sip:doctorwho@pi; SET_VAR ringing = 1; WAIT_ANSWER timeout=30; SET_VAR ringing = 0; PLAY hi.wav; HANGUP; ON_NOANSWER emit=later; ON_BUSY emit=gate';
  const sip = mk('answered');
  const s = await setup({ ring: [5, [['phone', script]]] }, { sip });
  s.rm.request('ring');
  await flush();
  assert.deepEqual(sip.calls, ['call sip:doctorwho@pi p5', 'wait', 'play']);
  assert.equal(s.vars.get('ringing'), 0);

  const sip2 = mk('noAnswer');
  const s2 = await setup({ ring: [5, [['phone', script]]] }, { sip: sip2 });
  s2.rm.request('ring');
  await flush();
  assert.deepEqual(s2.emitted, [['later', 'ring#0']]); // modifier written after: still applies
  assert.equal(s2.vars.get('ringing'), 1);
  assert.equal(s2.state('ring'), 'inactive');

  const sip3 = mk('answered', 'busy');
  const s3 = await setup({ ring: [5, [['phone', script]]] }, { sip: sip3 });
  s3.rm.request('ring');
  assert.deepEqual(s3.emitted, [['gate', 'ring#0']]);
  assert.deepEqual(sip3.calls, ['call sip:doctorwho@pi p5']);
});

test('PLAY "…" (text to speech): {sys.var.x}, {sys.time.x} and {input.<plugin>.<name>} filled in when it plays', async () => {
  const s = await setup({ say: [5, [['audio', 'SET_VAR count = 3; PLAY "Count {sys.var.count} at {sys.time.hour}, SoC {input.system.socTemp} degrees" gain=-6']]] });
  s.ex.inputs = { has: (id) => id === 'system.socTemp', current: () => ({ value: 47.26, seen: true, stale: false }) };
  s.rm.request('say');
  s.at(10);
  await flush();
  const step = s.audio.plays[0].step;
  assert.deepEqual([step.say, step.gainDb], ['Count 3 at 12, SoC 47.3 degrees', -6]);
  s.ex.inputs = { has: () => true, current: () => ({ value: 1, seen: true, stale: true }) };
  s.audio.plays[0].finish();
});

test('UNTIL CANCELLED: the script ends, the light holds its last value; CANCEL_EFFECT releases it', async () => {
  const s = await setup({ room: [5, [['a', '1 FOR 0.5 ; 0.4 FOR 0.5', 'UNTIL CANCELLED | RELEASE 1']]] });
  s.rm.request('room');
  s.at(600);
  assert.equal(s.values.a, 0.4);
  s.at(60_000); // long after the script ended
  assert.equal(s.values.a, 0.4);
  assert.equal(s.state('room'), 'active');
  s.rm.cancelEffectList('room');
  s.at(60_500);
  near(s.values.a, 0.2); // halfway through the 1 s RELEASE
  s.at(61_100);
  assert.equal(s.state('room'), 'inactive');
  const { parseTerminate } = await import('../src/core/scriptParser.js');
  assert.deepEqual(parseTerminate('UNTIL CANCELED').terminate.condition, { type: 'cancelled' });
});

test('WAIT FOR <expression>: the pause is worked out when the step starts (a random wait)', async () => {
  const s = await setup({ fx: [5, [['logic', 'SET_VAR d = 3; WAIT FOR sys.var.d * 2; EMIT later']]] });
  s.rm.request('fx');
  s.at(5990);
  assert.deepEqual(s.emitted, []);
  s.at(6000);
  assert.deepEqual(s.emitted.map((e) => e[0]), ['later']);
  const r = await setup({ r: [5, [['logic', 'WAIT FOR 5 + 15*Math.random(); EMIT later']]] });
  r.rm.request('r');
  r.at(4999);
  assert.deepEqual(r.emitted, []);
  r.at(20001);
  assert.deepEqual(r.emitted.map((e) => e[0]), ['later']);
});

// ------------------------------------------------------------------ CUE

test('CUE: WAIT CUE starts a sub-effect, UNTIL CUE ends one, with no cause emitted', async () => {
  const s = await setup({ fx: [5, [
    ['a', '0.2 FOR 1 ; CUE up ; 0.4 FOR 1 ; CUE down ; 0.6 FOR 1'],
    ['b', 'WAIT CUE up ; 1', 'UNTIL CUE down | OFF'],
  ]] });
  s.rm.request('fx');
  s.at(500);
  assert.equal(s.values.b, undefined);
  s.at(1000);
  s.at(1025);
  assert.equal(s.values.b, 1);
  s.at(2000);
  s.at(2025);
  assert.equal(s.values.b, 0);
  assert.deepEqual(s.emitted, []);
});

test('CUE is remembered: a sub-effect that reaches WAIT CUE late still goes', async () => {
  const s = await setup({ fx: [5, [['a', 'CUE go ; 1 FOR 3'], ['b', '0.3 FOR 1 ; WAIT CUE go ; 0.9 FOR 1']]] });
  s.rm.request('fx');
  s.at(1000);
  s.at(1025);
  assert.equal(s.values.b, 0.9);
});

test('CUE in loops: each WAIT CUE uses one sending, so the follower keeps step', async () => {
  const s = await setup({ fx: [5, [
    ['a', 'CUE beat ; 1 FOR 1', 'LOOP 2'],
    ['b', 'WAIT CUE beat ; SET_VAR n = sys.var.n + 1 ; 0.5 FOR 0.5', 'LOOP 2'],
    ['logic', 'WAIT UNTIL sys.var.n >= 0'],
  ]] });
  s.rm.request('fx');
  s.at(25);
  assert.equal(s.vars.get('n'), 1);
  s.at(900);
  assert.equal(s.vars.get('n'), 1); // the second beat has not been sent yet
  s.at(1000);
  s.at(1025);
  assert.equal(s.vars.get('n'), 2);
});

test('CUE that can no longer come: the waiter and the terminate both end, the list completes', async () => {
  const s = await setup({ fx: [5, [
    ['a', 'WAIT FOR 1 ; WAIT UNTIL sys.var.never == 1 ; CUE go', 'UNTIL sys.var.quit == 1'],
    ['b', 'WAIT CUE go ; 1', 'UNTIL channel.self | OFF'],
    ['logic', 'WAIT FOR 5', 'UNTIL CUE go'],
  ]], setter: [9, [['logic', 'SET_VAR never = 0 ; SET_VAR quit = 0']]] });
  s.values.b = 0.7;
  s.rm.request('fx');
  s.at(1000);
  assert.equal(s.state('fx'), 'active');
  s.vars.set('quit', 1);
  s.at(1025);
  s.at(1050);
  assert.equal(s.values.b, 0);
  assert.equal(s.state('fx'), 'inactive');
});

test('CUE belongs to one run: a new run of the list has to be cued again', async () => {
  const s = await setup({ fx: [5, [['a', 'CUE go ; 1 FOR 1'], ['logic', 'WAIT CUE go ; SET_VAR n = sys.var.n + 1 ; WAIT FOR 2']]] });
  s.rm.request('fx');
  s.at(25);
  assert.equal(s.rm.cueCount('fx', 'go'), 1);
  s.rm.cancelEffectList('fx', { immediate: true });
  assert.equal(s.state('fx'), 'inactive');
  s.rm.request('fx');
  assert.equal(s.rm.cueCount('fx', 'go'), 1); // this run's own sending, not 2
});

test('| OFF: a light goes off at once when its sub-effect ends or is cancelled (no fade)', async () => {
  const s = await setup({ fx: [5, [['a', '0.8 FOR 1', 'UNTIL channel.self | OFF']]], held: [6, [['b', '1', 'UNTIL CANCELLED | OFF']]] });
  s.rm.request('fx');
  s.rm.request('held');
  s.at(500);
  assert.equal(s.values.a, 0.8);
  s.at(1000);
  assert.equal(s.values.a, 0);
  assert.equal(s.state('fx'), 'inactive');
  assert.equal(s.values.b, 1);
  s.rm.cancelEffectList('held');
  s.at(1010);
  assert.equal(s.values.b, 0);
  assert.equal(s.state('held'), 'inactive');
});

// ------------------------------------------------------------------ IF / ELSE (decisions.md 2026-11-24)

// path: each branch appends a digit, so sys.var.path shows which ran, in order. The never-run "init"
// list only declares the variables (the loader insists every variable read is set somewhere).
const INIT = ['logic', 'SET_VAR mode = 0 ; SET_VAR a = 0 ; SET_VAR b = 0 ; SET_VAR dim = 0'];
const mark = (d) => `SET_VAR path = sys.var.path * 10 + ${d}`;

test('IF / ELSE IF / ELSE / END IF: the first true branch runs, then past END IF; checked again on every LOOP', async () => {
  const s = await setup({ init: [9, [INIT]], fx: [5, [['logic',
    `IF sys.var.mode == 1 ; ${mark(1)} ; ELSE IF sys.var.mode == 2 ; ${mark(2)} ; WAIT FOR 1 ; ELSE ; ${mark(3)} ; END IF ; ${mark(9)} ; WAIT FOR 1`,
    'LOOP 3']]] });
  s.vars.set('mode', 2);
  s.rm.request('fx');
  s.at(0);
  assert.equal(s.vars.get('path'), 2); // ELSE IF taken, waiting inside it
  s.at(1000);
  assert.equal(s.vars.get('path'), 29); // then past END IF
  s.vars.set('mode', 1);
  s.at(2000); // second pass: mode is now 1
  s.vars.set('mode', 7);
  s.at(3000); // third pass: nothing matches → ELSE
  assert.equal(s.vars.get('path'), 291939); // passes: ELSE IF then after; IF then after; ELSE then after
});

test('IF without ELSE skips to END IF; IF blocks nest; a light IF ends its branch with an open LEVEL', async () => {
  const s = await setup({
    init: [9, [INIT]],
    fx: [5, [['logic', `IF sys.var.a == 1 ; IF sys.var.b == 1 ; ${mark(1)} ; END IF ; ${mark(2)} ; END IF ; ${mark(3)}`]]],
    light: [5, [['a', 'IF sys.var.dim == 1 ; LEVEL 0.25 ; ELSE ; LEVEL 1 ; END IF']]],
  });
  s.vars.set('a', 1);
  s.rm.request('fx');
  s.at(0);
  assert.equal(s.vars.get('path'), 23); // the inner IF was false: skipped to its END IF
  s.vars.set('dim', 1);
  s.rm.request('light');
  s.at(100);
  s.at(200);
  assert.equal(s.values.a, 0.25);
});

test('IF / ELSE parse errors: unmatched parts, no condition, a step after an open level', async () => {
  const { parseScript } = await import('../src/core/scriptParser.js');
  const err = (t, kind = 'logic') => parseScript(t, kind).errors.map((e) => e.message).join(' | ');
  assert.match(err('IF sys.var.x == 1 ; EMIT a'), /IF without END IF/);
  assert.match(err('EMIT a ; END IF'), /END IF without an IF/);
  assert.match(err('ELSE ; EMIT a'), /ELSE without an IF/);
  assert.match(err('IF sys.var.x ; ELSE ; ELSE ; END IF'), /a second ELSE in one IF/);
  assert.match(err('IF ; EMIT a ; END IF'), /IF needs a condition/);
  assert.match(err('IF sys.var.x ; LEVEL 1 ; EMIT a ; END IF', 'pwm'), /unreachable/);
  assert.equal(err('IF sys.var.x ; LEVEL 1 ; ELSE ; LEVEL 0 ; END IF', 'pwm'), '');
  assert.match(err('IF sys.var.nobody == 1 ; EMIT a ; END IF'), /^$/); // names are checked by the loader, not here
});
