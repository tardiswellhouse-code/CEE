// Effect executor (spec §7, §18; amended in decisions.md). It is the Resource Manager's runner:
//   start(job, { onEnded(reason) }) → { stop(immediate) }
// and runs one sub-effect's compiled steps (step 4) against the hardware abstractions.
//
// Timing: one global tick, anchored to 25 ms boundaries, running only while something runs.
// Late ticks are skipped, never replayed — t is always computed from real elapsed time
// (spec §18.4), so a late tick shows the right value for its moment. Timed steps chain from the
// previous step's scheduled end, so long scripts don't drift.
//
// Ending a sub-effect (owner decisions 2026-11-15):
//   - lights hold their last value; only a `0` step or a RELEASE turns a channel off;
//   - script finishes / terminate fires → RELEASE N: pwm fades last value → 0 over N s, onoff
//     goes off, audio plays on for N s then stops (D3); RELEASE 0: stop where it is;
//   - stop(true) (preempted / IMMEDIATE / shutdown): stops now, output left as is;
//   - `EMIT x AFTER n` fires even if its sub-effect has stopped (only shutdown drops it).

import { envelopeAt } from '../effects/envelope.js';
import { timeParts } from './expr.js';

export const TICK_MS = 25;
const LATE_WARN_MS = 1000;
const MAX_STEPS_PER_RUN = 1000; // instant steps handled in one go (loops of these are load-rejected)

/** An input's value as text for a placeholder: numbers to at most 1 decimal; "unknown" if stale or unseen. */
function inputText(inputs, id) {
  if (!inputs?.has?.(id)) return 'unknown';
  const c = inputs.current(id);
  if (!c.seen || c.stale || c.value === null || c.value === undefined) return 'unknown';
  return typeof c.value === 'number' ? String(Math.round(c.value * 10) / 10) : String(c.value);
}

export class EffectExecutor {
  /**
   * @param {object} o
   * @param {object} o.config
   * @param {import('../effects/outputs.js').Outputs} o.outputs
   * @param {{play(step: object, label?: object): {done: Promise<{reason: string}>, stop(): void}}} o.audio
   * @param {import('./variables.js').Variables} o.vars
   * @param {object} o.logger
   * @param {() => number} [o.now]        ms, monotonic
   * @param {() => Date} [o.wallClock]   for sys.time.*
   * @param {boolean} [o.autoTick=true]  false in tests: call tick(now) by hand
   */
  constructor({ config, outputs, audio, vars, logger, inputs = null,
    now = () => performance.now(), wallClock = () => new Date(), autoTick = true }) {
    Object.assign(this, { config, outputs, audio, vars, inputs, log: logger, now, wallClock, autoTick });
    // Plugin hooks (docs/plugin-architecture.md §5): runtimes for plugin script steps, a player
    // for PLAY on the meta channel (the SIP plugin: into the call), run-end hooks, and extra
    // expression sources (sip.*).
    this.stepRuntimes = new Map();
    this.metaPlayer = null;
    this.runEndHooks = [];
    this.exprSources = {};
    this.kinds = new Map(Object.entries(config.channels).map(([n, c]) => [n, c.kind]));
    this.runs = new Set();
    this.afterTimers = new Set();
    this.timer = null;
    this.nextAt = 0;
    this.lateSince = null;
    this.lateWarned = false;
    this.rm = null;
    this.cm = null;
  }

  /** A plugin step's runtime: { onEnter(run, step) → undefined | {finish, emit?, log?} | {done, stop} }. */
  registerStepRuntime(kind, runtime) {
    this.stepRuntimes.set(kind, runtime);
  }

  /** PLAY on the meta channel: { play(run, step) → handle {done, stop} | null (unavailable) }. */
  setMetaPlayer(player) {
    this.metaPlayer = player;
  }

  /** fn(run) when any run ends (e.g. the SIP plugin releases a call the run owned). */
  onRunEnd(fn) {
    this.runEndHooks.push(fn);
  }

  /** An expression name source, e.g. 'sip' → () => ({ registered, ringing, … }). */
  setExpressionSource(name, fn) {
    this.exprSources[name] = fn;
  }

  /** The RM and CM are created after the executor (they reference each other). */
  attach({ rm, cm }) {
    this.rm = rm;
    this.cm = cm;
  }

