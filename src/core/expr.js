// Math-only expression language for equations, UNTIL/LOOP conditions, SET_VAR and cron
// probability (decisions.md 2026-11-14: replaces `new Function`; spec-review B3).
//
// A strict subset of JavaScript expression syntax, so the spec's equations work unchanged:
//   0.5*Math.exp(-0.12*t)*(Math.cos(t*2*Math.PI/Math.sqrt(1.7*1.7-0.12*0.12))+1)
//   rm.channel.audio.idle && sys.time.hour >= 7
// Nothing outside the grammar below can be expressed: no property access other than the fixed
// name paths, no assignment, no function definitions, no indexing. The source is never eval'd;
// it is compiled to a tree of closures.
//
// Grammar (JS precedence, lowest first):
//   cond   := or ('?' cond ':' cond)?
//   or     := and ('||' and)*          and := eq ('&&' eq)*
//   eq     := rel (('=='|'!='|'==='|'!==') rel)*      (all strict comparison)
//   rel    := add (('<'|'<='|'>'|'>=') add)*
//   add    := mul (('+'|'-') mul)*      mul := unary (('*'|'/'|'%') unary)*
//   unary  := ('-'|'+'|'!') unary | pow
//   pow    := primary ('**' unary)?    (right-assoc; `-2 ** 2` is an error, as in JS)
//   primary:= number | string | true | false | name-path | Math.fn(args) | env('f.wav', t) | flicker(t[, rate[, seed]]) | '(' cond ')'
//
// Names:
//   t                                    equations only (seconds; see spec §7.5)
//   x                                    value-rule transforms only (the input's reading)
//   Math.PI  Math.E                      Math.<fn>(...) for the whitelist below
//   sys.time.hour|hour12|minute|second|dayOfWeek|year|month|day
//   sys.var.<name>
//   rm.channel.<channel>.idle|priority|queueDepth
//   rm.effectList.<list>.state|active    (list names may contain dots)
//   sip.registered|calling|ringing|inCall|incoming   the phone's state (false without SIP)
//   in.<plugin>.<input>  [.stale]       any plugin input's current reading (0 until the first); .stale is
//                                        true while it has no good reading (decisions.md 2026-11-19)
//
// Runtime context passed to fn(ctx):
//   { t, time: {hour, hour12, minute, second, dayOfWeek}, var(name), channel(name), effectList(name), sip(), input(id, prop) }

export class ExprError extends Error {
  constructor(message, column) {
    super(column ? `${message} (column ${column})` : message);
    this.name = 'ExprError';
    this.reason = message;
    this.column = column;
  }
}

const MATH_FUNCS = {
  abs: 1, sign: 1, floor: 1, ceil: 1, round: 1, trunc: 1, sqrt: 1, cbrt: 1, exp: 1,
  log: 1, log2: 1, log10: 1, sin: 1, cos: 1, tan: 1, asin: 1, acos: 1, atan: 1,
  sinh: 1, cosh: 1, tanh: 1, pow: 2, atan2: 2, min: -1, max: -1, hypot: -1, random: 0,
};
const MATH_CONSTS = { PI: Math.PI, E: Math.E };
const TIME_PROPS = new Set(['hour', 'hour12', 'minute', 'second', 'dayOfWeek', 'year', 'month', 'day']);

