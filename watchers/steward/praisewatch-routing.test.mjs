import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGithubClient, PULL_ROW_JQ, READ_APP } from './bin/github.mjs';
import { pull, REPO, USER } from './fixtures/pulls.mjs';

const FAKE_TOKEN = 'fake-praisewatch-token';
const ok = (value) => ({ status: 0, stdout: JSON.stringify(value) });

function setupFakeRoute(root, { appsConfig = null, exitCode = 0, token = FAKE_TOKEN } = {}) {
  const scriptsDir = path.join(root, '.claude', 'skills', 'approve-exec', 'scripts');
  const routeFile = path.join(scriptsDir, 'gh-route.mjs');
  const mintLog = path.join(root, 'mint-calls.jsonl');
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.writeFileSync(routeFile, `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(mintLog)}, JSON.stringify(args) + '\\n');
if (${exitCode} !== 0) {
  process.stderr.write('mint failed\\n');
  process.exit(${exitCode});
}
process.stdout.write(${JSON.stringify(`${token}\n`)});
`);
  if (appsConfig !== null) {
    const configDir = path.join(root, '.claude', 'skills', 'approve-exec', 'config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'github-apps.json'), JSON.stringify(appsConfig));
  }
  const readMints = () => (fs.existsSync(mintLog)
    ? fs.readFileSync(mintLog, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : []);
  return { routeFile, readMints };
}

test('SC2: steward PR listing and PR reads carry PraiseWatch token and match pre-change output; writes and viewer stay personal', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-praisewatch-sc2-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { readMints } = setupFakeRoute(root);

  const env = { HOME: root };
  const recorded = [];
  const client = createGithubClient({ mode: 'gh' }, {
    env,
    run: (binary, args, options) => {
      assert.equal(binary, 'gh');
      recorded.push({ endpoint: args[1], verb: args[5], token: options.env.GH_TOKEN ?? null });
      if (args[1].includes('/pulls?state=open')) {
        assert.deepEqual(args.slice(6), ['--paginate', '--jq', PULL_ROW_JQ]);
        return {
          status: 0,
          stdout: `${JSON.stringify([
            { number: 1, state: 'open', draft: false, user: USER },
            { number: 2, state: 'open', draft: true, user: { login: 'example-qa[bot]', type: 'Bot' } },
          ])}\n`,
        };
      }
      if (args[1] === `repos/${REPO}/pulls/1`) return ok({ state: 'open' });
      if (args[1].startsWith(`repos/${REPO}/rules/branches/`)) return ok([[]]);
      if (args[1].startsWith('search/issues?')) {
        return ok([{
          total_count: 1,
          incomplete_results: false,
          items: [{ id: 1, number: 1, state: 'open', draft: false, user: USER, repository_url: `https://api.github.com/repos/${REPO}` }],
        }]);
      }
      if (args[1] === 'graphql') {
        const body = JSON.parse(options.input);
        if (body.query.includes('viewer')) return ok({ data: { viewer: { login: USER.login } } });
        return ok({ data: { repository: { pullRequest: pull(1) } } });
      }
      if (args[1].includes('/comments/99/replies')) return ok({ id: 100 });
      throw new Error(`unexpected endpoint: ${args[1]}`);
    },
  });

  const listed = await client.listOpenPulls(REPO);
  assert.deepEqual(listed, [
    { repo: REPO, number: 1, state: 'open', draft: false, author: USER },
    { repo: REPO, number: 2, state: 'open', draft: true, author: { login: 'example-qa[bot]', type: 'Bot' } },
  ]);
  assert.equal((await client.getPull(REPO, 1)).number, 1);
  assert.equal(await client.getPullState(REPO, 1), 'open');
  assert.deepEqual(await client.listBranchRules(REPO, 'main'), []);
  assert.equal((await client.searchOpenPullsByOwner('example-org')).length, 1);

  // Personal / write operations must never carry the PraiseWatch token.
  assert.deepEqual(await client.viewer(), { login: USER.login });
  await client.replyToThread(REPO, 1, 99, 'Fixed');
  assert.equal((await client.searchOpenPulls(USER.login)).length, 1);

  // Token was minted once for example-org and reused across all 5 read calls.
  assert.deepEqual(readMints(), [['token', '--app', READ_APP, '--owner', 'example-org']]);
  assert.equal(env.GH_TOKEN, undefined, 'caller env must not be mutated');

  assert.deepEqual(recorded.slice(0, 5).map((item) => item.token), [
    FAKE_TOKEN, FAKE_TOKEN, FAKE_TOKEN, FAKE_TOKEN, FAKE_TOKEN,
  ]);
  assert.deepEqual(recorded.slice(5).map((item) => item.token), [null, null, null]);
});

test('steward falls back cleanly to direct gh and logs once when gh-route is missing', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-praisewatch-missing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logs = [];
  const tokens = [];
  const client = createGithubClient({ mode: 'gh' }, {
    env: { HOME: root },
    log: (line) => logs.push(line),
    run: (_binary, _args, options) => {
      tokens.push(options.env.GH_TOKEN ?? null);
      return { status: 0, stdout: `${JSON.stringify([{ number: 1, state: 'open', draft: false, user: USER }])}\n` };
    },
  });

  const first = await client.listOpenPulls(REPO);
  const second = await client.listOpenPulls(REPO);
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.deepEqual(tokens, [null, null]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /gh-route/);
  assert.match(logs[0], /退回/);
});

