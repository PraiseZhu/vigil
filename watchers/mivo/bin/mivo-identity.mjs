// GitHub identities for the Mivo watcher — read identity and write identity are kept strictly separate:
//   - Read identity: the `PraiseWatch` GitHub App (`READ_APP`), invoked through `gh-app --app PraiseWatch`
//     for non-identity read traffic (PR discovery, checks, reviews, comments, CI/actions reads).
//   - Write identity: the configured human account (`configuredLogin` / `configuredUserId`), invoked directly
//     through personal `gh` with no App `GH_TOKEN` (replies, handoff comments, commits, pushes, reruns).
//     Caller-identity reads (`viewer`, `mergeStateStatus`, `mergeable`, `/user`) also stay on the personal
//     identity so GitHub computes them for the human account.
// Precedence for human login/id: VIGIL_GH_LOGIN / VIGIL_GH_USER_ID > profile.json `ghLogin` / `ghUserId` > defaults.
// The profile file matters for the helper processes the watcher spawns (mivo-repair / mivo-handoff): they do not
// inherit the schedule command's environment, so an identity that only lives in the command would fall back here.
import fs from 'node:fs';
import path from 'node:path';
import { optionalConfigStrict } from './profile.mjs';

export const DEFAULT_LOGIN = 'PraiseZhu';
export const DEFAULT_USER_ID = 290989140;
export const BOT_LOGIN = 'praise-qa[bot]';
// The GitHub App whose bot account may submit the review flow's reviews next to the configured reviewer login.
export const REVIEWER_BOT_LOGIN = 'praisebuild[bot]';
// The GitHub App used for watcher read-only GitHub CLI traffic (via `gh-app --app PraiseWatch`).
export const READ_APP = 'PraiseWatch';

export function configuredLogin(env = process.env) {
  const value = String(env.VIGIL_GH_LOGIN ?? '').trim();
  if (value) return value;
  const fromProfile = optionalConfigStrict('ghLogin', { env, fallback: null });
  const login = typeof fromProfile === 'string' ? fromProfile.trim() : '';
  return login || DEFAULT_LOGIN;
}

export function configuredUserId(env = process.env) {
  const raw = String(env.VIGIL_GH_USER_ID ?? '').trim();
  if (raw) return Number(raw);
  const fromProfile = optionalConfigStrict('ghUserId', { env, fallback: null });
  if (fromProfile !== null && fromProfile !== undefined && String(fromProfile).trim() !== '') return Number(fromProfile);
  return configuredLogin(env).toLowerCase() === DEFAULT_LOGIN.toLowerCase() ? DEFAULT_USER_ID : null;
}

// Our own logins: the configured human account and the praise-qa GitHub App.
export function isOwnLogin(login, env = process.env) {
  if (typeof login !== 'string' || !login) return false;
  const l = login.toLowerCase();
  return l === configuredLogin(env).toLowerCase() || l === BOT_LOGIN;
}

// PR authors the watcher looks after: the configured account and the praise-qa GitHub App (vigil#360).
// GitHub spells the App differently per API: `gh pr list/view` says `app/praise-qa` (is_bot), GraphQL says
// `praise-qa` (__typename Bot), REST says `praise-qa[bot]`. A bare `praise-qa` without a Bot marker is a
// person of that name, not the App.
export const WATCHED_BOT_APP = BOT_LOGIN.slice(0, -'[bot]'.length);

function toAuthorKey(author) {
  const login = String((typeof author === 'string' ? author : author?.login) ?? '').trim().toLowerCase();
  if (!login) return null;
  if (login.startsWith('app/')) return `bot:${login.slice('app/'.length)}`;
  if (login.endsWith('[bot]')) return `bot:${login.slice(0, -'[bot]'.length)}`;
  const bot = typeof author === 'object' && (author.is_bot === true || author.type === 'Bot' || author.__typename === 'Bot');
  return `${bot ? 'bot' : 'user'}:${login}`;
}

export const isWatchedBotAuthor = (author) => toAuthorKey(author) === `bot:${WATCHED_BOT_APP}`;

export function isWatchedAuthor(author, env = process.env) {
  const key = toAuthorKey(author);
  return key !== null && (key === `user:${configuredLogin(env).toLowerCase()}` || key === `bot:${WATCHED_BOT_APP}`);
}

// Same GitHub account however each API spelled it.
export function isSameAuthor(a, b) {
  const key = toAuthorKey(a);
  return key !== null && key === toAuthorKey(b);
}

// A PR the watcher may act on: written by the account it runs as (`viewer`), or by the praise-qa App.
export const isViewerOrWatchedBot = (author, viewer) => isSameAuthor(author, viewer) || isWatchedBotAuthor(author);

