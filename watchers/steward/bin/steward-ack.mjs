import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadProfile } from './profile.mjs';
import { assertReceiptResult, markDelivered, readOrder, readReceipt, writeReceipt } from './outbox.mjs';
import { clearFollower, clearMatchingFollower, readFollower, writeFollower } from './followers.mjs';
import { readPr, withPrLock, writePr } from './state.mjs';

const REQUIRED_SESSION_RESULTS = new Set(['following', 'started', 'created']);

export function parseAckArgs(argv) {
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith('--')) throw new Error(`非法参数: ${item}`);
    const key = item.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`参数 --${key} 缺值`);
    if (Object.hasOwn(flags, key)) throw new Error(`参数重复: --${key}`);
    flags[key] = value;
    index += 1;
  }
  return flags;
}

function receiptFollower(order, flags, at) {
  if (order.type === 'stop_and_notify') return null;
  const previous = readFollower(order.stateDir, order.pr);
  if (order.type === 'ensure_follower' && REQUIRED_SESSION_RESULTS.has(flags.result)) {
    return writeFollower(order.stateDir, order.pr, {
      ...(previous ?? {}), device: flags.device, session: flags.session,
      kind: flags.result === 'created' ? 'dedicated' : 'original', takeover: false,
      status: 'following', offline_at: null, followed_at: at, last_activity_at: at,
    });
  }
  if (order.type === 'ensure_follower' && flags.result === 'offline') {
    return writeFollower(order.stateDir, order.pr, {
      ...(previous ?? {}), device: previous?.device ?? null, session: previous?.session ?? null,
      kind: previous?.kind ?? 'original', takeover: previous?.takeover === true, status: 'offline',
      offline_at: previous?.offline_at ?? at,
    });
  }
  if (order.type === 'check_follower' && ['online', 'offline'].includes(flags.result) && previous) {
    if (flags.result === 'online') {
      const { online_rechecked_at: _staleRecheck, probe_rechecked_at: _staleProbe, ...rest } = previous;
      if (previous.status === 'online') {
        return writeFollower(order.stateDir, order.pr, {
          ...rest, status: 'online', offline_at: null, online_rechecked_at: at, probe_rechecked_at: at,
          online_at: previous.online_at ?? at, last_activity_at: previous.last_activity_at ?? at,
        });
      }
      return writeFollower(order.stateDir, order.pr, {
        ...rest, status: 'online', online_at: at, offline_at: null, last_activity_at: at,
      });
    }
    return writeFollower(order.stateDir, order.pr, {
      ...previous, status: 'offline', offline_at: previous.offline_at ?? at,
    });
  }
  if (['nudge', 'forward_blocker'].includes(order.type) && flags.result === 'offline' && previous) {
    return writeFollower(order.stateDir, order.pr, {
      ...previous, status: 'offline', offline_at: previous.offline_at ?? at,
    });
  }
  if (['nudge', 'forward_blocker'].includes(order.type) && flags.result === 'delivered' && previous?.status === 'online') {
    return writeFollower(order.stateDir, order.pr, { ...previous, online_rechecked_at: at });
  }
  if (flags.result === 'gone') {
    const current = readPr(order.stateDir, order.pr);
    if (current) {
      writePr(order.stateDir, order.pr, {
        ...current, coverage: { ...current.coverage, lost_follower_order: order.id },
      });
    }
    clearFollower(order.stateDir, order.pr);
    return null;
  }
  if (order.type === 'takeover' && flags.result === 'created') {
    const original = previous?.original ?? previous;
    const {
      online_rechecked_at: _staleRecheck,
      probe_rechecked_at: _staleProbe,
      original_pause_checked_at: _stalePauseCheck,
      ...rest
    } = previous ?? {};
    return writeFollower(order.stateDir, order.pr, {
      ...rest, device: flags.device, session: flags.session, kind: 'dedicated', takeover: true,
      status: 'following', offline_at: null, takeover_at: at, original: original ? {
        device: original.device ?? null, session: original.session ?? null,
      } : null,
      original_paused_at: previous?.original_paused_at ?? null,
    });
  }
  if (order.type === 'takeover' && flags.result === 'online' && previous) {
    const { online_rechecked_at: _staleRecheck, probe_rechecked_at: _staleProbe, ...rest } = previous;
    return writeFollower(order.stateDir, order.pr, { ...rest, status: 'online', online_at: at, offline_at: null });
  }
  if (order.type === 'pause_original' && flags.result === 'delivered' && previous) {
    return writeFollower(order.stateDir, order.pr, { ...previous, original_paused_at: at });
  }
  if (order.type === 'pause_original' && ['offline', 'failed'].includes(flags.result) && previous) {
    return writeFollower(order.stateDir, order.pr, { ...previous, original_pause_checked_at: at });
  }
  return previous;
}

export async function applyAck({ stateDir, orderId, result, device, session, schedule, note, now = new Date() } = {}) {
  const order = readOrder(stateDir, orderId);
  assertReceiptResult(order, result);
  if (REQUIRED_SESSION_RESULTS.has(result) && (!device || !session)) {
    throw new Error(`${result} 必须同时传 --device 和 --session`);
  }
  return withPrLock(stateDir, order.pr, async () => {
    const current = readOrder(stateDir, orderId);
    assertReceiptResult(current, result);
    const existing = readReceipt(stateDir, orderId);
    const receipt = await writeReceipt(stateDir, orderId, {
      result, device: device ?? null, session: session ?? null,
      schedule: schedule ?? null, note: note ?? null, at: now.toISOString(),
    });
    if (current.type === 'archive_follower') {
      clearMatchingFollower(stateDir, current.pr, current.payload?.target);
    } else if (!existing) {
      if (!current.delivered) await markDelivered(stateDir, orderId);
      receiptFollower({ ...current, stateDir }, receipt, receipt.at);
    }
    return receipt;
  });
}

export async function runAckCli(argv, { env = process.env, output = console.log, log = console.error, now = new Date() } = {}) {
  try {
    const flags = parseAckArgs(argv);
    if (!flags.order || !flags.result) throw new Error('必须传 --order <id> 和 --result <result>');
    const profile = loadProfile({ env, log });
    const receipt = await applyAck({ stateDir: profile.stateDir, orderId: flags.order, result: flags.result,
      device: flags.device, session: flags.session, schedule: flags.schedule, note: flags.note, now });
    output(JSON.stringify(receipt));
    return 0;
  } catch (error) {
    log(`steward-ack: ${error.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await runAckCli(process.argv.slice(2));
}
