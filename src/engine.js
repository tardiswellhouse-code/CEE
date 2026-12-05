// CEE (cause-and-effect engine) entry point.
//
// Loads and validates the config, opens the drivers selected by each module's `enabled` flag,
// then waits for SIGTERM/SIGINT and shuts down cleanly. Causes and effects come in later steps.
//
// Usage: node src/engine.js --config <dir> [--secrets <file>] [--once] [--simulate]
//                           [--log-level DEBUG|INFO|WARN|ERROR]
//        --simulate runs every hardware plugin on simulated hardware (PC development), whatever
//        [engine] simulate says.
//        --config may also come from the CEE_CONFIG_DIR environment variable (TARDIS_CONFIG_DIR still works).
//        --secrets defaults to /etc/cee/secrets.ini (optional file; /etc/tardis/secrets.ini if only that exists).

import { parseArgs } from 'node:util';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import { createLogger } from './lib/logger.js';
import { loadConfig, ConfigError, DEFAULT_SECRETS_FILE } from './core/configLoader.js';
import { CauseManager } from './core/causeManager.js';
import { ResourceManager } from './core/resourceManager.js';
import { EffectExecutor } from './core/effectExecutor.js';
import { Variables } from './core/variables.js';
import { Outputs } from './effects/outputs.js';
import { createCausePlugins } from './causes/index.js';
import { createPluginHost } from './core/pluginHost.js';
import { createI2cService } from './core/i2cBus.js';
import { BUILTIN_PLUGINS } from './plugins/builtin.js';
import { createInputs } from './core/inputs.js';
import { importPlugin } from './core/externalPlugins.js';

/** Upper bound for shutdown work; must stay below systemd TimeoutStopSec. */
const SHUTDOWN_TIMEOUT_MS = 5000;

/**
 * Start the engine. Resolves once started; `done` resolves when it has stopped.
 * Throws ConfigError (with every problem listed) if the config is invalid.
 * @param {{configDir: string, secretsFile?: string|null, logger: ReturnType<typeof createLogger>,
 *          simulate?: boolean, rmStub?: object}} opts   rmStub: test hook
 */
