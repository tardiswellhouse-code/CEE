// Script and terminate-line parser (spec §7, §15), compiling every expression with expr.js.
//
// parseScript(text, channelKind) → { steps, errors, refs, takesTime }
// parseTerminate(text)           → { terminate, errors, refs }
//
// channelKind: 'pwm' | 'onoff' | 'motor' | 'audio' | 'logic' | a conduit kind | null (unknown: no
// per-channel step check). Errors are collected per step: { step, text, column?, message }.
// Name references are returned in `refs` so the loader can check them against the config.

import { compileExpr, ExprError } from './expr.js';
import { checkPlaceholders } from '../plugins/placeholders.js';

export const CHANNEL_KINDS = ['pwm', 'onoff', 'motor', 'audio', 'logic'];

// Which step kinds each channel kind accepts (spec §7.5–7.9). Plugins add steps with registerStep()
// (docs/plugin-architecture.md §5): e.g. SEND_EMAIL (smtp plugin, any channel) and the SIP steps
// (sip plugin, meta only).
const INLINE_META = ['emit', 'cue', 'cancelEffect', 'cancelChannel', 'setVar', 'activateCause', 'deactivateCause', 'wait', 'if', 'elseIf', 'else', 'endIf'];
const ALLOWED = {
  pwm: ['equation', ...INLINE_META],
  onoff: ['equation', ...INLINE_META],
  motor: ['equation', 'motorDir', 'motorStop', ...INLINE_META],
  audio: ['play', ...INLINE_META],
  logic: [...INLINE_META, 'engineRestart'], // the engine's conduit: logic only (was 'meta')
};

/** Steps that complete in the same tick (a LOOP over only these would spin). */
const INSTANT = new Set(['emit', 'cue', 'cancelEffect', 'cancelChannel', 'setVar', 'activateCause',
  'deactivateCause', 'motorDir', 'motorStop', 'if', 'elseIf', 'else', 'endIf', 'engineRestart']);

const KEYWORDS = {
  PLAY: 'play', WAIT: 'wait', RIGHT: 'motorDir', LEFT: 'motorDir', STOP: 'motorStop',
  EMIT: 'emit', CUE: 'cue', CANCEL_EFFECT: 'cancelEffect', CANCEL_CHANNEL: 'cancelChannel', SET_VAR: 'setVar',
  ACTIVATE_CAUSE: 'activateCause', DEACTIVATE_CAUSE: 'deactivateCause', ENGINE_RESTART: 'engineRestart',
};

/** Plugin steps: kind → { keyword(s), parse, label? }. */
const PLUGIN_STEPS = new Map();
/** Plugin steps allowed on every channel kind (inline meta, like SEND_EMAIL). */
const EVERYWHERE = new Set();

/**
 * Add a script step (plugins). def = { kind, keyword | keywords, channelKinds: ['logic'] | ['<conduit>'] | '*',
 * instant?, modifier?, parse(text, helpers) → step fields }. parse throws helpers.StepError(msg,
 * column) for a bad step; it gets { StepError, arg1, NUM, NAME, refs, word } (refs.causes /
 * refs.causeSections etc. to have names checked by the loader).
 */
export function registerStep(def) {
  if (!def?.kind || typeof def.parse !== 'function') throw new Error('registerStep needs { kind, parse }');
  const words = [].concat(def.keywords ?? def.keyword);
  // The same step again (a config reload, the editor's Check): keep it, take the new parse.
  const prev = PLUGIN_STEPS.get(def.kind);
  if (prev && prev.words.join() === words.join()) {
    PLUGIN_STEPS.set(def.kind, { ...prev, parse: def.parse });
    return;
  }
  if (PLUGIN_STEPS.has(def.kind) || Object.values(KEYWORDS).includes(def.kind)) throw new Error(`step kind '${def.kind}' already exists`);
  for (const w of words) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(w)) throw new Error(`step keyword '${w}' must be UPPER_CASE`);
    if (KEYWORDS[w]) throw new Error(`step keyword '${w}' is already taken`);
  }
  for (const w of words) KEYWORDS[w] = def.kind;
  if (def.channelKinds === '*') EVERYWHERE.add(def.kind);
  else for (const ck of def.channelKinds ?? ['logic']) (ALLOWED[ck] ??= []).push(def.kind);
  if (def.instant) INSTANT.add(def.kind);
  PLUGIN_STEPS.set(def.kind, { ...def, words });
}

/**
 * A channel kind or conduit a plugin adds (its own steps register with channelKinds: [kind]).
 * Every kind also accepts the common logic steps; `extra` = core steps it accepts too (sip: PLAY).
 */
export function registerChannelKindSteps(kind, { equations = false, extra = [] } = {}) {
  const want = [...(equations ? ['equation'] : []), ...extra, ...INLINE_META];
  ALLOWED[kind] = [...new Set([...(ALLOWED[kind] ?? []), ...want])];
}

