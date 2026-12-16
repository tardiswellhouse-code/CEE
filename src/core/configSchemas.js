// Section schemas for mappings.ini (plugins.ini schemas live in the plugin manifests,
// src/plugins/manifests.js).
// Source: spec §6 and §10, as corrected by setup-notes §12 and decisions.md.
// Cause-plugin parameters are provisional: each plugin step may refine its own schema.

import { f } from './schema.js';
import { parseCron, CronError } from './cron.js';
import { ruleTest, ruleTestNames, ruleTestFields } from '../causes/ruleTests.js';

const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;
const causeRef = (o = {}) =>
  f.string({ pattern: NAME_PATTERN, patternMessage: 'not a valid cause name', ref: 'cause', ...o });

// ---------------------------------------------------------------- mappings.ini

// A time mask allows a moment when the allowedHours / allowedDays shorthand allows it AND (if
// there are match.N rows) at least one row matches. A row is a 6-field cron pattern —
// sec min hour day-of-month month day-of-week (src/core/cron.js) — so masks go down to the
// second, days of the month and months; several rows are OR'ed (decisions.md 2026-11-17).
// help: the editor's Help popups (decisions.md 2026-12-04) — a section's `help`, each field's `help`.
export const TIMEMASK = {
  help: 'A time mask is a named set of times. An effect list or a cause given this mask only runs at those '
    + 'times (and not before the clock has been set from the internet). Each row is one pattern; a moment is '
    + 'allowed when any row matches. A mask with no rows allows any time.',
  fields: {
    // The older shorthand: still read, but the editor shows it only on a mask that uses it.
    allowedHours: f.rangeList({ default: '*', min: 0, max: 23, onlyWhenSet: true,
      help: 'Older shorthand: the hours allowed, e.g. 7-22 or 6,18 (* = every hour). Rows are the newer way.' }),
    allowedDays: f.rangeList({ default: '*', min: 0, max: 6, onlyWhenSet: true,
      help: 'Older shorthand: the weekdays allowed, 0 = Sunday … 6 = Saturday, e.g. 1-5 (* = every day).' }),
  },
  groups: { match: { min: 0, cron: true, // the editor shows six labelled boxes per row
    label: 'When this mask allows things — the moment is allowed when ANY row matches (no rows: always)',
    addLabel: '+ Add a row',
    help: 'In each box: * = any; 7-22 = a range; 1,3,5 = a list; */15 = every 15th. Weekday 0 = Sunday … 6 = Saturday. '
      + 'Examples: hour 7-22 + weekday 1-5 = weekdays 07:00–22:59;  day 24-26 + month 12 = 24–26 December.',
    fields: {
    pattern: f.string({ required: true, pattern: /^\S+(\s+\S+){5}$/,
      patternMessage: 'expected 6 fields: sec min hour day-of-month month day-of-week',
      hint: 'sec min hour day month weekday — e.g. * * 7-22 * * 1-5 (weekdays 07:00–22:59)',
      help: 'Six boxes: second, minute, hour, day of the month, month, weekday. In each: * = any; 7-22 = a range; '
        + '1,3,5 = a list; */15 = every 15th. Weekday 0 = Sunday … 6 = Saturday.' }),
  } } },
  check: (v) => v.match.flatMap((m, i) => {
    try {
      parseCron(m.pattern);
      return [];
    } catch (err) {
      if (err instanceof CronError) return [`match.${i}.pattern '${m.pattern}': ${err.message}`];
      throw err;
    }
  }),
};

