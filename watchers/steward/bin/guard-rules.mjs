export const DEFAULT_STOP_AFTER = 11;

export function stopCycle(rounds) {
  const resumeIndex = rounds.findLastIndex(({ type }) => type === 'resume');
  const pushes = rounds.slice(resumeIndex + 1)
    .filter(({ type, before_classification }) => type === 'push' && before_classification === '要修');
  return { cycle: rounds[resumeIndex]?.id ?? 'initial', pushes };
}

export function decideStop({ pushes, state, stopAfter = DEFAULT_STOP_AFTER }) {
  if (state?.classification !== '要修' || state.halted) return null;
  const latest = pushes.at(-1);
  if (pushes.length < stopAfter || latest?.after_head !== state.head) return null;
  return { count: pushes.length, pushId: latest.id };
}
