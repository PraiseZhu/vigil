import { spawnSync } from 'node:child_process';
import { sign } from 'node:crypto';
import fs from 'node:fs';
import { appForRepo, REPO } from './profile.mjs';

const HOST = 'github.com';
const URL_ROOT = 'https://api.github.com';
const TIMEOUT = 30_000;
const PULL_QUERY = `query($owner:String!, $repo:String!, $number:Int!) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      number state isDraft body author { login __typename }
      headRefOid headRefName isCrossRepository baseRefName baseRefOid mergeable mergeStateStatus reviewDecision
      autoMergeRequest { enabledAt } isInMergeQueue
      baseRef { refUpdateRule { requiredStatusCheckContexts requiresConversationResolution } }
      commits(last:1) { nodes { commit { oid statusCheckRollup {
        contexts(first:100) { totalCount pageInfo { hasNextPage } nodes {
          __typename
          ... on CheckRun {
            databaseId name status conclusion startedAt detailsUrl title summary text isRequired(pullRequestNumber:$number)
            checkSuite { createdAt app { databaseId slug } }
            annotations(first:50) { totalCount pageInfo { hasNextPage } nodes { annotationLevel message } }
          }
          ... on StatusContext { context state createdAt description targetUrl isRequired(pullRequestNumber:$number) }
        } }
      } } } }
      reviewThreads(first:100) { totalCount pageInfo { hasNextPage } nodes {
        id isResolved isOutdated path line
        comments(first:100) { totalCount pageInfo { hasNextPage } nodes {
          id databaseId body createdAt author { login __typename }
        } }
      } }
    }
  }
}`;
const BRANCH_CHECKS_QUERY = `query($owner:String!, $repo:String!, $ref:String!) {
  repository(owner:$owner, name:$repo) {
    ref(qualifiedName:$ref) { target { ... on Commit { oid statusCheckRollup {
      contexts(first:100) { totalCount pageInfo { hasNextPage } nodes {
        __typename
        ... on CheckRun { databaseId name status conclusion startedAt checkSuite { app { databaseId } } }
        ... on StatusContext { context state createdAt }
      } }
    } } } }
  }
}`;
const COMMIT_CHECKS_QUERY = `query($owner:String!, $repo:String!, $sha:GitObjectID!) {
  repository(owner:$owner, name:$repo) {
    object(oid:$sha) { ... on Commit { oid statusCheckRollup {
      contexts(first:100) { totalCount pageInfo { hasNextPage } nodes {
        __typename
        ... on CheckRun {
          name status conclusion title summary text checkSuite { app { databaseId } }
          annotations(first:50) { totalCount pageInfo { hasNextPage } nodes { annotationLevel message } }
        }
        ... on StatusContext { context state description }
      } }
    } } }
  }
}`;

function completeNodes(connection) {
  return Array.isArray(connection?.nodes) && connection.pageInfo?.hasNextPage === false &&
    connection.totalCount === connection.nodes.length && connection.nodes.every(Boolean) ? connection.nodes : null;
}

const RUNNING_CHECK = new Set(['EXPECTED', 'IN_PROGRESS', 'PENDING', 'QUEUED', 'REQUESTED', 'WAITING']);
const FAILED_CHECK = new Set(['ACTION_REQUIRED', 'CANCELLED', 'ERROR', 'FAILURE', 'STALE', 'STARTUP_FAILURE', 'TIMED_OUT']);

// Historical required checks are selected by name from the result file, without today's branch rules.
function historicalCheck(check, policy) {
  const run = check.__typename === 'CheckRun';
  const name = run ? check.name : check.context;
  const conclusion = run ? (check.status === 'COMPLETED' ? check.conclusion : check.status) : check.state;
  const result = RUNNING_CHECK.has(conclusion) ? 'running'
    : FAILED_CHECK.has(conclusion) ? 'failed'
      : conclusion === 'SKIPPED' ? 'skipped'
        : ['SUCCESS', 'NEUTRAL'].includes(conclusion) ? 'passed' : 'unknown';
  const normalized = { name, appId: check.checkSuite?.app?.databaseId ?? null, result, infra: false };
  if (result === 'failed') {
    const annotations = run ? completeNodes(check.annotations) : [];
    if (!annotations) return { ...normalized, infra: null };
    const failures = annotations.filter(({ annotationLevel }) => annotationLevel === 'FAILURE')
      .map(({ message }) => String(message ?? ''));
    const matches = (value) => (policy.infraPatterns ?? []).some((pattern) => pattern.test(value));
    normalized.infra = policy.infraRequiresAllAnnotations && failures.length
      ? failures.every(matches)
      : matches([check.title, check.summary, check.text, check.description, ...failures].filter(Boolean).join('\n'));
  }
  return normalized;
}