export async function startEngine({ configDir, secretsFile = DEFAULT_SECRETS_FILE, logger, rmStub, simulate }) {
  const log = logger;
  const resolvedConfig = path.resolve(configDir);

  const st = await stat(resolvedConfig).catch((err) => {
    throw new Error(`config directory not found: ${resolvedConfig}`, { cause: err });
  });
  if (!st.isDirectory()) throw new Error(`config path is not a directory: ${resolvedConfig}`);

  log.info('engine.start', {
    version: pkg.version,
    node: process.version,
    pid: process.pid,
    platform: `${process.platform}/${process.arch}`,
    configDir: resolvedConfig,
  });

  const config = await loadConfig(resolvedConfig, { secretsFile, simulate });
  for (const w of config.warnings) log.warn('config.warning', w);
  log.info('config.loaded', {
    channels: Object.keys(config.channels).length,
    inputs: Object.keys(config.inputs).length,
    causes: Object.keys(config.causes).length,
    effectLists: Object.keys(config.effectLists).length,
    mappings: Object.keys(config.mappings).length,
  });

  // Hardware and services are plugins (docs/plugin-architecture.md): init → core → attach →
  // cause plugins → start.
  const i2c = createI2cService({ logger: log, mock: config.engine.simulate });
  const inputs = createInputs({ config, logger: log });
  // Enabled third-party plugins (already imported by the loader; import() is cached).
  const external = await Promise.all(config.externalPlugins.filter((p) => p.loaded).map((p) => importPlugin(p)));
  for (const p of config.externalPlugins) log.info('plugin.external', { id: p.id, version: p.version, loaded: p.loaded, problem: p.problem });
  const host = createPluginHost({ modules: [...BUILTIN_PLUGINS, ...external], config, logger: log, i2c, inputs });
  // [engine] bootDelaySec (decisions.md 2026-12-04): wait before any plugin opens its hardware — for a
  // device that is slow to appear after power-up (a USB sound card, a board on the network).
  if (config.engine.bootDelaySec > 0) {
    log.info('engine.bootDelay', { seconds: config.engine.bootDelaySec });
    await new Promise((resolve) => setTimeout(resolve, config.engine.bootDelaySec * 1000));
  }
  await host.init();
  const svc = (n) => host.service(n);
  const timeSync = svc('timeSync');

  const outputs = new Outputs({ config, pwm: svc('pwm'), drivers: { gpio: svc('gpioOut'), ...host.outputDrivers() }, logger: log });
  await outputs.applySafeState(); // known state after a crash/restart too (A9)
  const vars = new Variables();
  const executor = new EffectExecutor({ config, outputs, audio: svc('audio'), vars, inputs, logger: log });
  const rm = rmStub ?? new ResourceManager({ config, runner: executor, logger: log });
  const causeManager = new CauseManager({ config, rm, logger: log, timeSync, vars, inputs });
  executor.attach({ rm, cm: causeManager });
  // ENGINE_RESTART (decisions.md 2026-12-04): exit as on SIGTERM; systemd starts the engine again.
  // Not under systemd (a PC, the tests): nothing would bring it back, so the step only warns.
  executor.restartEngine = process.env.INVOCATION_ID && !config.engine.simulate
    ? (label) => { log.info('engine.restartRequested', { reason: 'ENGINE_RESTART', ...label }); setTimeout(() => process.kill(process.pid, 'SIGTERM'), 0); }
    : null;
  causeManager.on('cause', (name) => rm.causeHappened?.(name)); // UNTIL CAUSE terminates

  const enabled = host.plugins.map((p) => p.id);
  await host.attach({ config, cm: causeManager, rm, executor, vars, inputs, configDir, secretsFile, enabled });
  const causes = createCausePlugins({ config, cm: causeManager, rm, timeSync, vars, inputs, web: svc('web'), logger: log });

  log.info('engine.ready', { mode: config.engine.simulate ? 'simulated' : 'hardware', plugins: enabled });
  await causes.start(); // initial input levels are read before anything fires
  await host.start(); // sockets (SIP, syslog, web) after the cause plugins have subscribed
  causeManager.emit('sys.startup', { source: 'engine' });
  await causeManager.drain();

  let stopping = null;
  let resolveDone;
  const done = new Promise((resolve) => (resolveDone = resolve));
  // sys.clock.synced (decisions.md 2026-12-04): once per start, when the clock is right — after sys.startup.
  timeSync?.whenSynced().then(() => { if (!stopping) causeManager.emit('sys.clock.synced', { source: 'engine' }); });

  async function stop(reason) {
    if (stopping) return stopping; // idempotent: second signal waits for the first
    stopping = (async () => {
      log.info('engine.stopping', { reason });
      causes.stop(); // no new input events from here on
      causeManager.emit('sys.shutdown', { source: 'engine' });
      await causeManager.drain();
      causeManager.stop();
      rm.stopAll?.();
      executor.shutdown();
      await outputs.applySafeState(); // per-channel safeValue (A9, decisions.md 2026-11-16)
      await host.stop(); // plugins in reverse order (sockets, mail, PWM board, time sync)
      await i2c.closeAll();
      log.info('engine.shutdown', { reason, uptimeSec: Math.round(process.uptime()) });
      resolveDone();
    })();
    return stopping;
  }

  return { stop, done, config, causeManager, rm, executor, outputs, vars, causes, host, inputs,
    pwm: svc('pwm'), gpio: svc('gpio'), sensors: svc('sensors'), sipManager: svc('sip'), getState: svc('state') };
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: 'string', default: process.env.CEE_CONFIG_DIR ?? process.env.TARDIS_CONFIG_DIR },
      secrets: { type: 'string', default: DEFAULT_SECRETS_FILE },
      once: { type: 'boolean', default: false },
      simulate: { type: 'boolean', default: false },
      'log-level': { type: 'string', default: 'INFO' },
    },
    strict: true,
  });

  const log = createLogger({ level: values['log-level'] });

  process.on('uncaughtException', (err) => {
    log.error('error', { kind: 'uncaughtException', err });
    process.exit(1); // spec §4.4: never continue after an unhandled exception
  });
  process.on('unhandledRejection', (err) => {
    log.error('error', { kind: 'unhandledRejection', err });
    process.exit(1);
  });

  if (!values.config) {
    log.error('engine.error', { message: 'no config directory: pass --config <dir> or set TARDIS_CONFIG_DIR' });
    process.exitCode = 2;
    return;
  }

  let engine;
  try {
    engine = await startEngine({ configDir: values.config, secretsFile: values.secrets, logger: log,
      simulate: values.simulate ? true : undefined });
  } catch (err) {
    if (err instanceof ConfigError) {
      for (const e of err.errors) log.error('config.error', e);
      log.error('engine.error', { message: `config rejected: ${err.errors.length} error(s)` });
    } else {
      log.error('engine.error', { message: err.message, err });
    }
    process.exitCode = 1;
    return;
  }

  const shutdown = (reason) => {
    const timer = setTimeout(() => {
      log.error('engine.shutdown.timeout', { reason, timeoutMs: SHUTDOWN_TIMEOUT_MS });
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    timer.unref();
    engine.stop(reason);
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  if (values.once) shutdown('once');

  // Keep the process alive until stopped (no other handles exist yet in the skeleton).
  const keepAlive = setInterval(() => {}, 1 << 30);
  await engine.done;
  clearInterval(keepAlive);
  // Everything is released by now, but a client's open connection (a browser's /events stream)
  // can keep the event loop alive past the shutdown timeout — systemd then saw exit 1 and
  // marked the service failed (bench 2026-11-17). Exit once stdout has drained.
  process.stdout.write('', () => process.exit(process.exitCode ?? 0));
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
