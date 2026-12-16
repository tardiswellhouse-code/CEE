// The engine's built-in plugins (docs/plugin-architecture.md §6). Manifests (settings schema,
// resources) are in ./manifests.js; this adds what each one does at run time. Only enabled
// plugins are created. With [engine] simulate (or --simulate) the hardware ones run on mocks.
// Services: timeSync, pwm, audio, notifier, sip, gpio, sensors, syslog, web, state.

import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createTimeSync } from '../lib/timeSync.js';
import { createDriver } from '../drivers/index.js';
import { createAudioPlayer } from '../effects/audio.js';
import { createSoundCache } from '../effects/soundCache.js';
import { applyMixer } from '../effects/mixer.js';
import { createNotifier } from '../effects/notifier.js';
import { SipManager } from '../sip/sipManager.js';
import { CredentialStore } from '../sip/credentials.js';
import { createSpeech, fixedPhrases } from '../effects/tts.js';
import { setSpeech } from '../effects/audio.js';
import path from 'node:path';
import { createGpio } from '../drivers/gpio.js';
import { createGpioOutputs } from '../drivers/gpioOut.js';
import { createSensors } from '../drivers/sensors.js';
import { createSyslogListener, sourceFilter } from '../drivers/syslog.js';
import { phoneWord } from '../web/subscriptions.js';
import { sipRuntimes } from './sip/steps.js';
import { emailRuntimes } from './email/steps.js';
import { createFileWatch } from './file/watch.js';
import { fileRuntimes } from './file/steps.js';
import { createGraphs } from './file/graph.js';
import { syslogRuntimes } from './syslog/steps.js';
import { httpRuntimes } from './http/steps.js';
import { createPop3 } from './pop3/index.js';
import * as M from './manifests.js';
import { create as motorhatCreate } from './motorhat/index.js';
import { create as videoCreate } from './video/index.js';
import { create as mqttCreate } from './mqtt/index.js';
import * as webPlugin from './web/index.js';

/** This plugin's input definitions from the loaded config: [[name, def], …]. */
const inputsOf = (ctx) => Object.entries(ctx.fullConfig.inputs ?? {})
  .filter(([, d]) => d.plugin === ctx.id).map(([id, d]) => [id.slice(ctx.id.length + 1), d]);

/** Poll fn every sec seconds (first poll at once); returns stop(). */
function every(sec, fn) {
  let timer = null;
  let stopped = false;
  const loop = () => {
    if (stopped) return;
    Promise.resolve().then(fn).finally(() => { if (!stopped) timer = setTimeout(loop, sec * 1000); });
  };
  loop();
  return () => { stopped = true; clearTimeout(timer); };
}

/** Run a program; resolves { ok, stdout } and never throws (a missing program is just not ok). */
const run = (cmd, args, timeout = 5000) => new Promise((resolve) => {
  execFile(cmd, args, { timeout }, (err, stdout) => resolve({ ok: !err, stdout: String(stdout ?? '') }));
});

/** Network up: a default route whose gateway answers ping, or is REACHABLE in the ARP table (a router that ignores ping). */
async function networkUp() {
  const r = await run('ip', ['-4', 'route', 'show', 'default']);
  const gw = /default via (\S+)/.exec(r.stdout)?.[1];
  if (!gw) return false;
  if ((await run('ping', ['-c', '1', '-W', '2', gw])).ok) return true;
  return /\bREACHABLE\b/.test((await run('ip', ['neigh', 'show', gw])).stdout);
}

/** Pi under-voltage right now (vcgencmd get_throttled bit 0); null when it can't be read (not a Pi). */
async function underVoltage() {
  const r = await run('vcgencmd', ['get_throttled']);
  const m = /throttled=0x([0-9a-f]+)/i.exec(r.stdout);
  return m ? Boolean(parseInt(m[1], 16) & 1) : null;
}

/**
 * Engine events (decisions.md 2026-12-04): a logic input that also fires sys.* causes when it changes.
 * The first reading fires only when it is the bad state (offline / low power at start-up).
 * `confirm` readings in a row are needed for a change (a single lost ping is not an outage).
 */
