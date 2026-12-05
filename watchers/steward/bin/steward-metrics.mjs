import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareLegacy } from './compare-legacy.mjs';
import { calculateMetrics, parseFlags, readMetrics, timeWindow } from './metrics.mjs';
import { loadProfile, REPO } from './profile.mjs';

export function main(args, { env = process.env, output = console.log, log = console.error } = {}) {
  try {
    const flags = parseFlags(args, ['since', 'until', 'repo', 'baseline', 'legacy-label', 'current-label']);
    timeWindow(flags.since, flags.until);
    if (flags.repo && !REPO.test(flags.repo)) throw new Error('--repo 必须是 owner/repo');
    const { stateDir } = loadProfile({ env });
    const metrics = calculateMetrics(readMetrics(stateDir), flags);
    if (!flags.baseline) {
      output(JSON.stringify(metrics));
    } else {
      const legacy = JSON.parse(fs.readFileSync(flags.baseline, 'utf8'));
      if (!legacy.window || !legacy.pushedDurationMinutes || !Object.hasOwn(legacy, 'pushedWithLaterPushRatio')) {
        throw new Error('--baseline 需使用新版 baseline-legacy.mjs 的输出');
      }
      timeWindow(legacy.window.since, legacy.window.until ?? undefined);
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
  process.exitCode = main(process.argv.slice(2));
}
