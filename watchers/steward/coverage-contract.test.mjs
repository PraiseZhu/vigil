import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readFollower, writeFollower } from './bin/followers.mjs';
import { makeOrder, markDelivered, readOrders, readReceipt, writeOrder } from './bin/outbox.mjs';
import { loadProfile } from './bin/profile.mjs';
import { coverage } from './bin/stages/coverage.mjs';
import { applyAck } from './bin/steward-ack.mjs';
import { lookupOwner } from './bin/steward-owner.mjs';
import { main, runSteward } from './bin/steward.mjs';
import { atomicJson, readPr, storageKey, withPrLock, writePr } from './bin/state.mjs';
import { readRounds } from './bin/round-log.mjs';
import { calculateMetrics, readMetrics } from './bin/metrics.mjs';
import { BASE, check, connection, fixtureClient, pull, row, thread } from './fixtures/pulls.mjs';

const REPO = 'example-org/example-repo';
const PR = `${REPO}#7`;
const HEAD = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);
const START = Date.parse('2026-11-26T00:00:00Z');
const at = (minute) => new Date(START + minute * 60_000);
const recorded = { head: HEAD, classification: '要修' };
const original = { device: 'ExampleDevice', session: 'example-session', kind: 'original', takeover: false };
const dedicated = { device: 'DedicatedDevice', session: 'dedicated-session', kind: 'dedicated', takeover: true };
const noNetwork = 'data:text/javascript,' + encodeURIComponent(`
  import childProcess from 'node:child_process';
  import net from 'node:net';
  import { syncBuiltinESMExports } from 'node:module';
  function unexpectedCall() {
    process.stderr.write('unexpected network or external command call');
    throw new Error('unexpected network or external command call');
  }
  globalThis.fetch = unexpectedCall;
  net.Socket.prototype.connect = unexpectedCall;
  for (const method of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    childProcess[method] = unexpectedCall;
  }
  syncBuiltinESMExports();
`);

function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-contract-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'profile.json');
  fs.writeFileSync(file, JSON.stringify({
    authors: ['ExampleUser'], repos: [REPO], stateDir: 'state',
    policies: { [REPO]: { chores: { followerLogin: 'ExampleUser' } } },
    presence: { commands: { ExampleDevice: { host: 'exit 0', cindy: 'exit 0' } } },
  }));
  const profile = loadProfile({ file });
  const stateDir = profile.stateDir;
  const log = [];
  const tick = (minute, ...facts) => coverage({ profile, facts, now: () => at(minute), log: (line) => log.push(line) });
  const cli = (command, ...args) => spawnSync(process.execPath, [
    ...(command === 'steward-owner' ? ['--import', noNetwork] : []),
    `watchers/steward/bin/${command}.mjs`, ...args,
  ], {
    env: { STEWARD_PROFILE: file },
    encoding: 'utf8', timeout: 5_000,
  });
  const orders = (type) => readOrders(stateDir).filter((item) => !type || item.type === type);
  const addOrder = (type) => writeOrder(stateDir, makeOrder({
    type, pr: PR, head: HEAD, reason: 'fixture', created_at: at(0).toISOString(),
  }));
  const ack = (order, result, minute, target = {}) => applyAck({
    stateDir, orderId: order.id, result, now: at(minute), ...target,
  });
  return { stateDir, profile, log, tick, cli, orders, addOrder, ack };
}

function fact(number = 7, overrides = {}) {
  return { ...recorded, pr: `${REPO}#${number}`, repo: REPO, number, ...overrides };
}

test('503 SC5–SC8 replay: two PRs wait three hours for a base fix; dependency and running checks also pause idle timers', async (t) => {
  for (const reason of ['base_failure', 'dependency', 'running_check']) {
    const { stateDir, profile, orders, ack } = setup(t);
    const numbers = reason === 'base_failure' ? [7, 8] : [7];
    let waiting = true;
    const client = fixtureClient({
      listed: numbers.map((number) => row(number)),
      get: (repo, number) => pull(number, {
        body: reason === 'dependency' ? '合并顺序：等 #12 合入后' : '',
        checks: [check('unit', 'FAILURE'), ...(reason === 'running_check' && waiting
          ? [check('build', null, { status: number === 7 ? 'QUEUED' : 'IN_PROGRESS' })] : [])],
      }),
      getState: (repo, number) => {
        assert.deepEqual([repo, number], [REPO, 12]);
        return waiting ? 'open' : 'closed';
      },
      getBase: (repo, branch) => {
        assert.deepEqual([repo, branch], [REPO, 'main']);
        return { oid: waiting ? BASE : NEXT, statusCheckRollup: { contexts: connection([
          check('unit', reason === 'base_failure' && waiting ? 'FAILURE' : 'SUCCESS'),
        ]) } };
      },
    });
    const tick = (minute) => runSteward({ command: 'tick', profile, client, now: () => at(minute), log: () => {} });
    for (const number of numbers) writeFollower(stateDir, `${REPO}#${number}`, { ...original, status: 'online' });
    const beforeReminder = [];
    for (const minute of [0, 30, 60, 179]) {
      const result = await tick(minute);
      beforeReminder.push({ minute, orders: orders(), reasons: result.prs.map(({ waitReasons }) => waitReasons) });
    }
    assert.equal(beforeReminder[2].orders.filter(({ type }) => type === 'notify_human').length, 0,
      `${reason} at 60 minutes`);
    for (const step of beforeReminder) {
      assert.deepEqual(step.orders, [], `${reason} at ${step.minute} minutes`);
      assert.deepEqual(step.reasons, numbers.map(() => [reason]));
    }
    await tick(180);
    assert.equal(orders('nudge').length, numbers.length);
    for (const order of orders('nudge')) await ack(order, 'delivered', 180);
    await tick(219);
    assert.equal(orders('nudge').length, numbers.length);
    assert.equal(orders('notify_human').length, 0);
    waiting = false;
    await tick(220);
    await tick(249);
    assert.equal(orders('nudge').length, numbers.length);
    await tick(250);
    assert.equal(orders('nudge').length, numbers.length * 2);
    await tick(279);
    assert.equal(orders('notify_human').length, 0);
    await tick(280);
    assert.equal(orders('notify_human').length, numbers.length);
  }
});

