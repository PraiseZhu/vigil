import path from 'node:path';
import { actorKey } from '../discover.mjs';
import { decideGuard, repairPushes } from '../guard-rules.mjs';
import { readFollower } from '../followers.mjs';
import { makeOrder, readOrders, readReceipt, writeOrder } from '../outbox.mjs';
import { readRounds } from '../round-log.mjs';
import { atomicJson, prKey, readJson, readPr, storageKey, withPrLock, writePr } from '../state.mjs';

const MAX_OBSERVATION_GAP_MS = 30 * 60_000;

export function guardFile(directory, pr) {
  return path.join(directory, 'guard', `${storageKey(prKey(pr))}.json`);
}

function replyLowerBound(push, firstCheckAt, pr, log) {
  const observedAt = Date.parse(push.at);
  const beforeObservedAt = Date.parse(push.before_observed_at);
  const gap = observedAt - beforeObservedAt;
  if (gap >= 0 && gap <= MAX_OBSERVATION_GAP_MS) return beforeObservedAt;

  let reason = '上一拍与本轮观察间隔超 30 分钟';
  if (!Object.hasOwn(push, 'before_observed_at')) reason = '上一拍观察时间缺字段';
  else if (push.before_observed_at === null) reason = '上一拍观察时间为空';
  else if (!Number.isFinite(beforeObservedAt)) reason = '上一拍观察时间无法解析';
  else if (!Number.isFinite(observedAt)) reason = '本轮观察时间无法解析';
  else if (gap < 0) reason = '上一拍观察时间晚于本轮';
  if (Number.isFinite(firstCheckAt)) {
    log(`守门：${pr} 回复时间下界用第 2 条（GitHub 检查时间）：${reason}`);
    return firstCheckAt;
  }
  log(`守门：${pr} 回复时间下界用第 3 条（本轮观察时间）：${reason}；无检查时间${Number.isFinite(observedAt) ? '' : '，本轮观察时间也无效'}`);
  return Number.isFinite(observedAt) ? observedAt : null;
}

function observe(previous, fact, state, rounds, at, log) {
  const observations = { ...previous?.observations };
  const push = rounds.findLast(({ type }) => type === 'push');
  if (push?.after_head === fact.head && push.before_classification === '要修') {
    const existing = observations[push.id];
    const firstCheckAt = Math.min(...[existing?.firstCheckAt, fact.firstCheckAt]
      .map((value) => Date.parse(value)).filter(Number.isFinite));
    const pushedAt = replyLowerBound(push, firstCheckAt, fact.pr, log);
    const blockingThreads = (fact.reasons ?? []).filter(({ code }) => code === 'review_thread').map(({ id }) => id);
    const confirmedThreads = (fact.threads ?? []).filter(({ id, comments }) => {
      if (!blockingThreads.includes(id)) return false;
      const reviewer = actorKey(comments[0]?.author);
      return pushedAt !== null && reviewer && reviewer !== actorKey(fact.author) && comments.slice(1).some((comment) =>
        Date.parse(comment.createdAt) >= pushedAt && actorKey(comment.author) === reviewer);
    }).map(({ id }) => id);
    const reopenedThreads = blockingThreads.filter((id) =>
      previous?.resolvedThreads?.includes(id) || existing?.reopenedThreads?.includes(id));
    const view = {
      enteredAt: existing?.enteredAt ?? (previous?.head === push.before_head ? previous.enteredAt : null),
      checks: (fact.requiredChecks ?? []).map(({ name, appId, result, infra }) => ({ name, appId, result, infra })),
      firstCheckAt: Number.isFinite(firstCheckAt) ? new Date(firstCheckAt).toISOString() : null,
      threads: blockingThreads,
      confirmedThreads,
      reopenedThreads,
      red: existing?.red === true,
    };
    view.red = repairPushes([push], { [push.id]: view })[0].red === true;
    observations[push.id] = view;
  }
  let enteredAt = null;
  if (fact.classification === '要修') {
    const covered = state.coverage?.active && state.coverage.head === fact.head ? state.coverage.entered_at : null;
    enteredAt = previous?.head === fact.head && previous.enteredAt ? previous.enteredAt : covered ?? at;
  }
  return { pr: fact.pr, head: fact.head, enteredAt, observations, resolvedThreads: fact.resolvedThreads ?? [],
    issued: previous?.issued ?? [] };
}

async function applyGuard(profile, fact, at, log) {
  const directory = profile.stateDir;
  const state = readPr(directory, fact.pr);
  if (!state || state.head !== fact.head || state.classification !== fact.classification) return;
  const file = guardFile(directory, fact.pr);
  const previous = readJson(file);
  const rounds = readRounds(directory, fact.pr);
  const config = profile.policies?.[fact.repo?.toLowerCase()]?.guard ?? profile.guard;
  const record = observe(previous, fact, state, rounds, at, log);
  if (JSON.stringify(record) !== JSON.stringify(previous)) atomicJson(file, record);
  if (state.halted || fact.classification !== '要修') return;
  const orders = readOrders(directory).filter(({ pr }) => pr === fact.pr);
  const receipts = Object.fromEntries(orders.map(({ id }) => [id, readReceipt(directory, id)]));
  const byId = new Map([...record.issued, ...orders].map((order) => [order.id, order]));
  const action = decideGuard({ rounds, pushes: repairPushes(rounds, record.observations),
    orders: [...byId.values()], receipts, state,
    config });
  if (!action) return;

  const follower = readFollower(directory, fact.pr);
  const order = makeOrder({
    type: action.type, pr: fact.pr, head: fact.head, reason: action.reason, created_at: at,
    dedupeKey: action.type === 'stop_and_notify' ? action.cycle : action.type,
    payload: { push_id: action.pushId, target: follower ? {
      device: follower.device ?? null, session: follower.session ?? null,
      kind: follower.kind, takeover: follower.takeover === true,
    } : null },
  });
  const written = await writeOrder(directory, order);
  if (!record.issued.some(({ id }) => id === written.id)) {
    const { id, type, created_at, payload } = written;
    record.issued.push({ id, type, pr: fact.pr, created_at, payload: { push_id: payload.push_id } });
    atomicJson(file, record);
  }
  if (action.type === 'stop_and_notify') writePr(directory, fact.pr, { ...state, halted: true });
}

export async function guard({ profile, facts, dryRun, log = console.error, now = () => new Date() }) {
  if (dryRun) {
    log(facts.some(({ classification }) => classification === '要修') ? '守门：预览' : '守门：未启用');
    return;
  }
  for (const fact of facts) {
    if (['未知', '不管'].includes(fact.classification)) continue;
    try {
      await withPrLock(profile.stateDir, fact.pr, () => applyGuard(profile, fact, now().toISOString(), log));
    } catch (error) {
      log(`守门：${fact.pr} 处理失败：${error.message}`);
    }
  }
}