function watchState(ctx, { input, sec, read, confirm, good, onTrue, onFalse }) {
  const inp = ctx.input(input);
  let state = null;
  let pending = null;
  let count = 0;
  return every(sec, async () => {
    const v = await read();
    if (v === null) return inp.stale(true, 'cannot be read on this machine');
    if (state === null) {
      state = v;
      inp.update(v ? 1 : 0);
      if (v !== good) ctx.emit(v ? onTrue : onFalse);
      return;
    }
    if (v === state) { pending = null; return; }
    if (pending !== v) { pending = v; count = 0; }
    if (++count < confirm) return;
    state = v;
    pending = null;
    inp.update(v ? 1 : 0);
    ctx.emit(v ? onTrue : onFalse);
  });
}

export const system = {
  plugin: M.system,
  create(ctx) {
    let timeSync;
    let stopPoll = null;
    const stops = [];
    const soc = ctx.input('socTemp');
    let failing = false;
    let cm = null;
    ctx.emit = (name) => { ctx.logger.info('system.event', { cause: name }); cm?.emit(name, { source: 'system' }); };
    return {
      async init() {
        timeSync = createTimeSync({ required: ctx.engine.requireTimeSync, logger: ctx.logger });
        await timeSync.start();
        ctx.provide('timeSync', timeSync);
      },
      attach(engine) {
        cm = engine.cm;
      },
      start() {
        // (sys.clock.synced is fired by the engine, after sys.startup: src/engine.js)
        if (!ctx.simulate && ctx.config.networkCheckSec > 0) {
          stops.push(watchState(ctx, { input: 'network', sec: ctx.config.networkCheckSec, read: networkUp, confirm: 2,
            good: true, onTrue: 'sys.network.back', onFalse: 'sys.network.lost' }));
        }
        if (!ctx.simulate && ctx.config.powerCheckSec > 0) {
          stops.push(watchState(ctx, { input: 'underVoltage', sec: ctx.config.powerCheckSec, read: underVoltage, confirm: 1,
            good: false, onTrue: 'sys.power.low', onFalse: 'sys.power.ok' }));
        }
        stopPoll = every(ctx.config.socTempPollSec, async () => {
          if (ctx.simulate) return soc.update(45);
          try {
            const raw = await readFile('/sys/class/thermal/thermal_zone0/temp', 'utf8');
            soc.update(Math.round(Number(raw.trim()) / 100) / 10);
            failing = false;
          } catch (err) {
            if (!failing) ctx.logger.warn('system.socTempFailed', { message: err.message });
            failing = true;
            soc.stale(true, err.code === 'ENOENT' ? 'no SoC thermal zone (not a Pi?)' : err.message);
          }
        });
      },
      stop() {
        stopPoll?.();
        for (const s of stops) s();
        timeSync?.stop();
      },
    };
  },
};

export const pca9685 = {
  plugin: M.pca9685,
  create(ctx) {
    let pwm;
    return {
      async init() {
        pwm = await createDriver('pca9685', { ...ctx.config, enabled: !ctx.simulate, openBus: (n) => ctx.i2c.open(n) }, { logger: ctx.logger });
        await pwm.open();
        ctx.provide('pwm', pwm);
      },
      stop: () => pwm?.close(),
    };
  },
};

export const motorhat = {
  // Adafruit Motor HAT (src/plugins/motorhat: public plugin API only). Off in the first build
  // ([plugin.motorhat] enabled = false); the owner's second Pi has the board.
  plugin: M.motorhat,
  create: motorhatCreate,
};

export const mqtt = {
  // MQTT (src/plugins/mqtt: public plugin API only). Off by default; provisional (no broker on the bench).
  plugin: M.mqtt,
  create: mqttCreate,
};

export const video = {
  // HDMI screen (src/plugins/video: public plugin API only). Off by default.
  plugin: M.video,
  create: videoCreate,
};