/** sys.time.* from a Date (local time). date / clock are text, for placeholders only (decisions.md 2026-12-04). */
export function timeParts(d) {
  const h = d.getHours();
  const p2 = (n) => String(n).padStart(2, '0');
  return { hour: h, hour12: h % 12 || 12, minute: d.getMinutes(), second: d.getSeconds(), dayOfWeek: d.getDay(),
    year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(),
    date: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`, clock: `${p2(h)}:${p2(d.getMinutes())}:${p2(d.getSeconds())}` };
}
const CHANNEL_PROPS = new Set(['idle', 'priority', 'queueDepth']);
const SIP_PROPS = new Set(['registered', 'calling', 'ringing', 'inCall', 'incoming']);
const EFFECTLIST_PROPS = new Set(['state', 'active']);

const OPERATORS = ['===', '!==', '**', '<=', '>=', '==', '!=', '&&', '||',
  '<', '>', '+', '-', '*', '/', '%', '!', '?', ':', '(', ')', ',', '.'];

// ------------------------------------------------------------------ tokenizer

function tokenize(src) {
  const tokens = [];
  let i = 0;
  const prevIsValue = () => {
    const p = tokens.at(-1);
    return p && (p.type === 'ident' || p.type === 'num' || p.type === 'str' || p.value === ')');
  };
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    const col = i + 1;

    // A segment after '.' in a name path may start with a digit (e.g. effect list `chime.1am`).
    const afterDot = tokens.at(-1)?.value === '.' && tokens.at(-2)?.type === 'ident';
    if (afterDot && /[A-Za-z0-9_]/.test(c)) {
      const m = /^[A-Za-z0-9_]+/.exec(src.slice(i));
      tokens.push({ type: 'ident', value: m[0], col });
      i += m[0].length;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? '') && !prevIsValue())) {
      const m = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(src.slice(i));
      tokens.push({ type: 'num', value: Number(m[0]), col });
      i += m[0].length;
      if (/[A-Za-z_]/.test(src[i] ?? '')) throw new ExprError(`unexpected '${src[i]}' after number`, i + 1);
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
      tokens.push({ type: 'ident', value: m[0], col });
      i += m[0].length;
      continue;
    }
    if (c === "'" || c === '"') {
      const end = src.indexOf(c, i + 1);
      if (end < 0) throw new ExprError('unterminated string', col);
      const value = src.slice(i + 1, end);
      if (value.includes('\\')) throw new ExprError('backslash escapes are not supported in strings', col);
      tokens.push({ type: 'str', value, col });
      i = end + 1;
      continue;
    }
    const op = OPERATORS.find((o) => src.startsWith(o, i));
    if (op) {
      tokens.push({ type: 'op', value: op, col });
      i += op.length;
      continue;
    }
    if (c === '=') throw new ExprError("assignment '=' is not allowed (use == to compare)", col);
    if (c === ';') throw new ExprError("';' cannot appear in an expression (it separates script steps)", col);
    throw new ExprError(`unexpected character '${c}'`, col);
  }
  tokens.push({ type: 'eof', value: '', col: src.length + 1 });
  return tokens;
}

// ------------------------------------------------------------------ parser

class Parser {
  constructor(src, opts) {
    this.tokens = tokenize(src);
    this.pos = 0;
    this.opts = opts;
  }
  peek() { return this.tokens[this.pos]; }
  next() { return this.tokens[this.pos++]; }
  isOp(v) { const t = this.peek(); return t.type === 'op' && t.value === v; }
  expectOp(v) {
    const t = this.next();
    if (t.type !== 'op' || t.value !== v) throw new ExprError(`expected '${v}' but found ${describe(t)}`, t.col);
    return t;
  }

  parse() {
    if (this.peek().type === 'eof') throw new ExprError('empty expression', 1);
    const node = this.cond();
    const t = this.peek();
    if (t.type !== 'eof') throw new ExprError(`unexpected ${describe(t)}`, t.col);
    return node;
  }

  cond() {
    const c = this.binary(0);
    if (!this.isOp('?')) return c;
    this.next();
    const a = this.cond();
    this.expectOp(':');
    const b = this.cond();
    return { k: 'cond', c, a, b };
  }

  binary(level) {
    const LEVELS = [['||'], ['&&'], ['==', '!=', '===', '!=='], ['<', '<=', '>', '>='], ['+', '-'], ['*', '/', '%']];
    if (level === LEVELS.length) return this.unary();
    let left = this.binary(level + 1);
    while (this.peek().type === 'op' && LEVELS[level].includes(this.peek().value)) {
      const op = this.next().value;
      const right = this.binary(level + 1);
      left = { k: 'bin', op: op === '===' ? '==' : op === '!==' ? '!=' : op, a: left, b: right };
    }
    return left;
  }

  unary() {
    const t = this.peek();
    if (t.type === 'op' && (t.value === '-' || t.value === '+' || t.value === '!')) {
      this.next();
      // The operand is a primary (or another unary), never a `**` chain, so `-2 ** 2` is caught.
      const n = this.peek();
      const nested = n.type === 'op' && (n.value === '-' || n.value === '+' || n.value === '!');
      const a = nested ? this.unary() : this.primary();
      if (this.isOp('**')) {
        throw new ExprError(`wrap the unary '${t.value}' in parentheses before '**' (as JavaScript requires)`, this.peek().col);
      }
      return { k: 'un', op: t.value, a };
    }
    return this.pow();
  }

  pow() {
    const base = this.primary();
    if (!this.isOp('**')) return base;
    this.next();
    return { k: 'bin', op: '**', a: base, b: this.unary() };
  }

  primary() {
    const t = this.next();
    if (t.type === 'num') return { k: 'lit', v: t.value };
    if (t.type === 'str') return { k: 'lit', v: t.value };
    if (t.type === 'op' && t.value === '(') {
      const e = this.cond();
      this.expectOp(')');
      return e;
    }
    if (t.type === 'ident') return this.namePath(t);
    throw new ExprError(`unexpected ${describe(t)}`, t.col);
  }

  namePath(first) {
    const segs = [first.value];
    while (this.isOp('.')) {
      this.next();
      const s = this.next();
      if (s.type !== 'ident') throw new ExprError(`expected a name after '.' but found ${describe(s)}`, s.col);
      segs.push(s.value);
    }
    const path = segs.join('.');
    const col = first.col;
    const [a, b] = segs;

    if (segs.length === 1) {
      if (a === 'env' && this.isOp('(')) return this.envCall(col);
      if (a === 'flicker' && this.isOp('(')) return this.flickerCall(col);
      if (a === 'true' || a === 'false') return { k: 'lit', v: a === 'true' };
      if (a === 't') {
        if (!this.opts.allowT) throw new ExprError(`'t' is only available in equation steps`, col);
        return { k: 't' };
      }
      if (a === 'x') {
        if (!this.opts.allowX) throw new ExprError("'x' is only available in a value rule's transform", col);
        return { k: 'x' };
      }
    }
    if (a === 'Math' && segs.length === 2) {
      // Object.hasOwn, never `in`: `in` also finds inherited members such as `constructor`.
      if (this.isOp('(')) return this.mathCall(b, col);
      if (Object.hasOwn(MATH_CONSTS, b)) return { k: 'lit', v: MATH_CONSTS[b] };
      if (Object.hasOwn(MATH_FUNCS, b)) throw new ExprError(`Math.${b} is a function: call it as Math.${b}(...)`, col);
      throw new ExprError(`unknown Math member 'Math.${b}'`, col);
    }
    if (this.isOp('(')) throw new ExprError(`'${path}' is not a function (only Math.* functions can be called)`, col);

    if (a === 'sys' && b === 'time' && segs.length === 3) {
      if (!TIME_PROPS.has(segs[2])) throw new ExprError(`unknown sys.time property '${segs[2]}' (known: ${[...TIME_PROPS].join(', ')})`, col);
      return { k: 'time', prop: segs[2] };
    }
    if (a === 'sys' && b === 'var' && segs.length === 3) return { k: 'var', name: segs[2], col };
    if (a === 'rm' && b === 'channel' && segs.length === 4) {
      if (!this.opts.allowRm) throw new ExprError('rm.* is not available here', col);
      if (!CHANNEL_PROPS.has(segs[3])) throw new ExprError(`unknown channel property '${segs[3]}' (known: ${[...CHANNEL_PROPS].join(', ')})`, col);
      return { k: 'channel', name: segs[2], prop: segs[3], col };
    }
    if (a === 'rm' && b === 'effectList' && segs.length >= 4) {
      if (!this.opts.allowRm) throw new ExprError('rm.* is not available here', col);
      const prop = segs.at(-1);
      if (!EFFECTLIST_PROPS.has(prop)) throw new ExprError(`unknown effect list property '${prop}' (known: ${[...EFFECTLIST_PROPS].join(', ')})`, col);
      return { k: 'effectList', name: segs.slice(2, -1).join('.'), prop, col };
    }
    if (a === 'in') { // in.<plugin>.<input>[.stale] — input ids always have two or more segments
      if (segs.length < 3) throw new ExprError(`'${path}' needs the input's full name, e.g. in.gpio.pir`, col);
      const stale = segs.length >= 4 && segs.at(-1) === 'stale';
      return { k: 'input', name: segs.slice(1, stale ? -1 : undefined).join('.'), prop: stale ? 'stale' : 'value', col };
    }
    if (a === 'sip' && segs.length === 2) { // any phone
      if (!SIP_PROPS.has(b)) throw new ExprError(`unknown sip property '${b}' (known: ${[...SIP_PROPS].join(', ')}; or sip.<phone>.<property>)`, col);
      return { k: 'sip', prop: b };
    }
    if (a === 'sip' && segs.length === 3) { // one phone: sip.<phone channel>.<property>
      const prop = segs[2];
      if (!SIP_PROPS.has(prop)) throw new ExprError(`unknown sip property '${prop}' (known: ${[...SIP_PROPS].join(', ')})`, col);
      return { k: 'sip', phone: b, prop, col };
    }
    throw new ExprError(`unknown name '${path}'`, col);
  }

  /** env('file.wav', t): the sound's loudness envelope (0–1) at t seconds. */
  envCall(col) {
    this.expectOp('(');
    const f = this.next();
    if (f.type !== 'str' || f.value === '') throw new ExprError("env() needs a sound file name in quotes first, e.g. env('tardis_takeoff.wav', t)", f.col);
    if (!/\.wav$/i.test(f.value)) throw new ExprError(`env() takes a .wav file, got '${f.value}'`, f.col);
    this.expectOp(',');
    const t = this.cond();
    this.expectOp(')');
    return { k: 'env', file: f.value, t, col };
  }

  /** flicker(t [, rate [, seed]]): a smooth, repeatable flicker (0–1) — the same t gives the same value. */
  flickerCall(col) {
    this.expectOp('(');
    const args = [this.cond()];
    while (this.isOp(',')) {
      this.next();
      args.push(this.cond());
    }
    this.expectOp(')');
    if (args.length > 3) throw new ExprError('flicker(t [, rate [, seed]]) takes 1 to 3 arguments', col);
    return { k: 'flicker', args, col };
  }

  mathCall(name, col) {
    if (!Object.hasOwn(MATH_FUNCS, name)) throw new ExprError(`Math.${name} is not an allowed function`, col);
    this.expectOp('(');
    const args = [];
    if (!this.isOp(')')) {
      do args.push(this.cond());
      while (this.isOp(',') && this.next());
    }
    this.expectOp(')');
    const arity = MATH_FUNCS[name];
    if (arity >= 0 && args.length !== arity) {
      throw new ExprError(`Math.${name} takes ${arity} argument${arity === 1 ? '' : 's'}, got ${args.length}`, col);
    }
    if (arity < 0 && args.length === 0) throw new ExprError(`Math.${name} needs at least one argument`, col);
    return { k: 'call', name, args };
  }
}

