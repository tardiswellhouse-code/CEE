// Webhook subscriptions (decisions.md 2026-11-17): a far-end server registers a URL and the events
// it wants; the engine POSTs one JSON object per event to it. Created and removed only through the
// API, kept in <stateDir>/subscriptions.json so they survive a reboot.
//
// Events and filters (a subscription takes any combination; `*` is the only wildcard):
//   { cause: "pump.*" | ["a", "b"] }         a cause fired (after its section's filters)
//   { effectList: "*" | [...] }              an effect list became active / waiting / inactive
//   { channel: "*" | [...] }                 a channel became busy / idle
//   { phone: true | "*" | "name" | [...] }   a phone became idle / ringing / inCall / unavailable
//                                            (the event's name is the phone; true = every phone)
// Delivery: fire-and-forget — 3 s timeout, no retry, no queue. Per-subscription counters
// (delivered, failed, lastStatus, lastError, lastAt) show trouble to whoever lists them.
//
// Guard: the Pi POSTs wherever it is told, so targets must be http(s) on an allowed network
// (CIDR list; by default the web interface's own subnet) and never the Pi's own address. Host
// names are resolved and checked when subscribing and again at every delivery.

import dns from 'node:dns/promises';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { writeFileAtomic } from '../lib/atomicWrite.js';

export const MAX_SUBSCRIPTIONS = 20;
export const DELIVERY_TIMEOUT_MS = 3000;
const KINDS = ['cause', 'effectList', 'channel', 'phone'];

export class SubscriptionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SubscriptionError';
  }
}

// ------------------------------------------------------------------ networks

export function parseCidr(s) {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(String(s).trim());
  if (!m || m.slice(1, 5).some((o) => Number(o) > 255) || Number(m[5]) > 32) throw new SubscriptionError(`bad network '${s}' (expected a.b.c.d/n)`);
  const bits = Number(m[5]);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { base: (ipToInt(m.slice(1, 5).join('.')) & mask) >>> 0, mask, text: `${m.slice(1, 5).join('.')}/${bits}` };
}

export function ipToInt(ip) {
  return ip.split('.').reduce((a, o) => ((a << 8) | Number(o)) >>> 0, 0);
}

/** The interface's own subnet as a CIDR, from os.networkInterfaces() data. */
export function subnetOf(addr) {
  if (!addr?.address || !addr.netmask) return null;
  const mask = ipToInt(addr.netmask);
  const bits = mask.toString(2).replace(/0+$/, '').length;
  const base = (ipToInt(addr.address) & mask) >>> 0;
  return `${[24, 16, 8, 0].map((s) => (base >>> s) & 255).join('.')}/${bits}`;
}

const isIpv4 = (h) => /^\d+\.\d+\.\d+\.\d+$/.test(h);

// ------------------------------------------------------------------ matching

/** "pump.*" → RegExp; arrays are lists of names (globs allowed in each). */
function matcher(spec) {
  const list = Array.isArray(spec) ? spec : [spec];
  const res = list.map((p) => new RegExp(`^${String(p).split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`));
  return (name) => res.some((re) => re.test(name));
}

function normaliseEvents(events) {
  if (!Array.isArray(events) || events.length === 0) throw new SubscriptionError('events must be a non-empty array');
  return events.map((e) => {
    if (!e || typeof e !== 'object') throw new SubscriptionError('each event filter is an object, e.g. { "cause": "pump.*" }');
    const keys = Object.keys(e).filter((k) => KINDS.includes(k));
    if (keys.length !== 1) throw new SubscriptionError(`each event filter names exactly one of ${KINDS.join(', ')}`);
    const kind = keys[0];
    if (kind === 'phone' && e.phone === true) return { phone: '*' }; // every phone
    if (kind === 'phone' && typeof e.phone !== 'string' && !Array.isArray(e.phone)) throw new SubscriptionError('phone filter is true (every phone), a phone name or a list of them');
    const v = e[kind];
    const ok = (x) => typeof x === 'string' && x.length > 0 && x.length <= 200;
    if (!(ok(v) || (Array.isArray(v) && v.length > 0 && v.length <= 100 && v.every(ok)))) {
      throw new SubscriptionError(`${kind} filter is a name, a glob such as "pump.*", or a list of them`);
    }
    return { [kind]: v };
  });
}

// ------------------------------------------------------------------ store

/**
 * @param {object} o
 * @param {string|null} o.stateDir
 * @param {string[]|(() => string[])} o.networks  allowed target networks (CIDR); a function is asked at each check
 *                                       (the default follows the web interface's current subnet)
 * @param {string[]|(() => string[])} [o.selfAddresses] the box's own addresses (never a target)
 * @param {object} o.logger
 * @param {typeof fetch} [o.fetchImpl]
 * @param {(host: string) => Promise<string>} [o.resolve]  host → IPv4
 * @param {() => number} [o.now]
 */