export const alsa = {
  plugin: M.alsa,
  create(ctx) {
    let cache = null;
    return {
      async init() {
        const a = ctx.config;
        // Each output's mixer (throws → engine won't start: an unknown amp level is worse than none).
        if (!ctx.simulate) for (const r of a.sound) await applyMixer({ card: r.card, mixer: r.mixer, channel: r.key, logger: ctx.logger });
        // Head cache, shared by every output: warmed in the background; simulated → none.
        if (!ctx.simulate && a.cacheSeconds > 0) {
          cache = createSoundCache({ soundDir: ctx.engine.soundDir, seconds: a.cacheSeconds, logger: ctx.logger });
          cache.warm().catch((err) => ctx.logger.warn('audio.cacheError', { message: err.message }));
        }
        // One player per output; a PLAY goes to the one its sub-effect's channel names.
        const players = new Map(a.sound.map((r) => [r.key, createAudioPlayer({ enabled: !ctx.simulate, device: r.device,
          soundDir: ctx.engine.soundDir, headroomDb: r.mixHeadroomDb, bufferBytes: r.soxBufferBytes, cache, logger: ctx.logger })]));
        const first = players.values().next().value;
        ctx.provide('audio', { play: (step, label = {}) => (players.get(label.channel) ?? first).play(step, label) });
      },
      stop: () => cache?.close(),
    };
  },
};

// Email (decisions.md 2026-12-04; was smtp + pop3): per account row a notifier (its own spool,
// <stateDir>/mail/<account>) and, with inbox = true, a POP3 check publishing email.<account>. The first
// account takes over what the single-account plugins left: the spool <stateDir>/mail/*.json and
// pop3-seen.json (so old mail is neither lost nor fired again).
export const email = {
  plugin: M.email,
  create(ctx) {
    const notifiers = new Map();
    const pops = [];
    const accounts = ctx.config.account ?? [];
    const contacts = new Map((ctx.config.contact ?? []).map((c) => [c.key, c.address]));
    const stateDir = ctx.engine.stateDir;
    return {
      async init() {
        for (const [i, a] of accounts.entries()) {
          // Simulated: mail is logged (email.skipped), never sent or spooled.
          const n = createNotifier({
            smtp: { host: a.smtpHost, port: a.smtpPort, user: a.user || M.bareAddress(a.address), from: a.address, password: a.password,
              spoolMaxAgeHours: ctx.config.spoolMaxAgeHours, enabled: !ctx.simulate },
            stateDir, spoolDir: stateDir ? path.join(stateDir, 'mail', a.key) : null,
            adoptDir: i === 0 && stateDir ? path.join(stateDir, 'mail') : null,
            logger: ctx.logger.child ? ctx.logger.child({ account: a.key }) : ctx.logger,
          });
          await n.start(); // resumes mail a previous run could not deliver
          notifiers.set(a.key, n);
        }
        // The System page's mail queue: every account's, each message with its account.
        ctx.provide('notifier', {
          enabled: !ctx.simulate && notifiers.size > 0,
          pending: () => [...notifiers].flatMap(([k, n]) => n.pending().map((e) => ({ ...e, account: k }))),
        });
      },
      attach({ executor }) {
        for (const [kind, rt] of Object.entries(emailRuntimes({ notifiers, contacts }))) executor.registerStepRuntime(kind, rt);
      },
      async start() {
        const starts = [];
        accounts.forEach((a, i) => {
          if (!a.inbox) return;
          const p = createPop3({
            cfg: { host: a.popHost, port: a.popPort, tls: a.popTls, user: a.user || M.bareAddress(a.address), password: a.password, pollSec: a.pollSec, maxBodyChars: a.maxBodyChars },
            stateDir, seenFile: `pop3-seen-${a.key}.json`, adoptSeen: i === 0 ? 'pop3-seen.json' : null,
            input: ctx.input(a.key), logger: ctx.logger, simulate: ctx.simulate,
          });
          pops.push(p);
          starts.push(Promise.resolve(p.start()).catch((err) => ctx.logger.error('pop3.startFailed', { account: a.key, message: err.message })));
        });
        await Promise.all(starts);
      },
      stop() {
        for (const p of pops) p.stop();
        for (const n of notifiers.values()) n.stop(); // undelivered mail stays in the spool for the next start
      },
    };
  },
};

