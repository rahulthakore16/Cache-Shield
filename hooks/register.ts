import type { EngineInterface, Register, Timer, ToolCallInput } from 'claude-code';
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
  REPO_EDIT_WINDOW_MS,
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
    // Config persistence is best-effort; a failed write must not break the hook.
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
    // Stats are best-effort; a failed write must not break the hook.
  }
}

async function readSessionModel($: EngineInterface): Promise<string | undefined> {
  try {
    const model = await $.session.model();
    return typeof model === 'string' && model.trim() !== '' ? model : undefined;
  } catch {
    return undefined;
  }
}

async function detectTtlAndModel(
  $: EngineInterface,
  config: CacheShieldConfig,
): Promise<{ model: string; ttlMs: number; ttlSource: CacheShieldState['ttlSource'] }> {
  const model = (await readSessionModel($)) ?? 'claude-sonnet-4-6';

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
  } catch {}
  const detected = await detectTtlAndModel($, config);
  return createInitialState(detected.model, detected.ttlMs, detected.ttlSource, config.enabled);
}

// State and status updates must never break a host event.
async function writeStateAndStatus(
  $: EngineInterface,
  state: CacheShieldState,
  config: CacheShieldConfig,
  now: number,
): Promise<void> {
  try {
    await $.state.set({ plugin: 'cache-shield', key: 'session' }, state);
  } catch {}
  try {
    $.ui.status(formatStatusLine(state, config, now));
  } catch {}
}

async function readStateContext($: EngineInterface): Promise<{
  now: number;
  config: CacheShieldConfig;
  state: CacheShieldState;
}> {
  const now = await $.clock.now();
  const config = await loadConfig($);
  const state = await readOrInitState($, config);
  return { now, config, state };
}

async function updateSessionState(
  $: EngineInterface,
  apply: (state: CacheShieldState, config: CacheShieldConfig, now: number) => CacheShieldState,
): Promise<void> {
  const { now, config, state } = await readStateContext($);
  await writeStateAndStatus($, apply(state, config, now), config, now);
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
    } catch {}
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
    const probe = await $.process.run(argv, { timeoutMs: 2_000 });
    return parseHidIdleMs(platform, probe.stdout, probe.exitCode);
  } catch {
    return null;
  }
}

async function runBackgroundTick($: EngineInterface): Promise<void> {
  try {
    const { now, config, state } = await readStateContext($);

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
        now - latestRepoEditMtimeMs < REPO_EDIT_WINDOW_MS;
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
      // A slash-prefixed $.prompt.submit is rejected while busy or headless.
      try {
        await $.command.run({ command: 'compact' });
      } catch {}
    }
  } catch {
    // Background ticks are best-effort; a host failure must not stop the timer.
  }
}

