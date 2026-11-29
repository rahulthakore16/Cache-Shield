import {
  LEAD_FRACTION,
  LEAD_MAX_MS,
  LEAD_MIN_MS,
  TTL_1H_MS,
  TTL_5M_MS,
  type CacheShieldConfig,
  type CacheShieldState,
  type CompactEvResult,
  type ModelPricingRates,
  type PresenceEstimate,
  type TtlSource,
  type WarmEvResult,
} from './types';

const TINY_PING_OUTPUT_TOKENS = 16;
const ESTIMATED_COMPACT_OUTPUT_TOKENS = 2_500;
const TOKENS_PER_MILLION = 1_000_000;

// Anthropic charges 0.1x input for cache reads on most models, 0.05x on Opus/Sonnet 5.5.
const PRICING_RULES: ReadonlyArray<{
  matches: (name: string) => boolean;
  label: string;
  input: number;
  output: number;
  read: number;
}> = [
  {
    matches: (name) => name.includes('opus-5-5') || name.includes('opus-5.5'),
    label: 'Opus 5.5',
    input: 4,
    output: 20,
    read: 0.05,
  },
  {
    matches: (name) =>
      ['opus-5', 'opus-4-8', 'opus-4.8', 'opus-4-7', 'opus-4.7', 'opus-4-6', 'opus-4.6', 'opus-4-5', 'opus-4.5'].some(
        (part) => name.includes(part),
      ),
    label: 'Opus 4.5+',
    input: 5,
    output: 25,
    read: 0.1,
  },
  { matches: (name) => name.includes('opus'), label: 'Opus 4', input: 15, output: 75, read: 0.1 },
  {
    matches: (name) => name.includes('sonnet-5-5') || name.includes('sonnet-5.5'),
    label: 'Sonnet 5.5',
    input: 2,
    output: 10,
    read: 0.05,
  },
  { matches: (name) => name.includes('sonnet-5'), label: 'Sonnet 5', input: 2, output: 10, read: 0.1 },
  {
    matches: (name) => name.includes('sonnet-4-6') || name.includes('sonnet-4.6'),
    label: 'Sonnet 4.6',
    input: 3,
    output: 15,
    read: 0.1,
  },
  { matches: (name) => name.includes('sonnet'), label: 'Sonnet', input: 3, output: 15, read: 0.1 },
  {
    matches: (name) => name.includes('haiku-5-5') || name.includes('haiku-5.5'),
    label: 'Haiku 5.5',
    input: 0.5,
    output: 2.5,
    read: 0.1,
  },
  { matches: (name) => name.includes('haiku-4'), label: 'Haiku 4.5', input: 1, output: 5, read: 0.1 },
  { matches: (name) => name.includes('haiku'), label: 'Haiku 3.5', input: 0.8, output: 4, read: 0.1 },
];

export function getModelPricing(model: string): ModelPricingRates {
  const name = model.toLowerCase();
  const rule = PRICING_RULES.find((entry) => entry.matches(name));
  if (!rule) {
    return {
      label: 'Default (Sonnet)',
      inputUsdPerMTok: 3,
      outputUsdPerMTok: 15,
      cacheReadMultiplier: 0.1,
    };
  }
  return {
    label: rule.label,
    inputUsdPerMTok: rule.input,
    outputUsdPerMTok: rule.output,
    cacheReadMultiplier: rule.read,
  };
}

export function getWriteMultiplier(ttlMs: number): number {
  return ttlMs >= TTL_1H_MS ? 2.0 : 1.25;
}

export function computeLeadMs(ttlMs: number): number {
  const raw = Math.round(ttlMs * LEAD_FRACTION);
  if (raw < LEAD_MIN_MS) return LEAD_MIN_MS;
  if (raw > LEAD_MAX_MS) return LEAD_MAX_MS;
  return raw;
}

