import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/core/configLoader.js';
import { ResourceManager } from '../src/core/resourceManager.js';
import { createLogger } from '../src/lib/logger.js';

// ------------------------------------------------------------------ fixture config

const PLUGINS = `
[config]
version = 7
[engine]
simulate = true
[plugin.pca9685]
enabled = true
ch.0.name = a
ch.1.name = b
ch.2.name = c
`;

/** Effect lists in a compact form: name: { priority, policy, idempotent, subs: [[channel, terminate]] } */
function mappings(lists) {
  let out = '';
  for (const [name, l] of Object.entries(lists)) {
    out += `[effectlist.${name}]\npriority = ${l.priority}\n`;
    if (l.policy) out += `preemptionPolicy = ${l.policy}\n`;
    if (l.idempotent === false) out += 'idempotent = false\n';
    for (const [channel, terminate = 'UNTIL channel.self'] of l.subs) {
      const script = channel === 'logic' ? 'WAIT 1' : channel.startsWith('audio') ? 'PLAY /s/x.wav' : '1';
      out += `[subeffect]\nchannel = ${channel}\nscript = ${script}\nterminate = ${terminate}\n`;
    }
    out += `[end.effectlist.${name}]\n`;
  }
  return out;
}

let base;
let n = 0;
before(async () => {
  base = await mkdtemp(path.join(tmpdir(), 'tardis-rm-'));
});
after(() => rm(base, { recursive: true, force: true }));

async function configFor(lists, { streams, extra = '' } = {}) {
  const dir = path.join(base, `c${n++}`);
  await mkdir(dir);
  await writeFile(path.join(dir, 'plugins.ini'), `${PLUGINS}[plugin.alsa]\nenabled = true\nsound.audio.device = dmix:CARD=x,DEV=0\n${streams ? `sound.audio.maxStreams = ${streams}\n` : ''}`);
  await writeFile(path.join(dir, 'mappings.ini'), `[config]\nversion = 7\n${mappings(lists)}${extra}`);
  return loadConfig(dir, { secretsFile: null });
}

// ------------------------------------------------------------------ fake runner

class FakeRunner {
  constructor() {
    this.runs = []; // every start, in order
    this.autoRelease = true; // stop(false) ends at once (RELEASE 0); false = test ends it
  }
  start(job, { onEnded }) {
    const run = { ...job, state: 'running', onEnded };
    this.runs.push(run);
    return {
      stop: (immediate) => {
        if (run.state !== 'running' && run.state !== 'releasing') return;
        if (immediate) run.state = 'killed';
        else {
          run.state = 'releasing';
          if (this.autoRelease) this.end(run, 'released');
        }
      },
    };
  }
  end(run, reason = 'completed') {
    if (run.state === 'killed' || run.state === 'ended') return;
    run.state = 'ended';
    run.onEnded(reason);
  }
  /** Most recent run of list#index. */
  get(list, index = 0) {
    return this.runs.findLast((r) => r.list === list && r.index === index);
  }
  finish(list, index = 0) {
    this.end(this.get(list, index));
  }
  started() {
    return this.runs.map((r) => `${r.list}#${r.index}`);
  }
}

function setup(config, opts = {}) {
  const entries = [];
  const logger = createLogger({ level: 'DEBUG', stream: { write: (s) => entries.push(JSON.parse(s)) } });
  const runner = new FakeRunner();
  const rmgr = new ResourceManager({ config, runner, logger, ...opts });
  const ev = (name) => entries.filter((e) => e.event === name);
  return { rm: rmgr, runner, entries, ev };
}
const state = (rmgr, name) => rmgr.effectList(name).state;

// ------------------------------------------------------------------ basics

test('a request on free channels starts every sub-effect at once', async () => {
  const cfg = await configFor({ show: { priority: 5, subs: [['a'], ['b'], ['logic']] } });
  const { rm: r, runner } = setup(cfg);
  r.request('show', { cause: 'x' });
  assert.deepEqual(runner.started(), ['show#0', 'show#1', 'show#2']);
  assert.equal(state(r, 'show'), 'active');
  assert.equal(r.channel('a').idle, false);
  assert.equal(r.channel('a').priority, 5);
  assert.equal(r.isBusy('show'), true);
});

