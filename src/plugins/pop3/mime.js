// Just enough of RFC 5322 / MIME (RFC 2045–2047) to turn a fetched message into
// { from, fromAddress, to, subject, date, body }: unfolded headers, encoded words in headers,
// the first text/plain part (else text/html with the tags stripped), quoted-printable / base64,
// UTF-8 (other charsets as Latin-1).

const decodeBytes = (buf, charset = 'utf-8') => {
  const cs = charset.toLowerCase();
  if (cs === 'utf-8' || cs === 'utf8' || cs === 'us-ascii') return buf.toString('utf8');
  return buf.toString('latin1');
};

export function decodeQP(text) {
  const soft = text.replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < soft.length; i++) {
    if (soft[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(soft.slice(i + 1, i + 3))) {
      bytes.push(parseInt(soft.slice(i + 1, i + 3), 16));
      i += 2;
    } else bytes.push(...Buffer.from(soft[i], 'utf8'));
  }
  return Buffer.from(bytes);
}

/** RFC 2047 encoded words: =?charset?B|Q?text?= */
export function decodeWords(s) {
  return s.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=(\s+(?==\?))?/g, (_, cs, enc, txt) => {
    const buf = enc.toUpperCase() === 'B' ? Buffer.from(txt, 'base64') : decodeQP(txt.replace(/_/g, ' '));
    return decodeBytes(buf, cs);
  });
}

/** Split into headers (a Map of lower-case name → value) and the body. */
export function splitMessage(raw) {
  const i = raw.search(/\r?\n\r?\n/);
  const head = i < 0 ? raw : raw.slice(0, i);
  const body = i < 0 ? '' : raw.slice(i).replace(/^\r?\n\r?\n/, '');
  const headers = new Map();
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const m = /^([!-9;-~]+):\s*(.*)$/.exec(line);
    if (m && !headers.has(m[1].toLowerCase())) headers.set(m[1].toLowerCase(), m[2]);
  }
  return { headers, body };
}

const param = (value, name) => new RegExp(`${name}\\s*=\\s*"?([^";]+)"?`, 'i').exec(value ?? '')?.[1];

function decodePart(headers, body) {
  const cte = (headers.get('content-transfer-encoding') ?? '7bit').toLowerCase();
  const charset = param(headers.get('content-type'), 'charset') ?? 'utf-8';
  if (cte === 'base64') return decodeBytes(Buffer.from(body.replace(/\s+/g, ''), 'base64'), charset);
  if (cte === 'quoted-printable') return decodeBytes(decodeQP(body), charset);
  return body;
}

/** The readable text of a message (or part): first text/plain, else text/html without tags. */
function textOf(headers, body, depth = 0) {
  const type = (headers.get('content-type') ?? 'text/plain').toLowerCase();
  if (type.startsWith('multipart/') && depth < 5) {
    const boundary = param(headers.get('content-type'), 'boundary');
    if (!boundary) return '';
    const parts = body.split(new RegExp(`\\r?\\n?--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?[^\\n]*\\n`)).slice(1);
    const parsed = parts.map((p) => splitMessage(p));
    const plain = parsed.find((p) => (p.headers.get('content-type') ?? 'text/plain').toLowerCase().startsWith('text/plain'));
    if (plain) return decodePart(plain.headers, plain.body);
    for (const p of parsed) {
      const t = textOf(p.headers, p.body, depth + 1);
      if (t) return t;
    }
    return '';
  }
  const text = decodePart(headers, body);
  if (type.startsWith('text/html')) return text.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  return type.startsWith('text/') ? text : '';
}

/** A fetched message → the event's fields. */
export function parseMessage(raw, { maxBodyChars = 2000 } = {}) {
  const { headers, body } = splitMessage(raw);
  const h = (n) => decodeWords(headers.get(n) ?? '').trim();
  const from = h('from');
  const text = textOf(headers, body).replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return {
    from,
    fromAddress: (/<([^>]+)>/.exec(from)?.[1] ?? from).trim().toLowerCase(),
    to: h('to'),
    subject: h('subject'),
    date: h('date'),
    body: text.length > maxBodyChars ? `${text.slice(0, maxBodyChars)}…` : text,
  };
}
