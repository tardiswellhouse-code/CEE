// IVR menus (decisions.md 2026-11-18): the step IVR <menu> on a phone channel runs the menus of
// the [ivr.<name>] sections on that phone's call.
//
// A menu plays its prompt; a key pressed during any sound stops it at once (barge-in) and is
// acted on. Options (key.<k>.do): emit — fire the cause and stay (the menu then waits quietly for
// the next key; if the cause's effect list plays into the call it takes the call over and the
// menu ends, the ownership rule); menu — go to another menu (back returns); play — a sound, then
// this menu's prompt again; bridge — connect to a phone (the IVR ends with the bridged call; busy /
// no answer → the prompt again); hangup — an optional goodbye sound, then BYE; repeat.
// No key within timeoutSec of the prompt's end, or a key without an option (the 'invalid' sound
// first): the prompt again, up to 'retries' times; then failDo / failTarget.
//
// While the menu runs, the call's digits come here (SipManager.watch), not to the dtmfPatterns.
// Ends with { reason }: hangup | callEnded | callTaken | bridgeEnded | noCall | failed | stopped.

import { spokenText } from '../effects/tts.js';

const KEY_NAMES = { '*': 'star', '#': 'hash' };

/**
 * @param {object} o
 * @param {object} o.sip      SipManager (answer, watch, play, bridge, hangup)
 * @param {object} o.run      the executor run (owner of the call)
 * @param {string} o.line     the phone (channel) name
 * @param {object} o.menus    config.ivrs
 * @param {string} o.start    the first menu
 * @param {(cause: string) => void} o.emit
 * @param {(level: string, event: string, fields?: object) => void} o.log
 */
export function runIvr({ sip, run, line, menus, start, emit, log, timers = { setTimeout, clearTimeout } }) {
  let ended = false;
  let resolveDone;
  const done = new Promise((r) => (resolveDone = r));
  const queue = []; // keys pressed, not yet acted on
  let waiter = null; // wakes nextKey()
  let playing = null;
  let unwatch = null;

  const finish = (reason) => {
    if (ended) return;
    ended = true;
    unwatch?.();
    playing?.stop();
    waiter?.();
    log('info', 'ivr.ended', { reason });
    resolveDone({ reason });
  };

  /** Play into the call; a key stops it. → the play's end reason */
  const play = async (path) => {
    if (ended || queue.length) return 'skipped'; // a key is waiting: no sound first
    // "text in quotes": spoken (text to speech; placeholders filled now). A path that isn't a .wav
    // file is a directory: one file picked at random (like PLAY dir/).
    const said = spokenText(path);
    const step = said !== null
      ? { kind: 'play', say: run.interpolate ? run.interpolate(said) : said, voice: null, text: `PLAY "${said}"` }
      : { kind: 'play', path, isDir: !/.wav$/i.test(path), text: `PLAY ${path}` };
    const h = sip.play(step, run.label ?? {}, run, line);
    playing = h;
    const r = await h.done;
    if (playing === h) playing = null;
    if (r.reason === 'callEnded' || r.reason === 'callTaken' || r.reason === 'noCall') finish(r.reason === 'noCall' ? 'callEnded' : r.reason);
    return r.reason;
  };

  /** The next key, or null after ms without one (or when the menu ends). */
  const nextKey = (ms) => new Promise((resolve) => {
    if (queue.length || ended) return resolve(queue.shift() ?? null);
    const timer = timers.setTimeout(() => {
      waiter = null;
      resolve(null);
    }, ms);
    timer?.unref?.();
    waiter = () => {
      timers.clearTimeout(timer);
      waiter = null;
      resolve(queue.shift() ?? null);
    };
  });

  async function main() {
    if (!sip.answer(run, line)) return finish('noCall'); // answers a ringing call; takes over an answered one
    unwatch = sip.watch(run, line, {
      onDigit: (d) => {
        queue.push(d);
        playing?.stop(); // barge-in
        waiter?.();
      },
      onEnd: (reason) => finish(reason),
    });
    if (!unwatch) return finish('noCall');

    const stack = [];
    let name = start;
    let fails = 0;
    let prompt = true; // play the prompt before waiting
    let quiet = false; // after emit: wait without counting a timeout as a failure
    log('info', 'ivr.started', { menu: name });
    while (!ended) {
      const m = menus[name];
      if (!m) {
        log('warn', 'ivr.unknownMenu', { menu: name });
        return finish('failed');
      }
      if (prompt) await play(m.prompt);
      if (ended) return;
      prompt = true;
      const d = await nextKey(m.timeoutSec * 1000);
      if (ended) return;
      const keyName = d === null ? null : (KEY_NAMES[d] ?? d);
      const opt = keyName === null ? null : (m.key ?? []).find((k) => k.key === keyName);
      if (!opt) {
        if (d === null && quiet) { // nothing pressed after an emit: just the prompt again
          quiet = false;
          continue;
        }
        log('info', 'ivr.noOption', { menu: name, key: d });
        if (d !== null && m.invalid) await play(m.invalid);
        if (++fails <= m.retries) continue;
        fails = 0;
        if (!(await act({ do: m.failDo, target: m.failTarget, key: 'fail' }))) return;
        continue;
      }
      fails = 0;
      quiet = false;
      log('info', 'ivr.key', { menu: name, key: d, do: opt.do, target: opt.target || undefined });
      if (!(await act(opt))) return;
    }

    /** Carry out an option. → false when the menu has ended. */
    async function act(a) {
      switch (a.do) {
        case 'emit':
          emit(a.target);
          prompt = false; // stay: wait for the next key
          quiet = true;
          return true;
        case 'menu':
          stack.push(name);
          name = a.target;
          return true;
        case 'play':
          await play(a.target);
          return !ended;
        case 'bridge': {
          const r = await sip.bridge(run, line, a.target).done;
          if (r.reason === 'bridgeEnded') {
            finish('bridgeEnded');
            return false;
          }
          log('info', 'ivr.bridgeFailed', { target: a.target, reason: r.reason });
          queue.length = 0;
          return !ended;
        }
        case 'hangup':
          if (a.target) await play(a.target);
          if (ended) return false;
          unwatch?.(); // our own BYE: end as 'hangup', not 'callEnded'
          sip.hangup(run, 'ivr', line);
          finish('hangup');
          return false;
        case 'back':
          name = stack.pop() ?? name;
          return true;
        case 'repeat':
        default:
          return true;
      }
    }
  }

  main().catch((err) => {
    log('error', 'ivr.error', { err });
    finish('failed');
  });
  return { done, stop: () => finish('stopped') };
}
