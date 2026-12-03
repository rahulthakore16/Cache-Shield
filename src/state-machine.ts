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

function resolvePhase(
  state: CacheShieldState,
  config: CacheShieldConfig,
  now: number,
): CacheShieldPhase {
  if (!config.enabled) {
    return 'DISABLED';
  }
  if (state.phase === 'COMPACT_PENDING' || state.phase === 'COOLED_DOWN') {
    return state.phase;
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

function withResolvedPhase(
  state: CacheShieldState,
  config: CacheShieldConfig,
  now: number,
): CacheShieldState {
  return { ...state, phase: resolvePhase(state, config, now) };
}

function recordEditedPath(
  recentEditedPaths: readonly string[],
  filePath: string | undefined,
): string[] {
  if (!filePath?.trim()) {
    return [...recentEditedPaths];
  }
  return [filePath, ...recentEditedPaths.filter((path) => path !== filePath)].slice(
    0,
    MAX_RECENT_EDITED_PATHS,
  );
}

export function applyUsageToState(
  state: CacheShieldState,
  config: CacheShieldConfig,
  usage: UsageSnapshot,
  now: number,
): CacheShieldState {
  const model = usage.model ?? state.model;
  const cacheWrite = usage.cache_creation_input_tokens;
  const cacheRead = usage.cache_read_input_tokens;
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

  return withResolvedPhase(
    {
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
    },
    config,
    now,
  );
}

export function applyTurnStart(
  state: CacheShieldState,
  config: CacheShieldConfig,
  now: number,
): CacheShieldState {
  return withResolvedPhase(
    {
      ...state,
      turnActive: true,
      lastUserActivityAt: now,
      disarmedReason: null,
      phase: state.phase === 'COOLED_DOWN' ? 'COLD' : state.phase,
    },
    config,
    now,
  );
}

export function applyTurnComplete(
  state: CacheShieldState,
  config: CacheShieldConfig,
  usage: UsageSnapshot | undefined,
  agentId: string | undefined,
  now: number,
): CacheShieldState {
  if (agentId !== undefined) {
    return withResolvedPhase(
      {
        ...state,
        trackedAgentIds: state.trackedAgentIds.filter((id) => id !== agentId),
      },
      config,
      now,
    );
  }

  const afterTurn = {
    ...state,
    turnActive: false,
    lastUserActivityAt: now,
  };
  return usage
    ? applyUsageToState(afterTurn, config, usage, now)
    : withResolvedPhase(afterTurn, config, now);
}

export function applyToolStart(
  state: CacheShieldState,
  config: CacheShieldConfig,
  toolName: string,
  editedPath: string | undefined,
  now: number,
): CacheShieldState {
  return withResolvedPhase(
    {
      ...state,
      inFlightSubagents: state.inFlightSubagents + (isSubagentTool(toolName) ? 1 : 0),
      inFlightLongTools: state.inFlightLongTools + (isLongRunningTool(toolName) ? 1 : 0),
      recentEditedPaths: recordEditedPath(state.recentEditedPaths, editedPath),
      lastUserActivityAt: now,
    },
    config,
    now,
  );
}

export function applyToolEnd(
  state: CacheShieldState,
  config: CacheShieldConfig,
  toolName: string,
  now: number,
): CacheShieldState {
  // A tool-end event can arrive without a matching start; counters never go negative.
  return withResolvedPhase(
    {
      ...state,
      inFlightSubagents: Math.max(
        0,
        state.inFlightSubagents - (isSubagentTool(toolName) ? 1 : 0),
      ),
      inFlightLongTools: Math.max(
        0,
        state.inFlightLongTools - (isLongRunningTool(toolName) ? 1 : 0),
      ),
    },
    config,
    now,
  );
}

export function applyAgentSpawned(
  state: CacheShieldState,
  config: CacheShieldConfig,
  agentId: string,
  now: number,
): CacheShieldState {
  return withResolvedPhase(
    {
      ...state,
      trackedAgentIds: state.trackedAgentIds.includes(agentId)
        ? state.trackedAgentIds
        : [...state.trackedAgentIds, agentId],
      lastUserActivityAt: now,
    },
    config,
    now,
  );
}

export function applySessionCompact(
  state: CacheShieldState,
  config: CacheShieldConfig,
  tokensAfter: number | undefined,
  now: number,
): CacheShieldState {
  return withResolvedPhase(
    {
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
    },
    config,
    now,
  );
}

export function applySessionReset(
  state: CacheShieldState,
  config: CacheShieldConfig,
  model: string,
  now: number,
): CacheShieldState {
  return {
    ...createInitialState(model, state.ttlMs, state.ttlSource, config.enabled),
    claudeMdHash: state.claudeMdHash,
    toolsHash: state.toolsHash,
    lastUserActivityAt: now,
  };
}

export function applyCacheInvalidated(
  state: CacheShieldState,
  config: CacheShieldConfig,
  now: number,
  nextModel?: string,
): CacheShieldState {
  return withResolvedPhase(
    {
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
    },
    config,
    now,
  );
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
      state: { ...state, phase: 'DISABLED' },
    };
  }

  // Overlapping 15s ticks must not start a second fork while one is in flight.
  if (
    state.pingInFlightAt !== null &&
    now - state.pingInFlightAt < PING_IN_FLIGHT_TIMEOUT_MS
  ) {
    return { kind: 'none', state };
  }

  const tickState: CacheShieldState = {
    ...state,
    pingInFlightAt: null,
    phase: resolvePhase(state, config, now),
  };

  if (tickState.phase === 'COOLED_DOWN' || tickState.phase === 'COMPACT_PENDING') {
    return { kind: 'none', state: tickState };
  }

  const remainingMs = computeRemainingTtlMs(tickState, now);
  if (remainingMs <= 0) {
    return { kind: 'none', state: { ...tickState, phase: 'COLD' } };
  }

  const warmDecision = evaluateWarmEv(tickState, config, presence, remainingMs);
  if (warmDecision.shouldWarm) {
    return {
      kind: 'warm',
      state: { ...tickState, pingInFlightAt: now },
    };
  }

  const compactDecision = evaluateCompactEv(
    tickState,
    config,
    presence,
    warmDecision,
    remainingMs,
  );
  if (compactDecision.shouldCompact) {
    return {
      kind: 'compact',
      state: { ...tickState, phase: 'COMPACT_PENDING' },
      compactEv: compactDecision,
    };
  }

  return { kind: 'none', state: tickState };
}