/**
 * A subscriber that never unsubscribes and goes away is removed (decisions.md 2026-11-18) once its
 * deliveries have failed continuously for expireAfterMs AND at least expireAfterFails times in a
 * row — so one blip, or a subscriber that gets an event a day, isn't dropped. The streak's start
 * is saved with the subscription, so it survives restarts. expireAfterMs = 0: never.
 */
export function createSubscriptions({ stateDir, networks, selfAddresses = [], logger, fetchImpl = fetch,
  resolve = async (h) => (await dns.lookup(h, { family: 4 })).address, now = () => Date.now(),
  expireAfterMs = 24 * 3600 * 1000, expireAfterFails = 20 }) {
  const log = logger.child ? logger.child({ module: 'subscriptions' }) : logger;
  const file = stateDir ? path.join(stateDir, 'subscriptions.json') : null;
  const now_ = (v) => (typeof v === 'function' ? v() : v);
  const subs = new Map(); // id → { def, match, stats }
  let saving = Promise.resolve();

  async function checkTarget(url) {
    let u;
    try {
      u = new URL(url);
    } catch {
      throw new SubscriptionError(`not a URL: ${url}`);
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new SubscriptionError('url must be http:// or https://');
    if (u.username || u.password) throw new SubscriptionError('no credentials in the url (use a header-free endpoint or a token in the path)');
    let ip;
    try {
      ip = isIpv4(u.hostname) ? u.hostname : await resolve(u.hostname);
    } catch {
      throw new SubscriptionError(`cannot resolve ${u.hostname}`);
    }
    if (now_(selfAddresses).includes(ip) || ip.startsWith('127.')) throw new SubscriptionError('the engine does not post to itself');
    const n = ipToInt(ip);
    const nets = now_(networks).map(parseCidr);
    if (!nets.some((c) => ((n & c.mask) >>> 0) === c.base)) {
      throw new SubscriptionError(`${ip} is not on an allowed network (${nets.map((c) => c.text).join(', ') || 'none configured'}; [api] subscriberNetworks)`);
    }
    return u;
  }

  function compile(def) {
    const ms = def.events.map((e) => {
      const kind = Object.keys(e)[0];
      return { kind, test: matcher(e[kind]) };
    });
    return (kind, name) => ms.some((m) => m.kind === kind && m.test(name));
  }

  function save() {
    if (!file) return;
    const list = [...subs.values()].map((s) => s.def);
    saving = saving.then(async () => {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFileAtomic(file, JSON.stringify(list, null, 2), { mode: 0o600 });
    })
      .catch((err) => log.warn('subscriptions.saveFailed', { file, message: err.message }));
  }

  const publicView = (s) => ({ ...s.def, ...s.stats });

  async function deliver(s, body) {
    const t = now();
    try {
      await checkTarget(s.def.url); // the name may now resolve elsewhere
      const res = await fetchImpl(s.def.url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'cee' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      });
      res.body?.cancel?.().catch?.(() => {});
      s.stats.lastStatus = res.status;
      s.stats.lastAt = new Date(t).toISOString();
      if (res.ok) {
        s.stats.delivered++;
        s.stats.lastError = null;
        succeeded(s);
      } else {
        s.stats.failed++;
        s.stats.lastError = `HTTP ${res.status}`;
        failedOnce(s, t);
      }
    } catch (err) {
      s.stats.failed++;
      s.stats.lastStatus = null;
      s.stats.lastAt = new Date(t).toISOString();
      s.stats.lastError = err.name === 'TimeoutError' ? `no answer in ${DELIVERY_TIMEOUT_MS / 1000} s` : err.message;
      if (s.stats.failed === 1 || s.stats.failed % 50 === 0) log.warn('subscriptions.deliveryFailed', { id: s.def.id, url: s.def.url, failed: s.stats.failed, message: s.stats.lastError });
      failedOnce(s, t);
    }
  }

  function succeeded(s) {
    s.streak = 0;
    if (s.def.failingSince) {
      delete s.def.failingSince;
      save();
    }
  }
  function failedOnce(s, t) {
    s.streak = (s.streak ?? 0) + 1;
    if (!s.def.failingSince) {
      s.def.failingSince = new Date(t).toISOString();
      save();
    }
    if (!(expireAfterMs > 0) || !subs.has(s.def.id)) return;
    const since = Date.parse(s.def.failingSince);
    if (t - since >= expireAfterMs && s.streak >= expireAfterFails) {
      subs.delete(s.def.id);
      save();
      log.warn('subscriptions.expired', { id: s.def.id, url: s.def.url, name: s.def.name, failingSince: s.def.failingSince,
        failedInARow: s.streak, reason: `no successful delivery for ${Math.round((t - since) / 3600000)} h` });
    }
  }

  return {
    async load() {
      if (!file) return;
      let list;
      try {
        list = JSON.parse(await readFile(file, 'utf8'));
      } catch (err) {
        if (err.code !== 'ENOENT') log.warn('subscriptions.loadFailed', { file, message: err.message });
        return;
      }
      for (const def of Array.isArray(list) ? list : []) {
        try {
          def.events = normaliseEvents(def.events);
          subs.set(def.id, { def, match: compile(def), stats: { delivered: 0, failed: 0, lastStatus: null, lastError: null, lastAt: null } });
        } catch (err) {
          log.warn('subscriptions.badEntry', { id: def?.id, message: err.message });
        }
      }
      if (subs.size) log.info('subscriptions.restored', { count: subs.size });
    },

    /** POST /api/subscriptions body → the new subscription. Throws SubscriptionError. */
    async add({ url, events, name } = {}) {
      if (subs.size >= MAX_SUBSCRIPTIONS) throw new SubscriptionError(`at most ${MAX_SUBSCRIPTIONS} subscriptions`);
      if (typeof url !== 'string') throw new SubscriptionError('url is required');
      await checkTarget(url);
      const def = { id: randomBytes(6).toString('hex'), url, events: normaliseEvents(events), name: typeof name === 'string' ? name.slice(0, 80) : '', created: new Date(now()).toISOString() };
      const s = { def, match: compile(def), stats: { delivered: 0, failed: 0, lastStatus: null, lastError: null, lastAt: null } };
      subs.set(def.id, s);
      save();
      log.info('subscriptions.added', { id: def.id, url, name: def.name, events: def.events });
      return publicView(s);
    },

    remove(id) {
      const s = subs.get(id);
      if (!s) return false;
      subs.delete(id);
      save();
      log.info('subscriptions.removed', { id, url: s.def.url });
      return true;
    },

    list: () => [...subs.values()].map(publicView),
    get: (id) => (subs.has(id) ? publicView(subs.get(id)) : null),

    /** An engine event; delivered to every matching subscription, not awaited. */
    publish(kind, name, extra = {}) {
      const ts = new Date(now()).toISOString();
      for (const s of subs.values()) {
        if (!s.match(kind, name)) continue;
        deliver(s, { subscription: s.def.id, event: kind, name, ...extra, ts });
      }
    },

    /** Resolves when the last save has hit the disk (tests, shutdown). */
    flush: () => saving,
  };
}

