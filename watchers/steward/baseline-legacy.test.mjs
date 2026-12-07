import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { calculateBaseline, main } from './bin/baseline-legacy.mjs';
import { at, fixture, head, required } from './fixtures/guard/cases.mjs';

test('SC7: baseline CLI reads only top-level legacy results and preserves unparsed totals', (t) => {
  const { directory, env } = fixture(t);
  const results = path.join(directory, 'results');
  fs.mkdirSync(path.join(results, 'history'), { recursive: true });
  fs.writeFileSync(path.join(results, 'history', 'ignored.json'), 'not json');
  fs.writeFileSync(path.join(directory, 'ignored.json'), 'not json');
  const write = (name, result) => fs.writeFileSync(path.join(results, name), JSON.stringify(result));
  const make = (index, number, pushed, dispatched, observedAt = at(index * 10)) => ({
    kind: 'mivo-repair-result', repo: 'example-org/example-repo', number, pushed, observedAt,
    dispatchId: dispatched, status: pushed ? 'waiting-ci' : 'blocked',
  });
  for (const [index, number, pushed] of [[1, 1, true], [2, 1, true], [3, 1, false], [4, 2, false], [5, 3, true]]) {
    const timestamp = index % 2 ? at(0) : at(0).replace(/[:.]/g, '-');
    write(`${index}.json`, make(index, number, pushed, `live-${number}-${timestamp}`));
  }
  write('unparsed.json', make(6, 2, false, 'malformed'));
  write('outside.json', make(7, 3, false, at(0), '2026-01-02T00:00:00.000Z'));
  write('other.json', { ...make(8, 3, false, at(0)), kind: 'other' });
  const before = fs.readdirSync(results).filter((name) => name.endsWith('.json'))
    .map((name) => [name, fs.readFileSync(path.join(results, name), 'utf8')]);
  const result = spawnSync(process.execPath, [
    'watchers/steward/bin/baseline-legacy.mjs', '--state', directory, '--since', '2026-01-01', '--until', '2026-01-01',
  ], { env, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  const { pushedDurationMinutes, pushedWithLaterPushRatio, window, ...legacy } = JSON.parse(result.stdout);
  assert.deepEqual(legacy, {
    results: 6, pushed: 3, statuses: { 'waiting-ci': 3, blocked: 3 },
    durationMinutes: { samples: 5, p50: 30, p75: 40, p90: 50, p95: 50 },
    unparsed: 1, unknownObservedAt: 0, pushedWithLaterResultRatio: 0.667, pushedWithUnknownPr: 0, maxResultsPerPr: 3,
  });
  assert.deepEqual(pushedDurationMinutes, { samples: 3, p50: 20, p75: 50, p90: 50, p95: 50 });
  assert.equal(pushedWithLaterPushRatio, 1 / 3);
  assert.deepEqual(window, { since: '2026-01-01', until: '2026-01-01' });
  for (const [name, contents] of before) assert.equal(fs.readFileSync(path.join(results, name), 'utf8'), contents);
});

test('515 SC2: GitHub evidence counts only completed, known required results', async (t) => {
  const { directory } = fixture(t);
  const resultDir = path.join(directory, 'results');
  fs.mkdirSync(resultDir);
  for (const [index, after] of [2, 3, 4, 5, 5, 6, 7].entries()) {
    fs.writeFileSync(path.join(resultDir, `${index}.json`), JSON.stringify({
      kind: 'mivo-repair-result', pushed: true, repo: 'example-org/example-repo', number: 1,
      observedAt: at(index + 1), dispatchId: at(0), sourceHead: head(1), head: head(after),
      ...(after === 2 ? { remoteHead: head(8) } : {}),
      ci: { requiredChecks: [{ name: 'unit' }] },
    }));
  }
  const reads = [];
  const checks = new Map([
    [1, [required('unit', 'passed')]],
    [3, [required('unit', 'running')]],
    [4, [required('unit', 'failed', true)]],
    [6, [required('optional', 'failed')]],
    [7, [required('unit', 'failed'), required('unit', 'running')]],
    [8, [required('unit', 'failed')]],
  ]);
  const output = [];
  const code = await main(['--state', directory, '--github', '--since', '2026-01-01'], {
    output: (line) => output.push(JSON.parse(line)),
    readChecks: async (repo, sha) => {
      assert.equal(repo, 'example-org/example-repo');
      reads.push(sha);
      if (sha === head(5)) throw new Error('HTTP 503');
      return checks.get(Number.parseInt(sha, 16));
    },
  });
  assert.equal(code, 0);
  const [{ red, unknownRed, redRate, githubReadFailures, githubReadLimitReached }] = output;
  assert.deepEqual({ red, unknownRed, redRate, githubReadFailures, githubReadLimitReached },
    { red: 2, unknownRed: 4, redRate: 2 / 3, githubReadFailures: 1, githubReadLimitReached: false });
  assert.deepEqual(reads, [1, 8, 3, 4, 5, 6, 7].map(head));
});

test('515 SC2: lookup budget counts unique reads and leaves unsampled pushes unknown', async () => {
  const result = {
    kind: 'mivo-repair-result', pushed: true, repo: 'example-org/example-repo', number: 1,
    observedAt: at(1), sourceHead: head(1), head: head(2), ci: { requiredChecks: [{ name: 'unit' }] },
  };
  const reads = [];
  const baseline = await calculateBaseline([result, result], {
    since: '2026-01-01', maxReads: 1, readChecks: (repo, sha) => {
      reads.push(sha);
      return [required('unit', 'passed')];
    },
  });
  assert.deepEqual(reads, [head(1)]);
  assert.equal(baseline.unknownRed, 2);
  assert.equal(baseline.redRate, null);
  assert.equal(baseline.githubReadLimitReached, true);
  assert.equal(baseline.githubReadFailures, 0);
});

test('515 SC2: synthetic scanning rows and failed source-check annotations do not hide a red push', async () => {
  const result = {
    kind: 'mivo-repair-result', pushed: true, repo: 'example-org/example-repo', number: 1,
    observedAt: at(1), sourceHead: head(1), head: head(2), ci: { requiredChecks: [
      { name: 'code-scanning', kind: 'code-scanning' }, { name: 'unit' }, { name: 'build' },
    ] },
  };
  const checks = {
    [head(1)]: [required('unit', 'passed'), required('build', 'failed', null)],
    [head(2)]: [required('unit', 'failed'), required('build', 'passed')],
    [head(3)]: [required('unit', 'failed', null), required('build', 'passed')],
    [head(4)]: [required('unit', 'failed'), required('build', 'failed', null)],
    [head(5)]: [required('unit', 'passed'), required('build', 'failed', null)],
    [head(6)]: [required('unit', 'failed')],
  };
  const { red, unknownRed, redRate } = await calculateBaseline([2, 3, 4, 5, 6].map((index) => ({ ...result, head: head(index) })), {
    since: '2026-01-01', readChecks: (_repo, sha) => checks[sha],
  });
  assert.deepEqual({ red, unknownRed, redRate }, { red: 3, unknownRed: 1, redRate: 0.75 });
});

test('519 SC4: baseline-legacy --github rejects duplicate --github and preserves output shape', async (t) => {
  const { directory } = fixture(t);
  const resultDir = path.join(directory, 'results');
  fs.mkdirSync(resultDir);
  fs.writeFileSync(path.join(resultDir, '1.json'), JSON.stringify({
    kind: 'mivo-repair-result', pushed: true, repo: 'example-org/example-repo', number: 1,
    observedAt: at(10), dispatchId: `live-1-${at(0)}`, sourceHead: head(1), head: head(2), status: 'waiting-ci',
    ci: { requiredChecks: [{ name: 'unit' }] },
  }));
  const errors = [];
  assert.equal(await main(['--state', directory, '--since', '2026-01-01', '--github', '--github'], {
    log: (msg) => errors.push(msg),
  }), 1);
  assert.match(errors[0], /重复参数：--github/);

  const output = [];
  const code = await main(['--state', directory, '--since', '2026-01-01', '--until', '2026-01-01', '--github'], {
    output: (line) => output.push(JSON.parse(line)),
    readChecks: async (_repo, sha) => [required('unit', sha === head(2) ? 'failed' : 'passed')],
  });
  assert.equal(code, 0);
  assert.deepEqual(output[0], {
    results: 1, pushed: 1, statuses: { 'waiting-ci': 1 },
    durationMinutes: { samples: 1, p50: 10, p75: 10, p90: 10, p95: 10 },
    pushedDurationMinutes: { samples: 1, p50: 10, p75: 10, p90: 10, p95: 10 },
    unparsed: 0, unknownObservedAt: 0,
    pushedWithLaterResultRatio: 0, pushedWithLaterPushRatio: 0, pushedWithUnknownPr: 0, maxResultsPerPr: 1,
    red: 1, unknownRed: 0, redRate: 1, githubReadFailures: 0, githubReadLimitReached: false,
    window: { since: '2026-01-01', until: '2026-01-01' },
  });
});