export const EFFECTLIST = {
  help: 'An effect list is something the box does — a show, a light, a sound, a call — started by the causes '
    + 'mapped to it. It is made of sub-effects, one per channel (a light, the sound, a phone …), which run '
    + 'side by side. When two lists want the same channel, the more important one (the lower priority '
    + 'number) gets it, and the other loses that channel as its preemption policy says.',
  fields: {
    priority: f.int({ required: true, min: 1,
      help: 'How important this list is: 1 is the most important. A list takes a channel from a list with a higher '
        + 'number, and waits for one with a lower number. Leave gaps (5, 10, 700 …) so new lists fit between.' }),
    timeMask: f.string({ default: '*', ref: 'timeMask',
      help: 'Run only at the times this time mask allows; * = any time. A masked list waits for the clock to be set.' }),
    preemptionPolicy: f.enum(['STOP_ALL', 'RESTART_WHEN_CLEAR', 'CONTINUE_PARTIAL'], { default: 'STOP_ALL',
      help: 'What happens when a more important list takes one of this list\'s channels. STOP_ALL: the whole list '
        + 'ends. RESTART_WHEN_CLEAR: the whole list stops and starts again from the beginning once its channels are '
        + 'free. CONTINUE_PARTIAL: only the taken channels stop; the rest carry on, and each taken one starts its '
        + 'sub-effect again when it is handed back.' }),
    // The editor shows it inverted, as "restart while active" (owner 2026-12-04); the key keeps its meaning.
    idempotent: f.bool({ default: true, label: 'restart while active', invert: true,
      help: 'Ticked: when a cause asks for this list while it is already running (or waiting), the list stops and '
        + 'starts again from the beginning. Unticked: the request is ignored and the running list carries on. '
        + '(In the file: idempotent = false is ticked.)' }),
    // Rate limits on the effect itself, whatever cause requests it (decisions.md 2026-11-15).
    cooldownSec: f.number({ default: 0, min: 0,
      help: 'After this list has started, ignore requests for it for this many seconds, whichever cause sends them. 0 = no wait.' }),
    maxPerHour: f.int({ default: 0, min: 0, help: 'Start this list at most this many times in any hour. 0 = no limit.' }),
  },
};

export const SUBEFFECT = {
  help: 'A sub-effect is one channel\'s part of the list: the channel, the script it runs on that channel, and '
    + 'what ends it. The script\'s commands depend on the channel (Help… beside the script lists them).',
  fields: {
    channel: f.string({ required: true, nonEmpty: true, ref: 'channel',
      help: 'The light, sound output, phone or service this sub-effect drives (logic = no hardware: waits, '
        + 'variables, EMIT …).' }),
    script: f.string({ required: true, nonEmpty: true, ui: 'script',
      help: 'The steps, separated by ; — e.g. LEVEL 1 FOR 5 ; PLAY sound.wav. A light takes an equation of t '
        + '(seconds). Help… lists every command for the channel.' }),
    terminate: f.string({ required: true, nonEmpty: true, ui: 'terminate',
      help: 'What ends it, then how: UNTIL channel.self (when its script ends), UNTIL CAUSE x, UNTIL CUE x, LOOP 3, '
        + 'LOOP UNTIL … ; then | RELEASE n (fade out / play on for n seconds) or | OFF (off at once).' }),
  },
};

// An IVR menu (decisions.md 2026-11-18): [ivr.<name>] — a prompt, then one key per option.
// key.<k>.do: emit (fire the cause; stay in the menu), menu (go to another menu), play (a sound,
// then this menu again), bridge (connect to a phone), hangup (an optional goodbye sound first),
// back (the previous menu), repeat (the prompt again). <k> = 0–9, star, hash.
// No key within timeoutSec after the prompt, or an unassigned key (the 'invalid' sound first):
// the prompt again, up to 'retries' times; then failDo / failTarget.
export const IVR_ACTIONS = ['emit', 'menu', 'play', 'bridge', 'hangup', 'back', 'repeat'];
export const IVR_NEEDS_TARGET = { emit: 'a cause', menu: 'an IVR menu', play: 'a sound', bridge: 'a phone' };
export const IVR = {
  help: 'An IVR menu is a spoken menu on the phone: "press 1 for …, 2 for …". It plays its prompt, then waits for a '
    + 'key. Each key row says what that key does: fire a cause, go to another menu, play a sound, connect to '
    + 'another phone, go back, repeat, or hang up. A script starts a menu on a call (IVR <menu>). No key in time, '
    + 'or a key with no row: the prompt plays again, up to retries times; after that, failDo happens.',
  fields: {
    prompt: f.string({ required: true, nonEmpty: true, hint: 'a .wav file, a directory (one picked at random), or "text to say"',
      help: 'What the caller hears first: a .wav file, a folder (a random file from it), or "text in quotes" spoken by the text-to-speech voice.' }),
    timeoutSec: f.number({ default: 8, min: 1, max: 60, help: 'Seconds to wait for a key after the prompt ends.' }),
    retries: f.int({ default: 2, min: 0, max: 10, help: 'How many times the prompt is played again after no key or a wrong key, before failDo.' }),
    invalid: f.string({ default: '', hint: 'a sound or "text to say" for a key with no option (optional)',
      help: 'Played when the caller presses a key that has no row (a sound or "text to say"); empty = straight back to the prompt.' }),
    failDo: f.enum(['hangup', 'back', 'menu', 'emit', 'bridge'], { default: 'hangup',
      help: 'What happens when the retries run out: hang up, go back to the previous menu, go to another menu, fire a cause, or connect to a phone.' }),
    failTarget: f.string({ default: '', help: 'For failDo = menu / emit / bridge: the menu, cause or phone.' }),
  },
  groups: {
    key: { keyed: /^([0-9]|star|hash)$/, keyMessage: 'a key: 0–9, star or hash', label: 'Keys — one row per key the caller may press',
      help: 'One row per key: 0–9, star (*) or hash (#).',
      fields: {
        do: f.enum(IVR_ACTIONS, { required: true,
          help: 'emit: fire a cause and stay in the menu · menu: go to another menu · play: a sound, then this menu again · '
            + 'bridge: connect the caller to a phone · hangup: an optional goodbye, then hang up · back: the previous menu · repeat: the prompt again.' }),
        target: f.string({ default: '', hint: 'emit: a cause · menu: a menu · play / hangup: a sound or "text to say" · bridge: a phone',
          help: 'What the action needs: emit → a cause; menu → a menu; play / hangup → a sound or "text to say"; bridge → a phone.' }),
      } },
  },
  check: (v) => [
    ...v.key.filter((k) => IVR_NEEDS_TARGET[k.do] && !k.target).map((k) => `key.${k.key}: do = ${k.do} needs a target (${IVR_NEEDS_TARGET[k.do]})`),
    ...(IVR_NEEDS_TARGET[v.failDo] && !v.failTarget ? [`failDo = ${v.failDo} needs failTarget (${IVR_NEEDS_TARGET[v.failDo]})`] : []),
  ],
};

