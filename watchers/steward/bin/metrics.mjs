import fs from 'node:fs';
import path from 'node:path';
import { readOrders, readReceipt } from './outbox.mjs';
import { REPO } from './profile.mjs';

const SHA = /^[a-f0-9]{40}$/i;
export const MAX_GITHUB_READS = 2000;

export function pushKey(pr, id) {
  return JSON.stringify([pr, id]);
}

function checkKey(check) {
  return JSON.stringify([check.name, check.appId ?? null]);
}

const failed = (check) => check.required !== false && check.result === 'failed'
  && check.infra !== true && check.infra !== null;
const passed = (check) => check.required !== false && check.result === 'passed';

export function pushRed(before, after, { incomplete = false } = {}) {
  const previouslyPassing = new Set((before ?? []).filter(passed).map(checkKey));
  const checks = after ?? [];
  if (checks.some((check) => failed(check) && previouslyPassing.has(checkKey(check)))) return true;
  const pending = checks.some((check) => check.required !== false && (check.result === 'running'
    || (check.result === 'failed' && check.infra === null && previouslyPassing.has(checkKey(check)))));
  return !before || !after || incomplete || pending ? null : false;
}

export async function judgeGithubRed(pushes, { readChecks, maxReads = MAX_GITHUB_READS }) {
  const cache = new Map();
  let githubReadFailures = 0;
  let githubReadLimitReached = false;
  async function read(repo, sha) {
    const key = `${repo.toLowerCase()}@${sha.toLowerCase()}`;
    if (cache.has(key)) return cache.get(key);
    if (cache.size >= maxReads) {
      githubReadLimitReached = true;
      return null;
    }
    const pending = Promise.resolve().then(async () => {
      const checks = await readChecks(repo, sha);
      if (!Array.isArray(checks)) throw new Error('GitHub checks unavailable');
      return checks;
    }).catch(() => {
      githubReadFailures += 1;
      return null;
    });
    cache.set(key, pending);
    return pending;
  }

  const verdicts = [];
  for (const { repo, beforeHead, afterHead, requiredChecks } of pushes) {
    if (typeof repo !== 'string' || !REPO.test(repo)
      || typeof beforeHead !== 'string' || !SHA.test(beforeHead)
      || typeof afterHead !== 'string' || !SHA.test(afterHead)
      || !Array.isArray(requiredChecks) || !requiredChecks.length
      || requiredChecks.some((name) => typeof name !== 'string' || !name)) {
      verdicts.push(null);
      continue;
    }
    const required = new Set(requiredChecks);
    const before = (await read(repo, beforeHead))?.filter(({ name }) => required.has(name));
    const after = (await read(repo, afterHead))?.filter(({ name }) => required.has(name));
    const complete = (checks) => checks && checks.every(({ result }) => result !== 'unknown')
      && [...required].every((name) => checks.some((check) => check.name === name));
    verdicts.push(pushRed(before, after, { incomplete: !complete(before) || !complete(after) }));
  }
  return { verdicts, githubReadFailures, githubReadLimitReached };
}

export function repairPushes(rounds, observations = {}) {
  return rounds.filter(({ type, before_classification }) => type === 'push' && before_classification === '要修')
    .map((push) => {
      const observation = observations[push.id];
      const before = push.before_required_checks;
      const after = observation?.checks ?? push.after_required_checks;
      const checks = after ?? [];
      return {
        id: push.id,
        at: push.at, enteredAt: observation?.enteredAt ?? null,
        red: observation?.red === true || pushRed(before, after),
        failedChecks: checks.filter(failed).map(checkKey),
        threads: observation?.threads ?? [],
        confirmedThreads: observation?.confirmedThreads ?? [],
        reopenedThreads: observation?.reopenedThreads ?? [],
      };
    });
}

function requiredCheckNames(checks) {
  if (!Array.isArray(checks)) return null;
  const required = checks.filter((item) => item?.required !== false);
  return required.every((item) => typeof item?.name === 'string' && item.name)
    ? required.map(({ name }) => name)
    : null;
}