  kindOf(channel) {
    return this.kinds.get(channel) ?? (channel === 'audio' ? 'audio' : undefined);
  }

  // ------------------------------------------------------------------ runner interface

  start(job, { onEnded }) {
    const run = new Run(this, job, onEnded);
    this.runs.add(run);
    run.begin(this.now());
    this.#ensureTimer();
    return { stop: (immediate, reason) => run.stop(immediate, this.now(), reason) };
  }

  /** Advance every running sub-effect to time `now` (called by the timer, or by tests). */
  tick(now = this.now()) {
    for (const run of [...this.runs]) run.tick(now);
  }

  /** Engine shutdown: stop everything now and drop pending EMIT … AFTER. */
  shutdown() {
    for (const run of [...this.runs]) run.stop(true, this.now());
    for (const t of this.afterTimers) clearTimeout(t);
    this.afterTimers.clear();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // ------------------------------------------------------------------ services for runs

  /** sys.time.*, read from the clock at every use: never a stored copy (decisions.md 2026-12-16). */
  sysTime() {
    return timeParts(this.wallClock());
  }

  context(t = 0) {
    const ex = this;
    return {
      t,
      get time() { return ex.sysTime(); }, // live at each read, even if this context is kept
      var: (n) => this.vars.get(n),
      channel: (n) => this.rm.channel(n),
      effectList: (n) => this.rm.effectList(n),
      env: (file, t) => envelopeAt(this.config.envelopes?.[file], t),
      sip: (phone) => this.exprSources.sip?.(phone) ?? null, // no phone: any phone
      input: (id, prop) => this.inputs?.read(id, prop) ?? (prop === 'stale' ? true : 0),
    };
  }

  emitAfter(cause, sec, source, phone) {
    const timer = setTimeout(() => {
      this.afterTimers.delete(timer);
      this.cm.emit(cause, { source, phone });
    }, sec * 1000);
    this.afterTimers.add(timer);
  }

  removeRun(run) {
    this.runs.delete(run);
  }

  // ------------------------------------------------------------------ tick timer

  #ensureTimer() {
    if (!this.autoTick || this.timer || this.runs.size === 0) return;
    const now = this.now();
    this.nextAt = Math.floor(now / TICK_MS) * TICK_MS + TICK_MS;
    this.timer = setTimeout(() => this.#onTimer(), this.nextAt - now);
  }

  #onTimer() {
    this.timer = null;
    const now = this.now();
    if (now - this.nextAt > TICK_MS) {
      this.lateSince ??= now;
      if (!this.lateWarned && now - this.lateSince > LATE_WARN_MS) {
        this.lateWarned = true;
        this.log.warn('executor.tick.late', { lateMs: Math.round(now - this.nextAt), sinceMs: Math.round(now - this.lateSince) });
      }
    } else {
      this.lateSince = null;
      this.lateWarned = false;
    }
    this.tick(now);
    this.#ensureTimer();
  }
}

// ==================================================================== one sub-effect run

class Run {
  constructor(ex, job, onEnded) {
    this.ex = ex;
    this.job = job;
    this.onEnded = onEnded;
    this.steps = job.sub.steps;
    this.term = job.sub.terminateSpec;
    this.channel = job.channel;
    this.kind = ex.kindOf(job.channel);
    this.label = { effectList: job.list, index: job.index, channel: job.channel };
    // The phone whose call this run belongs to: its own channel when that is a phone, else the one
    // that started the list (channel = caller); passed on with every cause it emits.
    this.phone = this.kind === 'phone' ? job.channel : job.phone ?? undefined;
    this.state = 'running';
    this.lastValue = 0;
    this.playing = null; // { handle, token, done }
    this.playToken = 0;
    this.waiting = null; // a plugin step's blocking handle (e.g. WAIT_ANSWER)
    this.jumpTo = null; // IF / ELSE: the step to go to next instead of the following one
    this.cueSeen = new Map(); // cue → sendings this sub-effect's WAIT CUE steps have used
    // Modifier steps (e.g. ON_HANGUP emit=x) apply to the whole script, wherever they are written.
    this.modifiers = {};
    for (const st of this.steps) if (st.modifier && !(st.kind in this.modifiers)) this.modifiers[st.kind] = st.cause ?? null;
  }

  // ---------------------------------------------------------------- for plugin runtimes