test('a list completes when all its sub-effects end; channels are freed', async () => {
  const cfg = await configFor({ show: { priority: 5, subs: [['a'], ['b']] } });
  const { rm: r, runner, ev } = setup(cfg);
  r.request('show');
  runner.finish('show', 0);
  assert.equal(state(r, 'show'), 'active');
  assert.equal(r.channel('a').idle, true);
  runner.finish('show', 1);
  assert.equal(state(r, 'show'), 'inactive');
  assert.equal(ev('effectList.completed').length, 1);
});

test('logic-only lists never wait for channels', async () => {
  const cfg = await configFor({ hog: { priority: 1, subs: [['a']] }, notes: { priority: 99, subs: [['logic'], ['logic']] } });
  const { rm: r, runner } = setup(cfg);
  r.request('hog');
  r.request('notes');
  assert.deepEqual(runner.started(), ['hog#0', 'notes#0', 'notes#1']);
});

// ------------------------------------------------------------------ queueing & priority

test('a lower-priority request waits; it starts when the channel frees', async () => {
  const cfg = await configFor({ high: { priority: 2, subs: [['a']] }, low: { priority: 9, subs: [['a'], ['b']] } });
  const { rm: r, runner } = setup(cfg);
  r.request('high');
  r.request('low');
  assert.equal(state(r, 'low'), 'waiting');
  assert.equal(r.channel('b').idle, true); // never holds part of its channels while waiting
  assert.equal(r.channel('a').queueDepth, 1);
  runner.finish('high');
  assert.equal(state(r, 'low'), 'active');
});

test('when a channel frees, the highest-priority waiter wins; ties go first-come', async () => {
  const cfg = await configFor({
    hold: { priority: 1, subs: [['a']] },
    p5first: { priority: 5, subs: [['a']] },
    p3: { priority: 3, subs: [['a']] },
    p5second: { priority: 5, subs: [['a']] },
  });
  const { rm: r, runner } = setup(cfg);
  r.request('hold');
  r.request('p5first');
  r.request('p3');
  r.request('p5second');
  runner.finish('hold');
  assert.equal(state(r, 'p3'), 'active');
  runner.finish('p3');
  assert.equal(state(r, 'p5first'), 'active');
  assert.equal(state(r, 'p5second'), 'waiting');
});

test('equal priority never preempts', async () => {
  const cfg = await configFor({ one: { priority: 5, subs: [['a']] }, two: { priority: 5, subs: [['a']] } });
  const { rm: r } = setup(cfg);
  r.request('one');
  r.request('two');
  assert.equal(state(r, 'one'), 'active');
  assert.equal(state(r, 'two'), 'waiting');
});

test('queue overflow evicts the oldest waiter for that channel', async () => {
  const lists = { hold: { priority: 1, subs: [['a']] } };
  for (let i = 0; i < 4; i++) lists[`w${i}`] = { priority: 9, subs: [['a']] };
  const cfg = await configFor(lists);
  const { rm: r, ev } = setup(cfg, { queueDepth: 2 });
  r.request('hold');
  for (let i = 0; i < 4; i++) r.request(`w${i}`);
  assert.deepEqual(['w0', 'w1', 'w2', 'w3'].map((x) => state(r, x)), ['inactive', 'inactive', 'waiting', 'waiting']);
  assert.equal(ev('rm.queue.overflow').length, 2);
});

// ------------------------------------------------------------------ preemption

test('STOP_ALL (default): losing one channel stops the whole list (owner rule)', async () => {
  const cfg = await configFor({ low: { priority: 9, subs: [['a'], ['b']] }, high: { priority: 2, subs: [['a']] } });
  const { rm: r, runner, ev } = setup(cfg);
  r.request('low');
  r.request('high');
  assert.equal(state(r, 'low'), 'inactive');
  assert.equal(runner.get('low', 0).state, 'killed');
  assert.equal(runner.get('low', 1).state, 'killed'); // b was not contested but stops too
  assert.equal(r.channel('b').idle, true);
  assert.equal(state(r, 'high'), 'active');
  assert.equal(ev('effectList.preempted')[0].policy, 'STOP_ALL');
  runner.finish('high');
  assert.equal(state(r, 'low'), 'inactive'); // no resumption
});

