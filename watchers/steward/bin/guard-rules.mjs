export const DEFAULT_STOP_AFTER = 11;

export function stopCycle(rounds) {
  return rounds.findLast(({ type }) => type === 'resume')?.id ?? 'initial';
}

export function decideStop({ rounds, state, stopAfter = DEFAULT_STOP_AFTER }) {
  if (state?.classification !== '要修' || state.halted) return null;
  const resumeIndex = rounds.findLastIndex(({ type }) => type === 'resume');
  const pushes = rounds.slice(resumeIndex + 1)
    .filter(({ type, before_classification }) => type === 'push' && before_classification === '要修');
  const latest = pushes.at(-1);
  if (pushes.length < stopAfter || latest?.after_head !== state.head) return null;
  return { count: pushes.length, pushId: latest.id };
}
