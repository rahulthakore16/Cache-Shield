import {
  computeLeadMs,
  computeRemainingTtlMs,
  computeRewritePenaltyUsd,
  getModelPricing,
  getWriteMultiplier,
} from './ev-math';
import {
  TTL_1H_MS,
  type CacheShieldConfig,
  type CacheShieldState,
  type LifetimeStats,
} from './types';

export interface AbovePromptBandView {
  text: string;
  color: 'warning' | 'claude' | 'success' | 'subtle';
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return `${Math.round(tokens)}`;
}

export function formatDurationShort(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const totalSeconds = Math.ceil(ms / 1_000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h${String(minutes).padStart(2, '0')}m`;
  }
  if (minutes > 0) {
    return `${minutes}m${String(seconds).padStart(2, '0')}s`;
  }
  return `${seconds}s`;
}

export function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '$0.00';
  return `$${amount.toFixed(2)}`;
}

export function formatTtlLabel(ttlMs: number): string {
  return ttlMs >= TTL_1H_MS ? '1h' : '5m';
}

export function formatStatusLine(
  state: CacheShieldState,
  config: CacheShieldConfig,
  now: number,
): string | undefined {
  if (!config.enabled) return undefined;

  const remainingMs = computeRemainingTtlMs(state, now);
  if (state.phase === 'COMPACT_PENDING') {
    return `🗜 Compacting ${formatTokenCount(state.cachedTokens)} warm`;
  }
  if (remainingMs <= 0 || state.cachedTokens < config.minTokens) {
    return undefined;
  }

  const tokens = formatTokenCount(state.cachedTokens);
  const ttl = formatDurationShort(remainingMs);
  const isShielded =
    state.phase === 'SUBAGENT_SHIELD' ||
    state.inFlightSubagents > 0 ||
    state.inFlightLongTools > 0 ||
    state.trackedAgentIds.length > 0;

  if (isShielded) {
    return `🛡 ${tokens} · ${ttl}`;
  }
  if (state.phase === 'COOLED_DOWN') {
    return `❄ ${tokens} · disarmed`;
  }
  return `☕ ${tokens} · ${ttl}`;
}

export function formatAbovePromptBand(
  state: CacheShieldState,
  config: CacheShieldConfig,
  now: number,
): AbovePromptBandView | null {
  if (!config.enabled) {
    return null;
  }

  const remainingMs = computeRemainingTtlMs(state, now);

  if (state.bustWarning !== null) {
    return {
      text: `⚠ ${state.bustWarning.summary}`,
      color: 'warning',
    };
  }

  if (remainingMs <= 0 || state.cachedTokens < config.minTokens) {
    return null;
  }

  const tokens = formatTokenCount(state.cachedTokens);
  const ttl = formatDurationShort(remainingMs);

  if (state.phase === 'COMPACT_PENDING') {
    return {
      text: `🗜 Warm-edge compaction pending · ${tokens} tokens · ${ttl} left`,
      color: 'claude',
    };
  }

  const isShielded =
    state.phase === 'SUBAGENT_SHIELD' ||
    state.inFlightSubagents > 0 ||
    state.inFlightLongTools > 0 ||
    state.trackedAgentIds.length > 0;

  if (isShielded) {
    return {
      text: `🛡 Shielding parent cache · ${tokens} · ${ttl} left`,
      color: 'claude',
    };
  }

  if (state.phase === 'COOLED_DOWN') {
    return {
      text: `❄ CacheShield disarmed (${state.disarmedReason ?? 'prefix cooled'}) · ${tokens}`,
      color: 'subtle',
    };
  }

  const penalty = formatUsd(computeRewritePenaltyUsd(state.cachedTokens, state.model, state.ttlMs));
  return {
    text: `☕ Cache warm · ${tokens} · ${ttl} left · ${penalty} at risk · pings ${state.pingsUsed}/${config.maxIdlePings}`,
    color: 'success',
  };
}

export function formatStatusReport(
  state: CacheShieldState,
  config: CacheShieldConfig,
  stats: LifetimeStats,
  now: number,
): string {
  const remainingMs = computeRemainingTtlMs(state, now);
  const pricing = getModelPricing(state.model);
  const multiplier = getWriteMultiplier(state.ttlMs);
  const penaltyUsd = computeRewritePenaltyUsd(state.cachedTokens, state.model, state.ttlMs);
  const activeShields =
    state.inFlightSubagents + state.inFlightLongTools + state.trackedAgentIds.length;

  const lines: string[] = [
    `CacheShield Status (${config.enabled ? state.phase : 'DISABLED'})`,
    `  Model:          ${state.model} (${pricing.label}, $${pricing.inputUsdPerMTok}/MTok in)`,
    `  Cached prefix:  ${formatTokenCount(state.cachedTokens)} tokens (${remainingMs > 0 ? `${formatDurationShort(remainingMs)} left` : 'cold'})`,
    `  TTL window:     ${formatTtlLabel(state.ttlMs)} (${state.ttlSource}, ${multiplier}x write, lead ${formatDurationShort(computeLeadMs(state.ttlMs))})`,
    `  Rewrite risk:   ~${formatUsd(penaltyUsd)} (est.)`,
    `  Idle pings:     ${state.pingsUsed}/${config.maxIdlePings}${activeShields > 0 ? ` · 🛡 Shielding parent cache (${activeShields} active)` : ''}`,
    `  Protections:    guard=${config.guardEnabled ? 'on' : 'off'}, warm-compact=${config.autoCompactOnExpiry ? 'on' : 'off'}`,
    `  Lifetime (est): ${formatUsd(stats.estimatedSavedUsd)} saved · ${stats.pingsSent} pings (${formatUsd(stats.estimatedPingSpendUsd)}) · ${stats.bustsPrevented} busts prevented · ${stats.warmCompactsTriggered} warm compacts`,
  ];

  if (state.bustWarning) {
    lines.push(`  Warning:        ${state.bustWarning.summary}`);
  }
  if (state.disarmedReason) {
    lines.push(`  Disarmed:       ${state.disarmedReason}`);
  }

  return lines.join('\n');
}

export function formatConfigReport(
  config: CacheShieldConfig,
  state: CacheShieldState,
): string {
  return [
    'CacheShield Configuration',
    `  enabled:             ${config.enabled ? 'on' : 'off'}`,
    `  guardEnabled:        ${config.guardEnabled ? 'on' : 'off'} (minTokens: ${formatTokenCount(config.guardMinTokens)})`,
    `  autoCompactOnExpiry: ${config.autoCompactOnExpiry ? 'on' : 'off'} (minTokens: ${formatTokenCount(config.compactMinTokens)})`,
    `  minTokens (warming): ${formatTokenCount(config.minTokens)}`,
    `  minEvUsd:            ${formatUsd(config.minEvUsd)}`,
    `  maxIdlePings:        ${config.maxIdlePings}`,
    `  ttl:                 ${formatTtlLabel(state.ttlMs)} (${config.ttlOverrideMs !== null ? 'manual override' : state.ttlSource})`,
  ].join('\n');
}
