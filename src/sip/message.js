// SIP message parsing / building (RFC 3261 §7, §20, §25) — the UDP subset this engine needs.
//
// parseMessage(buf) → { type: 'request'|'response', method, uri | status, reason, headers, body }
//   headers: Map<lower-case full name, string[]> in arrival order; compact forms (RFC 3261 §7.3.3)
//   are expanded; folded lines (§7.3.1) are joined. Multi-valued headers (Via, Contact, Route...)
//   may appear as several header lines or comma-separated; values() splits them both ways,
//   respecting quoted strings and <...>.
// serialize(msg) builds the wire form with CRLF line ends and a correct Content-Length.
// Throws SipParseError on anything malformed; callers drop such datagrams (§18.3).

export class SipParseError extends Error {}

const COMPACT = { i: 'call-id', m: 'contact', e: 'content-encoding', l: 'content-length', c: 'content-type',
  f: 'from', s: 'subject', k: 'supported', t: 'to', v: 'via', o: 'event', u: 'allow-events', r: 'refer-to' };

// Canonical spellings for serialisation; anything else is title-cased.
const CANONICAL = { 'call-id': 'Call-ID', cseq: 'CSeq', 'www-authenticate': 'WWW-Authenticate', 'min-expires': 'Min-Expires',
  'content-length': 'Content-Length', 'content-type': 'Content-Type', 'user-agent': 'User-Agent', 'max-forwards': 'Max-Forwards',
  'record-route': 'Record-Route', 'allow-events': 'Allow-Events', 'mime-version': 'MIME-Version' };

export function canonicalName(lower) {
  return CANONICAL[lower] ?? lower.replace(/(^|-)([a-z])/g, (_, d, c) => d + c.toUpperCase());
}

