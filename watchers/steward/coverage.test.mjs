import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { decideCoverage } from './bin/coverage-rules.mjs';
import { coverage } from './bin/stages/coverage.mjs';
import { readFollower, writeFollower } from './bin/followers.mjs';
import { makeOrder, readOrders, readReceipt, writeOrder } from './bin/outbox.mjs';
import { probeDevicePresence } from './bin/presence.mjs';
import { applyAck } from './bin/steward-ack.mjs';
import { lookupOwner } from './bin/steward-owner.mjs';
import { runSteward } from './bin/steward.mjs';
import { loadProfile } from './bin/profile.mjs';
import { readPr, writePr } from './bin/state.mjs';

const PR = 'example-org/example-repo#7';
const HEAD = 'a'.repeat(40);
const BASE = new Date('2026-11-26T00:00:00.000Z');

function fact(overrides = {}) {
  return { pr: PR, repo: 'example-org/example-repo', number: 7, head: HEAD,
    classification: '要修', reasons: [{ code: 'required_check_failed' }], threads: [], ...overrides };
}

function state(enteredAt = BASE.toISOString(), overrides = {}) {
  return { halted: false, head: HEAD, coverage: { active: true, head: HEAD, entered_at: enteredAt }, ...overrides };
}

function follower(overrides = {}) {
  return { pr: PR, device: 'ExampleDevice', session: 'example-session', kind: 'original', takeover: false,
    status: 'following', followed_at: BASE.toISOString(), last_activity_at: BASE.toISOString(), ...overrides };
}

function order(fields) {
  const payload = { ...fields.payload, dedupeKey: fields.dedupeKey };
  const created = makeOrder({ pr: PR, head: HEAD, reason: fields.type, ...fields, payload });
  return { ...created, ...fields, payload };
}

test('SC1: ensure_follower is emitted once for an unowned PR', () => {
  const first = decideCoverage({ fact: fact(), state: state(), now: BASE });
  assert.deepEqual(first.map(({ type }) => type), ['ensure_follower']);
  const existing = order(first[0]);
  assert.deepEqual(decideCoverage({ fact: fact(), state: state(), orders: [existing], now: BASE }), []);
});

test('SC2: stall threshold ignores a new follower reply', () => {
  const atFour = new Date(BASE.getTime() + 4 * 60_000);
  const atFive = new Date(BASE.getTime() + 5 * 60_000);
  assert.deepEqual(decideCoverage({ fact: fact(), state: state(), follower: follower(), now: atFour }), []);
  assert.deepEqual(decideCoverage({ fact: fact(), state: state(), follower: follower(), now: atFive })
    .map(({ type }) => type), ['check_follower']);
  const replied = fact({ threads: [{ comments: [{ author: { login: 'ExampleSession' }, createdAt: atFive.toISOString() }] }] });
  assert.deepEqual(decideCoverage({ fact: replied, state: state(), follower: follower({ login: 'examplesession' }), now: atFive }), []);
});

test('SC3: offline takeover dispatches at lead window with 15-minute due time and online recovery cancels it', () => {
  const offline = follower({ status: 'offline', offline_at: BASE.toISOString() });
  assert.deepEqual(decideCoverage({ fact: fact(), state: state(), follower: offline,
    now: new Date(BASE.getTime() + 9 * 60_000) }), []);
  const early = decideCoverage({ fact: fact(), state: state(), follower: offline,
    now: new Date(BASE.getTime() + 10 * 60_000) });
  assert.deepEqual(early.map(({ type }) => type), ['takeover']);
  assert.equal(early[0].payload.offline_at, BASE.toISOString());
  assert.equal(early[0].payload.takeover_due_at, new Date(BASE.getTime() + 15 * 60_000).toISOString());
  assert.deepEqual(decideCoverage({ fact: fact(), state: state(), follower: offline,
    now: new Date(BASE.getTime() + 14 * 60_000), settings: { takeoverLeadMinutes: 0 } }), []);
  assert.deepEqual(decideCoverage({ fact: fact(), state: state(), follower: offline,
    now: new Date(BASE.getTime() + 15 * 60_000), settings: { takeoverLeadMinutes: 0 } }).map(({ type }) => type), ['takeover']);
  assert.deepEqual(decideCoverage({ fact: fact(), state: state(), follower: follower({ status: 'online', online_at: BASE.toISOString() }),
    now: new Date(BASE.getTime() + 20 * 60_000) }), []);
});

test('SC5 and SC6: online escalation and delivery retries are time based', () => {
  const online = follower({ status: 'online', online_at: BASE.toISOString() });
  assert.deepEqual(decideCoverage({ fact: fact(), state: state(), follower: online,
    now: new Date(BASE.getTime() + 30 * 60_000) }).map(({ type }) => type), ['nudge']);
  const nudge = order({ type: 'nudge', dedupeKey: 'online:nudge' });
  assert.deepEqual(decideCoverage({ fact: fact(), state: state(), follower: online, orders: [nudge],
    now: new Date(BASE.getTime() + 60 * 60_000) }).map(({ type }) => type), ['notify_human']);

  const initial = order({ type: 'check_follower', dedupeKey: 'stall', created_at: BASE.toISOString(),
    delivered: true, attempts: 1, payload: { dedupeKey: 'stall', retryStartedAt: BASE.toISOString() } });
  const retry = decideCoverage({ fact: fact(), state: state(), follower: online, orders: [initial],
    now: new Date(BASE.getTime() + 10 * 60_000) });
  assert.deepEqual(retry.map(({ type, payload }) => [type, payload.attempt]), [['check_follower', 2]]);
});

