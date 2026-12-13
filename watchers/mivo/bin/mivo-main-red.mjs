#!/usr/bin/env node
// Mivo main 变红兜底巡检（纯只读 GitHub，不写状态直到发送确认）：
// - 检查 main 最新一轮主检查（event=push）与最新一轮 nightly；
// - 运行结论失败，或运行还在跑但已有作业结论是 failure / timed_out / startup_failure 时判红；
// - 按「运行号 + 尝试号」去重；之前报过 main 红、最新一轮主检查成功时产出转绿消息；
// - 读 GitHub 走 gh-app --app PraiseWatch，不可用或报错时退回个人 gh 并只输出 1 行说明。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { mainRedConfig, watcherHome } from './profile.mjs';
import {
  classifyGhCall,
  formatGhAppErrorReason,
  logGhAppFallbackOnce,
  resolveGhCommand,
  shouldFallbackFromGhApp,
} from './mivo-identity.mjs';

export const FAILURE_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);
export const SOURCE_LABEL = '兜底巡检';
const MAX_SENT_KEYS = 100;
const DEFAULT_GH_TIMEOUT_MS = 15000;

export function defaultStatePath(env = process.env) {
  const explicit = String(env?.MIVO_MAIN_RED_STATE_FILE ?? '').trim();
  if (explicit) return path.resolve(explicit);
  return path.join(watcherHome(env), 'state', 'main-red.json');
}

export function emptyState() {
  return {
    version: 1,
    checks: {
      sentRedKeys: [],
      activeRed: null,
      lastGreenAlert: null,
    },
    nightly: {
      sentRedKeys: [],
    },
  };
}

function normalizeState(raw) {
  const base = emptyState();
  if (!raw || typeof raw !== 'object') return base;
  const checks = raw.checks && typeof raw.checks === 'object' ? raw.checks : {};
  const nightly = raw.nightly && typeof raw.nightly === 'object' ? raw.nightly : {};
  return {
    version: 1,
    checks: {
      sentRedKeys: Array.isArray(checks.sentRedKeys) ? checks.sentRedKeys.map(String).slice(-MAX_SENT_KEYS) : [],
      activeRed: checks.activeRed && typeof checks.activeRed === 'object' ? checks.activeRed : null,
      lastGreenAlert: checks.lastGreenAlert && typeof checks.lastGreenAlert === 'object' ? checks.lastGreenAlert : null,
    },
    nightly: {
      sentRedKeys: Array.isArray(nightly.sentRedKeys) ? nightly.sentRedKeys.map(String).slice(-MAX_SENT_KEYS) : [],
    },
  };
}

export function loadState(statePath) {
  if (!fs.existsSync(statePath)) return emptyState();
  let raw;
  try {
    raw = fs.readFileSync(statePath, 'utf8');
  } catch (error) {
    throw new Error(`无法读取状态文件 ${statePath}：${error.message}`);
  }
  try {
    return normalizeState(JSON.parse(raw));
  } catch (error) {
    throw new Error(`状态文件 ${statePath} 不是合法 JSON：${error.message}`);
  }
}

export function saveState(statePath, state) {
  const normalized = normalizeState(state);
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${statePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, statePath);
  return normalized;
}

export function createReadGh({ env = process.env, repo, runner = execFileSync, timeoutMs = DEFAULT_GH_TIMEOUT_MS, log } = {}) {
  let forcePersonal = false;
  let cachedFallback = null;

  return function runReadGh(args) {
    const kind = classifyGhCall(args);
    if (kind !== 'app-read') {
      throw new Error(`拒绝执行非只读 GitHub 命令（分类=${kind}）：${args.join(' ')}`);
    }
    const baseOptions = {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    };

    if (forcePersonal && cachedFallback) {
      return runner(cachedFallback.binary, args, { ...baseOptions, env: cachedFallback.env });
    }

    const resolved = resolveGhCommand(args, { env, repo, log });
    try {
      return runner(resolved.binary, resolved.args, { ...baseOptions, env: resolved.env });
    } catch (error) {
      if (resolved.usedGhApp && shouldFallbackFromGhApp(args, error)) {
        logGhAppFallbackOnce(resolved.binary, resolved.fallbackBinary, log, formatGhAppErrorReason(error));
        forcePersonal = true;
        cachedFallback = { binary: resolved.fallbackBinary, env: resolved.fallbackEnv };
        return runner(resolved.fallbackBinary, args, { ...baseOptions, env: resolved.fallbackEnv });
      }
      throw error;
    }
  };
}