test('RESTART_WHEN_CLEAR: whole list stops, then restarts from the beginning', async () => {
  const cfg = await configFor({
    low: { priority: 9, policy: 'RESTART_WHEN_CLEAR', subs: [['a'], ['b']] },
    high: { priority: 2, subs: [['a']] },
  });
  const { rm: r, runner } = setup(cfg);
  r.request('low');
  r.request('high');
  assert.equal(state(r, 'low'), 'waiting');
  assert.equal(r.channel('b').idle, true);
  runner.finish('high');
  assert.equal(state(r, 'low'), 'active');
  assert.deepEqual(runner.started(), ['low#0', 'low#1', 'high#0', 'low#0', 'low#1']); // fresh runs
});

test('CONTINUE_PARTIAL (opt-in): only the taken sub-effect stops and restarts later', async () => {
  const cfg = await configFor({
    alarm: { priority: 3, policy: 'CONTINUE_PARTIAL', subs: [['audio'], ['logic']] },
    phone: { priority: 2, subs: [['audio']] },
  }, { streams: 1 });
  const { rm: r, runner, ev } = setup(cfg);
  r.request('alarm');
  r.request('phone');
  assert.equal(state(r, 'alarm'), 'active');
  assert.equal(runner.get('alarm', 0).state, 'killed');
  assert.equal(runner.get('alarm', 1).state, 'running'); // logic part carries on
  assert.equal(r.channel('audio').queueDepth, 1);
  runner.finish('phone');
  assert.equal(runner.get('alarm', 0).state, 'running'); // a new run, from the beginning
  assert.equal(runner.runs.filter((x) => x.list === 'alarm' && x.index === 0).length, 2);
  assert.equal(ev('effectList.resumed').length, 1);
});

test('a RELEASE fade in progress is cut short by a higher-priority list', async () => {
  const cfg = await configFor({ low: { priority: 9, subs: [['a', 'UNTIL channel.self | RELEASE 3']] }, high: { priority: 1, subs: [['a']] } });
  const { rm: r, runner } = setup(cfg);
  runner.autoRelease = false;
  r.request('low');
  r.cancelChannel('a');
  assert.equal(runner.get('low').state, 'releasing');
  assert.equal(r.channel('a').idle, false); // still owned while fading
  r.request('high');
  assert.equal(runner.get('low').state, 'killed');
  assert.equal(state(r, 'high'), 'active');
});

test('a waiting list can preempt only holders of strictly lower priority, all channels at once', async () => {
  const cfg = await configFor({
    peer: { priority: 5, subs: [['b']] },
    low: { priority: 9, subs: [['a']] },
    want: { priority: 5, subs: [['a'], ['b']] },
  });
  const { rm: r } = setup(cfg);
  r.request('peer');
  r.request('low');
  r.request('want'); // could take a from low, but b is held at equal priority → waits, low untouched
  assert.equal(state(r, 'want'), 'waiting');
  assert.equal(state(r, 'low'), 'active');
});

// ------------------------------------------------------------------ re-trigger, cancel

test('re-trigger of a running non-idempotent list restarts it from the beginning', async () => {
  const cfg = await configFor({ fx: { priority: 5, idempotent: false, subs: [['a'], ['b']] } });
  const { rm: r, runner, ev } = setup(cfg);
  r.request('fx');
  r.request('fx');
  assert.equal(runner.runs.length, 4);
  assert.equal(runner.runs[0].state, 'killed');
  assert.equal(state(r, 'fx'), 'active');
  assert.equal(ev('effectList.restarted').length, 1);
});