function repoPath(repo) {
  if (typeof repo !== 'string' || !REPO.test(repo)) throw new Error('invalid GitHub repo');
  return `repos/${repo}`;
}

function positive(value) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('invalid GitHub numeric id');
  return value;
}

function asPages(pages, method) {
  if (!Array.isArray(pages) || pages.length === 0 || !pages.every(Array.isArray)) {
    throw new Error(`${method}: invalid or incomplete pages`);
  }
  return pages.flat();
}

function pullRow(data, repo) {
  return { repo, number: data.number, state: data.state, draft: data.draft, author: data.user };
}

function parseJsonDocuments(text) {
  try {
    return JSON.parse(text);
  } catch {
    const documents = [];
    let offset = 0;
    while (offset < text.length) {
      while (/\s/.test(text[offset] ?? '')) offset += 1;
      if (offset >= text.length) break;
      const start = offset;
      let depth = 0;
      let quoted = false;
      let escaped = false;
      for (; offset < text.length; offset += 1) {
        const character = text[offset];
        if (quoted) {
          if (escaped) escaped = false;
          else if (character === '\\') escaped = true;
          else if (character === '"') quoted = false;
          continue;
        }
        if (character === '"') {
          quoted = true;
          continue;
        }
        if (character === '{' || character === '[') depth += 1;
        else if (character === '}' || character === ']') {
          depth -= 1;
          if (depth === 0) {
            offset += 1;
            break;
          }
        }
      }
      if (depth !== 0 || quoted) throw new Error('incomplete JSON document');
      try {
        documents.push(JSON.parse(text.slice(start, offset)));
      } catch {
        throw new Error('invalid JSON document');
      }
    }
    if (!documents.length) throw new Error('empty JSON response');
    return documents;
  }
}

