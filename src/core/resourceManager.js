// Resource Manager (spec §9, §17; amended in decisions.md 2026-11-14/15).
//
// Owns every output channel. A channel has a capacity: output channels (PWM, on/off, motor)
// hold one sub-effect; the pooled `audio` channel holds up to [audio] maxStreams sounds, mixed
// by dmix. Effect lists are queued by priority (lower number = higher priority, ties first-come-
// first-served) and start only when they can have all the slots they need at once. A higher-
// priority list takes slots from strictly lower-priority holders — on a pool, the lowest-priority
// holder first (ties: the most recently started) — preempting them according to their policy:
//   STOP_ALL (default)   whole list stops, done
//   RESTART_WHEN_CLEAR   whole list stops, queued again, restarts from the beginning
//   CONTINUE_PARTIAL     only the sub-effects on taken channels stop; each restarts from its
//                        beginning when a slot comes back (opt-in)
// Preempted sub-effects stop immediately (no RELEASE). A re-triggered non-idempotent list stops
// immediately and restarts from the beginning.
//
// Cascade (level-triggered, event-driven): terminate `UNTIL channel.X` (X has no holder),
// `UNTIL effectList.Y` (Y inactive) and `UNTIL audio.self` (every audio sub-effect of the same
// list has ended) → the dependent sub-effect gets its RELEASE. Conditions are first checked
// after all of a list's sub-effects have started.
//
// Sub-effects are run by a runner (the effect executor):
//   runner.start(job, { onEnded(reason) }) → { stop(immediate, reason?) }   reason: 'preempted' when a
//   higher list took the channel (a phone call then stays up for that list to take over)
//   job = { list, index, sub, channel, priority, resumed }
//   stop(false): RELEASE, the slot stays held until onEnded; stop(true): now — the RM frees the
//   slot at once and ignores any later onEnded from that run.
//
// All state changes funnel through #settle(), which processes cascades and scheduling passes in
// a loop and is re-entrancy safe (runner callbacks may fire synchronously).

import { EventEmitter } from 'node:events';

export const MAX_PASS_DEPTH = 20;
export const AUDIO = 'audio';
const CALLER = 'caller'; // channel = caller (decisions.md 2026-12-05)

export class ResourceManager {
  /**
   * @param {object} opts
   * @param {object} opts.config
   * @param {{start(job: object, cb: {onEnded(reason: string): void}): {stop(immediate: boolean): void}}} opts.runner
   * @param {object} opts.logger
   * @param {number} [opts.queueDepth=10] max waiting lists per channel (spec §9.2)
   */
  constructor({ config, runner, logger, queueDepth = 10 }) {
    this.runner = runner;
    this.log = logger;
    this.queueDepth = queueDepth;
    this.events = new EventEmitter();
    this.seq = 0;
    this.startSeq = 0;

    this.channels = new Map();
    for (const [name, c] of Object.entries(config.channels)) {
      if (c.conduit) continue; // conduits are never contested
      // a sound output is a pool of maxStreams sounds; every other channel holds one sub-effect
      this.channels.set(name, { name, capacity: c.kind === 'audio' ? c.maxStreams ?? 3 : 1, holders: new Set() });
    }
    this.channelCfg = config.channels;
    this.phones = new Set(Object.entries(config.channels).filter(([, c]) => c.kind === 'phone').map(([n]) => n));
    this.audioChannels = new Set(Object.entries(config.channels).filter(([, c]) => c.kind === 'audio').map(([n]) => n));
    if (!this.channels.has(AUDIO) && !this.audioChannels.size) { // no sound plugin: 'audio' still exists (scripts name it)
      this.channels.set(AUDIO, { name: AUDIO, capacity: 3, holders: new Set() });
      this.audioChannels.add(AUDIO);
    }

    this.lists = new Map();
    this.channelOrder = Object.keys(config.channels); // /diagnostic: a column per channel, in config order
    for (const [name, cfg] of Object.entries(config.effectLists)) {
      const list = { name, cfg, priority: cfg.priority, state: 'inactive', reservedAt: 0, cause: null, subs: [], cues: new Map(), endedByCause: new Set() };
      list.subs = cfg.subeffects.map((sub, index) => ({
        list, index, sub, channel: sub.channel, exclusive: !config.channels[sub.channel]?.conduit,
        caller: sub.channel === CALLER, // channel = caller: the phone whose call started the list, set per request
        status: 'done', gen: 0, handle: null, startedAt: 0,
        dep: depKey(sub.terminateSpec?.condition, name),
      }));
      list.need = countNeed(list.subs);
      list.hasCaller = list.subs.some((s) => s.caller);
      this.lists.set(name, list);
    }

    // UNTIL CAUSE / LOOP UNTIL CAUSE: cause → the sub-effects it ends.
    this.endedBy = new Map();
    for (const list of this.lists.values()) {
      for (const s of list.subs) {
        const c = s.sub.terminateSpec?.condition;
        const cause = c?.type === 'cause' ? c.name : c?.type === 'loopUntil' && c.until.type === 'cause' ? c.until.name : null;
        if (!cause) continue;
        if (!this.endedBy.has(cause)) this.endedBy.set(cause, []);
        this.endedBy.get(cause).push(s);
      }
    }
    this.deps = new Map(); // 'ch:X' | 'el:Y' | 'as:L' → Set<sub> running with that terminate dependency
    this.work = []; // deferred: { type: 'channel'|'effectList'|'audioSelf'|'arm', name | list }
    this.settling = false;
    this.dirty = false;
  }

