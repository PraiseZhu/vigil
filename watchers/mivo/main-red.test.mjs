import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { _resetProfileCacheForTests, mainRedConfig } from './bin/profile.mjs';
import { _resetGhFallbackLogForTests } from './bin/mivo-identity.mjs';
import {
  applyDeliveredAlerts,
  createReadGh,
  loadState,
  applyQuietSuppressed,
  evaluateQuietWindow,
  parseQuietHours,
  runMainRedCheck,
  saveState,
} from './bin/mivo-main-red.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHECKER_SCRIPT = path.join(HERE, 'bin', 'mivo-main-red.mjs');
const PYTHON_SCRIPT = path.join(HERE, 'bin', 'mivo-main-red-script.py');
const REPO = 'example-org/example-plugin';
const BUILD_SESSION = 'device-example-01::session-build-01';
const SHA_RED = 'fdb209bc11111111111111111111111111111111';
const SHA_GREEN = '11223344556677889900aabbccddeeff00112233';
const SHA_NIGHTLY = '99887766554433221100ffeeddccbbaa12345678';

function makeHome(t, profile = {
  mainRedBuildSession: BUILD_SESSION,
  mainRedRepo: REPO,
  mainRedChecksWorkflow: 'checks.yml',
  mainRedNightlyWorkflow: 'plugin-nightly.yml',
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mivo-main-red-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  if (profile !== null) {
    fs.writeFileSync(path.join(home, 'config', 'profile.json'), JSON.stringify(profile, null, 2));
  }
  return { root, home, statePath: path.join(home, 'state', 'main-red.json') };
}

function cleanEnv(home, extra = {}) {
  const env = { ...process.env };
  for (const key of [
    'MIVO_WATCHER_HOME',
    'MIVO_MAIN_RED_BUILD_SESSION',
    'MIVO_MAIN_RED_REPO',
    'MIVO_MAIN_RED_CHECKS_WORKFLOW',
    'MIVO_MAIN_RED_NIGHTLY_WORKFLOW',
    'MIVO_MAIN_RED_BRANCH',
    'MIVO_MAIN_RED_STATE_FILE',
    'MIVO_MAIN_RED_QUIET_HOURS',
    'MIVO_MAIN_RED_TZ',
    'GH_BIN',
    'GH_APP_BIN',
    'GH_PERSONAL_BIN',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'GH_APP',
  ]) {
    delete env[key];
  }
  return {
    ...env,
    MIVO_WATCHER_HOME: home,
    ...extra,
  };
}

function writeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

function writeFakeGh(filePath, { logFile, fixtureFile, failExit = 0, requireApp = null }) {
  writeExecutable(filePath, `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
const fixtureFile = ${JSON.stringify(fixtureFile)};
const failExit = ${JSON.stringify(failExit)};
const requireApp = ${JSON.stringify(requireApp)};
fs.appendFileSync(logFile, JSON.stringify({
  binary: process.argv[1],
  args,
  ghRepo: process.env.GH_REPO ?? null,
  ghToken: process.env.GH_TOKEN ?? null,
}) + '\\n');
if (failExit) {
  process.stderr.write('simulated gh-app error\\n');
  process.exit(failExit);
}
let cmdArgs = args;
if (requireApp) {
  if (cmdArgs[0] !== '--app' || cmdArgs[1] !== requireApp) {
    process.stderr.write('missing --app ' + requireApp + '\\n');
    process.exit(2);
  }
  cmdArgs = cmdArgs.slice(2);
}
if (cmdArgs[0] !== 'api') {
  process.stderr.write('unexpected gh command: ' + cmdArgs.join(' ') + '\\n');
  process.exit(3);
}
const endpoint = cmdArgs[1];
const fixture = JSON.parse(fs.readFileSync(fixtureFile, 'utf8'));
for (const [pattern, response] of Object.entries(fixture.routes || {})) {
  if (endpoint === pattern || endpoint.startsWith(pattern)) {
    process.stdout.write(JSON.stringify(response));
    process.exit(0);
  }
}
process.stderr.write('no route for ' + endpoint + '\\n');
process.exit(4);
`);
}

function makeRunner(routes) {
  const calls = [];
  const runner = (binary, args, options) => {
    calls.push({ binary, args, env: options?.env });
    const apiIndex = args.indexOf('api');
    assert.ok(apiIndex >= 0, `expected gh api call, got: ${args.join(' ')}`);
    const endpoint = args[apiIndex + 1];
    for (const [pattern, response] of Object.entries(routes)) {
      if (endpoint === pattern || endpoint.startsWith(pattern)) {
        if (response instanceof Error) throw response;
        return JSON.stringify(response);
      }
    }
    throw new Error(`unexpected endpoint: ${endpoint}`);
  };
  return { runner, calls };
}

function runPythonWithHost({ env, granted = ['sessions.dispatch'], dispatchResponder }) {
  const harness = `
import json, os, subprocess, sys
script = sys.argv[1]
granted = json.loads(sys.argv[2])
mode = sys.argv[3]
proc = subprocess.Popen(
    [sys.executable, script],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    text=True,
    encoding="utf-8",
    env=os.environ.copy(),
)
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
            idx = len(dispatches)
            if mode == "fail":
                send({"type": "call_result", "id": frame["id"], "ok": False, "error": {"code": "UNAVAILABLE", "message": "host busy"}})
            elif mode == "fail_second" and idx == 2:
                send({"type": "call_result", "id": frame["id"], "ok": False, "error": {"code": "UNAVAILABLE", "message": "second failed"}})
            elif mode == "bare_receipt":
                target = params.get("target_session_id", "")
                bare = target.split("::", 1)[1] if "::" in target else target
                send({"type": "call_result", "id": frame["id"], "ok": True, "result": {"target_session_id": bare, "ok": True}})
            else:
                send({"type": "call_result", "id": frame["id"], "ok": True, "result": {"target_session_id": params.get("target_session_id"), "ok": True}})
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
  const result = spawnSync('python3', ['-c', harness, PYTHON_SCRIPT, JSON.stringify(granted), dispatchResponder], {
    env: { ...env, CINDY_SCRIPT_PROTOCOL: '1' },
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(result.status, 0, `harness failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

test('SC1: completed failure and in_progress failed job produce red alert; in_progress without failed job produces none', (t) => {
  _resetProfileCacheForTests();
  _resetGhFallbackLogForTests();
  const { home, statePath } = makeHome(t);
  const env = cleanEnv(home, { GH_BIN: 'gh' });

  // 1) completed failure
  const completedRoutes = {
    [`repos/${REPO}/actions/workflows/checks.yml/runs?branch=main&event=push&per_page=10`]: {
      workflow_runs: [
        {
          id: 48498875583,
          run_attempt: 1,
          name: 'Mivo checks',
          path: '.github/workflows/checks.yml',
          event: 'push',
          head_branch: 'main',
          head_sha: SHA_RED,
          status: 'completed',
          conclusion: 'failure',
          html_url: `https://github.com/${REPO}/actions/runs/48498875583`,
          created_at: '2026-12-10T07:48:00Z',
        },
        {
          id: 48498000000,
          run_attempt: 1,
          name: 'Mivo checks',
          path: '.github/workflows/checks.yml',
          event: 'push',
          head_branch: 'main',
          head_sha: SHA_GREEN,
          status: 'completed',
          conclusion: 'success',
          html_url: `https://github.com/${REPO}/actions/runs/48498000000`,
          created_at: '2026-12-10T06:00:00Z',
        },
      ],
    },
    [`repos/${REPO}/actions/runs/48498875583/attempts/1/jobs?per_page=100`]: {
      jobs: [
        { name: 'install-and-test', status: 'completed', conclusion: 'failure' },
        { name: 'lint', status: 'completed', conclusion: 'success' },
      ],
    },
    [`repos/${REPO}/compare/${SHA_GREEN}...${SHA_RED}`]: {
      commits: [
        { commit: { message: 'fix: something (#118)\n\ndetails' } },
        { commit: { message: 'Merge pull request #119 from example-org/branch' } },
      ],
    },
    [`repos/${REPO}/actions/workflows/plugin-nightly.yml/runs?branch=main&per_page=10`]: {
      workflow_runs: [
        {
          id: 9001,
          run_attempt: 1,
          name: 'Plugin Nightly',
          path: '.github/workflows/plugin-nightly.yml',
          event: 'schedule',
          head_branch: 'main',
          head_sha: SHA_GREEN,
          status: 'completed',
          conclusion: 'success',
          html_url: `https://github.com/${REPO}/actions/runs/9001`,
          created_at: '2026-12-10T01:00:00Z',
        },
      ],
    },
  };
  const { runner: completedRunner } = makeRunner(completedRoutes);
  const completedPlan = runMainRedCheck({ env, statePath, runner: completedRunner });
  assert.equal(completedPlan.errors.length, 0);
  assert.equal(completedPlan.alerts.length, 1);
  const msg = completedPlan.alerts[0].message;
  assert.equal(msg.split('\n')[0], '[事故] Mivo main 变红 fdb209bc');
  assert.match(msg, new RegExp(`运行：https://github\\.com/${REPO}/actions/runs/48498875583（Mivo checks，失败作业：install-and-test）`));
  assert.match(msg, /运行号：48498875583 尝试：1/);
  assert.match(msg, /最后一次绿：11223344；之间合入：#118, #119/);
  assert.match(msg, /来源：兜底巡检/);

  // 2) in_progress with 1 failed job -> early red alert
  const inProgressFailedRoutes = {
    ...completedRoutes,
    [`repos/${REPO}/actions/workflows/checks.yml/runs?branch=main&event=push&per_page=10`]: {
      workflow_runs: [
        {
          ...completedRoutes[`repos/${REPO}/actions/workflows/checks.yml/runs?branch=main&event=push&per_page=10`].workflow_runs[0],
          status: 'in_progress',
          conclusion: null,
        },
        completedRoutes[`repos/${REPO}/actions/workflows/checks.yml/runs?branch=main&event=push&per_page=10`].workflow_runs[1],
      ],
    },
    [`repos/${REPO}/actions/runs/48498875583/attempts/1/jobs?per_page=100`]: {
      jobs: [
        { name: 'typecheck', status: 'in_progress', conclusion: null },
        { name: 'unit-tests', status: 'completed', conclusion: 'timed_out' },
      ],
    },
  };
  const { runner: earlyRunner } = makeRunner(inProgressFailedRoutes);
  const earlyPlan = runMainRedCheck({ env, statePath, runner: earlyRunner });
  assert.equal(earlyPlan.alerts.length, 1);
  assert.equal(earlyPlan.checks.status, 'red');
  assert.match(earlyPlan.alerts[0].message, /失败作业：unit-tests/);

  // 3) in_progress without any failed job -> no alert
  const inProgressCleanRoutes = {
    ...inProgressFailedRoutes,
    [`repos/${REPO}/actions/runs/48498875583/attempts/1/jobs?per_page=100`]: {
      jobs: [
        { name: 'typecheck', status: 'in_progress', conclusion: null },
        { name: 'lint', status: 'completed', conclusion: 'success' },
      ],
    },
  };
  const { runner: pendingRunner } = makeRunner(inProgressCleanRoutes);
  const pendingPlan = runMainRedCheck({ env, statePath, runner: pendingRunner });
  assert.equal(pendingPlan.checks.status, 'pending');
  assert.equal(pendingPlan.alerts.length, 0);

  // 4) read-only guard refuses any write gh command
  const ghRead = createReadGh({ env, repo: REPO, runner: pendingRunner });
  assert.throws(() => ghRead(['api', '-X', 'POST', `repos/${REPO}/actions/runs/1/rerun-failed-jobs`]), /拒绝执行非只读/);
  assert.throws(() => ghRead(['issue', 'comment', '1', '--body', 'hi']), /拒绝执行非只读/);
});

test('SC2: ignores non-push checks and unrelated workflows; alerts on nightly failure', (t) => {
  _resetProfileCacheForTests();
  _resetGhFallbackLogForTests();
  const { home, statePath } = makeHome(t);
  const env = cleanEnv(home, { GH_BIN: 'gh' });

  const routes = {
    [`repos/${REPO}/actions/workflows/checks.yml/runs?branch=main&event=push&per_page=10`]: {
      workflow_runs: [
        // Non-push Mivo checks failure should be filtered out even if returned
        {
          id: 7001,
          run_attempt: 1,
          name: 'Mivo checks',
          path: '.github/workflows/checks.yml',
          event: 'pull_request',
          head_branch: 'main',
          head_sha: SHA_RED,
          status: 'completed',
          conclusion: 'failure',
          html_url: `https://github.com/${REPO}/actions/runs/7001`,
          created_at: '2026-12-10T09:00:00Z',
        },
        // Unrelated workflow failure should be filtered out
        {
          id: 7002,
          run_attempt: 1,
          name: 'PR responsibilities',
          path: '.github/workflows/pr-responsibilities.yml',
          event: 'push',
          head_branch: 'main',
          head_sha: SHA_RED,
          status: 'completed',
          conclusion: 'failure',
          html_url: `https://github.com/${REPO}/actions/runs/7002`,
          created_at: '2026-12-10T08:50:00Z',
        },
        // Valid push run is green
        {
          id: 7003,
          run_attempt: 1,
          name: 'Mivo checks',
          path: '.github/workflows/checks.yml',
          event: 'push',
          head_branch: 'main',
          head_sha: SHA_GREEN,
          status: 'completed',
          conclusion: 'success',
          html_url: `https://github.com/${REPO}/actions/runs/7003`,
          created_at: '2026-12-10T08:00:00Z',
        },
      ],
    },
    [`repos/${REPO}/actions/workflows/plugin-nightly.yml/runs?branch=main&per_page=10`]: {
      workflow_runs: [
        {
          id: 8002,
          run_attempt: 1,
          name: 'Plugin Nightly',
          path: '.github/workflows/plugin-nightly.yml',
          event: 'schedule',
          head_branch: 'main',
          head_sha: SHA_NIGHTLY,
          status: 'completed',
          conclusion: 'failure',
          html_url: `https://github.com/${REPO}/actions/runs/8002`,
          created_at: '2026-12-10T02:00:00Z',
        },
        {
          id: 8001,
          run_attempt: 1,
          name: 'Plugin Nightly',
          path: '.github/workflows/plugin-nightly.yml',
          event: 'schedule',
          head_branch: 'main',
          head_sha: SHA_GREEN,
          status: 'completed',
          conclusion: 'success',
          html_url: `https://github.com/${REPO}/actions/runs/8001`,
          created_at: '2026-12-09T02:00:00Z',
        },
      ],
    },
    [`repos/${REPO}/actions/runs/8002/attempts/1/jobs?per_page=100`]: {
      jobs: [{ name: 'nightly-e2e', status: 'completed', conclusion: 'failure' }],
    },
    [`repos/${REPO}/compare/${SHA_GREEN}...${SHA_NIGHTLY}`]: {
      commits: [],
    },
  };

  const { runner } = makeRunner(routes);
  const plan = runMainRedCheck({ env, statePath, runner });
  assert.equal(plan.checks.status, 'green');
  assert.equal(plan.nightly.status, 'red');
  assert.equal(plan.alerts.length, 1);
  assert.equal(plan.alerts[0].kind, 'nightly_red');
  const lines = plan.alerts[0].message.split('\n');
  assert.equal(lines[0], '[事故] Mivo nightly 变红 99887766');
  assert.match(lines[1], /Plugin Nightly，失败作业：nightly-e2e/);
  assert.equal(lines[2], '运行号：8002 尝试：1');
  assert.equal(lines[3], '最后一次绿：11223344；之间合入：无');
  assert.equal(lines[4], '来源：兜底巡检');
});

test('SC3: deduplicates by runId+attempt, re-alerts on new failed attempt, alerts once on green recovery', (t) => {
  _resetProfileCacheForTests();
  _resetGhFallbackLogForTests();
  const { home, statePath } = makeHome(t);
  const env = cleanEnv(home, { GH_BIN: 'gh' });

  const makeRoutes = ({ runId = 500, attempt = 1, status = 'completed', conclusion = 'failure', headSha = SHA_RED }) => ({
    [`repos/${REPO}/actions/workflows/checks.yml/runs?branch=main&event=push&per_page=10`]: {
      workflow_runs: [
        {
          id: runId,
          run_attempt: attempt,
          name: 'Mivo checks',
          path: '.github/workflows/checks.yml',
          event: 'push',
          head_branch: 'main',
          head_sha: headSha,
          status,
          conclusion,
          html_url: `https://github.com/${REPO}/actions/runs/${runId}`,
          created_at: '2026-12-10T09:00:00Z',
        },
      ],
    },
    [`repos/${REPO}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`]: {
      jobs: conclusion === 'failure'
        ? [{ name: 'verify', status: 'completed', conclusion: 'failure' }]
        : [{ name: 'verify', status: 'completed', conclusion: 'success' }],
    },
    [`repos/${REPO}/actions/workflows/plugin-nightly.yml/runs?branch=main&per_page=10`]: {
      workflow_runs: [],
    },
  });

  // Round 1: run 500 attempt 1 fails -> 1 alert
  const r1 = runMainRedCheck({ env, statePath, runner: makeRunner(makeRoutes({ runId: 500, attempt: 1 })).runner });
  assert.equal(r1.alerts.length, 1);
  assert.equal(r1.alerts[0].kind, 'main_red');
  saveState(statePath, applyDeliveredAlerts(loadState(statePath), r1.alerts, '2026-12-10T09:05:00Z'));

  // Round 2: same run 500 attempt 1 still failing -> 0 alerts
  const r2 = runMainRedCheck({ env, statePath, runner: makeRunner(makeRoutes({ runId: 500, attempt: 1 })).runner });
  assert.equal(r2.alerts.length, 0);

  // Round 3: rerun produces run 500 attempt 2 failing -> 1 new alert
  const r3 = runMainRedCheck({ env, statePath, runner: makeRunner(makeRoutes({ runId: 500, attempt: 2 })).runner });
  assert.equal(r3.alerts.length, 1);
  assert.equal(r3.alerts[0].kind, 'main_red');
  assert.match(r3.alerts[0].message, /运行号：500 尝试：2/);
  saveState(statePath, applyDeliveredAlerts(loadState(statePath), r3.alerts, '2026-12-10T09:10:00Z'));

  // Round 4: run 500 attempt 3 succeeds -> 1 green recovery alert
  const r4 = runMainRedCheck({
    env,
    statePath,
    runner: makeRunner(makeRoutes({ runId: 500, attempt: 3, conclusion: 'success', headSha: SHA_RED })).runner,
  });
  assert.equal(r4.alerts.length, 1);
  assert.equal(r4.alerts[0].kind, 'main_green');
  const greenLines = r4.alerts[0].message.split('\n');
  assert.equal(greenLines[0], '[事故] Mivo main 已转绿 fdb209bc');
  assert.equal(greenLines[1], '运行号：500 尝试：3');
  saveState(statePath, applyDeliveredAlerts(loadState(statePath), r4.alerts, '2026-12-10T09:15:00Z'));

  // Round 5: stays green -> 0 alerts
  const r5 = runMainRedCheck({
    env,
    statePath,
    runner: makeRunner(makeRoutes({ runId: 500, attempt: 3, conclusion: 'success', headSha: SHA_RED })).runner,
  });
  assert.equal(r5.alerts.length, 0);
});

test('SC4: mivo-main-red-script.py writes dedupe state only after sessions.dispatch succeeds', (t) => {
  const { root, home, statePath } = makeHome(t);
  const ghLog = path.join(root, 'gh.jsonl');
  const fixtureFile = path.join(root, 'fixture.json');
  const fakeGhApp = path.join(root, 'bin', 'gh-app');

  fs.writeFileSync(fixtureFile, JSON.stringify({
    routes: {
      [`repos/${REPO}/actions/workflows/checks.yml/runs?branch=main&event=push&per_page=10`]: {
        workflow_runs: [
          {
            id: 601,
            run_attempt: 1,
            name: 'Mivo checks',
            path: '.github/workflows/checks.yml',
            event: 'push',
            head_branch: 'main',
            head_sha: SHA_RED,
            status: 'completed',
            conclusion: 'failure',
            html_url: `https://github.com/${REPO}/actions/runs/601`,
            created_at: '2026-12-10T10:00:00Z',
          },
        ],
      },
      [`repos/${REPO}/actions/runs/601/attempts/1/jobs?per_page=100`]: {
        jobs: [{ name: 'build', status: 'completed', conclusion: 'failure' }],
      },
      [`repos/${REPO}/actions/workflows/plugin-nightly.yml/runs?branch=main&per_page=10`]: {
        workflow_runs: [],
      },
    },
  }));
  writeFakeGh(fakeGhApp, { logFile: ghLog, fixtureFile, requireApp: 'PraiseWatch' });

  const env = cleanEnv(home, {
    GH_APP_BIN: fakeGhApp,
    MIVO_MAIN_RED_STATE_FILE: statePath,
  });

  // 1) dispatch throws -> non-zero exit, state NOT written
  const failedRun = runPythonWithHost({ env, dispatchResponder: 'fail' });
  assert.notEqual(failedRun.returncode, 0);
  assert.equal(failedRun.dispatches.length, 1);
  assert.equal(failedRun.dispatches[0].target_session_id, BUILD_SESSION);
  assert.equal(fs.existsSync(statePath), false, 'state must not be written when sessions.dispatch fails');

  // 2) next round succeeds (even with bare session id receipt) -> retried and state written
  const okRun = runPythonWithHost({ env, dispatchResponder: 'bare_receipt' });
  assert.equal(okRun.returncode, 0, okRun.stderr);
  assert.equal(okRun.dispatches.length, 1);
  assert.match(okRun.dispatches[0].message, /^\[事故\] Mivo main 变红 fdb209bc/m);
  assert.equal(fs.existsSync(statePath), true);
  assert.ok(loadState(statePath).checks.sentRedKeys.includes('601:1'));

  // 3) third round with same failure -> deduped, 0 dispatches
  const dedupedRun = runPythonWithHost({ env, dispatchResponder: 'ok' });
  assert.equal(dedupedRun.returncode, 0, dedupedRun.stderr);
  assert.equal(dedupedRun.dispatches.length, 0);
  assert.ok(dedupedRun.complete);
});

test('SC4b: partial dispatch failure records only delivered alert and retries the failed one next round', (t) => {
  const { root, home, statePath } = makeHome(t);
  const ghLog = path.join(root, 'gh.jsonl');
  const fixtureFile = path.join(root, 'fixture.json');
  const fakeGhApp = path.join(root, 'bin', 'gh-app');

  fs.writeFileSync(fixtureFile, JSON.stringify({
    routes: {
      [`repos/${REPO}/actions/workflows/checks.yml/runs?branch=main&event=push&per_page=10`]: {
        workflow_runs: [
          {
            id: 710,
            run_attempt: 1,
            name: 'Mivo checks',
            path: '.github/workflows/checks.yml',
            event: 'push',
            head_branch: 'main',
            head_sha: SHA_RED,
            status: 'completed',
            conclusion: 'failure',
            html_url: `https://github.com/${REPO}/actions/runs/710`,
            created_at: '2026-12-10T10:00:00Z',
          },
        ],
      },
      [`repos/${REPO}/actions/runs/710/attempts/1/jobs?per_page=100`]: {
        jobs: [{ name: 'verify', status: 'completed', conclusion: 'failure' }],
      },
      [`repos/${REPO}/actions/workflows/plugin-nightly.yml/runs?branch=main&per_page=10`]: {
        workflow_runs: [
          {
            id: 720,
            run_attempt: 1,
            name: 'Plugin Nightly',
            path: '.github/workflows/plugin-nightly.yml',
            event: 'schedule',
            head_branch: 'main',
            head_sha: SHA_NIGHTLY,
            status: 'completed',
            conclusion: 'failure',
            html_url: `https://github.com/${REPO}/actions/runs/720`,
            created_at: '2026-12-10T02:00:00Z',
          },
        ],
      },
      [`repos/${REPO}/actions/runs/720/attempts/1/jobs?per_page=100`]: {
        jobs: [{ name: 'nightly-job', status: 'completed', conclusion: 'failure' }],
      },
    },
  }));
  writeFakeGh(fakeGhApp, { logFile: ghLog, fixtureFile, requireApp: 'PraiseWatch' });
  const env = cleanEnv(home, { GH_APP_BIN: fakeGhApp, MIVO_MAIN_RED_STATE_FILE: statePath });

  // First alert succeeds, second fails -> first recorded, second not recorded
  const round1 = runPythonWithHost({ env, dispatchResponder: 'fail_second' });
  assert.notEqual(round1.returncode, 0);
  assert.equal(round1.dispatches.length, 2);
  const stateAfter1 = loadState(statePath);
  assert.deepEqual(stateAfter1.checks.sentRedKeys, ['710:1']);
  assert.deepEqual(stateAfter1.nightly.sentRedKeys, []);

  // Second round retries only the nightly alert
  const round2 = runPythonWithHost({ env, dispatchResponder: 'ok' });
  assert.equal(round2.returncode, 0, round2.stderr);
  assert.equal(round2.dispatches.length, 1);
  assert.match(round2.dispatches[0].message, /^\[事故\] Mivo nightly 变红 99887766/m);
  assert.deepEqual(loadState(statePath).nightly.sentRedKeys, ['720:1']);
});

test('SC5: reads via gh-app --app PraiseWatch and falls back to personal gh with exactly one log line', (t) => {
  const { root, home, statePath } = makeHome(t);
  const fixtureFile = path.join(root, 'fixture.json');
  fs.writeFileSync(fixtureFile, JSON.stringify({
    routes: {
      [`repos/${REPO}/actions/workflows/checks.yml/runs?branch=main&event=push&per_page=10`]: {
        workflow_runs: [
          {
            id: 801,
            run_attempt: 1,
            name: 'Mivo checks',
            path: '.github/workflows/checks.yml',
            event: 'push',
            head_branch: 'main',
            head_sha: SHA_GREEN,
            status: 'completed',
            conclusion: 'success',
            html_url: `https://github.com/${REPO}/actions/runs/801`,
            created_at: '2026-12-10T10:00:00Z',
          },
        ],
      },
      [`repos/${REPO}/actions/workflows/plugin-nightly.yml/runs?branch=main&per_page=10`]: {
        workflow_runs: [
          {
            id: 802,
            run_attempt: 1,
            name: 'Plugin Nightly',
            path: '.github/workflows/plugin-nightly.yml',
            event: 'schedule',
            head_branch: 'main',
            head_sha: SHA_GREEN,
            status: 'completed',
            conclusion: 'success',
            html_url: `https://github.com/${REPO}/actions/runs/802`,
            created_at: '2026-12-10T02:00:00Z',
          },
        ],
      },
    },
  }));

  // Case A: working gh-app -> every read uses --app PraiseWatch
  const appLog = path.join(root, 'app.jsonl');
  const personalLogA = path.join(root, 'personal-a.jsonl');
  const fakeGhAppOk = path.join(root, 'bin-a', 'gh-app');
  const fakePersonalA = path.join(root, 'bin-a', 'gh');
  writeFakeGh(fakeGhAppOk, { logFile: appLog, fixtureFile, requireApp: 'PraiseWatch' });
  writeFakeGh(fakePersonalA, { logFile: personalLogA, fixtureFile });

  const resA = spawnSync(process.execPath, [CHECKER_SCRIPT, 'check', '--state', statePath], {
    env: cleanEnv(home, { GH_APP_BIN: fakeGhAppOk, GH_PERSONAL_BIN: fakePersonalA }),
    encoding: 'utf8',
  });
  assert.equal(resA.status, 0, resA.stderr);
  assert.equal(resA.stderr.trim(), '');
  const appCalls = fs.readFileSync(appLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(appCalls.length, 2);
  for (const call of appCalls) {
    assert.deepEqual(call.args.slice(0, 2), ['--app', 'PraiseWatch']);
  }
  assert.equal(fs.existsSync(personalLogA), false);

  // Case B: missing gh-app -> falls back to personal gh and logs exactly 1 line
  const personalLogB = path.join(root, 'personal-b.jsonl');
  const fakePersonalB = path.join(root, 'bin-b', 'gh');
  writeFakeGh(fakePersonalB, { logFile: personalLogB, fixtureFile });
  const missingGhApp = path.join(root, 'missing-dir', 'gh-app');

  const resB = spawnSync(process.execPath, [CHECKER_SCRIPT, 'check', '--state', statePath], {
    env: cleanEnv(home, { GH_APP_BIN: missingGhApp, GH_PERSONAL_BIN: fakePersonalB }),
    encoding: 'utf8',
  });
  assert.equal(resB.status, 0, resB.stderr);
  const stderrLinesB = resB.stderr.trim().split('\n').filter(Boolean);
  assert.equal(stderrLinesB.length, 1, `expected 1 fallback line, got: ${resB.stderr}`);
  assert.match(stderrLinesB[0], /gh-app 不可用.*退回/);
  const personalCallsB = fs.readFileSync(personalLogB, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(personalCallsB.length, 2);

  // Case C: failing gh-app -> falls back to personal gh and logs exactly 1 line across multiple calls
  const failAppLog = path.join(root, 'app-fail.jsonl');
  const personalLogC = path.join(root, 'personal-c.jsonl');
  const fakeGhAppFail = path.join(root, 'bin-c', 'gh-app');
  const fakePersonalC = path.join(root, 'bin-c', 'gh');
  writeFakeGh(fakeGhAppFail, { logFile: failAppLog, fixtureFile, failExit: 1 });
  writeFakeGh(fakePersonalC, { logFile: personalLogC, fixtureFile });

  const resC = spawnSync(process.execPath, [CHECKER_SCRIPT, 'check', '--state', statePath], {
    env: cleanEnv(home, { GH_APP_BIN: fakeGhAppFail, GH_PERSONAL_BIN: fakePersonalC, GH_TOKEN: 'should-be-stripped' }),
    encoding: 'utf8',
  });
  assert.equal(resC.status, 0, resC.stderr);
  const stderrLinesC = resC.stderr.trim().split('\n').filter(Boolean);
  assert.equal(stderrLinesC.length, 1, `expected 1 fallback line, got: ${resC.stderr}`);
  assert.match(stderrLinesC[0], /gh-app 不可用.*exit 1.*退回/);
  const personalCallsC = fs.readFileSync(personalLogC, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(personalCallsC.length, 2);
  for (const call of personalCallsC) {
    assert.equal(call.ghToken, null, 'personal gh fallback must drop App GH_TOKEN');
  }
});

test('SC6: missing any required profile key exits non-zero, names the missing key, and dispatches nothing', (t) => {
  const cases = [
    {
      missing: 'mainRedBuildSession',
      profile: { mainRedRepo: REPO, mainRedNightlyWorkflow: 'plugin-nightly.yml' },
    },
    {
      missing: 'mainRedRepo',
      profile: { mainRedBuildSession: BUILD_SESSION, mainRedNightlyWorkflow: 'plugin-nightly.yml' },
    },
    {
      missing: 'mainRedNightlyWorkflow',
      profile: { mainRedBuildSession: BUILD_SESSION, mainRedRepo: REPO },
    },
  ];

  for (const item of cases) {
    _resetProfileCacheForTests();
    const { home, statePath } = makeHome(t, item.profile);
    const env = cleanEnv(home, { MIVO_MAIN_RED_STATE_FILE: statePath });

    // Direct profile API check
    assert.throws(() => mainRedConfig(env), new RegExp(item.missing));

    // Node CLI exits non-zero and names missing key
    const nodeRes = spawnSync(process.execPath, [CHECKER_SCRIPT, 'check', '--state', statePath], {
      env,
      encoding: 'utf8',
    });
    assert.notEqual(nodeRes.status, 0);
    assert.match(nodeRes.stderr, new RegExp(item.missing));

    // Python entrypoint exits non-zero, names missing key, sends 0 dispatches
    const pyRes = runPythonWithHost({ env, dispatchResponder: 'ok' });
    assert.notEqual(pyRes.returncode, 0);
    assert.match(pyRes.stderr, new RegExp(item.missing));
    assert.equal(pyRes.dispatches.length, 0);
    assert.equal(fs.existsSync(statePath), false);
  }

  // Invalid repo format also fails closed
  _resetProfileCacheForTests();
  const { home } = makeHome(t, {
    mainRedBuildSession: BUILD_SESSION,
    mainRedRepo: 'not-a-repo',
    mainRedNightlyWorkflow: 'plugin-nightly.yml',
  });
  assert.throws(() => mainRedConfig(cleanEnv(home)), /mainRedRepo/);
});

test('mivo-main-red-script.py refuses dry execution outside Cindy script protocol or without sessions.dispatch', (t) => {
  const { home } = makeHome(t);
  const noProto = spawnSync('python3', [PYTHON_SCRIPT], {
    env: cleanEnv(home),
    encoding: 'utf8',
  });
  assert.notEqual(noProto.status, 0);
  assert.match(noProto.stderr, /Cindy script/);

  const noCap = runPythonWithHost({ env: cleanEnv(home), granted: [], dispatchResponder: 'ok' });
  assert.notEqual(noCap.returncode, 0);
  assert.match(noCap.stderr, /sessions\.dispatch not granted/);
  assert.equal(noCap.dispatches.length, 0);
});

// ---- 夜间静默窗（MIVO_MAIN_RED_QUIET_HOURS / MIVO_MAIN_RED_TZ） ----

const QUIET_CHECKS_RUNS = `repos/${REPO}/actions/workflows/checks.yml/runs?branch=main&event=push&per_page=10`;
const QUIET_NIGHTLY_RUNS = `repos/${REPO}/actions/workflows/plugin-nightly.yml/runs?branch=main&per_page=10`;

function quietRoutes({ runId = 900, attempt = 1, conclusion = 'failure', headSha = SHA_RED, checksError = null } = {}) {
  return {
    [QUIET_CHECKS_RUNS]: checksError || {
      workflow_runs: [
        {
          id: runId,
          run_attempt: attempt,
          name: 'Mivo checks',
          path: '.github/workflows/checks.yml',
          event: 'push',
          head_branch: 'main',
          head_sha: headSha,
          status: 'completed',
          conclusion,
          html_url: `https://github.com/${REPO}/actions/runs/${runId}`,
          created_at: '2026-12-17T16:30:00Z',
        },
      ],
    },
    [`repos/${REPO}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`]: {
      jobs: [{ name: 'verify', status: 'completed', conclusion: conclusion === 'failure' ? 'failure' : 'success' }],
    },
    [QUIET_NIGHTLY_RUNS]: { workflow_runs: [] },
  };
}

// 上海时间 01:00（窗内）、08:29（窗内最后一分钟）、08:30（窗外首轮）。
const SH_0100 = new Date('2026-12-18T01:00:00+08:00');
const SH_0829 = new Date('2026-12-18T08:29:00+08:00');
const SH_0830 = new Date('2026-12-18T08:30:00+08:00');

test('quiet SC1: inside 00:00-08:30 the red alert is only summarized, never planned for dispatch nor marked delivered', (t) => {
  _resetProfileCacheForTests();
  _resetGhFallbackLogForTests();
  const { home, statePath } = makeHome(t);
  const env = cleanEnv(home, { GH_BIN: 'gh', MIVO_MAIN_RED_QUIET_HOURS: '00:00-08:30' });

  const plan = runMainRedCheck({ env, statePath, runner: makeRunner(quietRoutes()).runner, now: SH_0100 });
  assert.equal(plan.checks.status, 'red');
  assert.deepEqual(plan.alerts, [], 'no dispatchable alert inside quiet window');
  assert.equal(plan.suppressedAlerts.length, 1);
  assert.equal(plan.suppressedAlerts[0].kind, 'main_red');
  assert.equal(plan.quietWindow.active, true);
  assert.equal(plan.quietWindow.window, '00:00-08:30');
  assert.equal(plan.quietWindow.timeZone, 'Asia/Shanghai');
  assert.equal(plan.quietWindow.localTime, '01:00');
  assert.match(plan.quietSummary, /夜间静默窗 00:00-08:30（Asia\/Shanghai，当前 01:00）内命中 1 条告警，只告警不派发/);
  assert.deepEqual(plan.warnings, []);

  // 记为待派发：不进 sentRedKeys、不设 activeRed。
  saveState(statePath, applyQuietSuppressed(loadState(statePath), plan.suppressedAlerts, '2026-12-17T17:00:00Z'));
  const state = loadState(statePath);
  assert.deepEqual(state.checks.sentRedKeys, []);
  assert.equal(state.checks.activeRed, null);
  assert.deepEqual(state.quiet.pending.map((item) => item.key), ['checks:red:900:1']);
  assert.equal(state.quiet.pending[0].firstSuppressedAt, '2026-12-17T17:00:00Z');

  // 08:29 仍在窗内：继续只告警，待派发保留，首次抑制时间不变。
  const later = runMainRedCheck({ env, statePath, runner: makeRunner(quietRoutes()).runner, now: SH_0829 });
  assert.deepEqual(later.alerts, []);
  assert.equal(later.suppressedAlerts.length, 1);
  saveState(statePath, applyQuietSuppressed(loadState(statePath), later.suppressedAlerts, '2026-12-18T00:29:00Z'));
  const kept = loadState(statePath);
  assert.equal(kept.quiet.pending.length, 1);
  assert.equal(kept.quiet.pending[0].firstSuppressedAt, '2026-12-17T17:00:00Z');
  assert.equal(kept.quiet.pending[0].lastSuppressedAt, '2026-12-18T00:29:00Z');
  assert.deepEqual(kept.checks.sentRedKeys, []);
});

test('quiet SC2: first round after the window re-dispatches a still-red main; a recovered main clears pending without dispatch', (t) => {
  _resetProfileCacheForTests();
  _resetGhFallbackLogForTests();
  const { home, statePath } = makeHome(t);
  const env = cleanEnv(home, { GH_BIN: 'gh', MIVO_MAIN_RED_QUIET_HOURS: '00:00-08:30' });

  const night = runMainRedCheck({ env, statePath, runner: makeRunner(quietRoutes()).runner, now: SH_0100 });
  saveState(statePath, applyQuietSuppressed(loadState(statePath), night.suppressedAlerts, '2026-12-17T17:00:00Z'));

  // 08:30 白班首轮仍红：照常规划派发，打上 deferredFromQuiet，消息格式与白班一致。
  const morning = runMainRedCheck({ env, statePath, runner: makeRunner(quietRoutes()).runner, now: SH_0830 });
  assert.equal(morning.quietWindow.active, false);
  assert.equal(morning.alerts.length, 1);
  assert.equal(morning.alerts[0].kind, 'main_red');
  assert.equal(morning.alerts[0].deferredFromQuiet, true);
  assert.match(morning.alerts[0].message, /^\[事故\] Mivo main 变红 fdb209bc/);
  assert.deepEqual(morning.suppressedAlerts, []);
  assert.deepEqual(morning.quietPendingClear, []);
  saveState(statePath, applyDeliveredAlerts(loadState(statePath), morning.alerts, '2026-12-18T00:30:00Z'));
  const delivered = loadState(statePath);
  assert.deepEqual(delivered.checks.sentRedKeys, ['900:1']);
  assert.equal(delivered.checks.activeRed.runId, 900);
  assert.deepEqual(delivered.quiet.pending, [], 'pending entry is removed once delivered');

  // 下一轮仍红：照旧按运行号去重，不重复派发。
  const again = runMainRedCheck({ env, statePath, runner: makeRunner(quietRoutes()).runner, now: SH_0830 });
  assert.deepEqual(again.alerts, []);

  // 另一份状态：夜里抑制后 main 已转绿，白班首轮不派发，只把待派发清掉。
  const other = makeHome(t);
  const env2 = cleanEnv(other.home, { GH_BIN: 'gh', MIVO_MAIN_RED_QUIET_HOURS: '00:00-08:30' });
  const night2 = runMainRedCheck({ env: env2, statePath: other.statePath, runner: makeRunner(quietRoutes()).runner, now: SH_0100 });
  saveState(other.statePath, applyQuietSuppressed(loadState(other.statePath), night2.suppressedAlerts, '2026-12-17T17:00:00Z'));
  const recovered = runMainRedCheck({
    env: env2,
    statePath: other.statePath,
    runner: makeRunner(quietRoutes({ runId: 901, conclusion: 'success', headSha: SHA_GREEN })).runner,
    now: SH_0830,
  });
  assert.equal(recovered.checks.status, 'green');
  assert.deepEqual(recovered.alerts, [], 'no green alert because the suppressed red was never dispatched');
  assert.deepEqual(recovered.quietPendingClear, ['checks:red:900:1']);
});

test('quiet: GitHub read error after the window keeps pending instead of clearing it', (t) => {
  _resetProfileCacheForTests();
  _resetGhFallbackLogForTests();
  const { home, statePath } = makeHome(t);
  const env = cleanEnv(home, { GH_BIN: 'gh', MIVO_MAIN_RED_QUIET_HOURS: '00:00-08:30' });
  const night = runMainRedCheck({ env, statePath, runner: makeRunner(quietRoutes()).runner, now: SH_0100 });
  saveState(statePath, applyQuietSuppressed(loadState(statePath), night.suppressedAlerts, '2026-12-17T17:00:00Z'));

  const broken = runMainRedCheck({
    env,
    statePath,
    runner: makeRunner(quietRoutes({ checksError: new Error('gh api 502') })).runner,
    now: SH_0830,
  });
  assert.equal(broken.checks.status, 'error');
  assert.deepEqual(broken.alerts, []);
  assert.deepEqual(broken.quietPendingClear, [], 'pending must survive a failed read');
});

test('quiet: cross-midnight window boundaries and time zone handling', () => {
  const at = (iso, hours, tz) => evaluateQuietWindow({
    env: { MIVO_MAIN_RED_QUIET_HOURS: hours, ...(tz ? { MIVO_MAIN_RED_TZ: tz } : {}) },
    now: new Date(iso),
  });
  // 00:00-08:30（Asia/Shanghai 默认时区）：起点含、终点不含。
  assert.equal(at('2026-12-17T23:59:00+08:00', '00:00-08:30').active, false);
  assert.equal(at('2026-12-18T00:00:00+08:00', '00:00-08:30').active, true);
  assert.equal(at('2026-12-18T08:29:59+08:00', '00:00-08:30').active, true);
  assert.equal(at('2026-12-18T08:30:00+08:00', '00:00-08:30').active, false);
  // 跨午夜 22:00-06:00。
  assert.equal(at('2026-12-17T21:59:00+08:00', '22:00-06:00').active, false);
  assert.equal(at('2026-12-17T22:00:00+08:00', '22:00-06:00').active, true);
  assert.equal(at('2026-12-17T23:59:00+08:00', '22:00-06:00').active, true);
  assert.equal(at('2026-12-18T00:00:00+08:00', '22:00-06:00').active, true);
  assert.equal(at('2026-12-18T05:59:00+08:00', '22:00-06:00').active, true);
  assert.equal(at('2026-12-18T06:00:00+08:00', '22:00-06:00').active, false);
  assert.equal(at('2026-12-18T12:00:00+08:00', '22:00-06:00').active, false);
  // 同一时刻按时区换算：上海 01:00 = UTC 17:00（前一天）。
  assert.equal(at('2026-12-18T01:00:00+08:00', '00:00-08:30').localTime, '01:00');
  assert.equal(at('2026-12-18T01:00:00+08:00', '00:00-08:30', 'UTC').active, false);
  assert.equal(at('2026-12-18T01:00:00+08:00', '00:00-08:30', 'UTC').localTime, '17:00');
  assert.equal(at('2026-12-18T01:00:00+08:00', '16:00-18:00', 'UTC').active, true);
  // 单数字小时与空白也接受，并规范成 HH:MM。
  assert.deepEqual(parseQuietHours(' 0:00 - 8:30 '), { startMinutes: 0, endMinutes: 510, label: '00:00-08:30' });
});

test('quiet: empty or invalid configuration falls back to normal dispatch with a warning and never throws', (t) => {
  _resetProfileCacheForTests();
  _resetGhFallbackLogForTests();

  // 未配置：输出与原来完全一致（不带任何静默字段）。
  const { home, statePath } = makeHome(t);
  for (const hours of [undefined, '', '   ']) {
    const env = cleanEnv(home, { GH_BIN: 'gh', ...(hours === undefined ? {} : { MIVO_MAIN_RED_QUIET_HOURS: hours }) });
    const plan = runMainRedCheck({ env, statePath, runner: makeRunner(quietRoutes()).runner, now: SH_0100 });
    assert.equal(plan.alerts.length, 1);
    for (const key of ['quietWindow', 'suppressedAlerts', 'quietPendingClear', 'quietSummary', 'warnings']) {
      assert.equal(Object.hasOwn(plan, key), false, `unconfigured plan must not carry ${key}`);
    }
  }

  const invalid = [
    ['abc', null, /MIVO_MAIN_RED_QUIET_HOURS 无效/],
    ['25:00-08:30', null, /超出范围/],
    ['00:00-08:60', null, /超出范围/],
    ['08:30-08:30', null, /起止时刻相同/],
    ['00:00-08:30-09:00', null, /格式须为 HH:MM-HH:MM/],
    ['00:00-08:30', 'Mars/Olympus', /MIVO_MAIN_RED_TZ 无效/],
  ];
  for (const [hours, tz, pattern] of invalid) {
    const env = cleanEnv(home, {
      GH_BIN: 'gh',
      MIVO_MAIN_RED_QUIET_HOURS: hours,
      ...(tz ? { MIVO_MAIN_RED_TZ: tz } : {}),
    });
    let plan;
    assert.doesNotThrow(() => {
      plan = runMainRedCheck({ env, statePath, runner: makeRunner(quietRoutes()).runner, now: SH_0100 });
    }, `config ${hours}/${tz} must not throw`);
    assert.equal(plan.alerts.length, 1, `config ${hours}/${tz} must fall back to dispatch`);
    assert.equal(plan.alerts[0].kind, 'main_red');
    assert.deepEqual(plan.suppressedAlerts, []);
    assert.equal(plan.quietWindow.active, false);
    assert.equal(plan.warnings.length, 1);
    assert.match(plan.warnings[0], pattern);
    assert.match(plan.warnings[0], /照常派发/);
  }

  // 已损坏的 quiet 状态字段也不会让巡检崩溃。
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, checks: {}, nightly: {}, quiet: { pending: 'oops', lastSuppressedAt: 7 } }));
  const env = cleanEnv(home, { GH_BIN: 'gh', MIVO_MAIN_RED_QUIET_HOURS: '00:00-08:30' });
  const plan = runMainRedCheck({ env, statePath, runner: makeRunner(quietRoutes()).runner, now: SH_0100 });
  assert.equal(plan.suppressedAlerts.length, 1);
});

function hhmm(minutes) {
  const m = ((minutes % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

// 以当前 UTC 时刻为中心构造窗口，供 Python 端到端（子进程取真实时间）使用；两小时宽，跨午夜也成立。
function windowAroundNow({ inside }) {
  const now = new Date();
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return inside
    ? `${hhmm(minutes - 60)}-${hhmm(minutes + 60)}`
    : `${hhmm(minutes + 120)}-${hhmm(minutes + 240)}`;
}

function writeQuietFixture(fixtureFile, opts) {
  fs.writeFileSync(fixtureFile, JSON.stringify({ routes: quietRoutes(opts) }));
}

test('quiet SC1/SC2 via mivo-main-red-script.py: suppress without sessions.dispatch, then re-dispatch after the window', (t) => {
  const { root, home, statePath } = makeHome(t);
  const ghLog = path.join(root, 'gh.jsonl');
  const fixtureFile = path.join(root, 'fixture.json');
  const fakeGhApp = path.join(root, 'bin', 'gh-app');
  writeQuietFixture(fixtureFile, {});
  writeFakeGh(fakeGhApp, { logFile: ghLog, fixtureFile, requireApp: 'PraiseWatch' });
  const base = { GH_APP_BIN: fakeGhApp, MIVO_MAIN_RED_STATE_FILE: statePath, MIVO_MAIN_RED_TZ: 'UTC' };

  // 1) 窗内：零派发、退出 0、回执标注 quiet_window_suppressed，状态只记待派发。
  const quiet = runPythonWithHost({
    env: cleanEnv(home, { ...base, MIVO_MAIN_RED_QUIET_HOURS: windowAroundNow({ inside: true }) }),
    dispatchResponder: 'ok',
  });
  assert.equal(quiet.returncode, 0, quiet.stderr);
  assert.equal(quiet.dispatches.length, 0, 'sessions.dispatch must not be called inside quiet window');
  const receipt1 = JSON.parse(quiet.complete.resultText);
  assert.equal(receipt1.quiet_window_suppressed, true);
  assert.deepEqual(receipt1.suppressed, ['checks:red:900:1']);
  assert.deepEqual(receipt1.delivered, []);
  assert.equal(receipt1.quietWindow.active, true);
  assert.match(quiet.stderr, /只告警不派发/);
  const s1 = loadState(statePath);
  assert.deepEqual(s1.checks.sentRedKeys, []);
  assert.equal(s1.checks.activeRed, null);
  assert.deepEqual(s1.quiet.pending.map((item) => item.key), ['checks:red:900:1']);

  // 2) 窗外首轮仍红：补派 1 条，待派发清空，按已派发去重。
  const morning = runPythonWithHost({
    env: cleanEnv(home, { ...base, MIVO_MAIN_RED_QUIET_HOURS: windowAroundNow({ inside: false }) }),
    dispatchResponder: 'ok',
  });
  assert.equal(morning.returncode, 0, morning.stderr);
  assert.equal(morning.dispatches.length, 1);
  assert.equal(morning.dispatches[0].target_session_id, BUILD_SESSION);
  assert.match(morning.dispatches[0].message, /^\[事故\] Mivo main 变红 fdb209bc/);
  const receipt2 = JSON.parse(morning.complete.resultText);
  assert.equal(receipt2.quiet_window_suppressed, false);
  assert.deepEqual(receipt2.deferredDelivered, ['checks:red:900:1']);
  const s2 = loadState(statePath);
  assert.deepEqual(s2.checks.sentRedKeys, ['900:1']);
  assert.deepEqual(s2.quiet.pending, []);
});

test('quiet SC2 via mivo-main-red-script.py: main recovered before the window ends clears pending and dispatches nothing', (t) => {
  const { root, home, statePath } = makeHome(t);
  const ghLog = path.join(root, 'gh.jsonl');
  const fixtureFile = path.join(root, 'fixture.json');
  const fakeGhApp = path.join(root, 'bin', 'gh-app');
  writeQuietFixture(fixtureFile, {});
  writeFakeGh(fakeGhApp, { logFile: ghLog, fixtureFile, requireApp: 'PraiseWatch' });
  const base = { GH_APP_BIN: fakeGhApp, MIVO_MAIN_RED_STATE_FILE: statePath, MIVO_MAIN_RED_TZ: 'UTC' };

  const quiet = runPythonWithHost({
    env: cleanEnv(home, { ...base, MIVO_MAIN_RED_QUIET_HOURS: windowAroundNow({ inside: true }) }),
    dispatchResponder: 'ok',
  });
  assert.equal(quiet.returncode, 0, quiet.stderr);
  assert.equal(loadState(statePath).quiet.pending.length, 1);

  writeQuietFixture(fixtureFile, { runId: 901, conclusion: 'success', headSha: SHA_GREEN });
  const morning = runPythonWithHost({
    env: cleanEnv(home, { ...base, MIVO_MAIN_RED_QUIET_HOURS: windowAroundNow({ inside: false }) }),
    dispatchResponder: 'ok',
  });
  assert.equal(morning.returncode, 0, morning.stderr);
  assert.equal(morning.dispatches.length, 0);
  const receipt = JSON.parse(morning.complete.resultText);
  assert.deepEqual(receipt.quietPendingCleared, ['checks:red:900:1']);
  const state = loadState(statePath);
  assert.deepEqual(state.quiet.pending, []);
  assert.deepEqual(state.checks.sentRedKeys, []);
  assert.equal(state.checks.activeRed, null);
});

test('quiet via mivo-main-red-script.py: invalid quiet hours exits 0, warns, and dispatches as before; unconfigured receipt is unchanged', (t) => {
  const { root, home, statePath } = makeHome(t);
  const ghLog = path.join(root, 'gh.jsonl');
  const fixtureFile = path.join(root, 'fixture.json');
  const fakeGhApp = path.join(root, 'bin', 'gh-app');
  writeQuietFixture(fixtureFile, {});
  writeFakeGh(fakeGhApp, { logFile: ghLog, fixtureFile, requireApp: 'PraiseWatch' });
  const base = { GH_APP_BIN: fakeGhApp, MIVO_MAIN_RED_STATE_FILE: statePath };

  const bad = runPythonWithHost({
    env: cleanEnv(home, { ...base, MIVO_MAIN_RED_QUIET_HOURS: 'nightly please' }),
    dispatchResponder: 'ok',
  });
  assert.equal(bad.returncode, 0, bad.stderr);
  assert.equal(bad.dispatches.length, 1);
  assert.match(bad.stderr, /MIVO_MAIN_RED_QUIET_HOURS 无效/);
  const receipt = JSON.parse(bad.complete.resultText);
  assert.equal(receipt.quiet_window_suppressed, false);
  assert.equal(receipt.warnings.length, 1);
  assert.deepEqual(loadState(statePath).checks.sentRedKeys, ['900:1']);

  // 未配置：回执字段集合与原来一致。
  const other = makeHome(t);
  const plain = runPythonWithHost({
    env: cleanEnv(other.home, { GH_APP_BIN: fakeGhApp, MIVO_MAIN_RED_STATE_FILE: other.statePath }),
    dispatchResponder: 'ok',
  });
  assert.equal(plain.returncode, 0, plain.stderr);
  assert.equal(plain.dispatches.length, 1);
  const plainReceipt = JSON.parse(plain.complete.resultText);
  assert.deepEqual(Object.keys(plainReceipt).sort(), [
    'branch', 'checks', 'delivered', 'dispatchErrors', 'errors', 'nightly', 'planned', 'repo',
  ]);
});
