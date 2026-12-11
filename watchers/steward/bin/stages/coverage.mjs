import fs from 'node:fs';
import path from 'node:path';
import { decideCoverage, decidePauseOnly, isFollowerRecoveryOrder, latestFollowerActivity } from '../coverage-rules.mjs';
import { clearFollower, clearMatchingFollower, readFollower, writeFollower } from '../followers.mjs';
import { probeDevicePresence } from '../presence.mjs';
import { archiveDelivery, makeOrder, readOrders, readReceipt, writeOrder } from '../outbox.mjs';
import { prKey, readJson, readPr, withPrLock, writePr } from '../state.mjs';

const MANAGED = new Set(['要修', '等待中', '等人', '没事']);

function closed(fact) {
  return fact.classification === '不管' && fact.reasons?.some((reason) => reason.code === 'closed');
}

function mergeCoverageSettings(profile, repo) {
  const globalCoverage = profile?.coverage ?? {};
  const repoCoverage = repo ? profile?.policies?.[repo.toLowerCase()]?.coverage ?? {} : {};
  return { ...globalCoverage, ...repoCoverage };
}

async function emitActions({ directory, pr, head, follower, actions, now }) {
  for (const action of actions) {
    const order = makeOrder({
      type: action.type, pr, head,
      dedupeKey: action.dedupeKey, reason: action.reason, payload: {
        ...action.payload, dedupeKey: action.dedupeKey, target: follower ? {
          device: follower.device ?? null, session: follower.session ?? null,
          kind: follower.kind, takeover: follower.takeover === true,
        } : null,
      }, created_at: now.toISOString(),
    });
    await writeOrder(directory, order);
  }
}

