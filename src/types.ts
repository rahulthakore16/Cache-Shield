export type CacheShieldPhase =
  | 'COLD'
  | 'WARM'
  | 'SUBAGENT_SHIELD'
  | 'COMPACT_PENDING'
  | 'COOLED_DOWN'
  | 'DISABLED';

export type HostPlatform = 'macos' | 'windows' | 'wsl' | 'linux' | 'unknown';

export type TtlSource = 'default' | 'auto-usage' | 'auto-env' | 'auto-settings' | 'manual';

export interface CacheShieldConfig {
  enabled: boolean;
  autoCompactOnExpiry: boolean;
  guardEnabled: boolean;
  minTokens: number;
  compactMinTokens: number;
  guardMinTokens: number;
  minEvUsd: number;
  maxIdlePings: number;
  ttlOverrideMs: number | null;
}

export interface LifetimeStats {
  pingsSent: number;
  pingsSkipped: number;
  deadPrefixDisarms: number;
  warmCompactsTriggered: number;
  bustsPrevented: number;
  estimatedSavedUsd: number;
  estimatedPingSpendUsd: number;
}

export interface BustWarning {
  source: 'claude-md' | 'tools' | 'both';
  summary: string;
  fingerprint: string;
  rewriteTokens: number;
  rewriteCostUsd: number;
  detectedAt: number;
}

export interface CacheShieldState {
  phase: CacheShieldPhase;
  model: string;
  cachedTokens: number;
  lastCacheWriteAt: number | null;
  lastCacheReadAt: number | null;
  lastUserActivityAt: number | null;
  ttlMs: number;
  ttlSource: TtlSource;
  pingsUsed: number;
  turnActive: boolean;
  inFlightSubagents: number;
  inFlightLongTools: number;
  trackedAgentIds: string[];
  recentEditedPaths: string[];
  claudeMdHash: string | null;
  toolsHash: string | null;
  bustWarning: BustWarning | null;
  lastLoggedBustFingerprint: string | null;
  disarmedReason: string | null;
  pingInFlightAt: number | null;
  lastTickAt: number | null;
}

export interface ModelPricingRates {
  label: string;
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
  /** Cache read price as a fraction of the base input price (0.1 on most models). */
  cacheReadMultiplier: number;
}

export interface PresenceSignals {
  now: number;
  turnActive: boolean;
  inFlightSubagents: number;
  inFlightLongTools: number;
  trackedAgentCount: number;
  latestRepoEditMtimeMs: number | null;
  hidIdleMs: number | null;
  lastUserActivityAt: number | null;
}

export interface PresenceEstimate {
  pReturn: number;
  reason: 'active-work' | 'recent-repo-edit' | 'hid-active' | 'hid-idle' | 'hid-afk' | 'fallback';
  isShielded: boolean;
  hasRecentRepoEdit: boolean;
}

export interface WarmEvResult {
  shouldWarm: boolean;
  evUsd: number;
  avoidedRewriteUsd: number;
  pingCostUsd: number;
  writeMultiplier: number;
  reason:
    | 'positive-ev'
    | 'below-min-tokens'
    | 'ev-below-threshold'
    | 'max-idle-pings'
    | 'outside-lead-window'
    | 'cache-expired';
}

export interface CompactEvResult {
  shouldCompact: boolean;
  savingsUsd: number;
  estimatedOutputCostUsd: number;
  netSavingsUsd: number;
  reason:
    | 'positive-ev'
    | 'opt-in-disabled'
    | 'session-busy'
    | 'below-min-tokens'
    | 'warming-active'
    | 'outside-lead-window'
    | 'cache-expired'
    | 'negative-ev'
    | 'already-pending';
}

export interface GuardCheckResult {
  shouldGuard: boolean;
  command: string;
  cachedTokens: number;
  remainingMs: number;
  penaltyUsd: number;
  question: string;
}

export interface DriftCheckResult {
  changed: boolean;
  warning: BustWarning | null;
  shouldLog: boolean;
}

export interface UsageSnapshot {
  model?: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  ephemeral_5m_input_tokens?: number;
  ephemeral_1h_input_tokens?: number;
}

export type TickAction =
  | { kind: 'none'; state: CacheShieldState }
  | {
      kind: 'warm';
      state: CacheShieldState;
      presence: PresenceEstimate;
      ev: WarmEvResult;
      remainingMs: number;
    }
  | {
      kind: 'compact';
      state: CacheShieldState;
      presence: PresenceEstimate;
      compactEv: CompactEvResult;
      remainingMs: number;
    }
  | {
      kind: 'cool-down';
      state: CacheShieldState;
    };