export const isPluginStep = (kind) => PLUGIN_STEPS.has(kind);

// ------------------------------------------------------------------ help (the editor's script helper)
// syntax: {arg} = a value to fill in; [ … ] = optional (kept when its {args} are filled in).
// args: name → hint. Names the editor offers lists for: cause, effectList, channel, section, sound.
const CORE_HELP = [
  { kind: 'equation', keyword: '(equation)', syntax: '{expression} FOR {seconds}',
    description: 'Drive the channel with an expression of t (seconds into this step); 0 = off, 1 = full. FOR a:b runs t from a to b (backwards when a > b); UNTIL <condition> instead of FOR runs until it is true.',
    args: { expression: 'e.g. t/2  or  0.5+0.5*Math.sin(t*6)', seconds: 'seconds, or a t-range a:b' } },
  { kind: 'equation', keyword: 'LEVEL', syntax: 'LEVEL {value} [FOR {seconds}]',
    description: 'Set the channel to a level: 0 = off, 1 = full (a light\'s brightness, a relay on / off, a motor\'s speed). Without FOR (or UNTIL <condition>) it stays there until the sub-effect ends.',
    args: { value: 'e.g. 1  or  0.5  (0–1)', seconds: 'seconds' } },
  { kind: 'play', keyword: 'PLAY', syntax: 'PLAY {sound} [gain={dB}] [t={from}:{to}]',
    description: 'Play a WAV file (a directory: one picked at random), or speak text: PLAY "Hello, it is {sys.time.hour} o\'clock" [voice=<name>] (text to speech, [plugin.tts]; {input.<plugin>.<name>} reads a live value). On a phone channel it plays into the call. Add "loop" at the end of a file PLAY to repeat gaplessly until stopped. In text, write \\; for a semicolon and \\# for a hash.',
    args: { sound: 'a .wav file or a directory', dB: 'negative dB, e.g. -6', from: 'seconds into the file', to: 'seconds' } },
  { kind: 'motorDir', keyword: 'RIGHT', syntax: 'RIGHT', description: 'Motor direction: right (the speed comes from an equation step).', args: {} },
  { kind: 'motorDir', keyword: 'LEFT', syntax: 'LEFT', description: 'Motor direction: left.', args: {} },
  { kind: 'motorStop', keyword: 'STOP', syntax: 'STOP', description: 'Stop the motor.', args: {} },
  { kind: 'if', keyword: 'IF', syntax: 'IF {condition}', description: 'Run the steps up to the next ELSE IF / ELSE / END IF only if the condition is true (checked when the script gets here — again on every LOOP). Close the block with END IF.', args: { condition: 'an expression, e.g. in.gpio.lightSensor  or  sys.var.mode == 2' } },
  { kind: 'elseIf', keyword: 'ELSE IF', syntax: 'ELSE IF {condition}', description: 'Inside an IF: the next condition to try when the ones above were false.', args: { condition: 'an expression' } },
  { kind: 'else', keyword: 'ELSE', syntax: 'ELSE', description: 'Inside an IF: the steps to run when no condition above was true.', args: {} },
  { kind: 'endIf', keyword: 'END IF', syntax: 'END IF', description: 'Ends an IF block.', args: {} },
  { kind: 'wait', keyword: 'WAIT FOR', syntax: 'WAIT FOR {seconds}', description: 'Pause this script. The seconds may be an expression, worked out when the step starts: WAIT FOR 5 + 15*Math.random().', args: { seconds: 'seconds' } },
  { kind: 'wait', keyword: 'WAIT UNTIL', syntax: 'WAIT UNTIL {condition}', description: 'Pause until the condition is true (e.g. rm.channel.audio.idle, sys.var.x == 1).', args: { condition: 'an expression' } },
  { kind: 'cue', keyword: 'CUE', syntax: 'CUE {name}', description: 'Signal the other sub-effects of this effect list, then carry on at once. It stays inside this run of the list and never goes through the cause engine.', args: { name: 'a name you choose, e.g. ringing' } },
  { kind: 'wait', keyword: 'WAIT CUE', syntax: 'WAIT CUE {name}', description: 'Pause until another sub-effect of this list sends that cue (at once if it already has). Each WAIT CUE uses one sending, so a loop follows a loop beat for beat. If nothing can send it any more, this sub-effect ends. Also: <equation> UNTIL CUE <name>, and terminate = UNTIL CUE <name>.', args: { name: 'the cue' } },
  { kind: 'emit', keyword: 'EMIT', syntax: 'EMIT {cause} [AFTER {seconds}]', description: 'Fire a cause (as if it happened). AFTER: later; the script carries on at once.', args: { cause: 'cause name', seconds: 'delay' } },
  { kind: 'setVar', keyword: 'SET_VAR', syntax: 'SET_VAR {name} = {expression}', description: 'Set a global variable, readable as sys.var.<name> in expressions and {sys.var.<name>} in text.', args: { name: 'variable name', expression: 'e.g. sys.var.n + 1' } },
  { kind: 'cancelEffect', keyword: 'CANCEL_EFFECT', syntax: 'CANCEL_EFFECT {effectList} [IMMEDIATE]', description: 'Stop an effect list (with its RELEASE fades; IMMEDIATE skips them — type it after the name).', args: { effectList: 'effect list' } },
  { kind: 'cancelChannel', keyword: 'CANCEL_CHANNEL', syntax: 'CANCEL_CHANNEL {channel}', description: 'Stop whatever holds a channel.', args: { channel: 'channel' } },
  { kind: 'activateCause', keyword: 'ACTIVATE_CAUSE', syntax: 'ACTIVATE_CAUSE {cause}', description: 'Switch a cause back on: one cause by name, or a whole [cause.*] section. A level line (high, low, while) that emits it fires again if its state still holds. An AND-gate section also restarts its counting.', args: { cause: 'a cause, or a cause section' } },
  { kind: 'engineRestart', keyword: 'ENGINE_RESTART', syntax: 'ENGINE_RESTART', description: 'Restart the engine (decisions.md 2026-12-04): everything stops, sys.shutdown fires, the lights go to their safe level, and the service starts again (sys.startup). Put it last, after a goodbye show. Only on channel logic; only when the engine runs as a service.', args: {} },
  { kind: 'deactivateCause', keyword: 'DEACTIVATE_CAUSE', syntax: 'DEACTIVATE_CAUSE {cause} [UNTIL CAUSE {until}]', description: 'Stop a cause from firing: one cause by name (every line that emits it; the rest keep watching), or a whole [cause.*] section. UNTIL CAUSE: back on by itself when that cause happens.', args: { cause: 'a cause, or a cause section', until: 'the cause that switches it back on' } },
];