test('CANCEL_EFFECT: waiting list leaves the queue; active list releases (or stops IMMEDIATE)', async () => {
  const cfg = await configFor({ hold: { priority: 1, subs: [['a']] }, q: { priority: 9, subs: [['a']] }, b: { priority: 5, subs: [['b', 'UNTIL channel.self | RELEASE 2']] } });
  const { rm: r, runner, ev } = setup(cfg);
  r.request('hold');
  r.request('q');
  assert.equal(r.cancelEffectList('q'), true);
  assert.equal(state(r, 'q'), 'inactive');
  assert.equal(ev('effectList.cancelled.queued').length, 1);

  runner.autoRelease = false;
  r.request('b');
  r.cancelEffectList('b');
  assert.equal(runner.get('b').state, 'releasing');
  assert.equal(state(r, 'b'), 'active');
  runner.end(runner.get('b'), 'released');
  assert.equal(state(r, 'b'), 'inactive');

  r.cancelEffectList('hold', { immediate: true });
  assert.equal(runner.get('hold').state, 'killed');
  assert.equal(state(r, 'hold'), 'inactive');
  assert.equal(r.cancelEffectList('hold'), false);
});

// ------------------------------------------------------------------ cascade

test('spec §7.11 with the pool: lights run until their own sound ends (UNTIL audio.self)', async () => {
  const cfg = await configFor({
    demat: { priority: 2, subs: [['logic'], ['audio'], ['a', 'UNTIL audio.self | RELEASE 0.5'], ['b', 'UNTIL audio.self | RELEASE 0.5']] },
  });
  const { rm: r, runner } = setup(cfg);
  runner.autoRelease = false;
  r.request('demat');
  assert.equal(runner.get('demat', 2).state, 'running'); // its sound is playing at arm time
  runner.finish('demat', 1); // takeoff sound ends
  assert.equal(runner.get('demat', 2).state, 'releasing');
  assert.equal(runner.get('demat', 3).state, 'releasing');
  runner.end(runner.get('demat', 2), 'released');
  runner.end(runner.get('demat', 3), 'released');
  runner.finish('demat', 0);
  assert.equal(state(r, 'demat'), 'inactive');
});

test('level-triggered: UNTIL channel.X with X already idle stops at once (owner)', async () => {
  const cfg = await configFor({ flash: { priority: 5, subs: [['a', 'UNTIL channel.audio | RELEASE 1']] } });
  const { rm: r, runner } = setup(cfg);
  r.request('flash');
  assert.equal(runner.get('flash').state, 'ended'); // released straight away
  assert.equal(state(r, 'flash'), 'inactive');
});

test('UNTIL effectList.Y, and cascades chain transitively', async () => {
  const cfg = await configFor({
    sound: { priority: 5, subs: [['audio']] },
    follower: { priority: 6, subs: [['a', 'UNTIL effectList.sound']] },
    tail: { priority: 7, subs: [['b', 'UNTIL effectList.follower']] },
  });
  const { rm: r, runner } = setup(cfg);
  r.request('sound');
  r.request('follower');
  r.request('tail');
  assert.equal(state(r, 'tail'), 'active');
  runner.finish('sound');
  assert.deepEqual(['sound', 'follower', 'tail'].map((x) => state(r, x)), ['inactive', 'inactive', 'inactive']);
});

test('channel reassigned in the same pass is not "idle" for level-triggered dependents', async () => {
  const cfg = await configFor({
    music: { priority: 9, subs: [['audio']] },
    phone: { priority: 2, subs: [['audio']] },
    lights: { priority: 5, subs: [['a', 'UNTIL channel.audio']] },
  }, { streams: 1 });
  const { rm: r, runner } = setup(cfg);
  r.request('music');
  r.request('lights');
  r.request('phone'); // takes the only stream from music: audio stays busy → lights keep running
  assert.equal(state(r, 'lights'), 'active');
  runner.finish('phone'); // now audio really goes idle
  assert.equal(state(r, 'lights'), 'inactive');
});

// ------------------------------------------------------------------ robustness

test('a sub-effect that ends synchronously inside start() is handled', async () => {
  const cfg = await configFor({ quick: { priority: 5, subs: [['a'], ['b']] } });
  const { rm: r, runner } = setup(cfg);
  const start = runner.start.bind(runner);
  runner.start = (job, cb) => {
    const h = start(job, cb);
    if (job.index === 0) runner.finish('quick', 0);
    return h;
  };
  r.request('quick');
  assert.equal(state(r, 'quick'), 'active'); // index 1 still running
  runner.finish('quick', 1);
  assert.equal(state(r, 'quick'), 'inactive');
});

