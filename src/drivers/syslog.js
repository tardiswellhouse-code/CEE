// Syslog receiver (spec §6.4 / §24): one UDP socket per [plugin.syslog] listen row (decisions.md 2026-12-04), fanned out to
// every syslog cause ("one socket, multiple pattern handlers"). Pure Node, no syslog daemon.
//
// Severity, when available, comes from:
//   - an RFC 3164 / RFC 5424 PRI prefix, "<134>…" → facility 16, severity 6 (info); or
//   - a FACILITY.SEVERITY token in the text, as Grandstream devices send without a PRI:
//     "HT801 [c0:74:…] [1.0.65.3] GS_ATA: USER.ERR    NetworkMonitor::run, …" (bench 2026-11-16).
// Lines with neither have severity null. hostname and app come from the header (RFC 5424 §6.2.4–6.2.5,
// RFC 3164 §4.1.2 HOSTNAME TAG:, or Grandstream's "HT801 [mac] [firmware] GS_ATA:"); null when absent.
// Sources ([plugin.syslog] source.<name>.*, decisions.md 2026-12-04): sourceFilter() below.
// Long messages may arrive split across datagrams (the HT801 does this); each datagram is a line.

import dgram from 'node:dgram';
import { resolveAddress, isIpv4 } from '../lib/listen.js';

export const SEVERITIES = ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'];
const ALIASES = { emergency: 'emerg', panic: 'emerg', critical: 'crit', error: 'err', warn: 'warning' };
const TOKEN_RE = /\b([A-Z][A-Z0-9]*)\.(EMERG|EMERGENCY|PANIC|ALERT|CRIT|CRITICAL|ERR|ERROR|WARNING|WARN|NOTICE|INFO|DEBUG)\b/i;
// RFC 5424 §6.2.1 facility codes, by their usual names
export const FACILITIES = ['kern', 'user', 'mail', 'daemon', 'auth', 'syslog', 'lpr', 'news', 'uucp', 'cron', 'authpriv', 'ftp',
  'ntp', 'audit', 'alert', 'clock', 'local0', 'local1', 'local2', 'local3', 'local4', 'local5', 'local6', 'local7'];
const FACILITY_ALIASES = { security: 'auth', kernel: 'kern' };

export function severityIndex(name) {
  const n = String(name).toLowerCase();
  return SEVERITIES.indexOf(ALIASES[n] ?? n);
}

/** A facility name (user, local0 …) or number 0–23 → its number, or -1. */
export function facilityIndex(name) {
  const n = String(name).trim().toLowerCase();
  if (/^\d+$/.test(n)) return Number(n) <= 23 ? Number(n) : -1;
  return FACILITIES.indexOf(FACILITY_ALIASES[n] ?? n);
}

const RFC3164_TIME = /^[A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d\s+/;
const HEADER = /^([^\s:[\]]+)(?:\s+\[[^\]]*\])*\s+([A-Za-z0-9_./-]+)(?:\[\d+\])?:(?:\s|$)/; // HOSTNAME [..]… TAG[pid]:
const TAG_ONLY = /^([A-Za-z0-9_./-]+)(?:\[\d+\])?:(?:\s|$)/; // TAG[pid]: with no hostname
const nil = (v) => (v === '-' || v === undefined ? null : v);

/** hostname / app from a message's header (after the PRI). */
function header(rest) {
  const v5424 = /^\d{1,2} (\S+) (\S+) (\S+) /.exec(rest); // VERSION TIMESTAMP HOSTNAME APP-NAME …
  if (v5424) return { hostname: nil(v5424[2]), app: nil(v5424[3]) };
  const body = rest.replace(RFC3164_TIME, '');
  const h = HEADER.exec(body);
  if (h) return { hostname: h[1], app: h[2] };
  const t = TAG_ONLY.exec(body);
  return { hostname: null, app: t ? t[1] : null };
}

/** One datagram → { text, severity (0 = emerg … 7 = debug) | null, facility | null, hostname | null, app | null } */
export function parseSyslog(raw) {
  let text = String(raw).replace(/[\r\n]+$/g, '').trim();
  let severity = null;
  let facility = null;
  const pri = /^<(\d{1,3})>/.exec(text);
  if (pri && Number(pri[1]) <= 191) {
    facility = Number(pri[1]) >> 3;
    severity = Number(pri[1]) & 7;
    text = text.slice(pri[0].length).trim();
  } else {
    const tok = TOKEN_RE.exec(text);
    if (tok) {
      severity = severityIndex(tok[2]);
      const fac = facilityIndex(tok[1]);
      if (fac >= 0) facility = fac;
    }
  }
  return { text, severity, facility, ...header(text) };
}

// ---------------------------------------------------------------- sources (decisions.md 2026-12-04)
// [plugin.syslog] source.<name>.address / severity / facility / hostname / app: each a comma list; blank =
// any. A line passes when every non-blank one matches. address: IPv4 addresses or subnets (a.b.c.d/n);
// 0.0.0.0 = any sender. severity: names (err, warning …). facility: names or numbers. hostname / app: exact,
// any case. A line without the field (no severity in it, say) fails a list that is not blank.

const list = (v) => String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
const ipInt = (a) => a.split('.').reduce((n, o) => n * 256 + Number(o), 0);