/**
 * Every command for the script helper: [{ keyword, syntax, description, args, kinds }], kinds =
 * the channel / conduit kinds it is allowed on ('*' = all). Plugin steps bring their own `help`.
 */
export function stepCatalog() {
  const kindsOf = (k) => (EVERYWHERE.has(k) ? '*' : Object.keys(ALLOWED).filter((ck) => ALLOWED[ck].includes(k)));
  const out = CORE_HELP.map((h) => ({ ...h, kinds: kindsOf(h.kind) }));
  for (const def of PLUGIN_STEPS.values()) {
    const h = def.help ?? { syntax: def.words[0], description: '', args: {} };
    out.push({ kind: def.kind, keyword: def.words[0], syntax: h.syntax, description: h.description ?? '', args: h.args ?? {}, kinds: kindsOf(def.kind) });
  }
  return out;
}

const NUM = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)';
const NAME = '[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z0-9_]+)*';
const CHANNEL_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

class StepError extends Error {
  constructor(message, column) {
    super(message);
    this.column = column;
  }
}

function newRefs() {
  return {
    ivrs: [], voices: [], inputs: [], trunks: [], contacts: [], channels: [], effectLists: [], causes: [], causeTargets: [], varsRead: [], varsSet: [], time: new Set(),
    envelopes: [], audioSelf: false, cuesSent: [], cuesWaited: [],
  };
}

/** Merge an expression's refs into a script's refs; columns made relative to the step. */
function addExprRefs(refs, expr, offset) {
  for (const c of expr.refs.channels) refs.channels.push({ name: c.name, column: offset + c.column - 1 });
  for (const l of expr.refs.effectLists) refs.effectLists.push({ name: l.name, column: offset + l.column - 1 });
  for (const v of expr.refs.vars) refs.varsRead.push({ name: v.name, column: offset + v.column - 1 });
  for (const t of expr.refs.time) refs.time.add(t);
  for (const i of expr.refs.inputs) refs.inputs.push({ name: i.name, column: offset + i.column - 1 });
  for (const e of expr.refs.envelopes) refs.envelopes.push({ file: e.file, column: offset + e.column - 1 });
}

function compileAt(src, offset, opts) {
  try {
    return compileExpr(src, opts);
  } catch (err) {
    if (err instanceof ExprError) throw new StepError(err.reason, err.column ? offset + err.column - 1 : offset);
    throw err;
  }
}

/**
 * Split on ';' keeping each step's 1-based column in the script. Empty steps are dropped.
 * `\;` is a literal semicolon inside a step (e.g. in an email body or a file name); it is
 * unescaped here. Expressions still reject ';'.
 */
