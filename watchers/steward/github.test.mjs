import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { calculateBaseline } from './bin/baseline-legacy.mjs';
import { createGithubClient, PULL_ROW_JQ } from './bin/github.mjs';
import { runSteward } from './bin/steward.mjs';
import { check, connection, HEAD, pull, REPO, USER } from './fixtures/pulls.mjs';

const ok = (value) => ({ status: 0, stdout: JSON.stringify(value) });

test('read contract: GitHub REST and GraphQL responses reach scan without writes', async () => {
  const replies = [
    [{ number: 1, state: 'open', draft: false, user: USER }],
    [{ total_count: 1, incomplete_results: false, items: [
      { id: 1, number: 1, state: 'open', draft: false, user: USER, repository_url: `https://api.github.com/repos/${REPO}` },
    ] }],
    { data: { repository: { pullRequest: pull(1) } } },
    [[]],
  ];
  const client = createGithubClient({ mode: 'gh' }, {
    env: {},
    run: (binary, args, options) => {
      assert.equal(binary, 'gh');
      assert.equal(options.env.GH_PROMPT_DISABLED, '1');
      assert.equal(options.env.GH_TOKEN, undefined);
      assert.equal(args[3], 'github.com');
      if (args[1] === 'graphql') {
        const body = JSON.parse(options.input);
        assert.match(body.query, /^query\(/);
        assert.deepEqual(body.variables, { owner: 'example-org', repo: 'example-repo', number: 1 });
      } else {
        assert.equal(args[5], 'GET');
        const expected = args[1].includes('/pulls?state=open')
          ? ['--paginate', '--jq', PULL_ROW_JQ]
          : ['--paginate', '--slurp'];
        assert.deepEqual(args.slice(6), expected);
      }
      return ok(replies.shift());
    },
  });
  const result = await runSteward({ command: 'scan', client, profile: {
    authors: ['ExampleUser'], repos: [REPO], excludeRepos: [], discoverByAuthor: true, policies: {},
  } });
  assert.deepEqual(result.discoveryErrors, []);
  assert.equal(result.unknown, 0);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].classification, '没事');
  assert.deepEqual(client.calls, ['listOpenPulls', 'searchOpenPulls', 'getPull', 'listBranchRules']);
  assert.deepEqual(replies, []);
});

test('listOpenPulls asks GitHub CLI to compact every page before buffering', async () => {
  const calls = [];
  const client = createGithubClient({ mode: 'gh' }, {
    env: {},
    run: (_binary, args) => {
      calls.push(args);
      return {
        status: 0,
        stdout: `${JSON.stringify([
          { number: 1, state: 'open', draft: false, user: { login: 'ExampleUser', type: 'User' } },
          { number: 2, state: 'open', draft: true, user: { login: 'example-qa[bot]', type: 'Bot' } },
        ])}\n${JSON.stringify([
          { number: 3, state: 'open', draft: false, user: { login: 'ExampleUser', type: 'User' } },
        ])}\n`,
      };
    },
  });

  assert.deepEqual(await client.listOpenPulls(REPO), [
    { repo: REPO, number: 1, state: 'open', draft: false, author: { login: 'ExampleUser', type: 'User' } },
    { repo: REPO, number: 2, state: 'open', draft: true, author: { login: 'example-qa[bot]', type: 'Bot' } },
    { repo: REPO, number: 3, state: 'open', draft: false, author: { login: 'ExampleUser', type: 'User' } },
  ]);
  assert.deepEqual(calls[0].slice(6), [
    '--paginate', '--jq', PULL_ROW_JQ,
  ]);
});

test('listOpenPulls jq keeps the nested REST author fields', () => {
  const result = spawnSync('jq', ['-c', PULL_ROW_JQ], {
    input: JSON.stringify([{ number: 7, state: 'open', draft: false,
      user: { login: 'ExampleUser', type: 'User' }, title: 'ignored' }]),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), [{
    number: 7, state: 'open', draft: false, user: { login: 'ExampleUser', type: 'User' },
  }]);
});

test('listOpenPulls accepts a single jq page without slurp', async () => {
  const client = createGithubClient({ mode: 'gh' }, {
    env: {},
    run: () => ({
      status: 0,
      stdout: JSON.stringify([{ number: 1, state: 'open', draft: false, user: USER }]),
    }),
  });
  assert.deepEqual(await client.listOpenPulls(REPO), [
    { repo: REPO, number: 1, state: 'open', draft: false, author: USER },
  ]);
});

test('listOpenPulls accepts an empty jq page without slurp', async () => {
  const client = createGithubClient({ mode: 'gh' }, {
    env: {},
    run: () => ({ status: 0, stdout: '[]\n' }),
  });
  assert.deepEqual(await client.listOpenPulls(REPO), []);
});

