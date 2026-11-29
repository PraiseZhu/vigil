import { decideStop } from '../guard-rules.mjs';
import { readFollower } from '../followers.mjs';
import { makeOrder, writeOrder } from '../outbox.mjs';
import { readRounds } from '../round-log.mjs';
import { readPr, withPrLock, writePr } from '../state.mjs';

export async function guard({ profile, facts, dryRun, log = console.error, now = () => new Date() }) {
  if (dryRun) {
    log(facts.some(({ classification }) => classification === '要修') ? '守门：预览' : '守门：未启用');
    return;
  }
  const directory = profile.stateDir;
  for (const fact of facts.filter(({ classification }) => classification === '要修')) {
    try {
      await withPrLock(directory, fact.pr, async () => {
        const state = readPr(directory, fact.pr);
        if (!state || state.head !== fact.head || state.classification !== '要修' || state.halted) return;
        const stopAfter = profile.policies?.[fact.repo.toLowerCase()]?.guard?.stopAfter ?? profile.guard?.stopAfter;
        const stop = decideStop({ state, stopAfter, rounds: readRounds(directory, fact.pr) });
        if (!stop) return;
        const follower = readFollower(directory, fact.pr);
        const order = makeOrder({ type: 'stop_and_notify', pr: fact.pr, head: fact.head, dedupeKey: stop.cycle,
          reason: `已修复推送 ${stop.count} 次，仍要修`, created_at: now().toISOString(), payload: {
            push_id: stop.pushId, target: follower ? {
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
