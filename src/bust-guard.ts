import { computeRemainingTtlMs, computeRewritePenaltyUsd } from './ev-math';
import type {
  BustWarning,
  CacheShieldConfig,
  CacheShieldState,
  DriftCheckResult,
  GuardCheckResult,
} from './types';
import { formatDurationShort, formatTokenCount, formatUsd } from './ui-format';

export const GUARDED_COMMANDS = ['model', 'mcp', 'clear', 'rewind'] as const;

export type GuardedCommand = (typeof GUARDED_COMMANDS)[number];

export const GUARD_PROCEED_OPTION = 'Proceed anyway';
export const GUARD_CANCEL_OPTION = 'Cancel';
export const GUARD_CANCELLED_TEXT = 'Cancelled by CacheShield — cache preserved.';

export function isGuardedCommand(command: string): command is GuardedCommand {
  const normalized = command.trim().toLowerCase().replace(/^\//, '');
  return (
    normalized === 'model' ||
    normalized === 'mcp' ||
    normalized === 'clear' ||
    normalized === 'rewind'
  );
}

export function evaluateCommandGuard(
  command: string,
  state: CacheShieldState,
  config: CacheShieldConfig,
  now: number,
): GuardCheckResult {
  const normalized = command.trim().toLowerCase().replace(/^\//, '');
  const remainingMs = computeRemainingTtlMs(state, now);
  const penaltyUsd = computeRewritePenaltyUsd(state.cachedTokens, state.model, state.ttlMs);

  const shouldGuard =
    config.enabled &&
    config.guardEnabled &&
    isGuardedCommand(normalized) &&
    remainingMs > 0 &&
    state.cachedTokens >= config.guardMinTokens;

  const question = `/${normalized} will invalidate ~${formatTokenCount(state.cachedTokens)} cached tokens (~${formatUsd(penaltyUsd)} rewrite penalty, ${formatDurationShort(remainingMs)} TTL left). Continue?`;

  return {
    shouldGuard,
    command: normalized,
    cachedTokens: state.cachedTokens,
    remainingMs,
    penaltyUsd,
    question,
  };
}

export function evaluatePrefixDrift(
  state: CacheShieldState,
  config: CacheShieldConfig,
  now: number,
  nextClaudeMdHash: string | null,
  nextToolsHash: string | null,
): DriftCheckResult {
  const remainingMs = computeRemainingTtlMs(state, now);
  const isWarm = config.enabled && remainingMs > 0 && state.cachedTokens >= config.minTokens;

  const claudeMdChanged =
    state.claudeMdHash !== null &&
    nextClaudeMdHash !== null &&
    nextClaudeMdHash !== state.claudeMdHash;

  const toolsChanged =
    state.toolsHash !== null &&
    nextToolsHash !== null &&
    nextToolsHash !== state.toolsHash;

  if (!isWarm || (!claudeMdChanged && !toolsChanged)) {
    return {
      changed: false,
      warning: state.bustWarning,
      shouldLog: false,
    };
  }

  const source: BustWarning['source'] =
    claudeMdChanged && toolsChanged ? 'both' : claudeMdChanged ? 'claude-md' : 'tools';

  const rewriteCostUsd = computeRewritePenaltyUsd(state.cachedTokens, state.model, state.ttlMs);
  const tokensLabel = formatTokenCount(state.cachedTokens);
  const costLabel = formatUsd(rewriteCostUsd);

  const subject =
    source === 'both'
      ? 'CLAUDE.md & tool list changed'
      : source === 'claude-md'
        ? 'CLAUDE.md changed'
        : 'Tool list changed';

  const summary = `${subject} — next turn will rewrite ~${tokensLabel} tokens (${costLabel})`;
  const fingerprint = `${source}:${nextClaudeMdHash ?? 'none'}:${nextToolsHash ?? 'none'}`;

  const warning: BustWarning = {
    source,
    summary,
    fingerprint,
    rewriteTokens: state.cachedTokens,
    rewriteCostUsd,
    detectedAt: now,
  };

  return {
    changed: true,
    warning,
    shouldLog: fingerprint !== state.lastLoggedBustFingerprint,
  };
}