function parseJsonResponse(stdout, label) {
  try {
    return JSON.parse(String(stdout ?? ''));
  } catch (error) {
    throw new Error(`解析 GitHub 返回失败（${label}）：${error.message}`);
  }
}

export function pathMatchesWorkflow(runPath, workflowFile) {
  if (!runPath || !workflowFile) return true;
  const normalized = String(runPath).trim().replace(/^\/+/, '');
  const expected = String(workflowFile).trim().replace(/^\/+/, '');
  return normalized === expected || normalized.endsWith(`/${expected}`);
}

function runTimestamp(run) {
  const parsed = Date.parse(String(run?.created_at ?? ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function filterAndSortRuns(runs, { branch, expectedEvent = null, workflowFile = null }) {
  if (!Array.isArray(runs)) return [];
  return runs
    .filter((run) => {
      if (!run || typeof run !== 'object') return false;
      if (branch && run.head_branch !== branch) return false;
      if (expectedEvent && run.event !== expectedEvent) return false;
      if (workflowFile && run.path && !pathMatchesWorkflow(run.path, workflowFile)) return false;
      return true;
    })
    .sort((a, b) => {
      const diff = runTimestamp(b) - runTimestamp(a);
      if (diff !== 0) return diff;
      return (Number(b.id) || 0) - (Number(a.id) || 0);
    });
}

export function runAttemptOf(run) {
  const n = Number(run?.run_attempt);
  return Number.isInteger(n) && n > 0 ? n : 1;
}

export function extractFailedJobs(jobs) {
  if (!Array.isArray(jobs)) return [];
  const names = [];
  for (const job of jobs) {
    if (!job || typeof job !== 'object') continue;
    if (FAILURE_CONCLUSIONS.has(String(job.conclusion ?? '').toLowerCase())) {
      const name = String(job.name ?? '').trim();
      if (name && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

export function findLastGreenSha(sortedRuns, latestRun) {
  if (!Array.isArray(sortedRuns) || !latestRun) return null;
  for (const run of sortedRuns) {
    if (!run || run.id === latestRun.id) continue;
    if (run.status === 'completed' && run.conclusion === 'success' && run.head_sha) {
      return String(run.head_sha);
    }
  }
  return null;
}

export function extractMergedPrNumbers(commits) {
  if (!Array.isArray(commits)) return [];
  const numbers = [];
  const seen = new Set();
  for (const item of commits) {
    const firstLine = String(item?.commit?.message ?? item?.message ?? '').split(/\r?\n/, 1)[0];
    if (!firstLine) continue;
    const match = firstLine.match(/\(#(\d+)\)\s*$/) || firstLine.match(/^Merge pull request #(\d+)\b/i);
    if (match) {
      const num = `#${match[1]}`;
      if (!seen.has(num)) {
        seen.add(num);
        numbers.push(num);
      }
    }
  }
  return numbers;
}

export function shortSha(sha) {
  const s = String(sha ?? '').trim();
  return s ? s.slice(0, 8) : '未知';
}

export function formatRedMessage({
  kind,
  repo,
  headSha,
  htmlUrl,
  workflowName,
  failedJobs,
  conclusion,
  runId,
  attempt,
  lastGreenSha,
  mergedPrs,
}) {
  const targetLabel = kind === 'nightly_red' ? 'Mivo nightly' : 'Mivo main';
  const url = String(htmlUrl ?? '').trim() || `https://github.com/${repo}/actions/runs/${runId}`;
  const wf = String(workflowName ?? '').trim() || 'unknown';
  const jobsText = Array.isArray(failedJobs) && failedJobs.length > 0
    ? failedJobs.join(', ')
    : (String(conclusion ?? '').trim() || '未知');
  const lastGreenText = shortSha(lastGreenSha);
  let mergedText;
  if (mergedPrs === null) {
    mergedText = '未知';
  } else if (Array.isArray(mergedPrs) && mergedPrs.length > 0) {
    mergedText = mergedPrs.join(', ');
  } else {
    mergedText = '无';
  }
  return [
    `[事故] ${targetLabel} 变红 ${shortSha(headSha)}`,
    `运行：${url}（${wf}，失败作业：${jobsText}）`,
    `运行号：${runId} 尝试：${attempt}`,
    `最后一次绿：${lastGreenText}；之间合入：${mergedText}`,
    `来源：${SOURCE_LABEL}`,
  ].join('\n');
}

export function formatGreenMessage({ headSha, runId, attempt }) {
  return [
    `[事故] Mivo main 已转绿 ${shortSha(headSha)}`,
    `运行号：${runId} 尝试：${attempt}`,
    `来源：${SOURCE_LABEL}`,
  ].join('\n');
}

export function inspectTrack({
  track,
  repo,
  branch,
  workflowFile,
  expectedEvent = null,
  ghRead,
}) {
  const params = new URLSearchParams({ branch });
  if (expectedEvent) params.set('event', expectedEvent);
  params.set('per_page', '10');
  const runsEndpoint = `repos/${repo}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?${params.toString()}`;
  const runsPayload = parseJsonResponse(ghRead(['api', runsEndpoint]), `${track} runs`);
  const sortedRuns = filterAndSortRuns(runsPayload?.workflow_runs, {
    branch,
    expectedEvent,
    workflowFile,
  });
  if (sortedRuns.length === 0) {
    return {
      track,
      status: 'empty',
      runId: null,
      attempt: null,
      headSha: null,
      htmlUrl: null,
      workflowName: workflowFile,
      conclusion: null,
      failedJobs: [],
      lastGreenSha: null,
      mergedPrs: [],
      error: null,
    };
  }

  const latest = sortedRuns[0];
  const runId = Number(latest.id);
  const attempt = runAttemptOf(latest);
  const headSha = String(latest.head_sha ?? '');
  const htmlUrl = String(latest.html_url ?? '');
  const workflowName = String(latest.name ?? '').trim() || workflowFile;
  const runStatus = String(latest.status ?? '').toLowerCase();
  const conclusion = latest.conclusion ? String(latest.conclusion).toLowerCase() : null;

  let status = 'neutral';
  let failedJobs = [];

  if (runStatus === 'completed') {
    if (conclusion === 'success') {
      status = 'green';
    } else if (FAILURE_CONCLUSIONS.has(conclusion)) {
      status = 'red';
      try {
        const jobsEndpoint = `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`;
        const jobsPayload = parseJsonResponse(ghRead(['api', jobsEndpoint]), `${track} jobs`);
        failedJobs = extractFailedJobs(jobsPayload?.jobs);
      } catch {
        // 宁可多报、不可漏报：拿不到作业明细也照常报红，失败作业用整轮结论兜底。
        failedJobs = [];
      }
    } else {
      status = 'neutral';
    }
  } else {
    // 运行未完成：查当前尝试的作业，只要已有作业失败就提前判红。
    const jobsEndpoint = `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`;
    const jobsPayload = parseJsonResponse(ghRead(['api', jobsEndpoint]), `${track} jobs`);
    failedJobs = extractFailedJobs(jobsPayload?.jobs);
    status = failedJobs.length > 0 ? 'red' : 'pending';
  }

  let lastGreenSha = null;
  let mergedPrs = [];
  if (status === 'red') {
    lastGreenSha = findLastGreenSha(sortedRuns, latest);
    if (lastGreenSha && headSha && lastGreenSha !== headSha) {
      try {
        const compareEndpoint = `repos/${repo}/compare/${encodeURIComponent(lastGreenSha)}...${encodeURIComponent(headSha)}`;
        const comparePayload = parseJsonResponse(ghRead(['api', compareEndpoint]), `${track} compare`);
        mergedPrs = extractMergedPrNumbers(comparePayload?.commits);
      } catch {
        mergedPrs = null;
      }
    }
  }

  return {
    track,
    status,
    runId,
    attempt,
    headSha,
    htmlUrl,
    workflowName,
    conclusion,
    failedJobs,
    lastGreenSha,
    mergedPrs,
    error: null,
  };
}

export function planAlerts({ repo, checksResult, nightlyResult, state }) {
  const normalized = normalizeState(state);
  const alerts = [];

  if (checksResult && !checksResult.error) {
    if (checksResult.status === 'red') {
      const dedupeKey = `${checksResult.runId}:${checksResult.attempt}`;
      if (!normalized.checks.sentRedKeys.includes(dedupeKey)) {
        alerts.push({
          kind: 'main_red',
          track: 'checks',
          key: `checks:red:${dedupeKey}`,
          dedupeKey,
          runId: checksResult.runId,
          attempt: checksResult.attempt,
          headSha: checksResult.headSha,
          message: formatRedMessage({
            kind: 'main_red',
            repo,
            headSha: checksResult.headSha,
            htmlUrl: checksResult.htmlUrl,
            workflowName: checksResult.workflowName,
            failedJobs: checksResult.failedJobs,
            conclusion: checksResult.conclusion,
            runId: checksResult.runId,
            attempt: checksResult.attempt,
            lastGreenSha: checksResult.lastGreenSha,
            mergedPrs: checksResult.mergedPrs,
          }),
        });
      }
    } else if (checksResult.status === 'green' && normalized.checks.activeRed) {
      const dedupeKey = `${checksResult.runId}:${checksResult.attempt}`;
      alerts.push({
        kind: 'main_green',
        track: 'checks',
        key: `checks:green:${dedupeKey}`,
        dedupeKey,
        runId: checksResult.runId,
        attempt: checksResult.attempt,
        headSha: checksResult.headSha,
        message: formatGreenMessage({
          headSha: checksResult.headSha,
          runId: checksResult.runId,
          attempt: checksResult.attempt,
        }),
      });
    }
  }

  if (nightlyResult && !nightlyResult.error && nightlyResult.status === 'red') {
    const dedupeKey = `${nightlyResult.runId}:${nightlyResult.attempt}`;
    if (!normalized.nightly.sentRedKeys.includes(dedupeKey)) {
      alerts.push({
        kind: 'nightly_red',
        track: 'nightly',
        key: `nightly:red:${dedupeKey}`,
        dedupeKey,
        runId: nightlyResult.runId,
        attempt: nightlyResult.attempt,
        headSha: nightlyResult.headSha,
        message: formatRedMessage({
          kind: 'nightly_red',
          repo,
          headSha: nightlyResult.headSha,
          htmlUrl: nightlyResult.htmlUrl,
          workflowName: nightlyResult.workflowName,
          failedJobs: nightlyResult.failedJobs,
          conclusion: nightlyResult.conclusion,
          runId: nightlyResult.runId,
          attempt: nightlyResult.attempt,
          lastGreenSha: nightlyResult.lastGreenSha,
          mergedPrs: nightlyResult.mergedPrs,
        }),
      });
    }
  }

  return alerts;
}

export function applyDeliveredAlerts(state, deliveredAlerts, nowIso = new Date().toISOString()) {
  const next = normalizeState(state);
  if (!Array.isArray(deliveredAlerts) || deliveredAlerts.length === 0) return next;

  for (const alert of deliveredAlerts) {
    if (!alert || typeof alert !== 'object') continue;
    const dedupeKey = String(alert.dedupeKey || `${alert.runId}:${alert.attempt}`);
    if (alert.kind === 'main_red') {
      if (!next.checks.sentRedKeys.includes(dedupeKey)) {
        next.checks.sentRedKeys.push(dedupeKey);
        if (next.checks.sentRedKeys.length > MAX_SENT_KEYS) {
          next.checks.sentRedKeys = next.checks.sentRedKeys.slice(-MAX_SENT_KEYS);
        }
      }
      next.checks.activeRed = {
        runId: alert.runId,
        attempt: alert.attempt,
        headSha: alert.headSha,
        alertedAt: nowIso,
      };
    } else if (alert.kind === 'main_green') {
      next.checks.activeRed = null;
      next.checks.lastGreenAlert = {
        runId: alert.runId,
        attempt: alert.attempt,
        headSha: alert.headSha,
        alertedAt: nowIso,
      };
    } else if (alert.kind === 'nightly_red') {
      if (!next.nightly.sentRedKeys.includes(dedupeKey)) {
        next.nightly.sentRedKeys.push(dedupeKey);
        if (next.nightly.sentRedKeys.length > MAX_SENT_KEYS) {
          next.nightly.sentRedKeys = next.nightly.sentRedKeys.slice(-MAX_SENT_KEYS);
        }
      }
    }
  }
  return next;
}

export function runMainRedCheck({
  env = process.env,
  statePath = defaultStatePath(env),
  runner = execFileSync,
  timeoutMs = DEFAULT_GH_TIMEOUT_MS,
  log,
} = {}) {
  const config = mainRedConfig(env);
  const state = loadState(statePath);
  const ghRead = createReadGh({ env, repo: config.repo, runner, timeoutMs, log });
  const errors = [];

  let checksResult;
  try {
    checksResult = inspectTrack({
      track: 'checks',
      repo: config.repo,
      branch: config.branch,
      workflowFile: config.checksWorkflow,
      expectedEvent: 'push',
      ghRead,
    });
  } catch (error) {
    const message = String(error?.message ?? error);
    checksResult = { track: 'checks', status: 'error', error: message };
    errors.push({ track: 'checks', error: message });
  }

  let nightlyResult;
  try {
    nightlyResult = inspectTrack({
      track: 'nightly',
      repo: config.repo,
      branch: config.branch,
      workflowFile: config.nightlyWorkflow,
      expectedEvent: null,
      ghRead,
    });
  } catch (error) {
    const message = String(error?.message ?? error);
    nightlyResult = { track: 'nightly', status: 'error', error: message };
    errors.push({ track: 'nightly', error: message });
  }

  const alerts = planAlerts({
    repo: config.repo,
    checksResult,
    nightlyResult,
    state,
  });

  return {
    repo: config.repo,
    branch: config.branch,
    buildSession: config.buildSession,
    checksWorkflow: config.checksWorkflow,
    nightlyWorkflow: config.nightlyWorkflow,
    statePath,
    checks: checksResult,
    nightly: nightlyResult,
    alerts,
    errors,
  };
}

function parseCliArgs(argv) {
  let command = 'check';
  let statePath = null;
  const args = [...argv];
  let i = 0;
  if (args[0] && !args[0].startsWith('-')) {
    command = args[0];
    i = 1;
  }
  while (i < args.length) {
    if (args[i] === '--state' && i + 1 < args.length) {
      statePath = path.resolve(args[i + 1]);
      i += 2;
      continue;
    }
    throw new Error(`未知参数：${args[i]}`);
  }
  if (command !== 'check' && command !== 'record') {
    throw new Error(`未知子命令「${command}」，只支持 check 或 record`);
  }
  return { command, statePath };
}

function main(argv = process.argv.slice(2)) {
  const { command, statePath } = parseCliArgs(argv);
  const resolvedStatePath = statePath || defaultStatePath(process.env);
  if (command === 'check') {
    const plan = runMainRedCheck({ env: process.env, statePath: resolvedStatePath });
    process.stdout.write(`${JSON.stringify(plan)}\n`);
    return;
  }
  // record：仅在 sessions.dispatch 确认送达后由调用方触发写状态
  const raw = fs.readFileSync(0, 'utf8').trim();
  const payload = raw ? JSON.parse(raw) : {};
  const delivered = Array.isArray(payload) ? payload : payload.alerts;
  if (!Array.isArray(delivered)) {
    throw new Error('record 输入必须是已投递告警数组或包含 alerts 数组的对象');
  }
  const current = loadState(resolvedStatePath);
  const updated = applyDeliveredAlerts(current, delivered);
  saveState(resolvedStatePath, updated);
  process.stdout.write(`${JSON.stringify({ ok: true, statePath: resolvedStatePath, recorded: delivered.length })}\n`);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`mivo-main-red: ${error.message}\n`);
    process.exit(1);
  }
}