test('steward respects github-apps.json allowlist and skips uninstalled owners or repos without invoking gh-route', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-praisewatch-allowlist-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { readMints } = setupFakeRoute(root, {
    appsConfig: {
      apps: {
        PraiseWatch: {
          repositories: {
            'example-org': [REPO],
            'wildcard-owner': '*',
          },
        },
      },
    },
  });

  const tokensByEndpoint = [];
  const client = createGithubClient({ mode: 'gh' }, {
    env: { HOME: root },
    run: (_binary, args, options) => {
      tokensByEndpoint.push([args[1], options.env.GH_TOKEN ?? null]);
      if (args[1].startsWith('search/issues?')) return ok([{ total_count: 0, incomplete_results: false, items: [] }]);
      return { status: 0, stdout: '[]\n' };
    },
  });

  await client.listOpenPulls('unlisted-org/some-repo');
  await client.listOpenPulls('example-org/other-repo');
  await client.searchOpenPullsByOwner('example-org'); // subset-only owner skips owner-wide search
  assert.deepEqual(readMints(), [], 'must not invoke gh-route for unsupported owner/repo');

  await client.listOpenPulls(REPO);
  await client.searchOpenPullsByOwner('wildcard-owner');
  assert.deepEqual(readMints(), [
    ['token', '--app', READ_APP, '--owner', 'example-org'],
    ['token', '--app', READ_APP, '--owner', 'wildcard-owner'],
  ]);
  assert.deepEqual(tokensByEndpoint.map(([, token]) => token), [null, null, null, FAKE_TOKEN, FAKE_TOKEN]);
});

test('steward strips inherited GH_TOKEN/GITHUB_TOKEN/GH_APP on personal, write and fallback calls in gh mode', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-praisewatch-strip-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  setupFakeRoute(root);

  const env = {
    HOME: root,
    GH_TOKEN: 'stale-app-token',
    GITHUB_TOKEN: 'stale-github-token',
    GH_APP: 'PraiseWatch',
  };
  const seen = [];
  const client = createGithubClient({ mode: 'gh' }, {
    env,
    log: () => {},
    run: (_binary, args, options) => {
      seen.push({
        endpoint: args[1],
        ghToken: options.env.GH_TOKEN ?? null,
        githubToken: options.env.GITHUB_TOKEN ?? null,
        ghApp: options.env.GH_APP ?? null,
      });
      if (args[1].includes('/pulls?state=open')) return { status: 0, stdout: '[]\n' };
      if (args[1].startsWith('search/issues?')) return ok([{ total_count: 0, incomplete_results: false, items: [] }]);
      if (args[1] === 'graphql') return ok({ data: { viewer: { login: USER.login } } });
      if (args[1].includes('/comments/9/replies')) return ok({ id: 10 });
      throw new Error(`unexpected endpoint: ${args[1]}`);
    },
  });

  await client.listOpenPulls(REPO);
  await client.viewer();
  await client.replyToThread(REPO, 1, 9, 'Fixed');
  await client.searchOpenPulls(USER.login);

  assert.equal(seen[0].ghToken, FAKE_TOKEN);
  assert.equal(seen[0].githubToken, null);
  assert.equal(seen[0].ghApp, null);
  for (const call of seen.slice(1)) {
    assert.equal(call.ghToken, null, `expected GH_TOKEN cleared for ${call.endpoint}`);
    assert.equal(call.githubToken, null, `expected GITHUB_TOKEN cleared for ${call.endpoint}`);
    assert.equal(call.ghApp, null, `expected GH_APP cleared for ${call.endpoint}`);
  }
  assert.equal(env.GH_TOKEN, 'stale-app-token');
});