  on(event, fn) {
    this.events.on(event, fn);
    return this;
  }

  // ------------------------------------------------------------------ queries (rm.* names)

  isBusy(name) {
    const l = this.lists.get(name);
    return Boolean(l && l.state !== 'inactive');
  }

  channel(name) {
    const ch = this.channels.get(name);
    if (!ch) return { idle: true, priority: 0, queueDepth: 0, streams: 0 };
    const holders = [...ch.holders];
    return {
      idle: holders.length === 0,
      priority: holders.length ? Math.min(...holders.map((h) => h.list.priority)) : 0,
      queueDepth: this.#waitingFor(name).length,
      streams: holders.length,
    };
  }

  effectList(name) {
    const state = this.lists.get(name)?.state ?? 'inactive';
    return { state, active: state === 'active' };
  }

  /** `UNTIL audio.self`: every audio sub-effect of this list has ended. */
  audioSelfDone(listName) {
    const list = this.lists.get(listName);
    return !list || list.subs.every((s) => !this.audioChannels.has(s.channel) || s.status === 'done');
  }

  // ------------------------------------------------------------------ cues (CUE / WAIT CUE)
  // Private to one run of one list: cleared whenever the list starts afresh, kept through a
  // CONTINUE_PARTIAL resume. Counted, so a looping waiter follows a looping sender.

  cueFire(listName, cue) {
    const cues = this.lists.get(listName)?.cues;
    cues?.set(cue, (cues.get(cue) ?? 0) + 1);
  }

  cueCount(listName, cue) {
    return this.lists.get(listName)?.cues.get(cue) ?? 0;
  }

  cueCounts(listName) {
    return [...(this.lists.get(listName)?.cues ?? [])];
  }

  /** Could another sub-effect of this list still send the cue? (No: whoever waits on it ends.) */
  cueCanFire(listName, cue, index) {
    const list = this.lists.get(listName);
    return Boolean(list?.subs.some((s) => s.index !== index && (s.status === 'running' || s.status === 'pending') &&
      s.sub.cues?.sent.includes(cue)));
  }

  getState() {
    const channels = {};
    for (const [name, ch] of this.channels) {
      channels[name] = {
        capacity: ch.capacity,
        holders: [...ch.holders].map((h) => ({ sub: `${h.list.name}#${h.index}`, priority: h.list.priority, releasing: h.status === 'releasing' })),
        queue: this.#waitingFor(name).map((l) => l.name),
      };
    }
    const effectLists = {};
    for (const [name, l] of this.lists) {
      effectLists[name] = { state: l.state, priority: l.priority, subs: l.subs.map((s) => s.status), subChannels: l.subs.map((s) => s.channel) };
    }
    return { channels, effectLists, channelOrder: this.channelOrder };
  }