  /** The cause a modifier step of this kind gave (null if none). */
  modifier(kind) {
    return this.modifiers[kind] ?? null;
  }

  emit(cause) {
    if (cause) this.ex.cm.emit(cause, { source: `${this.job.list}#${this.job.index}`, phone: this.phone });
  }

  log(level, event, fields = {}) {
    this.ex.log[level](event, { ...this.label, ...fields });
  }

  /** Set a global variable (sys.var.<name>) — e.g. a plugin step reporting a result. */
  setVar(name, value) {
    this.ex.vars.set(name, value);
  }

  /** {sys.var.x} / {sys.time.x} (also date / clock: text only) / {input.<plugin>.<name>} placeholders. */
  interpolate(text) {
    return text
      .replace(/\{sys\.(var|time)\.([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, kind, name) =>
        String(kind === 'var' ? this.ex.vars.get(name) : this.ex.sysTime()[name]))
      .replace(/\{input\.([A-Za-z0-9_]+\.[A-Za-z0-9_]+)\}/g, (_, id) => inputText(this.ex.inputs, id));
  }

  /** The effect list's priority (lower = more important): used for SIP barge-in. */
  get priority() {
    return this.job.priority;
  }

  // ---------------------------------------------------------------- lifecycle

  begin(now) {
    this.runStart = now;
    this.iteration = 0;
    // Restarted after a CONTINUE_PARTIAL preemption: it may still act on the latest sending of each cue.
    if (this.job.resumed) for (const [cue, n] of this.ex.rm.cueCounts(this.job.list)) this.cueSeen.set(cue, Math.max(0, n - 1));
    const c = this.term.condition;
    this.loopCount = undefined; // undefined = not a counted loop
    if (c.type === 'loop') this.loopCount = c.count; // null = forever
    if (c.type === 'loopExpr') {
      const n = Math.round(Number(this.#eval(c.expr, 0, 'loop count')));
      if (!(n >= 1)) {
        this.ex.log.info('subeffect.skipped', { ...this.label, reason: 'loop count < 1', value: n });
        return this.#finish('skipped');
      }
      this.loopCount = n;
    }
    this.#enter(0, now);
    this.#advance(now);
  }

  tick(now) {
    if (this.state === 'releasing') return this.#releaseTick(now);
    if (this.state === 'running') this.#advance(now);
  }

  /** From the RM: immediate = preempted / IMMEDIATE / shutdown; otherwise start the RELEASE. */
  stop(immediate, now, reason = undefined) {
    if (this.state === 'ended') return;
    if (immediate) {
      this.state = 'ended';
      this.endReason = reason ?? 'stopped'; // 'preempted': run-end hooks may keep a call up
      this.#stopSound();
      for (const fn of this.ex.runEndHooks) fn(this); // e.g. a call this run owns gets its BYE
      this.ex.removeRun(this);
      return; // no onEnded: the RM has already freed the channel
    }
    if (this.state === 'running') this.#beginRelease(now);
  }

  // ---------------------------------------------------------------- script

  #enter(index, now) {
    this.stepIdx = index;
    this.stepStart = now;
    this.entered = false;
    this.eqErrorLogged = false;
  }

  #advance(now) {
    for (let guard = 0; this.state === 'running'; guard++) {
      if (guard > MAX_STEPS_PER_RUN) {
        this.ex.log.error('subeffect.runaway', { ...this.label });
        return this.#finish('error');
      }
      if (this.#terminateMet(now)) return this.#beginRelease(now);

      if (this.stepIdx >= this.steps.length) {
        // this.stepStart is when the script actually ended (a timed step's scheduled end), so a
        // loop restarted on a late tick stays on schedule.
        if (this.#loopAgain()) {
          this.iteration++;
          this.ex.log.debug('subeffect.looped', { ...this.label, iteration: this.iteration });
          this.#enter(0, this.stepStart);
          continue;
        }
        // UNTIL CANCELLED / UNTIL CUE / UNTIL CAUSE: hold the last value until then
        if (['cancelled', 'cue', 'cause'].includes(this.term.condition.type)) return;
        return this.#beginRelease(Math.min(now, this.stepStart)); // script finished
      }

      const step = this.steps[this.stepIdx];
      if (!this.entered) {
        this.entered = true;
        this.#onEnter(step, now);
        if (this.state !== 'running') return;
      }
      const end = this.#stepDone(step, now);
      if (this.state !== 'running' || end === false) return;
      // Timed steps chain from their scheduled end (no drift); others from now. IF / ELSE jump.
      const next = this.jumpTo ?? this.stepIdx + 1;
      this.jumpTo = null;
      this.#enter(next, typeof end === 'number' ? end : now);
    }
  }

  #loopAgain() {
    const c = this.term.condition;
    if (c.type === 'loopFor' || c.type === 'loopUntil') return true;
    if (this.loopCount === undefined) return false;
    return this.loopCount === null || this.iteration + 1 < this.loopCount;
  }

  /** Executor-side terminate conditions (channel/effectList come from the RM). */
  #terminateMet(now) {
    const c = this.term.condition;
    if (c.type === 'expr') return this.#truthy(c.expr, 'terminate');
    if (c.type === 'cue') return this.#untilMet(c, { latch: true });
    if (c.type === 'loopFor') return now - this.runStart >= c.seconds * 1000;
    if (c.type === 'loopUntil') return this.#untilMet(c.until, { latch: true });
    return false;
  }

  #onEnter(step, now) {
    const ex = this.ex;
    const source = `${this.job.list}#${this.job.index}`;
    switch (step.kind) {
      case 'equation':
        this.#output(this.#equationValue(step, 0));
        break;
      case 'play':
        this.#startSound(step);
        break;
      case 'motorDir': // RIGHT = forward, LEFT = backward (the speed comes from equation steps)
        ex.outputs.setDirection?.(this.channel, String(step.dir).toUpperCase() === 'LEFT' ? 'backward' : 'forward');
        break;
      case 'motorStop':
        ex.outputs.setDirection?.(this.channel, 'stop');
        break;
      case 'emit':
        if (step.afterSec > 0) ex.emitAfter(step.cause, step.afterSec, source, this.phone);
        else ex.cm.emit(step.cause, { source, phone: this.phone });
        break;
      case 'cue':
        ex.rm.cueFire(this.job.list, step.name);
        ex.log.debug('cue.sent', { ...this.label, cue: step.name });
        break;
      case 'cancelEffect':
        ex.rm.cancelEffectList(step.name, { immediate: step.immediate });
        break;
      case 'cancelChannel':
        ex.rm.cancelChannel(step.name);
        break;
      case 'setVar':
        ex.vars.set(step.name, this.#eval(step.expr, 0, `SET_VAR ${step.name}`) ?? 0);
        break;
      case 'activateCause':
        ex.cm.activate(step.name);
        break;
      case 'engineRestart': // the engine sets restartEngine only under systemd (it starts the engine again)
        if (ex.restartEngine) ex.restartEngine(this.label);
        else ex.log.warn('engine.restartUnavailable', { ...this.label, reason: 'not running as a service' });
        break;
      case 'if': { // try IF, then each ELSE IF; ELSE (or nothing) when none is true
        let k = this.stepIdx;
        for (;;) {
          const st = this.steps[k];
          if (this.#truthy(st.cond, st.kind === 'if' ? 'IF' : 'ELSE IF')) {
            this.jumpTo = k + 1;
            break;
          }
          const n = st.nextBranch;
          if (this.steps[n].kind === 'elseIf') {
            k = n;
            continue;
          }
          this.jumpTo = n + 1; // into the ELSE, or past the END IF
          break;
        }
        break;
      }
      case 'elseIf':
      case 'else': // reached by finishing the branch above it: past the END IF
        this.jumpTo = step.end + 1;
        break;
      case 'endIf':
        break;
      case 'deactivateCause':
        ex.cm.deactivate(step.name, { until: step.until ?? null });
        break;
      case 'wait': {
        const c = step.completion;
        if (c.secondsExpr) { // WAIT FOR <expression>: its value now; a bad value waits 0 s (logged)
          const v = Number(this.#eval(c.secondsExpr, 0, 'WAIT FOR'));
          this.waitSec = Number.isFinite(v) && v > 0 ? v : 0;
          if (!(Number.isFinite(v) && v >= 0)) ex.log.warn('wait.badSeconds', { ...this.label, step: step.text, value: String(v) });
        }
        break; // #stepDone times it
      }
      default: {
        if (step.modifier) break; // collected when the run was created
        const rt = ex.stepRuntimes.get(step.kind);
        if (!rt) return void ex.log.info('step.unavailable', { ...this.label, step: step.text, reason: 'no plugin runs this step' });
        const r = rt.onEnter(this, step);
        if (r?.done) {
          this.waiting = r;
          r.done.then((res) => {
            if (this.waiting !== r) return; // stopped
            this.waiting = null;
            if (this.state !== 'running') return;
            if (res?.finish) return this.#settle(res);
            this.#advance(this.ex.now());
          });
        } else if (r?.finish) return this.#settle(r);
      }
    }
  }

  /** A plugin step's outcome that ends this sub-effect: { finish, emit?, log?: { event, fields } }. */
  #settle({ finish, emit, log }) {
    if (log) this.ex.log.info(log.event, { ...this.label, ...log.fields });
    this.emit(emit);
    this.#finish(finish);
  }

  /** false = still running; true = done now; number = done at that (scheduled) time. */
  #stepDone(step, now) {
    const elapsed = now - this.stepStart;
    switch (step.kind) {
      case 'equation': {
        const c = step.completion;
        if (c?.type === 'range' && elapsed >= c.seconds * 1000) {
          this.#output(this.#equationValue(step, c.seconds * 1000)); // land exactly on t = to
          return this.stepStart + c.seconds * 1000;
        }
        if (c?.type === 'for' && elapsed >= c.seconds * 1000) return this.stepStart + c.seconds * 1000;
        if (c?.type === 'until' && this.#untilMet(c.until)) return true;
        if (this.state !== 'running') return false; // its cue can no longer come: ended
        this.#output(this.#equationValue(step, elapsed));
        return false;
      }
      case 'wait': {
        const c = step.completion;
        if (c.type === 'for') {
          const ms = (c.secondsExpr ? this.waitSec : c.seconds) * 1000;
          return elapsed >= ms ? this.stepStart + ms : false;
        }
        return this.#untilMet(c.until);
      }
      case 'play':
        return this.playing === null;
      default:
        return this.waiting === null; // instant steps; a plugin step's handle while it blocks
    }
  }

  #equationValue(step, elapsedMs) {
    const c = step.completion;
    let t = elapsedMs / 1000;
    if (c?.type === 'range') t = c.from + Math.min(1, elapsedMs / (c.seconds * 1000)) * (c.to - c.from);
    let v;
    try {
      v = Number(step.expr.fn(this.ex.context(t)));
    } catch (err) {
      v = NaN;
      if (!this.eqErrorLogged) this.ex.log.warn('equation.error', { ...this.label, step: step.text, t, message: err.message });
      this.eqErrorLogged = true;
      return 0;
    }
    if (!Number.isFinite(v)) {
      if (!this.eqErrorLogged) this.ex.log.warn('equation.error', { ...this.label, step: step.text, t, value: String(v) });
      this.eqErrorLogged = true;
      return 0;
    }
    return Math.min(1, Math.max(0, v));
  }

