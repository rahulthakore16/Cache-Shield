import {
  REPO_EDIT_WINDOW_MS,
  type HostPlatform,
  type PresenceEstimate,
  type PresenceSignals,
} from './types';

const WINDOWS_LAST_INPUT_SCRIPT =
  'Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; } public static class IdleCheck { [DllImport(\\"user32.dll\\")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii); public static uint GetIdleMs() { LASTINPUTINFO lii = new LASTINPUTINFO(); lii.cbSize = (uint)Marshal.SizeOf(lii); return GetLastInputInfo(ref lii) ? ((uint)Environment.TickCount - lii.dwTime) : 0; } }"; [IdleCheck]::GetIdleMs()';

/**
 * Returns a fixed argv array for querying OS HID idle time without invoking a shell.
 * Returns null if the host platform has no supported idle probe.
 */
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
    case 'unknown':
    default:
      return null;
  }
}

/**
 * Parses OS HID idle time in milliseconds from the stdout of the platform command.
 * Gracefully returns null on non-zero exit codes or unparseable output.
 */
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

/**
 * Computes return probability pReturn (0.0 - 1.0) from active work, recent repo edits,
 * and OS HID idle time (with graceful fallback when HID probing is unavailable).
 */
export function computePresenceProbability(signals: PresenceSignals): PresenceEstimate {
  const isShielded =
    signals.inFlightSubagents > 0 ||
    signals.inFlightLongTools > 0 ||
    signals.trackedAgentCount > 0;

  const hasRecentRepoEdit =
    signals.latestRepoEditMtimeMs !== null &&
    Number.isFinite(signals.latestRepoEditMtimeMs) &&
    signals.now - signals.latestRepoEditMtimeMs >= 0 &&
    signals.now - signals.latestRepoEditMtimeMs < REPO_EDIT_WINDOW_MS;

  if (signals.turnActive || isShielded) {
    return {
      pReturn: 1.0,
      reason: 'active-work',
      isShielded,
      hasRecentRepoEdit,
    };
  }

  if (hasRecentRepoEdit) {
    return {
      pReturn: 0.85,
      reason: 'recent-repo-edit',
      isShielded: false,
      hasRecentRepoEdit: true,
    };
  }

  if (
    signals.hidIdleMs !== null &&
    Number.isFinite(signals.hidIdleMs) &&
    signals.hidIdleMs >= 0
  ) {
    if (signals.hidIdleMs < 60_000) {
      return {
        pReturn: 0.65,
        reason: 'hid-active',
        isShielded: false,
        hasRecentRepoEdit: false,
      };
    }
    if (signals.hidIdleMs < 300_000) {
      return {
        pReturn: 0.30,
        reason: 'hid-idle',
        isShielded: false,
        hasRecentRepoEdit: false,
      };
    }
    if (signals.hidIdleMs < 600_000) {
      return {
        pReturn: 0.12,
        reason: 'hid-idle',
        isShielded: false,
        hasRecentRepoEdit: false,
      };
    }
    return {
      pReturn: 0.02,
      reason: 'hid-afk',
      isShielded: false,
      hasRecentRepoEdit: false,
    };
  }

  const sinceUserActivity =
    signals.lastUserActivityAt !== null
      ? Math.max(0, signals.now - signals.lastUserActivityAt)
      : null;

  if (sinceUserActivity === null) {
    return {
      pReturn: 0.30,
      reason: 'fallback',
      isShielded: false,
      hasRecentRepoEdit: false,
    };
  }

  if (sinceUserActivity < 300_000) {
    return {
      pReturn: 0.45,
      reason: 'fallback',
      isShielded: false,
      hasRecentRepoEdit: false,
    };
  }

  if (sinceUserActivity < 600_000) {
    return {
      pReturn: 0.15,
      reason: 'fallback',
      isShielded: false,
      hasRecentRepoEdit: false,
    };
  }

  return {
    pReturn: 0.02,
    reason: 'fallback',
    isShielded: false,
    hasRecentRepoEdit: false,
  };
}
