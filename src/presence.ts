import {
  REPO_EDIT_WINDOW_MS,
  type HostPlatform,
  type PresenceEstimate,
  type PresenceSignals,
} from './types';

const WINDOWS_LAST_INPUT_SCRIPT =
  'Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; } public static class IdleCheck { [DllImport(\\"user32.dll\\")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii); public static uint GetIdleMs() { LASTINPUTINFO lii = new LASTINPUTINFO(); lii.cbSize = (uint)Marshal.SizeOf(lii); return GetLastInputInfo(ref lii) ? ((uint)Environment.TickCount - lii.dwTime) : 0; } }"; [IdleCheck]::GetIdleMs()';

// Fixed argv avoids a shell; unsupported platforms return null.
export function getHidIdleCommand(platform: HostPlatform): readonly string[] | null {
  switch (platform) {
    case 'macos':
      return ['ioreg', '-c', 'IOHIDSystem'];
    case 'linux':
      return ['xprintidle'];
    case 'windows':
    case 'wsl':
      return [
        'powershell.exe',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        WINDOWS_LAST_INPUT_SCRIPT,
      ];
    default:
      return null;  }
}

// macOS reports HIDIdleTime in nanoseconds; the other probes report milliseconds.
export function parseHidIdleMs(
  platform: HostPlatform,
  stdout: string,
  exitCode: number,
): number | null {
  if (exitCode !== 0 || stdout.trim() === '') {
    return null;
  }

  if (platform === 'macos') {
    const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(stdout);
    if (!match || !match[1]) return null;
    const ns = Number(match[1]);
    if (!Number.isFinite(ns) || ns < 0) return null;
    return Math.floor(ns / 1_000_000);
  }

  if (platform === 'linux' || platform === 'windows' || platform === 'wsl') {
    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const lastLine = lines[lines.length - 1];
    if (!lastLine || !/^\d+$/.test(lastLine)) return null;
    const ms = Number(lastLine);
    if (!Number.isFinite(ms) || ms < 0) return null;
    return ms;
  }

  return null;
}

function estimate(
  pReturn: number,
  isShielded = false,
  hasRecentRepoEdit = false,
): PresenceEstimate {
  return { pReturn, isShielded, hasRecentRepoEdit };
}

export function computePresenceProbability(signals: PresenceSignals): PresenceEstimate {
  const isShielded =
    signals.inFlightSubagents > 0 ||
    signals.inFlightLongTools > 0 ||
    signals.trackedAgentCount > 0;

  const hasRecentRepoEdit =
    signals.latestRepoEditMtimeMs !== null &&
    signals.now - signals.latestRepoEditMtimeMs >= 0 &&
    signals.now - signals.latestRepoEditMtimeMs < REPO_EDIT_WINDOW_MS;

  if (signals.turnActive || isShielded) {
    return estimate(1.0, isShielded, hasRecentRepoEdit);
  }

  if (hasRecentRepoEdit) {
    return estimate(0.85, false, true);
  }

  const hidIdleMs = signals.hidIdleMs;
  if (hidIdleMs !== null) {
    if (hidIdleMs < 60_000) return estimate(0.65);
    if (hidIdleMs < 300_000) return estimate(0.30);
    if (hidIdleMs < 600_000) return estimate(0.12);
    return estimate(0.02);
  }

  const sinceUserActivity =
    signals.lastUserActivityAt !== null
      ? Math.max(0, signals.now - signals.lastUserActivityAt)
      : null;

  if (sinceUserActivity === null) return estimate(0.30);
  if (sinceUserActivity < 300_000) return estimate(0.45);
  if (sinceUserActivity < 600_000) return estimate(0.15);
  return estimate(0.02);
}