// ------------------------------------------------------------------ event sources

/** The phone state the API reports, from SipManager.phoneState(). */
export function phoneWord(ps) {
  if (!ps) return 'unavailable';
  if (!ps.registered) return 'unavailable';
  if (ps.inCall || ps.incoming) return 'inCall'; // an inbound call being set up counts as in a call
  if (ps.calling) return 'ringing';
  return 'idle';
}

/** Each phone's state word: { <phone>: idle | ringing | inCall | unavailable }. */
export function phoneWords(sip) {
  return Object.fromEntries((sip?.lines ?? []).map((l) => [l.name, phoneWord(sip.phoneState(l.name))]));
}

/**
 * Watch the engine and publish changes: causes as they fire; effect-list, channel and phone
 * states by comparing snapshots every `pollMs` (changes only).
 */
export function watchEngine({ subs, cm, rm, sip, pollMs = 200 }) {
  const onCause = (name, info) => subs.publish('cause', name, { source: info?.source });
  cm.events.on('cause', onCause);
  let lists = {};
  let channels = {};
  let phones = {};
  const snap = () => {
    const st = rm.getState();
    const l = Object.fromEntries(Object.entries(st.effectLists).map(([n, v]) => [n, v.state]));
    const c = Object.fromEntries(Object.entries(st.channels).map(([n, v]) => [n, v.holders.length ? 'busy' : 'idle']));
    return { l, c, p: phoneWords(sip) };
  };
  ({ l: lists, c: channels, p: phones } = snap());
  const timer = setInterval(() => {
    const { l, c, p } = snap();
    for (const [n, s] of Object.entries(l)) if (lists[n] !== s) subs.publish('effectList', n, { state: s, was: lists[n] ?? null });
    for (const [n, s] of Object.entries(c)) if (channels[n] !== s) subs.publish('channel', n, { state: s, was: channels[n] ?? null });
    for (const [n, s] of Object.entries(p)) if (phones[n] !== s) subs.publish('phone', n, { state: s, was: phones[n] ?? null });
    lists = l;
    channels = c;
    phones = p;
  }, pollMs);
  timer.unref?.();
  return { stop() { clearInterval(timer); cm.events.off('cause', onCause); }, phones: () => phones };
}
