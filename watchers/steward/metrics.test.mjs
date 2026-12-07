import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { calculateMetrics, judgeGithubRed } from './bin/metrics.mjs';
import { main as stewardMetricsMain } from './bin/steward-metrics.mjs';
import { atomicJson, storageKey } from './bin/state.mjs';
import { at, fixture, head, push, required } from './fixtures/guard/cases.mjs';

const since = '2026-01-01';
const repo = 'example-org/example-repo';

test('SC5: ten repair pushes give exact nearest ranks and rates', () => {
  const prs = [1, 1, 2, 2, 2, 3, 3, 4, 5, 6];
  const rounds = prs.map((number, index) => {
    const isRed = index < 2;
    return { ...push(index + 1, [required('unit', 'passed')], [required('unit', isRed ? 'failed' : 'passed')]),
      pr: `${repo}#${number}`, at: at((index + 1) * 2) };
  });
  const records = [...new Set(rounds.map(({ pr }) => pr))].map((pr) => ({
    pr, observations: Object.fromEntries(rounds.filter((round) => round.pr === pr).map(({ id }) => [id, { enteredAt: at(0) }])),
  }));
  const ignored = { ...push(11), at: at(22), before_classification: '没事' };
  const metrics = calculateMetrics({ rounds: [...rounds, ignored], records }, { since });
  assert.deepEqual(metrics.M1, { samples: 10, p50: 10, p75: 16, p90: 18, unknown: 0 });
  assert.equal(metrics.M2, 0.4);
  assert.equal(metrics.M3, 0.2);
  assert.equal(metrics.M4, 1);
  assert.equal(metrics.pushes, 10);
  assert.deepEqual(metrics.excluded, { halted: 0, baseSync: 0 });
});