function removePending(directory, fact, { waiting = false, onlyIdle = false, lostFollowerOrder } = {}) {
  const orders = readOrders(directory);
  for (const order of orders) {
    if (order.pr !== fact.pr || readReceipt(directory, order.id)) continue;
    if (order.type === 'archive_follower') continue;
    if (order.type === 'stop_and_notify' && MANAGED.has(fact.classification)) continue;
    const isPauseTimeoutNotify = order.type === 'notify_human' && order.payload?.retryRoot
      && orders.find(({ id }) => id === order.payload.retryRoot)?.type === 'pause_original';
    if ((order.type === 'pause_original' || isPauseTimeoutNotify) && MANAGED.has(fact.classification)) continue;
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

function storedFollowers(directory) {
  const directoryPath = path.join(directory, 'followers');
  let files;
  try {
    files = fs.readdirSync(directoryPath);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const prs = [];
  for (const file of files.filter((name) => name.endsWith('.json')).sort()) {
    try {
      const record = readJson(path.join(directoryPath, file));
      if (record?.pr) prs.push(prKey(record.pr));
    } catch {
      continue;
    }
  }
  return [...new Set(prs)];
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
  const planned = [];
  if (!client?.getPull) return planned;
  const directory = profile.stateDir;
  const seen = new Set((facts ?? []).filter((fact) => !closed(fact)).map((fact) => fact?.pr).filter(Boolean));
  for (const pr of knownPrs(directory).filter((item) => !seen.has(item))) {
    const identity = parsePr(pr);
    if (!identity) continue;
    try {
      const pull = await client.getPull(identity.repo, identity.number);
      if (!['CLOSED', 'MERGED'].includes(pull?.state) || (pull.number !== undefined && pull.number !== identity.number)) continue;
      const work = async () => {
        const follower = readFollower(directory, pr);
        const state = readPr(directory, pr);
        if (pull.state === 'MERGED' && follower?.device?.trim() && follower?.session?.trim()) {
          const existing = readOrders(directory).find((order) => order.pr === pr && order.type === 'archive_follower');
          if (existing) {
            if (readReceipt(directory, existing.id)) {
              if (!dryRun) clearMatchingFollower(directory, pr, existing.payload?.target);
            } else if (archiveDelivery(existing, now) === 'expired') {
              log(`覆盖：${pr} archive_follower 超时未回执；保留跟进登记`);
            }
          } else {
            const { device, session, kind } = follower;
            const order = makeOrder({ type: 'archive_follower', pr, head: pull.headRefOid ?? state?.head,
              reason: 'PR 已合并，核实后归档跟进会话', payload: { target: { device, session, kind } },
              created_at: now.toISOString() });
            if (dryRun) planned.push(order);
            else await writeOrder(directory, order);
          }
        } else if (!dryRun) {
          clearFollower(directory, pr);
        }
        if (!dryRun) {
          removePending(directory, { pr });
          if (state?.classification !== '不管' || state.coverage?.active || state.coverage?.wait_started_at) {
            writePr(directory, pr, { ...state, classification: '不管', coverage: {
              ...state?.coverage, active: false, wait_started_at: null,
              wait_ended_at: state?.coverage?.wait_started_at ? now.toISOString() : state?.coverage?.wait_ended_at ?? null,
            } });
          }
        }
      };
      if (dryRun) await work();
      else await withPrLock(directory, pr, work);
    } catch (error) {
      log(`覆盖：${pr} 关闭状态探测失败：${error.message}`);
    }
  }
  return planned;
}

async function evaluatePauseOnly({ directory, profile, pr, repo, head, classification, state, follower, now, probeDevice }) {
  if (state?.halted === true || classification === '不管' || state?.classification === '不管') return;
  if (follower?.takeover !== true || !follower.original?.device || follower.original_paused_at) return;
  if (!/^[a-f0-9]{40}$/.test(head ?? '')) return;
  const orders = readOrders(directory);
  const receipts = new Set(orders.filter((order) => readReceipt(directory, order.id)).map((order) => order.id));
  const originalPresence = probeDevice(follower.original.device).state;
  const actions = decidePauseOnly({
    pr, head, state, follower, orders, receipts, now, originalPresence,
    settings: mergeCoverageSettings(profile, repo),
  });
  await emitActions({ directory, pr, head, follower, actions, now });
}

async function handleFact({ profile, fact, dryRun, now, probeDevice }) {
  if (!fact?.pr || closed(fact)) return;
  const directory = profile.stateDir;
  const state = readPr(directory, fact.pr) ?? { pr: fact.pr, head: fact.head };
  if (fact.classification === '未知') {
    if (!dryRun) {
      const follower = readFollower(directory, fact.pr);
      await evaluatePauseOnly({
        directory, profile, pr: fact.pr, repo: fact.repo, head: fact.head ?? state.head,
        classification: '未知', state, follower, now, probeDevice,
      });
    }
    return;
  }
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
      if (state.coverage?.active || waitStarted) {
        writePr(directory, fact.pr, { ...state, classification: fact.classification,
          coverage: { ...previousCoverage, ...waitState, active: false } });
      }
      const follower = readFollower(directory, fact.pr);
      await evaluatePauseOnly({
        directory, profile, pr: fact.pr, repo: fact.repo, head: fact.head ?? state.head,
        classification: fact.classification, state, follower, now, probeDevice,
      });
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
  const originalPresence = !dryRun && !state.halted && follower?.takeover === true
    && !follower.original_paused_at && Boolean(originalDevice)
    ? probeDevice(originalDevice).state : 'offline';
  const followerPresence = !dryRun && !state.halted && follower?.status === 'online'
    ? (follower.device ? probeDevice(follower.device).state : 'unconfigured')
    : 'online';
  const actions = decideCoverage({
    fact, state: nextState, follower, orders, receipts, now,
    originalPresence, followerPresence,
    settings: mergeCoverageSettings(profile, fact.repo),
  });
  if (dryRun) return;
  await emitActions({ directory, pr: fact.pr, head: currentHead, follower, actions, now });
}

async function pauseMissingTakenOver({ profile, handled, dryRun, now, log, probeDevice }) {
  if (dryRun) return;
  const directory = profile.stateDir;
  for (const pr of storedFollowers(directory)) {
    if (handled.has(pr)) continue;
    const identity = parsePr(pr);
    if (!identity) continue;
    try {
      await withPrLock(directory, pr, async () => {
        const follower = readFollower(directory, pr);
        const state = readPr(directory, pr);
        await evaluatePauseOnly({
          directory, profile, pr, repo: identity.repo, head: state?.head,
          classification: state?.classification ?? '未知', state, follower, now, probeDevice,
        });
      });
    } catch (error) {
      log(`覆盖：${pr} 缺失项暂停检查失败：${error.message}`);
    }
  }
}

export async function coverage(context) {
  const { profile, facts, dryRun = false, log = console.error, now = () => new Date(), probe } = context;
  const probeCache = new Map();
  const probeDevice = (device) => {
    if (probeCache.has(device)) return probeCache.get(device);
    const result = typeof probe === 'function'
      ? probe({ profile, device })
      : probeDevicePresence({ profile, device });
    const normalized = typeof result === 'boolean'
      ? { configured: true, state: result ? 'online' : 'offline', available: result, hostAvailable: result, cindyAvailable: result }
      : result;
    probeCache.set(device, normalized);
    return normalized;
  };
  const handled = new Set();
  for (const fact of facts ?? []) {
    if (!fact?.pr) continue;
    try { handled.add(prKey(fact.pr)); } catch { /* invalid PR key will be reported below */ }
    if (fact.waitError) log(`覆盖：${fact.pr} 等待事实读取失败，按无等待处理：${fact.waitError}`);
    const work = () => handleFact({ profile, fact, dryRun, now: now(), probeDevice });
    try {
      if (dryRun) await work();
      else await withPrLock(profile.stateDir, fact.pr, work);
    } catch (error) {
      log(`覆盖：${fact.pr} 处理失败：${error.message}`);
    }
  }
  let planned = [];
  try { planned = await cleanupClosedMissing({ ...context, dryRun, now: now(), log }); }
  catch (error) { log(`覆盖：关闭 PR 清理失败：${error.message}`); }
  await pauseMissingTakenOver({ profile, handled, dryRun, now: now(), log, probeDevice });
  log(`覆盖：${dryRun ? '预览' : '已执行'}`);
  return planned;
}
