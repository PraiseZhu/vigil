import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _resetProfileCacheForTests } from './bin/profile.mjs';
import { _resetGhFallbackLogForTests } from './bin/mivo-identity.mjs';
import {
  REMIND_AFTER_MS,
  applyDelivered,
  authorNudgeConfig,
  blockingFormatReview,
  emptyState,
  extractReasons,
  loadAuthorMap,
  loadState,
  normalizeAuthorMap,
  nudgeIdempotencyKey,
  planNudges,
  runAuthorNudgeCheck,
  saveState,
} from './bin/mivo-author-nudge.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHECKER_SCRIPT = path.join(HERE, 'bin', 'mivo-author-nudge.mjs');
const PYTHON_SCRIPT = path.join(HERE, 'bin', 'mivo-author-nudge-script.py');
const REPO = 'example-org/example-plugin';
const SENDER_SESSION = 'device-example-01::session-sender-01';
const BUILD_SESSION = 'device-example-01::session-build-01';
const REVIEWER = 'praisebuild[bot]';
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const GROUP_ID = '00000000-0000-4000-8000-0000000000aa';
const MEMBER_ID = '00000000-0000-4000-8000-0000000000b1';
const COMPANION_ID = '00000000-0000-4000-8000-0000000000c1';
const SOLO_MEMBER_ID = '00000000-0000-4000-8000-0000000000b2';
const PICKY_MEMBER_ID = '00000000-0000-4000-8000-0000000000b3';
const PICKY_COMPANION_ID = '00000000-0000-4000-8000-0000000000c3';
const T0 = Date.parse('2026-12-16T08:00:00Z');

const MAP = {
  groupId: GROUP_ID,
  authors: {
    'Example-Author': {
      name: '示例作者',
      memberActorId: MEMBER_ID,
      companionActorId: COMPANION_ID,
      companionName: '示例伙伴',
    },
    'solo-author': {
      name: '单人作者',
      memberActorId: SOLO_MEMBER_ID,
    },
    'picky-author': {
      name: '挑剔作者',
      memberActorId: PICKY_MEMBER_ID,
      companionActorId: PICKY_COMPANION_ID,
      companionName: '只认主人的伙伴',
      companionOwnerOnly: true,
    },
  },
};

const FORMAT_BODY = (head) => [
  '@example-author 这个 PR 改了界面,描述里还没有改动后的界面证据。',
  '',
  '- 缺界面证据:改了界面(modules/canvas/src/Panel.tsx 等),但描述里没有改动后的截图/录屏或 HTML 界面。',
  '',
  '改完描述后,下一轮 auto-review 会自动重新判门。',
  '',
  `<!-- review-pr:gate-review kind=format head=${head} -->`,
].join('\n');

function pr({ number = 264, head = HEAD_A, login = 'example-author', type = 'User', draft = false, state = 'open', title = '修复面板' } = {}) {
  return { number, state, draft, title, user: { login, type }, head: { sha: head } };
}

function review({ id = 1, state = 'CHANGES_REQUESTED', head = HEAD_A, login = REVIEWER, body = FORMAT_BODY(head), at = '2026-12-16T07:00:00Z' } = {}) {
  return {
    id,
    state,
    commit_id: head,
    user: { login, type: login.endsWith('[bot]') ? 'Bot' : 'User' },
    body,
    submitted_at: at,
    html_url: `https://github.com/${REPO}/pull/264#pullrequestreview-${id}`,
  };
}

function authorMap() {
  return normalizeAuthorMap(MAP);
}

function blockedItem(overrides = {}) {
  return {
    pr: 264,
    head: HEAD_A,
    login: 'example-author',
    title: '修复面板',
    review: { body: FORMAT_BODY(HEAD_A), html_url: `https://github.com/${REPO}/pull/264#pullrequestreview-1` },
    ...overrides,
  };
}