export const TTL_5M_MS = 300_000;
export const TTL_1H_MS = 3_600_000;
export const TICK_INTERVAL_MS = 15_000;
export const LEAD_MIN_MS = 25_000;
export const LEAD_MAX_MS = 120_000;
export const LEAD_FRACTION = 0.1;
export const REPO_EDIT_WINDOW_MS = 180_000;
export const DEAD_PREFIX_RATIO = 0.5;
export const PING_IN_FLIGHT_TIMEOUT_MS = 60_000;
export const MAX_RECENT_EDITED_PATHS = 10;

export const DEFAULT_CONFIG: CacheShieldConfig = {
  enabled: true,
  autoCompactOnExpiry: false,
  guardEnabled: true,
  minTokens: 25_000,
  compactMinTokens: 100_000,
  guardMinTokens: 50_000,
  minEvUsd: 0.05,
  maxIdlePings: 3,
  ttlOverrideMs: null,
};

export const DEFAULT_STATS: LifetimeStats = {
  pingsSent: 0,
  pingsSkipped: 0,
  deadPrefixDisarms: 0,
  warmCompactsTriggered: 0,
  bustsPrevented: 0,
  estimatedSavedUsd: 0,
  estimatedPingSpendUsd: 0,
};

export function createInitialState(
  model = 'claude-sonnet-4-6',
  ttlMs = TTL_5M_MS,
  ttlSource: TtlSource = 'default',
  enabled = true,
): CacheShieldState {
  return {
    phase: enabled ? 'COLD' : 'DISABLED',
    model,
    cachedTokens: 0,
    lastCacheWriteAt: null,
    lastCacheReadAt: null,
    lastUserActivityAt: null,
    ttlMs,
    ttlSource,
    pingsUsed: 0,
    turnActive: false,
    inFlightSubagents: 0,
    inFlightLongTools: 0,
    trackedAgentIds: [],
    recentEditedPaths: [],
    claudeMdHash: null,
    toolsHash: null,
    bustWarning: null,
    lastLoggedBustFingerprint: null,
    disarmedReason: null,
    pingInFlightAt: null,
    lastTickAt: null,
  };
}

export function normalizeConfig(raw: unknown): CacheShieldConfig {
  if (typeof raw !== 'object' || raw === null) {
    return { ...DEFAULT_CONFIG };
  }
  const obj = raw as Record<string, unknown>;
  const ttlOverride =
    typeof obj['ttlOverrideMs'] === 'number' &&
    (obj['ttlOverrideMs'] === TTL_5M_MS || obj['ttlOverrideMs'] === TTL_1H_MS)
      ? obj['ttlOverrideMs']
      : null;

  return {
    enabled: typeof obj['enabled'] === 'boolean' ? obj['enabled'] : DEFAULT_CONFIG.enabled,
    autoCompactOnExpiry:
      typeof obj['autoCompactOnExpiry'] === 'boolean'
        ? obj['autoCompactOnExpiry']
        : DEFAULT_CONFIG.autoCompactOnExpiry,
    guardEnabled:
      typeof obj['guardEnabled'] === 'boolean' ? obj['guardEnabled'] : DEFAULT_CONFIG.guardEnabled,
    minTokens:
      typeof obj['minTokens'] === 'number' && obj['minTokens'] >= 0
        ? obj['minTokens']
        : DEFAULT_CONFIG.minTokens,
    compactMinTokens:
      typeof obj['compactMinTokens'] === 'number' && obj['compactMinTokens'] >= 0
        ? obj['compactMinTokens']
        : DEFAULT_CONFIG.compactMinTokens,
    guardMinTokens:
      typeof obj['guardMinTokens'] === 'number' && obj['guardMinTokens'] >= 0
        ? obj['guardMinTokens']
        : DEFAULT_CONFIG.guardMinTokens,
    minEvUsd:
      typeof obj['minEvUsd'] === 'number' && obj['minEvUsd'] >= 0
        ? obj['minEvUsd']
        : DEFAULT_CONFIG.minEvUsd,
    maxIdlePings:
      typeof obj['maxIdlePings'] === 'number' && obj['maxIdlePings'] >= 0
        ? Math.floor(obj['maxIdlePings'])
        : DEFAULT_CONFIG.maxIdlePings,
    ttlOverrideMs: ttlOverride,
  };
}

export function normalizeStats(raw: unknown): LifetimeStats {
  if (typeof raw !== 'object' || raw === null) {
    return { ...DEFAULT_STATS };
  }
  const obj = raw as Record<string, unknown>;
  const num = (key: string): number => {
    const val = obj[key];
    return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : 0;
  };
  return {
    pingsSent: num('pingsSent'),
    pingsSkipped: num('pingsSkipped'),
    deadPrefixDisarms: num('deadPrefixDisarms'),
    warmCompactsTriggered: num('warmCompactsTriggered'),
    bustsPrevented: num('bustsPrevented'),
    estimatedSavedUsd: num('estimatedSavedUsd'),
    estimatedPingSpendUsd: num('estimatedPingSpendUsd'),
  };
}
