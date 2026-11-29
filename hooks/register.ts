import type { EngineInterface, Register, Timer } from 'claude-code';
import {
  GUARD_CANCEL_OPTION,
  GUARD_CANCELLED_TEXT,
  GUARD_PROCEED_OPTION,
  evaluateCommandGuard,
  evaluatePrefixDrift,
} from '../src/bust-guard';
import {
  computeLeadMs,
  computeRemainingTtlMs,
  detectConfiguredTtl,
} from '../src/ev-math';
import { hashClaudeMdContents, hashToolNames } from '../src/hash';
import {
  computePresenceProbability,
  getHidIdleCommand,
  parseHidIdleMs,
} from '../src/presence';
import {
  applyAgentSpawned,
  applyCacheInvalidated,
  applyForkResult,
  applySessionCompact,
  applySessionReset,
  applyToolEnd,
  applyToolStart,
  applyTurnComplete,
  applyTurnStart,
  applyUsageToState,
  evaluateTick,
  formatCompactTriggerLog,
  isLongRunningTool,
  isShieldActive,
  isSubagentTool,
  reduceCacheShieldCommand,
} from '../src/state-machine';
import {
  DEFAULT_CONFIG,
  DEFAULT_STATS,
  TICK_INTERVAL_MS,
  createInitialState,
  normalizeConfig,
  normalizeStats,
  type CacheShieldConfig,
  type CacheShieldState,
  type HostPlatform,
  type LifetimeStats,
} from '../src/types';
import { formatAbovePromptBand, formatStatusLine } from '../src/ui-format';

declare module 'claude-code' {
  interface PluginState {
    'cache-shield': {
      session: CacheShieldState;
    };
  }
}

const FORK_KEEPALIVE_PROMPT =
  'Reply with ok. No tools, answer immediately without thinking.';