test('503 SC6: a PR with only an in-progress required check is also reminded once', async (t) => {
  const { stateDir, profile, orders } = setup(t);
  writeFollower(stateDir, PR, { ...original, status: 'online' });
  const client = fixtureClient({ listed: [row(7)], get: () => pull(7, {
    checks: [check('build', null, { status: 'IN_PROGRESS' })],
  }) });
  for (const minute of [0, 60, 180, 240]) {
    const result = await runSteward({ command: 'tick', profile, client, now: () => at(minute), log: () => {} });
    assert.equal(result.prs[0].classification, '等待中');
    assert.equal(orders('nudge').length, minute < 180 ? 0 : 1);
    assert.equal(orders('notify_human').length, 0);
  }
});

test('503 SC8/SC10: failed wait reads log once per scan tick and do not mask true idle or offline', async (t) => {
  const { stateDir, profile, orders, log } = setup(t);
  const client = fixtureClient({ listed: [row(7)], get: () => pull(7, { checks: [check('unit', 'FAILURE')] }),
    getBase: () => { throw new Error('base checks unavailable'); } });
  const tick = (minute) => runSteward({ command: 'tick', profile, client, now: () => at(minute),
    log: (line) => log.push(line) });
  writeFollower(stateDir, PR, { ...original, status: 'online' });
  await tick(0);
  const result = await tick(60);
  assert.equal(result.prs[0].classification, '要修');
  assert.deepEqual(result.prs[0].waitReasons, []);
  assert.equal(orders('notify_human').length, 1);
  assert.equal(log.filter((line) => line.includes('等待事实读取失败') && line.includes('base checks unavailable')).length, 2);
  writeFollower(stateDir, PR, { ...original, status: 'offline', offline_at: at(60).toISOString() });
  await tick(69);
  assert.equal(orders('takeover').length, 0);
  await tick(70);
  assert.equal(orders('takeover').length, 1);
  assert.equal(orders('takeover')[0].payload.takeover_due_at, at(75).toISOString());
});

for (const classification of ['要修', '等待中']) {
  test(`503 SC8: waiting retains the follower probe and 15-minute takeover (${classification})`, async (t) => {
    const { stateDir, tick, orders, ack } = setup(t);
    const waiting = fact(7, { classification, waitReasons: ['running_check'] });
    writeFollower(stateDir, PR, { ...original, status: 'following' });
    await tick(0, waiting);
    await tick(4, waiting);
    assert.equal(orders('check_follower').length, 0);
    await tick(5, waiting);
    assert.equal(orders('check_follower').length, 1);
    await tick(6, waiting);
    assert.equal(orders('check_follower').length, 1);
    await ack(orders('check_follower')[0], 'offline', 6);
    await tick(15, waiting);
    assert.equal(orders('takeover').length, 0);
    await tick(16, waiting);
    await tick(22, waiting);
    assert.equal(orders('takeover').length, 1);
    assert.equal(orders('takeover')[0].payload.takeover_due_at, at(21).toISOString());
    assert.equal(orders('notify_human').length, 0);
  });
}

test('503 SC8: waiting keeps probe retries, timeout and replacement after gone', async (t) => {
  const { stateDir, tick, orders, ack } = setup(t);
  const waiting = fact(7, { classification: '等待中', waitReasons: ['running_check'] });
  writeFollower(stateDir, PR, { ...original, status: 'following' });
  await tick(0, waiting);
  await tick(5, waiting);
  assert.equal(orders('check_follower').length, 1);
  await markDelivered(stateDir, orders('check_follower')[0].id);
  for (const [minute, attempt] of [[15, 2], [25, 3]]) {
    await tick(minute, waiting);
    await tick(minute + 1, waiting);
    const retry = orders('check_follower').find((order) => order.payload.attempt === attempt);
    assert.ok(retry, `retry ${attempt}`);
    await markDelivered(stateDir, retry.id);
  }
  await tick(35, waiting);
  await tick(36, waiting);
  assert.equal(orders('notify_human').length, 1);
  assert.match(orders('notify_human')[0].reason, /check_follower .*仍无回执/);
  await ack(orders('check_follower').find((order) => order.payload.attempt === 3), 'gone', 36);
  assert.equal(readFollower(stateDir, PR), null);
  await tick(37, waiting);
  await tick(38, waiting);
  assert.equal(orders('ensure_follower').length, 1);
});

