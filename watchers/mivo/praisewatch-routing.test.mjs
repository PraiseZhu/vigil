import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import {
  READ_APP,
  _resetGhFallbackLogForTests,
  classifyGhCall,
  resolveGhCommand,
} from './bin/mivo-identity.mjs';
import { REPO, runGh, runGhAsync, scanOnce, watcherPaths } from './bin/mivo-watcher.mjs';
import { runHandoff, runHandoffGh } from './bin/mivo-handoff.mjs';
import { ensureCommitIdentity, runRepairGh } from './bin/mivo-repair.mjs';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const FAKE_TOKEN = 'fake-praisewatch-token';

function writeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o700 });
}

function createFakeBinaries(root, { createGhApp = true } = {}) {
  const binDir = path.join(root, 'bin');
  const logFile = path.join(root, 'gh-calls.jsonl');
  const fakeGh = path.join(binDir, 'gh');
  const fakeGhApp = path.join(binDir, 'gh-app');

  writeExecutable(fakeGh, `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
const record = {
  args,
  token: process.env.GH_TOKEN ?? null,
  ghRepo: process.env.GH_REPO ?? null,
};
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(record) + '\\n');
const head = ${JSON.stringify(HEAD)};
const base = ${JSON.stringify(BASE)};
const repo = ${JSON.stringify(REPO)};
const prBase = {
  id: 'PR_PW_1', number: 17, title: 'Fixture PR', body: '', url: 'https://github.com/' + repo + '/pull/17',
  state: 'OPEN', isDraft: false, headRefOid: head, headRefName: 'feat/fixture',
  baseRefOid: base, baseRefName: 'main', createdAt: '2026-10-01T00:00:00Z',
  updatedAt: '2026-10-01T01:00:00Z', author: { login: 'owner', __typename: 'User' },
  isCrossRepository: false, mergeable: 'MERGEABLE', reviewDecision: 'APPROVED', labels: [],
};
if (args[0] === 'pr' && args[1] === 'list') {
  const isAppList = args.includes('--app');
  console.log(JSON.stringify(isAppList ? [] : [prBase]));
} else if (args[0] === 'pr' && args[1] === 'view') {
  console.log(JSON.stringify(prBase));
} else if (args[0] === 'pr' && args[1] === 'checks') {
  console.log(JSON.stringify([{ name: 'unit', state: 'SUCCESS', bucket: 'pass', link: 'https://github.com/' + repo + '/actions/runs/101' }]));
} else if (args[0] === 'pr' && args[1] === 'ready') {
  console.log('');
} else if (args[0] === 'run' && args[1] === 'view') {
  console.log('##[error] fixture failure');
} else if (args[0] === 'run' && args[1] === 'rerun') {
  console.log('');
} else if (args[0] === 'api' && args[1] === 'graphql') {
  const queryArg = args.find((item) => item.startsWith('query=')) ?? '';
  if (queryArg.includes('mutation')) {
    console.log(JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: { id: 'C_REPLY' } } } }));
  } else if (queryArg.includes('search(')) {
    console.log(JSON.stringify({ data: { viewer: { login: 'owner' }, search: { pageInfo: { hasNextPage: false }, nodes: [{ id: 'PR_PW_1', mergeStateStatus: 'CLEAN', baseRef: { name: 'main', target: { oid: base } } }] } } }));
  } else if (queryArg.includes('mergeStateStatus')) {
    console.log(JSON.stringify({ data: { viewer: { login: 'owner' }, node: { mergeStateStatus: 'CLEAN', baseRef: { name: 'main', target: { oid: base } } } } }));
  } else if (queryArg.includes('timelineItems')) {
    console.log(JSON.stringify({ data: { node: { timelineItems: { nodes: [{ __typename: 'ReadyForReviewEvent', id: 'EV_1', createdAt: '2026-10-01T00:05:00Z' }], pageInfo: { hasNextPage: false } } } } }));
  } else if (queryArg.includes('reviewThreads')) {
    console.log(JSON.stringify({ data: { node: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } }));
  } else if (queryArg.includes('reviews(')) {
    console.log(JSON.stringify({ data: { node: { reviews: { nodes: [], pageInfo: { hasNextPage: false } } } } }));
  } else if (queryArg.includes('labels(')) {
    console.log(JSON.stringify({ data: { node: { labels: { nodes: [], pageInfo: { hasNextPage: false } } } } }));
  } else if (queryArg.includes('pullRequests(')) {
    console.log(JSON.stringify({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [] } } } }));
  } else {
    console.log(JSON.stringify({ data: { node: { state: 'OPEN', isDraft: false, updatedAt: prBase.updatedAt, headRefOid: head, baseRefOid: base, mergeable: 'MERGEABLE', baseRef: { target: { oid: base } }, timelineItems: { nodes: [] }, labels: { pageInfo: { hasNextPage: false }, nodes: [] }, comments: { totalCount: 0, nodes: [] }, reviews: { totalCount: 0, nodes: [] }, reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] }, commits: { nodes: [] } } } }));
  }
} else if (args[0] === 'api' && args.some((a) => a.includes('/issues/17/comments')) && (args.includes('-f') || args.includes('POST'))) {
  const body = (args.find((a) => a.startsWith('body=')) ?? 'body=').slice(5);
  console.log(JSON.stringify({ id: 901, body, user: { login: 'owner', type: 'User' }, created_at: '2026-10-01T00:10:00Z' }));
} else if (args[0] === 'api' && args.some((a) => a.includes('/issues/17/comments'))) {
  console.log(JSON.stringify([[{ id: 10, body: 'fixture comment', user: { login: 'ExampleReviewer', type: 'User' }, created_at: '2026-10-01T00:06:00Z', updated_at: '2026-10-01T00:06:00Z' }]]));
} else if (args[0] === 'api' && args.some((a) => a.includes('/check-runs'))) {
  console.log(JSON.stringify([[{ id: 1, name: 'unit', status: 'completed', conclusion: 'success', details_url: 'https://github.com/' + repo + '/actions/runs/101' }]]));
} else if (args[0] === 'api' && args.some((a) => a.includes('/actions/runs/'))) {
  console.log(JSON.stringify({ id: 101, status: 'completed', conclusion: 'success', run_attempt: 1, jobs_url: '' }));
} else if (args[0] === 'api' && args.some((a) => a.includes('/statuses'))) {
  console.log(JSON.stringify([[]]));
} else if (args[0] === 'api' && args.some((a) => a.includes('/actions/workflows/'))) {
  console.log(JSON.stringify({ id: 1, state: 'active' }));
} else if (args[0] === 'api' && args.some((a) => a.includes('/actions/variables/'))) {
  console.log(JSON.stringify({ name: 'MIVO_REVIEW_MODE', value: 'off' }));
} else if (args[0] === 'api' && args.some((a) => a.includes('/rules/branches/'))) {
  console.log(JSON.stringify([[]]));
} else if (args[0] === 'api' && args.some((a) => a.includes('/compare/'))) {
  console.log(JSON.stringify({ behind_by: 0, merge_base_commit: { sha: base, commit: { committer: { date: '2026-10-01T00:00:00Z' } } } }));
} else if (args[0] === 'api' && args.some((a) => a.includes('/code-scanning/'))) {
  console.log(JSON.stringify([[]]));
} else {
  console.log(JSON.stringify([]));
}
`);

  if (createGhApp) {
    // Mirrors real gh-route.mjs: `--app personal` unconditionally uses personal env without minting;
    // `--app PraiseWatch` rejects caller-identity commands and sets GH_TOKEN; bare invocation without
    // `--app` simulates gh-route's own default classifier routing api.github.com URLs to an App.
    writeExecutable(fakeGhApp, `#!${process.execPath}
import { spawnSync } from 'node:child_process';
const raw = process.argv.slice(2);
let app = null;
const ghArgs = [...raw];
const idx = ghArgs.indexOf('--app');
if (idx === 0) {
  app = ghArgs[1];
  ghArgs.splice(0, 2);
}
const joined = ghArgs.join(' ');
const isCallerIdentity = (ghArgs[0] === 'pr' && ghArgs[1] === 'view' && /\\b(?:mergeable|mergeStateStatus|viewer)\\b/i.test(joined))
  || (ghArgs[0] === 'api' && ghArgs[1] === 'graphql' && /\\b(?:mergeable|mergeStateStatus|viewer|mutation)\\b/i.test(joined))
  || (ghArgs[0] === 'api' && ghArgs[1] === 'user');
if (app && app !== 'personal' && isCallerIdentity) {
  process.stderr.write('身份动作不能指定 GitHub App\\n');
  process.exit(2);
}
const nextEnv = { ...process.env };
delete nextEnv.GH_TOKEN;
delete nextEnv.GITHUB_TOKEN;
if (app === ${JSON.stringify(READ_APP)}) nextEnv.GH_TOKEN = ${JSON.stringify(FAKE_TOKEN)};
else if (!app && ghArgs[0] === 'api' && /^https?:\\/\\/api\\.github\\.com\\//i.test(String(ghArgs[1] ?? ''))) {
  nextEnv.GH_TOKEN = 'wrong-default-app-token';
}
const res = spawnSync(${JSON.stringify(fakeGh)}, ghArgs, { env: nextEnv, stdio: 'inherit' });
process.exit(res.status ?? 1);
`);
  }

  return { binDir, fakeGh, fakeGhApp, logFile };
}