export function getLastCacheActivityAt(state: CacheShieldState): number {
  const writeAt = state.lastCacheWriteAt ?? 0;
  const readAt = state.lastCacheReadAt ?? 0;
  return Math.max(writeAt, readAt);
}

export function computeRemainingTtlMs(state: CacheShieldState, now: number): number {
  if (state.cachedTokens <= 0) return 0;
  const lastActivity = getLastCacheActivityAt(state);
  if (lastActivity <= 0) return 0;
  const remaining = lastActivity + state.ttlMs - now;
  return remaining > 0 ? remaining : 0;
}

export function computeRewritePenaltyUsd(
  cachedTokens: number,
  model: string,
  ttlMs: number,
): number {
  const pricing = getModelPricing(model);
  const inputPricePerToken = pricing.inputUsdPerMTok / TOKENS_PER_MILLION;
  const writeMultiplier = getWriteMultiplier(ttlMs);
  return (
    cachedTokens *
    (writeMultiplier - pricing.cacheReadMultiplier) *
    inputPricePerToken
  );
}

export function computePingCostUsd(cachedTokens: number, model: string): number {
  if (cachedTokens <= 0) return 0;
  const pricing = getModelPricing(model);
  const inputPricePerToken = pricing.inputUsdPerMTok / TOKENS_PER_MILLION;
  const outputPricePerToken = pricing.outputUsdPerMTok / TOKENS_PER_MILLION;
  const readCost = cachedTokens * pricing.cacheReadMultiplier * inputPricePerToken;
  const tinyOutputCost = TINY_PING_OUTPUT_TOKENS * outputPricePerToken;
  return readCost + tinyOutputCost;
}

export function evaluateWarmEv(
  state: CacheShieldState,
  config: CacheShieldConfig,
  presence: PresenceEstimate,
  remainingMs: number,
): WarmEvResult {
  const writeMultiplier = getWriteMultiplier(state.ttlMs);
  const avoidedRewriteUsd = computeRewritePenaltyUsd(
    state.cachedTokens,
    state.model,
    state.ttlMs,
  );
  const pingCostUsd = computePingCostUsd(state.cachedTokens, state.model);
  const evUsd = presence.pReturn * avoidedRewriteUsd - pingCostUsd;
  const metrics = { evUsd, avoidedRewriteUsd, pingCostUsd, writeMultiplier };
  const deny = (reason: WarmEvResult['reason']): WarmEvResult => ({
    shouldWarm: false,
    ...metrics,
    reason,
  });

  if (remainingMs <= 0) return deny('cache-expired');
  if (remainingMs > computeLeadMs(state.ttlMs)) return deny('outside-lead-window');
  if (state.cachedTokens < config.minTokens) return deny('below-min-tokens');

  const bypassPingCap = presence.isShielded || presence.hasRecentRepoEdit;
  if (!bypassPingCap && state.pingsUsed >= config.maxIdlePings) {
    return deny('max-idle-pings');
  }
  if (evUsd < config.minEvUsd) return deny('ev-below-threshold');

  return { shouldWarm: true, ...metrics, reason: 'positive-ev' };
}