function splitSteps(text) {
  const out = [];
  let start = 0;
  for (let i = 0; i <= text.length; i++) {
    if (text[i] === '\\' && text[i + 1] === ';') {
      i++; // escaped: not a separator
      continue;
    }
    if (i === text.length || text[i] === ';') {
      const raw = text.slice(start, i);
      const lead = raw.length - raw.trimStart().length;
      const t = raw.trim().replace(/\\;/g, ';');
      if (t) out.push({ text: t, column: start + lead + 1 });
      start = i + 1;
    }
  }
  return out;
}

/** Find a top-level keyword (outside parentheses and quotes) as a whole word. */
function findKeyword(text, words) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && (i === 0 || /\s/.test(text[i - 1]))) {
      for (const w of words) {
        if (text.slice(i, i + w.length).toUpperCase() === w && (i + w.length === text.length || /\s/.test(text[i + w.length]))) {
          return { index: i, word: w };
        }
      }
    }
  }
  return null;
}

/**
 * Parse an UNTIL condition (step or terminate): channel.<ch> / effectList.<list> shorthand,
 * otherwise an expression. `offset` = column of `text` within the step.
 */
function parseUntil(text, offset, refs, { allowSelf = false, allowCause = false } = {}) {
  const t = text.trim();
  if (!t) throw new StepError('UNTIL needs a condition', offset);
  // UNTIL CANCELLED (terminate only): when the script ends the sub-effect holds its last value
  // until the effect list is cancelled (CANCEL_EFFECT, a /control Stop, preemption) — e.g. a light
  // that stays on (decisions.md 2026-11-19).
  if (/^cancell?ed$/i.test(t)) {
    if (!allowSelf) throw new StepError('UNTIL CANCELLED is only valid in a terminate line', offset);
    return { type: 'cancelled' };
  }
  const cue = new RegExp(`^CUE\\s+(${NAME})$`, 'i').exec(t);
  if (cue) {
    refs.cuesWaited.push({ name: cue[1], column: offset });
    return { type: 'cue', name: cue[1] };
  }
  if (/^CUE\b/i.test(t)) throw new StepError('expected CUE <name>', offset);
  // UNTIL CAUSE <name> (terminate lines): the sub-effect ends when that cause happens — the list
  // declares its own end instead of another list cancelling it (decisions.md 2026-11-24).
  const cause = new RegExp(`^CAUSE\\s+(${NAME})$`, 'i').exec(t);
  if (cause) {
    if (!allowCause) throw new StepError('UNTIL CAUSE is only valid in a terminate line', offset);
    refs.causes.push({ name: cause[1], column: offset + t.length - cause[1].length });
    return { type: 'cause', name: cause[1] };
  }
  if (/^CAUSE\b/i.test(t)) throw new StepError('expected CAUSE <name>', offset);
  if (/^audio\.self$/i.test(t)) {
    refs.audioSelf = true; // the loader checks the list has an audio sub-effect
    return { type: 'audioSelf' };
  }
  let m = /^channel\.(.+)$/i.exec(t);
  if (m) {
    if (m[1].toLowerCase() === 'self') {
      if (!allowSelf) throw new StepError('channel.self is only valid in a terminate line', offset);
      return { type: 'self' };
    }
    if (!CHANNEL_NAME.test(m[1])) throw new StepError(`invalid channel name '${m[1]}'`, offset);
    refs.channels.push({ name: m[1], column: offset, until: true });
    return { type: 'channel', name: m[1] };
  }
  m = new RegExp(`^effectList\\.(${NAME})$`, 'i').exec(t);
  if (m) {
    refs.effectLists.push({ name: m[1], column: offset });
    return { type: 'effectList', name: m[1] };
  }
  const expr = compileAt(t, offset, {});
  addExprRefs(refs, expr, offset);
  return { type: 'expr', expr };
}

/** Parse "FOR n" / "FOR a:b" / "UNTIL cond"; `text` starts with the keyword. */
function parseCompletion(text, offset, refs, { allowRange }) {
  const m = /^(FOR|UNTIL)\s*(.*)$/is.exec(text);
  const arg = m[2];
  const argOffset = offset + text.length - arg.length;
  if (m[1].toUpperCase() === 'UNTIL') return { type: 'until', until: parseUntil(arg, argOffset, refs) };
  const range = new RegExp(`^(${NUM})\\s*:\\s*(${NUM})$`).exec(arg.trim());
  if (range) {
    if (!allowRange) throw new StepError('a t-range (FOR a:b) only applies to equation steps', argOffset);
    const from = Number(range[1]);
    const to = Number(range[2]);
    if (from === to) throw new StepError('FOR a:b needs two different values', argOffset);
    return { type: 'range', from, to, seconds: Math.abs(to - from) };
  }
  if (!new RegExp(`^${NUM}$`).test(arg.trim())) {
    throw new StepError(`FOR needs a number of seconds${allowRange ? ' or a t-range a:b' : ''}, got '${arg.trim()}'`, argOffset);
  }
  const seconds = Number(arg.trim());
  if (!(seconds > 0)) throw new StepError('FOR needs a positive number of seconds', argOffset);
  return { type: 'for', seconds };
}