function readCalls(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('mivo-identity separates PraiseWatch read identity from personal write identity', () => {
  assert.equal(READ_APP, 'PraiseWatch');
  assert.equal(classifyGhCall(['pr', 'list', '--repo', REPO, '--author', 'owner']), 'app-read');
  assert.equal(classifyGhCall(['pr', 'list', '--repo', REPO, '--app', 'praise-qa']), 'app-read');
  assert.equal(classifyGhCall(['pr', 'checks', '17', '--repo', REPO, '--json', 'name']), 'app-read');
  assert.equal(classifyGhCall(['api', `repos/${REPO}/issues/17/comments?per_page=100`, '--paginate', '--slurp']), 'app-read');
  assert.equal(classifyGhCall(['api', 'graphql', '-f', 'query=query{node(id:"PR_1"){... on PullRequest{reviews(first:100){nodes{id}}}}}']), 'app-read');
  assert.equal(classifyGhCall(['run', 'view', '101', '--repo', REPO, '--log-failed']), 'app-read');

  assert.equal(classifyGhCall(['pr', 'view', '17', '--repo', REPO, '--json', 'id,mergeable']), 'identity-read');
  assert.equal(classifyGhCall(['api', 'graphql', '-f', 'query=query{viewer{login} node(id:"PR_1"){... on PullRequest{mergeStateStatus}}}']), 'identity-read');
  assert.equal(classifyGhCall(['api', 'user', '-q', '.login']), 'identity-read');

  assert.equal(classifyGhCall(['api', `repos/${REPO}/issues/17/comments`, '-f', 'body=hi']), 'write');
  assert.equal(classifyGhCall(['api', `repos/${REPO}/issues/17/comments`, '--method', 'POST', '-f', 'body=hi']), 'write');
  assert.equal(classifyGhCall(['api', '-X', 'PUT', `repos/${REPO}/pulls/17/update-branch`, '-f', `expected_head_sha=${HEAD}`]), 'write');
  assert.equal(classifyGhCall(['api', 'graphql', '-f', 'query=mutation($tid:ID!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$tid,body:"ok"}){comment{id}}}']), 'write');
  assert.equal(classifyGhCall(['pr', 'ready', '17', '--repo', REPO, '--undo']), 'write');
  assert.equal(classifyGhCall(['run', 'rerun', '101', '--repo', REPO, '--failed']), 'write');
});

test('SC1: watcher round routes PR discovery, checks, reviews and comments via PraiseWatch; writes stay personal without GH_TOKEN', (t) => {
  _resetGhFallbackLogForTests();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-mivo-sc1-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { binDir, fakeGh, fakeGhApp, logFile } = createFakeBinaries(root);
  const home = path.join(root, 'home');
  const env = {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    GH_BIN: fakeGhApp,
    GH_PERSONAL_BIN: fakeGh,
    GH_TOKEN: 'leaked-parent-token',
    MIVO_WATCHER_HOME: home,
  };

  // Run one full discover round through runGh -> fake gh-app -> fake gh.
  const scanResult = scanOnce({
    mode: 'discover',
    now: '2026-10-01T02:00:00Z',
    paths: watcherPaths(home),
    ghFn: (args) => runGh(args, execFileSync, 12000, { env, repo: REPO }),
    env,
  });
  assert.equal(scanResult.prs.length, 1);

  // Also exercise write calls in watcher, handoff and repair under the same env (with leaked GH_TOKEN).
  runGh(['api', `repos/${REPO}/issues/17/comments`, '-f', 'body=human reply'], execFileSync, 12000, { env, repo: REPO });
  runGh(['api', 'graphql', '-f', 'query=mutation($tid:ID!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$tid,body:"ok"}){comment{id}}}'], execFileSync, 12000, { env, repo: REPO });
  runHandoffGh(['api', `repos/${REPO}/issues/17/comments?per_page=100`, '--paginate', '--slurp'], { env, repo: REPO });
  runHandoffGh(['api', `repos/${REPO}/issues/17/comments`, '--method', 'POST', '-f', 'body=handoff'], { env, repo: REPO });
  runHandoffGh(['pr', 'ready', '17', '--repo', REPO, '--undo'], { env, repo: REPO });
  runRepairGh(['run', 'view', '101', '--repo', REPO, '--log-failed'], { env, repo: REPO });
  runRepairGh(['run', 'rerun', '101', '--repo', REPO, '--failed'], { env, repo: REPO });

  // Commit identity remains the human user account, never an App.
  const gitCalls = [];
  const commitIdentity = ensureCommitIdentity({
    worktree: '/tmp/fixture-wt',
    identity: { login: 'ExampleUser', id: 42 },
    gitFn: (_bin, args) => { gitCalls.push(args); return ''; },
  });
  assert.equal(commitIdentity.configured, true);
  assert.ok(gitCalls.some((a) => a.includes('user.name') && a.includes('ExampleUser')));
  assert.ok(gitCalls.some((a) => a.includes('user.email') && a.includes('42+ExampleUser@users.noreply.github.com')));

  const calls = readCalls(logFile);
  assert.ok(calls.length > 0);

  const prListCalls = calls.filter((c) => c.args[0] === 'pr' && c.args[1] === 'list');
  const checkCalls = calls.filter((c) => (c.args[0] === 'pr' && c.args[1] === 'checks')
    || (c.args[0] === 'api' && c.args[1]?.includes('/check-runs')));
  const reviewCalls = calls.filter((c) => c.args[0] === 'api' && c.args[1] === 'graphql'
    && !c.args.some((a) => /\b(?:mergeable|mergeStateStatus|viewer)\b/.test(a))
    && c.args.some((a) => a.includes('reviewThreads') || a.includes('reviews(')));
  const commentReadCalls = calls.filter((c) => c.args[0] === 'api' && c.args[1]?.includes('/issues/17/comments')
    && !c.args.includes('-f') && !c.args.includes('POST'));
  const runReadCalls = calls.filter((c) => c.args[0] === 'run' && c.args[1] === 'view');

  assert.ok(prListCalls.length >= 2, 'expected both author and bot pr list calls');
  assert.ok(checkCalls.length >= 2, 'expected check read calls');
  assert.ok(reviewCalls.length >= 2, 'expected review/thread read calls');
  assert.ok(commentReadCalls.length >= 2, 'expected issue comment read calls');
  assert.equal(runReadCalls.length, 1, 'expected run view read call');

  for (const call of [...prListCalls, ...checkCalls, ...reviewCalls, ...commentReadCalls, ...runReadCalls]) {
    assert.equal(call.token, FAKE_TOKEN, `expected PraiseWatch token for read: ${call.args.join(' ')}`);
    assert.equal(call.ghRepo, REPO);
  }

  const writeCalls = calls.filter((c) =>
    (c.args[0] === 'api' && c.args[1]?.includes('/issues/17/comments') && (c.args.includes('-f') || c.args.includes('POST')))
    || (c.args[0] === 'api' && c.args[1] === 'graphql' && c.args.some((a) => a.includes('mutation')))
    || (c.args[0] === 'pr' && c.args[1] === 'ready')
    || (c.args[0] === 'run' && c.args[1] === 'rerun'));
  assert.equal(writeCalls.length, 5, 'expected all 5 write calls to execute');
  for (const call of writeCalls) {
    assert.equal(call.token, null, `write call must not carry GH_TOKEN: ${call.args.join(' ')}`);
  }

  // Caller-identity reads also run without App token (and did not fail with exit 2).
  const identityReads = calls.filter((c) =>
    (c.args[0] === 'pr' && c.args[1] === 'view' && c.args.join(' ').includes('mergeable'))
    || (c.args[0] === 'api' && c.args[1] === 'graphql' && c.args.join(' ').includes('mergeStateStatus')));
  assert.ok(identityReads.length >= 1, 'expected caller-identity reads');
  for (const call of identityReads) {
    assert.equal(call.token, null, `caller-identity read must not carry App GH_TOKEN: ${call.args.join(' ')}`);
  }
});

test('SC3: missing gh-app falls back to direct gh across a full round and logs exactly 1 line', async (t) => {
  _resetGhFallbackLogForTests();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-mivo-sc3-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { binDir, fakeGh, logFile } = createFakeBinaries(root, { createGhApp: false });
  const missingGhApp = path.join(root, 'missing', 'gh-app');
  const home = path.join(root, 'home');
  const logs = [];
  const env = {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    GH_BIN: missingGhApp,
    GH_PERSONAL_BIN: fakeGh,
    MIVO_WATCHER_HOME: home,
  };
  delete env.GH_TOKEN;

  const scanResult = scanOnce({
    mode: 'discover',
    now: '2026-10-01T02:00:00Z',
    paths: watcherPaths(home),
    ghFn: (args) => runGh(args, execFileSync, 12000, { env, repo: REPO, log: (line) => logs.push(line) }),
    env,
  });
  assert.equal(scanResult.prs.length, 1);

  // Async transport also falls back cleanly and does not duplicate the fallback log line.
  const asyncOut = await runGhAsync(['pr', 'list', '--repo', REPO, '--state', 'open', '--json', 'number'], 12000, undefined, {
    env, repo: REPO, log: (line) => logs.push(line),
  });
  assert.ok(Array.isArray(JSON.parse(asyncOut)));

  const calls = readCalls(logFile);
  assert.ok(calls.length >= 5, 'expected full round of direct gh calls');
  for (const call of calls) {
    assert.notEqual(call.args[0], '--app', 'fallback must not pass --app to direct gh');
    assert.equal(call.token, null);
  }
  assert.equal(logs.length, 1, `expected exactly 1 fallback log line, got ${JSON.stringify(logs)}`);
  assert.match(logs[0], /gh-app/);
  assert.match(logs[0], /退回/);
});

test('github-apps.json repository allowlist skips gh-app for unsupported owners without calling it', (t) => {
  _resetGhFallbackLogForTests();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-mivo-allowlist-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ghApp = path.join(root, 'scripts', 'bin', 'gh-app');
  writeExecutable(ghApp, '#!/bin/sh\nexit 0\n');
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'github-apps.json'), JSON.stringify({
    apps: {
      PraiseWatch: {
        repositories: {
          'allowed-org': ['allowed-org/allowed-repo'],
        },
      },
    },
  }));
  const env = { GH_BIN: ghApp, GH_PERSONAL_BIN: 'gh' };

  const allowed = resolveGhCommand(['pr', 'list', '--repo', 'allowed-org/allowed-repo'], { env });
  assert.equal(allowed.usedGhApp, true);
  assert.equal(allowed.binary, ghApp);
  assert.deepEqual(allowed.args.slice(0, 2), ['--app', READ_APP]);

  const otherRepo = resolveGhCommand(['pr', 'list', '--repo', 'allowed-org/other-repo'], { env });
  assert.equal(otherRepo.usedGhApp, false);
  assert.equal(otherRepo.binary, 'gh');

  const otherOwner = resolveGhCommand(['pr', 'list', '--repo', 'unlisted-org/some-repo'], { env });
  assert.equal(otherOwner.usedGhApp, false);
  assert.equal(otherOwner.binary, 'gh');
});

