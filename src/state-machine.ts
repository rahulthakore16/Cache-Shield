import {
  computePingCostUsd,
  computeRemainingTtlMs,
  computeRewritePenaltyUsd,
  evaluateCompactEv,
  evaluateWarmEv,
  getModelPricing,
} from './ev-math';
import {
  DEAD_PREFIX_RATIO,
  MAX_RECENT_EDITED_PATHS,
  PING_IN_FLIGHT_TIMEOUT_MS,
  TTL_1H_MS,
  TTL_5M_MS,
  createInitialState,
  type CacheShieldConfig,
  type CacheShieldPhase,
  type CacheShieldState,
  type LifetimeStats,
  type PresenceEstimate,
  type TickAction,
  type UsageSnapshot,
} from './types';
import {
  formatConfigReport,
  formatStatusReport,
  formatTokenCount,
  formatUsd,
} from './ui-format';

export function isShieldActive(state: CacheShieldState): boolean {
  return (
    state.inFlightSubagents > 0 ||
    state.inFlightLongTools > 0 ||
    state.trackedAgentIds.length > 0
  );
}

export function isSubagentTool(toolName: string): boolean {
  return toolName === 'Agent' || toolName === 'Task';
}

export function isLongRunningTool(toolName: string): boolean {
  return toolName === 'Bash' || toolName.startsWith('mcp__');
}

export function resolvePhase(
  state: CacheShieldState,
  config: CacheShieldConfig,
  now: number,
): CacheShieldPhase {
  if (!config.enabled) {
    return 'DISABLED';
  }
  if (state.phase === 'COMPACT_PENDING') {
    return 'COMPACT_PENDING';
  }
  if (state.phase === 'COOLED_DOWN') {
    return 'COOLED_DOWN';
  }
  const remainingMs = computeRemainingTtlMs(state, now);
  if (remainingMs <= 0 || state.cachedTokens < config.minTokens) {
    return 'COLD';
  }
  if (isShieldActive(state)) {
    return 'SUBAGENT_SHIELD';
  }
  return 'WARM';
}

export function recordEditedPath(
  recentEditedPaths: readonly string[],
  filePath: string | undefined,
): string[] {
  if (!filePath || filePath.trim() === '') {
    return [...recentEditedPaths];
  }
  const next = [filePath, ...recentEditedPaths.filter((p) => p !== filePath)];
  return next.slice(0, MAX_RECENT_EDITED_PATHS);
}

export function applyUsageToState(
  state: CacheShieldState,
  config: CacheShieldConfig,
  usage: UsageSnapshot,
  now: number,
): CacheShieldState {
  const model = usage.model && usage.model.trim() !== '' ? usage.model : state.model;
  const cacheWrite = Math.max(0, usage.cache_creation_input_tokens);
  const cacheRead = Math.max(0, usage.cache_read_input_tokens);
  const totalCached = cacheRead + cacheWrite;

  let ttlMs = state.ttlMs;
  let ttlSource = state.ttlSource;
  const mayUseUsageTtl = ttlSource === 'default' || ttlSource === 'auto-usage';
  if (config.ttlOverrideMs !== null) {
    ttlMs = config.ttlOverrideMs;
    ttlSource = 'manual';
  } else if (mayUseUsageTtl && (usage.ephemeral_1h_input_tokens ?? 0) > 0) {
    ttlMs = TTL_1H_MS;
    ttlSource = 'auto-usage';
  } else if (mayUseUsageTtl && (usage.ephemeral_5m_input_tokens ?? 0) > 0) {
    ttlMs = TTL_5M_MS;
    ttlSource = 'auto-usage';
  }

  const nextState: CacheShieldState = {
    ...state,
    model,
    ttlMs,
    ttlSource,
    cachedTokens: totalCached > 0 ? totalCached : state.cachedTokens,
    lastCacheWriteAt: cacheWrite > 0 ? now : state.lastCacheWriteAt,
    lastCacheReadAt: cacheRead > 0 ? now : state.lastCacheReadAt,
    lastUserActivityAt: now,
    pingsUsed: totalCached > 0 ? 0 : state.pingsUsed,
    bustWarning: totalCached > 0 ? null : state.bustWarning,
    disarmedReason: totalCached > 0 ? null : state.disarmedReason,
    phase: state.phase === 'COOLED_DOWN' && totalCached > 0 ? 'WARM' : state.phase,
  };

  return {
    ...nextState,
    phase: resolvePhase(nextState, config, now),
  };
}

