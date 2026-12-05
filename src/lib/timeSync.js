// NTP time-sync gate. The Pi has no RTC: after a power cut it boots with a stale clock until
// systemd-timesyncd syncs (setup-notes §12). Time masks and cron wait for this.
//
// systemd-timesyncd creates /run/systemd/timesync/synchronized once the clock is synced; /run is
// a tmpfs, so the flag is gone after every boot (verified on the Pi 2026-11-14). We check for it
// asynchronously every few seconds — no blocking calls, no child processes.
//
// When sync isn't required ([system] requireTimeSync = false) or not on Linux (PC development),
// the clock is treated as synced from the start.

import { EventEmitter } from 'node:events';
import { access } from 'node:fs/promises';

export const TIMESYNCD_FLAG = '/run/systemd/timesync/synchronized';

/**
 * @param {object} [opts]
 * @param {boolean} [opts.required=true]
 * @param {object} [opts.logger]
 * @param {string} [opts.flagPath]
 * @param {number} [opts.pollMs=5000]
 * @param {string} [opts.platform=process.platform]
 */
export function createTimeSync({
  required = true,
  logger,
  flagPath = TIMESYNCD_FLAG,
  pollMs = 5000,
  platform = process.platform,
} = {}) {
  const events = new EventEmitter();
  let synced = !required || platform !== 'linux';
  let timer = null;
  let checking = false;
  let resolveSynced;
  const syncedPromise = new Promise((resolve) => (resolveSynced = resolve));
  if (synced) resolveSynced();

  async function check() {
    if (synced || checking) return;
    checking = true;
    try {
      await access(flagPath);
      markSynced();
    } catch {
      // not synced yet
    } finally {
      checking = false;
    }
  }

  function markSynced() {
    if (synced) return;
    synced = true;
    stop();
    logger?.info('time.synced', { source: flagPath });
    events.emit('synced');
    resolveSynced();
  }

  function start() {
    if (synced) {
      logger?.info('time.synced', { source: required ? `assumed (${platform})` : 'not required' });
      return;
    }
    logger?.info('time.waiting', { flag: flagPath, pollMs });
    timer = setInterval(check, pollMs);
    timer.unref();
    return check();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return {
    isSynced: () => synced,
    whenSynced: () => syncedPromise,
    on: (event, fn) => events.on(event, fn),
    start,
    stop,
  };
}