test('507 SC2/SC5: stage confirms a closed PR before clearing it and respects legacy halted state', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-coverage-'));
  const profile = { stateDir: directory };
  const now = () => BASE;
  try {
    writePr(directory, PR, { ...state(), classification: '要修' });
    writeFollower(directory, PR, follower());
    const pending = order({ type: 'check_follower', dedupeKey: 'stall' });
    await writeOrder(directory, pending);
    await coverage({ profile, client: { getPull: async () => ({ state: 'CLOSED' }) },
      facts: [fact({ classification: '不管', reasons: [{ code: 'closed' }] })], now, log: () => {} });
    assert.equal(readFollower(directory, PR), null);
    assert.deepEqual(readOrders(directory), []);
    writePr(directory, PR, { ...state(), classification: '要修', halted: true });
    await coverage({ profile, facts: [fact()], now, log: () => {} });
    assert.deepEqual(readOrders(directory), []);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('SC4, SC10 and SC11: takeover receipt updates ownership and invalid receipts are inert', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-ack-'));
  try {
    writePr(directory, PR, { ...state(), classification: '要修' });
    writeFollower(directory, PR, follower());
    const takeover = order({ type: 'takeover', dedupeKey: 'takeover' });
    writeOrder(directory, takeover);
    await assert.rejects(applyAck({ stateDir: directory, orderId: takeover.id, result: 'created', now: BASE }), /必须同时/);
    assert.equal(readReceipt(directory, takeover.id), null);
    await applyAck({ stateDir: directory, orderId: takeover.id, result: 'created', device: 'ResidentDevice', session: 'dedicated-session', now: BASE });
    assert.deepEqual(readFollower(directory, PR), {
      ...follower(), kind: 'dedicated', takeover: true, device: 'ResidentDevice', session: 'dedicated-session',
      status: 'following', offline_at: null, takeover_at: BASE.toISOString(), original: { device: 'ExampleDevice', session: 'example-session' }, original_paused_at: null,
    });
    const owner = lookupOwner({ stateDir: directory, pr: PR });
    assert.deepEqual(owner, { managed: true, state: '要修', follower: {
      device: 'ResidentDevice', session: 'dedicated-session', kind: 'dedicated', takeover: true,
    }, pending_orders: 0 });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('SC6: orders retry at minutes 10 and 20 and notify exactly once at 30', () => {
  const initial = order({ type: 'check_follower', dedupeKey: 'stall', created_at: BASE.toISOString(),
    delivered: true, attempts: 1, payload: { dedupeKey: 'stall', retryStartedAt: BASE.toISOString() } });
  const orders = [initial];
  const decideAt = (minute, receipts = new Set()) => decideCoverage({
    fact: fact(), state: state(), follower: follower(), orders, receipts,
    now: new Date(BASE.getTime() + minute * 60_000),
  });
  for (const minute of [10, 20]) {
    assert.deepEqual(decideAt(minute - 1), []);
    const actions = decideAt(minute);
    assert.deepEqual(actions.map(({ type, payload }) => [type, payload.attempt]), [['check_follower', minute / 10 + 1]]);
    orders.push(order({ ...actions[0], delivered: true,
      created_at: new Date(BASE.getTime() + minute * 60_000).toISOString() }));
  }
  assert.deepEqual(decideAt(29), []);
  assert.deepEqual(decideAt(30, new Set([orders[1].id])), []);
  const actions = decideAt(30);
  assert.deepEqual(actions.map(({ type }) => type), ['notify_human']);
  orders.push(order(actions[0]));
  assert.deepEqual(decideAt(40), []);
});

test('SC6: an undelivered takeover or queued retry does not retry or time out', () => {
  const initial = order({ type: 'takeover', dedupeKey: 'takeover', created_at: BASE.toISOString() });
  const offline = follower({ status: 'offline', offline_at: BASE.toISOString() });
  const decideAt = (minute, orders) => decideCoverage({
    fact: fact(), state: state(), follower: offline, orders,
    now: new Date(BASE.getTime() + minute * 60_000),
  });
  for (const minute of [10, 20, 30, 60]) {
    assert.deepEqual(decideAt(minute, [initial]), []);
  }

  const delivered = { ...initial, delivered: true, attempts: 1 };
  const [retry] = decideAt(10, [delivered]);
  assert.equal(retry.type, 'takeover');
  const queued = order({ ...retry, created_at: new Date(BASE.getTime() + 10 * 60_000).toISOString() });
  for (const minute of [20, 30, 60]) {
    assert.deepEqual(decideAt(minute, [delivered, queued]), []);
  }
});

test('dedupe and retries ignore orders for another PR sharing the same head', () => {
  const other = { ...makeOrder({ type: 'ensure_follower', pr: 'other-org/other-repo#7', head: HEAD,
    dedupeKey: 'ensure', reason: 'other', payload: { dedupeKey: 'ensure' }, created_at: BASE.toISOString() }),
  delivered: true, attempts: 1 };
  assert.deepEqual(decideCoverage({ fact: fact(), state: state(), orders: [other],
    now: new Date(BASE.getTime() + 30 * 60_000) })
    .map(({ type }) => type), ['ensure_follower']);
});

test('gone acknowledgment reopens ensure on the same head', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-gone-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const tick = () => coverage({ profile: { stateDir: directory }, facts: [fact()], now: () => BASE, log: () => {} });
  await tick();
  const [ensure] = readOrders(directory);
  await applyAck({ stateDir: directory, orderId: ensure.id, result: 'following',
    device: 'ExampleDevice', session: 'example-session', now: BASE });
  const check = order({ type: 'check_follower', dedupeKey: 'stall' });
  await writeOrder(directory, check);
  await applyAck({ stateDir: directory, orderId: check.id, result: 'gone', now: BASE });
  assert.equal(readFollower(directory, PR), null);
  await tick();
  await tick();
  assert.equal(readOrders(directory).filter(({ type }) => type === 'ensure_follower').length, 2);
  assert.equal(lookupOwner({ stateDir: directory, pr: PR }).pending_orders, 1);
});

test('ensure created records a dedicated follower and clears stale offline state', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-created-'));
  try {
    const ensure = order({ type: 'ensure_follower', dedupeKey: 'ensure' });
    await writeOrder(directory, ensure);
    writeFollower(directory, PR, follower({ status: 'offline', offline_at: BASE.toISOString() }));
    await applyAck({ stateDir: directory, orderId: ensure.id, result: 'created', device: 'DedicatedDevice', session: 'dedicated-session', now: BASE });
    assert.equal(readFollower(directory, PR).kind, 'dedicated');
    assert.equal(readFollower(directory, PR).offline_at, null);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('closed PRs missing from open discovery are cleaned, and one bad PR does not stop another', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-closed-'));
  try {
    const otherPr = 'other-org/other-repo#8';
    writeFollower(directory, PR, follower());
    writePr(directory, PR, { ...state(), classification: '要修' });
    await writeOrder(directory, order({ type: 'check_follower', dedupeKey: 'stall' }));
    const profile = { stateDir: directory, repos: ['example-org/example-repo'], authors: ['ExampleUser'], excludeRepos: [] };
    const tick = (readPull) => runSteward({ command: 'tick', profile, client: {
      listOpenPulls: async () => [], getPull: readPull,
    }, now: () => BASE, log: () => {} });
    await tick(async () => { throw new Error('no GitHub response'); });
    assert.ok(readFollower(directory, PR));
    await tick(async () => ({ state: 'CLOSED' }));
    assert.equal(readFollower(directory, PR), null);
    assert.deepEqual(readOrders(directory), []);
    await coverage({ profile: { stateDir: directory }, facts: [
      { pr: 'invalid', classification: '要修', head: HEAD }, fact({ pr: otherPr, repo: 'other-org/other-repo', number: 8 }),
    ], now: () => BASE, log: () => {} });
    assert.equal(readOrders(directory).some((item) => item.pr === otherPr), true);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('profile loads and validates presence commands used by the coverage stage', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-profile-'));
  const file = path.join(directory, 'profile.json');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const config = { authors: ['ExampleUser'], repos: ['example-org/example-repo'], stateDir: 'state',
    presence: { commands: { ExampleDevice: 'exit 0' } }, github: { mode: 'gh' },
    policies: { 'example-org/example-repo': { chores: { followerLogin: 'ExampleUser' } } } };
  fs.writeFileSync(file, JSON.stringify(config));
  const profile = loadProfile({ file });
  writeFollower(profile.stateDir, PR, follower({ kind: 'dedicated', takeover: true,
    original: { device: 'ExampleDevice', session: 'example-session' } }));
  await coverage({ profile, facts: [fact()], now: () => BASE, log: () => {} });
  assert.deepEqual(readOrders(profile.stateDir).map(({ type }) => type), ['pause_original']);
  fs.writeFileSync(file, JSON.stringify({ ...config, presence: { commands: { ExampleDevice: false } } }));
  assert.throws(() => loadProfile({ file }), /presence\.commands/);
});

test('SC2: new commits reset stall and replies from the configured follower avert a check', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-activity-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const profile = { stateDir: directory,
    policies: { 'example-org/example-repo': { chores: { followerLogin: 'ExampleUser' } } } };
  const at = (minute) => new Date(BASE.getTime() + minute * 60_000);
  const tick = (minute, current) => coverage({ profile, facts: [current], now: () => at(minute), log: () => {} });
  writeFollower(directory, PR, follower());
  await tick(0, fact());
  const next = fact({ head: 'b'.repeat(40) });
  await tick(4, next);
  await tick(5, next);
  assert.deepEqual(readOrders(directory), []);
  const threads = [{ comments: [{ author: { login: 'exampleuser' }, createdAt: at(8).toISOString() }] }];
  await tick(9, { ...next, threads });
  assert.deepEqual(readOrders(directory), []);
  assert.equal(readFollower(directory, PR).last_activity_at, at(8).toISOString());
});

test('SC4 and SC9: restored original presence creates one pause order and blockers dedupe by head', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-pause-'));
  try {
    writePr(directory, PR, { ...state(), classification: '要修' });
    writeFollower(directory, PR, follower({
      kind: 'dedicated', takeover: true,
      original: { device: 'OriginalDevice', session: 'original-session' },
    }));
    const profile = { stateDir: directory, presence: { commands: { OriginalDevice: 'exit 0' } } };
    const blocked = fact({ falseGreen: { failed: [{ name: 'unit' }], skipped: [{ name: 'lint' }] },
      alerts: [{ number: 4, severity: 'high' }] });
    await coverage({ profile, facts: [blocked], now: () => BASE, log: () => {} });
    const first = readOrders(directory);
    assert.deepEqual(first.map(({ type }) => type).sort(), ['forward_blocker', 'forward_blocker', 'pause_original']);
    await coverage({ profile, facts: [blocked], now: () => BASE, log: () => {} });
    assert.equal(readOrders(directory).length, first.length);
    const pause = first.find(({ type }) => type === 'pause_original');
    await applyAck({ stateDir: directory, orderId: pause.id, result: 'delivered', now: BASE });
    assert.equal(readFollower(directory, PR).original_paused_at, BASE.toISOString());
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('523 presence: split host/cindy commands distinguish offline, cindy_offline, host_only, online and unconfigured', () => {
  const calls = [];
  const makeRun = (statuses) => (_bin, args) => {
    calls.push(args[1]);
    return { status: statuses.shift() ?? 1 };
  };
  const split = { presence: { commands: { ExampleDevice: { host: 'check-host', cindy: 'check-cindy' } } } };

  // Host unreachable -> offline without running cindy probe
  calls.length = 0;
  assert.deepEqual(probeDevicePresence({ device: 'ExampleDevice', profile: split, run: makeRun([1, 0]) }), {
    configured: true, state: 'offline', available: false, hostAvailable: false, cindyAvailable: false,
  });
  assert.deepEqual(calls, ['check-host']);

  // Host reachable, Cindy exited -> cindy_offline
  calls.length = 0;
  assert.deepEqual(probeDevicePresence({ device: 'ExampleDevice', profile: split, run: makeRun([0, 1]) }), {
    configured: true, state: 'cindy_offline', available: false, hostAvailable: true, cindyAvailable: false,
  });
  assert.deepEqual(calls, ['check-host', 'check-cindy']);

  // Both reachable -> online
  assert.deepEqual(probeDevicePresence({ device: 'ExampleDevice', profile: split, run: makeRun([0, 0]) }), {
    configured: true, state: 'online', available: true, hostAvailable: true, cindyAvailable: true,
  });

  // Host-only object config -> host_only
  const hostOnly = { presence: { commands: { ExampleDevice: { host: 'check-host' } } } };
  assert.deepEqual(probeDevicePresence({ device: 'ExampleDevice', profile: hostOnly, run: makeRun([0]) }), {
    configured: true, state: 'host_only', available: true, hostAvailable: true, cindyAvailable: null,
  });

  // Legacy single-string command -> host_only on exit 0 (never equates SSH with Cindy online), offline on failure
  const legacySingle = { presence: { commands: { ExampleDevice: 'check-host' } } };
  assert.deepEqual(probeDevicePresence({ device: 'ExampleDevice', profile: legacySingle, run: makeRun([0]) }), {
    configured: true, state: 'host_only', available: true, hostAvailable: true, cindyAvailable: null,
  });
  assert.deepEqual(probeDevicePresence({ device: 'ExampleDevice', profile: legacySingle, run: makeRun([1]) }), {
    configured: true, state: 'offline', available: false, hostAvailable: false, cindyAvailable: false,
  });

  // Unconfigured device -> unconfigured
  assert.deepEqual(probeDevicePresence({ device: 'MissingDevice', profile: split, run: makeRun([0]) }), {
    configured: false, state: 'unconfigured', available: false, hostAvailable: null, cindyAvailable: null,
  });
});

test('523 SC1: online follower going offline (SSH up + Cindy exited, or SSH down, or host_only) triggers check_follower <= 10m and enters 15m takeover', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-523-sc1-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const at = (minute) => new Date(BASE.getTime() + minute * 60_000);
  const profile = { stateDir: directory };
  writeFollower(directory, PR, follower({ status: 'online', online_at: at(0).toISOString(), last_activity_at: at(0).toISOString() }));

  // 1. Probe reports online -> no check_follower at minute 4
  await coverage({ profile, facts: [fact()], now: () => at(4), log: () => {},
    probe: () => ({ configured: true, state: 'online', available: true, hostAvailable: true, cindyAvailable: true }) });
  assert.deepEqual(readOrders(directory), []);

  // 2. At minute 5 laptop stays on (SSH up) but Cindy exits -> cindy_offline triggers check_follower immediately
  await coverage({ profile, facts: [fact()], now: () => at(5), log: () => {},
    probe: () => ({ configured: true, state: 'cindy_offline', available: false, hostAvailable: true, cindyAvailable: false }) });
  const checks = readOrders(directory).filter(({ type }) => type === 'check_follower');
  assert.equal(checks.length, 1);

  // 3. Companion confirms offline via list_machines -> status becomes offline with offline_at = receipt.at
  await applyAck({ stateDir: directory, orderId: checks[0].id, result: 'offline', now: at(6) });
  const afterOffline = readFollower(directory, PR);
  assert.equal(afterOffline.status, 'offline');
  assert.equal(afterOffline.offline_at, at(6).toISOString());

  // 4. Takeover is dispatched in lead window with exact 15m takeover_due_at
  await coverage({ profile, facts: [fact()], now: () => at(15), log: () => {}, probe: () => false });
  assert.equal(readOrders(directory).filter(({ type }) => type === 'takeover').length, 0);
  await coverage({ profile, facts: [fact()], now: () => at(16), log: () => {}, probe: () => false });
  const takeovers = readOrders(directory).filter(({ type }) => type === 'takeover');
  assert.equal(takeovers.length, 1);
  assert.equal(takeovers[0].payload.takeover_due_at, at(21).toISOString());
});

test('523 SC1: host_only and false-alarm probe rechecks enforce frequency cap without resetting nudge/notify timers', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-523-sc1-cap-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const at = (minute) => new Date(BASE.getTime() + minute * 60_000);
  const profile = { stateDir: directory };
  writePr(directory, PR, { ...state(at(0).toISOString()), classification: '要修' });
  writeFollower(directory, PR, follower({ status: 'online', online_at: at(0).toISOString(), last_activity_at: at(0).toISOString() }));
  const hostOnlyProbe = () => ({ configured: true, state: 'host_only', available: true, hostAvailable: true, cindyAvailable: null });

  // Before onlineRecheckMinutes (5m) -> no recheck
  await coverage({ profile, facts: [fact()], now: () => at(4), log: () => {}, probe: hostOnlyProbe });
  assert.equal(readOrders(directory).length, 0);

  // At 5m -> recheck emitted (5m + 5m worst patrol cycle <= 10m SC1 budget)
  await coverage({ profile, facts: [fact()], now: () => at(5), log: () => {}, probe: hostOnlyProbe });
  let checks = readOrders(directory).filter(({ type }) => type === 'check_follower');
  assert.equal(checks.length, 1);

  // Companion says still online -> online_at & last_activity_at preserved, online_rechecked_at & probe_rechecked_at updated
  await applyAck({ stateDir: directory, orderId: checks[0].id, result: 'online', now: at(5.5) });
  assert.equal(readFollower(directory, PR).online_at, at(0).toISOString());
  assert.equal(readFollower(directory, PR).last_activity_at, at(0).toISOString());
  assert.equal(readFollower(directory, PR).online_rechecked_at, at(5.5).toISOString());
  assert.equal(readFollower(directory, PR).probe_rechecked_at, at(5.5).toISOString());

  // Within cooldown (10m < 5.5 + 5) -> no second recheck
  await coverage({ profile, facts: [fact()], now: () => at(10), log: () => {}, probe: hostOnlyProbe });
  assert.equal(readOrders(directory).filter(({ type }) => type === 'check_follower').length, 1);

  // After cooldown (10.5m) -> second recheck allowed
  await coverage({ profile, facts: [fact()], now: () => at(10.5), log: () => {}, probe: hostOnlyProbe });
  checks = readOrders(directory).filter(({ type }) => type === 'check_follower');
  assert.equal(checks.length, 2);
  const pendingCheck = checks.find((item) => !readReceipt(directory, item.id));
  await applyAck({ stateDir: directory, orderId: pendingCheck.id, result: 'online', now: at(11) });

  // Original 30m nudge still fires on schedule because rechecks did not reset online_at
  await coverage({ profile, facts: [fact()], now: () => at(30), log: () => {}, probe: hostOnlyProbe });
  const nudges = readOrders(directory).filter(({ type }) => type === 'nudge');
  assert.equal(nudges.length, 1);
  assert.equal(readOrders(directory).filter(({ type }) => type === 'check_follower').length, 2);

  // After nudge delivered (sets online_rechecked_at but not probe_rechecked_at), cindy_offline triggers check_follower immediately
  await applyAck({ stateDir: directory, orderId: nudges[0].id, result: 'delivered', now: at(31) });
  await coverage({
    profile, facts: [fact()], now: () => at(32), log: () => {},
    probe: () => ({ configured: true, state: 'cindy_offline', available: false, hostAvailable: true, cindyAvailable: false }),
  });
  assert.equal(readOrders(directory).filter(({ type }) => type === 'check_follower').length, 3);
});

test('523 SC2: nudge and forward_blocker offline receipts transition follower to offline and enter 15m takeover countdown', async (t) => {
  for (const orderType of ['nudge', 'forward_blocker']) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `steward-523-sc2-${orderType}-`));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const at = (minute) => new Date(BASE.getTime() + minute * 60_000);
    writePr(directory, PR, { ...state(), classification: '要修' });
    writeFollower(directory, PR, follower({ status: 'online', online_at: at(0).toISOString() }));
    const existing = order({ type: orderType, dedupeKey: `${orderType}:test`, created_at: at(30).toISOString() });
    await writeOrder(directory, existing);

    await applyAck({ stateDir: directory, orderId: existing.id, result: 'offline', note: 'list_machines offline', now: at(31) });
    const updated = readFollower(directory, PR);
    assert.equal(updated.status, 'offline');
    assert.equal(updated.offline_at, at(31).toISOString());

    await coverage({ profile: { stateDir: directory }, facts: [fact()], now: () => at(40), log: () => {}, probe: () => false });
    assert.equal(readOrders(directory).filter(({ type }) => type === 'takeover').length, 0);
    await coverage({ profile: { stateDir: directory }, facts: [fact()], now: () => at(41), log: () => {}, probe: () => false });
    const takeovers = readOrders(directory).filter(({ type }) => type === 'takeover');
    assert.equal(takeovers.length, 1);
    assert.equal(takeovers[0].payload.takeover_due_at, at(46).toISOString());
  }
});

test('523 SC3: simulated patrol cadence boundary always dispatches takeover before 15m with 15m due gate and cancels on recovery', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-523-sc3-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const at = (minute) => new Date(BASE.getTime() + minute * 60_000);
  const profile = { stateDir: directory };
  writeFollower(directory, PR, follower({ status: 'offline', offline_at: at(0).toISOString() }));

  // Worst-case 4-minute patrol cycle (3m interval + 1m run) hitting 1s before lead threshold (9.98m)
  await coverage({ profile, facts: [fact()], now: () => at(9.98), log: () => {}, probe: () => false });
  assert.equal(readOrders(directory).filter(({ type }) => type === 'takeover').length, 0);

  // Next patrol finishes at 13.98m (< 15m) -> takeover order already in companion's hands before minute 15
  await coverage({ profile, facts: [fact()], now: () => at(13.98), log: () => {}, probe: () => false });
  const takeovers = readOrders(directory).filter(({ type }) => type === 'takeover');
  assert.equal(takeovers.length, 1);
  assert.equal(takeovers[0].payload.takeover_due_at, at(15).toISOString());

  // Drill B: original device recovers before 15m -> companion acks online, no session created
  await applyAck({ stateDir: directory, orderId: takeovers[0].id, result: 'online', now: at(15) });
  assert.equal(readFollower(directory, PR).status, 'online');
  assert.equal(readFollower(directory, PR).offline_at, null);
  assert.equal(readFollower(directory, PR).takeover, false);
});

test('523 SC5 regression: taken-over PR emits pause_original despite partial discovery omission, unknown fact, or non-repair state', async (t) => {
  // Case A: partial discovery omits the PR from facts (e.g. owner search failed), getPull confirms OPEN
  // Even after 65m elapsed with persisted classification '要修', must emit ONLY pause_original (never check_follower/nudge/notify_human/takeover)
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-523-sc5-missing-'));
  t.after(() => fs.rmSync(dirA, { recursive: true, force: true }));
  writePr(dirA, PR, { ...state(BASE.toISOString()), classification: '要修' });
  writeFollower(dirA, PR, follower({
    kind: 'dedicated', takeover: true, status: 'online', online_at: BASE.toISOString(),
    takeover_at: BASE.toISOString(), last_activity_at: BASE.toISOString(),
    original: { device: 'OriginalDevice', session: 'original-session' }, original_paused_at: null,
  }));
  await coverage({
    profile: { stateDir: dirA, presence: { commands: { OriginalDevice: 'exit 0' } } },
    client: { getPull: async () => ({ state: 'OPEN' }) },
    facts: [],
    now: () => new Date(BASE.getTime() + 65 * 60_000),
    log: () => {},
  });
  assert.deepEqual(readOrders(dirA).map(({ type }) => type), ['pause_original']);

  // Case A2: halted taken-over PR omitted from facts must NOT emit pause_original
  const dirHalted = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-523-sc5-halted-'));
  t.after(() => fs.rmSync(dirHalted, { recursive: true, force: true }));
  writePr(dirHalted, PR, { ...state(BASE.toISOString()), classification: '要修', halted: true });
  writeFollower(dirHalted, PR, follower({
    kind: 'dedicated', takeover: true,
    original: { device: 'OriginalDevice', session: 'original-session' }, original_paused_at: null,
  }));
  await coverage({
    profile: { stateDir: dirHalted, presence: { commands: { OriginalDevice: 'exit 0' } } },
    client: { getPull: async () => ({ state: 'OPEN' }) },
    facts: [],
    now: () => new Date(BASE.getTime() + 10 * 60_000),
    log: () => {},
  });
  assert.deepEqual(readOrders(dirHalted), []);

  // Case B: PR transitions to 等待中 / 没事 / 未知 -> still emits pause_original and preserves pending pause_original
  for (const classification of ['等待中', '没事', '等人', '未知']) {
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), `steward-523-sc5-${classification}-`));
    t.after(() => fs.rmSync(dirB, { recursive: true, force: true }));
    writePr(dirB, PR, { ...state(), classification: '要修' });
    writeFollower(dirB, PR, follower({
      kind: 'dedicated', takeover: true,
      original: { device: 'OriginalDevice', session: 'original-session' }, original_paused_at: null,
    }));
    const currentFact = classification === '未知'
      ? { pr: PR, repo: 'example-org/example-repo', number: 7, classification: '未知', reasons: [{ code: 'read_failed' }] }
      : fact({ classification, waitReasons: classification === '等待中' ? ['running_check'] : [] });
    await coverage({
      profile: { stateDir: dirB, presence: { commands: { OriginalDevice: 'exit 0' } } },
      facts: [currentFact],
      now: () => BASE,
      log: () => {},
    });
    assert.deepEqual(readOrders(dirB).map(({ type }) => type), ['pause_original'], `missing pause_original for ${classification}`);
    // Subsequent tick in 没事 must not remove the pending pause_original
    await coverage({
      profile: { stateDir: dirB, presence: { commands: { OriginalDevice: 'exit 0' } } },
      facts: [fact({ classification: '没事', waitReasons: [] })],
      now: () => new Date(BASE.getTime() + 60_000),
      log: () => {},
    });
    assert.equal(readOrders(dirB).filter(({ type }) => type === 'pause_original').length, 1);
  }

  // Case C: MERGED PR does not emit pause_original
  const dirC = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-523-sc5-merged-'));
  t.after(() => fs.rmSync(dirC, { recursive: true, force: true }));
  writePr(dirC, PR, { ...state(), classification: '要修' });
  writeFollower(dirC, PR, follower({
    kind: 'dedicated', takeover: true,
    original: { device: 'OriginalDevice', session: 'original-session' }, original_paused_at: null,
  }));
  await coverage({
    profile: { stateDir: dirC, presence: { commands: { OriginalDevice: 'exit 0' } } },
    client: { getPull: async () => ({ state: 'MERGED', headRefOid: HEAD }) },
    facts: [],
    now: () => BASE,
    log: () => {},
  });
  assert.deepEqual(readOrders(dirC).map(({ type }) => type), ['archive_follower']);
});

