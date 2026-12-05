// Cause host: creates one runner per [cause.*] section and starts/stops them together.
// logic / value / event rules read inputs from the inputs registry (src/core/inputs.js).
// Plugins emit through the Cause Manager with { source: section, section } so the section's
// active flag applies. virtual and sip_phone causes need no plugin (the SIP manager matches
// dialPatterns itself). webui_button / rest register with the web server (src/web/server.js).

import * as cronTimer from './cron-timer.js';
import * as logicFunction from './logic-function.js';
import { createLogic, createValue, createEvent } from './rules.js';
import * as webuiButton from './webui-button.js';
import * as restCause from './rest.js';

const PLUGINS = {
  logic: { create: createLogic },
  value: { create: createValue },
  event: { create: createEvent },
  cron: cronTimer,
  logic_function: logicFunction,
  webui_button: webuiButton,
  rest: restCause,
};
const NOT_YET = new Set();

/**
 * @param {{config, cm, inputs, timeSync, vars, web, logger, clock?: () => Date}} deps
 */
export function createCausePlugins(deps) {
  const { config, logger } = deps;
  const plugins = [];
  for (const [name, cfg] of Object.entries(config.causes)) {
    const mod = PLUGINS[cfg.type];
    if (mod) {
      plugins.push({ name, type: cfg.type, plugin: mod.create({ ...deps, name, cfg, logger: logger.child({ cause: name }) }) });
    } else if (NOT_YET.has(cfg.type)) {
      logger.info('cause.notRunning', { cause: name, type: cfg.type, reason: 'plugin arrives with a later step' });
    }
  }

  return {
    plugins,
    /** Start all plugins; a plugin that fails to start is logged and the rest carry on. */
    async start() {
      await Promise.all(plugins.map(async (p) => {
        try {
          await p.plugin.start();
        } catch (err) {
          logger.error('cause.startFailed', { cause: p.name, type: p.type, message: err.message });
        }
      }));
      logger.info('causes.started', { plugins: plugins.length });
    },
    stop() {
      for (const p of plugins) {
        try {
          p.plugin.stop();
        } catch (err) {
          logger.error('cause.stopFailed', { cause: p.name, err });
        }
      }
    },
  };
}