export const MAPPING = {
  help: 'A mapping connects a cause to the effect list it starts. A cause may start several lists (one mapping '
    + 'each). Mapping a cause to null means "known, and nothing to do" — it stops it showing as unmapped.',
  fields: {
    cause: causeRef({ required: true, nonEmpty: true, existing: true, help: 'The cause that starts the effect list.' }),
    // 'null' = explicitly acknowledge and discard (spec §5.1).
    effectList: f.string({ required: true, nonEmpty: true, ref: 'effectList', allowNull: true, help: 'The effect list it starts (null = nothing).' }),
  },
};

export const CAUSE_COMMON_HELP = 'A cause is something that happens: an input changes, a time comes round, the phone is '
  + 'dialled, a button is pressed. Its type says where it comes from; the lines (or the type\'s own settings) say '
  + 'which cause names it fires. Every cause name then starts the effect lists it is mapped to. The filters below '
  + 'apply to every cause type, in this order: when, countN, settleSec, cooldownSec, maxPerHour.';
export const CAUSE_COMMON = {
  type: f.enum(
    ['virtual', 'logic', 'value', 'event', 'logic_function', 'cron', 'sip_phone', 'rest', 'webui_button'],
    { required: true, help: 'Where the cause comes from: virtual (fired by EMIT from a script), logic (an on / off input), '
      + 'value (a number such as a temperature), event (text that arrives: syslog, email, a file, the phone\'s state), '
      + 'logic_function — it combines other causes, cron (a time of day), sip_phone (a number dialled), rest (an HTTP '
      + 'request), webui_button (a button on the Control page).' },
  ),
  active: f.bool({ default: true, label: 'active',
    help: 'On: this cause watches and fires. Off: it is ignored. A script can switch it on and off too '
      + '(ACTIVATE_CAUSE / DEACTIVATE_CAUSE); this box is how it starts after a restart.' }),
  // Only fire inside this time mask (waits for time sync, like effect lists); '*' = always.
  timeMask: f.string({ default: '*', ref: 'timeMask', help: 'Fire only at the times this time mask allows; * = any time.' }),
  // Filters for every cause type, applied per emitted name in this order (decisions.md
  // 2026-11-15): when → countN/countWindowSec → settleSec → cooldownSec → maxPerHour.
  when: f.string({ default: '', // guard expression over sys.* / rm.*; compiled by the loader
    help: 'Fire only while this condition is true, e.g. sys.time.hour >= 8 or !rm.effectList.theme.active. '
      + 'The System page lists every name you can use. Empty = always.' }),
  countN: f.int({ default: 0, min: 0, // fire only on every N-th emission within countWindowSec
    help: 'Fire only on every N-th time within countWindowSec, e.g. 3 = the third knock. 0 = every time.' }),
  countWindowSec: f.number({ default: 0, min: 0, help: 'The seconds countN is counted over.' }),
  settleSec: f.number({ default: 0, min: 0, // bursts / flapping → one emission (the last) after Y s quiet
    help: 'Wait until it has been quiet for this many seconds, then fire once (the last one). For an input that '
      + 'flickers or chatters. 0 = fire at once.' }),
  cooldownSec: f.number({ default: 0, min: 0, // after firing, ignore repeats for Y s
    help: 'After firing, ignore it for this many seconds. 0 = no wait.' }),
  maxPerHour: f.int({ default: 0, min: 0, help: 'Fire at most this many times in any hour. 0 = no limit.' }), // hard cap
  // Causes of this section that start switched off (decisions.md 2026-11-24): a fix that is only
  // watched for once its problem has been seen — DEACTIVATE_CAUSE <problem> UNTIL CAUSE <fix>.
  // Comma-separated; each must be one this section emits.
  startsOff: f.string({ default: '',
    help: 'Cause names from this section that start switched off (comma list). For a "fixed" cause that is only '
      + 'watched for once the problem has happened: a script runs DEACTIVATE_CAUSE <problem> UNTIL CAUSE <fix>.' }),
  // A button for this cause on /control (decisions.md 2026-11-17); pressing it fires the cause
  // as a real event, so this section's filters apply.
  controlButton: f.bool({ default: false, help: 'Show a button on the Control page that fires this cause (its filters still apply).' }),
  controlLabel: f.string({ default: '', help: 'The button\'s text; empty = the cause\'s name.' }),
  controlGroup: f.string({ default: '', help: 'The heading the button is grouped under on the Control page.' }),
};

