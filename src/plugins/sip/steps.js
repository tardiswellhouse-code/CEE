// The SIP plugin's script steps (docs/plugin-architecture.md §5): parse definitions for the script
// parser and runtimes for the effect executor. Behaviour as decided in decisions.md 2026-11-16
// (inbound / outbound calls, ownership, barge-in, ON_* modifiers).
//
//   SIP_ANSWER          answer the waiting inbound call (this run owns it)
//   SIP_CALL [uri]      ring a phone — without a URI, this channel's phone (returns at once; busy /
//                       not registered end the sub-effect)
//   WAIT_ANSWER timeout=N   wait for the answer (no answer / busy → ON_NOANSWER / ON_BUSY, end)
//   HANGUP              BYE (ignored if another list has taken the call)
//   IVR <menu>          answer (or take over) the call and run the [ivr.<menu>] menus (src/sip/ivr.js);
//                       the script carries on when the menu ends (hang-up, bridge, call taken…)
//   SIP_BRIDGE <phone>  connect this phone's call to another phone (rings it; on answer the two
//                       calls are joined until either hangs up; busy / no answer → ON_BUSY /
//                       ON_NOANSWER and this sub-effect ends)
//   ON_HANGUP | ON_NOANSWER | ON_BUSY emit=<cause>   modifiers for the whole script
// They live on the phone channels (kind phone, one per [plugin.sip] phone.<name>; decisions.md
// 2026-11-18) and act on that channel's phone; PLAY there streams into its call (the executor's
// meta player).

import { runIvr } from '../../sip/ivr.js';