test('a runner that throws ends that sub-effect with an error log', async () => {
  const cfg = await configFor({ bad: { priority: 5, subs: [['a']] } });
  const { rm: r, runner, ev } = setup(cfg);
  runner.start = () => { throw new Error('no hardware'); };
  r.request('bad');
  assert.equal(state(r, 'bad'), 'inactive');
  assert.equal(r.channel('a').idle, true);
  assert.equal(ev('subeffect.error').length, 1);
});

test('stopAll stops everything immediately and clears queues', async () => {
  const cfg = await configFor({ one: { priority: 1, subs: [['a']] }, two: { priority: 9, subs: [['a']] } });
  const { rm: r, runner } = setup(cfg);
  r.request('one');
  r.request('two');
  r.stopAll();
  assert.equal(runner.get('one').state, 'killed');
  assert.deepEqual([state(r, 'one'), state(r, 'two')], ['inactive', 'inactive']);
});

// ------------------------------------------------------------------ pooled audio channel

test('pool: up to maxStreams sounds play together', async () => {
  const cfg = await configFor({
    hum: { priority: 99, subs: [['audio']] },
    demat: { priority: 2, subs: [['audio'], ['a', 'UNTIL audio.self']] },
    bell: { priority: 3, subs: [['audio']] },
  }, { streams: 3 });
  const { rm: r } = setup(cfg);
  r.request('hum');
  r.request('demat');
  r.request('bell');
  assert.deepEqual(['hum', 'demat', 'bell'].map((x) => state(r, x)), ['active', 'active', 'active']);
  assert.equal(r.channel('audio').streams, 3);
  assert.equal(r.channel('audio').priority, 2); // highest-priority holder
});

test('owner scenario, 2 streams: hum + demat playing; the bell bumps the hum, demat carries on', async () => {
  const cfg = await configFor({
    hum: { priority: 99, policy: 'RESTART_WHEN_CLEAR', subs: [['audio'], ['a']] },
    demat: { priority: 2, subs: [['audio'], ['b', 'UNTIL audio.self']] },
    bell: { priority: 3, subs: [['audio']] },
  }, { streams: 2 });
  const { rm: r, runner, ev } = setup(cfg);
  r.request('hum');
  r.request('demat');
  assert.equal(state(r, 'hum'), 'active'); // mixed under the demat
  r.request('bell');
  assert.equal(state(r, 'bell'), 'active');
  assert.equal(state(r, 'demat'), 'active');
  assert.equal(runner.get('demat', 0).state, 'running');
  assert.equal(state(r, 'hum'), 'waiting'); // RESTART_WHEN_CLEAR: comes back later
  assert.deepEqual(ev('effectList.preempted').map((e) => [e.effectList, e.by]), [['hum', 'bell']]);
  runner.finish('bell');
  assert.equal(state(r, 'hum'), 'active'); // a slot freed: the hum is back, from the start
});

test('pool: the lowest-priority holder is bumped first; ties → the most recently started', async () => {
  const cfg = await configFor({
    early: { priority: 50, subs: [['audio']] },
    late: { priority: 50, subs: [['audio']] },
    mid: { priority: 20, subs: [['audio']] },
    alarm: { priority: 3, subs: [['audio']] },
  }, { streams: 3 });
  const { rm: r } = setup(cfg);
  r.request('mid');
  r.request('early');
  r.request('late');
  r.request('alarm');
  assert.deepEqual(['mid', 'early', 'late', 'alarm'].map((x) => state(r, x)), ['active', 'active', 'inactive', 'active']);
});

test('pool: a request no holder can make room for waits (equal or higher priority holders)', async () => {
  const cfg = await configFor({
    one: { priority: 5, subs: [['audio']] },
    two: { priority: 5, subs: [['audio']] },
    three: { priority: 5, subs: [['audio']] },
  }, { streams: 2 });
  const { rm: r, runner } = setup(cfg);
  r.request('one');
  r.request('two');
  r.request('three');
  assert.equal(state(r, 'three'), 'waiting');
  assert.equal(r.channel('audio').queueDepth, 1);
  runner.finish('one');
  assert.equal(state(r, 'three'), 'active');
});