const GH_APP_REL_SEGMENTS = ['.claude', 'skills', 'approve-exec', 'scripts', 'bin', 'gh-app'];
const PERSONAL_ENV_DROP = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_APP'];
const GH_VALUE_FLAGS = new Set(['--repo', '-R', '--hostname', '--header', '-H', '--preview']);
const API_VALUE_FLAGS = new Set([
  '-X', '--method', '-f', '-F', '--field', '--raw-field', '--input', '--hostname',
  '--header', '-H', '--preview', '-p', '--cache', '-q', '--jq', '-t', '--template',
]);
const API_BOOL_FLAGS = new Set(['--paginate', '--slurp', '--include', '--silent', '--verbose', '-i']);
const WRITE_BODY_FLAGS = new Set(['-f', '-F', '--field', '--raw-field', '--input']);
const IDENTITY_FIELD_FLAGS = new Set(['--json', '--jq', '-q', '--template']);
const fallbackLogged = new Set();
const appConfigCache = new Map();

export function _resetGhFallbackLogForTests() {
  fallbackLogged.clear();
  appConfigCache.clear();
}

export function isGhAppBin(bin) {
  if (typeof bin !== 'string' || !bin.trim()) return false;
  return /^gh-app(?:\.[^/\\]+)?$/i.test(path.basename(bin.trim()));
}

export function defaultGhAppPath(env = process.env) {
  const home = typeof env?.HOME === 'string' ? env.HOME.trim() : '';
  return home ? path.join(home, ...GH_APP_REL_SEGMENTS) : null;
}

function isExecutableFile(filePath) {
  if (typeof filePath !== 'string' || !filePath) return false;
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function personalGhEnv(env = process.env) {
  const next = { ...env };
  for (const key of PERSONAL_ENV_DROP) delete next[key];
  return next;
}

function extractCommandParts(args) {
  let i = 0;
  while (i < args.length && String(args[i]).startsWith('-')) {
    const arg = String(args[i]);
    i += 1;
    if (GH_VALUE_FLAGS.has(arg) && i < args.length) i += 1;
  }
  const command = String(args[i] ?? '');
  i += 1;
  while (i < args.length && String(args[i]).startsWith('-')) {
    const arg = String(args[i]);
    i += 1;
    if (GH_VALUE_FLAGS.has(arg) && i < args.length) i += 1;
  }
  return { command, sub: String(args[i] ?? '') };
}

function extractApiEndpoint(args) {
  const index = args.indexOf('api');
  if (index < 0) return '';
  for (let i = index + 1; i < args.length; i += 1) {
    const value = String(args[i]);
    if (/^-X[A-Za-z]+$/.test(value) || /^--method=/.test(value)) continue;
    if (API_VALUE_FLAGS.has(value)) { i += 1; continue; }
    if (API_BOOL_FLAGS.has(value)) continue;
    if (value.startsWith('-')) {
      if (value.includes('=')) continue;
      return null;
    }
    return value
      .replace(/^https?:\/\/(?:api\.)?github\.com\//i, '')
      .replace(/^\/+/, '')
      .replace(/\?.*$/, '')
      .replace(/\/+$/, '');
  }
  return '';
}

function extractApiMethod(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === '-X' || arg === '--method') return String(args[i + 1] ?? 'GET').toUpperCase();
    if (arg.startsWith('-X') && arg.length > 2) return arg.slice(2).toUpperCase();
    if (arg.startsWith('--method=')) return arg.slice('--method='.length).toUpperCase();
  }
  return 'GET';
}

function hasWriteBodyFlag(args) {
  return args.some((raw) => {
    const arg = String(raw);
    if (WRITE_BODY_FLAGS.has(arg)) return true;
    return /^(?:-f|-F|--field=|--raw-field=|--input=)/.test(arg);
  });
}

function extractGraphqlQuery(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === '--input' || arg.startsWith('--input=')) return null;
    if (/^(?:-f|-F|--field|--raw-field)=query=@/i.test(arg)) return null;
    if (/^(?:-f|-F|--field|--raw-field)$/i.test(arg) && /^query=@/i.test(String(args[i + 1] ?? ''))) return null;
  }
  const values = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (/^(?:-f|-F|--field|--raw-field)=query=/i.test(arg)) {
      values.push(arg.slice(arg.indexOf('=query=') + 7));
    } else if (/^(?:-f|-F|--field|--raw-field)$/i.test(arg) && /^query=/i.test(String(args[i + 1] ?? ''))) {
      values.push(String(args[i + 1]).slice(6));
    }
  }
  return values.join('\n');
}

function hasCallerField(args) {
  return args.some((raw, index) => {
    const text = String(raw);
    if (/(^|[\s:@=])@me(?:$|[\s,])/i.test(text)) return true;
    if (IDENTITY_FIELD_FLAGS.has(text)) return /\bviewer[A-Za-z0-9_]*/i.test(String(args[index + 1] ?? ''));
    const eq = text.match(/^(--json|--jq|-q|--template)=(.*)$/i);
    return Boolean(eq && /\bviewer[A-Za-z0-9_]*/i.test(eq[2]));
  });
}