export function repairPushTargets({ rounds, records = [] }, { since, until, repo }) {
  const inWindow = timeWindow(since, until);
  const matches = (pr) => !repo || pr.split('#')[0] === repo.toLowerCase();
  const logs = Map.groupBy(rounds.filter(({ pr }) => matches(pr)), ({ pr }) => pr);
  const observed = new Map(records.map((record) => [record.pr, record]));
  const targets = [];
  for (const [pr, log] of logs) {
    const observations = observed.get(pr)?.observations ?? {};
    for (const push of log) {
      if (push.type !== 'push' || push.before_classification !== '要修') continue;
      const observation = observations[push.id];
      if (observation?.halted === true || observation?.baseSync === true) continue;
      if (!inWindow(push.at)) continue;
      targets.push({
        key: pushKey(pr, push.id),
        repo: pr.split('#')[0],
        beforeHead: push.before_head,
        afterHead: push.after_head,
        requiredChecks: requiredCheckNames(push.before_required_checks),
      });
    }
  }
  return targets;
}

function recurred(previous, current) {
  return Boolean(current.reopenedThreads.length || (previous && (
    current.confirmedThreads.some((id) => previous.threads.includes(id))
    || current.failedChecks.some((key) => previous.failedChecks.includes(key)))));
}

export function files(directory, pattern) {
  try {
    return fs.readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && pattern.test(entry.name))
      .map(({ name }) => path.join(directory, name)).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function parseFlags(args, allowed, booleans = []) {
  const flags = {};
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    const name = flag.startsWith('--') ? flag.slice(2) : '';
    if (booleans.includes(name)) {
      if (Object.hasOwn(flags, name)) throw new Error(`重复参数：${flag}`);
      flags[name] = true;
      continue;
    }
    const value = args[index + 1];
    if (!allowed.includes(name) || Object.hasOwn(flags, name) || !value || value.startsWith('--')) {
      throw new Error(`非法或缺值参数：${flag}`);
    }
    flags[name] = value;
    index += 1;
  }
  return flags;
}

function epoch(value) {
  if (typeof value !== 'string') return NaN;
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return NaN;
  const day = Date.parse(value.slice(0, 10));
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== value.slice(0, 10)) return NaN;
  return Date.parse(value);
}

export function timeWindow(since, until) {
  const start = epoch(since);
  const end = until === undefined ? Infinity : epoch(until) + (until.length === 10 ? 86_400_000 : 1);
  if (!Number.isFinite(start) || !(end > start)) throw new Error('必须提供有效的 --since，且 --until 不能早于它');
  return (at) => {
    const time = epoch(at);
    return time >= start && time < end;
  };
}

export function minutesBetween(start, end) {
  const duration = (epoch(end) - epoch(start)) / 60_000;
  return Number.isFinite(duration) && duration >= 0 ? duration : null;
}

export function distribution(samples, ranks, includeMax = false) {
  const sorted = [...samples].sort((left, right) => left - right);
  return {
    samples: sorted.length,
    ...Object.fromEntries(ranks.map((rank) => [`p${rank}`, sorted[Math.ceil(rank * sorted.length / 100) - 1] ?? null])),
    ...(includeMax ? { max: sorted.at(-1) ?? null } : {}),
  };
}

function counts(values) {
  const totals = new Map();
  for (const value of values) totals.set(value, (totals.get(value) ?? 0) + 1);
  return Object.fromEntries(totals);
}

function externalVerdict(verdicts, key) {
  const verdict = verdicts instanceof Map
    ? verdicts.get(key)
    : (verdicts && Object.hasOwn(verdicts, key) ? verdicts[key] : null);
  return verdict === true || verdict === false ? verdict : null;
}

