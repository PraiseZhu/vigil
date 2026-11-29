import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadProfile } from './bin/profile.mjs';

const example = fileURLToPath(new URL('../../config/examples/steward.profile.example.json', import.meta.url));
const command = fileURLToPath(new URL('./bin/steward-follower-session.mjs', import.meta.url));
const followerSession = {
  agentKind: 'codex', model: 'example-model', effort: 'xhigh',
  providerDeviceIds: ['example-primary', 'example-fallback'],
};

function profileFile(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steward-follower-session-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'profile.json');
  return (session) => {
    fs.writeFileSync(file, JSON.stringify({
      authors: ['ExampleUser'], repos: ['example-org/example-repo'], stateDir: 'state', followerSession: session,
    }));
    return file;
  };
}

test('505 SC1: loadProfile rejects missing and invalid follower session fields by name', (t) => {
  const write = profileFile(t);
  for (const invalid of [undefined, null, '', [], 'default']) {
    assert.throws(() => loadProfile({ file: write(invalid) }), /「followerSession」/);
  }
  const invalidFields = {
    agentKind: ['', 'unknown-agent'],
    model: ['', '  ', 42],
    effort: ['', 'auto'],
    providerDeviceIds: [[], [''], ['example-primary', '  '], ['example-primary', 42], 'example-primary'],
  };
  for (const [key, values] of Object.entries(invalidFields)) {
    for (const value of [undefined, ...values]) {
      const file = write({ ...followerSession, [key]: value });
      assert.throws(() => loadProfile({ file }), new RegExp(`「followerSession\\.${key}」`));
    }
  }
});

test('505 SC1: loadProfile preserves all four follower session values and gateway order', (t) => {
  const write = profileFile(t);
  for (const effort of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
    const settings = { ...followerSession, effort };
    assert.deepEqual(loadProfile({ file: write(settings) }).followerSession, settings);
  }
});

test('505 SC2: loadProfile reads runnable follower session settings from the public example', () => {
  assert.deepEqual(loadProfile({ file: example }).followerSession, {
    agentKind: 'claude-code', model: 'claude-sonnet-5-5', effort: 'high',
    providerDeviceIds: ['example-primary', 'example-fallback'],
  });
});

test('505 SC4: reader prints only the configured route and rejects invalid config without output', (t) => {
  const write = profileFile(t);
  const run = (settings) => spawnSync(process.execPath, [command], {
    env: { STEWARD_PROFILE: write(settings) }, encoding: 'utf8', timeout: 10000,
  });
  const success = run(followerSession);
  assert.equal(success.status, 0, success.stderr);
  assert.equal(success.stderr, '');
  assert.deepEqual(JSON.parse(success.stdout), followerSession);
  const failure = run({ ...followerSession, providerDeviceIds: [] });
  assert.notEqual(failure.status, 0);
  assert.equal(failure.stdout, '');
  assert.match(failure.stderr, /「followerSession\.providerDeviceIds」/);
});