/** Cross-field checks shared by every cause type. */
export function checkCauseFilters(v) {
  const out = [];
  if (v.countN > 1 && !(v.countWindowSec > 0)) out.push('countN needs countWindowSec > 0');
  if (v.countWindowSec > 0 && !(v.countN > 1)) out.push('countWindowSec needs countN of 2 or more');
  return out;
}

const optCause = (o = {}) => causeRef({ default: '', ...o });
const WINDOWED = ['and', 'or', 'xor', 'nand', 'nor', 'sequence'];
const EMIT_CAUSE_HELP = 'The cause name it fires; empty = this cause\'s own name.';

/** Per cause type: extra fields/groups, plus `emits(name, values)` → cause names it can emit. */
export const CAUSE_TYPES = {
  virtual: { help: 'A virtual cause has no input of its own: a script fires it with EMIT <name>. Its filters and its '
    + 'active box still apply, so it is a way to give a script\'s EMIT a cooldown, a time mask or an off switch.',
  fields: {}, emits: (name) => [name] },
  cron: {
    help: 'A cron cause fires at the times its schedule matches, like a clock chime.',
    fields: {
      schedule: f.string({ required: true, pattern: /^\S+(\s+\S+){5}$/,
        patternMessage: 'expected 6 fields: sec min hour day-of-month month day-of-week',
        help: 'Six fields: second minute hour day-of-month month weekday (0 = Sunday). * = any; 1-5 a range; 0,30 a list; '
          + '*/15 every 15th. E.g. 0 0 * * * * = every hour on the hour; 0 30 7 * * 1-5 = 07:30 on weekdays.' }),
      oneShot: f.bool({ default: false, help: 'Fire once, then switch this cause off (until it is switched back on).' }),
      probability: f.string({ default: '1.0', nonEmpty: true, // expression, compiled by the loader
        help: 'The chance it fires each time the schedule matches: 1 = always, 0.25 = one time in four. May be an '
          + 'expression, e.g. sys.time.hour < 12 ? 1 : 0.5.' }),
      emitCause: optCause({ help: EMIT_CAUSE_HELP }),
    },
    emits: (name, v) => [v.emitCause || name],
    check: (v) => {
      try {
        parseCron(v.schedule);
        return [];
      } catch (err) {
        if (err instanceof CronError) return [`schedule '${v.schedule}': ${err.message}`];
        throw err;
      }
    },
  },
  sip_phone: {
    // dialPatterns: the number in the INVITE; dtmfPatterns: digits dialled during the call
    // (RFC 4733 events), matched against the digits so far and each of their suffixes.
    // phone: the phone (channel) whose calls these patterns are for; * = every phone.
    help: 'A sip_phone cause fires on what is dialled. Dial patterns match the number dialled to make a call (the '
      + 'call to the box); DTMF patterns match keys pressed during a call (in-call menus).',
    fields: {
      phone: f.string({ default: '*', ref: 'phone', help: 'The phone whose calls these patterns are for; * = every phone.' }),
      noMatchCause: optCause({ help: 'Fired when a number is dialled that no dial pattern matches (empty = nothing).' }),
      dtmfTimeoutSec: f.number({ default: 3, min: 0.5, max: 60,
        help: 'Keys pressed during a call are collected and matched as they come; after this many seconds without a key the collected keys are cleared.' }),
    },
    groups: {
      dialPatterns: { min: 1, help: 'pattern: a regular expression for the number dialled, e.g. ^0$ or ^1[0-9]$. emitCause: the cause fired when it matches.', fields: {
        pattern: f.regex({ required: true, nonEmpty: true, help: 'A regular expression for the number dialled, e.g. ^0$ (exactly 0) or ^5.* (starts with 5).' }),
        emitCause: causeRef({ required: true, nonEmpty: true, help: 'The cause fired when the number matches.' }),
      } },
      dtmfPatterns: { min: 0, help: 'pattern: a regular expression for the keys pressed during a call, e.g. 1$ or 99$. emitCause: the cause fired when it matches.', fields: {
        pattern: f.regex({ required: true, nonEmpty: true, help: 'A regular expression for the keys pressed so far in the call, e.g. 1$ (the last key was 1).' }),
        emitCause: causeRef({ required: true, nonEmpty: true, help: 'The cause fired when the keys match.' }),
      } },
    },
    emits: (_n, v) => [...v.dialPatterns.map((d) => d.emitCause), ...v.dtmfPatterns.map((d) => d.emitCause), v.noMatchCause].filter(Boolean),
  },
  rest: {
    help: 'A rest cause fires when another program or device sends an HTTP request to /cause/<this cause\'s name> on the box\'s web port.',
    fields: {
      httpMethod: f.enum(['GET', 'POST'], { default: 'POST',
        help: 'The request that fires it. POST is safer: a browser or a link preview fetching the address cannot fire it by accident.' }),
      emitCause: optCause({ help: EMIT_CAUSE_HELP }),
    },
    emits: (name, v) => [v.emitCause || name],
  },
  webui_button: {
    help: 'A webui_button cause is a button on the Control page and nothing else. To put a button on a cause that '
      + 'already exists (a virtual fx cause, say), tick button in that cause\'s header instead.',
    fields: {
      displayName: f.string({ default: '', help: 'The button\'s text; empty = the cause\'s name.' }),
      group: f.string({ default: '', help: 'The heading the button is grouped under on the Control page.' }),
      emitCause: optCause({ help: EMIT_CAUSE_HELP }),
    },
    emits: (name, v) => [v.emitCause || name],
  },
  // Logic functions over other causes (src/causes/logic-function.js; decisions.md 2026-11-18).
  // (showWhen: the editor shows a field only for those functions.)
  logic_function: {
    help: 'A logic function watches other causes (its conditions) and fires when they combine as its function says — '
      + 'e.g. "the door opened AND the PIR saw someone within 10 s", or "someone has been moving, and now it has been quiet for a minute".',
    fields: {
      function: f.enum(['and', 'or', 'xor', 'nand', 'nor', 'sequence', 'retrigger'], { required: true,
        help: 'and: every condition met. or: any one. xor: exactly one. nand: not every one. nor: none. (xor / nand / nor '
          + 'are decided when the window closes.) sequence: the conditions happened in the listed order within windowSec. '
          + 'retrigger: the first one starts it (emitOnStart), each one keeps it going holdSec more, and holdSec of quiet '
          + 'ends it (emitOnExpire) — room occupancy from a PIR.' }),
      windowSec: f.number({ default: 0, min: 0, showWhen: { function: WINDOWED },
        help: 'The seconds the conditions must be met within. and / or: 0 = no time limit.' }),
      holdSec: f.number({ min: 0.1, showWhen: { function: ['retrigger'] },
        help: 'retrigger: seconds of quiet after the last watched cause before it ends.' }),
      emitOnMatch: optCause({ showWhen: { function: WINDOWED }, help: 'Fired when the function is met.' }),
      emitOnNoMatch: optCause({ showWhen: { function: WINDOWED }, help: 'Fired when a window closes without the function being met.' }),
      emitOnStart: optCause({ showWhen: { function: ['retrigger'] }, help: 'retrigger: fired at the first watched cause.' }),
      emitOnExpire: optCause({ showWhen: { function: ['retrigger'] }, help: 'retrigger: fired when it has been quiet for holdSec.' }),
      resetOnEmit: f.bool({ default: true, showWhen: { function: WINDOWED },
        help: 'After it fires: forget what it has seen and watch afresh. Off: it fires once, then switches itself off.' }),
    },
    groups: { condition: { min: 1, help: 'One row per cause watched. count: how many times it must happen; negate: it must NOT happen (fewer than count times).', fields: {
      cause: causeRef({ required: true, nonEmpty: true, existing: true, help: 'A cause to watch.' }),
      count: f.int({ default: 1, min: 1, help: 'How many times it must happen (within the window) to count as met.' }),
      negate: f.bool({ default: false, help: 'Met when it does NOT happen (fewer than count times).' }),
    } } },
    emits: (_n, v) => [v.emitOnMatch, v.emitOnNoMatch, v.emitOnStart, v.emitOnExpire].filter(Boolean),
    watches: (v) => v.condition.map((c) => c.cause),
    check: (v) => {
      const out = [];
      if (v.function === 'retrigger') {
        if (!(v.holdSec > 0)) out.push('function = retrigger needs holdSec');
        if (!v.emitOnStart && !v.emitOnExpire) out.push('function = retrigger needs emitOnStart and/or emitOnExpire');
        return out;
      }
      if (!v.emitOnMatch && !v.emitOnNoMatch) out.push(`function = ${v.function} needs emitOnMatch and/or emitOnNoMatch`);
      if (['xor', 'nand', 'nor', 'sequence'].includes(v.function) && !(v.windowSec > 0)) out.push(`function = ${v.function} needs windowSec > 0 (it is decided over a window)`);
      if (v.function === 'sequence' && v.condition.some((c) => c.negate)) out.push('function = sequence: negate does not apply');
      if (v.emitOnStart || v.emitOnExpire) out.push('emitOnStart / emitOnExpire are for function = retrigger');
      return out;
    },
  },
};

