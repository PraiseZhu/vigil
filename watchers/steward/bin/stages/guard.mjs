import path from 'node:path';
import { actorKey } from '../discover.mjs';
import { DEFAULT_STOP_AFTER, stopCycle } from '../guard-rules.mjs';
import { readFollower } from '../followers.mjs';
import { repairPushes } from '../metrics.mjs';
import { makeOrder, readOrder, writeOrder } from '../outbox.mjs';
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

async function detectBaseSync(client, fact, push, log) {
  try {
    if (!client?.getCommitParents) return false;
    const parents = await client.getCommitParents(fact.repo, push.after_head);
    if (parents.length < 2) return false;
    // The old PR head is the feature side of the merge.
    for (const { sha } of parents) {
      if (sha === push.before_head) continue;
      if (sha === fact.base || (await client.compareBase(fact.repo, sha, fact.base)).behindBy === 0) return true;
    }
    return false;
  } catch (error) {
    log(`守门：${fact.pr} 基础分支同步识别失败：${error.message}`);
    return null;
  }
}

async function observe(previous, fact, state, push, stopPushes, at, log, client) {
  const observations = { ...previous?.observations };
  if (push?.after_head === fact.head) {
    const existing = observations[push.id];
    const newPush = !existing && previous?.head !== fact.head;
    const halted = existing?.halted ?? (newPush && state.halted);
    let baseSync = existing?.baseSync ?? false;
    if (newPush || existing?.baseSync === null) {
      baseSync = await detectBaseSync(client, fact, push, log);
      if (baseSync === null && existing?.baseSync === null) baseSync = false;
    }
    observations[push.id] = { halted, baseSync };
  }
  // Retry unresolved pushes before deciding whether the current head should stop.
  for (const candidate of stopPushes) {
    const view = observations[candidate.id];
    if (view?.baseSync === null) {
      observations[candidate.id] = { ...view, baseSync: (await detectBaseSync(client, fact, candidate, log)) ?? false };
    }
  }
  if (push?.after_head === fact.head && push.before_classification === '要修') {
    const existing = previous?.observations?.[push.id];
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
      ...observations[push.id],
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

export async function guard({ profile, facts, client, dryRun, log = console.error, now = () => new Date() }) {
  if (dryRun) {
    log(facts.some(({ classification }) => classification === '要修') ? '守门：预览' : '守门：未启用');
    return;
  }
  const directory = profile.stateDir;
  for (const fact of facts) {
    if (['未知', '不管'].includes(fact.classification)) continue;
    try {
      await withPrLock(directory, fact.pr, async () => {
        const state = readPr(directory, fact.pr);
        if (!state || state.head !== fact.head || state.classification !== fact.classification) return;
        const at = now().toISOString();
        const rounds = readRounds(directory, fact.pr);
        const latestPush = rounds.findLast(({ type }) => type === 'push');
        const { cycle, pushes } = stopCycle(rounds);
        const stopAfter = profile.policies?.[fact.repo.toLowerCase()]?.guard?.stopAfter
          ?? profile.guard?.stopAfter ?? DEFAULT_STOP_AFTER;
        const canReachThreshold = state.classification === '要修' && !state.halted
          && latestPush?.after_head === state.head && pushes.length >= stopAfter;
        const stopPushes = canReachThreshold && latestPush.id !== pushes.at(-1).id ? [...pushes, latestPush] : pushes;
        let record;
        try {
          const file = guardFile(directory, fact.pr);
          const previous = readJson(file);
          record = await observe(previous, fact, state, latestPush, canReachThreshold ? stopPushes : [], at, log, client);
          if (JSON.stringify(record) !== JSON.stringify(previous)) atomicJson(file, record);
        } catch (error) {
          log(`守门：${fact.pr} 度量观察失败：${error.message}`);
        }
        if (state.halted) return;
        const heads = new Set([...pushes, latestPush].filter(Boolean).map(({ after_head }) => after_head));
        const existingStop = [...heads].some((head) => {
          const { id } = makeOrder({ type: 'stop_and_notify', pr: fact.pr, head, dedupeKey: cycle, reason: '', created_at: at });
          return readOrder(directory, id)?.id === id;
        });
        if (existingStop) {
          writePr(directory, fact.pr, { ...state, halted: true });
          return;
        }
        if (!canReachThreshold) return;
        const latestSync = record?.observations[latestPush.id]?.baseSync;
        if (latestPush.id !== pushes.at(-1).id && latestSync !== true) return;
        const repairs = [];
        for (const push of pushes) {
          const baseSync = record ? record.observations[push.id]?.baseSync : await detectBaseSync(client, fact, push, log);
          if (baseSync !== true) repairs.push(push);
        }
        if (repairs.length < stopAfter) return;
        const follower = readFollower(directory, fact.pr);
        const order = makeOrder({ type: 'stop_and_notify', pr: fact.pr, head: fact.head, dedupeKey: cycle,
          reason: `已修复推送 ${repairs.length} 次，仍要修`, created_at: at, payload: {
            push_id: repairs.at(-1).id, target: follower ? {
              device: follower.device ?? null, session: follower.session ?? null,
              kind: follower.kind, takeover: follower.takeover === true,
            } : null,
          } });
        await writeOrder(directory, order);
        writePr(directory, fact.pr, { ...state, halted: true });
      });
    } catch (error) {
      log(`守门：${fact.pr} 处理失败：${error.message}`);
    }
  }
}
