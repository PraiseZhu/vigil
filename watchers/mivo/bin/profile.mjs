#!/usr/bin/env node
// 配置解析：环境变量 > <watcher home>/config/profile.json。
// 不提供任何个人默认值；缺失必需项时在使用处直接报错（fail-closed）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME_ENV = 'MIVO_WATCHER_HOME';

/** watcher 的 home 目录：显式 env > 以 bin/ 的上一级为默认 */
export function watcherHome(env = process.env) {
  const explicit = env[HOME_ENV];
  if (explicit) return explicit;
  return path.resolve(HERE, '..');
}

export function profilePath(env = process.env) {
  return path.join(watcherHome(env), 'config', 'profile.json');
}

let cache = null;
let cacheKey = null;

function readProfileFile(home) {
  const file = path.join(home, 'config', 'profile.json');
  if (!fs.existsSync(file)) return {};
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`无法读取配置文件 ${file}：${error.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`配置文件 ${file} 不是合法 JSON：${error.message}`);
  }
}

/** 读取 profile.json（带进程内缓存，key 为 home 路径，便于测试里切换 env 后拿到新值） */
export function loadProfile(env = process.env) {
  const home = watcherHome(env);
  if (cache && cacheKey === home) return cache;
  cache = readProfileFile(home);
  cacheKey = home;
  return cache;
}

/** 仅供测试使用：清空 profile 缓存 */
export function _resetProfileCacheForTests() {
  cache = null;
  cacheKey = null;
}

/**
 * 必需配置项：env var（如提供）优先，其次 profile.json 的同名字段，否则抛出可读错误。
 * @param {string} key profile.json 里的字段名
 * @param {{envVar?: string, env?: object, hint?: string}} opts
 */
export function requireConfig(key, { envVar, env = process.env, hint = '' } = {}) {
  if (envVar && env[envVar]) return env[envVar];
  const profile = loadProfile(env);
  if (profile && profile[key] !== undefined && profile[key] !== '') return profile[key];
  const envPart = envVar ? `环境变量 ${envVar}` : '';
  const filePart = `${profilePath(env)} 的 "${key}" 字段`;
  const where = envPart ? `${envPart} 或 ${filePart}` : filePart;
  throw new Error(`缺少必需配置「${key}」：请设置 ${where}。${hint}`.trim());
}

/** 可选配置项：取不到时返回 fallback（可以是 undefined） */
export function optionalConfig(key, { envVar, env = process.env, fallback } = {}) {
  if (envVar && env[envVar]) return env[envVar];
  const profile = loadProfile(env);
  if (profile && profile[key] !== undefined && profile[key] !== '') return profile[key];
  return fallback;
}

/**
 * 严格可选配置：仅当 env 与 profile 中该键都「缺失」时才用 fallback。
 * 显式空串、null、布尔、数组、对象一律原样返回给调用方校验，不会被静默回退吞掉。
 */
export function optionalConfigStrict(key, { envVar, env = process.env, fallback } = {}) {
  if (envVar && env[envVar] !== undefined) return env[envVar];
  const profile = loadProfile(env);
  if (profile && Object.hasOwn(profile, key)) return profile[key];
  return fallback;
}

/**
 * 推送前自审试点的开关（默认关）。只接受布尔值或 true/false/1/0 字符串；其它值报错并写明字段名，
 * 不把写错的值悄悄当成关。
 */
export function preflightSelfReviewEnabled(env = process.env) {
  const value = optionalConfigStrict('preflightSelfReview', { envVar: 'MIVO_PREFLIGHT_SELF_REVIEW', env, fallback: false });
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  throw new Error(`配置「preflightSelfReview」（环境变量 MIVO_PREFLIGHT_SELF_REVIEW）必须是 true 或 false，实际是 ${JSON.stringify(value)}`);
}

const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.ya?ml$/i;

function requireTrimmedString(key, { envVar, env, hint = '' }) {
  const raw = requireConfig(key, { envVar, env, hint });
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`配置「${key}」（环境变量 ${envVar}）必须是非空字符串，实际是 ${JSON.stringify(raw)}`);
  }
  return raw.trim();
}

function validateWorkflowFile(key, envVar, raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`配置「${key}」（环境变量 ${envVar}）必须是非空工作流文件名，实际是 ${JSON.stringify(raw)}`);
  }
  const value = raw.trim();
  if (value.includes('..') || !WORKFLOW_FILE_RE.test(value)) {
    throw new Error(`配置「${key}」（环境变量 ${envVar}）必须是合法工作流文件名（如 checks.yml），实际是 ${JSON.stringify(raw)}`);
  }
  return value;
}

/**
 * Mivo main 变红兜底巡检配置（fail-closed）：
 * - 必填：BUILD 会话地址（mainRedBuildSession）、巡检仓库名（mainRedRepo）、nightly 工作流文件名（mainRedNightlyWorkflow）
 * - 可选：主检查工作流文件名（mainRedChecksWorkflow，默认 checks.yml）、巡检分支（mainRedBranch，默认 main）
 */
export function mainRedConfig(env = process.env) {
  const buildSession = requireTrimmedString('mainRedBuildSession', {
    envVar: 'MIVO_MAIN_RED_BUILD_SESSION',
    env,
    hint: '填入 BUILD 主会话地址（例如 <device_id>::<session_id> 或 <session_id>）。',
  });
  const repo = requireTrimmedString('mainRedRepo', {
    envVar: 'MIVO_MAIN_RED_REPO',
    env,
    hint: '填入要巡检的仓库名（格式 owner/repo）。',
  });
  if (!REPO_NAME_RE.test(repo)) {
    throw new Error(`配置「mainRedRepo」（环境变量 MIVO_MAIN_RED_REPO）格式须为 owner/repo，实际是 ${JSON.stringify(repo)}`);
  }
  const nightlyWorkflow = validateWorkflowFile(
    'mainRedNightlyWorkflow',
    'MIVO_MAIN_RED_NIGHTLY_WORKFLOW',
    requireTrimmedString('mainRedNightlyWorkflow', {
      envVar: 'MIVO_MAIN_RED_NIGHTLY_WORKFLOW',
      env,
      hint: '填入 nightly 工作流文件名（例如 plugin-nightly.yml）。',
    }),
  );
  const rawChecksWorkflow = optionalConfigStrict('mainRedChecksWorkflow', {
    envVar: 'MIVO_MAIN_RED_CHECKS_WORKFLOW',
    env,
    fallback: 'checks.yml',
  });
  const checksWorkflow = validateWorkflowFile('mainRedChecksWorkflow', 'MIVO_MAIN_RED_CHECKS_WORKFLOW', rawChecksWorkflow);
  const rawBranch = optionalConfigStrict('mainRedBranch', {
    envVar: 'MIVO_MAIN_RED_BRANCH',
    env,
    fallback: 'main',
  });
  if (typeof rawBranch !== 'string' || !rawBranch.trim() || /\s/.test(rawBranch.trim())) {
    throw new Error(`配置「mainRedBranch」（环境变量 MIVO_MAIN_RED_BRANCH）必须是非空分支名，实际是 ${JSON.stringify(rawBranch)}`);
  }
  return {
    buildSession,
    repo,
    checksWorkflow,
    nightlyWorkflow,
    branch: rawBranch.trim(),
  };
}