function extractRepoFromArgs(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === '--repo' || arg === '-R') return String(args[i + 1] ?? '').trim();
    if (arg.startsWith('--repo=')) return arg.slice('--repo='.length).trim();
    const rest = arg.match(/^(?:https?:\/\/(?:api\.)?github\.com\/)?\/?repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/|$|\?)/i);
    if (rest) return rest[1];
  }
  return '';
}

// Classify a `gh` command into:
//   - 'app-read': non-identity read traffic routed through `gh-app --app PraiseWatch`.
//   - 'identity-read': caller-dependent read (`viewer`, `mergeStateStatus`, `mergeable`, `/user`),
//     routed as personal (never `--app PraiseWatch`, which gh-route rejects for identity actions).
//   - 'write': any mutation/comment/reply/rerun/ready/unknown command; always runs directly on
//     personal `gh` with no App `GH_TOKEN` so author identity stays the human user.
export function classifyGhCall(args) {
  if (!Array.isArray(args) || args.length === 0) return 'write';
  const { command, sub } = extractCommandParts(args);
  if (command === 'api') {
    const endpoint = extractApiEndpoint(args);
    if (!endpoint) return 'write';
    const method = extractApiMethod(args);
    const first = endpoint.split('/')[0].toLowerCase();
    if (endpoint === 'graphql') {
      const query = extractGraphqlQuery(args);
      if (query === null || !query.trim()) return 'write';
      if (method !== 'GET' && method !== 'POST') return 'write';
      if (/\bmutation\b/i.test(query)) return 'write';
      if (/\b(?:projectV2|mergeStateStatus|mergeable|viewer)\b/i.test(query)) return 'identity-read';
      return 'app-read';
    }
    if (method !== 'GET' || hasWriteBodyFlag(args)) return 'write';
    if (['user', 'notifications', 'issues', 'gists', 'search', 'feeds'].includes(first)
      || endpoint.toLowerCase().includes('projectv2')) {
      return 'identity-read';
    }
    return 'app-read';
  }
  if (command === 'pr') {
    if (!['list', 'view', 'checks', 'diff'].includes(sub)) return 'write';
    if (hasCallerField(args)) return 'identity-read';
    if (sub === 'view' && args.some((arg) => /\b(?:mergeStateStatus|mergeable|viewer)\b/i.test(String(arg)))) {
      return 'identity-read';
    }
    return 'app-read';
  }
  if (command === 'issue') {
    if (!['list', 'view'].includes(sub)) return 'write';
    return hasCallerField(args) ? 'identity-read' : 'app-read';
  }
  if (command === 'run') {
    return ['list', 'view', 'watch', 'download'].includes(sub) ? 'app-read' : 'write';
  }
  if (command === 'workflow') {
    return ['list', 'view'].includes(sub) ? 'app-read' : 'write';
  }
  if (command === 'repo') {
    return sub === 'view' ? 'app-read' : 'write';
  }
  return 'write';
}