  // ------------------------------------------------------------------ commands

  /** Called by the Cause Manager for a qualified cause. */
  request(name, { cause = null, source = null, phone = null } = {}) {
    const list = this.lists.get(name);
    if (!list) {
      this.log.error('rm.unknownEffectList', { effectList: name });
      return;
    }
    if (list.state === 'waiting') {
      this.log.debug('rm.request.alreadyQueued', { effectList: name, cause });
      return;
    }
    // channel = caller (decisions.md 2026-12-05): bound to the phone whose call started it, for this run.
    if (list.hasCaller && (!phone || !this.phones.has(phone))) {
      this.log.warn('effectList.noCaller', { effectList: name, cause, source,
        hint: 'channel = caller needs a phone call to start it (a sip_phone cause, or an EMIT from an effect on a phone)' });
      return;
    }
    if (list.state === 'active') {
      // Only reachable for idempotent = false (the CM suppresses the rest): restart from the top.
      this.log.info('effectList.restarted', { effectList: name, cause });
      for (const s of list.subs) this.#stopSub(s, true);
      list.state = 'inactive';
    }
    if (list.hasCaller) {
      for (const s of list.subs) {
        if (!s.caller) continue;
        s.channel = phone;
        s.exclusive = !this.channelCfg[phone]?.conduit; // phones are conduits: the SIP manager decides who holds the call
      }
      list.need = countNeed(list.subs);
      list.phone = phone;
    }
    this.#enqueue(list, { cause, source });
    this.#settle();
  }

  /**
   * A cause happened (it passed its section's filters; mapped or not). Sub-effects whose terminate is
   * UNTIL CAUSE <it> end: running ones through their RELEASE / OFF, pending ones are dropped. In a list
   * waiting to (re)start — e.g. RESTART_WHEN_CLEAR behind a pre-empting list — they will not run when
   * it starts; a waiting list with nothing left to run leaves the queue.
   */
  causeHappened(cause) {
    const subs = this.endedBy.get(cause);
    if (!subs) return;
    const lists = new Set();
    for (const s of subs) {
      const list = s.list;
      if (list.state === 'inactive') continue;
      lists.add(list);
      list.endedByCause.add(s.index); // waiting: it won't run; active: a preemption mid-RELEASE won't bring it back
      if (list.state === 'waiting') continue;
      if (s.status === 'pending') s.status = 'done';
      else this.#stopSub(s, false);
    }
    for (const list of lists) {
      this.log.info('effectList.endedByCause', { effectList: list.name, cause, state: list.state });
      if (list.state === 'waiting' && list.subs.every((s) => list.endedByCause.has(s.index))) {
        this.#setInactive(list, 'effectList.cancelled.queued', { reason: `cause ${cause}` });
      } else this.#maybeComplete(list);
    }
    this.#settle();
  }

  /** CANCEL_EFFECT <name> [IMMEDIATE] */
  cancelEffectList(name, { immediate = false } = {}) {
    const list = this.lists.get(name);
    if (!list || list.state === 'inactive') return false;
    if (list.state === 'waiting') {
      this.#setInactive(list, 'effectList.cancelled.queued', {});
    } else {
      this.log.info('effectList.cancelled', { effectList: name, immediate });
      list.cancelling = true;
      for (const s of list.subs) {
        if (s.status === 'pending') s.status = 'done';
        else this.#stopSub(s, immediate);
      }
      this.#maybeComplete(list);
    }
    this.#settle();
    return true;
  }

  /** CANCEL_CHANNEL <name>: every current holder releases (its RELEASE applies). */
  cancelChannel(name) {
    const ch = this.channels.get(name);
    if (!ch || ch.holders.size === 0) return false;
    for (const h of [...ch.holders]) {
      this.log.info('rm.channel.cancelled', { channel: name, effectList: h.list.name });
      this.#stopSub(h, false);
    }
    this.#settle();
    return true;
  }