// ---------------------------------------------------------------- rules over inputs (engine v2)
// input = "<plugin>.<name>" from plugins.ini; the loader checks it exists and has the right kind.

const inputRef = (o = {}) => f.string({ required: true, nonEmpty: true, ref: 'input', ...o });
const emitsOf = (...xs) => xs.flat(Infinity).filter(Boolean);

// logic and value rules: lines (`line.N.*`, decisions.md 2026-11-24) — each line one trigger and one emit.
//   line.N.when  logic: rises | falls (a change) | high | low (a level) | another logic test (retrigger,
//                count, pulse, plugins'); value: a value test (above, below, inside, outside, equals,
//                crossing, rate, change, stale, plugins')
//   line.N.on    for a test other than rises / falls / high / low: while (default — the level) | enter | leave
//   line.N.for   seconds the new state must hold first (a level line: also from start-up)
//   line.N.emit  the cause;  line.N.repeatSec  a level line: again every N s while it holds
// A level line fires once the state has held `for` seconds — after start-up too — and again when its cause
// (or its section) is activated while the state still holds. An edge test (count, pulse, change, crossing)
// fires when it happens. The tests and their fields come from the registry (src/causes/ruleTests.js).
export const LOGIC_ALIASES = {
  rises: { test: 'active', on: 'enter' }, falls: { test: 'inactive', on: 'enter' },
  high: { test: 'active', on: 'while' }, low: { test: 'inactive', on: 'while' },
};
/** A line's test and trigger: { test, on } (on: while | enter | leave | edge). */
export function lineTrigger(rule, l) {
  const alias = rule === 'logic' ? LOGIC_ALIASES[l.when] : null;
  const test = alias ? alias.test : l.when;
  const t = ruleTest(rule, test);
  if (t && (t.edge || t.edgeFilter)) return { test, on: 'edge' };
  return { test, on: alias ? alias.on : (l.on ?? 'while') };
}
const whenNames = (rule) => (rule === 'logic'
  ? [...Object.keys(LOGIC_ALIASES), ...ruleTestNames('logic').filter((n) => n !== 'active' && n !== 'inactive')]
  : ruleTestNames(rule));