export const SIP_STEPS = [
  {
    kind: 'ivr', keyword: 'IVR', channelKinds: ['phone'],
    help: { syntax: 'IVR {menu}', description: 'Answer the call (or take it over) and run an IVR menu ([ivr.<menu>] in the IVR tab): its prompt, then one key per option. The script carries on when the menu ends.', args: { menu: 'an IVR menu' } },
    parse(text, { StepError, NAME, refs }) {
      const m = new RegExp(`^IVR\\s+(${NAME})$`, 'i').exec(text);
      if (!m) throw new StepError('expected IVR <menu>', 1);
      refs.ivrs.push({ name: m[1], column: 5 }); // the loader checks it exists
      return { menu: m[1] };
    },
  },
  {
    kind: 'sipCall', keyword: 'SIP_CALL', channelKinds: ['phone'], instant: true,
    help: { syntax: 'SIP_CALL [{uri}]', description: 'Ring a phone — without a URI, the phone this sub-effect\'s channel is (returns at once; follow with WAIT_ANSWER). Busy / not registered end this sub-effect (ON_BUSY).', args: { uri: 'e.g. sip:doctorwho@192.168.10.10 (optional)' } },
    parse(text, { StepError }) {
      const uri = text.slice('SIP_CALL'.length).trim();
      if (!uri) return { uri: null }; // this channel's phone
      if (!/^sips?:\S+$/i.test(uri)) throw new StepError(`SIP_CALL takes a sip: or sips: URI (got '${uri}')`, 10);
      return { uri };
    },
  },
  ...['SIP_ANSWER', 'HANGUP'].map((kw) => ({
    kind: kw === 'HANGUP' ? 'hangup' : 'sipAnswer', keyword: kw, channelKinds: ['phone'], instant: true,
    help: kw === 'HANGUP'
      ? { syntax: 'HANGUP', description: 'End the call (ignored if another effect list has taken it).', args: {} }
      : { syntax: 'SIP_ANSWER', description: 'Answer the waiting inbound call; this effect list now owns it.', args: {} },
    parse(text, { StepError, word }) {
      if (text.length !== word.length) throw new StepError(`${word} takes no arguments`, word.length + 2);
      return {};
    },
  })),
  {
    kind: 'sipBridge', keyword: 'SIP_BRIDGE', channelKinds: ['phone'],
    help: { syntax: 'SIP_BRIDGE {channel} | SIP_BRIDGE trunk={trunk} [number={number}] [strip={n}] [prefix={digits}]', description: 'Connect this phone\'s call to another phone, or out through a trunk: rings it (the caller hears ringing), joins the two calls when it answers, and waits until either hangs up. Through a trunk the number is the one the caller dialled (or number=), minus strip= leading digits, with prefix= in front. Busy / no answer → ON_BUSY / ON_NOANSWER and this sub-effect ends.', args: { channel: 'the phone to ring', trunk: 'a [plugin.sip] trunk.<name>', number: 'digits (optional)', n: 'digits to drop from the front', digits: 'digits to add in front' } },
    parse(text, { StepError, NAME, refs }) {
      const t = new RegExp(`^SIP_BRIDGE\\s+trunk=(${NAME})((?:\\s+\\S+)*)$`, 'i').exec(text);
      const p = t ? null : new RegExp(`^SIP_BRIDGE\\s+(${NAME})$`, 'i').exec(text);
      if (!t && !p) throw new StepError('expected SIP_BRIDGE <phone> or SIP_BRIDGE trunk=<name> [number=…] [strip=N] [prefix=…]', 1);
      if (p) {
        refs.channels.push({ name: p[1], column: 12 }); // the loader checks it exists
        return { target: p[1], trunk: false, number: null, strip: 0, prefix: '' };
      }
      refs.trunks.push({ name: t[1], column: 18 });
      const out = { target: t[1], trunk: true, number: null, strip: 0, prefix: '' };
      for (const opt of t[2].trim().split(/\s+/).filter(Boolean)) {
        const o = /^(number|strip|prefix)=(\S+)$/i.exec(opt);
        if (!o) throw new StepError(`SIP_BRIDGE: unknown option '${opt}' (number=, strip=, prefix=)`, 1);
        const k = o[1].toLowerCase();
        if (k === 'strip') {
          if (!/^\d{1,2}$/.test(o[2])) throw new StepError('SIP_BRIDGE strip= takes a number of digits', 1);
          out.strip = Number(o[2]);
        } else {
          if (!/^[0-9A-Za-z+*#._-]+$/.test(o[2])) throw new StepError(`SIP_BRIDGE ${k}= takes digits (or a SIP user)`, 1);
          out[k] = o[2];
        }
      }
      return out;
    },
  },
  {
    kind: 'waitAnswer', keyword: 'WAIT_ANSWER', channelKinds: ['phone'],
    help: { syntax: 'WAIT_ANSWER timeout={seconds}', description: 'Wait for the phone to be answered; no answer or busy → ON_NOANSWER / ON_BUSY and this sub-effect ends.', args: { seconds: 'seconds' } },
    parse(text, { StepError, NUM }) {
      const m = new RegExp(`^WAIT_ANSWER\\s+timeout\\s*=\\s*(${NUM})$`, 'i').exec(text);
      if (!m || !(Number(m[1]) > 0)) throw new StepError('expected WAIT_ANSWER timeout=<seconds>', 1);
      return { timeoutSec: Number(m[1]) };
    },
  },
  ...[['ON_NOANSWER', 'onNoAnswer'], ['ON_HANGUP', 'onHangup'], ['ON_BUSY', 'onBusy']].map(([kw, kind]) => ({
    kind, keyword: kw, channelKinds: ['phone'], instant: true, modifier: true,
    help: { syntax: `${kw} emit={cause}`, description: { ON_NOANSWER: 'When the called phone is not answered: fire this cause.', ON_HANGUP: 'When the phone hangs up during this script: fire this cause.', ON_BUSY: 'When the called phone is busy: fire this cause.' }[kw] + ' Applies to the whole script, wherever it is written.', args: { cause: 'cause name' } },
    parse(text, { StepError, NAME, refs, word }) {
      const m = new RegExp(`^${word}\\s+emit\\s*=\\s*(${NAME})$`, 'i').exec(text);
      if (!m) throw new StepError(`expected ${word} emit=<cause>`, 1);
      refs.causes.push({ name: m[1], column: word.length + 2 });
      return { cause: m[1] };
    },
  })),
];

/** SIP_CALL / WAIT_ANSWER didn't get a call: ON_BUSY (or ON_NOANSWER) fires, the sub-effect ends. */
function callFailed(run, kind, outcome, status) {
  const emit = kind === 'busy' ? (run.modifier('onBusy') ?? run.modifier('onNoAnswer')) : run.modifier('onNoAnswer');
  return { finish: 'callGone', emit, log: { event: 'subeffect.callGone', fields: { reason: outcome, ...(status ? { status } : {}), emit } } };
}

/**
 * Executor runtimes for the SIP steps. `sip` is the SIP manager (or null: SIP disabled → every
 * step logs sip.unavailable and is skipped, as in software mode).
 */
export function sipRuntimes(sip, { ivrs = {} } = {}) {
  const unavailable = (run, step) => { run.log('info', 'sip.unavailable', { step: step.text }); };
  if (!sip?.available) {
    return {
      runtimes: Object.fromEntries(['sipAnswer', 'hangup', 'sipCall', 'waitAnswer', 'sipBridge', 'ivr'].map((k) => [k, { onEnter: unavailable }])),
      metaPlayer: { play(run, step) { unavailable(run, step); return null; } },
      onRunEnd: () => {},
    };
  }
  return {
    runtimes: {
      // Each acts on the phone this run's channel is.
      sipAnswer: { onEnter(run, step) { if (!sip.answer(run, run.channel)) run.log('warn', 'sip.noCall', { step: step.text }); } },
      hangup: { onEnter(run) { sip.hangup(run, 'hangup', run.channel); } }, // ignored if another list has taken the call over
      sipCall: {
        onEnter(run, step) {
          const r = sip.dial(step.uri, run, run.channel);
          if (r.status === 'calling' || r.status === 'bargedIn') return undefined;
          return callFailed(run, r.status === 'busy' ? 'busy' : 'noAnswer', r.status);
        },
      },
      ivr: {
        onEnter(run, step) {
          const h = runIvr({ sip, run, line: run.channel, menus: ivrs, start: step.menu,
            emit: (cause) => run.emit(cause), log: (level, event, fields) => run.log(level, event, fields) });
          return { done: h.done.then(() => ({ advance: true })), stop: () => h.stop() };
        },
      },
      sipBridge: {
        onEnter(run, step) {
          const h = sip.bridge(run, run.channel, step.target, { number: step.number, strip: step.strip, prefix: step.prefix });
          return {
            done: h.done.then((r) => {
              if (r.reason === 'bridgeEnded' || r.reason === 'stopped') return { finish: 'callGone', log: { event: 'subeffect.bridgeEnded', fields: { target: step.target } } };
              return callFailed(run, r.reason === 'busy' ? 'busy' : 'noAnswer', r.reason, r.status);
            }),
            stop: () => h.stop(),
          };
        },
      },
      waitAnswer: {
        onEnter(run, step) {
          const h = sip.waitAnswer(run, step.timeoutSec, run.channel);
          return {
            done: h.done.then((r) => (r.reason === 'answered' ? { advance: true } : callFailed(run, r.reason === 'busy' ? 'busy' : 'noAnswer', r.reason, r.status))),
            stop: () => h.stop(),
          };
        },
      },
    },
    // meta PLAY streams into the call and makes this run its owner (ownership rule).
    metaPlayer: { play: (run, step) => sip.play(step, run.label, run, run.channel) },
    onRunEnd: (run) => sip.release?.(run), // a call this run owns gets its BYE
  };
}