export function parseMessage(buf) {
  const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
  const split = text.indexOf('\r\n\r\n');
  const headPart = split >= 0 ? text.slice(0, split) : text.replace(/\r\n$/, '');
  let body = split >= 0 ? text.slice(split + 4) : '';
  const lines = headPart.split('\r\n');
  // Tolerate leading CRLFs (keep-alives, §7.5).
  while (lines.length && lines[0] === '') lines.shift();
  if (!lines.length) throw new SipParseError('empty message');

  const start = lines.shift();
  let msg;
  let m = /^SIP\/2\.0 (\d{3}) ?(.*)$/.exec(start);
  if (m) {
    msg = { type: 'response', status: Number(m[1]), reason: m[2] };
  } else {
    m = /^([A-Za-z]+) (\S+) SIP\/2\.0$/.exec(start);
    if (!m) throw new SipParseError(`bad start line: ${start.slice(0, 80)}`);
    msg = { type: 'request', method: m[1].toUpperCase(), uri: m[2] };
  }

  const headers = new Map();
  let last = null;
  for (const line of lines) {
    if (/^[ \t]/.test(line)) { // folded continuation
      if (!last) throw new SipParseError('continuation line before any header');
      last.arr[last.arr.length - 1] += ` ${line.trim()}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) throw new SipParseError(`bad header line: ${line.slice(0, 80)}`);
    let name = line.slice(0, colon).trim().toLowerCase();
    name = COMPACT[name] ?? name;
    if (!headers.has(name)) headers.set(name, []);
    const arr = headers.get(name);
    arr.push(line.slice(colon + 1).trim());
    last = { arr };
  }
  msg.headers = headers;

  const cl = headers.get('content-length')?.[0];
  if (cl !== undefined) {
    const n = Number(cl);
    if (!Number.isInteger(n) || n < 0) throw new SipParseError(`bad Content-Length: ${cl}`);
    const bytes = Buffer.from(body, 'utf8');
    if (bytes.length < n) throw new SipParseError('body shorter than Content-Length');
    body = bytes.subarray(0, n).toString('utf8');
  }
  msg.body = body;
  for (const req of ['via', 'from', 'to', 'call-id', 'cseq']) {
    if (!headers.has(req)) throw new SipParseError(`missing ${canonicalName(req)} header`);
  }
  const cseq = parseCSeq(header(msg, 'cseq'));
  if (!cseq) throw new SipParseError('bad CSeq');
  return msg;
}

/** First value of a header (no comma splitting). */
export function header(msg, name) {
  return msg.headers.get(name.toLowerCase())?.[0];
}

/** All values of a (possibly comma-separated, possibly repeated) header. */
export function values(msg, name) {
  const out = [];
  for (const line of msg.headers.get(name.toLowerCase()) ?? []) out.push(...splitCommas(line));
  return out;
}

export function splitCommas(s) {
  const out = [];
  let cur = '';
  let quote = false;
  let angle = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"' && s[i - 1] !== '\\') quote = !quote;
    else if (!quote && c === '<') angle++;
    else if (!quote && c === '>') angle--;
    if (c === ',' && !quote && angle === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** ";a=1;b" → { a: '1', b: '' } (names lower-cased). */
export function parseParams(s) {
  const params = {};
  for (const part of s.split(';')) {
    const p = part.trim();
    if (!p) continue;
    const eq = p.indexOf('=');
    if (eq < 0) params[p.toLowerCase()] = '';
    else params[p.slice(0, eq).trim().toLowerCase()] = p.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1');
  }
  return params;
}

/** name-addr / addr-spec (From, To, Contact): { display, uri, params, star } */
export function parseNameAddr(v) {
  const s = v.trim();
  if (s === '*') return { star: true, uri: '*', display: '', params: {} };
  const lt = s.indexOf('<');
  if (lt >= 0) {
    const gt = s.indexOf('>', lt);
    if (gt < 0) throw new SipParseError(`unterminated <> in: ${s}`);
    return { display: s.slice(0, lt).trim().replace(/^"(.*)"$/, '$1'), uri: s.slice(lt + 1, gt), params: parseParams(s.slice(gt + 1)) };
  }
  // addr-spec without <>: header params follow the first ';' (RFC 3261 §20.10).
  const semi = s.indexOf(';');
  return semi < 0 ? { display: '', uri: s, params: {} } : { display: '', uri: s.slice(0, semi), params: parseParams(s.slice(semi)) };
}

/** sip:user@host:port;params → { scheme, user, host, port, params } */
export function parseUri(uri) {
  const m = /^(sips?):(?:([^@;?]*)@)?([^;:?]+|\[[^\]]+\])(?::(\d+))?([^?]*)/i.exec(uri.trim());
  if (!m) throw new SipParseError(`bad SIP URI: ${uri}`);
  return { scheme: m[1].toLowerCase(), user: m[2] ? decodeURIComponent(m[2].split(':')[0]) : '', host: m[3].toLowerCase(),
    port: m[4] ? Number(m[4]) : null, params: parseParams(m[5] ?? '') };
}

/** "SIP/2.0/UDP host:port;branch=…" → { transport, host, port, params } */
export function parseVia(v) {
  const m = /^SIP\s*\/\s*2\.0\s*\/\s*(\w+)\s+([^;:\s]+|\[[^\]]+\])(?::(\d+))?\s*(.*)$/i.exec(v.trim());
  if (!m) throw new SipParseError(`bad Via: ${v}`);
  return { transport: m[1].toUpperCase(), host: m[2], port: m[3] ? Number(m[3]) : null, params: parseParams(m[4]) };
}

export function parseCSeq(v) {
  const m = /^(\d+)\s+([A-Za-z]+)$/.exec((v ?? '').trim());
  return m ? { seq: Number(m[1]), method: m[2].toUpperCase() } : null;
}

/** Build the wire form. headers: array of [name, value] or Map; Content-Length is set here. */
export function serialize(msg) {
  const lines = [msg.type === 'response' ? `SIP/2.0 ${msg.status} ${msg.reason ?? reasonPhrase(msg.status)}` : `${msg.method} ${msg.uri} SIP/2.0`];
  const entries = msg.headers instanceof Map
    ? [...msg.headers].flatMap(([n, vs]) => vs.map((v) => [n, v]))
    : msg.headers;
  for (const [n, v] of entries) {
    if (n.toLowerCase() === 'content-length') continue;
    lines.push(`${canonicalName(n.toLowerCase())}: ${v}`);
  }
  const body = msg.body ?? '';
  lines.push(`Content-Length: ${Buffer.byteLength(body, 'utf8')}`);
  return `${lines.join('\r\n')}\r\n\r\n${body}`;
}

/** A response to `req` (RFC 3261 §8.2.6): Via(s), From, To (tag added if missing), Call-ID, CSeq. */
export function buildResponse(req, status, { toTag, reason, headers = [], body = '' } = {}) {
  let to = header(req, 'to');
  if (toTag && !/;\s*tag=/i.test(to) && status !== 100) to += `;tag=${toTag}`;
  return {
    type: 'response', status, reason: reason ?? reasonPhrase(status),
    headers: [
      ...(req.headers.get('via') ?? []).map((v) => ['via', v]),
      ['from', header(req, 'from')], ['to', to], ['call-id', header(req, 'call-id')], ['cseq', header(req, 'cseq')],
      ...headers,
    ],
    body,
  };
}

const REASONS = { 100: 'Trying', 180: 'Ringing', 183: 'Session Progress', 200: 'OK', 400: 'Bad Request', 403: 'Forbidden',
  404: 'Not Found', 405: 'Method Not Allowed', 408: 'Request Timeout', 415: 'Unsupported Media Type',
  420: 'Bad Extension', 423: 'Interval Too Brief', 480: 'Temporarily Unavailable', 481: 'Call/Transaction Does Not Exist',
  486: 'Busy Here', 487: 'Request Terminated', 488: 'Not Acceptable Here', 500: 'Server Internal Error',
  501: 'Not Implemented', 503: 'Service Unavailable' };
export function reasonPhrase(status) {
  return REASONS[status] ?? (status < 300 ? 'OK' : 'Error');
}

export function randomToken(bytes = 8) {
  let s = '';
  for (let i = 0; i < bytes; i++) s += Math.floor(Math.random() * 256).toString(16).padStart(2, '0');
  return s;
}