test('503 SC9: profile validates three positive minute settings and stage uses them', async (t) => {
  const { stateDir, profile, orders, tick } = setup(t);
  const file = path.join(stateDir, '..', 'profile.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(profile.policies[REPO].coverage, { nudgeMinutes: 30, notifyMinutes: 60, waitNudgeMinutes: 180 });
  for (const field of ['nudgeMinutes', 'notifyMinutes', 'waitNudgeMinutes']) {
    for (const invalid of [0, -1, 1.5, null, '10']) {
      config.policies[REPO].coverage = { [field]: invalid };
      fs.writeFileSync(file, JSON.stringify(config));
      assert.throws(() => loadProfile({ file }), new RegExp(`coverage\\.${field}`));
    }
  }
  config.policies[REPO].coverage = { nudgeMinutes: 3, notifyMinutes: 6, waitNudgeMinutes: 9 };
  fs.writeFileSync(file, JSON.stringify(config));
  Object.assign(profile, loadProfile({ file }));
  writeFollower(stateDir, PR, { ...original, status: 'online' });
  await tick(0, fact(7, { waitReasons: ['dependency'] }));
  await tick(8, fact(7, { waitReasons: ['dependency'] }));
  assert.equal(orders('nudge').length, 0);
  await tick(9, fact(7, { waitReasons: ['dependency'] }));
  assert.equal(orders('nudge').length, 1);
  await tick(10, fact());
  await tick(13, fact());
  assert.equal(orders('nudge').length, 2);
  await tick(15, fact());
  assert.equal(orders('notify_human').length, 0);
  await tick(16, fact());
  assert.equal(orders('notify_human').length, 1);
});

for (const type of ['check_follower', 'nudge']) {
  test(`rule 5: ${type} gone allows exactly one fresh ensure on the same head`, async (t) => {
    const { stateDir, tick, orders, addOrder, ack } = setup(t);
    await tick(0, fact());
    await ack(orders('ensure_follower')[0], 'following', 1, original);
    await ack(await addOrder(type), 'gone', 2);
    assert.equal(readFollower(stateDir, PR), null);
    await tick(3, fact());
    await tick(4, fact());
    const ensure = orders('ensure_follower');
    assert.equal(ensure.length, 2);
    assert.ok(ensure.every(({ head }) => head === HEAD));
    assert.equal(lookupOwner({ stateDir, pr: PR }).pending_orders, 1);
  });
}

for (const terminal of ['MERGED', 'CLOSED']) {
  test(`507 SC5: runSteward confirms ${terminal} before cleaning orders and follower registration`, async (t) => {
    const { stateDir, profile, orders, addOrder, ack } = setup(t);
    const unassigned = `${REPO}#8`;
    writePr(stateDir, unassigned, recorded);
    writePr(stateDir, PR, recorded);
    writeFollower(stateDir, PR, original);
    await addOrder('check_follower');
    const calls = [];
    let listFailed = true;
    let status;
    const client = {
      listOpenPulls: async () => {
        if (listFailed) throw new Error('discovery failed');
        return [];
      },
      getPull: async (repo, number) => {
        calls.push([repo, number]);
        if (listFailed) throw new Error('pull unavailable');
        return { number, state: status };
      },
    };
    const tick = () => runSteward({ command: 'tick', profile, client, now: () => at(0), log: () => {} });
    assert.equal((await tick()).discoveryErrors.length, 1);
    assert.deepEqual(calls.sort((left, right) => left[1] - right[1]), [[REPO, 7], [REPO, 8]]);
    assert.equal(lookupOwner({ stateDir, pr: PR }).managed, true);
    listFailed = false;
    await tick();
    assert.equal(orders().length, 1);
    assert.ok(readFollower(stateDir, PR));
    status = terminal;
    await tick();
    assert.ok(calls.some(([repo, number]) => repo === REPO && number === 8));
    if (terminal === 'MERGED') {
      const [archive] = orders('archive_follower');
      assert.deepEqual(orders(), [archive]);
      assert.deepEqual(archive.payload.target, { device: original.device, session: original.session, kind: original.kind });
      assert.ok(readFollower(stateDir, PR));
      await tick();
      assert.deepEqual(orders(), [archive]);
      await ack(archive, 'archived', 1);
      await tick();
      assert.deepEqual(orders(), [archive]);
    } else {
      assert.deepEqual(orders(), []);
    }
    assert.deepEqual(lookupOwner({ stateDir, pr: PR }),
      { managed: false, state: '不管', follower: null, pending_orders: 0 });
    assert.equal(lookupOwner({ stateDir, pr: unassigned }).managed, false);
  });
}

test('coverage reports a locked middle PR and still handles both neighbors', async (t) => {
  const { stateDir, tick, log, orders } = setup(t);
  await withPrLock(stateDir, `${REPO}#8`, () => tick(0, fact(), fact(8), fact(9)));
  assert.deepEqual(orders('ensure_follower').map(({ pr }) => pr).sort(), [PR, `${REPO}#9`]);
  assert.ok(log.some((line) => line.includes(`${REPO}#8`) && line.includes('state locked')));
});

test('507 SC1: only the eleventh repair push stops; repeated CI, review and regressions do not swap', async (t) => {
  for (const reason of ['ci', 'review', 'red-after-green']) {
    const { stateDir, profile, orders } = setup(t);
    profile.policies[REPO].trustedReviewers = ['app/example-reviewer'];
    let head = HEAD;
    let minute = 0;
    const client = fixtureClient({ listed: [row(7)], get: () => {
      const discussion = thread('P2: 仍未修好', { outdated: false });
      const first = discussion.comments.nodes[0];
      const confirmed = { ...discussion, comments: connection([first, { ...first,
        id: `reply-${minute}`, databaseId: 2, createdAt: at(minute).toISOString() }]) };
      return pull(7, {
        head, ...(reason === 'red-after-green' ? { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' } : {}),
        checks: reason === 'ci' ? [check('unit', 'FAILURE')] : reason === 'red-after-green'
          ? [check('unit', minute % 2 ? 'FAILURE' : 'SUCCESS'), check('build', 'FAILURE')] : [],
        threads: reason === 'review' ? [confirmed] : [],
      });
    } });
    const tick = () => runSteward({ command: 'tick', client, profile, now: () => at(minute), log: () => {} });
    for (minute = 0; minute <= 11; minute += 1) {
      if (minute) head = minute.toString(16).padStart(40, '0');
      const { prs } = await tick();
      assert.equal(prs[0].classification, '要修', reason);
      assert.ok(orders('ensure_follower').some((order) => order.head === head), reason);
      assert.equal(orders('stop_and_notify').length, minute === 11 ? 1 : 0, reason);
      assert.equal(readPr(stateDir, PR).halted, minute === 11, reason);
    }
    await tick();
    await tick();
    assert.equal(readRounds(stateDir, PR).filter(({ type }) => type === 'push').length, 11, reason);
    assert.deepEqual(readOrders(stateDir, { includeRetired: true }).map(({ type }) => type).sort(),
      [...Array(12).fill('ensure_follower'), 'stop_and_notify'], reason);
  }
});

test('507 SC1/SC2: legacy halted is honored, resume starts at zero, and the per-repo override stops at four', async (t) => {
  const { stateDir, profile, orders, cli } = setup(t);
  profile.policies[REPO].guard = { stopAfter: 4 };
  let head = HEAD;
  const client = fixtureClient({ listed: [row(7)], get: () => pull(7, { head, checks: [check('unit', 'FAILURE')] }) });
  let minute = 0;
  const tick = () => runSteward({ command: 'tick', client, profile, now: () => at(minute++), log: () => {} });
  writePr(stateDir, PR, { ...recorded, halted: true });
  for (const number of [1, 2, 3, 4, 5]) {
    head = number.toString(16).padStart(40, '0');
    await tick();
  }
  assert.equal(readPr(stateDir, PR).halted, true);
  assert.deepEqual(orders(), []);
  const resume = cli('steward-resume', '--pr', PR);
  assert.equal(resume.status, 0, resume.stderr);
  assert.equal(JSON.parse(resume.stdout).resumed, true);
  await tick();
  assert.equal(orders('ensure_follower').length, 1);
  for (const number of [6, 7, 8, 9]) {
    head = number.toString(16).padStart(40, '0');
    await tick();
    assert.equal(orders('stop_and_notify').length, number === 9 ? 1 : 0);
    assert.equal(readPr(stateDir, PR).halted, number === 9);
  }
  const secondResume = cli('steward-resume', '--pr', PR);
  assert.equal(secondResume.status, 0, secondResume.stderr);
  for (const number of [10, 11, 12, 13]) {
    head = number.toString(16).padStart(40, '0');
    await tick();
    assert.equal(orders('stop_and_notify').length, number === 13 ? 2 : 1);
  }
});

test('509 SC1/SC2/SC4: one failed rename does not duplicate or prematurely mark a stop', async (t) => {
  for (const mode of ['new heads', 'same head', 'order write']) {
    await t.test(mode, async (subtest) => {
      const { stateDir, profile, orders, log } = setup(subtest);
      profile.policies[REPO].guard = { stopAfter: 1 };
      let head = HEAD;
      const client = fixtureClient({ listed: [row(7)], get: () => pull(7, {
        head, checks: [check('unit', 'FAILURE')],
      }) });
      const tick = (minute) => runSteward({ command: 'tick', client, profile,
        now: () => at(minute), log: (line) => log.push(line) });
      await tick(0);

      const stateFile = path.join(stateDir, 'prs', `${storageKey(PR)}.json`);
      const orderDir = path.join(stateDir, 'outbox', 'orders');
      const rename = fs.renameSync;
      let failed = false;
      subtest.mock.method(fs, 'renameSync', (source, destination) => {
        const matches = mode === 'order write' ? path.dirname(destination) === orderDir : destination === stateFile;
        if (!failed && matches) {
          const record = JSON.parse(fs.readFileSync(source, 'utf8'));
          if (mode === 'order write' ? record.type === 'stop_and_notify' : record.halted === true) {
            failed = true;
            throw new Error('fixture stop write failure');
          }
        }
        return rename(source, destination);
      });

      head = NEXT;
      await tick(1);
      assert.equal(failed, true);
      assert.equal(readPr(stateDir, PR).halted, false);
      const initialOrders = orders('stop_and_notify');
      assert.equal(initialOrders.length, mode === 'order write' ? 0 : 1);
      assert.ok(log.some((line) => line.includes('fixture stop write failure')));

      if (mode === 'new heads') head = 'c'.repeat(40);
      await tick(2);
      assert.equal(readPr(stateDir, PR).halted, true);
      if (mode === 'new heads') head = 'd'.repeat(40);
      await tick(3);
      const finalOrders = orders('stop_and_notify');
      assert.equal(finalOrders.length, 1);
      assert.equal(finalOrders[0].head, NEXT);
      if (initialOrders.length) assert.deepEqual(finalOrders, initialOrders);
      assert.equal(readPr(stateDir, PR).halted, true);
    });
  }
});

test('509 SC3: the eleventh repair push stops once per cycle even at the same head', async (t) => {
  const { stateDir, profile, orders, cli } = setup(t);
  let head = HEAD;
  let minute = 0;
  const client = fixtureClient({ listed: [row(7)], get: () => pull(7, {
    head, checks: [check('unit', 'FAILURE')],
  }) });
  const tick = () => runSteward({ command: 'tick', client, profile, now: () => at(minute++), log: () => {} });
  await tick();

  for (const previousStops of [0, 1]) {
    for (let count = 1; count <= 11; count += 1) {
      head = count.toString(16).padStart(40, '0');
      await tick();
      assert.equal(orders('stop_and_notify').length, previousStops + Number(count === 11));
      assert.equal(readPr(stateDir, PR).halted, count === 11);
    }
    if (!previousStops) {
      const resume = cli('steward-resume', '--pr', PR);
      assert.equal(resume.status, 0, resume.stderr);
      assert.equal(JSON.parse(resume.stdout).resumed, true);
      assert.equal(readPr(stateDir, PR).halted, false);
    }
  }
  const stops = orders('stop_and_notify');
  assert.ok(stops.every((order) => order.head === head));
  assert.notEqual(stops[0].id, stops[1].id);
});

test('507 SC2: retired orders are inert while legacy stop still accepts a receipt', async (t) => {
  const { stateDir, cli, orders } = setup(t);
  writePr(stateDir, PR, { ...recorded, halted: true });
  writeFollower(stateDir, PR, original);
  for (const [type, result] of [['checkpoint', 'delivered'], ['swap', 'created']]) {
    const id = storageKey(type);
    atomicJson(path.join(stateDir, 'outbox', 'orders', `${id}.json`), {
      id, pr: PR, head: HEAD, type, reason: 'legacy fixture', attempts: 0, delivered: false,
      created_at: at(0).toISOString(), payload: {},
    });
    const before = fs.readdirSync(stateDir, { recursive: true }).sort().filter((file) => file.endsWith('.json'))
      .map((file) => [file, fs.readFileSync(path.join(stateDir, file), 'utf8')]);
    const ack = cli('steward-ack', '--order', id, '--result', result, '--device', 'OtherDevice', '--session', 'other-session');
    assert.equal(ack.status, 2);
    assert.match(ack.stderr, /order not found/);
    assert.deepEqual(fs.readdirSync(stateDir, { recursive: true }).sort().filter((file) => file.endsWith('.json'))
      .map((file) => [file, fs.readFileSync(path.join(stateDir, file), 'utf8')]), before);
  }
  assert.deepEqual(orders(), []);
  const id = storageKey('legacy-stop');
  atomicJson(path.join(stateDir, 'outbox', 'orders', `${id}.json`), {
    id, pr: PR, head: HEAD, type: 'stop_and_notify', reason: 'legacy fixture', attempts: 0, delivered: false,
    created_at: at(0).toISOString(), payload: {},
  });
  const stop = cli('steward-ack', '--order', id, '--result', 'delivered');
  assert.equal(stop.status, 0, stop.stderr);
  assert.equal(readReceipt(stateDir, id).result, 'delivered');
  assert.equal(readPr(stateDir, PR).halted, true);
  assert.equal(readFollower(stateDir, PR).session, original.session);
});

test('507 SC3/SC5/SC7: partial discovery still closes confirmed PRs and previews without writes', async (t) => {
  const { stateDir, profile, orders, log } = setup(t);
  const failingRepo = 'unavailable-org/example-repo';
  profile.repos.push(failingRepo);
  const pr = (number) => `${REPO}#${number}`;
  for (const number of [7, 8, 9, 10, 11, 12, 13]) writePr(stateDir, pr(number), recorded);
  for (const number of [7, 8, 9, 10]) writeFollower(stateDir, pr(number), original);
  writeFollower(stateDir, pr(11), { ...original, device: null });
  writeFollower(stateDir, pr(12), { ...original, session: '' });
  const probes = [];
  const client = fixtureClient({ get: (repo, number) => {
    probes.push([repo, number]);
    if (number === 10) throw new Error('pull unavailable');
    return pull(number, { state: { 8: 'CLOSED', 9: 'OPEN' }[number] ?? 'MERGED' });
  } });
  client.listOpenPulls = async (repo) => {
    if (repo === failingRepo) throw new Error('GitHub request failed (HTTP 403)');
    return [];
  };
  const errors = [{ scope: failingRepo, reason: 'GitHub request failed (HTTP 403)' }];
  const tick = (minute) => runSteward({ command: 'tick', client, profile,
    now: () => at(minute), log: (line) => log.push(line) });
  const file = path.join(stateDir, '..', 'profile.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...config, repos: profile.repos }));
  const beforeFiles = fs.readdirSync(stateDir, { recursive: true }).sort();
  const output = [];
  assert.equal(await main(['tick', '--dry-run'], { client, env: { STEWARD_PROFILE: file },
    log: () => {}, output: (line) => output.push(JSON.parse(line)) }), 0);
  assert.deepEqual(output[0].discoveryErrors, errors);
  assert.deepEqual(output[0].plannedOrders.map(({ type, pr }) => [type, pr]), [['archive_follower', PR]]);
  assert.deepEqual(fs.readdirSync(stateDir, { recursive: true }).sort(), beforeFiles);
  assert.deepEqual(orders(), []);

  const followers = [9, 10].map((number) => readFollower(stateDir, pr(number)));
  probes.length = 0;
  const result = await tick(1);
  assert.deepEqual(result.discoveryErrors, errors);
  assert.deepEqual(probes.sort((left, right) => left[1] - right[1]),
    [7, 8, 9, 10, 11, 12, 13].map((number) => [REPO, number]));
  const [archive] = orders();
  assert.deepEqual([archive.type, archive.pr], ['archive_follower', PR]);
  assert.ok(readFollower(stateDir, PR));
  assert.equal(readFollower(stateDir, pr(8)), null);
  assert.equal(readPr(stateDir, pr(8)).classification, '不管');
  assert.deepEqual([9, 10].map((number) => readFollower(stateDir, pr(number))), followers);
  assert.deepEqual([9, 10].map((number) => readPr(stateDir, pr(number)).classification), ['要修', '要修']);
  assert.equal(readFollower(stateDir, pr(11)), null);
  assert.equal(readFollower(stateDir, pr(12)), null);
  await markDelivered(stateDir, archive.id);
  await tick(31);
  assert.deepEqual(orders().map(({ id }) => id), [archive.id]);
  assert.ok(readFollower(stateDir, PR));
  assert.ok(log.some((line) => line.includes('archive_follower 超时未回执')));
});

test('515 SC3: merge from the base and a push while halted do not count as repairs', async (t) => {
  const { stateDir, profile, orders } = setup(t);
  profile.policies[REPO].guard = { stopAfter: 2 };
  const synced = 'd'.repeat(40);
  const repaired = 'e'.repeat(40);
  const haltedHead = 'f'.repeat(40);
  const olderBase = '1'.repeat(40);
  const otherBranch = '2'.repeat(40);
  let head = HEAD;
  let conclusion = 'SUCCESS';
  const parents = new Map([[synced, [HEAD, olderBase]], [repaired, [synced, otherBranch]],
    [NEXT, [repaired]], [haltedHead, [NEXT]]]);
  const reads = [];
  const client = fixtureClient({ listed: [row(7)], get: () => pull(7, {
    head, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', checks: [check('unit', conclusion)],
  }) });
  client.getCommitParents = async (repo, sha) => {
    assert.equal(repo, REPO);
    reads.push(sha);
    return parents.get(sha).map((sha) => ({ sha }));
  };
  client.compareBase = async (repo, sha, base) => {
    assert.equal(repo, REPO);
    assert.equal(base, BASE);
    return { behindBy: sha === olderBase ? 0 : 1 };
  };
  for (const [minute, next, result, halted] of [
    [0, HEAD, 'SUCCESS', false],
    [10, synced, 'FAILURE', false],
    [20, repaired, 'SUCCESS', false],
    [30, NEXT, 'FAILURE', true],
    [35, NEXT, 'FAILURE', true],
    [40, haltedHead, 'FAILURE', true],
  ]) {
    head = next;
    conclusion = result;
    await runSteward({ command: 'tick', client, profile, now: () => at(minute), log: () => {} });
    assert.equal(readPr(stateDir, PR).halted, halted);
    assert.equal(orders('stop_and_notify').length, halted ? 1 : 0);
  }
  assert.deepEqual(reads, [synced, repaired, NEXT, haltedHead]);
  const data = readMetrics(stateDir);
  const [basePush, unrelatedMerge, stoppingPush, haltedPush] = data.rounds.filter(({ type }) => type === 'push');
  const { observations } = data.records.find(({ pr }) => pr === PR);
  assert.deepEqual([basePush, unrelatedMerge, stoppingPush, haltedPush].map(({ id }) =>
    [observations[id].baseSync, observations[id].halted]), [[true, false], [false, false], [false, false], [false, true]]);
  assert.equal(orders('stop_and_notify')[0].payload.push_id, stoppingPush.id);

  const { pushes, excluded, M1, M2, M3, M3Unknown, M4 } = calculateMetrics(data, { since: '2026-11-26' });
  assert.deepEqual({ pushes, excluded, M1, M2, M3, M3Unknown, M4 }, {
    pushes: 2, excluded: { halted: 1, baseSync: 1 },
    M1: { samples: 2, p50: 10, p75: 10, p90: 10, unknown: 0 },
    M2: 0.5, M3: 0.5, M3Unknown: 0, M4: 0,
  });
});

test('515 SC3: unavailable merge evidence does not stop a PR on a base sync push', async (t) => {
  const { stateDir, profile, orders } = setup(t);
  profile.policies[REPO].guard = { stopAfter: 1 };
  const synced = 'd'.repeat(40);
  let head = HEAD;
  let syncReads = 0;
  const client = fixtureClient({ listed: [row(7)], get: () => pull(7, { head, checks: [check('unit', 'FAILURE')] }) });
  client.getCommitParents = async (_repo, sha) => {
    if (sha === synced && ++syncReads === 1) throw new Error('GitHub temporarily unavailable');
    return (sha === synced ? [HEAD, BASE] : [synced]).map((sha) => ({ sha }));
  };
  const tick = (minute) => runSteward({ command: 'tick', client, profile, now: () => at(minute), log: () => {} });
  const stopped = () => orders('stop_and_notify').length;
  await tick(0);
  head = synced;
  await tick(1);
  assert.equal(stopped(), 0);
  assert.equal(readPr(stateDir, PR).halted, false);
  assert.equal(syncReads, 2);
  assert.equal(calculateMetrics(readMetrics(stateDir), { since: '2026-11-26' }).excluded.baseSync, 1);
  head = NEXT;
  await tick(2);
  assert.equal(stopped(), 1);
  assert.equal(readPr(stateDir, PR).halted, true);
});

test('515 SC3: persistent lookup failure keeps the eleven-push stop in force after a retry', async (t) => {
  const { stateDir, profile, orders } = setup(t);
  let head = HEAD;
  const client = fixtureClient({ listed: [row(7)], get: () => pull(7, { head, checks: [check('unit', 'FAILURE')] }) });
  client.getCommitParents = async () => { throw new Error('GitHub unavailable'); };
  const tick = (minute) => runSteward({ command: 'tick', client, profile, now: () => at(minute), log: () => {} });
  await tick(0);
  for (let index = 1; index <= 11; index += 1) {
    head = index.toString(16).padStart(40, '0');
    await tick(index);
    assert.equal(orders('stop_and_notify').length, index === 11 ? 1 : 0);
  }
  assert.equal(readPr(stateDir, PR).halted, true);
  assert.match(orders('stop_and_notify')[0].reason, /11 次/);
});

test('515 SC3: the next push rechecks a prior unknown before counting both repairs', async (t) => {
  const { stateDir, profile, orders } = setup(t);
  profile.policies[REPO].guard = { stopAfter: 2 };
  const latest = 'd'.repeat(40);
  let head = HEAD;
  const reads = [];
  const client = fixtureClient({ listed: [row(7)], get: () => pull(7, { head, checks: [check('unit', 'FAILURE')] }) });
  client.getCommitParents = async (_repo, sha) => {
    reads.push(sha);
    if (sha === NEXT) throw new Error('GitHub unavailable for previous push');
    return [{ sha: NEXT }];
  };
  const tick = (minute) => runSteward({ command: 'tick', client, profile, now: () => at(minute), log: () => {} });
  await tick(0);
  head = NEXT;
  await tick(1);
  assert.equal(orders('stop_and_notify').length, 0);
  head = latest;
  await tick(2);
  assert.deepEqual(reads, [NEXT, latest, NEXT]);
  const [previous] = readRounds(stateDir, PR).filter(({ type }) => type === 'push');
  assert.equal(readMetrics(stateDir).records.find(({ pr }) => pr === PR).observations[previous.id].baseSync, false);
  assert.match(orders('stop_and_notify')[0].reason, /2 次/);
});

test('515 SC3: a sync head can stop on already-counted repairs without counting the sync', async (t) => {
  const { stateDir, profile, orders } = setup(t);
  profile.policies[REPO].guard = { stopAfter: 1 };
  let head = HEAD;
  let conclusion = 'FAILURE';
  const synced = 'd'.repeat(40);
  const client = fixtureClient({ listed: [row(7)], get: () => pull(7, {
    head, checks: [check('unit', conclusion, conclusion ? {} : { status: 'IN_PROGRESS' })],
  }) });
  client.getCommitParents = async (_repo, sha) => (sha === synced ? [NEXT, BASE] : [HEAD]).map((sha) => ({ sha }));
  const tick = (minute) => runSteward({ command: 'tick', client, profile, now: () => at(minute), log: () => {} });
  await tick(0);
  head = NEXT;
  conclusion = null;
  await tick(1);
  assert.equal(readPr(stateDir, PR).classification, '等待中');
  assert.equal(orders('stop_and_notify').length, 0);
  head = synced;
  conclusion = 'FAILURE';
  await tick(2);
  const [repair] = readRounds(stateDir, PR).filter(({ type }) => type === 'push');
  const [stop] = orders('stop_and_notify');
  assert.equal(stop.head, synced);
  assert.equal(stop.payload.push_id, repair.id);
  assert.match(stop.reason, /1 次/);
  assert.equal(readPr(stateDir, PR).halted, true);
});

test('507 SC8: metrics retain delayed check results, reviewer confirmation and reopened threads', async (t) => {
  const { stateDir, profile } = setup(t);
  profile.policies[REPO].trustedReviewers = ['app/example-reviewer'];
  const originalThread = thread('P2: still needs repair', { outdated: false });
  const ownReview = originalThread.comments.nodes[0];
  const confirmed = { ...originalThread, comments: connection([ownReview, {
    ...ownReview, id: 'review-reply', databaseId: 2, createdAt: at(25).toISOString(),
  }]) };
  const reopenable = { ...thread('P2: separate finding', { outdated: false }), id: 'reopenable-thread' };
  let observed;
  const client = fixtureClient({ listed: [row(7)], get: () => pull(7, {
    ...observed, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY',
  }) });
  for (const [minute, head, status, discussion] of [
    [0, HEAD, 'SUCCESS', [originalThread, reopenable]],
    [10, NEXT, 'RUNNING', [originalThread, reopenable]],
    [12, NEXT, 'FAILURE', [originalThread, reopenable]],
    [25, BASE, 'SUCCESS', [confirmed, reopenable]],
    [28, BASE, 'SUCCESS', [confirmed, { ...reopenable, isResolved: true }]],
    [40, 'd'.repeat(40), 'RUNNING', [originalThread, reopenable]],
  ]) {
    const checks = status === 'RUNNING' ? [check('unit', null, { status: 'IN_PROGRESS' })] : [check('unit', status)];
    observed = { head, checks, threads: discussion };
    const result = await runSteward({ command: 'tick', client, profile, now: () => at(minute), log: () => {} });
    assert.equal(result.prs[0].classification, '要修');
  }
  const data = readMetrics(stateDir);
  const pushes = data.rounds.filter(({ type }) => type === 'push');
  const { observations } = data.records.find(({ pr }) => pr === PR);
  assert.equal(observations[pushes[0].id].checks[0].result, 'failed');
  assert.deepEqual(observations[pushes[1].id].confirmedThreads, [originalThread.id]);
  assert.deepEqual(observations[pushes[2].id].reopenedThreads, [reopenable.id]);
  const { M1, M2, M3, M3Unknown, M4 } = calculateMetrics(data, { since: '2026-11-26' });
  assert.deepEqual({ M1, M2, M3, M3Unknown, M4 }, {
    M1: { samples: 3, p50: 15, p75: 15, p90: 15, unknown: 0 },
    M2: 2 / 3, M3: 1 / 2, M3Unknown: 1, M4: 2,
  });
});

test('507 SC8: observation read and write failures do not block the stop order', async (t) => {
  for (const mode of ['bad-json', 'write-failure']) {
    await t.test(mode, async (subtest) => {
      const { stateDir, profile, orders, log } = setup(subtest);
      profile.policies[REPO].guard = { stopAfter: 1 };
      let head = HEAD;
      const client = fixtureClient({ listed: [row(7)], get: () => pull(7, {
        head, checks: [check('unit', 'FAILURE')],
      }) });
      const tick = (minute) => runSteward({ command: 'tick', client, profile,
        now: () => at(minute), log: (line) => log.push(line) });
      await tick(0);
      const file = path.join(stateDir, 'guard', `${storageKey(PR)}.json`);
      if (mode === 'bad-json') {
        fs.writeFileSync(file, '{broken\n');
      } else {
        const rename = fs.renameSync;
        subtest.mock.method(fs, 'renameSync', (source, destination) => {
          if (destination === file) throw new Error('fixture observation write failure');
          return rename(source, destination);
        });
      }
      const previous = fs.readFileSync(file, 'utf8');
      head = NEXT;
      await tick(1);
      await tick(2);
      assert.equal(orders('stop_and_notify').length, 1);
      assert.equal(readPr(stateDir, PR).halted, true);
      assert.ok(log.some((line) => line.includes(`${PR} 度量观察失败：`)));
      assert.equal(fs.readFileSync(file, 'utf8'), previous);
    });
  }
});

test('507 SC5: every archive receipt is terminal and a stale ack cannot clear a replacement', async (t) => {
  for (const result of ['archived', 'skipped', 'gone', 'failed']) {
    const { stateDir, profile, orders, cli } = setup(t);
    writeFollower(stateDir, PR, original);
    const client = fixtureClient({ listed: [], get: () => pull(7, { state: 'MERGED' }) });
    await runSteward({ command: 'tick', client, profile, now: () => at(0), log: () => {} });
    const [order] = orders('archive_follower');
    const receipt = cli('steward-ack', '--order', order.id, '--result', result, '--note', 'fixture reason');
    assert.equal(receipt.status, 0, receipt.stderr);
    assert.equal(readReceipt(stateDir, order.id).result, result);
    assert.equal(readReceipt(stateDir, order.id).note, 'fixture reason');
    assert.equal(readFollower(stateDir, PR), null);
    writeFollower(stateDir, PR, dedicated);
    assert.equal(cli('steward-ack', '--order', order.id, '--result', 'archived').status, 0);
    assert.equal(readReceipt(stateDir, order.id).result, result);
    assert.equal(readFollower(stateDir, PR).session, dedicated.session);
  }
});

test('SC2: a configured follower reply restarts the five-minute check timer', async (t) => {
  const { stateDir, tick, orders } = setup(t);
  writeFollower(stateDir, PR, original);
  await tick(0, fact());
  const reply = { author: { login: 'exampleuser' }, createdAt: at(4).toISOString() };
  await tick(5, fact(7, { threads: [{ comments: [reply] }] }));
  await tick(8, fact());
  assert.deepEqual(orders(), []);
  await tick(9, fact());
  assert.deepEqual(orders().map(({ type }) => type), ['check_follower']);
});

test('SC2: a new head restarts the five-minute check timer', async (t) => {
  const { stateDir, tick, orders } = setup(t);
  writeFollower(stateDir, PR, original);
  await tick(0, fact());
  await tick(4, fact(7, { head: NEXT }));
  await tick(8, fact(7, { head: NEXT }));
  assert.deepEqual(orders(), []);
  await tick(9, fact(7, { head: NEXT }));
  assert.deepEqual(orders().map(({ type, head }) => [type, head]), [['check_follower', NEXT]]);
});

for (const activity of ['push', 'reply']) {
  test(`SC5: ${activity} restarts online escalation at 30 and 60 minutes`, async (t) => {
    const { stateDir, tick, orders, ack } = setup(t);
    writeFollower(stateDir, PR, { ...original, status: 'online', online_at: at(0).toISOString() });
    await tick(0, fact());
    const head = activity === 'push' ? NEXT : HEAD;
    const reply = { author: { login: 'exampleuser' }, createdAt: at(25).toISOString() };
    await tick(25, fact(7, { head, threads: activity === 'reply' ? [{ comments: [reply] }] : [] }));
    await tick(30, fact(7, { head }));
    await tick(54, fact(7, { head }));
    assert.deepEqual(orders(), []);
    await tick(55, fact(7, { head }));
    assert.equal(orders('nudge').length, 1);
    await ack(orders('nudge')[0], 'delivered', 55);
    await tick(84, fact(7, { head }));
    assert.equal(orders('notify_human').length, 0);
    await tick(85, fact(7, { head }));
    assert.equal(orders('notify_human').length, 1);
  });
}

test('SC4: after takeover and recovery, renewed repair targets the dedicated session', async (t) => {
  const { stateDir, tick, orders, ack } = setup(t);
  writeFollower(stateDir, PR, original);
  await tick(0, fact());
  await tick(5, fact());
  await ack(orders('check_follower')[0], 'offline', 5);
  await tick(20, fact());
  await ack(orders('takeover')[0], 'created', 20, dedicated);
  await tick(21, fact());
  const pause = orders('pause_original');
  assert.equal(pause.length, 1);
  assert.equal(pause[0].payload.original.session, original.session);
  await ack(pause[0], 'delivered', 21);
  await tick(22, fact(7, { classification: '没事' }));
  await tick(23, fact());
  await tick(28, fact());
  await tick(29, fact());
  assert.equal(orders('pause_original').length, 1);
  const checks = orders('check_follower').filter((item) => !readReceipt(stateDir, item.id));
  assert.equal(checks.length, 1);
  assert.deepEqual(checks[0].payload.target, dedicated);
  assert.equal(Object.hasOwn(checks[0].payload, 'original'), false);
});

test('takeover created starts a fresh 15-minute clock for the next offline episode', async (t) => {
  const { stateDir, tick, orders, ack } = setup(t);
  writeFollower(stateDir, PR, { ...original, status: 'offline', offline_at: at(0).toISOString() });
  await tick(15, fact());
  await ack(orders('takeover')[0], 'created', 15, dedicated);
  assert.equal(readFollower(stateDir, PR).offline_at, null);
  await tick(20, fact());
  await ack(orders('check_follower')[0], 'offline', 20);
  assert.equal(readFollower(stateDir, PR).offline_at, at(20).toISOString());
  await tick(29, fact());
  assert.equal(orders('takeover').length, 1);
  await tick(30, fact());
  assert.equal(orders('takeover').length, 2);
  assert.deepEqual(orders('takeover').map((item) => item.payload.takeover_due_at).sort(),
    [at(15).toISOString(), at(35).toISOString()]);
});

test('SC10: ack CLI rejects unknown, incomplete, and incompatible results without mutating state', async (t) => {
  const { stateDir, addOrder, cli } = setup(t);
  writeFollower(stateDir, PR, original);
  const before = readFollower(stateDir, PR);
  const ensure = await addOrder('ensure_follower');
  const check = await addOrder('check_follower');
  const cases = [
    [ensure, ['--result', 'unsupported'], /unsupported receipt/],
    [ensure, ['--result', 'following', '--device', original.device], /--session/],
    [check, ['--result', 'created', '--device', dedicated.device, '--session', dedicated.session], /unsupported receipt/],
  ];
  for (const [order, args, message] of cases) {
    const result = cli('steward-ack', '--order', order.id, ...args);
    assert.equal(result.error, undefined);
    assert.equal(typeof result.status, 'number');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
    assert.equal(readReceipt(stateDir, order.id), null);
    assert.deepEqual(readFollower(stateDir, PR), before);
  }
});

test('SC11: owner CLI distinguishes assigned, unassigned, and unmanaged PRs without network calls', async (t) => {
  const { stateDir, addOrder, cli } = setup(t);
  writePr(stateDir, PR, recorded);
  writePr(stateDir, `${REPO}#8`, recorded);
  writeFollower(stateDir, PR, original);
  await addOrder('check_follower');
  for (const [pr, expected] of [
    [PR, { managed: true, state: '要修', follower: original, pending_orders: 1 }],
    [`${REPO}#8`, { managed: true, state: '要修', follower: null, pending_orders: 0 }],
    [`${REPO}#9`, { managed: false, state: '不管', follower: null, pending_orders: 0 }],
  ]) {
    const result = cli('steward-owner', '--pr', pr);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), expected);
  }
});
