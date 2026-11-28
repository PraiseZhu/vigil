import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { readFollower, writeFollower } from './bin/followers.mjs';
import { makeOrder, readOrders, readReceipt, writeOrder } from './bin/outbox.mjs';
import { loadProfile } from './bin/profile.mjs';
import { appendRound, readRounds } from './bin/round-log.mjs';
import { readPr, withPrLock, writePr } from './bin/state.mjs';
import { applyAck } from './bin/steward-ack.mjs';
import { runSteward } from './bin/steward.mjs';
import { at, fixture, head, PR, push, reviewProgress } from './fixtures/guard/cases.mjs';
import { check, fixtureClient, pull, thread, REPO, USER, REVIEWER } from './fixtures/pulls.mjs';

test('503 SC3 replay: five follow-up pushes, one remaining new thread, checkpoint only', async (t) => {
  const { env, stateDir } = fixture(t);
  const profile = loadProfile({ env });
  profile.policies[REPO] = { guard: { ignoreChecks: [/^review-pr/] }, trustedReviewers: [REVIEWER.login] };
  for (const { minute, ...fields } of reviewProgress()) {
    const client = fixtureClient({ get: () => pull(1, fields) });
    const result = await runSteward({ command: 'tick', profile, client, now: () => new Date(at(minute)), log: () => {} });
    const guardOrders = readOrders(stateDir).filter(({ type }) => ['swap', 'stop_and_notify', 'checkpoint'].includes(type));
    assert.deepEqual(guardOrders.map(({ type }) => type), minute >= 36 ? ['checkpoint'] : [], `minute ${minute}`);
    if (minute === 60) assert.equal(result.prs[0].threads.length, 1);
  }
});

const timestamp = (minute, second = 0) => new Date(Date.parse(at(minute)) + second * 1_000).toISOString();

const replyCases = [
  { scenario: 'reply before checks during a normal tick', reply: timestamp(25, 50), expectSwap: true },
  { scenario: 'reply before the previous observation', reply: at(23) },
  { scenario: 'reply at the previous observation', reply: at(24), expectSwap: true },
  { scenario: 'reply at the 30-minute observation limit', observation: 54, reply: at(25), expectSwap: true },
  { scenario: 'reply during a normal tick without checks', checks: false, reply: at(25), expectSwap: true },
  { scenario: 'reply by the PR author', author: USER, reply: at(26) },
  { scenario: 'reopened thread', reopened: true, expectSwap: true },
  { scenario: 'interrupted tick with a reply after checks', observation: 144, reply: at(143), expectSwap: true,
    fallback: /第 2 条.*GitHub.*间隔超 30 分钟/ },
  { scenario: 'interrupted tick with a reply before checks', observation: 144, reply: at(141),
    fallback: /第 2 条.*GitHub.*间隔超 30 分钟/ },
  { scenario: 'interrupted tick without checks', observation: 144, checks: false, reply: at(145), expectSwap: true,
    fallback: /第 3 条.*本轮观察.*间隔超 30 分钟.*无检查/ },
  ...[
    ['missing', {}, '缺字段'],
    ['null', { before_observed_at: null }, '为空'],
    ['invalid', { before_observed_at: 'not-a-timestamp' }, '无法解析'],
  ].flatMap(([label, fields, reason]) => [
    { scenario: `legacy ${label} field with a reply after observation`, legacy: fields, checks: false,
      reply: at(28), expectSwap: true, fallback: new RegExp(`第 3 条.*本轮观察.*${reason}.*无检查`) },
    { scenario: `legacy ${label} field with a reply before observation`, legacy: fields, checks: false,
      reply: at(26), fallback: new RegExp(`第 3 条.*本轮观察.*${reason}.*无检查`) },
  ]),
];