export function applyTurnStart(
  state: CacheShieldState,
  config: CacheShieldConfig,
  now: number,
): CacheShieldState {
  const next: CacheShieldState = {
    ...state,
    turnActive: true,
    lastUserActivityAt: now,
    disarmedReason: null,
    phase: state.phase === 'COOLED_DOWN' ? 'COLD' : state.phase,
  };
  return {
    ...next,
    phase: resolvePhase(next, config, now),
  };
}

export function applyTurnComplete(
  state: CacheShieldState,
  config: CacheShieldConfig,
  usage: UsageSnapshot | undefined,
  agentId: string | undefined,
  now: number,
): CacheShieldState {
  if (agentId !== undefined) {
    const trackedAgentIds = state.trackedAgentIds.filter((id) => id !== agentId);
    const updated: CacheShieldState = {
      ...state,
      trackedAgentIds,
    };
    return {
      ...updated,
      phase: resolvePhase(updated, config, now),
    };
  }

  let next: CacheShieldState = {
    ...state,
    turnActive: false,
    lastUserActivityAt: now,
  };
  if (usage) {
    next = applyUsageToState(next, config, usage, now);
  }
  return {
    ...next,
    phase: resolvePhase(next, config, now),
  };
}

export function applyToolStart(
  state: CacheShieldState,
  config: CacheShieldConfig,
  toolName: string,
  editedPath: string | undefined,
  now: number,
): CacheShieldState {
  const recentEditedPaths = recordEditedPath(state.recentEditedPaths, editedPath);
  const inFlightSubagents =
    state.inFlightSubagents + (isSubagentTool(toolName) ? 1 : 0);
  const inFlightLongTools =
    state.inFlightLongTools + (isLongRunningTool(toolName) ? 1 : 0);

  const next: CacheShieldState = {
    ...state,
    inFlightSubagents,
    inFlightLongTools,
    recentEditedPaths,
    lastUserActivityAt: now,
  };

  return {
    ...next,
    phase: resolvePhase(next, config, now),
  };
}

export function applyToolEnd(
  state: CacheShieldState,
  config: CacheShieldConfig,
  toolName: string,
  now: number,
): CacheShieldState {
  const inFlightSubagents = Math.max(
    0,
    state.inFlightSubagents - (isSubagentTool(toolName) ? 1 : 0),
  );
  const inFlightLongTools = Math.max(
    0,
    state.inFlightLongTools - (isLongRunningTool(toolName) ? 1 : 0),
  );

  const next: CacheShieldState = {
    ...state,
    inFlightSubagents,
    inFlightLongTools,
  };

  return {
    ...next,
    phase: resolvePhase(next, config, now),
  };
}

export function applyAgentSpawned(
  state: CacheShieldState,
  config: CacheShieldConfig,
  agentId: string,
  now: number,
): CacheShieldState {
  const trackedAgentIds = state.trackedAgentIds.includes(agentId)
    ? state.trackedAgentIds
    : [...state.trackedAgentIds, agentId];

  const next: CacheShieldState = {
    ...state,
    trackedAgentIds,
    lastUserActivityAt: now,
  };

  return {
    ...next,
    phase: resolvePhase(next, config, now),
  };
}

export function applySessionCompact(
  state: CacheShieldState,
  config: CacheShieldConfig,
  tokensAfter: number | undefined,
  now: number,
): CacheShieldState {
  const next: CacheShieldState = {
    ...state,
    phase: config.enabled ? 'COLD' : 'DISABLED',
    cachedTokens: typeof tokensAfter === 'number' && tokensAfter > 0 ? tokensAfter : 0,
    lastCacheWriteAt: null,
    lastCacheReadAt: null,
    lastUserActivityAt: now,
    pingsUsed: 0,
    bustWarning: null,
    disarmedReason: null,
    pingInFlightAt: null,
  };
  return {
    ...next,
    phase: resolvePhase(next, config, now),
  };
}