const arg1 = (text, kw) => text.slice(kw.length).trim();

function parseStep(text, refs) {
  const word = (/^[A-Za-z_]+/.exec(text)?.[0] ?? '').toUpperCase();
  // IF <condition> ; … ; ELSE IF <condition> ; … ; ELSE ; … ; END IF (decisions.md 2026-11-24): each is a
  // step; the branches are linked after the whole script is parsed (linkBranches).
  if (word === 'IF' || word === 'ELSE' || word === 'END') {
    const head = /^(IF|ELSE\s+IF|ELSE|END\s+IF)\b\s*(.*?)(?:\s+THEN)?\s*$/is.exec(text);
    const kw = head?.[1].toUpperCase().replace(/\s+/g, ' ');
    if (kw === 'ELSE' || kw === 'END IF') {
      if (head[2]) throw new StepError(`${kw} takes nothing after it (a new step goes after a ;)`, kw.length + 2);
      return { kind: kw === 'ELSE' ? 'else' : 'endIf' };
    }
    if (kw === 'IF' || kw === 'ELSE IF') {
      if (!head[2]) throw new StepError(`${kw} needs a condition, e.g. ${kw} in.gpio.lightSensor`, kw.length + 2);
      if (/\bTHEN\b/i.test(head[2])) throw new StepError(`write ${kw} <condition> ; <steps> ; END IF — the steps go after a ;`, 1);
      const off = text.length - text.slice(head[1].length).trimStart().length + 1;
      const cond = compileAt(head[2], off, {});
      addExprRefs(refs, cond, off);
      return { kind: kw === 'IF' ? 'if' : 'elseIf', cond };
    }
    if (word === 'END') throw new StepError('expected END IF', 1);
  }
  // LEVEL <value> [FOR … | UNTIL …]: set the channel to a level (0 = off, 1 = full) — an equation step
  // with a name, so "LEVEL 1" says what a bare "1" means (decisions.md 2026-11-24).
  if (word === 'LEVEL' && (text.length === 5 || /\s/.test(text[5]))) {
    const rest = text.slice(5);
    const off = 6 + (rest.length - rest.trimStart().length);
    const body = rest.trim();
    const kw = findKeyword(body, ['FOR', 'UNTIL']);
    const exprText = kw ? body.slice(0, kw.index).trimEnd() : body;
    if (!exprText) throw new StepError('LEVEL needs a value: 0 = off, 1 = full, e.g. LEVEL 1 or LEVEL 0.5 FOR 3', 1);
    const expr = compileAt(exprText, off, { allowT: true });
    addExprRefs(refs, expr, off);
    const completion = kw ? parseCompletion(body.slice(kw.index), off + kw.index, refs, { allowRange: true }) : null;
    return { kind: 'equation', expr, completion, level: true };
  }
  const kind =KEYWORDS[word] && (text.length === word.length || /\s/.test(text[word.length])) ? KEYWORDS[word] : 'equation';
  let m;

  switch (kind) {
    case 'equation': {
      const kw = findKeyword(text, ['FOR', 'UNTIL']);
      const exprText = kw ? text.slice(0, kw.index).trimEnd() : text;
      if (!exprText) throw new StepError('missing equation before ' + kw.word, 1);
      const expr = compileAt(exprText, 1, { allowT: true });
      addExprRefs(refs, expr, 1);
      const completion = kw ? parseCompletion(text.slice(kw.index), kw.index + 1, refs, { allowRange: true }) : null;
      return { kind, expr, completion };
    }
    case 'motorDir':
      if (text.length !== word.length) throw new StepError(`${word} takes no arguments`, word.length + 2);
      return { kind, dir: word };
    case 'motorStop':
      if (text.length !== word.length) throw new StepError('STOP takes no arguments', 6);
      return { kind };
    case 'engineRestart':
      if (text.length !== word.length) throw new StepError('ENGINE_RESTART takes no arguments', word.length + 2);
      return { kind };
    case 'play': {
      // PLAY "text" [voice=<name>] [gain=<dB>]: spoken (text to speech, decisions.md 2026-11-18).
      const said = /^PLAY\s+"((?:[^"\\]|\\.)*)"(.*)$/is.exec(text);
      if (said) {
        const say = said[1].replace(/\\(.)/g, '$1');
        if (!say.trim()) throw new StepError('PLAY "…" needs some text to say', 6);
        checkPlaceholders(say, { StepError, refs }, 'PLAY');
        let voice = null;
        let gainDb = 0;
        for (const opt of said[2].trim().split(/\s+/).filter(Boolean)) {
          const v = /^voice=([A-Za-z][A-Za-z0-9_]*)$/i.exec(opt);
          const g = new RegExp(`^gain=(${NUM})(?:dB)?$`, 'i').exec(opt);
          if (v) {
            voice = v[1];
            refs.voices.push({ name: voice, column: 1 });
          } else if (g) {
            gainDb = Number(g[1]);
            if (gainDb > 0 || gainDb < -90) throw new StepError('PLAY gain=<dB> must be between -90 and 0 (it can only make a sound quieter)', 1);
          } else {
            throw new StepError(`PLAY "…": unknown option '${opt}' (voice=<name>, gain=<dB>)`, 1);
          }
        }
        return { kind, say, voice, gainDb, range: null, loop: false, path: null, isDir: false };
      }
      let rest = arg1(text, 'PLAY');
      let range = null;
      let gainDb = 0;
      let loop = false;
      // Options at the end, any order: t=a:b (segment), gain=<dB> (fixed level, <= 0) and
      // loop (repeat gaplessly in one player until stopped — decisions.md 2026-11-16).
      for (let more = true; more;) {
        more = false;
        const lp = /\s+loop$/i.exec(rest);
        if (lp) {
          loop = true;
          rest = rest.slice(0, lp.index).trim();
          more = true;
        }
        const r = new RegExp(`\\s+t=(${NUM}):(${NUM})$`, 'i').exec(rest);
        if (r) {
          range = { from: Number(r[1]), to: Number(r[2]) };
          if (range.from < 0 || range.to <= range.from) throw new StepError('PLAY t=a:b needs 0 <= a < b', 1);
          rest = rest.slice(0, r.index).trim();
          more = true;
        }
        const g = new RegExp(`\\s+gain=(${NUM})(?:dB)?$`, 'i').exec(rest);
        if (g) {
          gainDb = Number(g[1]);
          if (gainDb > 0 || gainDb < -90) {
            throw new StepError('PLAY gain=<dB> must be between -90 and 0 (it can only make a sound quieter)', 1);
          }
          rest = rest.slice(0, g.index).trim();
          more = true;
        }
      }
      if (!rest) throw new StepError('PLAY needs a .wav file or a directory ending in /', 1);
      const isDir = rest.endsWith('/');
      if (!isDir && !/\.wav$/i.test(rest)) throw new StepError(`PLAY plays .wav files or a directory ending in / (got '${rest}')`, 6);
      if (loop && isDir) throw new StepError('PLAY … loop needs a single .wav file (a directory pick would repeat one file forever)', 6);
      return { kind, path: rest, isDir, range, gainDb, loop };
    }
    case 'wait': {
      const rest = arg1(text, 'WAIT');
      const off = text.length - rest.length + 1;
      if (!rest) throw new StepError('WAIT needs FOR <seconds> or UNTIL <condition>', 1);
      if (/^CUE\b/i.test(rest)) return { kind, completion: { type: 'until', until: parseUntil(rest, off, refs) } };
      // WAIT FOR <expression>: worked out when the step starts, e.g. a random pause
      // WAIT FOR 5 + 15*Math.random() (decisions.md 2026-11-19). A number or a:b: parseCompletion.
      const forExpr = /^FOR\s+(.+)$/is.exec(rest);
      if (forExpr && !new RegExp(`^${NUM}(\\s*:\\s*${NUM})?$`).test(forExpr[1].trim())) {
        const at = off + rest.length - forExpr[1].length;
        const expr = compileAt(forExpr[1], at, {});
        addExprRefs(refs, expr, at);
        return { kind, completion: { type: 'for', secondsExpr: expr } };
      }
      if (/^(FOR|UNTIL)\b/i.test(rest)) return { kind, completion: parseCompletion(rest, off, refs, { allowRange: false }) };
      return { kind, completion: parseCompletion(`FOR ${rest}`, off - 4, refs, { allowRange: false }) };
    }
    case 'emit': {
      m = new RegExp(`^EMIT\\s+(${NAME})(?:\\s+AFTER\\s+(${NUM}))?$`, 'i').exec(text);
      if (!m) throw new StepError('expected EMIT <cause> [AFTER <seconds>]', 1);
      const afterSec = m[2] === undefined ? 0 : Number(m[2]);
      if (afterSec < 0) throw new StepError('AFTER needs a non-negative number of seconds', 1);
      refs.causes.push({ name: m[1], column: 6 });
      return { kind, cause: m[1], afterSec };
    }
    case 'cue': {
      m = new RegExp(`^CUE\\s+(${NAME})$`, 'i').exec(text);
      if (!m) throw new StepError('expected CUE <name>', 1);
      refs.cuesSent.push({ name: m[1], column: 5 });
      return { kind, name: m[1] };
    }
    case 'cancelEffect': {
      m = new RegExp(`^CANCEL_EFFECT\\s+(${NAME})(?:\\s+(IMMEDIATE))?$`, 'i').exec(text);
      if (!m) throw new StepError('expected CANCEL_EFFECT <effect list> [IMMEDIATE]', 1);
      refs.effectLists.push({ name: m[1], column: 15 });
      return { kind, name: m[1], immediate: Boolean(m[2]) };
    }
    case 'cancelChannel': {
      m = /^CANCEL_CHANNEL\s+([A-Za-z][A-Za-z0-9_]*)$/i.exec(text);
      if (!m) throw new StepError('expected CANCEL_CHANNEL <channel>', 1);
      refs.channels.push({ name: m[1], column: 16 });
      return { kind, name: m[1] };
    }
    case 'setVar': {
      m = /^SET_VAR\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/is.exec(text);
      if (!m || !m[2].trim()) throw new StepError('expected SET_VAR <name> = <expression>', 1);
      const off = text.length - m[2].length + 1;
      const expr = compileAt(m[2].trim(), off, {});
      addExprRefs(refs, expr, off);
      refs.varsSet.push({ name: m[1], column: 9 });
      return { kind, name: m[1], expr };
    }
    case 'activateCause':
    case 'deactivateCause': {
      // A cause (that one emission, wherever it comes from) or a [cause.*] section (all it emits);
      // DEACTIVATE_CAUSE … UNTIL CAUSE <c>: back on by itself when c happens (decisions.md 2026-11-24).
      m = kind === 'deactivateCause'
        ? new RegExp(`^${word}\\s+(${NAME})(?:\\s+UNTIL\\s+CAUSE\\s+(${NAME}))?$`, 'i').exec(text)
        : new RegExp(`^${word}\\s+(${NAME})$`, 'i').exec(text);
      if (!m) throw new StepError(kind === 'deactivateCause' ? `expected ${word} <cause or section> [UNTIL CAUSE <cause>]` : `expected ${word} <cause or section>`, 1);
      refs.causeTargets.push({ name: m[1], column: word.length + 2 });
      if (m[2]) refs.causes.push({ name: m[2], column: text.length - m[2].length + 1 });
      return { kind, name: m[1], ...(m[2] ? { until: m[2] } : {}) };
    }
    default: {
      const def = PLUGIN_STEPS.get(kind);
      if (!def) throw new Error(`script parser bug: ${kind}`);
      return { ...def.parse(text, { StepError, arg1, NUM, NAME, refs, word }), kind, ...(def.modifier ? { modifier: true } : {}) };
    }
  }
}


