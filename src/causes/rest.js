// rest cause (spec §6, §31): GET or POST /cause/<section> on the web server fires emitCause (or
// the section name) — for curl, scripts, Home Assistant. POST (the default) needs
// Content-Type: application/json, so another web page can't fire it from a browser; a GET cause
// can be fired by any link or image a browser loads (documented, the owner's choice per cause).

import { fireAndReport } from './fire-report.js';

export function create({ name, cfg, cm, web, rm = null, config = null, logger }) {
  const cause = cfg.emits[0];
  const entry = {
    method: cfg.httpMethod,
    /** → { result: 'inactive' | 'started' | 'queued' | 'unmapped' | 'suppressed' | 'pending', … } (fire-report.js) */
    async fire(ip) {
      if (!cm.isActive(name)) return { result: 'inactive' };
      return fireAndReport(cm, cause, { source: `rest:${ip}`, section: name }, { rm, config });
    },
  };
  return {
    async start() {
      if (!web) return logger.info('rest.disabled', { cause: name, reason: '[web_server] enabled = false' });
      web.rests.set(name, entry);
    },
    stop() {
      web?.rests.delete(name);
    },
  };
}