export function applySessionReset(
  state: CacheShieldState,
  config: CacheShieldConfig,
  model: string,
  now: number,
  options?: {
    resumedContextTokens?: number;
    secondsSinceLastResponse?: number;
    promptCacheLikelyExpired?: boolean;
  },
): CacheShieldState {
  const base = createInitialState(model, state.ttlMs, state.ttlSource, config.enabled);
  const next: CacheShieldState = {
    ...base,
    claudeMdHash: state.claudeMdHash,
    toolsHash: state.toolsHash,
    lastUserActivityAt: now,
  };

  if (
    options &&
    typeof options.resumedContextTokens === 'number' &&
    options.resumedContextTokens > 0 &&
    !options.promptCacheLikelyExpired
  ) {
    const agoMs = Math.max(0, (options.secondsSinceLastResponse ?? 0) * 1000);
    const activityAt = Math.max(0, now - agoMs);
    const hydrated: CacheShieldState = {
      ...next,
      cachedTokens: options.resumedContextTokens,
      lastCacheReadAt: activityAt,
    };
    return {
      ...hydrated,
      phase: resolvePhase(hydrated, config, now),
    };
  }

  return next;
}

export function applyCacheInvalidated(
  state: CacheShieldState,
  config: CacheShieldConfig,
  now: number,
  nextModel?: string,
): CacheShieldState {
  const next: CacheShieldState = {
    ...state,
    model: nextModel ?? state.model,
    cachedTokens: 0,
    lastCacheWriteAt: null,
    lastCacheReadAt: null,
    pingsUsed: 0,
    bustWarning: null,
    disarmedReason: null,
    pingInFlightAt: null,
    phase: config.enabled ? 'COLD' : 'DISABLED',
  };
  return {
    ...next,
    phase: resolvePhase(next, config, now),
  };
}

export function evaluateTick(
  state: CacheShieldState,
  config: CacheShieldConfig,
  presence: PresenceEstimate,
  now: number,
): TickAction {
  if (!config.enabled) {
    return {
      kind: 'none',
      state: { ...state, phase: 'DISABLED', lastTickAt: now },
    };
  }

  // Prevent concurrent forked pings across overlapping 15s ticks
  if (
    state.pingInFlightAt !== null &&
    now - state.pingInFlightAt < PING_IN_FLIGHT_TIMEOUT_MS
  ) {
    return {
      kind: 'none',
      state: { ...state, lastTickAt: now },
    };
  }

  const clearedInFlight: CacheShieldState = {
    ...state,
    pingInFlightAt: null,
    lastTickAt: now,
  };

  if (
    clearedInFlight.phase === 'COOLED_DOWN' ||
    clearedInFlight.phase === 'COMPACT_PENDING'
  ) {
    return {
      kind: 'none',
      state: clearedInFlight,
    };
  }

  const remainingMs = computeRemainingTtlMs(clearedInFlight, now);
  if (remainingMs <= 0) {
    if (clearedInFlight.cachedTokens > 0 && clearedInFlight.phase !== 'COLD') {
      return {
        kind: 'cool-down',
        state: {
          ...clearedInFlight,
          phase: 'COLD',
          pingsUsed: 0,
          bustWarning: null,
        },
      };
    }
    return {
      kind: 'none',
      state: {
        ...clearedInFlight,
        phase: 'COLD',
      },
    };
  }

  const phasedState: CacheShieldState = {
    ...clearedInFlight,
    phase: resolvePhase(clearedInFlight, config, now),
  };

  const warmDecision = evaluateWarmEv(phasedState, config, presence, remainingMs);
  if (warmDecision.shouldWarm) {
    return {
      kind: 'warm',
      state: {
        ...phasedState,
        pingInFlightAt: now,
      },
      presence,
      ev: warmDecision,
      remainingMs,
    };
  }

  const compactDecision = evaluateCompactEv(
    phasedState,
    config,
    presence,
    warmDecision,
    remainingMs,
  );
  if (compactDecision.shouldCompact) {
    return {
      kind: 'compact',
      state: {
        ...phasedState,
        phase: 'COMPACT_PENDING',
      },
      presence,
      compactEv: compactDecision,
      remainingMs,
    };
  }

  return {
    kind: 'none',
    state: phasedState,
  };
}