export const sip = {
  plugin: M.sip,
  create(ctx) {
    let manager = null;
    let stopPoll = null;
    const phoneInputs = new Map(); // phone name → its sip.<name> input; last word sent
    const last = new Map();
    return {
      init() {
        const phones = Object.entries(ctx.fullConfig.causes).filter(([, c]) => c.type === 'sip_phone').map(([name, c]) => ({ name, ...c }));
        // Simulated: no SIP socket (the Pi's address doesn't exist on a PC); SIP steps log sip.unavailable.
        manager = ctx.simulate ? null
          : new SipManager({ sip: { ...ctx.config, enabled: true }, logger: ctx.logger, phones, soundDir: ctx.engine.soundDir, stateDir: ctx.engine.stateDir });
        for (const p of ctx.config.phone) phoneInputs.set(p.key, ctx.input(p.key));
        // Phone passwords for /config: the manager's store; simulated, one in memory only.
        const creds = manager?.creds ?? new CredentialStore({ file: null, realm: ctx.config.realm || 'cee', logger: ctx.logger });
        ctx.provide('sipCredentials', { realm: creds.realm, aors: () => creds.setAors(), set: (aor, pw) => creds.set(aor, pw), persistent: Boolean(manager),
          trunks: () => creds.setTrunks(), setTrunk: (name, pw) => (manager ? manager.setTrunkPassword(name, pw) : creds.setTrunk(name, pw)) });
        ctx.provide('sip', manager);
      },
      attach({ executor, cm }) {
        if (manager) manager.cm = cm;
        const steps = sipRuntimes(manager, { ivrs: ctx.fullConfig.ivrs ?? {} });
        for (const [kind, rt] of Object.entries(steps.runtimes)) executor.registerStepRuntime(kind, rt);
        executor.setMetaPlayer(steps.metaPlayer);
        executor.onRunEnd(steps.onRunEnd);
        if (manager) executor.setExpressionSource('sip', (phone) => manager.phoneState(phone));
      },
      async start() {
        if (manager) await manager.start(); // throws (engine won't start) if the SIP port can't be bound
        // sip.<phone>: an event each time that phone's state word changes.
        stopPoll = every(0.25, () => {
          for (const [name, input] of phoneInputs) {
            const word = phoneWord(manager?.phoneState(name));
            if (word === last.get(name)) continue;
            input.event({ value: word, initial: !last.has(name) });
            last.set(name, word);
          }
        });
      },
      stop() {
        stopPoll?.();
        manager?.stop();
      },
    };
  },
};

export const gpio = {
  plugin: M.gpio,
  create(ctx) {
    let g;
    let out;
    const pins = [];
    return {
      async init() {
        g = createGpio({ enabled: !ctx.simulate, chip: ctx.config.chip, logger: ctx.logger });
        ctx.provide('gpio', g);
        // output / pwm pins: channels the Outputs module drives through this (outputs.js routes by plugin)
        out = createGpioOutputs({ chip: ctx.config.chip, logger: ctx.logger, mock: ctx.simulate });
        await out.open(Object.values(ctx.fullConfig.channels ?? {}).filter((c) => c.plugin === 'gpio'));
        ctx.provide('gpioOut', out);
        // Each input pin: logical level (activeState LOW inverts) published as 0 / 1. Opened here,
        // before the rules start, so they seed from the level found at start.
        for (const [name, def] of inputsOf(ctx)) {
          const h = ctx.input(name);
          const logical = (raw) => (def.activeState === 'LOW' ? 1 - raw : raw);
          const pin = g.input({ pin: def.pin, bias: def.bias, debounceMs: def.debounceMs });
          pin.on('change', (raw) => {
            ctx.logger.debug('gpio.level', { input: h.id, pin: def.pin, value: logical(raw) });
            h.update(logical(raw));
          });
          const level = logical(await pin.start());
          ctx.logger.info('gpio.initial', { input: h.id, pin: def.pin, value: level, activeState: def.activeState });
          h.update(level);
          pins.push(pin);
        }
      },
      async stop() {
        for (const p of pins) p.stop();
        await out?.close(); // after the engine wrote the safe state
      },
    };
  },
};

