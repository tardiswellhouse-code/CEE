// Web plugin: the web UI (/control, /diagnostic, /admin "Test", /config), REST causes, the
// external API with webhook subscriptions. Behaviour as decided in steps 15–18 (decisions.md).
// Service 'web' = the button / REST registry the webui_button and rest causes register with;
// service 'state' = the engine snapshot.

import { readMixer } from '../../effects/mixer.js';
import os from 'node:os';
import pkg from '../../../package.json' with { type: 'json' };
import { createWebRegistry, createWebServer } from '../../web/server.js';
import { createStyleService } from '../../web/style.js';
import { createSubscriptions, watchEngine, phoneWord, phoneWords, subnetOf } from '../../web/subscriptions.js';
import { createConfigService, externalManifests } from '../../web/configEditor.js';
import { fireAndReport } from '../../causes/fire-report.js';
import { BUILTIN_MANIFESTS } from '../manifests.js';
import { runDiscovery } from '../../core/discovery.js';
import { loadTls } from '../../web/tls.js';

export function create(ctx) {
  const webCfg = ctx.config;
  const registry = createWebRegistry();
  // The API settings in the shape the server takes.
  const api = { auth: webCfg.apiAuth, token: webCfg.apiToken, subscriberNetworks: webCfg.subscriberNetworks };
  let engine = null;
  let server = null;
  let watcher = null;
  let subs = null;
  const startedAt = Date.now();
  let usedBy = new Map(); // input id → cause sections reading it
  let fixes = {}; // fix cause → [problems it ends] (attach)

  /**
   * Every name a script can read, with its value now (/diagnostic "Names"): read through the
   * executor's own expression context, so it shows exactly what a script would see.
   */
  function scriptNames() {
    const { config, executor, vars, inputs } = engine;
    const x = executor.context();
    const fmt = (v) => (typeof v === 'number' && !Number.isInteger(v) ? Number(v.toFixed(3))
      : typeof v === 'string' && v.length > 60 ? `${v.slice(0, 57)}…` : v); // a syslog line: its start is enough
    const both = (...vs) => vs.map((v) => String(fmt(v))).join(' · ');
    const out = [];
    for (const p of ['hour', 'hour12', 'minute', 'second', 'dayOfWeek', 'year', 'month', 'day', 'date', 'clock']) out.push({ group: 'Time', name: `sys.time.${p}`, value: x.time[p] });
    for (const [n, v] of Object.entries(vars.snapshot())) out.push({ group: 'Variables', name: `sys.var.${n}`, value: fmt(v) });
    for (const id of Object.keys(config.inputs)) {
      out.push({ group: 'Inputs', name: `in.${id}  ·  .stale`, value: both(inputs.read(id, 'value'), inputs.read(id, 'stale')) });
    }
    const chans = Object.entries(config.channels);
    for (const [n, c] of chans) {
      if (c.conduit || c.kind === 'phone') continue;
      const s = x.channel(n);
      out.push({ group: 'Channels', name: `rm.channel.${n}.idle · priority · queueDepth`, value: both(s.idle, s.priority, s.queueDepth) });
    }
    for (const n of Object.keys(config.effectLists)) {
      const s = x.effectList(n);
      out.push({ group: 'Effect lists', name: `rm.effectList.${n}.state · active`, value: both(s.state, s.active) });
    }
    const PH = ['registered', 'calling', 'ringing', 'inCall', 'incoming'];
    const phones = chans.filter(([, c]) => c.kind === 'phone').map(([n]) => n);
    for (const ph of phones.length ? [null, ...phones] : []) {
      const s = x.sip(ph ?? undefined) ?? {};
      out.push({ group: 'Phone', name: `sip.${ph ? `${ph}.` : ''}${PH.join(' · ')}`, value: both(...PH.map((k) => Boolean(s[k]))) });
    }
    return out;
  }

  /** The engine snapshot (/api/state, /events, /diagnostic). */
  function getState() {
    const { config, cm, rm, vars, enabled, inputs } = engine;
    const sip = ctx.service('sip');
    const notifier = ctx.service('notifier');
    return {
      phone: phoneWord(sip?.phoneState()), // any phone (the first that rings / is in a call)
      phones: phoneWords(sip),
      engine: { name: config.engine.name, version: pkg.version, startedAt, uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        enabled, simulate: config.engine.simulate },
      inputs: inputs.snapshot().map((i) => ({ ...i, usedBy: usedBy.get(i.id) ?? [] })),
      causes: { ...cm.getState(), fixes },
      rm: rm.getState?.() ?? null,
      vars: vars.snapshot(),
      names: engine.executor ? scriptNames() : [],
      sip: sip?.getState() ?? null,
      mail: { enabled: Boolean(notifier?.enabled), pending: notifier?.pending?.() ?? [] },
      buttons: [...registry.buttons].map(([section, b]) => ({ section, displayName: b.displayName, group: b.group, active: b.active(),
        effectList: config.mappings[b.cause]?.effectList ?? null })),
    };
  }

  return {
    init() {
      ctx.provide('web', registry);
      ctx.provide('state', () => (engine ? getState() : null));
    },

    attach(e) {
      engine = e;
      usedBy = new Map();
      for (const [sec, c] of Object.entries(e.config.causes)) if (c.input) usedBy.set(c.input, [...(usedBy.get(c.input) ?? []), sec]);
      // fix → the problems a script switches off until it (DEACTIVATE_CAUSE <problem> UNTIL CAUSE <fix>),
      // so /diagnostic can say what a resting fix is waiting for.
      fixes = {};
      const re = /DEACTIVATE_CAUSE\s+(\S+)\s+UNTIL\s+CAUSE\s+([^\s;#]+)/gi;
      for (const list of Object.values(e.config.effectLists)) {
        for (const sub of list.subeffects) {
          for (const [, problem, fix] of String(sub.script ?? '').matchAll(re)) {
            if (!(fixes[fix] ??= []).includes(problem)) fixes[fix].push(problem);
          }
        }
      }
    },

    async start() {
      const { config, cm, rm, configDir, secretsFile } = engine;
      const log = ctx.logger;
      // Which cause section emits each cause name (first one wins), for the API and /admin.
      const sectionOf = new Map();
      for (const [sec, c] of Object.entries(config.causes)) for (const n of c.emits) if (!sectionOf.has(n)) sectionOf.set(n, sec);
      const causeList = () => [...config.causeNames].sort().map((cause) => {
        const sec = sectionOf.get(cause) ?? null;
        return { cause, section: sec, type: sec ? config.causes[sec].type : 'builtin', effectList: config.mappings[cause]?.effectList ?? null,
          effectLists: config.mappings[cause]?.effectLists ?? [] }; // all it starts, in order (the first is effectList)
      });

      // Causes marked controlButton get a /control button that fires them as real events.
      for (const [section, c] of Object.entries(config.causes)) {
        if (!c.controlButton || registry.buttons.has(section)) continue;
        const cause = c.emits[0];
        registry.buttons.set(section, {
          displayName: c.controlLabel || section, group: c.controlGroup || '', cause,
          active: () => cm.isActive(section),
          fire: async (ip) => (cm.isActive(section)
            ? fireAndReport(cm, cause, { source: `web:${ip}`, section }, { rm, config })
            : { result: 'inactive' }),
        });
      }

      // Asked at each subscription check: the box may change networks without a restart (Wi-Fi setup).
      const networks = api.subscriberNetworks
        ? api.subscriberNetworks.split(',').map((x) => x.trim()).filter(Boolean)
        : () => {
          // The networks the web listens on (decisions.md 2026-12-04: listen rows). A 0.0.0.0 row says
          // nothing about which network is "ours", and the phone segment must never be a webhook target, so
          // it adds none: set [plugin.web] subscriberNetworks for that case.
          const own = (server?.addresses?.() ?? []).map((b) => b.address).filter((a) => a !== '0.0.0.0');
          const nets = Object.values(os.networkInterfaces()).flat();
          return [...new Set(own.map((a) => subnetOf(nets.find((n) => n && n.address === a))).filter(Boolean))];
        };
      const selfAddresses = () => Object.values(os.networkInterfaces()).flat().filter((a) => a?.family === 'IPv4' || a?.family === 4).map((a) => a.address);
      subs = createSubscriptions({ stateDir: ctx.engine.stateDir, networks, selfAddresses, logger: log,
        expireAfterMs: webCfg.subscriptionExpireHours * 3600 * 1000 }); // a dead subscriber is dropped
      await subs.load();

      const configService = createConfigService({
        configDir, secretsFile, current: () => config, logger: log,
        restart: () => { log.info('engine.restartRequested', { reason: 'config saved' }); process.kill(process.pid, 'SIGTERM'); },
      });
      // HTTPS when [plugin.web] https = true (decisions.md 2026-11-24); a bad certificate stops the engine
      const tls = webCfg.https ? await loadTls({ certFile: webCfg.certFile, keyFile: webCfg.keyFile, stateDir: ctx.engine.stateDir, logger: log }) : null;
      server = createWebServer({
        tls,
        graphs: ctx.service('fileGraphs') ?? null, // the System page's Graphs card (decisions.md 2026-12-08)
        config: configService,
        // only under systemd (it starts the engine again); by hand there is nothing to bring it back
        readMixer: ctx.simulate ? null : (card) => readMixer(card),
        restart: process.env.INVOCATION_ID
          ? () => { log.info('engine.restartRequested', { reason: 'restart button' }); process.kill(process.pid, 'SIGTERM'); }
          : null,
        cfg: webCfg, registry, getState, logger: log,
        cancel: (name) => rm.cancelEffectList(name),
        clear: (name) => cm.clear(name), // a latched cause, by hand (/diagnostic)
        adminCauses: causeList,
        forceEmit: (cause, ip) => (config.causeNames.includes(cause)
          ? fireAndReport(cm, cause, { source: `admin:${ip}`, force: true }, { rm, config })
          : Promise.resolve({ result: 'unknown' })),
        api,
        subs,
        sipCredentials: ctx.service('sipCredentials'), // null: SIP plugin not loaded
        style: createStyleService({ dir: webCfg.styleDir, defaultTitle: config.engine.name || 'CEE', logger: log }),
        // GET /api/admin/discover?plugin=<id> (engine v2 item 3)
        discover: async (id) => {
          // built-ins, then third-party plugins (their own discover())
          const mf = BUILTIN_MANIFESTS.find((x) => x.id === id) ?? (await externalManifests(config)).find((x) => x.id === id && x.discover);
          return mf ? runDiscovery(mf, { config, i2c: ctx.i2c, simulate: config.engine.simulate }) : null;
        },
        getConfig: () => ({
          name: config.engine.name,
          causes: causeList(),
          effectLists: Object.fromEntries(Object.entries(config.effectLists).map(([n, l]) => [n, {
            priority: l.priority, preemptionPolicy: l.preemptionPolicy, channels: [...new Set(l.subeffects.map((x) => x.channel))],
          }])),
          channels: Object.fromEntries(Object.entries(config.channels).map(([n, c]) => [n, { kind: c.kind, plugin: c.plugin, label: c.label ?? '', ...(c.conduit ? { conduit: true } : {}) }])),
          inputs: Object.fromEntries(Object.entries(config.inputs).map(([id, i]) => [id, { kind: i.kind, plugin: i.plugin, unit: i.unit ?? '', label: i.label ?? '' }])),
          buttons: [...registry.buttons].map(([section, b]) => ({ section, displayName: b.displayName, group: b.group, cause: b.cause })),
          rest: [...registry.rests].map(([section, r]) => ({ section, method: r.method, path: `/cause/${section}` })),
          phoneStates: ['idle', 'ringing', 'inCall', 'unavailable'],
        }),
        // A real event: the emitting section's active flag and filters apply.
        fireCause: (cause, ip) => {
          if (!config.causeNames.includes(cause)) return Promise.resolve({ result: 'unknown' });
          const section = sectionOf.get(cause);
          if (section && !cm.isActive(section)) return Promise.resolve({ result: 'inactive', section });
          return fireAndReport(cm, cause, { source: `api:${ip}`, section }, { rm, config });
        },
      });
      await server.start(); // a bind failure is logged and retried, never fatal
      watcher = watchEngine({ subs, cm, rm, sip: ctx.service('sip') });
    },

    stop() {
      watcher?.stop();
      server?.stop();
    },
  };
}