/**
 * @param {string} text  the `script` value
 * @param {string|null} channelKind
 */
export function parseScript(text, channelKind) {
  const refs = newRefs();
  const errors = [];
  const steps = [];
  const parts = splitSteps(text);
  if (parts.length === 0) errors.push({ step: 0, text: '', message: 'script has no steps' });

  parts.forEach((part, i) => {
    try {
      const step = parseStep(part.text, refs);
      if (channelKind && !(ALLOWED[channelKind] ?? []).includes(step.kind) && !EVERYWHERE.has(step.kind)) {
        const label = channelKind === 'audio' ? 'an audio' : `a ${channelKind}`;
        throw new StepError(`${stepLabel(step)} is not allowed on ${label} channel`, 1);
      }
      steps.push({ ...step, index: i, text: part.text });
    } catch (err) {
      if (!(err instanceof StepError)) throw err;
      errors.push({ step: i + 1, text: part.text, column: err.column ? part.column + err.column - 1 : undefined, message: err.message });
    }
  });

  if (!errors.length) linkBranches(steps, errors);
  // An equation without FOR/UNTIL never finishes: anything after it in its branch can never run.
  const BRANCH_END = new Set(['else', 'elseIf', 'endIf']);
  const openIdx = steps.findIndex((s, k) => s.kind === 'equation' && !s.completion && k < steps.length - 1 && !BRANCH_END.has(steps[k + 1].kind));
  if (openIdx >= 0) {
    errors.push({ step: steps[openIdx + 1].index + 1, text: steps[openIdx + 1].text,
      message: `unreachable: step ${steps[openIdx].index + 1} has no FOR/UNTIL, so it runs until the sub-effect terminates` });
  }
  return { steps, errors, refs, takesTime: steps.some((s) => !INSTANT.has(s.kind)) };
}