export interface ForkOutcome {
  state: CacheShieldState;
  stats: LifetimeStats;
  disarmed: boolean;
  logMessage: string | null;
}

export function applyForkResult(
  state: CacheShieldState,
  config: CacheShieldConfig,
  stats: LifetimeStats,
  result:
    | {
        isAnswered: true;
        usage: {
          input_tokens: number;
          output_tokens: number;
          cache_read_input_tokens: number;
          cache_creation_input_tokens: number;
        };
      }
    | {
        isAnswered: false;
        reason: string;
        usage?: {
          input_tokens: number;
          output_tokens: number;
          cache_read_input_tokens: number;
          cache_creation_input_tokens: number;
        };
      },
  now: number,
): ForkOutcome {
  const baseState: CacheShieldState = {
    ...state,
    pingInFlightAt: null,
  };

  if (!result.isAnswered && result.reason === 'nothing-to-fork') {
    return {
      state: {
        ...baseState,
        phase: 'COOLED_DOWN',
        disarmedReason: 'nothing-to-fork',
      },
      stats,
      disarmed: true,
      logMessage: 'CacheShield: nothing to fork — warming disarmed until next turn.',
    };
  }

  if (!result.usage) {
    return {
      state: {
        ...baseState,
        phase: resolvePhase(baseState, config, now),
      },
      stats,
      disarmed: false,
      logMessage: null,
    };
  }

  const cacheRead = Math.max(0, result.usage.cache_read_input_tokens);
  const expectedMinRead = state.cachedTokens * DEAD_PREFIX_RATIO;

  if (cacheRead < expectedMinRead) {
    const nextStats: LifetimeStats = {
      ...stats,
      pingsSent: stats.pingsSent + 1,
      deadPrefixDisarms: stats.deadPrefixDisarms + 1,
    };
    return {
      state: {
        ...baseState,
        phase: 'COOLED_DOWN',
        disarmedReason: 'dead-prefix',
        pingsUsed: state.pingsUsed + 1,
      },
      stats: nextStats,
      disarmed: true,
      logMessage: `CacheShield: dead prefix detected (read ${formatTokenCount(cacheRead)} / ${formatTokenCount(state.cachedTokens)} cached tokens) — warming disarmed to prevent wasted spend.`,
    };
  }

  const pricing = getModelPricing(state.model);
  const actualPingCost =
    (cacheRead * pricing.cacheReadMultiplier * pricing.inputUsdPerMTok +
      Math.max(0, result.usage.output_tokens) * pricing.outputUsdPerMTok) /
    1_000_000;
  const avoidedRewriteUsd = computeRewritePenaltyUsd(
    state.cachedTokens,
    state.model,
    state.ttlMs,
  );
  const estimatedNetSaved = Math.max(
    0,
    avoidedRewriteUsd - (actualPingCost > 0 ? actualPingCost : computePingCostUsd(state.cachedTokens, state.model)),
  );

  const nextState: CacheShieldState = {
    ...baseState,
    cachedTokens: Math.max(state.cachedTokens, cacheRead),
    lastCacheReadAt: now,
    pingsUsed: state.pingsUsed + 1,
    disarmedReason: null,
  };

  return {
    state: {
      ...nextState,
      phase: resolvePhase(nextState, config, now),
    },
    stats: {
      ...stats,
      pingsSent: stats.pingsSent + 1,
      estimatedPingSpendUsd: stats.estimatedPingSpendUsd + actualPingCost,
      estimatedSavedUsd: stats.estimatedSavedUsd + estimatedNetSaved,
    },
    disarmed: false,
    logMessage: null,
  };
}

