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
  deadPrefixDisarms: number;
  warmCompactsTriggered: number;
  bustsPrevented: number;
  estimatedSavedUsd: number;
  estimatedPingSpendUsd: number;
}

export interface BustWarning {
  summary: string;
  fingerprint: string;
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
}

export interface ModelPricingRates {
  label: string;
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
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
  isShielded: boolean;
  hasRecentRepoEdit: boolean;
}

export interface WarmEvResult {
  shouldWarm: boolean;
}

export interface CompactEvResult {
  shouldCompact: boolean;
  netSavingsUsd: number;
}

export interface GuardCheckResult {
  shouldGuard: boolean;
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
  | { kind: 'warm'; state: CacheShieldState }
  | { kind: 'compact'; state: CacheShieldState; compactEv: CompactEvResult };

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
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readBoolean(input: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = input[key];
  return typeof value === 'boolean' ? value : fallback;
}

function readNonNegative(input: Record<string, unknown>, key: string, fallback: number): number {
  const value = input[key];
  return typeof value === 'number' && value >= 0 ? value : fallback;
}

export function normalizeConfig(raw: unknown): CacheShieldConfig {
  if (!isRecord(raw)) {
    return { ...DEFAULT_CONFIG };
  }
  const input = raw;
  const rawTtl = input['ttlOverrideMs'];
  const ttlOverrideMs =
    typeof rawTtl === 'number' && (rawTtl === TTL_5M_MS || rawTtl === TTL_1H_MS)
      ? rawTtl
      : null;

  return {
    enabled: readBoolean(input, 'enabled', DEFAULT_CONFIG.enabled),
    autoCompactOnExpiry: readBoolean(
      input,
      'autoCompactOnExpiry',
      DEFAULT_CONFIG.autoCompactOnExpiry,
    ),
    guardEnabled: readBoolean(input, 'guardEnabled', DEFAULT_CONFIG.guardEnabled),
    minTokens: readNonNegative(input, 'minTokens', DEFAULT_CONFIG.minTokens),
    compactMinTokens: readNonNegative(
      input,
      'compactMinTokens',
      DEFAULT_CONFIG.compactMinTokens,
    ),
    guardMinTokens: readNonNegative(input, 'guardMinTokens', DEFAULT_CONFIG.guardMinTokens),
    minEvUsd: readNonNegative(input, 'minEvUsd', DEFAULT_CONFIG.minEvUsd),
    maxIdlePings: Math.floor(
      readNonNegative(input, 'maxIdlePings', DEFAULT_CONFIG.maxIdlePings),
    ),
    ttlOverrideMs,
  };
}

export function normalizeStats(raw: unknown): LifetimeStats {
  if (!isRecord(raw)) {
    return { ...DEFAULT_STATS };
  }
  const input = raw;
  const readCount = (key: string): number => {
    const value = input[key];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
  };
  return {
    pingsSent: readCount('pingsSent'),
    deadPrefixDisarms: readCount('deadPrefixDisarms'),
    warmCompactsTriggered: readCount('warmCompactsTriggered'),
    bustsPrevented: readCount('bustsPrevented'),
    estimatedSavedUsd: readCount('estimatedSavedUsd'),
    estimatedPingSpendUsd: readCount('estimatedPingSpendUsd'),
  };
}