function appSupportsRepo(ghAppPath, repo) {
  if (typeof repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return true;
  let configPath;
  try {
    configPath = path.resolve(path.dirname(fs.realpathSync(ghAppPath)), '../../config/github-apps.json');
  } catch {
    return true;
  }
  let config = appConfigCache.get(configPath);
  if (config === undefined) {
    try {
      config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : null;
    } catch {
      config = null;
    }
    appConfigCache.set(configPath, config);
  }
  const repositories = config?.apps?.[READ_APP]?.repositories;
  if (!repositories || typeof repositories !== 'object') return true;
  const owner = repo.split('/')[0].toLowerCase();
  const ownerKey = Object.keys(repositories).find((key) => key.toLowerCase() === owner);
  if (!ownerKey) return false;
  if (repositories[ownerKey] === '*') return true;
  if (Array.isArray(repositories[ownerKey])) {
    return repositories[ownerKey].some((item) => String(item).toLowerCase() === repo.toLowerCase());
  }
  return false;
}

function defaultFallbackLog(line) {
  process.stderr.write(`${line}\n`);
}

function isRecoverablePrChecksError(args, error) {
  if (!Array.isArray(args) || args[0] !== 'pr' || args[1] !== 'checks') return false;
  const status = typeof error?.status === 'number' ? error.status : (typeof error?.code === 'number' ? error.code : null);
  if (![1, 8].includes(status)) return false;
  const output = String(error?.stdout ?? '');
  if (!output.trim() && status === 1 && /no (?:required (?:status )?)?checks reported/i.test(`${output}\n${error?.stderr ?? ''}`)) {
    return true;
  }
  try {
    return Array.isArray(JSON.parse(output));
  } catch {
    return false;
  }
}

export function shouldFallbackFromGhApp(args, error) {
  if (!error) return false;
  return !isRecoverablePrChecksError(args, error);
}

export function formatGhAppErrorReason(error) {
  if (!error) return '';
  if (error.code === 'ETIMEDOUT' || error.killed || error.signal) return '超时';
  if (typeof error.code === 'string' && error.code) return error.code;
  const status = typeof error.status === 'number' ? error.status : (typeof error.code === 'number' ? error.code : null);
  if (status !== null) return `exit ${status}`;
  return String(error.message ?? '').split(/\r?\n/)[0].slice(0, 80);
}

export function logGhAppFallbackOnce(ghAppPath, fallbackBinary = 'gh', log = defaultFallbackLog, reason = '') {
  const key = `${ghAppPath ?? ''}->${fallbackBinary}`;
  if (fallbackLogged.has(key)) return false;
  fallbackLogged.add(key);
  const detail = reason ? `：${reason}` : '';
  log(`[mivo-identity] gh-app 不可用（${ghAppPath}${detail}），退回直接调用 ${fallbackBinary}`);
  return true;
}

// Resolve binary, argv and environment for one `gh` invocation while enforcing read/write identity separation.
export function resolveGhCommand(args, { env = process.env, repo = null, log = defaultFallbackLog } = {}) {
  const kind = classifyGhCall(args);
  const ghBinEnv = String(env?.GH_BIN ?? '').trim();
  const ghAppEnv = String(env?.GH_APP_BIN ?? '').trim();
  const personalBin = String(env?.GH_PERSONAL_BIN ?? '').trim()
    || (ghBinEnv && !isGhAppBin(ghBinEnv) ? ghBinEnv : 'gh');
  const writeEnv = personalGhEnv(env);

  if (kind === 'write') {
    return {
      binary: personalBin, args, env: writeEnv, kind, usedGhApp: false,
      fallbackBinary: personalBin, fallbackEnv: writeEnv, app: null,
    };
  }

  // Respect an explicit non-`gh-app` GH_BIN (e.g. direct `gh` or a test's fake `gh`) unless GH_APP_BIN is set.
  if (ghBinEnv && !isGhAppBin(ghBinEnv) && !ghAppEnv) {
    return {
      binary: ghBinEnv, args, env: { ...env }, kind, usedGhApp: false,
      fallbackBinary: ghBinEnv, fallbackEnv: { ...env }, app: null,
    };
  }

  const candidate = ghAppEnv || (isGhAppBin(ghBinEnv) ? ghBinEnv : defaultGhAppPath(env));
  if (!candidate) {
    return {
      binary: personalBin, args, env: writeEnv, kind, usedGhApp: false,
      fallbackBinary: personalBin, fallbackEnv: writeEnv, app: null,
    };
  }

  if (!isExecutableFile(candidate)) {
    logGhAppFallbackOnce(candidate, personalBin, log);
    return {
      binary: personalBin, args, env: writeEnv, kind, usedGhApp: false,
      fallbackBinary: personalBin, fallbackEnv: writeEnv, app: null, fallbackFrom: candidate,
    };
  }

  const effectiveRepo = extractRepoFromArgs(args) || repo || String(env?.GH_REPO ?? '').trim()
    || String(env?.MIVO_WATCHER_TARGET_REPO ?? '').trim();
  const routedEnv = {
    ...env,
    ...(effectiveRepo && !env?.GH_REPO ? { GH_REPO: effectiveRepo } : {}),
  };

  if (kind === 'app-read') {
    if (!appSupportsRepo(candidate, effectiveRepo)) {
      return {
        binary: personalBin, args, env: writeEnv, kind, usedGhApp: false,
        fallbackBinary: personalBin, fallbackEnv: writeEnv, app: null,
      };
    }
    return {
      binary: candidate, args: ['--app', READ_APP, ...args], env: routedEnv, kind, usedGhApp: true,
      fallbackBinary: personalBin, fallbackEnv: writeEnv, app: READ_APP,
    };
  }

  // `identity-read`: pass `--app personal` to `gh-app` so gh-route unconditionally forces personalGhEnv
  // and logs `personal` without ever minting an App token (even for full api.github.com URLs or fields
  // gh-route's own classifier would otherwise route to an App).
  const personalRoutedEnv = {
    ...writeEnv,
    ...(effectiveRepo && !env?.GH_REPO ? { GH_REPO: effectiveRepo } : {}),
  };
  return {
    binary: candidate, args: ['--app', 'personal', ...args], env: personalRoutedEnv, kind, usedGhApp: true,
    fallbackBinary: personalBin, fallbackEnv: writeEnv, app: 'personal',
  };
}
