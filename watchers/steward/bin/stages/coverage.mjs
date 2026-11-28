import fs from 'node:fs';
import path from 'node:path';
import { decideCoverage, isFollowerRecoveryOrder, latestFollowerActivity } from '../coverage-rules.mjs';
import { clearFollower, readFollower, writeFollower } from '../followers.mjs';
import { probePresence } from '../presence.mjs';
import { makeOrder, readOrders, readReceipt, writeOrder } from '../outbox.mjs';
import { prKey, readJson, readPr, withPrLock, writePr } from '../state.mjs';

const MANAGED = new Set(['要修', '等待中', '等人', '没事']);

function closed(fact) {
  return fact.classification === '不管' && fact.reasons?.some((reason) => reason.code === 'closed');
}

function removePending(directory, fact, { waiting = false, onlyIdle = false, lostFollowerOrder } = {}) {
  const preserveGuard = MANAGED.has(fact.classification);
  const orders = readOrders(directory);
  for (const order of orders) {
    if (order.pr !== fact.pr || readReceipt(directory, order.id)) continue;
    if (preserveGuard && ['checkpoint', 'swap', 'stop_and_notify'].includes(order.type)) continue;
    if (waiting && order.type === 'nudge' && order.payload?.dedupeKey?.startsWith('wait:nudge:')) continue;
    if (waiting && isFollowerRecoveryOrder(order, lostFollowerOrder)) continue;
    if (waiting && order.type === 'notify_human' && order.payload?.retryRoot
      && isFollowerRecoveryOrder(orders.find(({ id }) => id === order.payload.retryRoot), lostFollowerOrder)) continue;
    if (onlyIdle && (order.delivered || !['nudge', 'notify_human'].includes(order.type)
      || !(order.payload?.dedupeKey?.startsWith('online:')
        || (order.type === 'nudge' && order.payload?.retryRoot)))) continue;
    fs.rmSync(path.join(directory, 'outbox', 'orders', `${order.id}.json`), { force: true });
  }
}