function checkLines(rule, lines) {
  return lines.flatMap((l, i) => {
    const { test, on } = lineTrigger(rule, l);
    const t = ruleTest(rule, test);
    if (!t) return [];
    const out = [];
    for (const k of t.needs ?? []) if (l[k] === undefined || l[k] === '') out.push(`line.${i}: when = ${l.when} needs ${k}`);
    for (const m of t.check?.(l) ?? []) out.push(`line.${i}: ${m}`);
    if (l.on !== undefined && (LOGIC_ALIASES[l.when] && rule === 'logic')) out.push(`line.${i}: when = ${l.when} already says when it fires — leave out on`);
    if (l.on !== undefined && on === 'edge') out.push(`line.${i}: when = ${l.when} fires when it happens — on does not apply`);
    if (l.repeatSec > 0 && on !== 'while') out.push(`line.${i}: repeatSec only applies to a level line (high, low, or on = while)`);
    return out;
  });
}
/** The help for a line's own keys (the test's keys come with the test: ruleTests.js fieldHelp). */
export const LINE_HELP = {
  when: 'The test this line makes on the input (its Help explains each one).',
  on: 'For a test with an in / out state: while = fires once the state has held for `for` seconds (and again with '
    + 'repeatSec); enter = when it goes in; leave = when it comes out.',
  for: 'Seconds the new state must hold before the line fires (rides out a flicker). 0 = at once.',
  emit: 'The cause name this line fires. It is a new name you choose; pick the effect lists it starts under "starts" beside it. '
    + 'In an event cause, lines with the same cause name must all pass for it to fire (AND).',
  repeatSec: 'A level line (high, low, on = while): fire again every this many seconds while the state holds. 0 = once.',
  field: 'Which part of the event the test looks at (the input lists its parts: e.g. an email has subject, from, body …).',
  test: 'The test this row makes on the event\'s field.',
};
const lineGroup = (rule) => ({
  min: 1,
  get fields() {
    return {
      when: f.enum(whenNames(rule), { required: true, help: LINE_HELP.when }),
      on: f.enum(['while', 'enter', 'leave'], { help: LINE_HELP.on }),
      for: f.number({ default: 0, min: 0, help: LINE_HELP.for }),
      emit: causeRef({ required: true, nonEmpty: true, help: LINE_HELP.emit }),
      repeatSec: f.number({ default: 0, min: 0, help: LINE_HELP.repeatSec }),
      ...ruleTestFields(rule),
    };
  },
});
const RULE_RETIRED = { rule: 'rule.N.* (emitOnEnter / emitOnLeave / emitWhileIn) is replaced by line.N.* — one when / for / emit per line (decisions.md 2026-11-24). Convert the config folder with: node scripts/migrate-config.mjs <config folder>' };