test('pool: a list with two sounds needs two slots; one victim can free both', async () => {
  const cfg = await configFor({
    duet: { priority: 9, subs: [['audio'], ['audio']] },
    bigFx: { priority: 2, subs: [['audio'], ['audio']] },
  }, { streams: 2 });
  const { rm: r } = setup(cfg);
  r.request('duet');
  assert.equal(r.channel('audio').streams, 2);
  r.request('bigFx');
  assert.deepEqual([state(r, 'duet'), state(r, 'bigFx')], ['inactive', 'active']);
});

test('UNTIL audio.self ignores other lists\' sounds (the hum keeps the pool busy)', async () => {
  const cfg = await configFor({
    hum: { priority: 99, subs: [['audio']] },
    demat: { priority: 2, subs: [['audio'], ['a', 'UNTIL audio.self'], ['b', 'UNTIL channel.audio']] },
  }, { streams: 3 });
  const { rm: r, runner } = setup(cfg);
  r.request('hum');
  r.request('demat');
  runner.finish('demat', 0); // takeoff sound ends; the hum is still playing
  assert.equal(runner.get('demat', 1).state, 'ended'); // its own sound ended → released
  assert.equal(runner.get('demat', 2).state, 'running'); // channel.audio = ALL sounds: still busy
  runner.finish('hum');
  assert.equal(runner.get('demat', 2).state, 'ended');
});

// ------------------------------------------------------------------ UNTIL CAUSE (decisions.md 2026-11-24)

const DAWN = '[cause.dawn]\ntype = virtual\n[cause.other]\ntype = virtual\n';

test('UNTIL CAUSE: the cause ends those sub-effects through their release; other causes do nothing', async () => {
  const cfg = await configFor({
    lights: { priority: 700, subs: [['a', 'UNTIL CAUSE dawn | OFF'], ['b', 'UNTIL CAUSE dawn | OFF'], ['c', 'UNTIL CANCELLED']] },
  }, { extra: DAWN });
  const { rm: r, runner, ev } = setup(cfg);
  r.request('lights');
  r.causeHappened('other');
  assert.equal(runner.get('lights', 0).state, 'running');
  r.causeHappened('dawn');
  assert.deepEqual([0, 1, 2].map((i) => runner.get('lights', i).state), ['ended', 'ended', 'running']); // released, not killed
  assert.equal(state(r, 'lights'), 'active'); // c still holds
  assert.equal(ev('effectList.endedByCause').length, 1);
});

test('UNTIL CAUSE: a list pre-empted (RESTART_WHEN_CLEAR) leaves the queue when its cause happens meanwhile', async () => {
  const cfg = await configFor({
    lights: { priority: 700, policy: 'RESTART_WHEN_CLEAR', subs: [['a', 'UNTIL CAUSE dawn | OFF'], ['b', 'UNTIL CAUSE dawn | OFF']] },
    alarm: { priority: 2, subs: [['a']] },
  }, { extra: DAWN });
  const { rm: r, runner } = setup(cfg);
  r.request('lights');
  r.request('alarm');
  assert.equal(state(r, 'lights'), 'waiting');
  r.causeHappened('dawn');
  assert.equal(state(r, 'lights'), 'inactive');
  runner.finish('alarm');
  assert.deepEqual(runner.started(), ['lights#0', 'lights#1', 'alarm#0']); // the lights never came back
  r.request('lights'); // the next dusk: everything runs again
  assert.deepEqual(runner.started().slice(-2), ['lights#0', 'lights#1']);
});

