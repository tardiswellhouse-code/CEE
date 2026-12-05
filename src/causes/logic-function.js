// logic_function cause (decisions.md 2026-11-18; replaces and_gate and retrigger_timer).
// Watches other causes (condition.N: cause, count, negate) and combines them:
//   and       every condition met                    → emitOnMatch at once
//   or        any condition met                      → emitOnMatch at once
//   xor       exactly one condition met              ┐
//   nand      not every condition met                ├ decided when the window closes
//   nor       no condition met                       ┘ (windowSec > 0)
//   sequence  the conditions happened in the listed order within windowSec → emitOnMatch
//   retrigger the first watched cause → emitOnStart; each one keeps it going holdSec more;
//             quiet for holdSec → emitOnExpire (PIR occupancy)
// A condition is met when its cause was seen at least `count` times in the window (negate: fewer).
// and / or count over a moving window: the last windowSec, whenever that is. The no-match timer
// runs from activation (or the last reset); when it closes without a match → emitOnNoMatch, then
// a new period (and / or keep events still inside the moving window; the others start empty). After a match: resetOnEmit ? new window : deactivate the
// section. windowSec = 0 (and / or only): no window, nothing expires. While the section is
// inactive everything is ignored; (re)activation clears all state.

const AT_CLOSE = new Set(['xor', 'nand', 'nor']);

export function create({ name, cfg, cm, logger, now = () => performance.now() }) {
  const fn = cfg.function;
  const watched = new Set(cfg.condition.map((c) => c.cause));
  const stamps = new Map([...watched].map((c) => [c, []]));
  const windowMs = (cfg.windowSec ?? 0) * 1000;
  const emit = (cause) => cause && cm.emit(cause, { source: name, section: name });
  let timer = null;
  let seqIndex = 0; // sequence: next condition expected
  let hold = null; // retrigger: the running hold

  const clear = () => {
    for (const list of stamps.values()) list.length = 0;
    seqIndex = 0;
  };
  const met = (c) => {
    const n = stamps.get(c.cause).length;
    return c.negate ? n < c.count : n >= c.count;
  };
  function restartWindow() {
    clearTimeout(timer);
    timer = null;
    if (windowMs > 0 && fn !== 'retrigger' && cm.isActive(name)) timer = setTimeout(onWindowClose, windowMs);
  }
  function matched() {
    logger.debug('logicFunction.match', { cause: name, function: fn });
    emit(cfg.emitOnMatch);
    if (cfg.resetOnEmit) {
      clear();
      restartWindow();
    } else {
      clearTimeout(timer);
      timer = null;
      cm.deactivate(name);
    }
  }
  function onWindowClose() {
    timer = null;
    if (!cm.isActive(name)) return;
    const n = cfg.condition.filter(met).length;
    const all = n === cfg.condition.length;
    const ok = fn === 'xor' ? n === 1 : fn === 'nand' ? !all : fn === 'nor' ? n === 0 : false;
    if (ok) return matched();
    logger.debug('logicFunction.noMatch', { cause: name, function: fn });
    if (fn === 'and' || fn === 'or') { // a moving window: only what has aged out goes
      const oldest = now() - windowMs;
      for (const list of stamps.values()) while (list.length && list[0] <= oldest) list.shift();
    } else clear();
    emit(cfg.emitOnNoMatch);
    restartWindow();
  }

  function onCause(cause) {
    if (!watched.has(cause) || !cm.isActive(name)) return;
    if (fn === 'retrigger') {
      if (hold) clearTimeout(hold);
      else emit(cfg.emitOnStart);
      hold = setTimeout(() => {
        hold = null;
        logger.debug('logicFunction.expired', { cause: name });
        emit(cfg.emitOnExpire);
      }, cfg.holdSec * 1000);
      return;
    }
    const t = now();
    stamps.get(cause).push(t);
    if (windowMs > 0) for (const list of stamps.values()) while (list.length && list[0] < t - windowMs) list.shift();
    if (fn === 'sequence') {
      const want = cfg.condition[seqIndex];
      if (cause === want.cause) {
        if (stamps.get(cause).length >= want.count) {
          seqIndex++;
          for (const list of stamps.values()) list.length = 0;
          if (seqIndex === cfg.condition.length) return matched();
        }
      } else if (cfg.condition.slice(0, seqIndex + 1).some((c) => c.cause === cause) || seqIndex > 0) {
        // out of order: start again (this cause may itself begin a new sequence)
        clear();
        if (cause === cfg.condition[0].cause) onCause(cause);
      }
      return;
    }
    if (AT_CLOSE.has(fn)) return; // decided when the window closes
    const ok = fn === 'and' ? cfg.condition.every(met) : cfg.condition.some(met);
    if (ok) matched();
  }

  function onActivated(section) {
    if (section !== name) return;
    clear();
    restartWindow();
  }
  function onDeactivated(section) {
    if (section !== name) return;
    clearTimeout(timer);
    timer = null;
    if (hold) {
      clearTimeout(hold); // a running hold is cancelled silently
      hold = null;
    }
  }

  return {
    async start() {
      cm.on('cause', onCause);
      cm.on('activated', onActivated);
      cm.on('deactivated', onDeactivated);
      restartWindow();
    },
    stop() {
      clearTimeout(timer);
      clearTimeout(hold);
      cm.off('cause', onCause);
      cm.off('activated', onActivated);
      cm.off('deactivated', onDeactivated);
    },
    get running() { return hold !== null; },
  };
}
