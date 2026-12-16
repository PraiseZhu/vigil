import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createGithubClient } from './bin/github.mjs';
import { loadProfile } from './bin/profile.mjs';
import { runSteward } from './bin/steward.mjs';
import { BASE, HEAD, NEXT, OUTSIDE, REPO, USER, fixtureClient, row } from './fixtures/pulls.mjs';

const APP_ID = 123;
const QUEUED_NOTE = '由开 PR 的会话在自测完成、head 定下后补单审（以及 e2e）并写回结论；批准执行 direct 模式由执行会话补；会话还在改代码时会一直排队，不代表卡住。';

function scenario(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-review-check-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'profile.json');
  fs.writeFileSync(file, JSON.stringify({
    repos: [REPO, OUTSIDE], authors: [USER.login], stateDir: 'state',
    github: { mode: 'by-owner', installations: {
      'example-org': { appId: APP_ID, installationId: 456, privateKeyFile: 'test.pem' },
    } },
    policies: { [REPO]: { reviewTiers: {
      none: ['**/*.md', 'docs/**'], single: ['scripts/**', '**/*.test.mjs'], labelActor: USER.login,
    } } },
  }));
  const profile = loadProfile({ file });
  const records = new Map();
  const writes = [];
  const updates = [];
  const logs = [];
  const checks = [];
  const failures = new Map();
  const add = (number, files, head = HEAD) => records.set(number, { files, head, events: [] }).get(number);
  const client = fixtureClient({ getState: () => 'open' });
  client.listOpenPulls = async (repo) => repo === REPO
    ? [...records.keys()].map((number) => row(number, { draft: number === 2 }))
    : [row(3, { repo: OUTSIDE })];
  client.getReviewPull = async (repo, number) => {
    assert.equal(repo, REPO);
    const data = records.get(number);
    return {
      number, state: 'open', head: { sha: data.head }, base: { sha: BASE, ref: 'main' },
      changed_files: data.count ?? data.files.length,
      labels: [...new Set(data.events.map((event) => event.label.name))].map((name) => ({ name })),
    };
  };
  client.listPullFiles = async (repo, number) => records.get(number).files.map((file) =>
    typeof file === 'string' ? { filename: file } : file);
  client.listLabelEvents = async (repo, number) => records.get(number).events;
  client.listLocalReviewChecks = async () => checks;
  client.createLocalReviewCheck = async (repo, body) => {
    assert.equal(repo, REPO);
    writes.push(body);
    if (failures.has(body.head_sha)) throw new Error(`createLocalReviewCheck: GitHub request failed (HTTP ${failures.get(body.head_sha)})`);
    const created = { ...body, app: { id: APP_ID }, id: checks.length + 1 };
    checks.push(created);
    return created;
  };
  client.updateLocalReviewCheck = async (repo, id, body) => {
    assert.equal(repo, REPO);
    updates.push({ id, body });
    return Object.assign(checks.find((check) => check.id === id), body);
  };
  const tick = (options = {}) => runSteward({
    command: 'tick', profile, client, log: (line) => logs.push(line), ...options,
  });
  return { add, tick, checks, writes, updates, logs, client, failures, profile };
}

test('SC3: tick writes exact check payloads for both docs-only and draft PRs in a pilot repo', async (t) => {
  const { add, tick, writes } = scenario(t);
  add(1, ['README.md']);
  add(2, ['scripts/task.mjs'], NEXT);
  await tick();
  assert.deepEqual(writes, [
    {
      name: 'local-review', head_sha: HEAD, details_url: `https://github.com/${REPO}/pull/1`, external_id: 'tier=none', status: 'completed', conclusion: 'success',
      output: { title: '免审：所有改动文件均命中免审规则', summary: '所有改动文件均命中免审规则\n\n    "README.md": "none: **/*.md"' },
    },
    {
      name: 'local-review', head_sha: NEXT, details_url: `https://github.com/${REPO}/pull/2`, external_id: 'tier=single', status: 'queued',
      output: { title: '等待本地审查：单审', summary: `${QUEUED_NOTE}\n\n按改动文件最高档\n\n    "scripts/task.mjs": "single: scripts/**"` },
    },
  ]);
});