/**
 * IF / ELSE IF / ELSE / END IF: give each IF and ELSE IF the index of its next branch (where a false
 * condition goes), and every part of the block the index of its END IF (where a finished branch goes).
 */
function linkBranches(steps, errors) {
  const stack = [];
  const bad = (st, message) => errors.push({ step: st.index + 1, text: st.text, message });
  steps.forEach((st, k) => {
    if (st.kind === 'if') stack.push({ parts: [k], hasElse: false });
    else if (st.kind === 'elseIf' || st.kind === 'else') {
      const top = stack.at(-1);
      if (!top) return bad(st, `${st.kind === 'else' ? 'ELSE' : 'ELSE IF'} without an IF`);
      if (top.hasElse) return bad(st, `${st.kind === 'else' ? 'a second ELSE' : 'ELSE IF after ELSE'} in one IF`);
      top.parts.push(k);
      if (st.kind === 'else') top.hasElse = true;
    } else if (st.kind === 'endIf') {
      const top = stack.pop();
      if (!top) return bad(st, 'END IF without an IF');
      const parts = [...top.parts, k];
      parts.forEach((p, n) => {
        steps[p].end = k;
        if (n < parts.length - 1) steps[p].nextBranch = parts[n + 1];
      });
    }
  });
  for (const open of stack) bad(steps[open.parts[0]], 'IF without END IF');
}

