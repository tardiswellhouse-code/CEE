// Plugin host (docs/plugin-architecture.md §3). A plugin is a module exporting
//   plugin = { id, name, apiVersion, needs?: [ids] }
//   create(ctx) → { init?(), attach?(engine), start?(), stop?(), reserves?() → ['gpio:17', …] }
// Lifecycle, all plugins in `needs` order (stop in reverse):
//   init    — open hardware, create services the core needs (PWM board, audio player…);
//             ctx.provide(name, service) makes them available to the engine and later plugins
//   attach  — the core exists: register step runtimes, cause types, expression sources
//   start   — bind sockets, begin watching (after the cause plugins have started)
//   stop    — release everything (engine shutdown)
// ctx = { id, config (its [plugin.<id>] settings), engine ([engine]), simulate, fullConfig, logger,
//         i2c, input(name) → publish handle for '<id>.<name>', provide(name, svc), service(name) }.
// Only enabled plugins are created (a disabled plugin is never loaded — decisions.md 2026-11-17).

export const API_VERSION = 1;

export class PluginError extends Error {}

/**
 * @param {object} o
 * @param {{ plugin: object, create: Function }[]} o.modules  plugin modules
 * @param {object} o.config     the loaded config
 * @param {object} o.logger
 * @param {object} o.i2c        the I²C bus service
 * @param {object} [o.inputs]   the inputs registry (src/core/inputs.js)
 */
export function createPluginHost({ modules, config, logger, i2c, inputs = null }) {
  const services = new Map();
  const outputDrivers = {}; // plugin id → its output driver (ctx.provideOutputs)
  const enabled = (m) => (config.plugins?.[m.plugin.id] ? config.plugins[m.plugin.id].enabled === true : true);
  const ordered = order(modules).filter(enabled);
  const instances = [];

  return {
    plugins: ordered.map((m) => m.plugin),
    service: (name) => services.get(name),
    services: () => Object.fromEntries(services),
    /** Output drivers plugins provided: { <plugin id>: { setDuty, setMotor?, setAllOff? } } (the Outputs module). */
    outputDrivers: () => ({ ...outputDrivers }),

    async init() {
      for (const m of ordered) {
        const { plugin } = m;
        const ctx = {
          id: plugin.id,
          config: config.plugins?.[plugin.id] ?? {},
          engine: config.engine ?? {},
          simulate: config.engine?.simulate === true,
          fullConfig: config,
          input: (name) => inputs.handle(`${plugin.id}.${name}`),
          logger: logger.child({ plugin: plugin.id }),
          i2c,
          provide: (name, svc) => {
            if (services.has(name)) throw new PluginError(`plugin ${plugin.id}: service '${name}' is already provided`);
            services.set(name, svc);
          },
          service: (name) => services.get(name),
          // The driver for this plugin's channels (decisions.md 2026-11-19): setDuty(ref, duty 0–4095),
          // setMotor(ref, { dir: 'forward'|'backward'|'stop', duty }) for motor channels, setAllOff().
          // ref = the channel's `ref` from provides() (or its pin / channel number).
          provideOutputs: (driver) => {
            if (outputDrivers[plugin.id]) throw new PluginError(`plugin ${plugin.id}: outputs are already provided`);
            outputDrivers[plugin.id] = driver;
          },
        };
        const inst = m.create(ctx);
        instances.push({ plugin, inst });
        await inst.init?.();
      }
      checkReservations(instances);
      logger.info('plugins.ready', { plugins: ordered.map((m) => m.plugin.id) });
    },

    async attach(engine) {
      for (const { inst } of instances) await inst.attach?.(engine);
    },

    async start() {
      for (const { inst } of instances) await inst.start?.();
    },

    async stop() {
      for (const { plugin, inst } of [...instances].reverse()) {
        try {
          await inst.stop?.();
        } catch (err) {
          logger.error('plugin.stopFailed', { plugin: plugin.id, err });
        }
      }
    },
  };
}

/** Check manifests and sort by `needs` (a plugin after the ones it needs). */
export function order(modules) {
  const byId = new Map();
  for (const m of modules) {
    const p = m?.plugin;
    if (!p?.id || typeof m.create !== 'function') throw new PluginError('a plugin module must export plugin = { id, … } and create(ctx)');
    if (!/^[a-z][a-z0-9_-]*$/.test(p.id)) throw new PluginError(`plugin id '${p.id}': lower case letters, digits, - and _ only`);
    if (p.apiVersion !== API_VERSION) throw new PluginError(`plugin ${p.id} is for plugin API ${p.apiVersion}; this engine speaks ${API_VERSION}`);
    if (byId.has(p.id)) throw new PluginError(`two plugins with the id '${p.id}'`);
    byId.set(p.id, m);
  }
  const out = [];
  const state = new Map(); // id → 'visiting' | 'done'
  const visit = (id, from) => {
    const m = byId.get(id);
    if (!m) throw new PluginError(`plugin ${from} needs '${id}', which isn't installed`);
    if (state.get(id) === 'done') return;
    if (state.get(id) === 'visiting') throw new PluginError(`plugins need each other in a circle (${from} → ${id})`);
    state.set(id, 'visiting');
    for (const n of m.plugin.needs ?? []) visit(n, id);
    state.set(id, 'done');
    out.push(m);
  };
  for (const id of byId.keys()) visit(id, id);
  return out;
}

/** Two plugins may not claim the same resource (a GPIO pin, an I²C address…). */
function checkReservations(instances) {
  const owner = new Map();
  for (const { plugin, inst } of instances) {
    for (const r of inst.reserves?.() ?? []) {
      if (owner.has(r)) throw new PluginError(`${r} is claimed by both ${owner.get(r)} and ${plugin.id}`);
      owner.set(r, plugin.id);
    }
  }
}