  /** Shutdown: everything stops now; queues are cleared. */
  stopAll() {
    for (const list of this.lists.values()) {
      if (list.state === 'waiting') list.state = 'inactive';
      if (list.state === 'active') {
        for (const s of list.subs) {
          if (s.status === 'pending') s.status = 'done';
          else this.#stopSub(s, true);
        }
        list.state = 'inactive';
      }
    }
    this.work.length = 0;
  }

  // ------------------------------------------------------------------ queueing

  #enqueue(list, { cause, source }) {
    list.state = 'waiting';
    list.endedByCause.clear(); // a new request: every sub-effect runs
    list.reservedAt = ++this.seq;
    list.cause = cause;
    list.cancelling = false;
    this.log.debug('effectList.queued', { effectList: list.name, cause, source, priority: list.priority });

    for (const ch of list.need.keys()) {
      const waiting = this.#waitingFor(ch);
      if (waiting.length > this.queueDepth) {
        const oldest = waiting.reduce((a, b) => (a.reservedAt <= b.reservedAt ? a : b));
        this.log.warn('rm.queue.overflow', { channel: ch, evicted: oldest.name, queueDepth: this.queueDepth });
        this.#setInactive(oldest, 'effectList.cancelled.queued', { reason: 'overflow' });
      }
    }
  }

  #waitingFor(ch) {
    const out = [];
    for (const l of this.lists.values()) {
      if (l.state === 'waiting' && l.need.has(ch)) out.push(l);
      else if (l.state === 'active' && l.subs.some((s) => s.status === 'pending' && s.channel === ch)) out.push(l);
    }
    return out;
  }

  // ------------------------------------------------------------------ settle loop

  #settle() {
    if (this.settling) {
      this.dirty = true;
      return;
    }
    this.settling = true;
    try {
      let rounds = 0;
      do {
        this.dirty = false;
        this.#processWork();
        this.#schedulingPass();
        if (++rounds > 1000) {
          this.log.error('rm.settle.runaway', { rounds });
          break;
        }
      } while (this.dirty || this.work.length);
    } finally {
      this.settling = false;
    }
  }

  /** Cascades: evaluate terminate dependencies whose target changed (level-triggered). */
  #processWork() {
    while (this.work.length) {
      const item = this.work.shift();
      if (item.type === 'arm') {
        for (const s of item.list.subs) if (s.dep && s.status === 'running') this.#checkDep(s);
        continue;
      }
      let key;
      if (item.type === 'channel') {
        key = `ch:${item.name}`;
        this.events.emit('channelIdle', item.name);
      } else if (item.type === 'effectList') {
        key = `el:${item.name}`;
        this.events.emit('effectListInactive', item.name);
      } else {
        key = `as:${item.name}`;
      }
      for (const s of [...(this.deps.get(key) ?? [])]) this.#checkDep(s);
    }
  }

  #checkDep(s) {
    if (s.status !== 'running') return;
    const [kind, name] = splitKey(s.dep);
    let met;
    if (kind === 'ch') met = (this.channels.get(name)?.holders.size ?? 0) === 0;
    else if (kind === 'el') met = (this.lists.get(name)?.state ?? 'inactive') === 'inactive';
    else met = this.audioSelfDone(name);
    if (met) {
      this.log.debug('subeffect.cascade', { effectList: s.list.name, index: s.index, until: s.dep });
      this.#stopSub(s, false);
    }
  }

  #schedulingPass() {
    for (let depth = 0; ; depth++) {
      const winner = this.#pickWinner();
      if (!winner) return;
      if (depth >= MAX_PASS_DEPTH) {
        this.log.error('rm.pass.depth', { depth, next: winner.list.name });
        this.dirty = true; // continue in the next settle round
        return;
      }
      this.#activate(winner);
    }
  }

  /** Candidates: waiting lists (all sub-effects) and active lists with pending sub-effects. */
  #pickWinner() {
    let best = null;
    for (const list of this.lists.values()) {
      let subs;
      if (list.state === 'waiting') subs = list.subs.filter((s) => !list.endedByCause.has(s.index)); // UNTIL CAUSE already met
      else if (list.state === 'active' && !list.cancelling) {
        subs = list.subs.filter((s) => s.status === 'pending');
        if (!subs.length) continue;
      } else continue;
      if (best && (list.priority > best.list.priority ||
          (list.priority === best.list.priority && list.reservedAt > best.list.reservedAt))) continue;
      const victims = this.#plan(list, countNeed(subs));
      if (victims) best = { list, subs, victims };
    }
    return best;
  }

  /**
   * Can `list` get these slots now? Returns the lists to preempt (Map victim → taken channels),
   * or null. Only strictly lower-priority holders can be taken; on a pool, the lowest priority
   * first, ties the most recently started.
   */
  #plan(list, need) {
    const victims = new Map();
    for (const [chName, count] of need) {
      const ch = this.channels.get(chName);
      const holders = [...ch.holders];
      // Slots that preempting an already-chosen victim frees here too.
      const freedBy = (v) => holders.filter((h) => h.list === v).length;
      let free = ch.capacity - holders.length;
      for (const [v, taken] of victims) {
        if (v.cfg.preemptionPolicy !== 'CONTINUE_PARTIAL' || taken.has(chName)) free += freedBy(v);
      }
      if (free >= count) continue;
      // A CONTINUE_PARTIAL list already chosen for another channel is still a candidate here: it
      // gives up only the channels it is asked for, so this one has not been counted yet.
      const candidates = [...new Set(holders.map((h) => h.list))]
        .filter((l) => l !== list && l.priority > list.priority && !victims.has(l)
          || (victims.has(l) && l.cfg.preemptionPolicy === 'CONTINUE_PARTIAL' && !victims.get(l).has(chName)))
        .sort((a, b) => b.priority - a.priority || latestStart(b, chName) - latestStart(a, chName));
      for (const v of candidates) {
        if (free >= count) break;
        if (victims.has(v)) victims.get(v).add(chName);
        else victims.set(v, new Set([chName]));
        free += freedBy(v);
      }
      if (free < count) return null;
    }
    return victims;
  }

  #activate({ list, subs, victims }) {
    for (const [victim, taken] of victims) this.#preempt(victim, taken, list);

    const fresh = list.state === 'waiting';
    if (fresh) list.cues = new Map();
    list.state = 'active';
    // Mark every sub-effect running (and claim slots) before starting any, so a sub-effect
    // that ends synchronously cannot make the list look complete.
    for (const s of subs) {
      s.gen++;
      s.status = 'running';
      s.startedAt = ++this.startSeq;
      if (s.exclusive) {
        this.channels.get(s.channel).holders.add(s);
        this.log.debug('rm.channel.assigned', { channel: s.channel, effectList: list.name, priority: list.priority });
      }
    }
    if (fresh) this.log.info('effectList.started', { effectList: list.name, cause: list.cause, priority: list.priority });
    else this.log.info('effectList.resumed', { effectList: list.name, subeffects: subs.map((s) => s.index) });
    this.events.emit('effectListStarted', list.name);

    for (const s of subs) this.#runSub(s, !fresh);
    this.work.push({ type: 'arm', list }); // check level-triggered terminate deps after all started
    this.#maybeComplete(list);
  }

  #preempt(victim, taken, by) {
    let policy = victim.cfg.preemptionPolicy;
    // A list already ending (cancelled with a RELEASE, or all of it ended by UNTIL CAUSE) is not
    // brought back: preempting it mid-fade just ends it (decisions.md 2026-11-24).
    const ending = victim.cancelling || victim.subs.every((s) => victim.endedByCause.has(s.index));
    if (ending) policy = 'STOP_ALL';
    this.log.info('effectList.preempted', { effectList: victim.name, by: by.name, policy, channels: [...taken], ...(ending ? { ending: true } : {}) });
    if (policy === 'CONTINUE_PARTIAL') {
      for (const s of victim.subs) {
        if (s.exclusive && taken.has(s.channel) && (s.status === 'running' || s.status === 'releasing')) {
          this.#stopSub(s, true, 'preempted');
          if (!victim.endedByCause.has(s.index)) s.status = 'pending'; // restarts from its beginning when a slot comes back
        }
      }
      this.#maybeComplete(victim);
      return;
    }
    for (const s of victim.subs) this.#stopSub(s, true, 'preempted');
    if (policy === 'RESTART_WHEN_CLEAR') {
      victim.state = 'waiting'; // keeps its original reservedAt
      for (const s of victim.subs) s.status = 'done';
      return;
    }
    this.#setInactive(victim, null, {});
  }

  // ------------------------------------------------------------------ sub-effects

  #runSub(s, resumed = false) {
    const gen = s.gen;
    if (s.dep) this.#addDep(s);
    this.log.debug('subeffect.started', { effectList: s.list.name, index: s.index, channel: s.channel });
    try {
      s.handle = this.runner.start(
        { list: s.list.name, index: s.index, sub: s.sub, channel: s.channel, priority: s.list.priority, resumed, phone: s.list.phone },
        { onEnded: (reason) => this.#onEnded(s, gen, reason) },
      );
    } catch (err) {
      this.log.error('subeffect.error', { effectList: s.list.name, index: s.index, err });
      this.#onEnded(s, gen, 'error');
    }
  }

  #onEnded(s, gen, reason) {
    if (gen !== s.gen || (s.status !== 'running' && s.status !== 'releasing')) return; // stale run
    s.status = 'done';
    s.handle = null;
    this.#release(s);
    this.log.debug('subeffect.ended', { effectList: s.list.name, index: s.index, reason });
    this.#maybeComplete(s.list);
    this.#settle();
  }

  /** immediate: stop now and free the slot; otherwise start the RELEASE (slot kept). */
  #stopSub(s, immediate, reason = undefined) {
    if (s.status !== 'running' && s.status !== 'releasing') return;
    if (!immediate) {
      if (s.status === 'releasing') return;
      s.status = 'releasing';
      this.#removeDep(s);
      s.handle?.stop(false);
      return;
    }
    const handle = s.handle;
    s.gen++; // any onEnded from this run is now stale
    s.status = 'done';
    s.handle = null;
    this.#release(s);
    handle?.stop(true, reason);
  }

  #release(s) {
    this.#removeDep(s);
    if (!s.exclusive) return;
    const ch = this.channels.get(s.channel);
    if (!ch.holders.delete(s)) return;
    this.log.debug('rm.channel.released', { channel: s.channel, effectList: s.list.name });
    if (ch.holders.size === 0) this.work.push({ type: 'channel', name: s.channel });
    if (this.audioChannels.has(s.channel)) this.work.push({ type: 'audioSelf', name: s.list.name });
  }

  #maybeComplete(list) {
    if (list.state !== 'active') return;
    if (list.subs.some((s) => s.status !== 'done')) return;
    this.#setInactive(list, list.cancelling ? null : 'effectList.completed', {});
  }

  #setInactive(list, event, fields) {
    list.state = 'inactive';
    list.endedByCause.clear();
    list.cancelling = false;
    for (const s of list.subs) if (s.status === 'pending') s.status = 'done';
    if (event) this.log.info(event, { effectList: list.name, ...fields });
    this.work.push({ type: 'effectList', name: list.name });
    this.dirty = true;
  }

  #addDep(s) {
    if (!this.deps.has(s.dep)) this.deps.set(s.dep, new Set());
    this.deps.get(s.dep).add(s);
  }

  #removeDep(s) {
    if (s.dep) this.deps.get(s.dep)?.delete(s);
  }
}

/** Slots needed per channel by these sub-effects (meta needs none). */
function countNeed(subs) {
  const need = new Map();
  for (const s of subs) if (s.exclusive) need.set(s.channel, (need.get(s.channel) ?? 0) + 1);
  return need;
}

function latestStart(list, chName) {
  return Math.max(0, ...list.subs.filter((s) => s.channel === chName).map((s) => s.startedAt));
}

function depKey(condition, listName) {
  if (condition?.type === 'channel') return `ch:${condition.name}`;
  if (condition?.type === 'effectList') return `el:${condition.name}`;
  if (condition?.type === 'audioSelf') return `as:${listName}`;
  return null;
}

function splitKey(key) {
  const i = key.indexOf(':');
  return [key.slice(0, i), key.slice(i + 1)];
}