// logic: a 0/1 input (a GPIO pin; its activeState already made "active" = 1 = high).
const INPUT_HELP = 'The input it watches: one a plugin provides (a GPIO pin, a temperature probe, syslog, a file …).';
CAUSE_TYPES.logic = {
  help: 'A logic cause watches an on / off input — a GPIO pin from a PIR, a switch, a light sensor. Each line is one '
    + 'test (rises, falls, high, low, or a plugin\'s) and the cause name it fires.',
  fields: { input: inputRef({ help: INPUT_HELP }) },
  groups: { line: lineGroup('logic') },
  retiredGroups: RULE_RETIRED,
  emits: (_n, v) => emitsOf(v.line.map((l) => l.emit)),
  check: (v) => checkLines('logic', v.line),
};

// value: a number. transform (expression of x) → smoothing → each line. Hysteresis widens the way out.
CAUSE_TYPES.value = {
  help: 'A value cause watches a number — a temperature, a level. The reading can be converted (transform) and '
    + 'smoothed first; then each line tests it (above, below, inside, crossing …) and fires its cause.',
  fields: {
    input: inputRef({ help: INPUT_HELP }),
    transform: f.string({ default: '', // expression of x, e.g. x * 1.8 + 32
      help: 'Convert the reading first: an expression of x, e.g. x * 1.8 + 32 (°C to °F). Empty = as read.' }),
    smooth: f.enum(['none', 'mean', 'median'], { default: 'none',
      help: 'Smooth the readings over the last smoothN: mean = the average; median = the middle one (ignores a single wild reading).' }),
    smoothN: f.int({ default: 5, min: 2, max: 100, help: 'How many readings smooth uses.' }),
  },
  groups: { line: lineGroup('value') },
  retiredGroups: RULE_RETIRED,
  emits: (_n, v) => emitsOf(v.line.map((l) => l.emit)),
  check: (v) => checkLines('value', v.line),
};

