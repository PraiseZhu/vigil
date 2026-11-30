import { appForRepo } from '../profile.mjs';
import { classifyReviewTier } from '../review-tiers.mjs';

const SHA = /^[a-f0-9]{40}$/i;
const TITLES = { single: '等待本地审查：单审', full: '等待本地审查：单审 + e2e' };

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

function checkBody(head, { tier, reason, entries }) {
  const detail = entries.map(({ file, rule }) => `    ${JSON.stringify(file)}: ${JSON.stringify(rule)}`).join('\n');
  return {
    name: 'local-review', head_sha: head, external_id: `tier=${tier}`,
    ...(tier === 'none' ? { status: 'completed', conclusion: 'success' } : { status: 'queued' }),
    output: {
      title: tier === 'none' ? `免审：${reason}` : TITLES[tier],
      summary: detail ? `${reason}\n\n${detail}` : reason,
    },
  };
}

async function inspect(client, repo, number, app, policy) {
  const before = snapshot(await client.getReviewPull(repo, number), number);
  if (!before) return;
  const files = filePaths(await client.listPullFiles(repo, number), before.count);
  const events = policy.labelActor && before.labels.length
    ? (await client.listLabelEvents(repo, number)).filter((event) => before.labels.includes(event.label?.name)) : [];
  if (events.some((event) => !Number.isSafeInteger(event.id))) throw new Error('PR 标签事件顺序未知');
  const body = checkBody(before.head, classifyReviewTier({ files, events, policy }));
  const checks = await client.listLocalReviewChecks(repo, before.head);
  const latest = checks.filter((check) => check.name === body.name && check.head_sha === before.head
    && String(check.app?.id) === String(app.appId)).sort((left, right) => right.id - left.id)[0];
  if (latest?.external_id === body.external_id) return;
  const current = snapshot(await client.getReviewPull(repo, number), number);
  if (JSON.stringify(before) !== JSON.stringify(current)) throw new Error('PR 在读取期间变化，本轮跳过');
  await client.createLocalReviewCheck(repo, body);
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
    for (const number of new Set(pulls.map((pull) => pull.number))) {
      try {
        await inspect(client, repo, number, app, reviewTiers);
      } catch (error) {
        log(`${repo}#${number}：local-review 失败：${error.message}`);
      }
    }
  }
}