function extractEditedFilePath(event: ToolCallInput): string | undefined {
  if (event.tool === 'Edit' || event.tool === 'Write') {
    return typeof event.file_path === 'string' ? event.file_path : undefined;
  }
  if (event.tool === 'NotebookEdit') {
    return typeof event.notebook_path === 'string' ? event.notebook_path : undefined;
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

      const state =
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

      await writeStateAndStatus(
        $,
        {
          ...state,
          claudeMdHash: hashes.claudeMdHash ?? state.claudeMdHash,
          toolsHash: hashes.toolsHash ?? state.toolsHash,
          pingInFlightAt: null,
          lastUserActivityAt: state.lastUserActivityAt ?? now,
        },
        config,
        now,
      );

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
    } catch {}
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
        const { now, config, state: current } = await readStateContext($);
        const cleared = applySessionReset(current, config, current.model, now);
        await writeStateAndStatus($, cleared, config, now);
      }
    } catch {}
    return result;
  });

  on('session.compact', async ($, e, next) => {
    const result = await next(e);
    try {
      if (e.agentId === undefined && !('skip' in result && result.skip !== undefined)) {
        await updateSessionState($, (state, config, now) =>
          applySessionCompact(state, config, result.tokensAfter, now),
        );
      }
    } catch {}
    return result;
  }).catch(($, e, next) => next(e));

  on('turn.start', async ($, e, next) => {
    const result = await next(e);
    try {
      if (e.agentId === undefined) {
        await updateSessionState($, applyTurnStart);
      }
    } catch {}
    return result;
  });

  on('turn.step', async function* ($, e, next) {
    const stream = next(e);
    for await (const chunk of stream) {
      yield chunk;
    }
    const stepResult = await stream.result;
    const usage = stepResult.usage;
    try {
      if (e.agentId === undefined && usage !== null) {
        await updateSessionState($, (state, config, now) =>
          applyUsageToState(state, config, usage, now),
        );
      }
    } catch {}
    return stepResult;
  });

  on('turn.complete', async ($, e, next) => {
    const result = await next(e);
    try {
      await updateSessionState($, (state, config, now) =>
        applyTurnComplete(state, config, e.usage, e.agentId, now),
      );
    } catch {}
    return result;
  });

  on('tool.call', async ($, e, next) => {
    const isParentCall = e.agentId === undefined;
    const toolName = e.tool;
    const tracksShield =
      isParentCall && (isSubagentTool(toolName) || isLongRunningTool(toolName));
    const editedPath = isParentCall ? extractEditedFilePath(e) : undefined;

    if (tracksShield || editedPath !== undefined) {
      try {
        await updateSessionState($, (state, config, now) =>
          applyToolStart(state, config, toolName, editedPath, now),
        );
      } catch {}
    }

    try {
      return await next(e);
    } finally {
      if (tracksShield) {
        try {
          await updateSessionState($, (state, config, now) =>
            applyToolEnd(state, config, toolName, now),
          );
        } catch {}
      }
    }
  }).catch(($, e, next) => next(e));

  on('agent.spawn', async ($, e, next) => {
    const result = await next(e);
    const spawnedAgentId = result.agentId;
    try {
      if (
        !('deny' in result && result.deny !== undefined) &&
        spawnedAgentId !== undefined
      ) {
        await updateSessionState($, (state, config, now) =>
          applyAgentSpawned(state, config, spawnedAgentId, now),
        );
      }
    } catch {}
    return result;
  }).catch(($, e, next) => next(e));

  on('prompt.submit', async ($, e, next) => {
    try {
      const { now, config, state: current } = await readStateContext($);
      const hashes = await computePrefixHashes($);
      const drift = evaluatePrefixDrift(
        current,
        config,
        now,
        hashes.claudeMdHash,
        hashes.toolsHash,
      );

      await writeStateAndStatus(
        $,
        {
          ...current,
          lastUserActivityAt: now,
          claudeMdHash: hashes.claudeMdHash ?? current.claudeMdHash,
          toolsHash: hashes.toolsHash ?? current.toolsHash,
          bustWarning: drift.warning,
          lastLoggedBustFingerprint:
            drift.shouldLog && drift.warning !== null
              ? drift.warning.fingerprint
              : current.lastLoggedBustFingerprint,
        },
        config,
        now,
      );

      if (drift.shouldLog && drift.warning !== null) {
        $.ui.log(`CacheShield: ${drift.warning.summary}`);
      }
    } catch {}
    return next(e);
  }).catch(($, e, next) => next(e));

  on('command.run', { command: 'cache-shield' }, async ($, e) => {
    try {
      const { now, config, state } = await readStateContext($);
      const stats = await loadStats($);
      const liveModel = await readSessionModel($);
      const freshState = liveModel === undefined ? state : { ...state, model: liveModel };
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
    let guardProceeded = false;
    try {
      if (e.origin.kind === 'plugin' && e.origin.name === 'cache-shield') {
        return next(e);
      }

      const { now, config, state } = await readStateContext($);
      const check = evaluateCommandGuard(e.command, state, config, now);

      if (check.shouldGuard) {
        let answer: string | null = null;
        try {
          answer = await $.ui.ask(check.question, {
            options: [GUARD_PROCEED_OPTION, GUARD_CANCEL_OPTION],
            header: 'CacheShield',
          });
        } catch {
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
        guardProceeded = true;
      }
    } catch {
      return next(e);
    }

    const result = await next(e);
    const resetsCache = e.command === 'clear' || e.command === 'rewind';
    if (guardProceeded || resetsCache || e.command === 'model') {
      try {
        const { now, config, state } = await readStateContext($);
        const nextModel = await readSessionModel($);
        const modelChanged = nextModel !== undefined && nextModel !== state.model;
        if (guardProceeded || resetsCache || modelChanged) {
          const invalidated = applyCacheInvalidated(state, config, now, nextModel);
          await writeStateAndStatus($, invalidated, config, now);
        } else if (e.command === 'model' && nextModel !== undefined) {
          await writeStateAndStatus($, { ...state, model: nextModel }, config, now);
        }
      } catch {}
    }
    return result;
  }).catch(($, e, next) => next(e));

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