test('listOpenPulls keeps truncated page output observable', async () => {
  const client = createGithubClient({ mode: 'gh' }, {
    env: {},
    run: () => ({ status: 0, stdout: '[{"number":1,"state":"open"}\n' }),
  });
  await assert.rejects(client.listOpenPulls(REPO), { message: 'listOpenPulls: invalid GitHub response' });
});

test('GitHub errors and truncated search are observable without leaking raw diagnostics', async () => {
  const results = [
    ok([{ total_count: 1001, incomplete_results: false, items: [] }]),
    { status: 1, stderr: 'secret diagnostics (HTTP 429)' },
    ok({ data: { repository: { pullRequest: pull(1) } }, errors: [{ message: 'private details' }] }),
  ];
  const client = createGithubClient({ mode: 'gh' }, { run: () => results.shift(), env: {} });
  await assert.rejects(client.searchOpenPulls('app/example-qa'), { message: 'searchOpenPulls: incomplete search' });
  await assert.rejects(client.getPull(REPO, 1), { message: 'getPull: GitHub request failed (HTTP 429)' });
  await assert.rejects(client.getPull(REPO, 1), { message: 'getPull: GitHub GraphQL response incomplete' });
});

test('515 SC2: historical checks read exact commits and apply the steward infra policy', async () => {
  const contexts = connection([
    check('unit', 'FAILURE', { annotations: [['FAILURE', 'runner offline']] }),
    check('build', 'FAILURE', { annotations: [['FAILURE', 'runner offline'], ['FAILURE', 'assertion failed']] }),
    { __typename: 'StatusContext', context: 'external', state: 'SUCCESS' },
  ]);
  const client = createGithubClient({ mode: 'gh' }, {
    env: {},
    run: (_binary, args, options) => {
      assert.equal(args[1], 'graphql');
      const { query, variables } = JSON.parse(options.input);
      assert.match(query, /object\(oid:\$sha\)/);
      assert.deepEqual(variables, { owner: 'example-org', repo: 'example-repo', sha: HEAD });
      return ok({ data: { repository: { object: { oid: HEAD, statusCheckRollup: { contexts } } } } });
    },
  });
  const checks = await client.getCommitChecks(REPO, HEAD, {
    infraPatterns: [/runner offline/i], infraRequiresAllAnnotations: true,
  });
  assert.deepEqual(checks, [
    { name: 'unit', result: 'failed', appId: 1, infra: true },
    { name: 'build', result: 'failed', appId: 1, infra: false },
    { name: 'external', result: 'passed', appId: null, infra: false },
  ]);
  contexts.nodes[0].annotations.pageInfo.hasNextPage = true;
  assert.deepEqual((await client.getCommitChecks(REPO, HEAD))[0],
    { name: 'unit', result: 'failed', appId: 1, infra: null });
  contexts.pageInfo.hasNextPage = true;
  await assert.rejects(client.getCommitChecks(REPO, HEAD), /missing or truncated/);
});

test('515 SC2: a missing commit is unknown without a GitHub read failure', async () => {
  const missing = 'd'.repeat(40);
  const unavailable = 'e'.repeat(40);
  const client = createGithubClient({ mode: 'gh' }, {
    env: {},
    run: (_binary, _args, options) => {
      const { sha } = JSON.parse(options.input).variables;
      if (sha === missing) return ok({ data: { repository: { object: null } } });
      if (sha === unavailable) return { status: 1, stderr: 'HTTP error (HTTP 503)' };
      assert.equal(sha, HEAD);
      return ok({ data: { repository: { object: { oid: HEAD, statusCheckRollup: {
        contexts: connection([check('unit', 'SUCCESS')]),
      } } } } });
    },
  });
  const result = {
    kind: 'mivo-repair-result', pushed: true, repo: REPO, number: 1, sourceHead: HEAD,
    observedAt: '2026-01-01T00:01:00Z', ci: { requiredChecks: [{ name: 'unit' }] },
  };
  const { unknownRed, githubReadFailures, redRate } = await calculateBaseline([
    { ...result, head: missing }, { ...result, head: unavailable },
  ], { since: '2026-01-01', readChecks: client.getCommitChecks });
  assert.deepEqual({ unknownRed, githubReadFailures, redRate },
    { unknownRed: 2, githubReadFailures: 1, redRate: null });
});