// event: things that happen (a syslog line, a file's new value, an email, the phone's state) —
// their fields are text. Each line.N tests one field (when) and names a cause (emit); lines that name
// the same cause must all pass for it to fire (AND), lines with different causes fire on their own
// (decisions.md 2026-12-04; the where.N filter rows went, config version 7).
// A row tests one field (default value) with one string
// test from the registry: equals / contains / startsWith / endsWith (text, ignoreCase), pattern /
// notPattern (regex; (?i) for any case), range (the field as a number: min and/or max — an event
// without the field passes), and plugins' own (decisions.md 2026-11-18).
// emitOnChange: every event. emitOnStale / emitOnFresh: the input stopped /
// restarted answering (the plugin decides, e.g. [plugin.file] watch.x.staleSec).
// field: one of the input's declared fields (an input lists them, e.g. email.mail: subject, from, …)
const checkEventRows = (group, rows, key = 'test') => rows.flatMap((r, i) => {
  const t = ruleTest('event', r[key]);
  if (!t) return [];
  return [
    ...(t.needs ?? []).filter((k) => r[k] === undefined || r[k] === '').map((k) => `${group}.${i}: ${key} = ${r[key]} needs ${k}`),
    ...(t.check?.(r) ?? []).map((m) => `${group}.${i}: ${m}`),
  ];
});
CAUSE_TYPES.event = {
  help: 'An event cause watches things that arrive as text — a syslog line, a new email, a file\'s new contents, the '
    + 'phone\'s state. Each line tests one field of the event and names a cause. Lines that name the same cause must '
    + 'all pass for it to fire (AND): from is me AND the subject contains x. Lines naming different causes fire on their own.',
  fields: {
    input: inputRef({ help: INPUT_HELP }),
    emitOnChange: optCause({ help: 'Fired for every event that arrives (empty = none). To fire only for some, use lines instead.' }),
    emitOnStale: optCause({ help: 'Fired when the input stops answering (e.g. a watched file is not updated for its staleSec).' }),
    emitOnFresh: optCause({ help: 'Fired when the input answers again after being stale.' }),
  },
  groups: {
    line: { min: 0, get fields() {
      return { field: f.string({ default: 'value', ref: 'eventField', help: LINE_HELP.field }),
        when: f.enum(ruleTestNames('event'), { required: true, help: LINE_HELP.when }),
        ...ruleTestFields('event'), emit: causeRef({ required: true, nonEmpty: true, help: LINE_HELP.emit }) };
    } },
  },
  retiredGroups: { rule: 'rule.N.* (test / emitCause) is replaced by line.N.* (when / emit), as in logic and value causes (decisions.md 2026-11-24). Convert the config folder with: node scripts/migrate-config.mjs <config folder>',
    where: 'where.N.* filter rows are now lines: lines that fire the same cause must all pass (decisions.md 2026-12-04). Convert the config folder with: node scripts/migrate-config.mjs <config folder>' },
  emits: (_n, v) => emitsOf(v.emitOnChange, v.emitOnStale, v.emitOnFresh, v.line.map((x) => x.emit)),
  check: (v) => [
    ...checkEventRows('line', v.line, 'when'),
    ...(emitsOf(v.emitOnChange, v.emitOnStale, v.emitOnFresh).length || v.line.length ? [] : ['an event cause needs line.N, emitOnChange or emitOnStale']),
  ],
};

/**
 * Causes the engine fires itself (setup-notes §12 lifecycle causes; decisions.md 2026-12-04): map them like
 * any other. Listed on the Diagnostic (System) page and the Config page's Engine tab.
 */
export const ENGINE_EVENTS = [
  { name: 'sys.startup', help: 'The engine has started: every plugin is up. Map it to a start-up show.' },
  { name: 'sys.shutdown', help: 'The engine is stopping (a restart, an update, a clean shutdown — never a power cut). '
    + 'Everything stops straight after, so a show mapped here is cut off: for a goodbye show, end it with ENGINE_RESTART instead.' },
  { name: 'sys.clock.synced', help: 'The clock is right (set from the internet): once per engine start. Time masks and cron causes wait for it.' },
  { name: 'sys.network.lost', help: 'The network went down: the router stopped answering (two checks in a row). Also at start-up if there is no network.' },
  { name: 'sys.network.back', help: 'The network is back (the router answers again).' },
  { name: 'sys.power.low', help: 'The Pi reports under-voltage: the power supply sags (a weak supply, a long thin cable). Also at start-up if it already does.' },
  { name: 'sys.power.ok', help: 'The supply voltage is good again.' },
  { name: 'sip.registered', help: 'A phone registered with the box (or a trunk with its provider).' },
  { name: 'sip.unregistered', help: 'A phone\'s registration ended or expired (or a trunk lost its registration).' },
];
export const BUILTIN_CAUSES = ENGINE_EVENTS.map((e) => e.name);

/** Channel names no plugin may use: logic is the engine's conduit; self = this sub-effect. */
export const RESERVED_CHANNELS = ['logic', 'meta', 'self', 'caller'];
/** channel = caller: the phone whose call started the effect list (decisions.md 2026-12-05). */
export const CALLER_CHANNEL = 'caller';
/** Retired channel names → hint (decisions.md 2026-11-15). */
export const RETIRED_CHANNELS = {
  meta: 'renamed (decisions.md 2026-11-17): use channel = logic, or the conduit whose commands the script uses (sip, email, file, syslog, …)',
  audio1: 'use channel = audio (one pooled sound channel)', audio2: 'use channel = audio (one pooled sound channel)' };

export { NAME_PATTERN };