for (const { scenario, reply, checks = true, expectSwap = false, observation = 27, author = REVIEWER,
  reopened = false, legacy, fallback } of replyCases) {
  test(`503 SC2/SC4: ${scenario}`, async (t) => {
    const { env, stateDir } = fixture(t);
    const profile = loadProfile({ env });
    profile.policies[REPO] = { trustedReviewers: [REVIEWER.login] };
    const replies = [];
    const logs = [];
    const addReply = (createdAt) => replies.push({
      id: `reply-${replies.length}`, body: 'still failing', author,
      originalCommit: { oid: head(0) }, createdAt,
    });
    const tick = (index, minute, resolved = false) => {
      const discussion = thread('fix this', { resolved });
      discussion.comments.nodes.push(...replies.map((reply) => ({ ...reply, commit: { oid: head(index) } })));
      discussion.comments.totalCount += replies.length;
      const run = check('unit', 'SUCCESS', { startedAt: at(minute) });
      const currentChecks = checks && index >= 2 ? [{ ...run, checkSuite: {
        ...run.checkSuite, createdAt: timestamp(minute - (minute === 144 ? 2 : 1), 3),
      } }] : [];
      return runSteward({ command: 'tick', profile, now: () => new Date(at(minute)), log: (line) => logs.push(line),
        client: fixtureClient({ get: () => pull(1, { head: head(index), checks: currentChecks, threads: [discussion] }) }) });
    };
    await tick(0, 0);
    await tick(1, 3);
    await tick(1, 24);
    if (legacy) {
      await withPrLock(stateDir, PR, () => {
        appendRound(stateDir, PR, { ...push(2), ...legacy, at: at(observation) });
        writePr(stateDir, PR, { ...readPr(stateDir, PR), head: head(2), observed_at: at(observation), push_sequence: 2 });
      });
    }
    if (reply && !legacy) addReply(reply);
    logs.length = 0;
    await tick(2, observation, reopened);
    const assertFallback = () => {
      const entries = logs.filter((line) => line.includes('回复时间下界'));
      assert.equal(entries.length, fallback ? 1 : 0);
      if (fallback) {
        assert.ok(entries[0].includes(PR));
        assert.match(entries[0], fallback);
      }
    };
    if (legacy || reopened) {
      assertFallback();
      logs.length = 0;
      if (reply) addReply(reply);
      await tick(2, observation + 2);
    }
    const swaps = () => readOrders(stateDir).filter(({ type }) => type === 'swap');
    assert.equal(swaps().length, expectSwap ? 1 : 0);
    assertFallback();
    if (scenario !== 'reply before checks during a normal tick') return;
    await applyAck({ stateDir, orderId: swaps()[0].id, result: 'created',
      device: 'ExampleDevice', session: 'example-session', now: new Date(at(28)) });
    addReply(timestamp(28, 50));
    await tick(3, 30);
    const stops = () => readOrders(stateDir).filter(({ type }) => type === 'stop_and_notify');
    assert.equal(stops().length, 0);
    addReply(timestamp(31, 50));
    await tick(4, 33);
    assert.equal(stops().length, 1);
  });
}

function cli(command, env, ...args) {
  return spawnSync(process.execPath, [`watchers/steward/bin/${command}.mjs`, ...args], {
    env, encoding: 'utf8', timeout: 5000,
  });
}

test('SC4: tick stops at six pushes and resume clears halted and appends exactly once', async (t) => {
  const { env, stateDir } = fixture(t);
  const profile = loadProfile({ env });
  const logs = [];
  const tick = (index) => runSteward({
    command: 'tick', profile, now: () => new Date(at(index)), log: (message) => logs.push(message),
    client: fixtureClient({ get: () => pull(1, { head: head(index), checks: [check(`job-${index}`, 'FAILURE')] }) }),
  });
  for (let index = 0; index <= 5; index += 1) await tick(index);
  assert.equal(readPr(stateDir, PR).halted, false);
  assert.equal(readOrders(stateDir).filter(({ type }) => type === 'checkpoint').length, 1);
  assert.equal(readOrders(stateDir).filter(({ type }) => type === 'stop_and_notify').length, 0);
  await tick(6);
  assert.equal(readPr(stateDir, PR).halted, true);
  const orders = readOrders(stateDir);
  assert.equal(orders.filter(({ type }) => type === 'stop_and_notify').length, 1);
  await tick(6);
  await tick(7);
  assert.deepEqual(readOrders(stateDir), orders);

  const count = readRounds(stateDir, PR).length;
  for (const expected of [true, false]) {
    const resumed = cli('steward-resume', env, '--pr', PR);
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(JSON.parse(resumed.stdout).resumed, expected);
  }
  assert.equal(readPr(stateDir, PR).halted, false);
  assert.equal(readRounds(stateDir, PR).length, count + 1);
  assert.equal(readRounds(stateDir, PR).at(-1).type, 'resume');
  await tick(7);
  assert.equal(readPr(stateDir, PR).halted, false);
  assert.equal(readOrders(stateDir).filter(({ type }) => type === 'stop_and_notify').length, 1);
  assert.ok(logs.every((message) => !message.includes('处理失败')));
});