export interface CommandReduction {
  state: CacheShieldState;
  config: CacheShieldConfig;
  configChanged: boolean;
  text: string;
}

export function reduceCacheShieldCommand(
  rawArgs: string,
  state: CacheShieldState,
  config: CacheShieldConfig,
  stats: LifetimeStats,
  now: number,
): CommandReduction {
  const tokens = rawArgs
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  const cmd = tokens[0] ?? 'status';
  const arg = tokens[1];

  if (cmd === 'status') {
    return {
      state,
      config,
      configChanged: false,
      text: formatStatusReport(state, config, stats, now),
    };
  }

  if (cmd === 'config') {
    return {
      state,
      config,
      configChanged: false,
      text: formatConfigReport(config, state),
    };
  }

  if (cmd === 'on' || cmd === 'off') {
    const enabled = cmd === 'on';
    const nextConfig: CacheShieldConfig = { ...config, enabled };
    const nextState: CacheShieldState = {
      ...state,
      disarmedReason: enabled ? null : state.disarmedReason,
      phase: enabled ? resolvePhase({ ...state, phase: 'COLD' }, nextConfig, now) : 'DISABLED',
    };
    return {
      state: nextState,
      config: nextConfig,
      configChanged: true,
      text: enabled
        ? 'CacheShield enabled.'
        : 'CacheShield paused (warming, guard, and auto-compact disabled).',
    };
  }

  if (cmd === 'compact' && (arg === 'on' || arg === 'off')) {
    const autoCompactOnExpiry = arg === 'on';
    const nextConfig: CacheShieldConfig = { ...config, autoCompactOnExpiry };
    return {
      state,
      config: nextConfig,
      configChanged: true,
      text: autoCompactOnExpiry
        ? `CacheShield warm-edge auto-compaction enabled (threshold >= ${formatTokenCount(nextConfig.compactMinTokens)} tokens).`
        : 'CacheShield warm-edge auto-compaction disabled.',
    };
  }

  if (cmd === 'guard' && (arg === 'on' || arg === 'off')) {
    const guardEnabled = arg === 'on';
    const nextConfig: CacheShieldConfig = { ...config, guardEnabled };
    return {
      state,
      config: nextConfig,
      configChanged: true,
      text: guardEnabled
        ? `CacheShield pre-flight cache-bust guard enabled (threshold >= ${formatTokenCount(nextConfig.guardMinTokens)} tokens).`
        : 'CacheShield pre-flight cache-bust guard disabled.',
    };
  }

  if (cmd === 'ttl' && (arg === '5m' || arg === '1h')) {
    const ttlMs = arg === '1h' ? TTL_1H_MS : TTL_5M_MS;
    const nextConfig: CacheShieldConfig = { ...config, ttlOverrideMs: ttlMs };
    const nextState: CacheShieldState = {
      ...state,
      ttlMs,
      ttlSource: 'manual',
    };
    return {
      state: {
        ...nextState,
        phase: resolvePhase(nextState, nextConfig, now),
      },
      config: nextConfig,
      configChanged: true,
      text: `CacheShield TTL set to ${arg} (${arg === '1h' ? '2.0x' : '1.25x'} write multiplier).`,
    };
  }

  return {
    state,
    config,
    configChanged: false,
    text: [
      'Usage: /cache-shield [subcommand]',
      '  status         Show current cache state, TTL, and estimated savings',
      '  on | off       Enable or disable CacheShield',
      '  compact on|off Toggle opt-in warm-edge auto-compaction',
      '  guard on|off   Toggle pre-flight cache-bust guard (/model, /mcp, /clear, /rewind)',
      '  ttl 5m | 1h    Override prompt cache TTL window',
      '  config         Display active thresholds and settings',
    ].join('\n'),
  };
}

export function formatCompactTriggerLog(
  cachedTokens: number,
  netSavingsUsd: number,
): string {
  return `CacheShield: warm-edge auto-compacting ${formatTokenCount(cachedTokens)} cached tokens before expiry (~${formatUsd(netSavingsUsd)} est. savings vs cold rewrite).`;
}