test('523 SC6: pause_original stays silent when SSH/Cindy offline, retries after offline ack when Cindy recovers, and stops after delivered', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-523-sc6-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const at = (minute) => new Date(BASE.getTime() + minute * 60_000);
  const profile = { stateDir: directory };
  writePr(directory, PR, { ...state(), classification: '要修' });
  writeFollower(directory, PR, follower({
    kind: 'dedicated', takeover: true, status: 'online', online_at: at(0).toISOString(),
    device: 'ResidentDevice', session: 'dedicated-session',
    original: { device: 'OriginalDevice', session: 'original-session' }, original_paused_at: null,
  }));
  const probeWithOriginal = (orig) => ({ device }) => (device === 'OriginalDevice'
    ? orig
    : { configured: true, state: 'online', available: true, hostAvailable: true, cindyAvailable: true });

  // 1. Whole machine offline (SSH down) -> zero wakeups across multiple ticks
  for (const minute of [0, 4, 8]) {
    await coverage({ profile, facts: [fact()], now: () => at(minute), log: () => {},
      probe: probeWithOriginal({ configured: true, state: 'offline', available: false, hostAvailable: false, cindyAvailable: false }) });
  }
  assert.equal(readOrders(directory).filter(({ type }) => type === 'pause_original').length, 0);

  // 2. Machine on (SSH up) with Cindy-aware probe detecting Cindy exited -> zero wakeups
  await coverage({ profile, facts: [fact()], now: () => at(10), log: () => {},
    probe: probeWithOriginal({ configured: true, state: 'cindy_offline', available: false, hostAvailable: true, cindyAvailable: false }) });
  assert.equal(readOrders(directory).filter(({ type }) => type === 'pause_original').length, 0);

  // 3. SSH-only probe (host_only) sees host reachable while Cindy is still offline in list_machines
  const hostOnly = probeWithOriginal({ configured: true, state: 'host_only', available: true, hostAvailable: true, cindyAvailable: null });
  await coverage({ profile, facts: [fact()], now: () => at(12), log: () => {}, probe: hostOnly });
  let pauses = readOrders(directory).filter(({ type }) => type === 'pause_original');
  assert.equal(pauses.length, 1);

  // Companion verifies list_machines -> offline
  await applyAck({ stateDir: directory, orderId: pauses[0].id, result: 'offline', now: at(12.5) });
  assert.equal(readFollower(directory, PR).original_paused_at, null);
  assert.equal(readFollower(directory, PR).original_pause_checked_at, at(12.5).toISOString());

  // Inside pauseRetryMinutes (2m) cooldown -> suppressed
  await coverage({ profile, facts: [fact()], now: () => at(14), log: () => {}, probe: hostOnly });
  assert.equal(readOrders(directory).filter(({ type }) => type === 'pause_original').length, 1);

  // After cooldown (at 14.5m, <= 2m after ack; even with 4m patrol cycle <= 6.5m) -> emits fresh pause_original
  await coverage({ profile, facts: [fact()], now: () => at(14.5), log: () => {}, probe: hostOnly });
  pauses = readOrders(directory).filter(({ type }) => type === 'pause_original');
  assert.equal(pauses.length, 2);

  // Cindy is now online -> companion pauses and acks delivered
  const pendingPause = pauses.find((item) => !readReceipt(directory, item.id));
  await applyAck({ stateDir: directory, orderId: pendingPause.id, result: 'delivered', now: at(15.5) });
  assert.equal(readFollower(directory, PR).original_paused_at, at(15.5).toISOString());

  // Subsequent ticks emit no further pause_original
  await coverage({ profile, facts: [fact()], now: () => at(25), log: () => {}, probe: hostOnly });
  assert.equal(readOrders(directory).filter(({ type }) => type === 'pause_original').length, 2);
});

