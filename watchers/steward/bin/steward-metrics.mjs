import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareLegacy } from './compare-legacy.mjs';
import { createGithubClient } from './github.mjs';
import {
  calculateMetrics, judgeGithubRed, parseFlags, readMetrics, repairPushTargets, timeWindow,
} from './metrics.mjs';
import { loadProfile, REPO } from './profile.mjs';

export async function main(args, {
  env = process.env, readChecks, maxReads, output = console.log, log = console.error,
} = {}) {
  try {
    const flags = parseFlags(args, ['since', 'until', 'repo', 'baseline', 'legacy-label', 'current-label'], ['github']);
    timeWindow(flags.since, flags.until);
    if (flags.repo && !REPO.test(flags.repo)) throw new Error('--repo 必须是 owner/repo');
    const profile = loadProfile({ env, log });
    const data = readMetrics(profile.stateDir);
    let legacy;
    if (flags.baseline) {
      legacy = JSON.parse(fs.readFileSync(flags.baseline, 'utf8'));
      if (!legacy.window || !legacy.pushedDurationMinutes || !Object.hasOwn(legacy, 'pushedWithLaterPushRatio')) {
        throw new Error('--baseline 需使用新版 baseline-legacy.mjs 的输出');
      }
      timeWindow(legacy.window.since, legacy.window.until ?? undefined);
    }
    let githubRed;
    if (flags.github) {
      let read = readChecks;
      if (!read) {
        const client = createGithubClient(profile.github, { env });
        read = (repo, sha) => client.getCommitChecks(repo, sha, profile.policies[repo.toLowerCase()]);
      }
      const targets = repairPushTargets(data, flags);
      const result = await judgeGithubRed(targets, { readChecks: read, maxReads });
      githubRed = {
        verdicts: new Map(targets.map(({ key }, index) => [key, result.verdicts[index]])),
        githubReadFailures: result.githubReadFailures,
        githubReadLimitReached: result.githubReadLimitReached,
      };
    }
    const metrics = calculateMetrics(data, { ...flags, githubRed });
    if (!legacy) {
      output(JSON.stringify(metrics));
    } else {
      output(compareLegacy(legacy, metrics, {
        since: flags.since, until: flags.until,
        legacyLabel: flags['legacy-label'] ?? '旧版', currentLabel: flags['current-label'] ?? '新版',
      }));
    }
    return 0;
  } catch (error) {
    log(`steward-metrics: ${error.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