function describe(t) {
  if (t.type === 'eof') return 'end of expression';
  if (t.type === 'str') return `string '${t.value}'`;
  return `'${t.value}'`;
}

// ------------------------------------------------------------------ compiler

const BIN = {
  '||': (a, b) => (ctx) => a(ctx) || b(ctx),
  '&&': (a, b) => (ctx) => a(ctx) && b(ctx),
  '==': (a, b) => (ctx) => a(ctx) === b(ctx),
  '!=': (a, b) => (ctx) => a(ctx) !== b(ctx),
  '<': (a, b) => (ctx) => a(ctx) < b(ctx),
  '<=': (a, b) => (ctx) => a(ctx) <= b(ctx),
  '>': (a, b) => (ctx) => a(ctx) > b(ctx),
  '>=': (a, b) => (ctx) => a(ctx) >= b(ctx),
  '+': (a, b) => (ctx) => a(ctx) + b(ctx),
  '-': (a, b) => (ctx) => a(ctx) - b(ctx),
  '*': (a, b) => (ctx) => a(ctx) * b(ctx),
  '/': (a, b) => (ctx) => a(ctx) / b(ctx),
  '%': (a, b) => (ctx) => a(ctx) % b(ctx),
  '**': (a, b) => (ctx) => a(ctx) ** b(ctx),
};