test('523 profile validates split presence commands and global/per-repo coverage timing fields', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-523-profile-'));
  const file = path.join(directory, 'profile.json');
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const baseConfig = {
    authors: ['ExampleUser'], repos: ['example-org/example-repo'], stateDir: 'state',
    presence: { commands: {
      ExampleDevice: { host: 'exit 0', cindy: 'exit 0' },
      HostOnlyDevice: { host: 'exit 0' },
    } },
    coverage: { onlineRecheckMinutes: 5, takeoverLeadMinutes: 4, pauseRetryMinutes: 3 },
  };
  fs.writeFileSync(file, JSON.stringify(baseConfig));
  const loaded = loadProfile({ file });
  assert.deepEqual(loaded.coverage, { onlineRecheckMinutes: 5, takeoverLeadMinutes: 4, pauseRetryMinutes: 3 });
  assert.deepEqual(loaded.presence.commands.ExampleDevice, { host: 'exit 0', cindy: 'exit 0' });
  assert.deepEqual(loaded.presence.commands.HostOnlyDevice, { host: 'exit 0' });

  for (const badPresence of [{}, { cindy: 'exit 0' }, { host: 'exit 0', extra: 'x' }, { host: '' }]) {
    fs.writeFileSync(file, JSON.stringify({ ...baseConfig, presence: { commands: { ExampleDevice: badPresence } } }));
    assert.throws(() => loadProfile({ file }), /presence\.commands/);
  }
  for (const badLead of [-1, 15, 1.5, '4']) {
    fs.writeFileSync(file, JSON.stringify({ ...baseConfig, coverage: { takeoverLeadMinutes: badLead } }));
    assert.throws(() => loadProfile({ file }), /coverage\.takeoverLeadMinutes/);
  }
});

