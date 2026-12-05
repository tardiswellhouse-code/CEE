// webui_button cause (spec §6, §11): a button on the web /control page. Pressing it emits
// emitCause (or the section name) with the section, so the section's active flag and the
// generic cause filters (cooldownSec, maxPerHour, …) apply. With the web server disabled the
// button simply never appears.

import { fireAndReport } from './fire-report.js';

export function create({ name, cfg, cm, web, rm = null, config = null, logger }) {
  const cause = cfg.emits[0];
  const entry = {
    displayName: cfg.displayName || name,
    group: cfg.group || '',
    cause, // the emitted cause → its mapped effect list gets a Stop button while it runs
    active: () => cm.isActive(name),
    /** → { result: 'inactive' | 'started' | 'queued' | 'unmapped' | 'suppressed' | 'pending', … } (fire-report.js) */
    async fire(ip) {
      if (!cm.isActive(name)) return { result: 'inactive' };
      return fireAndReport(cm, cause, { source: `web:${ip}`, section: name }, { rm, config });
    },
  };
  return {
    async start() {
      if (!web) return logger.info('webui.disabled', { cause: name, reason: '[web_server] enabled = false' });
      web.buttons.set(name, entry);
    },
    stop() {
      web?.buttons.delete(name);
    },
  };
}