function compileNode(n, refs) {
  switch (n.k) {
    case 'lit': return () => n.v;
    case 't': refs.t = true; return (ctx) => ctx.t;
    case 'x': refs.t = true; return (ctx) => ctx.x; // not constant
    case 'time': refs.time.add(n.prop); return (ctx) => ctx.time[n.prop];
    case 'var': refs.vars.push({ name: n.name, column: n.col }); return (ctx) => ctx.var(n.name);
    case 'channel': refs.channels.push({ name: n.name, column: n.col }); return (ctx) => ctx.channel(n.name)[n.prop];
    case 'effectList': refs.effectLists.push({ name: n.name, column: n.col }); return (ctx) => ctx.effectList(n.name)[n.prop];
    case 'input':
      refs.inputs.push({ name: n.name, column: n.col });
      return n.prop === 'stale' ? (ctx) => (ctx.input ? Boolean(ctx.input(n.name, 'stale')) : true) : (ctx) => (ctx.input ? ctx.input(n.name, 'value') : 0);
    case 'sip':
      if (!n.phone) return (ctx) => Boolean(ctx.sip?.()?.[n.prop]); // no SIP (software mode) → false
      refs.channels.push({ name: n.phone, column: n.col }); // a phone is a channel: the loader checks it exists
      return (ctx) => Boolean(ctx.sip?.(n.phone)?.[n.prop]);
    case 'un': {
      const a = compileNode(n.a, refs);
      if (n.op === '-') return (ctx) => -a(ctx);
      if (n.op === '+') return (ctx) => +a(ctx);
      return (ctx) => !a(ctx);
    }
    case 'bin': return BIN[n.op](compileNode(n.a, refs), compileNode(n.b, refs));
    case 'cond': {
      const c = compileNode(n.c, refs);
      const a = compileNode(n.a, refs);
      const b = compileNode(n.b, refs);
      return (ctx) => (c(ctx) ? a(ctx) : b(ctx));
    }
    case 'flicker': {
      const [t, rate, seed] = n.args.map((x) => compileNode(x, refs));
      return (ctx) => flicker(t(ctx), rate ? rate(ctx) : 8, seed ? seed(ctx) : 0);
    }
    case 'env': {
      refs.envelopes.push({ file: n.file, column: n.col });
      const t = compileNode(n.t, refs);
      return (ctx) => ctx.env(n.file, t(ctx));
    }
    case 'call': {
      if (n.name === 'random') refs.random = true;
      const fn = Math[n.name];
      const args = n.args.map((x) => compileNode(x, refs));
      if (args.length === 0) return () => fn();
      if (args.length === 1) { const [a] = args; return (ctx) => fn(a(ctx)); }
      if (args.length === 2) { const [a, b] = args; return (ctx) => fn(a(ctx), b(ctx)); }
      return (ctx) => fn(...args.map((a) => a(ctx)));
    }
    default: throw new Error(`expr bug: node ${n.k}`);
  }
}