test('SC4: source and head match; preserve same-tier results, create on a new head or tier transition', async (t) => {
  const { add, tick, checks, writes } = scenario(t);
  const pr = add(1, ['scripts/task.mjs']);
  checks.push({ name: 'local-review', head_sha: HEAD, external_id: 'tier=single', app: { id: 999 }, id: 1 });
  checks.push({ name: 'local-review', head_sha: NEXT, external_id: 'tier=full', app: { id: APP_ID }, id: 2 });
  await tick();
  assert.equal(writes.length, 1);
  Object.assign(checks.at(-1), { status: 'completed', conclusion: 'success' });
  for (let round = 0; round < 3; round += 1) await tick();
  assert.equal(writes.length, 1);
  pr.head = NEXT;
  await tick();
  assert.equal(writes.length, 2);
  assert.equal(writes.at(-1).head_sha, NEXT);
  pr.events.push({ id: 1, event: 'labeled', label: { name: '审查:单审+e2e' }, actor: USER });
  await tick();
  assert.equal(writes.at(-1).status, 'queued');
  assert.equal(writes.at(-1).external_id, 'tier=full');
  pr.events.push({ id: 2, event: 'labeled', label: { name: '审查:免审' }, actor: USER });
  await tick();
  assert.equal(writes.length, 4);
  assert.equal(writes.at(-1).external_id, 'tier=none');
  assert.equal(writes.at(-1).conclusion, 'success');
});

test('SC5: no opt-in, exclusions, scan and dry-run do not write checks', async (t) => {
  const { add, tick, writes, profile } = scenario(t);
  add(1, ['README.md']);
  await tick({ command: 'scan' });
  await tick({ dryRun: true });
  await tick({ profile: { ...profile, policies: {} } });
  await tick({ profile: { ...profile, excludeRepos: [REPO.toUpperCase()] } });
  assert.deepEqual(writes, []);
});

for (const status of [403, 500]) {
  test(`SC6: HTTP ${status} logs the failed PR, continues the round and retries next tick`, async (t) => {
    const { add, tick, logs, writes, failures } = scenario(t);
    add(1, ['README.md']);
    add(2, ['scripts/task.mjs'], NEXT);
    failures.set(HEAD, status);
    await tick();
    assert.deepEqual(writes.map((write) => write.head_sha), [HEAD, NEXT]);
    assert.ok(logs.some((line) => line.includes(`${REPO}#1：local-review`) && line.includes(`HTTP ${status}`)));
    assert.ok(logs.includes('覆盖：已执行'));
    failures.clear();
    await tick();
    assert.deepEqual(writes.map((write) => write.head_sha), [HEAD, NEXT, HEAD]);
  });
}

test('file truncation and concurrent head changes never publish an exemption', async (t) => {
  const { add, tick, writes, logs, client } = scenario(t);
  const pr = add(1, ['README.md']);
  pr.count = 2;
  await tick();
  assert.ok(logs.some((line) => line.includes('改动文件列表不完整')));
  pr.count = 1;
  client.listLocalReviewChecks = async () => { pr.head = NEXT; return []; };
  await tick();
  assert.ok(logs.some((line) => line.includes('读取期间变化')));
  assert.deepEqual(writes, []);
});

for (const fullFirst of [true, false]) {
  test(`shared head takes the highest tier once when full is ${fullFirst ? 'first' : 'last'}`, async (t) => {
    const { add, tick, writes } = scenario(t);
    const fullNumber = fullFirst ? 1 : 2;
    add(1, [fullFirst ? 'bin/task.mjs' : 'README.md']);
    add(2, [fullFirst ? 'README.md' : 'bin/task.mjs']);
    await tick();
    await tick();
    assert.equal(writes.length, 1);
    assert.equal(writes[0]?.external_id, 'tier=full');
    assert.equal(writes[0]?.status, 'queued');
    assert.equal(writes[0]?.details_url, `https://github.com/${REPO}/pull/${fullNumber}`);
    assert.ok(writes[0]?.output.summary.includes(`由 #${fullNumber} 决定`));
  });
}

