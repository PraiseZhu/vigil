import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { compareLegacy } from './bin/compare-legacy.mjs';
import { main as stewardMetricsMain } from './bin/steward-metrics.mjs';
import { atomicJson, storageKey } from './bin/state.mjs';
import { at, fixture, head, push, required } from './fixtures/guard/cases.mjs';

const legacy = {
  window: { since: '2025-12-01', until: '2025-12-31' }, pushed: 12,
  pushedDurationMinutes: { samples: 10, p50: 38 }, pushedWithLaterPushRatio: 0.5, pushedWithLaterResultRatio: 0.9,
  redRate: 0.25, unknownRed: 4, githubReadFailures: 1, githubReadLimitReached: false,
  repo: 'example-org/example-repo', author: 'ExampleUser',
};
const labels = { legacyLabel: '旧巡检', currentLabel: '新巡检' };

test('515 SC5: report snapshot compares three indicators and omits input identities', () => {
  const report = compareLegacy(legacy, {
    pushes: 8, M1: { samples: 7, p50: 35, unknown: 1 }, M2: 0.5, M3: 0.25, M3Unknown: 4,
    excluded: { halted: 2, baseSync: 3 }, pr: 'example-org/example-repo#1', author: 'ExampleUser',
  }, { ...labels, since: '2026-01-01', until: '2026-01-07' });
  assert.equal(report, `# 修复推送度量对比

- 旧巡检（2025-12-01 至 2025-12-31）共 12 次修复推送。耗时样本 10 个，未知 2 个。改红率 8 个有证据，4 个未知。
- 新巡检（2026-01-01 至 2026-01-07）共 8 次修复推送。耗时样本 7 个，未知 1 个。改红率 4 个有证据，4 个未知。
- 新巡检单列基础分支同步推送 3 次，停手中推送 2 次。同一次推送可以同时命中两类。
- 旧版补证读取失败 1 个提交。读取达到上限：否。

| 指标 | 旧巡检 | 新巡检 | 达标判断 |
|---|---:|---:|---|
| 修复耗时中位数 | 38.00 分钟 | 35.00 分钟 | 达标 |
| 推送后又来一轮的比例 | 50.00% | 50.00% | 未达标 |
| 改红率 | 25.00% | 25.00% | 达标 |

耗时只算推了代码的修复。旧版从派出到记录结果，起点晚于新版的「进入要修」。新版从进入「要修」到观察到推送。

又来一轮指同一个 PR 在各自统计时段内还有修复推送。改红指同名、同来源的必需检查由通过变成非基建故障的失败。改红率的分母仅含有判定证据的修复推送。`);
  assert.doesNotMatch(report, /example-org|ExampleUser/);
});

test('515 SC5: CLI reads baseline JSON and keeps unavailable comparisons pending', (t) => {
  const { directory, env } = fixture(t);
  const baseline = path.join(directory, 'baseline.json');
  fs.writeFileSync(baseline, JSON.stringify(legacy));
  const result = spawnSync(process.execPath, ['watchers/steward/bin/steward-metrics.mjs',
    '--since', '2026-01-01', '--baseline', baseline, '--legacy-label', '旧巡检', '--current-label', '新巡检'],
  { env, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\| 指标 \| 旧巡检 \| 新巡检 \| 达标判断 \|/);
  assert.match(result.stdout, /\| 改红率 \| 25\.00% \| 未知 \| 待补证 \|/);
});

test('519 SC5: --github report snapshot states final-check reading and marks live snapshot as reference only', () => {
  const report = compareLegacy(legacy, {
    pushes: 8, M1: { samples: 7, p50: 35, unknown: 1 }, M2: 0.5,
    M3: 0.2, M3Unknown: 3, M3Live: 0.5, M3LiveUnknown: 4,
    githubReadFailures: 2, githubReadLimitReached: false,
    excluded: { halted: 2, baseSync: 3 }, pr: 'example-org/example-repo#1', author: 'ExampleUser',
  }, { ...labels, since: '2026-01-01', until: '2026-01-07' });
  assert.equal(report, `# 修复推送度量对比

- 旧巡检（2025-12-01 至 2025-12-31）共 12 次修复推送。耗时样本 10 个，未知 2 个。改红率 8 个有证据，4 个未知。
- 新巡检（2026-01-01 至 2026-01-07）共 8 次修复推送。耗时样本 7 个，未知 1 个。改红率 5 个有证据，3 个未知。
- 新巡检单列基础分支同步推送 3 次，停手中推送 2 次。同一次推送可以同时命中两类。
- 新巡检实时快照改红率 4 个有证据，4 个未知（仅供参考）。
- 旧版补证读取失败 1 个提交。读取达到上限：否。
- 新巡检 GitHub 检查读取失败 2 个提交。读取达到上限：否。

| 指标 | 旧巡检 | 新巡检 | 达标判断 |
|---|---:|---:|---|
| 修复耗时中位数 | 38.00 分钟 | 35.00 分钟 | 达标 |
| 推送后又来一轮的比例 | 50.00% | 50.00% | 未达标 |
| 改红率 | 25.00% | 20.00% | 达标 |
| 改红率（实时快照） | — | 50.00% | 仅供参考 |

耗时只算推了代码的修复。旧版从派出到记录结果，起点晚于新版的「进入要修」。新版从进入「要修」到观察到推送。

又来一轮指同一个 PR 在各自统计时段内还有修复推送。改红指同名、同来源的必需检查由通过变成非基建故障的失败。改红率的分母仅含有判定证据的修复推送。新旧改红率均按推送前、推送后两个提交在 GitHub 上的最终检查结果判定；实时快照读法仅供参考，不参与达标判断。`);
  assert.doesNotMatch(report, /example-org|ExampleUser/);
});

test('519 SC5: CLI --baseline --github judges pass/fail by GitHub final checks, not live snapshot', async (t) => {
  const { directory, stateDir, env } = fixture(t);
  const baseline = path.join(directory, 'baseline.json');
  fs.writeFileSync(baseline, JSON.stringify(legacy));
  const entry = push(1, [required('unit', 'passed')], [required('unit', 'failed')]);
  const key = storageKey(entry.pr);
  fs.mkdirSync(path.join(stateDir, 'rounds'), { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'rounds', `${key}.jsonl`), `${JSON.stringify(entry)}\n`);
  atomicJson(path.join(stateDir, 'guard', `${key}.json`), {
    pr: entry.pr, observations: { [entry.id]: { enteredAt: at(0), red: true, checks: [required('unit', 'passed')] } },
  });
  const output = [];
  const code = await stewardMetricsMain([
    '--since', '2026-01-01', '--until', '2026-01-01', '--github',
    '--baseline', baseline, '--legacy-label', '旧巡检', '--current-label', '新巡检',
  ], {
    env,
    output: (text) => output.push(text),
    readChecks: async (_repo, sha) => {
      assert.ok([head(0), head(1)].includes(sha));
      return [required('unit', 'passed')];
    },
  });
  assert.equal(code, 0);
  assert.match(output[0], /\| 改红率 \| 25\.00% \| 0\.00% \| 达标 \|/);
  assert.match(output[0], /\| 改红率（实时快照） \| — \| 100\.00% \| 仅供参考 \|/);
  assert.match(output[0], /新旧改红率均按推送前、推送后两个提交在 GitHub 上的最终检查结果判定/);
});
