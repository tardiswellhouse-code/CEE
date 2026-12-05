// Fire a cause and report what became of it, for callers that answer someone (web buttons, REST,
// the external API): emit, wait for the Cause Manager to process it, then compare its per-cause
// counters and look at the mapped effect list.
//   { result: 'started', effectList }                 the list is running
//   { result: 'queued', effectList, blockedBy }       the list waits for channels another list holds
//                                                      (blockedBy: [{ channel, heldBy: ['list#i', …] }])
//   { result: 'unmapped' }                            nothing is mapped to the cause
//   { result: 'suppressed', reason, effectList? }     a filter dropped it (cooldown, rateLimit,
//                                                      idempotent, timeMask, effectListCooldown, …)
//   { result: 'pending' }                             held by settleSec / countN, may fire later
// Without { rm, config } a fired cause is just { result: 'started' }.

export async function fireAndReport(cm, cause, info, { rm = null, config = null } = {}) {
  const before = snapshot(cm, cause);
  cm.emit(cause, info);
  if (!cm.drain || !cm.stats) return { result: 'started' }; // minimal Cause Manager (tests)
  await cm.drain();
  const after = snapshot(cm, cause);
  const effectList = config?.mappings?.[cause]?.effectList ?? undefined;
  if (after.fired > before.fired) return listOutcome(effectList, rm, config);
  if (after.unmapped > before.unmapped) return { result: 'unmapped' };
  for (const [reason, n] of Object.entries(after.suppressed)) {
    if (n > (before.suppressed[reason] ?? 0)) return { result: 'suppressed', reason, ...(effectList ? { effectList } : {}) };
  }
  return { result: 'pending' };
}

function listOutcome(effectList, rm, config) {
  if (!effectList || !rm) return { result: 'started', ...(effectList ? { effectList } : {}) };
  if (rm.effectList(effectList).state !== 'waiting') return { result: 'started', effectList };
  // Waiting: which of its channels are held, and by whom.
  const mine = new Set((config.effectLists[effectList]?.subeffects ?? []).map((s) => s.channel).filter((c) => !config.channels?.[c]?.conduit));
  const channels = rm.getState?.().channels ?? {};
  const blockedBy = [...mine]
    .map((channel) => ({ channel, heldBy: (channels[channel]?.holders ?? []).map((h) => h.sub) }))
    .filter((b) => b.heldBy.length);
  return { result: 'queued', effectList, blockedBy };
}

function snapshot(cm, cause) {
  const s = cm.stats?.get?.(cause);
  return { fired: s?.fired ?? 0, unmapped: s?.unmapped ?? 0, suppressed: { ...(s?.suppressed ?? {}) } };
}