function makeHome(t, { profile, map = MAP, mapMode = 0o600 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mivo-author-nudge-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  const profileValue = profile === undefined
    ? { authorNudgeRepo: REPO, authorNudgeSenderSession: SENDER_SESSION, authorNudgeBuildSession: BUILD_SESSION }
    : profile;
  if (profileValue !== null) {
    fs.writeFileSync(path.join(home, 'config', 'profile.json'), JSON.stringify(profileValue, null, 2));
  }
  const mapFile = path.join(home, 'config', 'author-nudge-map.json');
  if (map !== null) {
    fs.writeFileSync(mapFile, JSON.stringify(map, null, 2));
    fs.chmodSync(mapFile, mapMode);
  }
  return { root, home, mapFile, statePath: path.join(home, 'state', 'author-nudge.json') };
}

function cleanEnv(home, extra = {}) {
  const env = { ...process.env };
  for (const key of [
    'MIVO_WATCHER_HOME',
    'MIVO_AUTHOR_NUDGE_REPO',
    'MIVO_AUTHOR_NUDGE_SENDER_SESSION',
    'MIVO_AUTHOR_NUDGE_BUILD_SESSION',
    'MIVO_AUTHOR_NUDGE_MAP_FILE',
    'MIVO_AUTHOR_NUDGE_STATE_FILE',
    'GH_BIN',
    'GH_APP_BIN',
    'GH_PERSONAL_BIN',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'GH_APP',
  ]) {
    delete env[key];
  }
  return { ...env, MIVO_WATCHER_HOME: home, ...extra };
}

function routesFor({ pulls, reviewsByPr }) {
  const routes = { [`repos/${REPO}/pulls?state=open&per_page=100&page=1`]: pulls };
  for (const [number, reviews] of Object.entries(reviewsByPr)) {
    routes[`repos/${REPO}/pulls/${number}/reviews?per_page=100&page=1`] = reviews;
  }
  return routes;
}

function makeRunner(routes) {
  const calls = [];
  const runner = (binary, args) => {
    calls.push({ binary, args });
    const apiIndex = args.indexOf('api');
    assert.ok(apiIndex >= 0, `expected gh api call, got: ${args.join(' ')}`);
    const endpoint = args[apiIndex + 1];
    if (!Object.hasOwn(routes, endpoint)) throw new Error(`unexpected endpoint: ${endpoint}`);
    const response = routes[endpoint];
    if (response instanceof Error) throw response;
    return JSON.stringify(response);
  };
  return { runner, calls };
}

function writeFakeGh(filePath, fixtureFile) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] !== 'api') { process.stderr.write('unexpected gh command\\n'); process.exit(3); }
const routes = JSON.parse(fs.readFileSync(${JSON.stringify(fixtureFile)}, 'utf8'));
if (!Object.hasOwn(routes, args[1])) { process.stderr.write('no route for ' + args[1] + '\\n'); process.exit(4); }
const response = routes[args[1]];
if (response && typeof response === 'object' && !Array.isArray(response) && response.__fail) {
  process.stderr.write(String(response.__fail) + '\\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify(response));
`, { mode: 0o755 });
}

function runPythonWithHost({ env, granted = ['sessions.dispatch'], mode = 'ok' }) {
  const harness = `
import json, os, subprocess, sys
script = sys.argv[1]
granted = json.loads(sys.argv[2])
mode = sys.argv[3]
proc = subprocess.Popen([sys.executable, script], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
    stderr=subprocess.PIPE, text=True, encoding="utf-8", env=os.environ.copy())
def send(frame):
    proc.stdin.write(json.dumps({"protocol": "cindy-script/1", **frame}, ensure_ascii=False) + "\\n")
    proc.stdin.flush()
send({"type": "start", "context": {"scheduleId": "sched-1"}})
dispatches = []
complete = None
for line in proc.stdout:
    line = line.strip()
    if not line:
        continue
    frame = json.loads(line)
    if frame.get("type") == "call":
        method = frame.get("method")
        params = frame.get("params") or {}
        if method == "host.capabilities":
            send({"type": "call_result", "id": frame["id"], "ok": True, "result": {"granted": granted}})
        elif method == "sessions.dispatch":
            dispatches.append(params)
            if mode == "fail" or (mode == "fail_second" and len(dispatches) == 2):
                send({"type": "call_result", "id": frame["id"], "ok": False, "error": {"code": "UNAVAILABLE", "message": "host busy"}})
            elif mode == "wrong_target":
                send({"type": "call_result", "id": frame["id"], "ok": True, "result": {"target_session_id": "someone-else", "ok": True}})
            else:
                target = params.get("target_session_id", "")
                bare = target.split("::", 1)[1] if "::" in target else target
                send({"type": "call_result", "id": frame["id"], "ok": True, "result": {"target_session_id": bare, "ok": True}})
        else:
            send({"type": "call_result", "id": frame["id"], "ok": False, "error": {"code": "UNKNOWN", "message": method}})
    elif frame.get("type") == "complete":
        complete = frame
        break
proc.stdin.close()
stderr = proc.stderr.read()
rc = proc.wait()
print(json.dumps({"returncode": rc, "stderr": stderr, "dispatches": dispatches, "complete": complete}, ensure_ascii=False))
`;
  const result = spawnSync('python3', ['-c', harness, PYTHON_SCRIPT, JSON.stringify(granted), mode], {
    env: { ...env, CINDY_SCRIPT_PROTOCOL: '1' },
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(result.status, 0, `harness failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

// ── SC1 判定 ────────────────────────────────────────────────────────────────

test('SC1: format-gate CHANGES_REQUESTED on current head is blocking; other cases are not', () => {
  assert.ok(blockingFormatReview(pr(), [review()]), 'format gate on current head must block');

  // 换了 head：旧 head 上的打回不算
  assert.equal(blockingFormatReview(pr({ head: HEAD_B }), [review()]), null);
  // 标记里的 head 与当前 head 不一致也不算
  assert.equal(blockingFormatReview(pr(), [review({ body: FORMAT_BODY(HEAD_B) })]), null);
  // 格式门通过：同一 head 上审查机后来放行
  assert.equal(blockingFormatReview(pr(), [review(), review({ id: 2, state: 'APPROVED', body: 'ok', at: '2026-12-16T07:30:00Z' })]), null);
  // 打回被撤（DISMISSED）
  assert.equal(blockingFormatReview(pr(), [review({ state: 'DISMISSED' })]), null);
  // 后来的内容审查打回（不是格式门）：格式门已过
  assert.equal(blockingFormatReview(pr(), [review(), review({ id: 3, body: '发现 P2 问题', at: '2026-12-16T07:40:00Z' })]), null);
  // PR 关闭、草稿、机器人作者
  assert.equal(blockingFormatReview(pr({ state: 'closed' }), [review()]), null);
  assert.equal(blockingFormatReview(pr({ draft: true }), [review()]), null);
  assert.equal(blockingFormatReview(pr({ login: 'praise-qa[bot]', type: 'Bot' }), [review()]), null);
  assert.equal(blockingFormatReview(pr({ login: 'renovate', type: 'Bot' }), [review()]), null);
  // 本仓维护者自己开的 PR 不发群：配置的账号（测试环境 VIGIL_GH_LOGIN=owner）、默认账号与它的机器人
  assert.equal(blockingFormatReview(pr({ login: 'owner' }), [review()], REVIEWER, { VIGIL_GH_LOGIN: 'owner' }), null);
  assert.equal(blockingFormatReview(pr({ login: 'PraiseZhu' }), [review()], REVIEWER, {}), null);
  assert.equal(blockingFormatReview(pr({ login: 'praise-qa[bot]', type: 'Bot' }), [review()], REVIEWER, {}), null);
  assert.ok(blockingFormatReview(pr({ login: 'example-author' }), [review()], REVIEWER, {}));
  // 别人贴的同样标记不算
  assert.equal(blockingFormatReview(pr(), [review({ login: 'someone' })]), null);
  // 其他门（安全门）不算
  assert.equal(blockingFormatReview(pr(), [review({ body: FORMAT_BODY(HEAD_A).replace('kind=format', 'kind=security') })]), null);
  // 审查机后来只留言（COMMENTED）不改变「仍被挡」
  assert.ok(blockingFormatReview(pr(), [review(), review({ id: 4, state: 'COMMENTED', body: '留言', at: '2026-12-16T07:50:00Z' })]));
});

test('SC1: scan lists only blocked open, non-draft, human PRs from GitHub', (t) => {
  _resetProfileCacheForTests();
  _resetGhFallbackLogForTests();
  const { home, statePath } = makeHome(t);
  const routes = routesFor({
    pulls: [
      pr({ number: 264 }),
      pr({ number: 265, head: HEAD_B }),
      pr({ number: 266, draft: true }),
      pr({ number: 267, login: 'praise-qa[bot]', type: 'Bot' }),
      pr({ number: 268 }),
      pr({ number: 269, login: 'owner' }),
    ],
    reviewsByPr: {
      264: [review()],
      265: [review()],
      268: [review(), review({ id: 9, state: 'APPROVED', body: '通过', at: '2026-12-16T07:30:00Z' })],
    },
  });
  const { runner, calls } = makeRunner(routes);
  const plan = runAuthorNudgeCheck({ env: cleanEnv(home, { GH_BIN: 'gh' }), statePath, runner, now: T0 });
  assert.deepEqual(plan.blocked, [{ pr: 264, head: HEAD_A }]);
  assert.equal(plan.nudges.length, 1);
  assert.equal(plan.nudges[0].pr, 264);
  assert.equal(plan.errors.length, 0);
  // 草稿、机器人与维护者自己的 PR 不读审查
  assert.ok(!calls.some((call) => call.args.some((arg) => /pulls\/26[679]\/reviews/.test(arg))));
});

// ── SC2 去重与再提醒 ────────────────────────────────────────────────────────

test('SC2: first round sends once, nothing within 2h, one reminder at 2h, then never again', () => {
  const map = authorMap();
  let state = emptyState();
  const round = (now) => planNudges({ repo: REPO, blocked: [blockedItem()], authorMap: map, state, now }).nudges;

  const first = round(T0);
  assert.equal(first.length, 1);
  assert.equal(first[0].attempt, 1);
  state = applyDelivered(state, first, new Date(T0).toISOString());

  assert.equal(round(T0 + 5 * 60 * 1000).length, 0, 'second patrol within 2h must not send');
  assert.equal(round(T0 + REMIND_AFTER_MS - 1).length, 0, 'just under 2h must not send');

  const reminder = round(T0 + REMIND_AFTER_MS);
  assert.equal(reminder.length, 1);
  assert.equal(reminder[0].attempt, 2);
  assert.match(reminder[0].text, /再次提醒/);
  assert.notEqual(reminder[0].idempotencyKey, first[0].idempotencyKey);
  state = applyDelivered(state, reminder, new Date(T0 + REMIND_AFTER_MS).toISOString());

  assert.equal(round(T0 + REMIND_AFTER_MS + 60 * 1000).length, 0);
  assert.equal(round(T0 + 10 * REMIND_AFTER_MS).length, 0, 'never more than 2 sends per head');

  // 换了 head 又被挡：重新算第一次
  const newHead = planNudges({
    repo: REPO,
    blocked: [blockedItem({ head: HEAD_B, review: { body: FORMAT_BODY(HEAD_B), html_url: '' } })],
    authorMap: map,
    state,
    now: T0 + 11 * REMIND_AFTER_MS,
  }).nudges;
  assert.equal(newHead.length, 1);
  assert.equal(newHead[0].attempt, 1);
});

test('SC5: group-message idempotency key is stable for the same message and changes when recipient or text changes', () => {
  const plan = (map) => planNudges({ repo: REPO, blocked: [blockedItem()], authorMap: normalizeAuthorMap(map), state: emptyState(), now: T0 }).nudges[0];
  const first = plan(MAP);
  const again = plan(MAP);
  assert.equal(first.idempotencyKey, again.idempotencyKey, 'a retry of the same message must reuse the key');
  assert.match(first.idempotencyKey, /^mivo-format-nudge:264:a{12}:1:[0-9a-f]{12}$/);
  assert.match(first.idempotencyKey, /^[a-zA-Z0-9_.:-]{8,160}$/, 'must satisfy send_group_message idempotency_key pattern');

  // 对照表改了 @ 的人（例如先演练 @ 我方、再换成作者的伙伴）：同一 PR 同一 head 同一次数也要换键，
  // 否则群聊服务按「同键不同内容」拒发（OPERATION_CONFLICT）。
  const changed = plan({
    ...MAP,
    authors: { ...MAP.authors, 'Example-Author': { ...MAP.authors['Example-Author'], companionActorId: SOLO_MEMBER_ID, companionName: '另一个伙伴' } },
  });
  assert.notEqual(changed.idempotencyKey, first.idempotencyKey);
  assert.equal(
    nudgeIdempotencyKey({ pr: 1, head: HEAD_A, attempt: 1, groupId: GROUP_ID, mentionActorIds: [MEMBER_ID], text: 'a' }) ===
      nudgeIdempotencyKey({ pr: 1, head: HEAD_A, attempt: 1, groupId: GROUP_ID, mentionActorIds: [MEMBER_ID], text: 'b' }),
    false,
  );
});

// ── SC3 提醒谁 ──────────────────────────────────────────────────────────────

test('SC3: companion is mentioned with author name (plus the author when the companion only answers its owner); solo member is mentioned; unknown author only reported to BUILD once', () => {
  const map = authorMap();
  const { nudges, reports } = planNudges({
    repo: REPO,
    blocked: [
      blockedItem({ pr: 264, login: 'EXAMPLE-author' }),
      blockedItem({ pr: 265, login: 'solo-author' }),
      blockedItem({ pr: 266, login: 'stranger' }),
      blockedItem({ pr: 267, login: 'stranger' }),
      blockedItem({ pr: 268, login: 'picky-author' }),
    ],
    authorMap: map,
    state: emptyState(),
    now: T0,
  });
  assert.equal(nudges.length, 3);

  // 伙伴只认主人：同一条再 @ 作者本人
  const picky = nudges.find((item) => item.pr === 268);
  assert.equal(picky.recipientMode, 'companion+member');
  assert.match(picky.text, /^@只认主人的伙伴 @挑剔作者 请提醒 挑剔作者：/);
  assert.deepEqual(JSON.parse(picky.message.match(/````json\n([\s\S]+?)\n````/)[1]).mention_actor_ids, [PICKY_COMPANION_ID, PICKY_MEMBER_ID]);

  const companion = nudges.find((item) => item.pr === 264);
  assert.equal(companion.recipientMode, 'companion');
  assert.match(companion.text, /^@示例伙伴 请提醒 示例作者：/);
  const companionPayload = JSON.parse(companion.message.match(/````json\n([\s\S]+?)\n````/)[1]);
  assert.deepEqual(companionPayload.mention_actor_ids, [COMPANION_ID]);
  assert.equal(companionPayload.as_teammate, true);
  assert.equal(companionPayload.group_id, GROUP_ID);
  assert.equal(companionPayload.text, companion.text);
  assert.match(companion.message, /send_group_message/);

  const solo = nudges.find((item) => item.pr === 265);
  assert.equal(solo.recipientMode, 'member');
  assert.match(solo.text, /^@单人作者 你的 PR #265/);
  assert.deepEqual(JSON.parse(solo.message.match(/````json\n([\s\S]+?)\n````/)[1]).mention_actor_ids, [SOLO_MEMBER_ID]);

  assert.ok(!nudges.some((item) => item.pr === 266 || item.pr === 267), 'unknown author gets no group message');
  assert.equal(reports.length, 1, 'one report per login even with two PRs');
  assert.equal(reports[0].login, 'stranger');
  assert.match(reports[0].message, /对照表缺 stranger/);

  // 报过一次之后不再报
  const state = applyDelivered(emptyState(), reports, new Date(T0).toISOString());
  const again = planNudges({ repo: REPO, blocked: [blockedItem({ pr: 266, login: 'stranger' })], authorMap: map, state, now: T0 + 1 });
  assert.equal(again.reports.length, 0);
  assert.equal(again.nudges.length, 0);
});

test('SC3: author map is local-only, must be 600 and well-formed; missing map fails closed', (t) => {
  const { mapFile } = makeHome(t, { mapMode: 0o644 });
  assert.throws(() => loadAuthorMap(mapFile, { platform: 'darwin' }), /chmod 600/);
  fs.chmodSync(mapFile, 0o600);
  assert.equal(loadAuthorMap(mapFile, { platform: 'darwin' }).groupId, GROUP_ID);
  assert.throws(() => loadAuthorMap(`${mapFile}.missing`), /不存在/);
  assert.throws(() => normalizeAuthorMap({ groupId: 'not-uuid', authors: {} }), /groupId/);
  assert.throws(() => normalizeAuthorMap({ groupId: GROUP_ID, authors: { a: { name: 'x', memberActorId: 'bad' } } }), /memberActorId/);
  assert.throws(
    () => normalizeAuthorMap({ groupId: GROUP_ID, authors: { a: { name: 'x', memberActorId: MEMBER_ID, companionActorId: COMPANION_ID } } }),
    /companionName/,
  );
  assert.throws(
    () => normalizeAuthorMap({ groupId: GROUP_ID, authors: { a: { name: 'x', memberActorId: MEMBER_ID, companionOwnerOnly: true } } }),
    /companionOwnerOnly/,
  );
  assert.throws(
    () => normalizeAuthorMap({ groupId: GROUP_ID, authors: { a: { name: 'x', memberActorId: MEMBER_ID, companionActorId: COMPANION_ID, companionName: 'y', companionOwnerOnly: 'yes' } } }),
    /companionOwnerOnly/,
  );
});

// ── SC4 消息内容 ────────────────────────────────────────────────────────────

test('SC4: message has PR link, reasons from review, how to fix and auto re-review; no local path, token or session id', () => {
  // 夹具里的「本机路径」和「令牌」拼接生成，避免仓库扫描把测试数据当成泄露。
  const fakeHomePath = ['', 'Users', 'someone', 'AI-Agent', 'run.log'].join('/');
  const fakeLinuxPath = ['', 'home', 'someone', 'x'].join('/');
  const fakeToken = ['gh', 'p_', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('');
  const leakyBody = [
    '- 缺界面证据:改了界面(modules/canvas/src/Panel.tsx 等),但描述里没有截图。',
    `- 日志在 ${fakeHomePath} 和 C:\\Users\\someone\\run.log`,
    `- 令牌 ${fakeToken} 会话 ` + 'f'.repeat(64) + '::0a1b2c3d-1111-4222-8333-444444444444',
    `<!-- review-pr:gate-review kind=format head=${HEAD_A} -->`,
  ].join('\n');
  const { nudges } = planNudges({
    repo: REPO,
    blocked: [blockedItem({ title: `标题 ${fakeLinuxPath} ${fakeToken}`, review: { body: leakyBody, html_url: `https://github.com/${REPO}/pull/264#pullrequestreview-1` } })],
    authorMap: authorMap(),
    state: emptyState(),
    now: T0,
  });
  const { text } = nudges[0];
  assert.match(text, new RegExp(`https://github\\.com/${REPO}/pull/264`));
  assert.match(text, /缺界面证据:改了界面\(modules\/canvas\/src\/Panel\.tsx 等\)/);
  assert.match(text, /「效果展示」里贴截图、录屏或 HTML/);
  assert.match(text, /第一行写「不涉及」/);
  assert.match(text, /审查机下一轮会自动重新判/);
  assert.doesNotMatch(text, /\/Users\/|\/home\/|C:\\/);
  assert.doesNotMatch(text, /ghp_[A-Za-z0-9]/);
  assert.doesNotMatch(text, /[0-9a-f]{64}::/);
  assert.doesNotMatch(text, /0a1b2c3d-1111/);
  assert.doesNotMatch(text, /review-pr:gate-review/);
  // 群消息正文不带群号、成员 ID
  assert.ok(!text.includes(GROUP_ID) && !text.includes(COMPANION_ID) && !text.includes(MEMBER_ID));

  assert.deepEqual(extractReasons(FORMAT_BODY(HEAD_A)), [
    '缺界面证据:改了界面(modules/canvas/src/Panel.tsx 等),但描述里没有改动后的截图/录屏或 HTML 界面。',
  ]);
});

// ── SC5 发送失败不写去重，下一轮重试 ──────────────────────────────────────────

function setupPythonHome(t, { pulls, reviewsByPr, map = MAP }) {
  _resetProfileCacheForTests();
  const ctx = makeHome(t, { map });
  const fixtureFile = path.join(ctx.root, 'routes.json');
  fs.writeFileSync(fixtureFile, JSON.stringify(routesFor({ pulls, reviewsByPr })));
  const fakeGh = path.join(ctx.root, 'fakebin', 'fake-gh');
  writeFakeGh(fakeGh, fixtureFile);
  const env = cleanEnv(ctx.home, { GH_BIN: fakeGh, MIVO_AUTHOR_NUDGE_STATE_FILE: ctx.statePath });
  return { ...ctx, env };
}

test('SC5: dispatch failure writes no dedupe record and the next round retries', (t) => {
  const { env, statePath } = setupPythonHome(t, {
    pulls: [pr({ number: 264 }), pr({ number: 270, login: 'stranger' })],
    reviewsByPr: { 264: [review()], 270: [review()] },
  });

  const failed = runPythonWithHost({ env, mode: 'fail' });
  assert.notEqual(failed.returncode, 0);
  assert.equal(failed.dispatches.length, 2);
  assert.equal(fs.existsSync(statePath), false, 'state must not be written when sessions.dispatch fails');

  const wrongTarget = runPythonWithHost({ env, mode: 'wrong_target' });
  assert.notEqual(wrongTarget.returncode, 0);
  assert.equal(fs.existsSync(statePath), false, 'unconfirmed receipt must not be recorded');

  const ok = runPythonWithHost({ env, mode: 'ok' });
  assert.equal(ok.returncode, 0, ok.stderr);
  assert.equal(ok.dispatches.length, 2);
  const [nudge, report] = ok.dispatches;
  assert.equal(nudge.target_session_id, SENDER_SESSION);
  assert.equal(nudge.silent, true);
  assert.match(nudge.message, /send_group_message/);
  assert.match(nudge.idempotency_key, /^mivo-format-nudge:264:/);
  assert.equal(report.target_session_id, BUILD_SESSION);
  assert.equal(report.silent, undefined);
  assert.match(report.message, /对照表缺 stranger/);
  const saved = loadState(statePath);
  assert.equal(saved.nudges['264'].count, 1);
  assert.deepEqual(saved.missingReported, ['stranger']);
  // 运行摘要不写群号、成员 ID、会话地址
  const summary = ok.complete.resultText;
  for (const secret of [GROUP_ID, COMPANION_ID, MEMBER_ID, SENDER_SESSION, BUILD_SESSION]) {
    assert.ok(!summary.includes(secret), `summary must not contain ${secret}`);
  }

  const deduped = runPythonWithHost({ env, mode: 'ok' });
  assert.equal(deduped.returncode, 0, deduped.stderr);
  assert.equal(deduped.dispatches.length, 0);
});

test('SC5: partial failure in one round records only the delivered item and retries the other', (t) => {
  const { env, statePath } = setupPythonHome(t, {
    pulls: [pr({ number: 264 }), pr({ number: 265, login: 'solo-author' })],
    reviewsByPr: { 264: [review()], 265: [review()] },
  });
  // 同一轮里排了两条：第 1 条送达，第 2 条失败
  const failed = runPythonWithHost({ env, mode: 'fail_second' });
  assert.notEqual(failed.returncode, 0);
  assert.equal(failed.dispatches.length, 2);
  assert.match(failed.dispatches[0].idempotency_key, /^mivo-format-nudge:264:/);
  assert.match(failed.dispatches[1].idempotency_key, /^mivo-format-nudge:265:/);
  const saved = loadState(statePath);
  assert.equal(saved.nudges['264'].count, 1, 'delivered item must be recorded even though the round failed');
  assert.equal(saved.nudges['265'], undefined, 'failed item must not be recorded');

  // 下一轮只重试失败的那条
  const retry = runPythonWithHost({ env, mode: 'ok' });
  assert.equal(retry.returncode, 0, retry.stderr);
  assert.equal(retry.dispatches.length, 1);
  assert.match(retry.dispatches[0].idempotency_key, /^mivo-format-nudge:265:/);
  assert.equal(loadState(statePath).nudges['265'].count, 1);
});

test('script entry: a PR whose reviews cannot be read fails the round after the others are sent and recorded', (t) => {
  const { env, statePath } = setupPythonHome(t, {
    pulls: [pr({ number: 264 }), pr({ number: 265 })],
    reviewsByPr: { 264: [review()], 265: { __fail: 'simulated GitHub read failure' } },
  });
  const res = runPythonWithHost({ env, mode: 'ok' });
  assert.notEqual(res.returncode, 0);
  assert.match(res.stderr, /GitHub read failed/);
  assert.equal(res.dispatches.length, 1);
  assert.match(res.dispatches[0].idempotency_key, /^mivo-format-nudge:264:/);
  assert.equal(loadState(statePath).nudges['264'].count, 1);
  assert.equal(res.complete, null, 'a failed round must not report completion');
});

test('script entry: missing config or map dispatches nothing; plan keeps per-PR read errors', (t) => {
  // 必填配置缺失
  for (const missing of ['authorNudgeRepo', 'authorNudgeSenderSession', 'authorNudgeBuildSession']) {
    _resetProfileCacheForTests();
    const profile = { authorNudgeRepo: REPO, authorNudgeSenderSession: SENDER_SESSION, authorNudgeBuildSession: BUILD_SESSION };
    delete profile[missing];
    const { home, statePath } = makeHome(t, { profile });
    const env = cleanEnv(home, { MIVO_AUTHOR_NUDGE_STATE_FILE: statePath });
    assert.throws(() => authorNudgeConfig(env), new RegExp(missing));
    const res = runPythonWithHost({ env });
    assert.notEqual(res.returncode, 0);
    assert.match(res.stderr, new RegExp(missing));
    assert.equal(res.dispatches.length, 0);
  }

  // 对照表缺失
  _resetProfileCacheForTests();
  const noMap = makeHome(t, { map: null });
  const noMapRes = runPythonWithHost({ env: cleanEnv(noMap.home, { GH_BIN: 'gh' }) });
  assert.notEqual(noMapRes.returncode, 0);
  assert.match(noMapRes.stderr, /对照表/);
  assert.equal(noMapRes.dispatches.length, 0);

  // 单个 PR 读审查失败：其余照发，整轮记失败
  _resetProfileCacheForTests();
  const { home, statePath } = makeHome(t);
  const routes = routesFor({ pulls: [pr({ number: 264 }), pr({ number: 265 })], reviewsByPr: { 264: [review()] } });
  routes[`repos/${REPO}/pulls/265/reviews?per_page=100&page=1`] = new Error('boom');
  const { runner } = makeRunner(routes);
  const plan = runAuthorNudgeCheck({ env: cleanEnv(home, { GH_BIN: 'gh' }), statePath, runner, now: T0 });
  assert.equal(plan.nudges.length, 1);
  assert.equal(plan.errors.length, 1);
  assert.equal(plan.errors[0].pr, 265);

  // 不在 Cindy 脚本协议下运行时拒绝空跑；没授权 sessions.dispatch 时不发
  const noProto = spawnSync('python3', [PYTHON_SCRIPT], { env: cleanEnv(home), encoding: 'utf8' });
  assert.notEqual(noProto.status, 0);
  assert.match(noProto.stderr, /Cindy script/);
  const noCap = runPythonWithHost({ env: cleanEnv(home), granted: [] });
  assert.notEqual(noCap.returncode, 0);
  assert.match(noCap.stderr, /sessions\.dispatch not granted/);
  assert.equal(noCap.dispatches.length, 0);
});

test('record CLI persists delivered items and keeps state private', (t) => {
  _resetProfileCacheForTests();
  const { home, statePath } = makeHome(t);
  const res = spawnSync(process.execPath, [CHECKER_SCRIPT, 'record', '--state', statePath], {
    env: cleanEnv(home),
    input: JSON.stringify({ items: [{ kind: 'nudge', pr: 264, head: HEAD_A, attempt: 1 }] }),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(loadState(statePath).nudges['264'].head, HEAD_A);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(statePath).mode & 0o777, 0o600);
  }
  saveState(statePath, emptyState());
  assert.deepEqual(loadState(statePath), emptyState());
});