export function calculateMetrics({ rounds, records = [], orders = [], receipts = {} }, { since, until, repo, githubRed }) {
  const inWindow = timeWindow(since, until);
  const matches = (pr) => !repo || pr.split('#')[0] === repo.toLowerCase();
  const logs = Map.groupBy(rounds.filter(({ pr }) => matches(pr)), ({ pr }) => pr);
  const observed = new Map(records.map((record) => [record.pr, record]));
  const durations = [];
  let total = 0;
  let repeated = 0;
  let red = 0;
  let unknownRed = 0;
  let liveRed = 0;
  let liveUnknownRed = 0;
  let recurrences = 0;
  const excluded = { halted: 0, baseSync: 0 };
  for (const [pr, log] of logs) {
    const observations = observed.get(pr)?.observations ?? {};
    const eligible = log.filter(({ type, id, at }) => {
      if (type !== 'push') return false;
      const observation = observations[id];
      const halted = observation?.halted === true;
      const baseSync = observation?.baseSync === true;
      if (inWindow(at)) {
        if (halted) excluded.halted += 1;
        if (baseSync) excluded.baseSync += 1;
      }
      return !halted && !baseSync;
    });
    const pushes = repairPushes(eligible, observations);
    const windowPushes = pushes.filter(({ at }) => inWindow(at));
    total += windowPushes.length;
    repeated += Math.max(windowPushes.length - 1, 0);
    for (const [index, push] of pushes.entries()) {
      if (!inWindow(push.at)) continue;
      if (push.red) liveRed += 1;
      if (push.red === null) liveUnknownRed += 1;
      const finalRed = githubRed ? externalVerdict(githubRed.verdicts, pushKey(pr, push.id)) : push.red;
      if (finalRed) red += 1;
      if (finalRed === null) unknownRed += 1;
      if (recurred(pushes[index - 1], push)) recurrences += 1;
      const duration = minutesBetween(push.enteredAt, push.at);
      if (duration !== null) durations.push(duration);
    }
  }

  const allOrders = new Map([...records.flatMap(({ issued }) => issued ?? []), ...orders].map((order) => [order.id, order]));
  const repoOrders = [...allOrders.values()].filter(({ pr }) => matches(pr));
  const windowOrders = repoOrders.filter(({ created_at }) => inWindow(created_at));
  const successful = (type) => repoOrders.filter(({ id, type: orderType }) => orderType === type
    && receipts[id]?.result === 'created' && inWindow(receipts[id].at)).length;
  const exposure = [];
  let unknownExposure = 0;
  for (const order of repoOrders.filter(({ type }) => type === 'pause_original')) {
    const receipt = receipts[order.id];
    if (!inWindow(receipt?.at) && !inWindow(order.created_at)) continue;
    const duration = receipt?.result === 'delivered' ? minutesBetween(order.created_at, receipt.at) : null;
    if (duration === null) unknownExposure += 1;
    else exposure.push(duration);
  }

  return {
    pushes: total,
    excluded,
    M1: { ...distribution(durations, [50, 75, 90]), unknown: total - durations.length },
    M2: total ? repeated / total : null,
    M3: total > unknownRed ? red / (total - unknownRed) : null,
    M3Unknown: unknownRed,
    ...(githubRed ? {
      M3Live: total > liveUnknownRed ? liveRed / (total - liveUnknownRed) : null,
      M3LiveUnknown: liveUnknownRed,
      githubReadFailures: githubRed.githubReadFailures ?? 0,
      githubReadLimitReached: Boolean(githubRed.githubReadLimitReached),
    } : {}),
    M4: recurrences,
    M5: {
      chores: counts(rounds.filter(({ type, pr, at }) => type === 'chore' && matches(pr) && inWindow(at))
        .map(({ chore_type }) => chore_type)),
      orders: counts(windowOrders.map(({ type }) => type)),
      takeovers: successful('takeover'),
      swaps: successful('swap'),
      stops: windowOrders.filter(({ type }) => type === 'stop_and_notify').length,
    },
    M6: { ...distribution(exposure, [50], true), unknown: unknownExposure },
  };
}

export function readMetrics(directory) {
  const rounds = files(path.join(directory, 'rounds'), /^[a-f0-9]{64}\.jsonl$/).flatMap((file) => {
    const contents = fs.readFileSync(file, 'utf8');
    if (contents && !contents.endsWith('\n')) throw new Error('incomplete round log');
    return contents.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  });
  const records = files(path.join(directory, 'guard'), /^[a-f0-9]{64}\.json$/)
    .map((file) => JSON.parse(fs.readFileSync(file, 'utf8')));
  const orders = readOrders(directory, { includeRetired: true });
  return { rounds, records, orders, receipts: Object.fromEntries(orders.map(({ id }) => [id, readReceipt(directory, id)])) };
}