test('523 P2-1/P2-3: pause_original timeout notify survives non-repair ticks and early takeover retries from takeover_due_at', async (t) => {
  // P2-3: early-dispatched takeover (takeoverLeadMinutes = 12, created at minute 3, due at minute 15)
  // must NOT retry before takeover_due_at + 10m (minute 25)
  const at = (minute) => new Date(BASE.getTime() + minute * 60_000);
  const offlineFollower = follower({ status: 'offline', offline_at: at(0).toISOString() });
  const earlyOrder = order({
    type: 'takeover', dedupeKey: `takeover:${at(0).getTime()}`,
    created_at: at(3).toISOString(), delivered: true,
    payload: {
      dedupeKey: `takeover:${at(0).getTime()}`,
      offline_at: at(0).toISOString(),
      takeover_due_at: at(15).toISOString(),
      offline_minutes: 15,
    },
  });
  assert.deepEqual(decideCoverage({
    fact: fact(), state: state(), follower: offlineFollower, orders: [earlyOrder],
    now: at(14), settings: { takeoverLeadMinutes: 12 },
  }), []);
  assert.deepEqual(decideCoverage({
    fact: fact(), state: state(), follower: offlineFollower, orders: [earlyOrder],
    now: at(24), settings: { takeoverLeadMinutes: 12 },
  }), []);
  const retried = decideCoverage({
    fact: fact(), state: state(), follower: offlineFollower, orders: [earlyOrder],
    now: at(25), settings: { takeoverLeadMinutes: 12 },
  });
  assert.equal(retried.length, 1);
  assert.equal(retried[0].type, 'takeover');
  assert.equal(retried[0].payload.attempt, 2);
  assert.equal(retried[0].payload.retryStartedAt, at(15).toISOString());

  // P2-1: unsettled notify_human for a timed-out pause_original is preserved across 没事/等待中 ticks (not deleted & recreated)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-523-p2-1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writePr(dir, PR, { ...state(), classification: '要修' });
  writeFollower(dir, PR, follower({
    kind: 'dedicated', takeover: true,
    original: { device: 'OriginalDevice', session: 'original-session' }, original_paused_at: null,
  }));
  const pauseOrder = {
    ...makeOrder({ type: 'pause_original', pr: PR, head: HEAD, dedupeKey: 'pause:original', reason: 'test',
      created_at: at(0).toISOString(), payload: { dedupeKey: 'pause:original' } }),
    delivered: true,
  };
  await writeOrder(dir, pauseOrder);
  const timeoutNotify = {
    ...makeOrder({ type: 'notify_human', pr: PR, head: HEAD, dedupeKey: `notify:timeout:${pauseOrder.id}`,
      reason: 'timeout', created_at: at(30).toISOString(),
      payload: { dedupeKey: `notify:timeout:${pauseOrder.id}`, retryRoot: pauseOrder.id, attempt: 1 } }),
    delivered: true,
  };
  await writeOrder(dir, timeoutNotify);
  const profile = { stateDir: dir, presence: { commands: { OriginalDevice: { host: 'exit 0', cindy: 'exit 0' } } } };
  await coverage({ profile, facts: [fact({ classification: '没事', waitReasons: [] })], now: () => at(35), log: () => {} });
  const afterCalm = readOrders(dir).filter(({ type }) => type === 'notify_human');
  assert.equal(afterCalm.length, 1);
  assert.equal(afterCalm[0].delivered, true);

  await coverage({ profile, facts: [fact({ classification: '等待中', waitReasons: ['running_check'] })], now: () => at(40), log: () => {} });
  const afterWait = readOrders(dir).filter(({ type }) => type === 'notify_human');
  assert.equal(afterWait.length, 1);
  assert.equal(afterWait[0].delivered, true);
});