test('a failed upgrade invalidates the previous success and retries normal publication', async (t) => {
  const { add, tick, checks, updates, logs, failures } = scenario(t);
  const pr = add(1, ['README.md']);
  await tick();
  const previous = checks[0];
  assert.equal(previous.conclusion, 'success');
  pr.events.push({ id: 1, event: 'labeled', label: { name: '审查:单审+e2e' }, actor: USER });
  failures.set(HEAD, 500);
  await tick();
  assert.equal(updates.length, 1);
  assert.equal(updates[0].body.details_url, `https://github.com/${REPO}/pull/1`);
  assert.equal(previous.conclusion, 'action_required');
  assert.equal(previous.external_id, 'tier=full');
  assert.ok(logs.some((line) => line.includes('HTTP 500') && line.includes('已撤销旧成功检查')));
  failures.clear();
  await tick();
  assert.equal(checks.length, 2);
  assert.equal(checks.at(-1).status, 'queued');
  assert.equal(checks.at(-1).external_id, 'tier=full');
});

test('an upgrade whose create and invalidation both fail logs the stale-success risk', async (t) => {
  const { add, tick, checks, client, logs, failures } = scenario(t);
  const pr = add(1, ['README.md']);
  await tick();
  pr.events.push({ id: 1, event: 'labeled', label: { name: '审查:单审+e2e' }, actor: USER });
  failures.set(HEAD, 403);
  client.updateLocalReviewCheck = async () => { throw new Error('updateLocalReviewCheck (HTTP 403)'); };
  await tick();
  assert.equal(checks[0].conclusion, 'success');
  assert.ok(logs.some((line) => line.includes('未能撤销旧成功检查') && line.includes('HTTP 403')));
  failures.clear();
  await tick();
  assert.equal(checks.at(-1).status, 'queued');
});

test('renaming a full-tier file into documentation still requires full review', async (t) => {
  const { add, tick, writes } = scenario(t);
  add(1, [{ filename: 'docs/old.md', previous_filename: 'bin/task.mjs', status: 'renamed' }]);
  await tick();
  assert.equal(writes[0]?.external_id, 'tier=full');
  assert.match(writes[0]?.output.summary, /bin\/task\.mjs/);
});

test('creating a local-review check never falls back to the personal gh login', async () => {
  const client = createGithubClient({ mode: 'gh' }, { run: () => assert.fail('unexpected personal gh call') });
  await assert.rejects(client.createLocalReviewCheck(REPO, {}), /no GitHub App installation/);
});

test('#536 SC1: details_url points to the deciding PR for none, single, and full tiers', async (t) => {
  const { add, tick, writes } = scenario(t);
  const fullHead = 'd'.repeat(40);
  add(10, ['README.md'], HEAD);
  add(11, ['scripts/task.mjs'], NEXT);
  add(12, ['bin/task.mjs'], fullHead);
  await tick();

  assert.equal(writes.length, 3);
  const byTier = new Map(writes.map((write) => [write.external_id, write]));
  assert.equal(byTier.get('tier=none')?.details_url, `https://github.com/${REPO}/pull/10`);
  assert.equal(byTier.get('tier=single')?.details_url, `https://github.com/${REPO}/pull/11`);
  assert.equal(byTier.get('tier=full')?.details_url, `https://github.com/${REPO}/pull/12`);
});

test('#536 SC2: queued summary starts with who fills review and what it waits for, followed by matched files', async (t) => {
  const { add, tick, writes } = scenario(t);
  const fullHead = 'd'.repeat(40);
  add(10, ['README.md'], HEAD);
  add(11, ['scripts/task.mjs'], NEXT);
  add(12, ['bin/task.mjs'], fullHead);
  await tick();

  const byTier = new Map(writes.map((write) => [write.external_id, write]));
  const noneSummary = byTier.get('tier=none')?.output.summary ?? '';
  assert.ok(!noneSummary.includes('direct 模式由执行会话补'));
  assert.ok(!noneSummary.includes('还在改代码时会一直排队'));

  for (const [tier, expectedFile] of [
    ['tier=single', '"scripts/task.mjs": "single: scripts/**"'],
    ['tier=full', '"bin/task.mjs": "未命中免审或单审规则"'],
  ]) {
    const queued = byTier.get(tier);
    assert.equal(queued?.status, 'queued');
    const summary = queued?.output.summary ?? '';
    assert.ok(summary.startsWith(QUEUED_NOTE));
    assert.ok(summary.includes('direct 模式由执行会话补'));
    assert.ok(summary.includes('还在改代码时会一直排队'));
    assert.ok(summary.indexOf(QUEUED_NOTE) < summary.indexOf(expectedFile));
    assert.ok(summary.includes(expectedFile));
  }
});