/** 'a.b.c.d' or 'a.b.c.d/n' → { net, mask } or null. */
function cidr(s) {
  const m = /^([^/]+)(?:\/(\d{1,2}))?$/.exec(s);
  if (!m || !isIpv4(m[1]) || (m[2] !== undefined && Number(m[2]) > 32)) return null;
  const bits = m[2] === undefined ? (m[1] === '0.0.0.0' ? 0 : 32) : Number(m[2]); // 0.0.0.0 alone = any sender
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { net: (ipInt(m[1]) & mask) >>> 0, mask };
}

/** What is wrong with the source rows (config check). */
export function sourceProblems(rows) {
  const out = [];
  for (const r of rows) {
    if (r.key === 'messages') out.push('source.messages: the name messages is taken (syslog.messages is every line)');
    for (const a of list(r.address)) if (!cidr(a)) out.push(`source.${r.key}.address '${a}' is not an IPv4 address or subnet (a.b.c.d/n)`);
    for (const x of list(r.severity)) if (severityIndex(x) < 0) out.push(`source.${r.key}.severity '${x}' is not a level: ${SEVERITIES.join(', ')}`);
    for (const x of list(r.facility)) if (facilityIndex(x) < 0) out.push(`source.${r.key}.facility '${x}' is not a facility (a name such as user or local0, or 0–23)`);
  }
  return out;
}

/** A source row → (message) => true when the line is one of this source's. */
export function sourceFilter(row) {
  const nets = list(row.address).map(cidr).filter(Boolean);
  const anyAddress = !nets.length || nets.some((n) => n.mask === 0);
  const sev = new Set(list(row.severity).map(severityIndex));
  const fac = new Set(list(row.facility).map(facilityIndex));
  const lower = (v) => new Set(list(v).map((x) => x.toLowerCase()));
  const hosts = lower(row.hostname);
  const apps = lower(row.app);
  return (m) => {
    if (!anyAddress && !(isIpv4(m.address) && nets.some((n) => ((ipInt(m.address) & n.mask) >>> 0) === n.net))) return false;
    if (sev.size && !sev.has(m.severity)) return false;
    if (fac.size && !fac.has(m.facility)) return false;
    if (hosts.size && !hosts.has(String(m.hostname ?? '').toLowerCase())) return false;
    if (apps.size && !apps.has(String(m.app ?? '').toLowerCase())) return false;
    return true;
  };
}

/**
 * @param {{enabled: boolean, udpPort: number, bindAddress?: string, logger: object,
 *          createSocket?: () => object}} opts
 */
export function createSyslogListener({ enabled, udpPort, bindAddress = '0.0.0.0', listen = null, logger, createSocket = () => dgram.createSocket('udp4'),
  resolve = resolveAddress, recheckMs = 30000 }) {
  const subscribers = new Set();
  // listen rows (decisions.md 2026-12-04): one socket each; an interface name follows that interface's address
  const rows = listen ?? [{ key: 'main', address: bindAddress, port: udpPort }];
  const sockets = new Map(); // row key → { socket, address }
  let recheck = null;
  let stopped = false;

  function deliver(raw, address) {
    const msg = { ...parseSyslog(raw), address };
    for (const fn of subscribers) {
      try {
        fn(msg);
      } catch (err) {
        logger.error('syslog.handlerError', { err });
      }
    }
  }

  /** Bind each row whose address is known and not bound yet (or has moved); close a row whose interface lost it. */
  async function bindAll() {
    for (const row of rows) {
      if (stopped) return;
      const address = resolve(row.address);
      const cur = sockets.get(row.key);
      if (cur && cur.address === address) continue;
      if (cur) {
        cur.socket.close();
        sockets.delete(row.key);
        logger.info('syslog.addressChanged', { listen: row.key, from: cur.address, to: address ?? 'none' });
      }
      if (!address) {
        logger.warn('syslog.noAddress', { listen: row.key, interface: row.address });
        continue;
      }
      const socket = createSocket();
      socket.on('message', (buf, rinfo) => deliver(buf.toString('utf8'), rinfo.address));
      socket.on('error', (err) => logger.error('syslog.socket', { listen: row.key, err }));
      try {
        await new Promise((res, rej) => {
          socket.once('error', rej);
          socket.bind(row.port, address, () => { socket.off('error', rej); res(); });
        });
      } catch (err) {
        socket.close();
        if (isIpv4(row.address)) throw err; // a fixed address that can't be bound: a real fault
        logger.warn('syslog.bindFailed', { listen: row.key, address, message: err.message });
        continue;
      }
      sockets.set(row.key, { socket, address });
      logger.info('syslog.listening', { listen: row.key, address, port: row.port, causes: subscribers.size });
    }
  }

  return {
    enabled,
    subscribe(fn) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    /** Bind a socket per listen row — only when enabled and something listens. */
    async start() {
      if (!enabled || subscribers.size === 0) return;
      await bindAll();
      if (rows.some((r) => !isIpv4(r.address))) { // an interface name: follow its address
        recheck = setInterval(() => { bindAll().catch(() => {}); }, recheckMs);
        recheck.unref?.();
      }
    },
    stop() {
      stopped = true;
      clearInterval(recheck);
      for (const s of sockets.values()) s.socket.close();
      sockets.clear();
    },
    /** Tests / software mode: feed a line as if it had arrived from `address`. */
    inject(raw, address = '127.0.0.1') {
      deliver(raw, address);
    },
  };
}