interface ForkOutcome {
  state: CacheShieldState;
  stats: LifetimeStats;
  logMessage: string | null;
}

type ForkUsage = Pick<
  UsageSnapshot,
  'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens'
>;

type ForkResult =
  | { isAnswered: true; usage: ForkUsage }
  | { isAnswered: false; reason: string; usage?: ForkUsage };

export function applyForkResult(
  state: CacheShieldState,
  config: CacheShieldConfig,
  stats: LifetimeStats,
  result: ForkResult,
  now: number,
): ForkOutcome {
  const afterFork: CacheShieldState = {
    ...state,
    pingInFlightAt: null,
  };

  if (!result.isAnswered && result.reason === 'nothing-to-fork') {
    return {
      state: {
        ...afterFork,
        phase: 'COOLED_DOWN',
        disarmedReason: 'nothing-to-fork',
      },
      stats,
      logMessage: 'CacheShield: nothing to fork; warming disarmed until next turn.',
    };
  }

  if (!result.usage) {
    return {
      state: withResolvedPhase(afterFork, config, now),
      stats,
      logMessage: null,
    };
  }

  const cacheRead = result.usage.cache_read_input_tokens;
  const expectedMinRead = state.cachedTokens * DEAD_PREFIX_RATIO;

  if (cacheRead < expectedMinRead) {
    const deadPrefixStats: LifetimeStats = {
      ...stats,
      pingsSent: stats.pingsSent + 1,
      deadPrefixDisarms: stats.deadPrefixDisarms + 1,
    };
    return {
      state: {
        ...afterFork,
        phase: 'COOLED_DOWN',
        disarmedReason: 'dead-prefix',
        pingsUsed: state.pingsUsed + 1,
      },
      stats: deadPrefixStats,
      logMessage: `CacheShield: dead prefix detected (read ${formatTokenCount(cacheRead)} / ${formatTokenCount(state.cachedTokens)} cached tokens); warming disarmed to prevent wasted spend.`,
    };
  }

  const pricing = getModelPricing(state.model);
  const actualPingCost =
    (cacheRead * pricing.cacheReadMultiplier * pricing.inputUsdPerMTok +
      result.usage.output_tokens * pricing.outputUsdPerMTok) /
    1_000_000;
  const avoidedRewriteUsd = computeRewritePenaltyUsd(
    state.cachedTokens,
    state.model,
    state.ttlMs,
  );
  const pingCostUsd =
    actualPingCost > 0
      ? actualPingCost
      : computePingCostUsd(state.cachedTokens, state.model);
  const estimatedNetSaved = Math.max(0, avoidedRewriteUsd - pingCostUsd);

  const afterRead: CacheShieldState = {
    ...afterFork,
    cachedTokens: Math.max(state.cachedTokens, cacheRead),
    lastCacheReadAt: now,
    pingsUsed: state.pingsUsed + 1,
    disarmedReason: null,
  };

  return {
    state: withResolvedPhase(afterRead, config, now),
    stats: {
      ...stats,
      pingsSent: stats.pingsSent + 1,
      estimatedPingSpendUsd: stats.estimatedPingSpendUsd + actualPingCost,
      estimatedSavedUsd: stats.estimatedSavedUsd + estimatedNetSaved,
    },
    logMessage: null,
  };
}