test('523 SC1: online follower with null device is treated as unconfigured and rechecks at onlineRecheckMinutes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-523-devnull-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = (minute) => new Date(BASE.getTime() + minute * 60_000);
  const profile = { stateDir: dir, presence: { commands: {} } };
  writePr(dir, PR, { ...state(at(0).toISOString()), classification: '要修' });

  // Reachable path: ensure_follower -> offline (device: null) -> takeover -> online (device still null)
  await coverage({ profile, facts: [fact()], now: () => at(0), log: () => {} });
  const ensure = readOrders(dir).filter(({ type }) => type === 'ensure_follower');
  assert.equal(ensure.length, 1);
  await applyAck({ stateDir: dir, orderId: ensure[0].id, result: 'offline', now: at(1) });
  assert.equal(readFollower(dir, PR).device, null);

  await coverage({ profile, facts: [fact()], now: () => at(11), log: () => {} });
  const takeovers = readOrders(dir).filter(({ type }) => type === 'takeover');
  assert.equal(takeovers.length, 1);
  await applyAck({ stateDir: dir, orderId: takeovers[0].id, result: 'online', now: at(15) });
  const onlineNoDevice = readFollower(dir, PR);
  assert.equal(onlineNoDevice.status, 'online');
  assert.equal(onlineNoDevice.device, null);

  // Before onlineRecheckMinutes (19m = 15 + 4) -> no check_follower
  await coverage({ profile, facts: [fact()], now: () => at(19), log: () => {} });
  assert.equal(readOrders(dir).filter(({ type }) => type === 'check_follower').length, 0);

  // At onlineRecheckMinutes (20m = 15 + 5) -> emits check_follower instead of assuming online
  await coverage({ profile, facts: [fact()], now: () => at(20), log: () => {} });
  const checks = readOrders(dir).filter(({ type }) => type === 'check_follower');
  assert.equal(checks.length, 1);

  // Direct decideCoverage defense-in-depth: null device with default followerPresence still rechecks at 5m
  const direct = decideCoverage({
    fact: fact(), state: state(at(0).toISOString()),
    follower: follower({ device: null, session: null, status: 'online', online_at: at(15).toISOString(), last_activity_at: at(15).toISOString() }),
    now: at(20),
  });
  assert.deepEqual(direct.map(({ type }) => type), ['check_follower']);
});