export const onewire = {
  plugin: M.onewire,
  create(ctx) {
    let sensors;
    let stopPoll = null;
    const failing = new Set();
    return {
      init() {
        sensors = createSensors({ onewireEnabled: !ctx.simulate });
        ctx.provide('sensors', sensors);
      },
      start() {
        // One poll of every device per pollSec, shared by every rule on it.
        const devices = inputsOf(ctx).map(([name, def]) => ({ def, h: ctx.input(name) }));
        stopPoll = every(ctx.config.pollSec, async () => {
          for (const { def, h } of devices) {
            try {
              const c = await sensors.read('ds18b20', def.device);
              h.update(Math.round((c + def.offset) * 1000) / 1000);
              if (failing.delete(h.id)) ctx.logger.info('onewire.readRecovered', { input: h.id, device: def.device });
            } catch (err) {
              ctx.logger[failing.has(h.id) ? 'debug' : 'warn']('onewire.readFailed', { input: h.id, device: def.device, message: err.message });
              failing.add(h.id);
              h.stale(true, err.message);
            }
          }
        });
      },
      stop: () => stopPoll?.(),
    };
  },
};

export const file = {
  plugin: M.file,
  create(ctx) {
    const watches = [];
    return {
      init() {
        // The System page's Graphs card (decisions.md 2026-12-08).
        ctx.provide('fileGraphs', createGraphs({ writeDir: ctx.config.writeDir, rows: ctx.config.graph ?? [] }));
      },
      attach({ executor }) {
        const rt = fileRuntimes({ writeDir: ctx.config.writeDir, simulate: ctx.simulate, logger: ctx.logger });
        for (const [kind, r] of Object.entries(rt)) executor.registerStepRuntime(kind, r);
      },
      start() {
        for (const [name, def] of inputsOf(ctx)) {
          const w = createFileWatch({ def, input: ctx.input(name), logger: ctx.logger });
          w.start();
          watches.push(w);
        }
      },
      stop() {
        for (const w of watches) w.stop();
      },
    };
  },
};

export const syslog = {
  plugin: M.syslog,
  create(ctx) {
    let listener;
    let out = null;
    const h = ctx.input('messages');
    const sources = (ctx.config.source ?? []).map((s) => ({ h: ctx.input(s.key), pass: sourceFilter(s) }));
    return {
      attach({ executor }) {
        out = syslogRuntimes({ cfg: ctx.config, simulate: ctx.simulate, logger: ctx.logger });
        executor.registerStepRuntime('syslogSend', out.syslogSend);
      },
      init() {
        // Simulated: no socket (the input exists; nothing arrives).
        listener = createSyslogListener({ enabled: !ctx.simulate, listen: ctx.config.listen, logger: ctx.logger });
        // syslog.messages: one event per line { value: text, text, address, severity (0–7 or null), facility,
        // hostname, app }; syslog.<source>: the lines its row picks (decisions.md 2026-12-04).
        listener.subscribe((msg) => {
          const ev = { value: msg.text, ...msg };
          h.event(ev);
          for (const s of sources) if (s.pass(msg)) s.h.event(ev);
        });
        ctx.provide('syslog', listener);
      },
      start: () => listener.start(),
      stop() {
        listener?.stop();
        out?.close();
      },
    };
  },
};

export const http = {
  plugin: M.http,
  create(ctx) {
    return {
      attach({ executor }) {
        const rt = httpRuntimes({ cfg: ctx.config, simulate: ctx.simulate, logger: ctx.logger });
        for (const [kind, r] of Object.entries(rt)) executor.registerStepRuntime(kind, r);
      },
    };
  },
};

export const web = { plugin: M.web, create: webPlugin.create };

export const tts = {
  plugin: M.tts,
  create(ctx) {
    let speech = null;
    return {
      init() {
        const cfg = { ...ctx.config, defaultVoice: ctx.config.defaultVoice || ctx.config.voice[0]?.key || '' };
        speech = createSpeech({ config: cfg, cacheDir: ctx.engine.stateDir ? path.join(ctx.engine.stateDir, 'tts') : null,
          simulate: ctx.simulate, logger: ctx.logger });
        setSpeech(speech);
        ctx.provide('tts', speech);
      },
      start() {
        // Fixed phrases rendered in the background, so the first PLAY "…" needs no wait.
        speech.prune().then(() => speech.prerender(fixedPhrases(ctx.fullConfig)))
          .catch((err) => ctx.logger.warn('tts.prerenderFailed', { message: err.message }));
      },
      stop() {
        setSpeech(null);
      },
    };
  },
};

export const BUILTIN_PLUGINS = [system, gpio, onewire, file, pca9685, motorhat, video, alsa, tts, email, sip, syslog, http, mqtt, web];
