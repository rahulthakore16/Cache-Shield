declare module 'claude-code' {
  type CacheShieldPhase =
    | 'COLD'
    | 'WARM'
    | 'SUBAGENT_SHIELD'
    | 'COMPACT_PENDING'
    | 'COOLED_DOWN'
    | 'DISABLED';

  type TtlSource = 'default' | 'auto-usage' | 'auto-env' | 'auto-settings' | 'manual';

  interface CacheShieldConfig {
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

  interface LifetimeStats {
    pingsSent: number;
    deadPrefixDisarms: number;
    warmCompactsTriggered: number;
    bustsPrevented: number;
    estimatedSavedUsd: number;
    estimatedPingSpendUsd: number;
  }

  interface BustWarning {
    summary: string;
    fingerprint: string;
  }

  interface CacheShieldState {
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


  interface PluginState {
    'cache-shield': {
      session: CacheShieldState;
    };
  }
}