test('SC6: empty CLI window emits null rates and ranks with exit 0', (t) => {
  const { env } = fixture(t);
  const result = spawnSync(process.execPath, ['watchers/steward/bin/steward-metrics.mjs', '--since', since], {
    env, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  const { M1, M2, M3, M6 } = JSON.parse(result.stdout);
  assert.deepEqual(M1, { samples: 0, p50: null, p75: null, p90: null, unknown: 0 });
  assert.equal(M2, null);
  assert.equal(M3, null);
  assert.deepEqual(M6, { samples: 0, p50: null, max: null, unknown: 0 });
});

test('M3 excludes unfinished required checks unless a regression is already known', () => {
  const passes = [required('unit', 'passed')];
  const pending = [required('unit', 'running')];
  const unfinished = push(1, passes, pending);
  const observed = push(2, passes, pending);
  const red = push(3, passes, [required('unit', 'failed'), required('build', 'running')]);
  const records = [{ pr: observed.pr, observations: { [observed.id]: { checks: passes } } }];
  const metrics = calculateMetrics({ rounds: [unfinished, observed, red], records }, { since });
  assert.equal(metrics.M3, 0.5);
  assert.equal(metrics.M3Unknown, 1);
  const noKnown = calculateMetrics({ rounds: [unfinished] }, { since });
  assert.equal(noKnown.M3, null);
  assert.equal(noKnown.M3Unknown, 1);
});

test('counts typed events and successful receipts; exposure excludes missing endpoints', () => {
  const pr = `${repo}#2`;
  const rounds = [
    { type: 'chore', pr, at: at(3), chore_type: 'ci_rerun' },
    { type: 'chore', pr: 'example-org/other#2', at: at(5), chore_type: 'ci_rerun' },
    { type: 'chore', pr, at: at(12), chore_type: 'ignored' },
    push(5),
  ];
  const orders = ['takeover', 'swap', 'stop_and_notify', 'pause_original', 'pause_original', 'pause_original']
    .map((type, index) => ({ id: String(index), pr, type, created_at: at(4) }));
  const receipts = {
    0: { result: 'created', at: at(5) },
    1: { result: 'failed', at: at(6) },
    3: { result: 'delivered', at: at(9) },
    4: { result: 'delivered', at: at(7) },
  };
  const metrics = calculateMetrics({ rounds, orders, receipts }, { since, until: at(10), repo: repo.toUpperCase() });
  assert.deepEqual(metrics.M5, { chores: { ci_rerun: 1 },
    orders: { takeover: 1, swap: 1, stop_and_notify: 1, pause_original: 3 }, takeovers: 1, swaps: 0, stops: 1 });
  assert.deepEqual(metrics.M6, { samples: 2, p50: 3, max: 5, unknown: 1 });
  assert.equal(metrics.M1.unknown, 1);
});

test('507 SC8: the metrics CLI still reads legacy guard orders, observations and push logs', (t) => {
  const { stateDir, env } = fixture(t);
  const first = push(1, [required('unit', 'passed')], [required('unit', 'failed')]);
  const second = push(2, [required('unit', 'failed')], [required('unit', 'failed')]);
  const key = storageKey(first.pr);
  const rounds = path.join(stateDir, 'rounds');
  fs.mkdirSync(rounds, { recursive: true });
  fs.writeFileSync(path.join(rounds, `${key}.jsonl`), [first, { type: 'resume', id: 'resume:fixture',
    pr: first.pr, at: at(1) }, second].map((entry) => `${JSON.stringify(entry)}\n`).join(''));
  atomicJson(path.join(stateDir, 'guard', `${key}.json`), {
    pr: first.pr, observations: { [first.id]: { enteredAt: at(0) }, [second.id]: { enteredAt: at(0) } },
  });
  const id = storageKey('legacy-swap');
  atomicJson(path.join(stateDir, 'outbox', 'orders', `${id}.json`), {
    id, type: 'swap', pr: first.pr, head: second.after_head, reason: 'legacy fixture',
    created_at: at(3), attempts: 1, delivered: true, payload: {},
  });
  atomicJson(path.join(stateDir, 'outbox', 'receipts', `${id}.json`), { id, result: 'created', at: at(4) });
  const result = spawnSync(process.execPath, ['watchers/steward/bin/steward-metrics.mjs', '--since', since],
    { env, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  const metrics = JSON.parse(result.stdout);
  assert.deepEqual(metrics.M1, { samples: 2, p50: 1, p75: 2, p90: 2, unknown: 0 });
  assert.equal(metrics.M2, 0.5);
  assert.equal(metrics.M3, 0.5);
  assert.equal(metrics.M4, 1);
  assert.equal(metrics.M5.swaps, 1);
  assert.equal(metrics.pushes, 2);
  assert.deepEqual(metrics.excluded, { halted: 0, baseSync: 0 });
});

function writePrLogs(stateDir, pr, rounds, observations) {
  const key = storageKey(pr);
  const roundsDir = path.join(stateDir, 'rounds');
  fs.mkdirSync(roundsDir, { recursive: true });
  fs.writeFileSync(path.join(roundsDir, `${key}.jsonl`), rounds.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
  if (observations) atomicJson(path.join(stateDir, 'guard', `${key}.json`), { pr, observations });
}

test('519 SC1: steward-metrics --github judges M3 from GitHub final checks, keeps live snapshot, caches reads and counts failures', async (t) => {
  const { stateDir, env } = fixture(t);
  const pr = `${repo}#1`;
  const makePush = (id, minute, beforeIndex, afterIndex, beforeChecks, afterChecks) => ({
    id, pr, type: 'push', at: at(minute),
    before_head: head(beforeIndex), after_head: head(afterIndex),
    before_classification: '要修', before_required_checks: beforeChecks, after_required_checks: afterChecks,
  });
  const unitPass = [required('unit', 'passed')];
  const unitFail = [required('unit', 'failed')];
  const rounds = [
    makePush('push:1', 1, 10, 11, [required('unit', 'passed'), { name: 'lint', result: 'passed', infra: false, required: false }], unitFail),
    makePush('push:2', 2, 10, 12, unitPass, unitFail),
    makePush('push:3', 3, 10, 13, unitPass, [required('unit', 'failed', true)]),
    makePush('push:4', 4, 10, 14, unitPass, unitPass),
    makePush('push:5', 5, 10, 15, unitPass, [required('unit', 'running')]),
    makePush('push:6', 6, 10, 16, unitPass, unitPass),
    makePush('push:7', 7, 10, 16, unitPass, unitPass),
    makePush('push:8', 8, 17, 18, [{ name: 'lint', result: 'passed', infra: false, required: false }], unitFail),
  ];
  writePrLogs(stateDir, pr, rounds, {
    'push:2': { red: true, checks: unitPass },
  });
  const reads = [];
  const remoteChecks = new Map([
    [head(10), [required('unit', 'passed'), required('lint', 'passed')]],
    [head(11), [required('unit', 'failed'), required('lint', 'passed')]],
    [head(12), [required('unit', 'passed')]],
    [head(13), [required('unit', 'failed', true)]],
    [head(14), [required('optional', 'passed')]],
    [head(15), [required('unit', 'running')]],
  ]);
  const output = [];
  const code = await stewardMetricsMain(['--since', since, '--github'], {
    env,
    output: (line) => output.push(JSON.parse(line)),
    readChecks: async (targetRepo, sha) => {
      assert.equal(targetRepo, repo);
      reads.push(sha);
      if (sha === head(16)) throw new Error('HTTP 503');
      return remoteChecks.get(sha);
    },
  });
  assert.equal(code, 0);
  const [metrics] = output;
  assert.equal(metrics.pushes, 8);
  assert.equal(metrics.M3, 1 / 3);
  assert.equal(metrics.M3Unknown, 5);
  assert.equal(metrics.M3Live, 2 / 7);
  assert.equal(metrics.M3LiveUnknown, 1);
  assert.equal(metrics.githubReadFailures, 1);
  assert.equal(metrics.githubReadLimitReached, false);
  assert.deepEqual(reads, [10, 11, 12, 13, 14, 15, 16].map(head));
});

test('519 SC1: steward-metrics --github and shared judgeGithubRed enforce read limits and isolate repos', async (t) => {
  const { stateDir, env } = fixture(t);
  const pr = `${repo}#1`;
  const unitPass = [required('unit', 'passed')];
  writePrLogs(stateDir, pr, [
    { ...push(1, unitPass, unitPass), before_head: head(1), after_head: head(2) },
    { ...push(2, unitPass, unitPass), before_head: head(3), after_head: head(4) },
  ]);
  const reads = [];
  const output = [];
  const code = await stewardMetricsMain(['--since', since, '--github'], {
    env,
    maxReads: 2,
    output: (line) => output.push(JSON.parse(line)),
    readChecks: async (_repo, sha) => {
      reads.push(sha);
      return sha === head(2) ? [required('unit', 'failed')] : [required('unit', 'passed')];
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(reads, [head(1), head(2)]);
  assert.equal(output[0].M3, 1);
  assert.equal(output[0].M3Unknown, 1);
  assert.equal(output[0].M3Live, 0);
  assert.equal(output[0].M3LiveUnknown, 0);
  assert.equal(output[0].githubReadFailures, 0);
  assert.equal(output[0].githubReadLimitReached, true);

  const crossRepoReads = [];
  const judged = await judgeGithubRed([
    { repo, beforeHead: head(1), afterHead: head(2), requiredChecks: ['unit'] },
    { repo: 'example-org/other-repo', beforeHead: head(1), afterHead: head(2), requiredChecks: ['unit'] },
    { repo, beforeHead: 'not-a-sha', afterHead: head(2), requiredChecks: ['unit'] },
  ], {
    readChecks: async (targetRepo, sha) => {
      crossRepoReads.push(`${targetRepo}@${sha}`);
      return sha === head(2) && targetRepo === repo ? [required('unit', 'failed')] : [required('unit', 'passed')];
    },
  });
  assert.deepEqual(judged, { verdicts: [true, false, null], githubReadFailures: 0, githubReadLimitReached: false });
  assert.deepEqual(crossRepoReads, [
    `${repo}@${head(1)}`, `${repo}@${head(2)}`,
    `example-org/other-repo@${head(1)}`, `example-org/other-repo@${head(2)}`,
  ]);
});

test('519 SC2: halted, baseSync, non-repair, out-of-window and other-repo pushes never hit GitHub', async (t) => {
  const { stateDir, env } = fixture(t);
  const pr = `${repo}#1`;
  const otherPr = 'example-org/other-repo#2';
  const unitPass = [required('unit', 'passed')];
  const make = (id, minute, b, a, extra = {}) => ({
    id, pr, type: 'push', at: at(minute), before_head: head(b), after_head: head(a),
    before_classification: '要修', before_required_checks: unitPass, after_required_checks: unitPass, ...extra,
  });
  writePrLogs(stateDir, pr, [
    make('push:eligible', 1, 1, 2),
    make('push:halted', 2, 3, 4),
    make('push:sync', 3, 5, 6),
    make('push:both', 4, 7, 8),
    make('push:healthy', 5, 9, 10, { before_classification: '没事' }),
    make('push:late', 6, 11, 12, { at: '2026-01-02T00:00:00.000Z' }),
  ], {
    'push:halted': { halted: true },
    'push:sync': { baseSync: true },
    'push:both': { halted: true, baseSync: true },
  });
  writePrLogs(stateDir, otherPr, [make('push:other', 7, 13, 14, { pr: otherPr })]);
  const reads = [];
  const output = [];
  const code = await stewardMetricsMain(
    ['--since', '2026-01-01', '--until', '2026-01-01', '--repo', repo, '--github'],
    {
      env,
      output: (line) => output.push(JSON.parse(line)),
      readChecks: async (_repo, sha) => {
        reads.push(sha);
        return unitPass;
      },
    },
  );
  assert.equal(code, 0);
  assert.deepEqual(reads, [head(1), head(2)]);
  assert.equal(output[0].pushes, 1);
  assert.deepEqual(output[0].excluded, { halted: 2, baseSync: 2 });
  assert.equal(output[0].M3, 0);
  assert.equal(output[0].M3Unknown, 0);
});

test('519 SC3: without --github, steward-metrics output is byte-for-byte identical to main and rejects bad flags', async (t) => {
  const { stateDir, env } = fixture(t);
  const pr = `${repo}#1`;
  const unitPass = [required('unit', 'passed')];
  writePrLogs(stateDir, pr, [
    push(1, unitPass, [required('unit', 'failed')]),
    push(2, unitPass, [required('unit', 'running')]),
    push(3, unitPass, unitPass),
  ], {
    'push:1': { enteredAt: at(0) },
    'push:3': { baseSync: true },
  });
  const lines = [];
  const code = await stewardMetricsMain(['--since', since], {
    env,
    readChecks: () => { throw new Error('must not query GitHub without --github'); },
    output: (line) => lines.push(line),
  });
  assert.equal(code, 0);
  assert.equal(lines.length, 1);
  const expected = JSON.stringify({
    pushes: 2,
    excluded: { halted: 0, baseSync: 1 },
    M1: { samples: 1, p50: 1, p75: 1, p90: 1, unknown: 1 },
    M2: 0.5,
    M3: 1,
    M3Unknown: 1,
    M4: 0,
    M5: { chores: {}, orders: {}, takeovers: 0, swaps: 0, stops: 0 },
    M6: { samples: 0, p50: null, max: null, unknown: 0 },
  });
  assert.equal(lines[0], expected);

  const errors = [];
  assert.equal(await stewardMetricsMain(['--since', since, '--github', '--github'], { env, log: (msg) => errors.push(msg) }), 1);
  assert.match(errors[0], /重复参数：--github/);
  assert.equal(await stewardMetricsMain(['--since', '--github', since], { env, log: (msg) => errors.push(msg) }), 1);
  assert.match(errors[1], /非法或缺值参数：--since/);
});