function knownPrs(directory) {
  const known = new Set(readOrders(directory)
    .filter((order) => !readReceipt(directory, order.id)).map((order) => order.pr));
  for (const subdirectory of ['prs', 'followers']) {
    const directoryPath = path.join(directory, subdirectory);
    let files;
    try {
      files = fs.readdirSync(directoryPath);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    for (const file of files.filter((name) => name.endsWith('.json'))) {
      try {
        const record = readJson(path.join(directoryPath, file));
        if (record?.pr && (subdirectory === 'followers' || MANAGED.has(record.classification))) {
          known.add(prKey(record.pr));
        }
      } catch {
        continue;
      }
    }
  }
  return [...known];
}

function parsePr(pr) {
  const match = /^(.+)#([1-9]\d*)$/.exec(pr);
  return match ? { repo: match[1], number: Number(match[2]) } : null;
}

async function cleanupClosedMissing({ profile, client, facts, dryRun, now, log }) {
  if (dryRun || !client?.getPull) return;
  const seen = new Set((facts ?? []).map((fact) => fact?.pr).filter(Boolean));
  for (const pr of knownPrs(profile.stateDir).filter((item) => !seen.has(item))) {
    const identity = parsePr(pr);
    if (!identity) continue;
    try {
      const pull = await client.getPull(identity.repo, identity.number);
      if (!['CLOSED', 'MERGED'].includes(pull?.state)) continue;
      await withPrLock(profile.stateDir, pr, () => handleFact({ profile, fact: {
        pr, repo: identity.repo, number: identity.number, classification: '不管',
        reasons: [{ code: 'closed' }],
      }, dryRun, now }));
    } catch (error) {
      log(`覆盖：${pr} 关闭状态探测失败：${error.message}`);
    }
  }
}

async function handleFact({ profile, fact, dryRun, now }) {
  if (!fact?.pr || fact.classification === '未知') return;
  const directory = profile.stateDir;
  const state = readPr(directory, fact.pr) ?? { pr: fact.pr, head: fact.head, halted: false };
  const previousCoverage = state.coverage ?? {};
  const repair = fact.classification === '要修';
  const waiting = ['要修', '等待中'].includes(fact.classification) && (fact.waitReasons?.length ?? 0) > 0;
  const waitStarted = previousCoverage.wait_started_at;
  const waitState = {
    wait_started_at: waiting ? waitStarted ?? now.toISOString() : null,
    wait_ended_at: !waiting && waitStarted ? now.toISOString() : previousCoverage.wait_ended_at ?? null,
  };
  if (!repair && !waiting) {
    if (!dryRun) {
      removePending(directory, fact);
      if (closed(fact)) clearFollower(directory, fact.pr);
      if (closed(fact) || state.coverage?.active || waitStarted) {
        writePr(directory, fact.pr, { ...state, classification: fact.classification,
          coverage: { ...previousCoverage, ...waitState, active: false } });
      }
    }
    return;
  }

  const currentHead = fact.head ?? state.head;
  const enteredAt = (previousCoverage.active === true || waitStarted) && previousCoverage.head === currentHead
    ? previousCoverage.entered_at : now.toISOString();
  const nextState = { ...state, coverage: {
    ...previousCoverage, ...waitState, active: repair, head: currentHead, entered_at: enteredAt,
  } };
  let follower = readFollower(directory, fact.pr);
  const configuredLogin = profile.policies?.[fact.repo?.toLowerCase()]?.chores?.followerLogin;
  if (follower && typeof configuredLogin === 'string' && configuredLogin) {
    follower = { ...follower, login: configuredLogin };
  }
  const activityAt = latestFollowerActivity(fact, follower);
  if (!dryRun && follower && activityAt && (!follower.last_activity_at || Date.parse(follower.last_activity_at) < activityAt)) {
    follower = writeFollower(directory, fact.pr, { ...follower, last_activity_at: new Date(activityAt).toISOString() });
  }
  if (!dryRun) {
    if (waiting) removePending(directory, fact, { waiting, onlyIdle: repair, lostFollowerOrder: previousCoverage.lost_follower_order });
    writePr(directory, fact.pr, nextState);
  }
  const orders = readOrders(directory);
  const receipts = new Set(orders.filter((order) => readReceipt(directory, order.id)).map((order) => order.id));
  const originalDevice = follower?.original?.device;
  const presenceAvailable = !dryRun && !state.halted && follower?.takeover === true
    && !follower.original_paused_at && Boolean(originalDevice)
    && probePresence({ profile, device: originalDevice });
  const actions = decideCoverage({ fact, state: nextState, follower, orders, receipts, now, presenceAvailable,
    settings: profile.policies?.[fact.repo?.toLowerCase()]?.coverage });
  if (dryRun) return;
  for (const action of actions) {
    const order = makeOrder({ type: action.type, pr: fact.pr, head: currentHead,
      dedupeKey: action.dedupeKey, reason: action.reason, payload: {
        ...action.payload, dedupeKey: action.dedupeKey, target: follower ? {
          device: follower.device ?? null, session: follower.session ?? null,
          kind: follower.kind, takeover: follower.takeover === true,
        } : null,
      }, created_at: now.toISOString() });
    await writeOrder(directory, order);
  }
}

export async function coverage(context) {
  const { profile, client, facts, dryRun = false, log = console.error, now = () => new Date() } = context;
  for (const fact of facts ?? []) {
    if (!fact?.pr) continue;
    if (fact.waitError) log(`覆盖：${fact.pr} 等待事实读取失败，按无等待处理：${fact.waitError}`);
    const work = () => handleFact({ profile, fact, dryRun, now: now() });
    try {
      if (dryRun) await work();
      else await withPrLock(profile.stateDir, fact.pr, work);
    } catch (error) {
      log(`覆盖：${fact.pr} 处理失败：${error.message}`);
    }
  }
  try { await cleanupClosedMissing({ profile, client, facts, dryRun, now: now(), log }); }
  catch (error) { log(`覆盖：关闭 PR 清理失败：${error.message}`); }
  log(`覆盖：${dryRun ? '预览' : '已执行'}`);
}