test('mivo-handoff default transport uses PraiseWatch for reads and personal gh for handoff writes', (t) => {
  _resetGhFallbackLogForTests();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-handoff-pw-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { binDir, fakeGh, fakeGhApp, logFile } = createFakeBinaries(root);
  const env = {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    GH_BIN: fakeGhApp,
    GH_PERSONAL_BIN: fakeGh,
    GH_TOKEN: 'leaked-token',
    VIGIL_GH_LOGIN: 'owner',
  };
  const handoffResult = runHandoff({
    command: 'handoff',
    repo: REPO,
    number: 17,
    login: 'owner',
    ghFn: (args) => runHandoffGh(args, { repo: REPO, env }),
  });
  assert.equal(handoffResult.status, 'handed-off');

  const calls = readCalls(logFile);
  const commentReads = calls.filter((c) => c.args[0] === 'api' && c.args[1]?.includes('/issues/17/comments') && !c.args.includes('POST'));
  const commentWrites = calls.filter((c) => c.args[0] === 'api' && c.args[1]?.includes('/issues/17/comments') && c.args.includes('POST'));
  const timelineReads = calls.filter((c) => c.args[0] === 'api' && c.args[1] === 'graphql' && c.args.join(' ').includes('timelineItems'));
  assert.ok(commentReads.length >= 1);
  assert.ok(timelineReads.length >= 1);
  assert.equal(commentWrites.length, 1);
  for (const call of [...commentReads, ...timelineReads]) assert.equal(call.token, FAKE_TOKEN);
  assert.equal(commentWrites[0].token, null);
});