async function loadConfig($: EngineInterface): Promise<CacheShieldConfig> {
  try {
    const raw = await $.store.get('config');
    return normalizeConfig(raw);
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

async function saveConfig($: EngineInterface, config: CacheShieldConfig): Promise<void> {
  try {
    await $.store.set('config', config);
  } catch {
    // Fail open if store write is unavailable.
  }
}

async function loadStats($: EngineInterface): Promise<LifetimeStats> {
  try {
    const raw = await $.store.get('stats');
    return normalizeStats(raw);
  } catch {
    return { ...DEFAULT_STATS };
  }
}

async function saveStats($: EngineInterface, stats: LifetimeStats): Promise<void> {
  try {
    await $.store.set('stats', stats);
  } catch {
    // Fail open if store write is unavailable.
  }
}

async function detectTtlAndModel(
  $: EngineInterface,
  config: CacheShieldConfig,
): Promise<{ model: string; ttlMs: number; ttlSource: CacheShieldState['ttlSource'] }> {
  let model = 'claude-sonnet-4-6';
  try {
    const currentModel = await $.session.model();
    if (typeof currentModel === 'string' && currentModel.trim() !== '') {
      model = currentModel;
    }
  } catch {
    // Use default model name when unavailable.
  }

  let anthropicCacheTtl: string | undefined;
  let claudeCodeCacheTtl: string | undefined;
  let enablePromptCaching1h: string | undefined;
  try {
    anthropicCacheTtl = await $.env.get('ANTHROPIC_CACHE_TTL');
  } catch {
    anthropicCacheTtl = undefined;
  }
  try {
    claudeCodeCacheTtl = await $.env.get('CLAUDE_CODE_CACHE_TTL');
  } catch {
    claudeCodeCacheTtl = undefined;
  }
  try {
    enablePromptCaching1h = await $.env.get('ENABLE_PROMPT_CACHING_1H');
  } catch {
    enablePromptCaching1h = undefined;
  }

  let settingsObj: Record<string, unknown> | null = null;
  try {
    const settings = await $.settings.read();
    if (typeof settings === 'object' && settings !== null) {
      settingsObj = settings as Record<string, unknown>;
    }
  } catch {
    settingsObj = null;
  }

  const detected = detectConfiguredTtl(
    { anthropicCacheTtl, claudeCodeCacheTtl, enablePromptCaching1h },
    settingsObj,
    config.ttlOverrideMs,
  );

  return {
    model,
    ttlMs: detected.ttlMs,
    ttlSource: detected.ttlSource,
  };
}

async function readOrInitState(
  $: EngineInterface,
  config: CacheShieldConfig,
): Promise<CacheShieldState> {
  try {
    const held = await $.state.get({ plugin: 'cache-shield', key: 'session' });
    if (held.value !== undefined) {
      return held.value;
    }
  } catch {
    // Fall through to initialization.
  }
  const detected = await detectTtlAndModel($, config);
  return createInitialState(detected.model, detected.ttlMs, detected.ttlSource, config.enabled);
}

async function writeStateAndStatus(
  $: EngineInterface,
  state: CacheShieldState,
  config: CacheShieldConfig,
  now: number,
): Promise<void> {
  try {
    await $.state.set({ plugin: 'cache-shield', key: 'session' }, state);
  } catch {
    // Fail open if state write fails.
  }
  try {
    $.ui.status(formatStatusLine(state, config, now));
  } catch {
    // Fail open if status update fails.
  }
}

async function readOptionalFile($: EngineInterface, path: string): Promise<string | null> {
  try {
    const content = await $.fs.read(path);
    return typeof content === 'string' ? content : null;
  } catch {
    return null;
  }
}

async function computePrefixHashes(
  $: EngineInterface,
): Promise<{ claudeMdHash: string | null; toolsHash: string | null }> {
  const rootMd = await readOptionalFile($, 'CLAUDE.md');
  const dotMd = await readOptionalFile($, '.claude/CLAUDE.md');
  const claudeMdHash =
    rootMd !== null || dotMd !== null ? hashClaudeMdContents(rootMd, dotMd) : null;

  let toolsHash: string | null = null;
  try {
    const tools = await $.tool.list();
    if (Array.isArray(tools) && tools.length > 0) {
      toolsHash = hashToolNames(tools.map((tool) => tool.name));
    }
  } catch {
    toolsHash = null;
  }

  return { claudeMdHash, toolsHash };
}

async function probeLatestRepoEditMtimeMs(
  $: EngineInterface,
  recentEditedPaths: readonly string[],
): Promise<number | null> {
  const pathsToCheck = ['.git/index', ...recentEditedPaths];
  let latest: number | null = null;

  for (const filePath of pathsToCheck) {
    try {
      const stat = await $.fs.stat(filePath);
      if (typeof stat.mtimeMs === 'number' && Number.isFinite(stat.mtimeMs)) {
        if (latest === null || stat.mtimeMs > latest) {
          latest = stat.mtimeMs;
        }
      }
    } catch {
      // Missing or inaccessible paths are ignored gracefully.
    }
  }

  return latest;
}

async function probeHostHidIdleMs($: EngineInterface): Promise<number | null> {
  let platform: HostPlatform = 'unknown';
  try {
    const info = await $.session.info();
    if (info.isHosted) {
      return null;
    }
    platform = info.platform ?? 'unknown';
  } catch {
    return null;
  }

  const argv = getHidIdleCommand(platform);
  if (argv === null) {
    return null;
  }

  try {
    const res = await $.process.run(argv, { timeoutMs: 2_000 });
    return parseHidIdleMs(platform, res.stdout, res.exitCode);
  } catch {
    return null;
  }
}

async function runBackgroundTick($: EngineInterface): Promise<void> {
  try {
    const now = await $.clock.now();
    const config = await loadConfig($);
    const state = await readOrInitState($, config);

    const remainingMs = computeRemainingTtlMs(state, now);
    const leadMs = computeLeadMs(state.ttlMs);
    const needsPresenceProbe =
      config.enabled &&
      remainingMs > 0 &&
      remainingMs <= leadMs &&
      state.phase !== 'COOLED_DOWN' &&
      state.phase !== 'COMPACT_PENDING';

    let latestRepoEditMtimeMs: number | null = null;
    let hidIdleMs: number | null = null;

    if (needsPresenceProbe && !state.turnActive && !isShieldActive(state)) {
      latestRepoEditMtimeMs = await probeLatestRepoEditMtimeMs($, state.recentEditedPaths);
      const hasRecentRepoEdit =
        latestRepoEditMtimeMs !== null &&
        now - latestRepoEditMtimeMs >= 0 &&
        now - latestRepoEditMtimeMs < 180_000;
      if (!hasRecentRepoEdit) {
        hidIdleMs = await probeHostHidIdleMs($);
      }
    }

    const presence = computePresenceProbability({
      now,
      turnActive: state.turnActive,
      inFlightSubagents: state.inFlightSubagents,
      inFlightLongTools: state.inFlightLongTools,
      trackedAgentCount: state.trackedAgentIds.length,
      latestRepoEditMtimeMs,
      hidIdleMs,
      lastUserActivityAt: state.lastUserActivityAt,
    });

    const action = evaluateTick(state, config, presence, now);
    await writeStateAndStatus($, action.state, config, now);

    if (action.kind === 'warm') {
      const forkResult = await $.model.fork({ prompt: FORK_KEEPALIVE_PROMPT });
      const afterNow = await $.clock.now();
      const latestState = await readOrInitState($, config);
      const stats = await loadStats($);
      const outcome = applyForkResult(latestState, config, stats, forkResult, afterNow);

      await writeStateAndStatus($, outcome.state, config, afterNow);
      await saveStats($, outcome.stats);

      if (outcome.logMessage !== null) {
        $.ui.log(outcome.logMessage);
      }
      return;
    }

    if (action.kind === 'compact') {
      const stats = await loadStats($);
      const updatedStats: LifetimeStats = {
        ...stats,
        warmCompactsTriggered: stats.warmCompactsTriggered + 1,
        estimatedSavedUsd: stats.estimatedSavedUsd + action.compactEv.netSavingsUsd,
      };
      await saveStats($, updatedStats);
      $.ui.log(
        formatCompactTriggerLog(action.state.cachedTokens, action.compactEv.netSavingsUsd),
      );
      try {
        await $.command.run({ command: 'compact' });
      } catch {
        // Fail open if prompt submission is rejected while busy or headless.
      }
    }
  } catch {
    // Background timer ticks must never crash the session.
  }
}

function extractEditedFilePath(eventObj: Record<string, unknown>): string | undefined {
  const tool = eventObj['tool'];
  if (tool === 'Edit' || tool === 'Write') {
    const filePath = eventObj['file_path'];
    return typeof filePath === 'string' ? filePath : undefined;
  }
  if (tool === 'NotebookEdit') {
    const notebookPath = eventObj['notebook_path'];
    return typeof notebookPath === 'string' ? notebookPath : undefined;
  }
  return undefined;
}

export const register: Register = (on) => {
  let activeTickTimer: Timer | null = null;

  on('session.start', async ($, e, next) => {
    const started = await next(e);
    try {
      const now = await $.clock.now();
      const config = await loadConfig($);
      const detected = await detectTtlAndModel($, config);
      const existing = await $.state.get({ plugin: 'cache-shield', key: 'session' });
      const hashes = await computePrefixHashes($);

      const hydratedBase =
        existing.value !== undefined
          ? {
              ...existing.value,
              model: detected.model,
              ttlMs: config.ttlOverrideMs ?? existing.value.ttlMs ?? detected.ttlMs,
              ttlSource:
                config.ttlOverrideMs !== null ? ('manual' as const) : existing.value.ttlSource,
            }
          : createInitialState(
              detected.model,
              detected.ttlMs,
              detected.ttlSource,
              config.enabled,
            );

      const nextState: CacheShieldState = {
        ...hydratedBase,
        claudeMdHash: hashes.claudeMdHash ?? hydratedBase.claudeMdHash,
        toolsHash: hashes.toolsHash ?? hydratedBase.toolsHash,
        pingInFlightAt: null,
        lastUserActivityAt: hydratedBase.lastUserActivityAt ?? now,
      };

      await writeStateAndStatus($, nextState, config, now);

      await $.command.register({
        name: 'cache-shield',
        description: 'Inspect and configure CacheShield prompt cache warming and guards',
        argumentHint: '[status|on|off|compact on|off|guard on|off|ttl 5m|1h|config]',
        immediate: true,
      });

      if (activeTickTimer !== null) {
        activeTickTimer.cancel();
      }
      activeTickTimer = $.clock.every(TICK_INTERVAL_MS, () => {
        void runBackgroundTick($);
      });
    } catch {
      // Fail open on startup hydration errors.
    }
    return started;
  });

  on('session.end', async ($, e, next) => {
    const result = await next(e);
    if (activeTickTimer !== null) {
      activeTickTimer.cancel();
      activeTickTimer = null;
    }
    try {
      if (e.reason === 'clear' || e.reason === 'resume') {
        const now = await $.clock.now();
        const config = await loadConfig($);
        const current = await readOrInitState($, config);
        const cleared = applySessionReset(current, config, current.model, now);
        await writeStateAndStatus($, cleared, config, now);
      }
    } catch {
      // Fail open on session end.
    }
    return result;
  });

  on('session.compact', async ($, e, next) => {
    const result = await next(e);
    try {
      if (e.agentId === undefined && !('skip' in result && result.skip !== undefined)) {
        const now = await $.clock.now();
        const config = await loadConfig($);
        const current = await readOrInitState($, config);
        const compacted = applySessionCompact(current, config, result.tokensAfter, now);
        await writeStateAndStatus($, compacted, config, now);
      }
    } catch {
      // Fail open on compaction hook.
    }
    return result;
  });

  on('turn.start', async ($, e, next) => {
    const result = await next(e);
    try {
      if (e.agentId === undefined) {
        const now = await $.clock.now();
        const config = await loadConfig($);
        const current = await readOrInitState($, config);
        const updated = applyTurnStart(current, config, now);
        await writeStateAndStatus($, updated, config, now);
      }
    } catch {
      // Fail open on turn start.
    }
    return result;
  });

  on('turn.step', async function* ($, e, next) {
    const stream = next(e);
    for await (const chunk of stream) {
      yield chunk;
    }
    const stepResult = await stream.result;
    try {
      if (e.agentId === undefined && stepResult.usage !== null) {
        const now = await $.clock.now();
        const config = await loadConfig($);
        const current = await readOrInitState($, config);
        const updated = applyUsageToState(current, config, stepResult.usage, now);
        await writeStateAndStatus($, updated, config, now);
      }
    } catch {
      // Fail open on turn step usage tracking.
    }
    return stepResult;
  });

  on('turn.complete', async ($, e, next) => {
    const result = await next(e);
    try {
      const now = await $.clock.now();
      const config = await loadConfig($);
      const current = await readOrInitState($, config);
      const updated = applyTurnComplete(current, config, e.usage, e.agentId, now);
      await writeStateAndStatus($, updated, config, now);
    } catch {
      // Fail open on turn complete.
    }
    return result;
  });

  on('tool.call', async ($, e, next) => {
    const isParentCall = e.agentId === undefined;
    const toolName = e.tool;
    const tracksShield =
      isParentCall && (isSubagentTool(toolName) || isLongRunningTool(toolName));
    const editedPath = isParentCall
      ? extractEditedFilePath(e as unknown as Record<string, unknown>)
      : undefined;

    if (tracksShield || editedPath !== undefined) {
      try {
        const now = await $.clock.now();
        const config = await loadConfig($);
        const current = await readOrInitState($, config);
        const updated = applyToolStart(current, config, toolName, editedPath, now);
        await writeStateAndStatus($, updated, config, now);
      } catch {
        // Fail open before tool execution.
      }
    }

    try {
      return await next(e);
    } finally {
      if (tracksShield) {
        try {
          const now = await $.clock.now();
          const config = await loadConfig($);
          const current = await readOrInitState($, config);
          const updated = applyToolEnd(current, config, toolName, now);
          await writeStateAndStatus($, updated, config, now);
        } catch {
          // Fail open after tool execution.
        }
      }
    }
  });

  on('agent.spawn', async ($, e, next) => {
    const result = await next(e);
    try {
      if (!('deny' in result && result.deny !== undefined) && result.agentId !== undefined) {
        const now = await $.clock.now();
        const config = await loadConfig($);
        const current = await readOrInitState($, config);
        const updated = applyAgentSpawned(current, config, result.agentId, now);
        await writeStateAndStatus($, updated, config, now);
      }
    } catch {
      // Fail open on agent spawn tracking.
    }
    return result;
  });

  on('prompt.submit', async ($, e, next) => {
    try {
      const now = await $.clock.now();
      const config = await loadConfig($);
      const current = await readOrInitState($, config);
      const hashes = await computePrefixHashes($);
      const drift = evaluatePrefixDrift(
        current,
        config,
        now,
        hashes.claudeMdHash,
        hashes.toolsHash,
      );

      const nextState: CacheShieldState = {
        ...current,
        lastUserActivityAt: now,
        claudeMdHash: hashes.claudeMdHash ?? current.claudeMdHash,
        toolsHash: hashes.toolsHash ?? current.toolsHash,
        bustWarning: drift.warning,
        lastLoggedBustFingerprint:
          drift.shouldLog && drift.warning !== null
            ? drift.warning.fingerprint
            : current.lastLoggedBustFingerprint,
      };

      await writeStateAndStatus($, nextState, config, now);

      if (drift.shouldLog && drift.warning !== null) {
        $.ui.log(`CacheShield: ${drift.warning.summary}`);
      }
    } catch {
      // Fail open on prompt submit drift check.
    }
    return next(e);
  });

  on('command.run', { command: 'cache-shield' }, async ($, e) => {
    try {
      const now = await $.clock.now();
      const config = await loadConfig($);
      const state = await readOrInitState($, config);
      const stats = await loadStats($);
      let liveModel: string | undefined;
      try {
        liveModel = await $.session.model();
      } catch {
        liveModel = undefined;
      }
      const freshState =
        typeof liveModel === 'string' && liveModel.trim() !== ''
          ? { ...state, model: liveModel }
          : state;
      const reduced = reduceCacheShieldCommand(e.args, freshState, config, stats, now);

      if (reduced.configChanged) {
        await saveConfig($, reduced.config);
      }
      await writeStateAndStatus($, reduced.state, reduced.config, now);

      return {
        text: reduced.text,
        isTextDisplayOnly: true,
      };
    } catch {
      return {
        text: 'CacheShield: unable to read state right now.',
        isTextDisplayOnly: true,
      };
    }
  });

  on('command.run', { command: ['model', 'mcp', 'clear', 'rewind'] }, async ($, e, next) => {
    let shouldInvalidateAfter = false;
    try {
      if (e.origin.kind === 'plugin' && e.origin.name === 'cache-shield') {
        return next(e);
      }

      const now = await $.clock.now();
      const config = await loadConfig($);
      const state = await readOrInitState($, config);
      const check = evaluateCommandGuard(e.command, state, config, now);

      if (check.shouldGuard) {
        let answer: string | null = null;
        try {
          answer = await $.ui.ask(check.question, {
            options: [GUARD_PROCEED_OPTION, GUARD_CANCEL_OPTION],
            header: 'CacheShield',
          });
        } catch {
          // Dialog dismissed or headless refusal -> preserve cache.
          answer = GUARD_CANCEL_OPTION;
        }

        if (answer !== GUARD_PROCEED_OPTION) {
          const stats = await loadStats($);
          await saveStats($, {
            ...stats,
            bustsPrevented: stats.bustsPrevented + 1,
            estimatedSavedUsd: stats.estimatedSavedUsd + check.penaltyUsd,
          });
          return {
            text: GUARD_CANCELLED_TEXT,
            isTextDisplayOnly: true,
          };
        }
        shouldInvalidateAfter = true;
      }
    } catch {
      // Fail open if guard check itself errors.
      return next(e);
    }

    const result = await next(e);
    const resetsCache = e.command === 'clear' || e.command === 'rewind';
    if (shouldInvalidateAfter || resetsCache || e.command === 'model') {
      try {
        const now = await $.clock.now();
        const config = await loadConfig($);
        const state = await readOrInitState($, config);
        let nextModel: string | undefined;
        try {
          nextModel = await $.session.model();
        } catch {
          nextModel = undefined;
        }
        const hasModel = typeof nextModel === 'string' && nextModel.trim() !== '';
        const modelChanged = hasModel && nextModel !== state.model;
        if (shouldInvalidateAfter || resetsCache || modelChanged) {
          const invalidated = applyCacheInvalidated(state, config, now, nextModel);
          await writeStateAndStatus($, invalidated, config, now);
        } else if (
          e.command === 'model' &&
          typeof nextModel === 'string' &&
          nextModel.trim() !== ''
        ) {
          await writeStateAndStatus($, { ...state, model: nextModel }, config, now);
        }
      } catch {
        // Fail open after guarded command finishes.
      }
    }
    return result;
  });

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    try {
      if (e.props.hasSurvey || e.props.isCollapsed) {
        return next(e);
      }

      const held = await $.state.get({ plugin: 'cache-shield', key: 'session' });
      if (held.value === undefined) {
        return next(e);
      }

      const config = await loadConfig($);
      const now = await $.clock.now();
      const band = formatAbovePromptBand(held.value, config, now);
      if (band === null) {
        return next(e);
      }

      const { Box, Text } = $.ui.resolve(e);
      return Box({
        key: 'cache-shield-band',
        flexDirection: 'row',
        children: Text({
          color: band.color,
          wrap: 'truncate-end',
          maxLines: 1,
          children: band.text,
        }),
      });
    } catch {
      return next(e);
    }
  });
};