test('UNTIL CAUSE: in a waiting list only the sub-effects that end on it are dropped; LOOP UNTIL CAUSE too', async () => {
  const cfg = await configFor({
    show: { priority: 700, policy: 'RESTART_WHEN_CLEAR', subs: [['a', 'LOOP UNTIL CAUSE dawn'], ['b', 'UNTIL CANCELLED']] },
    alarm: { priority: 2, subs: [['a'], ['b']] },
  }, { extra: DAWN });
  const { rm: r, runner } = setup(cfg);
  r.request('show');
  r.request('alarm');
  r.causeHappened('dawn');
  assert.equal(state(r, 'show'), 'waiting');
  runner.finish('alarm', 0);
  runner.finish('alarm', 1);
  assert.equal(state(r, 'show'), 'active');
  assert.deepEqual(runner.started().slice(-1), ['show#1']); // show#0 already met its cause
  assert.equal(r.channel('a').idle, true);
});

test('a list already ending is not brought back by a preemption mid-RELEASE (UNTIL CAUSE, or a cancel with RELEASE)', async () => {
  for (const how of ['cause', 'cancel']) {
    const cfg = await configFor({
      lights: { priority: 700, policy: 'RESTART_WHEN_CLEAR', subs: [['a', 'UNTIL CAUSE dawn | RELEASE 1'], ['b', 'UNTIL CAUSE dawn | RELEASE 1']] },
      demat: { priority: 2, subs: [['a'], ['b']] },
    }, { extra: DAWN });
    const { rm: r, runner } = setup(cfg);
    runner.autoRelease = false; // the fades take time
    r.request('lights');
    if (how === 'cause') r.causeHappened('dawn');
    else r.cancelEffectList('lights');
    assert.equal(runner.get('lights', 0).state, 'releasing', how);
    r.request('demat'); // takes the lights mid-fade
    assert.equal(state(r, 'lights'), 'inactive', how);
    runner.finish('demat', 0);
    runner.finish('demat', 1);
    assert.equal(state(r, 'lights'), 'inactive', how); // did not come back
    assert.deepEqual(runner.started(), ['lights#0', 'lights#1', 'demat#0', 'demat#1'], how);
  }
});

test('CONTINUE_PARTIAL: a sub-effect its cause already ended is not resumed after a preemption', async () => {
  const cfg = await configFor({
    show: { priority: 700, policy: 'CONTINUE_PARTIAL', subs: [['a', 'UNTIL CAUSE dawn | RELEASE 1'], ['b', 'UNTIL CANCELLED']] },
    alarm: { priority: 2, subs: [['a']] },
  }, { extra: DAWN });
  const { rm: r, runner } = setup(cfg);
  runner.autoRelease = false;
  r.request('show');
  r.causeHappened('dawn');
  r.request('alarm');
  runner.finish('alarm');
  assert.deepEqual(runner.started(), ['show#0', 'show#1', 'alarm#0']);
  assert.equal(state(r, 'show'), 'active'); // b still holds
});

test('CONTINUE_PARTIAL: a higher list that needs several of its channels takes them all (theme over night lights)', async () => {
  const cfg = await configFor({
    night: { priority: 700, policy: 'CONTINUE_PARTIAL', subs: [['a'], ['b'], ['c']] },
    theme: { priority: 3, subs: [['a'], ['b']] },
  });
  const { rm: r, runner } = setup(cfg);
  r.request('night');
  r.request('theme');
  assert.equal(state(r, 'theme'), 'active');
  assert.equal(runner.get('night', 0).state, 'killed');
  assert.equal(runner.get('night', 1).state, 'killed');
  assert.equal(runner.get('night', 2).state, 'running'); // the light theme doesn't use stays on
  runner.finish('theme', 0);
  runner.finish('theme', 1);
  assert.deepEqual(runner.started(), ['night#0', 'night#1', 'night#2', 'theme#0', 'theme#1', 'night#0', 'night#1']);
});