interface CommandReduction {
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
  const reply = (text: string): CommandReduction => ({
    state,
    config,
    configChanged: false,
    text,
  });

  if (cmd === 'status') return reply(formatStatusReport(state, config, stats, now));
  if (cmd === 'config') return reply(formatConfigReport(config, state));

  if (cmd === 'on' || cmd === 'off') {
    const enabled = cmd === 'on';
    const nextConfig: CacheShieldConfig = { ...config, enabled };
    const afterToggle = withResolvedPhase(
      {
        ...state,
        disarmedReason: enabled ? null : state.disarmedReason,
        phase: enabled ? 'COLD' : 'DISABLED',
      },
      nextConfig,
      now,
    );
    return {
      state: afterToggle,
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
    return {
      state: withResolvedPhase({ ...state, ttlMs, ttlSource: 'manual' }, nextConfig, now),
      config: nextConfig,
      configChanged: true,
      text: `CacheShield TTL set to ${arg} (${arg === '1h' ? '2.0x' : '1.25x'} write multiplier).`,
    };
  }

  return reply(
    [
      'Usage: /cache-shield [subcommand]',
      '  status         Show current cache state, TTL, and estimated savings',
      '  on | off       Enable or disable CacheShield',
      '  compact on|off Toggle opt-in warm-edge auto-compaction',
      '  guard on|off   Toggle pre-flight cache-bust guard (/model, /mcp, /clear, /rewind)',
      '  ttl 5m | 1h    Override prompt cache TTL window',
      '  config         Display active thresholds and settings',
    ].join('\n'),
  );
}

export function formatCompactTriggerLog(
  cachedTokens: number,
  netSavingsUsd: number,
): string {
  return `CacheShield: warm-edge auto-compacting ${formatTokenCount(cachedTokens)} cached tokens before expiry (~${formatUsd(netSavingsUsd)} est. savings vs cold rewrite).`;
}
