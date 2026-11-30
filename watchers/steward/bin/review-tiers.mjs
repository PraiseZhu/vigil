export const REVIEW_TIER_RANK = Object.freeze({ none: 0, single: 1, full: 2 });
const OVERRIDES = new Map([
  ['审查:免审', 'none'],
  ['审查:单审', 'single'],
  ['审查:单审+e2e', 'full'],
]);

export function compileReviewGlob(glob) {
  if (typeof glob !== 'string' || !glob.trim() || /[\\[\]{}\x00-\x1f\x7f]/u.test(glob)) {
    throw new Error('无效 glob');
  }
  const segments = glob.split('/');
  const source = segments.map((segment, index) => {
    if (!segment || ['.', '..'].includes(segment) || (segment !== '**' && segment.includes('**'))) {
      throw new Error('无效 glob');
    }
    if (segment === '**') return index === segments.length - 1 ? '.*' : '(?:[^/]+/)*';
    return segment.split(/([*?])/).map((part) => (
      part === '*' ? '[^/]*' : part === '?' ? '[^/]' : RegExp.escape(part)
    )).join('') + (index === segments.length - 1 ? '' : '/');
  }).join('');
  return { glob, match: new RegExp(`^${source}(?![\\s\\S])`, 'su') };
}

export function classifyReviewTier({ files, events = [], policy }) {
  const entries = [...new Set(files)].map((file) => {
    const single = policy.single.find(({ match }) => match.test(file));
    const none = policy.none.find(({ match }) => match.test(file));
    if (single) return { file, tier: 'single', rule: `single: ${single.glob}` };
    if (none) return { file, tier: 'none', rule: `none: ${none.glob}` };
    return { file, tier: 'full', rule: '未命中免审或单审规则' };
  }).sort((left, right) => REVIEW_TIER_RANK[right.tier] - REVIEW_TIER_RANK[left.tier]);
  const active = new Map();
  for (const event of [...events].sort((left, right) => left.id - right.id)) {
    const label = event.label?.name;
    if (!OVERRIDES.has(label)) continue;
    if (event.event === 'unlabeled') active.delete(label);
    if (event.event === 'labeled') {
      active.delete(label);
      if (policy.labelActor && event.actor?.type === 'User'
        && typeof event.actor.login === 'string'
        && event.actor.login.toLowerCase() === policy.labelActor) active.set(label, OVERRIDES.get(label));
    }
  }
  const override = [...active.entries()].at(-1);
  return {
    tier: override?.[1] ?? entries[0]?.tier ?? 'full',
    reason: override ? `授权标签「${override[0]}」` : !entries.length ? '没有改动文件'
      : entries[0].tier === 'none' ? '所有改动文件均命中免审规则' : '按改动文件最高档',
    entries: entries.slice(0, 20),
  };
}