test('checkpoint remains queued while checks run; merge still removes all pending orders', async (t) => {
  const { env, stateDir } = fixture(t);
  const profile = loadProfile({ env });
  const tick = (index, checks, state = 'OPEN') => runSteward({
    command: 'tick', profile, now: () => new Date(at(index)), log: () => {},
    client: fixtureClient({ get: () => pull(1, { head: head(index), checks, state }) }),
  });
  for (let index = 0; index <= 3; index += 1) await tick(index, [check(`job-${index}`, 'FAILURE')]);
  const queued = readOrders(stateDir);
  const checkpoint = queued.find(({ type }) => type === 'checkpoint');
  assert.ok(checkpoint);
  assert.ok(queued.some(({ type }) => type === 'ensure_follower'));

  const waiting = await tick(3, [check('job-3', null, { status: 'IN_PROGRESS' })]);
  assert.equal(waiting.prs[0].classification, '等待中');
  assert.deepEqual(readOrders(stateDir), [checkpoint]);
  assert.equal(checkpoint.delivered, false);
  assert.equal(readReceipt(stateDir, checkpoint.id), null);

  for (const type of ['ensure_follower', 'swap', 'stop_and_notify']) {
    await writeOrder(stateDir, makeOrder({ type, pr: PR, head: head(3), reason: 'fixture' }));
  }
  await tick(3, [], 'MERGED');
  assert.deepEqual(readOrders(stateDir), []);
});

test('tick observes delayed failures on a repair head and uses them for swap and metrics', async (t) => {
  const { env, stateDir } = fixture(t);
  const profile = loadProfile({ env });
  const tick = (index, minute, checks, key) => runSteward({
    command: 'tick', profile, now: () => new Date(at(minute)), log: () => {},
    client: fixtureClient({ get: () => pull(1, {
      head: head(index), checks, threads: [thread('fix this', { author: { login: 'ExampleUser', __typename: 'User' } })]
        .map((item) => ({ ...item, id: key })),
    }) }),
  });
  await tick(0, 0, [check('unit', 'SUCCESS')], 'example-thread-0');
  await tick(1, 2, [check('unit', null, { status: 'IN_PROGRESS' }), check('build', 'SUCCESS')], 'example-thread-1');
  await tick(1, 3, [check('unit', 'FAILURE'), check('build', 'SUCCESS')], 'example-thread-1');
  await tick(2, 6, [check('build', null, { status: 'IN_PROGRESS' })], 'example-thread-2');
  assert.equal(readOrders(stateDir).some(({ type }) => type === 'swap'), false);
  await tick(2, 7, [check('build', 'FAILURE')], 'example-thread-2');
  assert.equal(readOrders(stateDir).filter(({ type }) => type === 'swap').length, 1);
  const result = cli('steward-metrics', env, '--since', '2026-01-01');
  assert.equal(result.status, 0, result.stderr);
  const { M1, M3 } = JSON.parse(result.stdout);
  assert.deepEqual(M1, { samples: 2, p50: 2, p75: 4, p90: 4, unknown: 0 });
  assert.equal(M3, 1);
});

test('guard ack CLI stores supported receipts; rejects invalid swap without changing follower', async (t) => {
  const { env, stateDir } = fixture(t);
  writePr(stateDir, PR, { halted: true });
  const original = writeFollower(stateDir, PR, { kind: 'original', takeover: false, device: 'example-old', session: 'example-before' });
  const orders = {};
  for (const type of ['checkpoint', 'swap', 'stop_and_notify']) {
    orders[type] = await writeOrder(stateDir, makeOrder({ type, pr: PR, head: head(1), reason: 'fixture' }));
  }
  const ack = (type, result, ...extra) => cli('steward-ack', env, '--order', orders[type].id, '--result', result, ...extra);
  for (const [type, result] of [['checkpoint', 'created'], ['swap', 'delivered'], ['swap', 'created'], ['stop_and_notify', 'gone']]) {
    const rejected = ack(type, result);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /unsupported receipt result|必须同时传/);
    assert.equal(readReceipt(stateDir, orders[type].id), null);
    assert.deepEqual(readFollower(stateDir, PR), original);
  }
  for (const [type, result, extra] of [
    ['checkpoint', 'gone', []],
    ['stop_and_notify', 'delivered', []],
    ['swap', 'created', ['--device', 'example-new', '--session', 'example-after']],
  ]) {
    const accepted = ack(type, result, ...extra);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(readReceipt(stateDir, orders[type].id).result, result);
  }
  const follower = readFollower(stateDir, PR);
  assert.deepEqual([follower.kind, follower.device, follower.session], ['dedicated', 'example-new', 'example-after']);
  assert.equal(readPr(stateDir, PR).guard.swapped, true);
  assert.equal(readPr(stateDir, PR).halted, true);
  assert.equal(ack('swap', 'created', '--device', 'example-new', '--session', 'example-later').status, 0);
  assert.deepEqual(readFollower(stateDir, PR), follower);
});

test('a locked PR rejects resume with no change to halted state or rounds', async (t) => {
  const { env, stateDir } = fixture(t);
  writePr(stateDir, PR, { halted: true });
  await withPrLock(stateDir, PR, () => {
    const result = cli('steward-resume', env, '--pr', PR);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /state locked/);
    assert.deepEqual(readRounds(stateDir, PR), []);
    assert.equal(readPr(stateDir, PR).halted, true);
  });
});