test('full https://api.github.com/ URLs classify identity endpoints and extract repos accurately', () => {
  assert.equal(classifyGhCall(['api', 'https://api.github.com/user']), 'identity-read');
  assert.equal(classifyGhCall(['api', 'https://api.github.com/user?foo=1', '-q', '.login']), 'identity-read');
  assert.equal(classifyGhCall(['api', 'https://api.github.com/search/issues?q=is:pr']), 'identity-read');
  assert.equal(classifyGhCall(['api', 'https://api.github.com/notifications']), 'identity-read');
  assert.equal(classifyGhCall(['api', 'https://api.github.com/graphql', '-f', 'query=query{viewer{login}}']), 'identity-read');
  assert.equal(classifyGhCall(['api', 'https://api.github.com/graphql', '-f', 'query=mutation{x}']), 'write');
  assert.equal(classifyGhCall(['api', `https://api.github.com/repos/${REPO}/issues/17/comments`]), 'app-read');
  assert.equal(classifyGhCall(['api', `https://api.github.com/repos/${REPO}/issues/17/comments`, '-f', 'body=hi']), 'write');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-api-url-'));
  try {
    const { binDir, fakeGh, fakeGhApp, logFile } = createFakeBinaries(root);
    const env = {
      ...process.env,
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      GH_BIN: fakeGhApp,
      GH_PERSONAL_BIN: fakeGh,
      GH_TOKEN: 'leaked-token',
    };
    const resolvedRepo = resolveGhCommand(['api', 'https://api.github.com/repos/example-org/other-plugin/pulls'], { env });
    assert.equal(resolvedRepo.kind, 'app-read');
    assert.deepEqual(resolvedRepo.args.slice(0, 2), ['--app', READ_APP]);
    assert.equal(resolvedRepo.env.GH_REPO, 'example-org/other-plugin');

    // identity-read must explicitly pass `--app personal` and strip GH_TOKEN so downstream gh-route
    // never routes full api.github.com URLs or mergeStateStatus/mergeable pr views to an App.
    const identityCommands = [
      ['api', 'https://api.github.com/user'],
      ['api', 'https://api.github.com/graphql', '-f', 'query=query{viewer{login}}'],
      ['pr', 'view', '17', '--repo', REPO, '--json', 'mergeStateStatus,mergeable'],
    ];
    for (const cmd of identityCommands) {
      const resolved = resolveGhCommand(cmd, { env, repo: REPO });
      assert.equal(resolved.kind, 'identity-read');
      assert.equal(resolved.app, 'personal');
      assert.deepEqual(resolved.args.slice(0, 2), ['--app', 'personal']);
      assert.equal(resolved.env.GH_TOKEN, undefined);
      runGh(cmd, execFileSync, 12000, { env, repo: REPO });
    }
    const calls = readCalls(logFile);
    assert.equal(calls.length, identityCommands.length);
    for (const call of calls) {
      assert.equal(call.token, null, `identity-read must execute without App token: ${call.args.join(' ')}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('existing gh-app that errors or times out falls back to personal gh across runGh, runGhAsync, runRepairGh, runHandoffGh', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-mivo-runtime-fallback-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { binDir, fakeGh, logFile } = createFakeBinaries(root, { createGhApp: false });

  // 1) Existing gh-app that exits 2 (e.g. gh-route / agent-secret failure).
  _resetGhFallbackLogForTests();
  const brokenGhApp = path.join(root, 'broken', 'gh-app');
  writeExecutable(brokenGhApp, `#!${process.execPath}\nprocess.stderr.write('gh-route: mint failed\\n'); process.exit(2);\n`);
  const brokenLogs = [];
  const brokenEnv = {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    GH_BIN: brokenGhApp,
    GH_PERSONAL_BIN: fakeGh,
    GH_TOKEN: 'leaked-token',
  };
  const syncRes = JSON.parse(runGh(['pr', 'list', '--repo', REPO, '--state', 'open', '--json', 'number'], execFileSync, 12000, {
    env: brokenEnv, repo: REPO, log: (line) => brokenLogs.push(line),
  }));
  const asyncRes = JSON.parse(await runGhAsync(['pr', 'list', '--repo', REPO, '--state', 'open', '--json', 'number'], 12000, undefined, {
    env: brokenEnv, repo: REPO, log: (line) => brokenLogs.push(line),
  }));
  const repairRes = runRepairGh(['run', 'view', '101', '--repo', REPO, '--log-failed'], {
    env: brokenEnv, repo: REPO, log: (line) => brokenLogs.push(line),
  });
  const handoffRes = JSON.parse(runHandoffGh(['api', `repos/${REPO}/issues/17/comments?per_page=100`, '--paginate', '--slurp'], {
    env: brokenEnv, repo: REPO, log: (line) => brokenLogs.push(line),
  }));
  assert.equal(syncRes.length, 1);
  assert.equal(asyncRes.length, 1);
  assert.match(repairRes, /fixture failure/);
  assert.equal(handoffRes.length, 1);
  assert.equal(brokenLogs.length, 1, 'should log fallback once across all four transports');
  assert.match(brokenLogs[0], /exit 2/);

  // 2) Existing gh-app that times out.
  _resetGhFallbackLogForTests();
  const slowGhApp = path.join(root, 'slow', 'gh-app');
  writeExecutable(slowGhApp, `#!${process.execPath}\nsetTimeout(() => {}, 10_000);\n`);
  const slowLogs = [];
  const slowEnv = {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    GH_BIN: slowGhApp,
    GH_PERSONAL_BIN: fakeGh,
    GH_TOKEN: 'leaked-token',
  };
  const syncTimeoutRes = JSON.parse(runGh(['pr', 'list', '--repo', REPO, '--state', 'open', '--json', 'number'], execFileSync, 150, {
    env: slowEnv, repo: REPO, log: (line) => slowLogs.push(line),
  }));
  const asyncTimeoutRes = JSON.parse(await runGhAsync(['pr', 'list', '--repo', REPO, '--state', 'open', '--json', 'number'], 150, undefined, {
    env: slowEnv, repo: REPO, log: (line) => slowLogs.push(line),
  }));
  const repairTimeoutRes = runRepairGh(['run', 'view', '101', '--repo', REPO, '--log-failed'], {
    env: slowEnv, repo: REPO, log: (line) => slowLogs.push(line), timeout: 150,
  });
  const handoffTimeoutRes = JSON.parse(runHandoffGh(['api', `repos/${REPO}/issues/17/comments?per_page=100`, '--paginate', '--slurp'], {
    env: slowEnv, repo: REPO, log: (line) => slowLogs.push(line), timeout: 150,
  }));
  assert.equal(syncTimeoutRes.length, 1);
  assert.equal(asyncTimeoutRes.length, 1);
  assert.match(repairTimeoutRes, /fixture failure/);
  assert.equal(handoffTimeoutRes.length, 1);
  assert.equal(slowLogs.length, 1, 'should log timeout fallback once');
  assert.match(slowLogs[0], /超时/);

  // All 8 fallback executions hit personal gh directly without GH_TOKEN or --app.
  const calls = readCalls(logFile);
  assert.equal(calls.length, 8);
  for (const call of calls) {
    assert.notEqual(call.args[0], '--app');
    assert.equal(call.token, null);
  }

  // 3) Normal `gh pr checks` exit 1/8 returning valid JSON through gh-app does NOT trigger fallback.
  _resetGhFallbackLogForTests();
  const checksGhApp = path.join(root, 'checks', 'gh-app');
  writeExecutable(checksGhApp, `#!${process.execPath}\nconsole.log(JSON.stringify([{ name: 'unit', state: 'FAILURE', bucket: 'fail' }])); process.exit(1);\n`);
  const checksLogs = [];
  const checksOut = JSON.parse(runGh(['pr', 'checks', '17', '--repo', REPO, '--json', 'name,state,bucket'], execFileSync, 12000, {
    env: { ...process.env, GH_BIN: checksGhApp, GH_PERSONAL_BIN: fakeGh }, repo: REPO, log: (line) => checksLogs.push(line),
  }));
  assert.equal(checksOut[0].state, 'FAILURE');
  assert.deepEqual(checksLogs, [], 'recoverable pr checks exit 1 JSON must not trigger fallback');

  // 4) `gh pr checks --required` exit 1 with "no required checks reported on the 'main' branch" does NOT trigger fallback.
  _resetGhFallbackLogForTests();
  const noReqGhApp = path.join(root, 'noreq', 'gh-app');
  const noReqCountFile = path.join(root, 'noreq-count.txt');
  writeExecutable(noReqGhApp, `#!${process.execPath}
import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(noReqCountFile)}, '1\\n');
process.stderr.write("no required checks reported on the 'main' branch\\n");
process.exit(1);
`);
  const noReqLogs = [];
  const beforePersonalCalls = readCalls(logFile).length;
  const noReqEnv = { ...process.env, GH_BIN: noReqGhApp, GH_PERSONAL_BIN: fakeGh };
  const noReqSync = JSON.parse(runGh(['pr', 'checks', '17', '--repo', REPO, '--required', '--json', 'name,state'], execFileSync, 12000, {
    env: noReqEnv, repo: REPO, log: (line) => noReqLogs.push(line),
  }));
  assert.deepEqual(noReqSync, []);
  const noReqAsync = JSON.parse(await runGhAsync(['pr', 'checks', '17', '--repo', REPO, '--required', '--json', 'name,state'], 12000, undefined, {
    env: noReqEnv, repo: REPO, log: (line) => noReqLogs.push(line),
  }));
  assert.deepEqual(noReqAsync, []);
  assert.equal(fs.readFileSync(noReqCountFile, 'utf8').trim().split('\n').length, 2, 'each call should run once via gh-app');
  assert.equal(readCalls(logFile).length, beforePersonalCalls, 'personal gh fallback must not be invoked');
  assert.deepEqual(noReqLogs, [], 'no fallback log should be emitted for no required checks reported');
});