  /**
   * latch (terminate lines): has the cue been sent at all this run? Otherwise (a step) use one
   * sending. A cue nothing can send any more ends the wait: the terminate is met, a step ends the sub-effect.
   */
  #untilMet(until, { latch = false } = {}) {
    if (until.type === 'cue') return this.#cueMet(until.name, latch);
    if (until.type === 'cause') return false; // the RM ends it when the cause happens (causeHappened)
    if (until.type === 'channel') return this.ex.rm.channel(until.name).idle;
    if (until.type === 'effectList') return this.ex.rm.effectList(until.name).state === 'inactive';
    if (until.type === 'audioSelf') return this.ex.rm.audioSelfDone(this.job.list);
    return this.#truthy(until.expr, 'until');
  }

  #cueMet(name, latch) {
    const { rm } = this.ex;
    const sent = rm.cueCount(this.job.list, name);
    const gone = () => !rm.cueCanFire(this.job.list, name, this.job.index);
    if (latch) return sent > 0 || gone();
    const seen = this.cueSeen.get(name) ?? 0;
    if (sent > seen) {
      this.cueSeen.set(name, seen + 1);
      return true;
    }
    if (gone()) {
      this.ex.log.info('cue.gone', { ...this.label, cue: name });
      this.#beginRelease(this.ex.now());
    }
    return false;
  }

  #truthy(expr, what) {
    return Boolean(this.#eval(expr, 0, what));
  }

  #eval(expr, t, what) {
    try {
      return expr.fn(this.ex.context(t));
    } catch (err) {
      this.ex.log.warn('expression.error', { ...this.label, what, expr: expr.src, message: err.message });
      return undefined;
    }
  }

  #output(value) {
    this.lastValue = value;
    if (this.kind === 'pwm' || this.kind === 'onoff' || this.kind === 'motor') this.ex.outputs.set(this.channel, value);
  }

  // ---------------------------------------------------------------- sound

  #startSound(step) {
    if (step.say !== undefined) step = { ...step, say: this.interpolate(step.say) }; // live values, then speech
    // PLAY on a conduit (the sip one) goes to the player its plugin provides: into the call.
    const handle = this.kind !== 'audio'
      ? (this.ex.metaPlayer ? this.ex.metaPlayer.play(this, step) : (this.ex.log.info('step.unavailable', { ...this.label, step: step.text, reason: 'no meta player' }), null))
      : this.ex.audio.play(step, this.label);
    if (!handle) {
      this.playing = null;
      return;
    }
    const token = ++this.playToken;
    this.playing = { handle, token };
    handle.done.then((r) => {
      if (this.playing?.token !== token) return; // stopped or superseded
      this.playing = null;
      if (this.state === 'releasing') return this.#finish('released');
      if (this.state !== 'running') return;
      if (r.reason === 'callTaken' || r.reason === 'callEnded' || r.reason === 'noCall') {
        // This run no longer has the call: the rest of a call script has nothing to act on (and a
        // LOOPed prompt must not spin). Other sub-effects of the list carry on.
        this.ex.log.info('subeffect.callGone', { ...this.label, reason: r.reason });
        return this.#finish('callGone');
      }
      if (r.reason === 'error') {
        // A missing/broken sound ends the sub-effect instead of spinning a LOOP.
        this.ex.log.error('subeffect.error', { ...this.label, reason: 'audio', file: r.file });
        return this.#finish('error');
      }
      this.#advance(this.ex.now());
    });
  }

  /** The SIP manager calls this when the phone hangs up on a call this run owns. */
  remoteHangup() {
    this.emit(this.modifier('onHangup'));
  }

  #stopSound() {
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w.stop();
    }
    if (!this.playing) return;
    const { handle } = this.playing;
    this.playing = null;
    handle.stop();
  }

  // ---------------------------------------------------------------- release / end

  #beginRelease(now) {
    if (this.state !== 'running') return;
    const sec = this.term.releaseSec;
    if (this.term.off) { // | OFF: off at once (lights, relays, motors); a sound stops
      this.#stopSound();
      if (this.kind === 'pwm' || this.kind === 'onoff' || this.kind === 'motor') this.#output(0);
      return this.#finish('released');
    }
    if (sec <= 0) {
      this.#stopSound(); // audio can't "hold"; lights keep their level
      return this.#finish('completed');
    }
    if (this.kind === 'pwm' && this.lastValue > 0) {
      this.state = 'releasing';
      this.releaseStart = now;
      this.releaseFrom = this.lastValue;
      this.releaseMs = sec * 1000;
      return;
    }
    if (this.kind === 'onoff') {
      this.#output(0);
      return this.#finish('released');
    }
    if (this.kind === 'audio' && this.playing) {
      // D3: no fade — let the sound run on for RELEASE seconds, then stop it.
      this.state = 'releasing';
      this.releaseStart = now;
      this.releaseMs = sec * 1000;
      return;
    }
    return this.#finish('released');
  }

  #releaseTick(now) {
    const p = (now - this.releaseStart) / this.releaseMs;
    if (this.kind === 'pwm') {
      if (p >= 1) {
        this.#output(0);
        return this.#finish('released');
      }
      this.#output(this.releaseFrom * (1 - p));
      return;
    }
    if (p >= 1) {
      this.#stopSound();
      this.#finish('released');
    }
  }

  #finish(reason) {
    if (this.state === 'ended') return;
    this.state = 'ended';
    this.#stopSound();
    for (const fn of this.ex.runEndHooks) fn(this); // e.g. a call this run owns gets its BYE
    this.ex.removeRun(this);
    this.ex.log.debug('subeffect.finished', { ...this.label, reason });
    this.onEnded(reason);
  }
}
