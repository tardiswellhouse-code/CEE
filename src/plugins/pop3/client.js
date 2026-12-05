// A small POP3 client (RFC 1939) over implicit TLS (RFC 8314, port 995): one session per check —
// greeting, USER / PASS, UIDL, RETR for the new ones (TOP n 0 + no body for very large ones), QUIT.
// Multi-line replies end with CRLF.CRLF; a leading '..' is un-stuffed (RFC 1939 §3).

import tls from 'node:tls';
import net from 'node:net';

export class Pop3Error extends Error {}

function session(socket, timeoutMs) {
  let buf = '';
  let waiting = null;
  let failed = null;
  socket.setEncoding('latin1'); // bytes as-is; MIME decoding comes later
  socket.setTimeout(timeoutMs, () => socket.destroy(new Pop3Error(`no answer in ${timeoutMs / 1000} s`)));
  const pump = () => {
    if (!waiting) return;
    const { multi, resolve, reject } = waiting;
    const eol = buf.indexOf('\r\n');
    if (eol < 0) return;
    const status = buf.slice(0, eol);
    if (status.startsWith('-ERR')) {
      buf = buf.slice(eol + 2);
      waiting = null;
      return reject(new Pop3Error(status.slice(4).trim() || 'server said -ERR'));
    }
    if (!multi) {
      buf = buf.slice(eol + 2);
      waiting = null;
      return resolve(status);
    }
    // The body ends at the first CRLF "." CRLF, counted from the status line's own CRLF (so an
    // empty list — "+OK\r\n.\r\n" — ends right there).
    const end = buf.indexOf('\r\n.\r\n', eol);
    if (end < 0) return;
    const text = buf.slice(eol + 2, end + 2);
    const body = text ? text.slice(0, -2).split('\r\n').map((l) => (l.startsWith('..') ? l.slice(1) : l)) : [];
    buf = buf.slice(end + 5);
    waiting = null;
    resolve(body);
  };
  socket.on('data', (d) => { buf += d; pump(); });
  socket.on('error', (err) => { failed = err; waiting?.reject(err); waiting = null; });
  socket.on('close', () => { if (waiting) waiting.reject(failed ?? new Pop3Error('connection closed')); waiting = null; });
  const read = (multi) => new Promise((resolve, reject) => {
    if (failed) return reject(failed);
    waiting = { multi, resolve, reject };
    pump();
  });
  return {
    greeting: () => read(false),
    cmd: (line, multi = false) => {
      socket.write(`${line}\r\n`);
      return read(multi);
    },
    close: () => socket.end(),
  };
}

/**
 * Connect, log in, and return the new messages (by UIDL) as raw text.
 * @param {{ host, port, user, password, tls?: boolean, timeoutSec?: number, seen: Set<string>,
 *           maxBytes?: number, connect?: Function }} o
 * @returns {Promise<{ uids: string[], messages: { uid, raw, truncated }[] }>}  uids = all now in the box
 */
export async function fetchNew({ host, port, user, password, useTls = true, timeoutSec = 30, seen, maxBytes = 512 * 1024, limit = 20, connect }) {
  const socket = connect ? connect() : useTls
    ? tls.connect({ host, port, servername: host })
    : net.connect({ host, port });
  await new Promise((resolve, reject) => {
    socket.once(useTls && !connect ? 'secureConnect' : 'connect', resolve);
    socket.once('error', reject);
  });
  const s = session(socket, timeoutSec * 1000);
  try {
    await s.greeting();
    await s.cmd(`USER ${user}`);
    await s.cmd(`PASS ${password}`);
    const uidl = (await s.cmd('UIDL', true)).map((l) => l.split(' ')).filter((p) => p.length >= 2);
    const sizes = new Map((await s.cmd('LIST', true)).map((l) => l.split(' ')).map(([n, size]) => [n, Number(size)]));
    const fresh = uidl.filter(([, uid]) => !seen.has(uid)).slice(0, limit);
    const messages = [];
    for (const [n, uid] of fresh) {
      const big = (sizes.get(n) ?? 0) > maxBytes;
      const lines = await s.cmd(big ? `TOP ${n} 0` : `RETR ${n}`, true);
      messages.push({ uid, raw: lines.join('\r\n'), truncated: big });
    }
    await s.cmd('QUIT').catch(() => {});
    return { uids: uidl.map(([, uid]) => uid), messages };
  } finally {
    s.close();
  }
}
