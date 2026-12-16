import { appForRepo } from '../profile.mjs';
import { classifyReviewTier, REVIEW_TIER_RANK } from '../review-tiers.mjs';

const SHA = /^[a-f0-9]{40}$/i;
const TITLES = { single: '等待本地审查：单审', full: '等待本地审查：单审 + e2e' };
const QUEUED_NOTE = '由开 PR 的会话在自测完成、head 定下后补单审（以及 e2e）并写回结论；批准执行 direct 模式由执行会话补；会话还在改代码时会一直排队，不代表卡住。';
const INVALIDATED = '本地审查档位已提高，等待重新发布';

function snapshot(pull, number) {
  if (pull?.number !== number || !['open', 'closed'].includes(pull.state)) throw new Error('PR 数据不完整');
  if (pull.state !== 'open') return null;
  if (!SHA.test(pull.head?.sha) || !SHA.test(pull.base?.sha) || !pull.base?.ref
    || !Number.isSafeInteger(pull.changed_files) || pull.changed_files < 0 || !Array.isArray(pull.labels)
    || pull.labels.some((label) => typeof label.name !== 'string')) {
    throw new Error('PR head、base、文件数或标签未知');
  }
  return {
    head: pull.head.sha, base: pull.base.sha, branch: pull.base.ref, count: pull.changed_files,
    labels: pull.labels.map((label) => label.name).sort(),
  };
}

function filePaths(files, count) {
  if (files.length !== count || new Set(files.map((file) => file.filename)).size !== count
    || files.some((file) => typeof file.filename !== 'string' || !file.filename
      || (file.status === 'renamed' && (typeof file.previous_filename !== 'string' || !file.previous_filename)))) {
    throw new Error('PR 改动文件列表不完整');
  }
  return files.flatMap((file) => file.previous_filename ? [file.filename, file.previous_filename] : [file.filename]);
}

function checkBody(repo, head, { number, tier, reason, entries }) {
  const detail = entries.map(({ file, rule }) => `    ${JSON.stringify(file)}: ${JSON.stringify(rule)}`).join('\n');
  const baseSummary = detail ? `${reason}\n\n${detail}` : reason;
  return {
    name: 'local-review', head_sha: head, details_url: `https://github.com/${repo}/pull/${number}`, external_id: `tier=${tier}`,
    ...(tier === 'none' ? { status: 'completed', conclusion: 'success' } : { status: 'queued' }),
    output: {
      title: tier === 'none' ? `免审：${reason}` : TITLES[tier],
      summary: tier === 'none' ? baseSummary : `${QUEUED_NOTE}\n\n${baseSummary}`,
    },
  };
}

async function classifyPull(client, repo, number, before, policy) {
  const files = filePaths(await client.listPullFiles(repo, number), before.count);
  const events = policy.labelActor && before.labels.length
    ? (await client.listLabelEvents(repo, number)).filter((event) => before.labels.includes(event.label?.name)) : [];
  if (events.some((event) => !Number.isSafeInteger(event.id))) throw new Error('PR 标签事件顺序未知');
  return classifyReviewTier({ files, events, policy });
}

async function publish(client, repo, head, pulls, app, policy) {
  const decisions = [];
  for (const { number, before } of pulls) {
    decisions.push({ number, ...await classifyPull(client, repo, number, before, policy) });
  }
  decisions.sort((left, right) => REVIEW_TIER_RANK[right.tier] - REVIEW_TIER_RANK[left.tier]);
  const decision = decisions[0];
  if (pulls.length > 1) decision.reason = `同一 head 的开放 PR 取最高档（由 #${decision.number} 决定：${decision.reason}）`;
  const body = checkBody(repo, head, decision);
  const checks = await client.listLocalReviewChecks(repo, head);
  const latest = checks.filter((check) => check.name === body.name && check.head_sha === head
    && String(check.app?.id) === String(app.appId)).sort((left, right) => right.id - left.id)[0];
  if (latest?.external_id === body.external_id && latest.output?.title !== INVALIDATED) return;
  for (const { number, before } of pulls) {
    const current = snapshot(await client.getReviewPull(repo, number), number);
    if (JSON.stringify(before) !== JSON.stringify(current)) throw new Error(`#${number} 在读取期间变化，本轮跳过`);
  }
  try {
    await client.createLocalReviewCheck(repo, body);
  } catch (error) {
    const oldTier = latest?.external_id?.match(/^tier=(none|single|full)$/)?.[1];
    if (latest?.conclusion === 'success' && REVIEW_TIER_RANK[oldTier] < REVIEW_TIER_RANK[decision.tier]) {
      try {
        const updated = await client.updateLocalReviewCheck(repo, latest.id, {
          details_url: body.details_url,
          status: 'completed', conclusion: 'action_required', external_id: body.external_id,
          output: { title: INVALIDATED, summary: body.output.summary },
        });
        if (updated?.id !== latest.id || updated.conclusion !== 'action_required' || updated.external_id !== body.external_id) {
          throw new Error('GitHub 未确认旧检查已失效');
        }
      } catch (invalidateError) {
        throw new Error(`${error.message}；未能撤销旧成功检查：${invalidateError.message}`);
      }
      throw new Error(`${error.message}；已撤销旧成功检查，下轮重试发布`);
    }
    throw error;
  }
}

export async function reviewCheck({ profile, client, dryRun, log }) {
  if (dryRun) return;
  const excluded = new Set((profile.excludeRepos ?? []).map((repo) => repo.toLowerCase()));
  for (const [repo, { reviewTiers }] of Object.entries(profile.policies ?? {})) {
    if (!reviewTiers || excluded.has(repo)) continue;
    const app = appForRepo(profile.github, repo);
    if (!app) {
      log(`${repo}：local-review 跳过，未配置 GitHub App 安装`);
      continue;
    }
    let pulls;
    try {
      pulls = await client.listOpenPulls(repo);
    } catch (error) {
      log(`${repo}：local-review 枚举 PR 失败：${error.message}`);
      continue;
    }
    const byHead = new Map();
    let incomplete = false;
    for (const number of new Set(pulls.map((pull) => pull.number))) {
      try {
        const before = snapshot(await client.getReviewPull(repo, number), number);
        if (!before) continue;
        if (!byHead.has(before.head)) byHead.set(before.head, []);
        byHead.get(before.head).push({ number, before });
      } catch (error) {
        log(`${repo}#${number}：local-review 失败：${error.message}`);
        incomplete = true;
      }
    }
    if (incomplete) {
      log(`${repo}：local-review 本轮不写检查，无法排除开放 PR 共用 head`);
      continue;
    }
    for (const [head, group] of byHead) {
      try {
        await publish(client, repo, head, group, app, reviewTiers);
      } catch (error) {
        log(`${group.map(({ number }) => `${repo}#${number}`).join('、')}：local-review 失败：${error.message}`);
      }
    }
  }
}