export function evaluateCompactEv(
  state: CacheShieldState,
  config: CacheShieldConfig,
  presence: PresenceEstimate,
  warmDecision: WarmEvResult,
  remainingMs: number,
): CompactEvResult {
  const pricing = getModelPricing(state.model);
  const inputPricePerToken = pricing.inputUsdPerMTok / TOKENS_PER_MILLION;
  const outputPricePerToken = pricing.outputUsdPerMTok / TOKENS_PER_MILLION;
  const savingsUsd =
    state.cachedTokens * (1 - pricing.cacheReadMultiplier) * inputPricePerToken;
  const estimatedOutputCostUsd = ESTIMATED_COMPACT_OUTPUT_TOKENS * outputPricePerToken;
  const netSavingsUsd = savingsUsd - estimatedOutputCostUsd;
  const metrics = { savingsUsd, estimatedOutputCostUsd, netSavingsUsd };
  const skip = (reason: CompactEvResult['reason']): CompactEvResult => ({
    shouldCompact: false,
    ...metrics,
    reason,
  });

  if (!config.autoCompactOnExpiry) return skip('opt-in-disabled');
  if (state.phase === 'COMPACT_PENDING') return skip('already-pending');

  const isBusy =
    state.turnActive ||
    state.inFlightSubagents > 0 ||
    state.inFlightLongTools > 0 ||
    state.trackedAgentIds.length > 0;
  if (isBusy) return skip('session-busy');
  if (remainingMs <= 0) return skip('cache-expired');
  if (remainingMs > computeLeadMs(state.ttlMs)) return skip('outside-lead-window');
  if (state.cachedTokens < config.compactMinTokens) return skip('below-min-tokens');
  if (warmDecision.shouldWarm) return skip('warming-active');

  const warmingExhaustedOrAfk =
    state.pingsUsed >= config.maxIdlePings || presence.pReturn < 0.1;
  if (!warmingExhaustedOrAfk) return skip('warming-active');
  if (netSavingsUsd <= 0) return skip('negative-ev');

  return { shouldCompact: true, ...metrics, reason: 'positive-ev' };
}

function parseTtlString(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (raw === 3600 || raw === TTL_1H_MS) return TTL_1H_MS;
    if (raw === 300 || raw === TTL_5M_MS) return TTL_5M_MS;
    return null;
  }
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase();
  if (v === '1h' || v === '60m' || v === '3600' || v === '3600s' || v === '3600000') {
    return TTL_1H_MS;
  }
  if (v === '5m' || v === '300' || v === '300s' || v === '300000') {
    return TTL_5M_MS;
  }
  return null;
}

function isTruthyFlag(raw: unknown): boolean {
  if (raw === true || raw === 1) return true;
  if (typeof raw !== 'string') return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

export function detectConfiguredTtl(
  env: {
    anthropicCacheTtl?: string;
    claudeCodeCacheTtl?: string;
    enablePromptCaching1h?: string;
  },
  settings: Record<string, unknown> | null,
  overrideMs: number | null,
): { ttlMs: number; ttlSource: TtlSource } {
  if (overrideMs === TTL_5M_MS || overrideMs === TTL_1H_MS) {
    return { ttlMs: overrideMs, ttlSource: 'manual' };
  }

  const envTtl =
    parseTtlString(env.anthropicCacheTtl) ?? parseTtlString(env.claudeCodeCacheTtl);
  if (envTtl !== null) {
    return { ttlMs: envTtl, ttlSource: 'auto-env' };
  }
  if (isTruthyFlag(env.enablePromptCaching1h)) {
    return { ttlMs: TTL_1H_MS, ttlSource: 'auto-env' };
  }

  if (settings !== null) {
    const directTtl =
      parseTtlString(settings['cacheTtl']) ??
      parseTtlString(settings['promptCacheTtl']) ??
      parseTtlString(settings['anthropicCacheTtl']);
    if (directTtl !== null) {
      return { ttlMs: directTtl, ttlSource: 'auto-settings' };
    }
    const settingsEnv = settings['env'];
    if (typeof settingsEnv === 'object' && settingsEnv !== null) {
      const envObj = settingsEnv as Record<string, unknown>;
      const nestedTtl =
        parseTtlString(envObj['ANTHROPIC_CACHE_TTL']) ??
        parseTtlString(envObj['CLAUDE_CODE_CACHE_TTL']);
      if (nestedTtl !== null) {
        return { ttlMs: nestedTtl, ttlSource: 'auto-settings' };
      }
      if (isTruthyFlag(envObj['ENABLE_PROMPT_CACHING_1H'])) {
        return { ttlMs: TTL_1H_MS, ttlSource: 'auto-settings' };
      }
    }
  }

  return { ttlMs: TTL_5M_MS, ttlSource: 'default' };
}