/**
 * Compile an expression.
 * @param {string} src
 * @param {{allowT?: boolean, allowRm?: boolean, allowX?: boolean}} [opts]
 * @returns {{
 *   fn: (ctx: object) => number|boolean|string,
 *   src: string,
 *   constant: boolean, value?: unknown,
 *   refs: { t: boolean, random: boolean, time: Set<string>,
 *           vars: {name, column}[], channels: {name, column}[], effectLists: {name, column}[] }
 * }}
 * @throws {ExprError}
 */
/**
 * A smooth, repeatable flicker in 0–1 (value noise): `rate` new random levels per second, eased
 * between; `seed` picks another pattern. A pure function of t, so every sub-effect of one effect
 * list (they share t) flickers in unison — no shared variable needed (decisions.md 2026-11-19).
 */
export function flicker(t, rate = 8, seed = 0) {
  const x = Number(t) * Number(rate);
  const i = Math.floor(x);
  const f = x - i;
  const r = (n) => {
    const v = Math.sin((n + Number(seed) * 101.7) * 12.9898) * 43758.5453;
    return v - Math.floor(v);
  };
  const u = f * f * (3 - 2 * f);
  return r(i) * (1 - u) + r(i + 1) * u;
}

export function compileExpr(src, { allowT = false, allowRm = true, allowX = false } = {}) {
  const ast = new Parser(src, { allowT, allowRm, allowX }).parse();
  const refs = { t: false, random: false, time: new Set(), vars: [], channels: [], effectLists: [], envelopes: [], inputs: [] };
  const fn = compileNode(ast, refs);
  const constant = !refs.t && !refs.random && refs.time.size === 0 &&
    refs.vars.length === 0 && refs.channels.length === 0 && refs.effectLists.length === 0 &&
    refs.envelopes.length === 0 && refs.inputs.length === 0;
  const out = { fn, src, constant, refs };
  if (constant) out.value = fn({});
  return out;
}