test('507 SC3/SC4: owner search uses complete pages, scoped robots and canonical dedupe', async () => {
  const queries = [];
  const bot = { login: 'example-dependency[bot]', type: 'Bot' };
  const row = (id, repo, user, draft = false) => ({ id, number: id, state: 'open', draft, user,
    repository_url: `https://api.github.com/repos/${repo}` });
  const found = [
    row(1, 'example-owner/new-repo', bot), row(2, REPO, bot), row(3, 'unscoped-org/example-repo', bot),
    row(4, 'example-owner/new-repo', { login: 'OtherUser', type: 'User' }),
    row(5, 'unscoped-org/example-repo', USER), row(6, 'example-owner/new-repo', bot, true),
    row(7, 'example-owner/excluded', bot),
  ];
  const client = createGithubClient({ mode: 'gh' }, { env: {}, run: (_binary, args) => {
    const endpoint = args[1];
    if (!endpoint.startsWith('search/')) {
      const rows = endpoint.startsWith(`repos/${REPO}/`) ? [found[1]] : [found[2], found[4]];
      return { status: 0, stdout: `${JSON.stringify(rows)}\n` };
    }
    const query = new URLSearchParams(endpoint.split('?')[1]).get('q');
    queries.push(query);
    assert.deepEqual(args.slice(6), ['--paginate', '--slurp']);
    if (query === 'is:pr is:open user:example-missing') return ok([{ incomplete_results: false, total_count: 1, items: [] }]);
    if (query === 'is:pr is:open user:example-error') return { status: 1, stderr: '(HTTP 429)' };
    return ok([found.slice(0, 3), found.slice(3)].map((items) => ({
      incomplete_results: false, total_count: found.length, items,
    })));
  } });
  client.getPull = async (_repo, number) => pull(number, { author: found[number - 1].user });
  client.listBranchRules = async () => [];
  const result = await runSteward({ command: 'scan', client, profile: {
    authors: ['ExampleUser'], repos: [REPO, 'unscoped-org/example-repo'],
    excludeRepos: ['example-owner/excluded'], owners: ['example-owner', 'example-missing', 'example-error'],
    botScopes: ['Example-Owner/*', 'EXAMPLE-ORG/EXAMPLE-REPO'], policies: {},
  } });
  assert.deepEqual(queries, ['is:pr is:open user:example-owner', 'is:pr is:open user:example-missing', 'is:pr is:open user:example-error']);
  assert.deepEqual(result.discoveryErrors, [
    { scope: 'owner:example-missing', reason: 'searchOpenPullsByOwner: incomplete search' },
    { scope: 'owner:example-error', reason: 'searchOpenPullsByOwner: GitHub request failed (HTTP 429)' },
  ]);
  assert.deepEqual(result.prs.sort((left, right) => left.number - right.number)
    .map(({ number, source, reasons }) => [number, source, reasons.map(({ code }) => code)]), [
    [1, 'search', []], [2, 'explicit', []], [3, 'explicit', ['author_not_listed']],
    [4, 'search', ['author_not_listed']], [5, 'explicit', []],
    [6, 'search', ['draft']], [7, 'search', ['excluded_repo']],
  ]);
});

test('503 SC10: dependency state is a REST GET and base checks are a branch-tip GraphQL query', async () => {
  const tip = { oid: 'a'.repeat(40), statusCheckRollup: null };
  const client = createGithubClient({ mode: 'gh' }, {
    env: {},
    run: (binary, args, options) => {
      assert.equal(binary, 'gh');
      if (args[1] !== 'graphql') {
        assert.equal(args[1], `repos/${REPO}/pulls/12`);
        assert.equal(args[5], 'GET');
        return ok({ state: 'open' });
      }
      const { query, variables } = JSON.parse(options.input);
      assert.match(query, /^query\(/);
      assert.match(query, /ref\(qualifiedName:\$ref\)/);
      assert.deepEqual(variables, { owner: 'example-org', repo: 'example-repo', ref: 'refs/heads/main' });
      return ok({ data: { repository: { ref: { target: tip } } } });
    },
  });
  assert.equal(await client.getPullState(REPO, 12), 'open');
  assert.deepEqual(await client.getBaseChecks(REPO, 'main'), tip);
});

test('installation auth signs a short-lived JWT and reuses its token without changing local login', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-app-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyFile = path.join(directory, 'app.pem');
  fs.writeFileSync(privateKeyFile, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  const env = { GH_TOKEN: 'local-fixture' };
  const client = createGithubClient({ mode: 'app', appId: 1, installationId: 2, privateKeyFile }, {
    env,
    fetchFn: async (url, options) => {
      assert.equal(url, 'https://api.github.com/app/installations/2/access_tokens');
      assert.equal(options.method, 'POST');
      const [header, claims, signature] = options.headers.Authorization.slice(7).split('.');
      assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'RS256', typ: 'JWT' });
      const payload = JSON.parse(Buffer.from(claims, 'base64url'));
      assert.equal(payload.iss, 1);
      assert.ok(payload.exp - payload.iat < 600);
      assert.equal(verify('RSA-SHA256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url')), true);
      return { ok: true, json: async () => ({ token: 'installation-fixture', expires_at: new Date(Date.now() + 3_600_000).toISOString() }) };
    },
    run: (binary, args, options) => {
      assert.equal(options.env.GH_TOKEN, 'installation-fixture');
      return ok([[]]);
    },
  });
  await client.listOpenPulls(REPO);
  await client.listBranchRules(REPO, 'main');
  assert.equal(env.GH_TOKEN, 'local-fixture');
  assert.deepEqual(client.calls, ['listOpenPulls', 'authenticateApp', 'listBranchRules']);
});