test('preemption across many shared channels: one partial list on all of them, plus a pool held by another policy', async () => {
  const cfg = await configFor({
    night: { priority: 700, policy: 'CONTINUE_PARTIAL', subs: [['a'], ['b'], ['c']] },
    hum: { priority: 999, policy: 'RESTART_WHEN_CLEAR', subs: [['audio']] },
    theme: { priority: 3, subs: [['audio'], ['a'], ['b'], ['c']] },
  }, { streams: 1 });
  const { rm: r, runner } = setup(cfg);
  r.request('night');
  r.request('hum');
  r.request('theme');
  assert.equal(state(r, 'theme'), 'active');
  assert.equal(state(r, 'hum'), 'waiting');
  for (const i of [0, 1, 2]) assert.equal(runner.get('night', i).state, 'killed');
  for (const i of [0, 1, 2, 3]) runner.finish('theme', i);
  assert.equal(state(r, 'night'), 'active');
  assert.equal(state(r, 'hum'), 'active');
});

test('preemption across shared channels held by two partial lists and the newcomer needing only some', async () => {
  const cfg = await configFor({
    night: { priority: 700, policy: 'CONTINUE_PARTIAL', subs: [['a'], ['b']] },
    glow: { priority: 500, policy: 'CONTINUE_PARTIAL', subs: [['c'], ['logic']] },
    show: { priority: 3, subs: [['b'], ['c']] },
  });
  const { rm: r, runner } = setup(cfg);
  r.request('night');
  r.request('glow');
  r.request('show');
  assert.equal(state(r, 'show'), 'active');
  assert.equal(runner.get('night', 0).state, 'running'); // a: not needed, stays on
  assert.equal(runner.get('night', 1).state, 'killed');
  assert.equal(runner.get('glow', 0).state, 'killed');
  assert.equal(runner.get('glow', 1).state, 'running');
});

test('a partial list of equal or higher priority is still never taken, on any of its channels', async () => {
  const cfg = await configFor({
    night: { priority: 3, policy: 'CONTINUE_PARTIAL', subs: [['a'], ['b'], ['c']] },
    show: { priority: 3, subs: [['a'], ['b'], ['c']] },
  });
  const { rm: r, runner } = setup(cfg);
  r.request('night');
  r.request('show');
  assert.equal(state(r, 'show'), 'waiting');
  for (const i of [0, 1, 2]) assert.equal(runner.get('night', i).state, 'running');
});

// ------------------------------------------------------------------ channel = caller (decisions.md 2026-12-05)

function callerSetup() {
  const sub = (channel) => ({ channel, steps: [], terminateSpec: { condition: { type: 'self' } } });
  const config = {
    channels: { box: { kind: 'phone', conduit: true }, droid: { kind: 'phone', conduit: true }, lamp: { kind: 'pwm' }, logic: { kind: 'logic', conduit: true } },
    effectLists: {
      menu: { priority: 5, subeffects: [sub('caller'), sub('lamp')] },
      scare: { priority: 9, subeffects: [sub('box')] },
    },
  };
  return setup(config);
}

test('channel = caller: the list runs on the phone whose call started it, each time', () => {
  const { rm: r, runner } = callerSetup();
  r.request('menu', { cause: 'm', phone: 'droid' });
  assert.equal(runner.get('menu', 0).channel, 'droid');
  assert.equal(runner.get('menu', 0).phone, 'droid'); // passed on to the run (its EMITs carry it)
  runner.finish('menu', 0);
  runner.finish('menu', 1);
  r.request('menu', { cause: 'm', phone: 'box' });
  assert.equal(runner.get('menu', 0).channel, 'box');
});

test("channel = caller: follows the phone's own contest rule (phones are conduits: never queued behind another list)", () => {
  const { rm: r, runner } = callerSetup();
  r.request('scare');
  r.request('menu', { cause: 'm', phone: 'box' });
  assert.equal(runner.get('scare', 0).state, 'running'); // the SIP manager, not the RM, decides who holds the call
  assert.equal(runner.get('menu', 0).channel, 'box');
  assert.equal(state(r, 'menu'), 'active');
});

test('channel = caller: without a phone (a web button, a timer) the list is not started, with a WARN', () => {
  const { rm: r, runner, ev } = callerSetup();
  r.request('menu', { cause: 'web' });
  r.request('menu', { cause: 'x', phone: 'lamp' }); // not a phone
  assert.equal(state(r, 'menu'), 'inactive');
  assert.equal(runner.runs.length, 0);
  assert.equal(ev('effectList.noCaller').length, 2);
});
