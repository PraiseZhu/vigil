import { spawnSync } from 'node:child_process';

function normalizeEntry(entry) {
  if (typeof entry === 'string' && entry.trim()) return { kind: 'single', command: entry };
  if (entry && typeof entry === 'object' && !Array.isArray(entry)
    && typeof entry.host === 'string' && entry.host.trim()) {
    const cindy = typeof entry.cindy === 'string' && entry.cindy.trim() ? entry.cindy : null;
    return { kind: 'split', host: entry.host, cindy };
  }
  return null;
}

function configuredEntry(profile, device, env) {
  const commands = profile?.presence?.commands ?? profile?.presence;
  if (commands && typeof commands === 'object' && !Array.isArray(commands) && Object.hasOwn(commands, device)) {
    return normalizeEntry(commands[device]);
  }
  if (typeof profile?.presenceCommand === 'string' && profile.presenceCommand.trim()) {
    return { kind: 'single', command: profile.presenceCommand };
  }
  if (typeof env?.STEWARD_PRESENCE_COMMAND === 'string' && env.STEWARD_PRESENCE_COMMAND.trim()) {
    return { kind: 'single', command: env.STEWARD_PRESENCE_COMMAND };
  }
  return null;
}

function runShellCommand({ command, device, env, run, timeoutMs }) {
  const expanded = command.replaceAll('{device}', '$STEWARD_PRESENCE_DEVICE');
  const result = run('/bin/sh', ['-c', expanded], {
    env: { ...env, STEWARD_PRESENCE_DEVICE: device },
    stdio: 'ignore', timeout: timeoutMs, windowsHide: true,
  });
  return result?.error === undefined && result?.status === 0;
}

export function probeDevicePresence({
  device, command, profile, env = process.env, run = spawnSync, timeoutMs = 5_000,
} = {}) {
  if (typeof device !== 'string' || !device) {
    return { configured: false, state: 'unconfigured', available: false, hostAvailable: null, cindyAvailable: null };
  }
  const entry = command !== undefined ? normalizeEntry(command) : configuredEntry(profile, device, env);
  if (!entry) {
    return { configured: false, state: 'unconfigured', available: false, hostAvailable: null, cindyAvailable: null };
  }
  if (entry.kind === 'single') {
    const ok = runShellCommand({ command: entry.command, device, env, run, timeoutMs });
    return {
      configured: true, state: ok ? 'host_only' : 'offline',
      available: ok, hostAvailable: ok, cindyAvailable: ok ? null : false,
    };
  }
  const hostOk = runShellCommand({ command: entry.host, device, env, run, timeoutMs });
  if (!hostOk) {
    return { configured: true, state: 'offline', available: false, hostAvailable: false, cindyAvailable: false };
  }
  if (!entry.cindy) {
    return { configured: true, state: 'host_only', available: true, hostAvailable: true, cindyAvailable: null };
  }
  const cindyOk = runShellCommand({ command: entry.cindy, device, env, run, timeoutMs });
  return {
    configured: true, state: cindyOk ? 'online' : 'cindy_offline',
    available: cindyOk, hostAvailable: true, cindyAvailable: cindyOk,
  };
}

export function probePresence(options = {}) {
  return probeDevicePresence(options).available;
}

export const isPresent = probePresence;
