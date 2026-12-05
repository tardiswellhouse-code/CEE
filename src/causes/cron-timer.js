// cron cause (spec §6.3, §23; decisions.md 2026-11-14: nothing scheduled before NTP sync).
// Checks the schedule once per wall-clock second on a timer aligned to the second. If the
// timer wakes late (busy loop) the skipped seconds are checked too, up to 5 s; a bigger jump
// (clock stepped by NTP) only checks the current second, so nothing fires in a burst.
// probability: expression over sys.* evaluated at each match; oneShot deactivates the section.

import { parseCron } from '../core/cron.js';

const MAX_CATCHUP_SEC = 5;

export function create({ name, cfg, cm, timeSync, vars, inputs = null, logger, clock = () => new Date() }) {
  const schedule = parseCron(cfg.schedule);
  const cause = cfg.emits[0];
  let timer = null;
  let stopped = false;
  let lastSec = null;

  function ctx(d) {
    const h = d.getHours();
    return {
      t: 0,
      time: { hour: h, hour12: h % 12 || 12, minute: d.getMinutes(), second: d.getSeconds(), dayOfWeek: d.getDay() },
      var: (n) => vars.get(n),
      channel: () => ({}),
      effectList: () => ({}),
      env: () => 0,
      input: (id, prop) => inputs?.read(id, prop) ?? (prop === 'stale' ? true : 0),
    };
  }

  function fire(d) {
    if (!cm.isActive(name)) return;
    const p = Number(cfg.probabilityExpr.fn(ctx(d)));
    if (!(Math.random() < p)) {
      logger.debug('cron.skipped', { cause: name, probability: p });
      return;
    }
    cm.emit(cause, { source: name, section: name });
    if (cfg.oneShot) {
      cm.deactivate(name);
      stop();
    }
  }

  function check() {
    timer = null;
    if (stopped) return;
    const nowMs = clock().getTime();
    const sec = Math.floor(nowMs / 1000);
    const from = lastSec !== null && sec - lastSec <= MAX_CATCHUP_SEC ? lastSec + 1 : sec;
    for (let s = from; s <= sec; s++) {
      const d = new Date(s * 1000);
      if (schedule.matches(d)) fire(d);
    }
    lastSec = sec;
    schedule_();
  }

  function schedule_() {
    if (stopped) return;
    const ms = clock().getTime();
    timer = setTimeout(check, 1000 - (ms % 1000) + 2);
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
  }

  return {
    async start() {
      if (!timeSync.isSynced()) logger.info('cron.waitingForTimeSync', { cause: name });
      timeSync.whenSynced().then(() => {
        if (stopped) return;
        lastSec = Math.floor(clock().getTime() / 1000);
        logger.debug('cron.started', { cause: name, schedule: cfg.schedule });
        schedule_();
      });
    },
    stop,
  };
}