function jwt(config) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 30, exp: now + 540, iss: config.appId })}`;
  const signature = sign('RSA-SHA256', Buffer.from(unsigned), fs.readFileSync(config.privateKeyFile));
  return `${unsigned}.${signature.toString('base64url')}`;
}

export function createGithubClient(config, { env = process.env, run = spawnSync, fetchFn = fetch } = {}) {
  const calls = [];
  const tokens = new Map();

  async function appToken(app) {
    const installation = tokens.get(app);
    if (installation && Date.parse(installation.expires_at) > Date.now() + 60_000) return installation.token;
    calls.push('authenticateApp');
    try {
      const response = await fetchFn(`${URL_ROOT}/app/installations/${app.installationId}/access_tokens`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt(app)}`, Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(TIMEOUT),
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const current = await response.json();
      if (typeof current.token !== 'string' || !current.token
        || !(Date.parse(current.expires_at) > Date.now())) throw new Error('invalid installation response');
      tokens.set(app, current);
      return current.token;
    } catch (error) {
      const status = /^HTTP \d{3}$/.test(error.message) ? ` (${error.message})` : '';
      throw new Error(`authenticateApp: installation authentication failed${status}`);
    }
  }

  async function api(method, endpoint, {
    repo, paginate = false, jq, body, verb = 'GET', appOnly = false, requireApp = false,
  } = {}) {
    calls.push(method);
    const childEnv = { ...env, GH_PROMPT_DISABLED: '1' };
    const app = appForRepo(config, repo);
    if (!app && (requireApp || (appOnly && config.mode === 'by-owner'))) {
      throw new Error(`${method}: repository has no GitHub App installation`);
    }
    if (app) childEnv.GH_TOKEN = await appToken(app);
    const args = ['api', endpoint, '--hostname', HOST, '--method', verb];
    if (paginate) args.push('--paginate');
    if (paginate && !jq) args.push('--slurp');
    if (jq) args.push('--jq', jq);
    if (body) args.push('--input', '-');
    const result = run('gh', args, {
      env: childEnv,
      input: body && JSON.stringify(body),
      encoding: 'utf8',
      timeout: TIMEOUT,
      maxBuffer: 24 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.error || result.status !== 0) {
      const status = /\(HTTP (\d{3})\)/.exec(result.stderr ?? '')?.[1];
      const error = new Error(`${method}: GitHub request failed${status ? ` (HTTP ${status})` : result.error?.code ? ` (${result.error.code})` : ''}`);
      if (status === '422' && /expected head sha/i.test(`${result.stderr ?? ''}\n${result.stdout ?? ''}`)) error.code = 'HEAD_CHANGED';
      throw error;
    }
    if (!result.stdout?.trim() && ['POST', 'PATCH', 'PUT'].includes(verb) && endpoint !== 'graphql') return null;
    let data;
    try { data = parseJsonDocuments(result.stdout); }
    catch { throw new Error(`${method}: invalid GitHub response`); }
    if (endpoint === 'graphql' && (data?.errors?.length || !data?.data)) {
      throw new Error(`${method}: GitHub GraphQL response incomplete`);
    }
    return endpoint === 'graphql' ? data.data : data;
  }

  async function pages(method, repo, endpoint, options = {}) {
    const response = await api(method, endpoint, { repo, paginate: true, ...options });
    const pages = options.jq && (!response.length || !response.every(Array.isArray))
      ? [response]
      : response;
    return asPages(pages, method);
  }

  async function commitParents(method, repo, sha) {
    if (!/^[a-f0-9]{40}$/i.test(sha)) throw new Error(`${method}: invalid commit SHA`);
    const data = await api(method, `${repoPath(repo)}/commits/${sha}`, { repo });
    if (!Array.isArray(data?.parents) || !data.parents.every((parent) => /^[a-f0-9]{40}$/i.test(parent?.sha))) {
      throw new Error(`${method}: commit parents unavailable`);
    }
    return data.parents;
  }

  async function searchPulls(method, qualifier) {
    const query = encodeURIComponent(`is:pr is:open ${qualifier}`);
    const pages = await api(method, `search/issues?q=${query}&per_page=100`, { paginate: true });
    if (!Array.isArray(pages) || !pages.length || pages.some((page) => page?.incomplete_results !== false
      || !Number.isSafeInteger(page.total_count) || page.total_count !== pages[0].total_count || !Array.isArray(page.items))) {
      throw new Error(`${method}: incomplete search`);
    }
    const items = pages.flatMap((page) => page.items);
    if (items.length !== pages[0].total_count || new Set(items.map((item) => item.id)).size !== items.length) {
      throw new Error(`${method}: incomplete search`);
    }
    return items.map((item) => pullRow(item, new URL(item.repository_url).pathname.replace(/^\/repos\//, '')));
  }

  return {
    calls,
    async viewer() {
      return (await api('viewer', 'graphql', { verb: 'POST', body: { query: 'query { viewer { login } }' } })).viewer;
    },
    async listOpenPulls(repo) {
      const rows = await pages('listOpenPulls', repo, `${repoPath(repo)}/pulls?state=open&per_page=100`, {
        jq: '[.[] | {number, state, draft, user: {login, type}}]',
      });
      return rows.map((row) => pullRow(row, repo));
    },
    searchOpenPulls(author) {
      return searchPulls('searchOpenPulls', `author:${author}`);
    },
    searchOpenPullsByOwner(owner) {
      return searchPulls('searchOpenPullsByOwner', `user:${owner}`);
    },
    async getPull(repo, number) {
      const [, owner, name] = repoPath(repo).split('/');
      const data = await api('getPull', 'graphql', {
        repo, verb: 'POST', body: { query: PULL_QUERY, variables: { owner, repo: name, number: positive(number) } },
      });
      return data.repository?.pullRequest;
    },
    async getPullState(repo, number) {
      const data = await api('getPullState', `${repoPath(repo)}/pulls/${positive(number)}`, { repo });
      return data?.state;
    },
    getReviewPull(repo, number) {
      return api('getReviewPull', `${repoPath(repo)}/pulls/${positive(number)}`, { repo, requireApp: true });
    },
    async listPullFiles(repo, number) {
      const method = 'listPullFiles';
      return asPages(await api(method, `${repoPath(repo)}/pulls/${positive(number)}/files?per_page=100`,
        { repo, paginate: true, requireApp: true }), method);
    },
    async listLabelEvents(repo, number) {
      const method = 'listLabelEvents';
      const events = asPages(await api(method, `${repoPath(repo)}/issues/${positive(number)}/events?per_page=100`,
        { repo, paginate: true, requireApp: true }), method);
      return events.filter((event) => ['labeled', 'unlabeled'].includes(event.event));
    },
    async listLocalReviewChecks(repo, head) {
      if (!/^[a-f0-9]{40}$/i.test(head)) throw new Error('listLocalReviewChecks: invalid head SHA');
      const pages = await api('listLocalReviewChecks',
        `${repoPath(repo)}/commits/${head}/check-runs?check_name=local-review&filter=all&per_page=100`,
        { repo, paginate: true, requireApp: true });
      if (!Array.isArray(pages) || !pages.length || pages.some((page) => !Array.isArray(page?.check_runs))) {
        throw new Error('listLocalReviewChecks: invalid or incomplete pages');
      }
      return pages.flatMap((page) => page.check_runs);
    },
    createLocalReviewCheck(repo, body) {
      return api('createLocalReviewCheck', `${repoPath(repo)}/check-runs`,
        { repo, verb: 'POST', body, requireApp: true });
    },
    updateLocalReviewCheck(repo, id, body) {
      return api('updateLocalReviewCheck', `${repoPath(repo)}/check-runs/${positive(id)}`,
        { repo, verb: 'PATCH', body, requireApp: true });
    },
    async getBaseChecks(repo, branch) {
      const [, owner, name] = repoPath(repo).split('/');
      const data = await api('getBaseChecks', 'graphql', { repo, verb: 'POST', body: {
        query: BRANCH_CHECKS_QUERY, variables: { owner, repo: name, ref: `refs/heads/${branch}` },
      } });
      return data.repository?.ref?.target;
    },
    async getCommitChecks(repo, sha, policy = {}) {
      if (!/^[a-f0-9]{40}$/i.test(sha)) throw new Error('getCommitChecks: invalid commit SHA');
      const [, owner, name] = repoPath(repo).split('/');
      const data = await api('getCommitChecks', 'graphql', { repo, verb: 'POST', body: {
        query: COMMIT_CHECKS_QUERY, variables: { owner, repo: name, sha },
      } });
      const commit = data.repository?.object;
      if (commit === null) return [];
      if (commit?.oid !== sha.toLowerCase()) throw new Error('getCommitChecks: commit unavailable');
      if (commit.statusCheckRollup === null) return [];
      const contexts = completeNodes(commit.statusCheckRollup?.contexts);
      if (!contexts) throw new Error('getCommitChecks: missing or truncated GitHub data');
      return contexts.map((check) => historicalCheck(check, policy));
    },
    listBranchRules(repo, branch) {
      return pages('listBranchRules', repo, `${repoPath(repo)}/rules/branches/${encodeURIComponent(branch)}?per_page=100`);
    },
    listAlerts(repo, number) {
      return pages('listAlerts', repo, `${repoPath(repo)}/code-scanning/alerts?pr=${positive(number)}&state=open&per_page=100`);
    },
    listAlertInstances(repo, number, alert) {
      return pages('listAlertInstances', repo, `${repoPath(repo)}/code-scanning/alerts/${positive(alert)}/instances?pr=${positive(number)}&per_page=100`);
    },
    alertCommitParents(repo, sha) {
      return commitParents('alertCommitParents', repo, sha);
    },
    getCommitParents(repo, sha) {
      return commitParents('getCommitParents', repo, sha);
    },
    replyToThread(repo, number, commentId, body) {
      return api('replyToThread', `${repoPath(repo)}/pulls/${positive(number)}/comments/${positive(commentId)}/replies`,
        { repo, verb: 'POST', body: { body } });
    },
    async resolveThread(threadId, repo) {
      if (repo !== undefined) repoPath(repo);
      const data = await api('resolveThread', 'graphql', { repo, appOnly: true, verb: 'POST', body: {
        query: 'mutation($id:ID!) { resolveReviewThread(input:{threadId:$id}) { thread { id isResolved } } }',
        variables: { id: threadId },
      } });
      if (data.resolveReviewThread?.thread?.isResolved !== true) throw new Error('resolveThread: resolution unconfirmed');
      return data.resolveReviewThread.thread;
    },
    async compareBase(repo, base, head) {
      if (![base, head].every((sha) => /^[a-f0-9]{40}$/i.test(sha))) throw new Error('compareBase: invalid commit SHA');
      const data = await api('compareBase', `${repoPath(repo)}/compare/${base}...${head}?per_page=1`, { repo });
      const behindBy = data?.behind_by;
      const mergeBaseAt = data?.merge_base_commit?.commit?.committer?.date;
      if (!Number.isSafeInteger(behindBy) || behindBy < 0 || typeof mergeBaseAt !== 'string'
        || !Number.isFinite(Date.parse(mergeBaseAt))) throw new Error('compareBase: behind count or merge base date unknown');
      return { behindBy, mergeBaseAt };
    },
    updateBranch(repo, number, expectedHeadSha) {
      if (!/^[a-f0-9]{40}$/i.test(expectedHeadSha)) throw new Error('updateBranch: invalid expected head SHA');
      return api('updateBranch', `${repoPath(repo)}/pulls/${positive(number)}/update-branch`,
        { repo, appOnly: true, verb: 'PUT', body: { expected_head_sha: expectedHeadSha } });
    },
    rerunJob(repo, jobId) {
      return api('rerunJob', `${repoPath(repo)}/actions/jobs/${positive(jobId)}/rerun`, { repo, appOnly: true, verb: 'POST' });
    },
  };
}