function stepLabel(step) {
  const names = { equation: step.level ? 'LEVEL' : 'an equation step', motorDir: `${step.dir}`, motorStop: 'STOP', play: 'PLAY', wait: 'WAIT' };
  return names[step.kind] ?? Object.keys(KEYWORDS).find((k) => KEYWORDS[k] === step.kind);
}

/**
 * Parse a terminate line: `<condition> [| RELEASE <seconds>]`.
 * terminate = { condition, releaseSec }, condition one of:
 *   {type:'self'} {type:'channel',name} {type:'effectList',name} {type:'cue',name} {type:'expr',expr}
 *   {type:'loop', count: number|null (null = forever)} {type:'loopExpr', expr}
 *   {type:'loopFor', seconds} {type:'loopUntil', until}
 */
export function parseTerminate(text) {
  const refs = newRefs();
  const errors = [];
  let cond = text.trim();
  let releaseSec = 0;
  let off = false;

  // | OFF: when the sub-effect ends its light / relay goes off at once and its sound stops (no fade;
  // decisions.md 2026-11-19). | RELEASE N fades over N s; with neither (or RELEASE 0) a light holds its level.
  const offM = /\|\s*OFF\s*$/i.exec(cond);
  if (offM) {
    off = true;
    cond = cond.slice(0, offM.index).trim();
  }
  const rel = off ? null : /\|\s*RELEASE\s+(\S+)\s*$/i.exec(cond);
  if (rel) {
    if (!new RegExp(`^${NUM}$`).test(rel[1]) || Number(rel[1]) < 0) {
      errors.push({ message: `RELEASE needs a non-negative number of seconds, got '${rel[1]}'` });
    } else releaseSec = Number(rel[1]);
    cond = cond.slice(0, rel.index).trim();
  }
  if (/(^|[^|])\|([^|]|$)/.test(cond)) {
    errors.push({ message: "expected '<condition> | RELEASE <seconds>' or '<condition> | OFF'" });
    return { terminate: null, errors, refs };
  }

  try {
    const condition = parseCondition(cond, refs);
    return { terminate: { condition, releaseSec, ...(off ? { off } : {}) }, errors, refs };
  } catch (err) {
    if (!(err instanceof StepError)) throw err;
    errors.push({ column: err.column, message: err.message });
    return { terminate: null, errors, refs };
  }
}

function parseCondition(cond, refs) {
  let m = /^UNTIL\b\s*(.*)$/is.exec(cond);
  if (m) return parseUntil(m[1], cond.length - m[1].length + 1, refs, { allowSelf: true, allowCause: true });

  m = /^LOOP\b\s*(.*)$/is.exec(cond);
  if (!m) throw new StepError(`expected UNTIL ... or LOOP ..., got '${cond}'`, 1);
  const arg = m[1].trim();
  const off = cond.length - m[1].length + 1;
  if (arg === '') return { type: 'loop', count: null };
  if (/^\d+$/.test(arg)) {
    const n = Number(arg);
    return { type: 'loop', count: n === 0 ? null : n }; // only a literal 0 means forever
  }
  let sub = /^FOR\s+(.*)$/is.exec(arg);
  if (sub) {
    if (!new RegExp(`^${NUM}$`).test(sub[1].trim()) || !(Number(sub[1]) > 0)) {
      throw new StepError('LOOP FOR needs a positive number of seconds', off);
    }
    return { type: 'loopFor', seconds: Number(sub[1]) };
  }
  sub = /^UNTIL\s+(.*)$/is.exec(arg);
  if (sub) return { type: 'loopUntil', until: parseUntil(sub[1], off + arg.length - sub[1].length, refs, { allowCause: true }) };
  const expr = compileAt(arg, off, {});
  addExprRefs(refs, expr, off);
  return { type: 'loopExpr', expr };
}
