import type {
  CacheShieldState,
  ModelForkRequest,
  ModelForkResult,
  On,
  PromptSubmitInput,
  TurnStepResult,
  TurnUsage,
} from 'claude-code';
import { describe, expect, mock, test, type Engine } from 'claude-code/testing';

declare module 'claude-code' {
  interface BuiltinToolInputs {
    mcp__test__ping: { payload: string };
  }
}

const START_TIME = 1_700_000_000_000;
const COMPOSER_ORIGIN = { kind: 'composer' as const };
const TERM_PRESENTATION = { isFullscreen: false, columns: 100 };

interface HarnessOptions {
  model?: string;
  platform?: 'macos' | 'linux' | 'windows' | 'wsl' | 'unknown';
  hidIdleMs?: number | null;
  repoMtimeMs?: number | null;
  claudeMd?: string;
  dotClaudeMd?: string | null;
  toolNames?: string[];
  storeEntries?: Record<string, unknown>;
  envVars?: Record<string, string>;
  settings?: Record<string, unknown>;
  forkHandler?: (req: ModelForkRequest) => ModelForkResult;
  forkDelayMs?: number;
  askAnswer?: string | 'dismiss';
}

interface HarnessRecorder {
  clock: ReturnType<typeof mock.clock>;
  forkRequests: ModelForkRequest[];
  submittedPrompts: PromptSubmitInput[];
  guardedCommandCalls: string[];
  logs: string[];
  statuses: Array<string | undefined>;
  modelCommandCalls: number;
  setModel: (name: string) => void;
  setHidIdleMs: (ms: number | null) => void;
  setClaudeMd: (content: string) => void;
  setDotClaudeMd: (content: string | null) => void;
  setToolNames: (names: string[]) => void;
  setRepoMtimeMs: (ms: number | null) => void;
  setAskAnswer: (answer: string | 'dismiss') => void;
  latestState: () => CacheShieldState | undefined;
}

function setupHarness(on: On, options: HarnessOptions = {}): HarnessRecorder {
  const clock = mock.clock(on, { now: START_TIME });
  mock.store(on, options.storeEntries ?? {});
  mock.env(on, options.envVars ?? {});

  let currentModel = options.model ?? 'claude-sonnet-4-6';
  const platform = options.platform ?? 'linux';
  let currentHidIdleMs = options.hidIdleMs === undefined ? 15_000 : options.hidIdleMs;
  let currentClaudeMd = options.claudeMd ?? '# Project rules\nUse strict TypeScript.\n';
  let currentDotClaudeMd: string | null = options.dotClaudeMd ?? null;
  let currentToolNames = options.toolNames ?? ['Read', 'Edit', 'Bash', 'Agent'];
  let currentRepoMtimeMs = options.repoMtimeMs ?? null;
  let currentAskAnswer = options.askAnswer ?? 'Cancel';
  const settings = options.settings ?? {};

  const forkRequests: ModelForkRequest[] = [];
  const submittedPrompts: PromptSubmitInput[] = [];
  const guardedCommandCalls: string[] = [];
  const logs: string[] = [];
  const statuses: Array<string | undefined> = [];
  const stateWrites: CacheShieldState[] = [];
  let modelCommandCalls = 0;

  on('session.start', (_$, e) => ({ cwd: e.cwd }));
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }));
  on('classic.SessionStart', () => ({}));
  on('session.compact', (_$, e) => ({
    messages: e.messages.slice(-1),
    tokensBefore: 120_000,
    tokensAfter: 18_000,
  }));

  on('session.model', () => ({ value: currentModel }));
  on('session.info', () => ({
    value: {
      transcriptPath: '/tmp/transcript.jsonl',
      platform,
      isHosted: false,
    },
  }));
  on('settings.read', () => ({ value: settings }));
  on('command.register', (_$, e) => ({ value: { command: e.name } }));
  on('tool.list', () => ({
    value: currentToolNames.map((name) => ({
      name,
      description: `${name} tool`,
      mcp: name.startsWith('mcp__'),
    })),
  }));

  on('fs.read', (_$, e) => {
    if (e.path.endsWith('/.claude/CLAUDE.md') || e.path === '.claude/CLAUDE.md') {
      return currentDotClaudeMd === null
        ? { deny: 'ENOENT' }
        : { value: currentDotClaudeMd };
    }
    if (e.path === 'CLAUDE.md' || e.path.endsWith('/CLAUDE.md')) {
      return { value: currentClaudeMd };
    }
    return { deny: 'ENOENT' };
  });

  on('fs.stat', (_$, e) => {
    if (currentRepoMtimeMs !== null) {
      return {
        value: {
          kind: 'file',
          size: 512,
          mtimeMs: currentRepoMtimeMs,
          isLink: false,
        },
      };
    }
    return { deny: 'ENOENT' };
  });

  on('process.run', (_$, e) => {
    if (currentHidIdleMs === null) {
      return {
        value: {
          exitCode: 1,
          stdout: '',
          stderr: 'command not found',
          isStdoutTruncated: false,
          isStderrTruncated: false,
        },
      };
    }
    if (e.argv[0] === 'ioreg') {
      const ns = Math.round(currentHidIdleMs * 1_000_000);
      return {
        value: {
          exitCode: 0,
          stdout: `    |   "HIDIdleTime" = ${ns}\n`,
          stderr: '',
          isStdoutTruncated: false,
          isStderrTruncated: false,
        },
      };
    }
    return {
      value: {
        exitCode: 0,
        stdout: `${currentHidIdleMs}\n`,
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    };
  });

  on('ui.log', (_$, e) => {
    logs.push(e.text);
    return { value: undefined };
  });

  on('ui.status', (_$, e) => {
    statuses.push(e.text);
    return { value: undefined };
  });

  on('state.set', (_$, e, next) => {
    if (e.plugin === 'cache-shield' && e.key === 'session') {
      stateWrites.push(e.value as CacheShieldState);
    }
    return next(e);
  });

  on('model.fork', async (_$, e) => {
    forkRequests.push(e);
    if (options.forkDelayMs !== undefined) {
      await clock.sleep(options.forkDelayMs);
    }
    if (options.forkHandler) {
      return { value: options.forkHandler(e) };
    }
    return {
      value: {
        isAnswered: true,
        text: 'ok',
        usage: {
          input_tokens: 12,
          output_tokens: 4,
          cache_read_input_tokens: 120_000,
          cache_creation_input_tokens: 0,
        },
      },
    };
  });

  on('prompt.submit', (_$, e) => {
    submittedPrompts.push(e);
    return { text: e.text };
  });

  on('turn.start', (_$, e) => ({ turnId: e.turnId }));
  on('turn.complete', (_$, e) => ({ text: e.answer, usage: e.usage }));

  on('agent.spawn', (_$, e) => ({
    model: e.model ?? currentModel,
    agentId: 'agent-1',
  }));

  on('command.run', { command: 'model' }, (_$, e) => {
    modelCommandCalls += 1;
    if (typeof e.args === 'string' && e.args.trim() !== '') {
      currentModel = e.args.trim();
    }
    return { text: 'Switched model.' };
  });

  for (const command of ['mcp', 'clear', 'rewind'] as const) {
    on('command.run', { command }, (_$, e) => {
      guardedCommandCalls.push(e.command);
      return { text: `Ran ${e.command}.` };
    });
  }

  on('command.run', { command: 'compact' }, (_$, e) => {
    submittedPrompts.push({ text: '/compact', wait: false, origin: e.origin });
    return { text: 'Context compacted.' };
  });

  on('tool.call', { tool: 'AskUserQuestion' }, (_$, e) => {
    if (currentAskAnswer === 'dismiss') {
      return { deny: 'User dismissed dialog' };
    }
    const questionText = e.questions[0]?.question ?? '';
    return {
      result: {
        questions: e.questions,
        answers: { [questionText]: currentAskAnswer },
      },
    };
  });

  return {
    clock,
    forkRequests,
    submittedPrompts,
    guardedCommandCalls,
    logs,
    statuses,
    get modelCommandCalls() {
      return modelCommandCalls;
    },
    setModel(name: string) {
      currentModel = name;
    },
    setHidIdleMs(ms: number | null) {
      currentHidIdleMs = ms;
    },
    setClaudeMd(content: string) {
      currentClaudeMd = content;
    },
    setDotClaudeMd(content: string | null) {
      currentDotClaudeMd = content;
    },
    setToolNames(names: string[]) {
      currentToolNames = names;
    },
    setRepoMtimeMs(ms: number | null) {
      currentRepoMtimeMs = ms;
    },
    setAskAnswer(answer: string | 'dismiss') {
      currentAskAnswer = answer;
    },
    latestState() {
      return stateWrites[stateWrites.length - 1];
    },
  };
}

function registerWarmTurnStep(on: On, usage: TurnUsage): void {
  on('turn.step', async function* (_$, e): AsyncGenerator<never, TurnStepResult> {
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'Done.',
      toolUses: [],
      stopReason: 'end_turn',
      usage,
    };
  });
}

async function runWarmTurn(
  $: Engine,
  turnId: string,
  usage: TurnUsage,
): Promise<void> {
  await $.turn.start({ text: 'Inspect codebase', turnId });
  const stream = $.turn.step({
    turnId,
    index: 0,
    model: usage.model,
    messageCount: 4,
  });
  for await (const _chunk of stream) {
    // Drain stream chunks.
  }
  await stream.result;
  await $.turn.complete({
    turnId,
    answer: 'Done.',
    durationMs: 1_500,
    isAborted: false,
    reason: 'answer',
    usage,
  });
}

function usageWithCache(
  tokens: number,
  model = 'claude-sonnet-4-6',
  extra: Partial<TurnUsage> = {},
): TurnUsage {
  return {
    model,
    input_tokens: 400,
    output_tokens: 120,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: tokens,
    ...extra,
  };
}

async function runCacheShield($: Engine, args = 'status') {
  return $.command.run({
    command: 'cache-shield',
    args,
    origin: COMPOSER_ORIGIN,
    presentation: TERM_PRESENTATION,
  });
}

const ABOVE_PROMPT_PROPS = {
  hasSurvey: false,
  isCollapsed: false,
  isWorking: false,
  maxRows: 4,
  bodyColumns: 90,
  scroll: { offset: 0, bodyRows: 4 },
  view: {},
};

describe('CacheShield Tier-1 Claude Code Mod', () => {
  test('EV ping decision: warms when EV is positive and skips when AFK', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      hidIdleMs: 15_000, // pReturn = 0.65 -> positive EV for 120k tokens
    });
    const usage: TurnUsage = {
      model: 'claude-sonnet-4-6',
      input_tokens: 500,
      output_tokens: 120,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 120_000,
      ephemeral_5m_input_tokens: 120_000,
      ephemeral_1h_input_tokens: 0,
    };
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);

    // 255s elapsed -> 45s left (> 30s leadMs): should NOT warm yet
    await h.clock.advance(255_000);
    expect(h.forkRequests).toHaveLength(0);

    // 270s elapsed -> 30s left (<= 30s leadMs) with active HID: MUST warm
    await h.clock.advance(15_000);
    expect(h.forkRequests).toHaveLength(1);
    expect(h.forkRequests[0]?.prompt).toContain('Reply with ok');
    expect(h.forkRequests[0]?.effort).toBeUndefined();

    // Now user goes AFK (15 minutes idle -> pReturn = 0.02 -> negative EV)
    h.setHidIdleMs(900_000);
    await h.clock.advance(285_000);
    expect(h.forkRequests).toHaveLength(1);
  });

  test('dead-prefix disarm: disarms warming immediately when fork reads < 50% of cached prefix', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      hidIdleMs: 10_000,
      forkHandler: () => ({
        isAnswered: true,
        text: 'ok',
        usage: {
          input_tokens: 10,
          output_tokens: 4,
          cache_read_input_tokens: 12_000, // < 50% of 120,000
          cache_creation_input_tokens: 108_000,
        },
      }),
    });
    const usage: TurnUsage = {
      model: 'claude-sonnet-4-6',
      input_tokens: 500,
      output_tokens: 100,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 120_000,
    };
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);

    // Enter lead window -> first ping sees dead prefix and disarms
    await h.clock.advance(270_000);
    expect(h.forkRequests).toHaveLength(1);
    expect(h.logs.some((line) => line.includes('dead prefix'))).toBe(true);

    // Subsequent ticks must NOT burn money on a disarmed prefix
    await h.clock.advance(30_000);
    expect(h.forkRequests).toHaveLength(1);
  });

  test('subagent shield override: bypasses maxIdlePings and AFK during slow Bash call and suppresses auto-compact', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      hidIdleMs: 900_000, // AFK normally
      storeEntries: {
        config: {
          enabled: true,
          autoCompactOnExpiry: true,
          guardEnabled: true,
          minTokens: 25_000,
          compactMinTokens: 100_000,
          guardMinTokens: 50_000,
          minEvUsd: 0.05,
          maxIdlePings: 0, // zero idle pings allowed normally
          ttlOverrideMs: null,
        },
      },
    });
    const usage: TurnUsage = {
      model: 'claude-sonnet-4-6',
      input_tokens: 400,
      output_tokens: 100,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 120_000,
    };
    registerWarmTurnStep(on, usage);

    on('tool.call', { tool: 'Bash' }, async () => {
      await h.clock.sleep(300_000);
      return {
        result: {
          stdout: 'build succeeded\n',
          stderr: '',
          interrupted: false,
          isImage: false,
        },
      };
    });

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);

    // Start slow Bash tool on main loop
    const slowBash = $.tool.call({ tool: 'Bash', command: 'npm run build-all' });
    await h.clock.settle();

    // Verify AbovePrompt band shows shield notice
    const band = await $.ui.mount({
      plugin: 'cache-shield',
      surface: 'terminal',
      component: 'AbovePrompt',
      props: ABOVE_PROMPT_PROPS,
    });
    const shieldText = await band.find({ type: 'Text', text: /Shielding parent cache/ });
    expect(shieldText).toBeDefined();
    await band.unmount();

    // Advance into lead window while slow Bash is still running
    await h.clock.advance(270_000);
    expect(h.forkRequests).toHaveLength(1);
    expect(h.submittedPrompts).toHaveLength(0);
    expect(h.statuses.some((s) => typeof s === 'string' && s.includes('🛡'))).toBe(true);

    // Finish slow Bash
    await h.clock.advance(30_000);
    await slowBash;
  });

  test('warm-edge /compact trigger: submits /compact once right before expiry when opt-in enabled and AFK', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      hidIdleMs: 900_000, // AFK -> pReturn = 0.02 < 0.10 -> warming will NOT fire
    });
    const usage: TurnUsage = {
      model: 'claude-sonnet-4-6',
      input_tokens: 500,
      output_tokens: 200,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 140_000,
    };
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });

    // Opt in via slash command
    const toggle = await $.command.run({
      command: 'cache-shield',
      args: 'compact on',
      origin: COMPOSER_ORIGIN,
      presentation: TERM_PRESENTATION,
    });
    expect(toggle.text).toContain('enabled');

    await runWarmTurn($, 'turn-1', usage);

    // Advance into lead window (270s elapsed -> 30s left)
    await h.clock.advance(270_000);
    expect(h.forkRequests).toHaveLength(0);
    expect(h.submittedPrompts).toHaveLength(1);
    expect(h.submittedPrompts[0]?.text).toBe('/compact');
    expect(h.logs.some((line) => line.includes('auto-compacting'))).toBe(true);

    // Next tick before expiry must NOT submit /compact a second time (COMPACT_PENDING)
    await h.clock.advance(15_000);
    expect(h.submittedPrompts).toHaveLength(1);

    // Session compaction resets state cleanly
    await $.session.compact({
      trigger: 'manual',
      messages: [{ role: 'user', text: 'Continue refactoring', toolUses: [] }],
    });
    const status = await $.command.run({
      command: 'cache-shield',
      args: 'status',
      origin: COMPOSER_ORIGIN,
      presentation: TERM_PRESENTATION,
    });
    expect(status.text).toContain('(COLD)');
  });

  test('/model bust-guard cancellation: cancels command and preserves cache when user selects Cancel', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      askAnswer: 'Cancel',
    });
    const usage: TurnUsage = {
      model: 'claude-sonnet-4-6',
      input_tokens: 300,
      output_tokens: 100,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 120_000,
    };
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);

    // User chooses Cancel -> /model does NOT run
    const cancelled = await $.command.run({
      command: 'model',
      args: 'claude-opus-4-6',
      origin: COMPOSER_ORIGIN,
      presentation: TERM_PRESENTATION,
    });
    expect(cancelled.text).toBe('Cancelled by CacheShield — cache preserved.');
    expect(h.modelCommandCalls).toBe(0);

    // User chooses Proceed anyway -> /model runs through next(e)
    h.setAskAnswer('Proceed anyway');
    const proceeded = await $.command.run({
      command: 'model',
      args: 'claude-opus-4-6',
      origin: COMPOSER_ORIGIN,
      presentation: TERM_PRESENTATION,
    });
    expect(proceeded.text).toBe('Switched model.');
    expect(h.modelCommandCalls).toBe(1);
  });

  test('CLAUDE.md drift warning: shows non-blocking warning in AbovePrompt and logs once', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      claudeMd: '# Version 1\n',
    });
    const usage: TurnUsage = {
      model: 'claude-sonnet-4-6',
      input_tokens: 300,
      output_tokens: 100,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 100_000,
    };
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);

    // Mutate CLAUDE.md mid-session while cache is warm
    h.setClaudeMd('# Version 2 — extra instructions\n');
    await $.prompt.submit({
      text: 'Continue refactoring',
      wait: false,
      origin: COMPOSER_ORIGIN,
    });

    expect(h.logs.filter((l) => l.includes('CLAUDE.md changed'))).toHaveLength(1);

    const band = await $.ui.mount({
      plugin: 'cache-shield',
      surface: 'terminal',
      component: 'AbovePrompt',
      props: ABOVE_PROMPT_PROPS,
    });
    const warning = await band.find({ type: 'Text', text: /CLAUDE\.md changed/ });
    expect(warning).toBeDefined();
    await band.unmount();
  });

  test('/model switch while COLD updates /cache-shield status and pricing immediately', async ($, on) => {
    const h = setupHarness(on, { model: 'claude-sonnet-4-6' });

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });

    const before = await runCacheShield($);
    expect(before.text).toContain('claude-sonnet-4-6 (Sonnet 4.6, $3/MTok in)');

    h.setModel('claude-haiku-5-5');
    await $.command.run({
      command: 'model',
      args: 'claude-haiku-5-5',
      origin: COMPOSER_ORIGIN,
      presentation: TERM_PRESENTATION,
    });

    const after = await runCacheShield($);
    expect(after.text).toContain('claude-haiku-5-5 (Haiku 5.5, $0.5/MTok in)');
    expect((h.latestState())?.model).toBe('claude-haiku-5-5');
  });

  test('/model switch while WARM with Proceed resets cache to COLD and updates model', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      askAnswer: 'Proceed anyway',
    });
    const usage = usageWithCache(120_000);
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);
    expect((h.latestState())?.phase).toBe('WARM');

    const proceeded = await $.command.run({
      command: 'model',
      args: 'claude-opus-4-6',
      origin: COMPOSER_ORIGIN,
      presentation: TERM_PRESENTATION,
    });
    expect(proceeded.text).toBe('Switched model.');
    expect(h.modelCommandCalls).toBe(1);

    const state = h.latestState();
    expect(state?.model).toBe('claude-opus-4-6');
    expect(state?.phase).toBe('COLD');
    expect(state?.cachedTokens).toBe(0);
  });

  test('/model switch while WARM dismissed by the guard preserves model and cache', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      askAnswer: 'dismiss',
    });
    const usage = usageWithCache(120_000);
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);

    const cancelled = await $.command.run({
      command: 'model',
      args: 'claude-opus-4-6',
      origin: COMPOSER_ORIGIN,
      presentation: TERM_PRESENTATION,
    });
    expect(cancelled.text).toBe('Cancelled by CacheShield — cache preserved.');

    const state = h.latestState();
    expect(state?.model).toBe('claude-sonnet-4-6');
    expect(state?.phase).toBe('WARM');
    expect(state?.cachedTokens).toBe(120_000);
  });

  test('slash commands update config, persist it, and survive a session restart', async ($, on) => {
    const h = setupHarness(on, { model: 'claude-sonnet-4-6' });
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });

    expect((await runCacheShield($)).text).toContain('CacheShield Status');
    expect((await runCacheShield($, 'off')).text).toContain('paused');
    expect((await runCacheShield($, 'on')).text).toContain('enabled');
    expect((await runCacheShield($, 'compact on')).text).toContain('enabled');
    expect((await runCacheShield($, 'compact off')).text).toContain('disabled');
    expect((await runCacheShield($, 'guard on')).text).toContain('enabled');
    expect((await runCacheShield($, 'guard off')).text).toContain('disabled');
    expect((await runCacheShield($, 'ttl 5m')).text).toContain('5m');
    expect((await runCacheShield($, 'ttl 1h')).text).toContain('1h');
    const config = await runCacheShield($, 'config');
    expect(config.text).toContain('CacheShield Configuration');
    expect(config.text).toContain('enabled:             on');
    expect(config.text).toContain('autoCompactOnExpiry: off');
    expect(config.text).toContain('guardEnabled:        off');
    expect(config.text).toContain('ttl:                 1h (manual override)');
    expect((await runCacheShield($, 'bogus')).text).toContain('Usage: /cache-shield');

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    const configAfterRestart = await runCacheShield($, 'config');
    expect(configAfterRestart.text).toContain('guardEnabled:        off');
    expect(configAfterRestart.text).toContain('ttl:                 1h (manual override)');
  });

  test('TTL auto-detection: env override wins over the default', async ($, on) => {
    setupHarness(on, {
      model: 'claude-sonnet-4-6',
      envVars: { ANTHROPIC_CACHE_TTL: '1h' },
    });
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });

    expect((await runCacheShield($)).text).toContain('TTL window:     1h (auto-env');
  });

  test('TTL auto-detection: settings beat usage, and usage only applies by default', async ($, on) => {
    setupHarness(on, {
      model: 'claude-sonnet-4-6',
      settings: { cacheTtl: '1h' },
    });
    const usage = usageWithCache(120_000, 'claude-sonnet-4-6', {
      ephemeral_1h_input_tokens: 120_000,
    });
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    expect((await runCacheShield($)).text).toContain('TTL window:     1h (auto-settings');

    await runWarmTurn($, 'turn-1', usage);
    expect((await runCacheShield($)).text).toContain('TTL window:     1h (auto-settings');
  });

  test('TTL auto-detection: usage sets 1h when no env or settings override exists', async ($, on) => {
    setupHarness(on, { model: 'claude-sonnet-4-6' });
    const usage = usageWithCache(120_000, 'claude-sonnet-4-6', {
      ephemeral_1h_input_tokens: 120_000,
    });
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);

    expect((await runCacheShield($)).text).toContain('TTL window:     1h (auto-usage');
  });

  test('TTL auto-detection: manual override beats env and usage', async ($, on) => {
    setupHarness(on, {
      model: 'claude-sonnet-4-6',
      envVars: { ANTHROPIC_CACHE_TTL: '1h' },
    });
    const usage = usageWithCache(120_000, 'claude-sonnet-4-6', {
      ephemeral_1h_input_tokens: 120_000,
    });
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runCacheShield($, 'ttl 5m');
    await runWarmTurn($, 'turn-1', usage);

    expect((await runCacheShield($)).text).toContain('TTL window:     5m (manual');
  });

  test('presence: warming skips below minTokens', async ($, on) => {
    const h = setupHarness(on, { model: 'claude-sonnet-4-6', hidIdleMs: 15_000 });
    const usage = usageWithCache(10_000);
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);
    await h.clock.advance(270_000);

    expect(h.forkRequests).toHaveLength(0);
  });

  test('presence: maxIdlePings stops idle warming', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      hidIdleMs: 15_000,
      storeEntries: { config: { maxIdlePings: 0 } },
    });
    const usage = usageWithCache(120_000);
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);
    await h.clock.advance(270_000);

    expect(h.forkRequests).toHaveLength(0);
  });

  test('presence: a recent repo edit overrides AFK and warms', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      hidIdleMs: 900_000,
    });
    const usage = usageWithCache(120_000);
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);
    await h.clock.advance(240_000);
    h.setRepoMtimeMs(h.clock.now() - 60_000);
    await h.clock.advance(30_000);

    expect(h.forkRequests).toHaveLength(1);
  });

  test('presence: unavailable HID probe on WSL fails open without crashing the tick', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      platform: 'wsl',
      hidIdleMs: null,
    });
    const usage = usageWithCache(120_000);
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);
    await h.clock.advance(270_000);

    expect(h.forkRequests).toHaveLength(1);
  });

  test('overlapping ticks do not fire a second fork while pingInFlightAt is set', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      hidIdleMs: 15_000,
      forkDelayMs: 45_000,
    });
    const usage = usageWithCache(120_000);
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);
    await h.clock.advance(270_000);
    expect(h.forkRequests).toHaveLength(1);

    await h.clock.advance(15_000);
    expect(h.forkRequests).toHaveLength(1);

    await h.clock.advance(30_000);
    expect(h.forkRequests).toHaveLength(1);
  });

  test('subagent shield: Agent tool suppresses auto-compact and returns to WARM', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      hidIdleMs: 900_000,
      storeEntries: {
        config: { autoCompactOnExpiry: true, maxIdlePings: 0 },
      },
    });
    const usage = usageWithCache(120_000);
    registerWarmTurnStep(on, usage);

    on('tool.call', { tool: 'Agent' }, async () => {
      await h.clock.sleep(285_000);
      return {
        result: {
          agentId: 'agent-1',
          content: [{ type: 'text' as const, text: 'done' }],
          totalToolUseCount: 0,
          totalDurationMs: 1_000,
          totalTokens: 10,
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            server_tool_use: null,
            service_tier: null,
            cache_creation: null,
          },
        },
      };
    });

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);

    const agentCall = $.tool.call({
      tool: 'Agent',
      description: 'Do work',
      prompt: 'Inspect the repository',
      subagent_type: 'general-purpose',
    });
    await h.clock.settle();
    expect((h.latestState())?.phase).toBe('SUBAGENT_SHIELD');

    await h.clock.advance(270_000);
    expect(h.submittedPrompts).toHaveLength(0);
    expect(h.forkRequests.length).toBeGreaterThan(0);

    await h.clock.advance(15_000);
    await agentCall;
    const afterAgent = h.latestState();
    expect(afterAgent?.inFlightSubagents).toBe(0);
    expect(afterAgent?.trackedAgentIds).toHaveLength(0);
    expect(afterAgent?.phase).not.toBe('SUBAGENT_SHIELD');
  });

  test('subagent shield: mcp__ tool suppresses auto-compact and returns to WARM', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      hidIdleMs: 900_000,
      storeEntries: {
        config: { autoCompactOnExpiry: true, maxIdlePings: 0 },
      },
    });
    const usage = usageWithCache(120_000);
    registerWarmTurnStep(on, usage);

    on('tool.call', { tool: 'mcp__test__ping' }, async () => {
      await h.clock.sleep(285_000);
      return { result: { ok: true } };
    });

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);

    const mcpCall = $.tool.call({ tool: 'mcp__test__ping', payload: 'x' });
    await h.clock.settle();
    expect((h.latestState())?.phase).toBe('SUBAGENT_SHIELD');

    await h.clock.advance(270_000);
    expect(h.submittedPrompts).toHaveLength(0);

    await h.clock.advance(15_000);
    await mcpCall;
    const afterMcp = h.latestState();
    expect(afterMcp?.inFlightLongTools).toBe(0);
    expect(afterMcp?.phase).not.toBe('SUBAGENT_SHIELD');
  });

  test('bust guard: mcp, clear, and rewind are guarded above threshold', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      askAnswer: 'Cancel',
    });
    const usage = usageWithCache(120_000);
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);

    for (const command of ['mcp', 'clear', 'rewind'] as const) {
      const result = await $.command.run({
        command,
        args: '',
        origin: COMPOSER_ORIGIN,
        presentation: TERM_PRESENTATION,
      });
      expect(result.text).toBe('Cancelled by CacheShield — cache preserved.');
    }
    expect(h.guardedCommandCalls).toHaveLength(0);
  });

  test('bust guard: guard off and below-threshold commands pass through', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      askAnswer: 'Cancel',
    });
    const usage = usageWithCache(30_000);
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);

    const below = await $.command.run({
      command: 'mcp',
      args: '',
      origin: COMPOSER_ORIGIN,
      presentation: TERM_PRESENTATION,
    });
    expect(below.text).toBe('Ran mcp.');

    await runCacheShield($, 'guard off');
    const guardOff = await $.command.run({
      command: 'clear',
      args: '',
      origin: COMPOSER_ORIGIN,
      presentation: TERM_PRESENTATION,
    });
    expect(guardOff.text).toBe('Ran clear.');
    expect(h.guardedCommandCalls).toEqual(['mcp', 'clear']);
  });

  test('prefix drift: tool-list change warns once per fingerprint', async ($, on) => {
    const h = setupHarness(on, { model: 'claude-sonnet-4-6' });
    const usage = usageWithCache(120_000);
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);

    h.setToolNames(['Read', 'Edit', 'Bash']);
    await $.prompt.submit({
      text: 'Continue',
      wait: false,
      origin: COMPOSER_ORIGIN,
    });
    await $.prompt.submit({
      text: 'Continue again',
      wait: false,
      origin: COMPOSER_ORIGIN,
    });

    expect(h.logs.filter((line) => line.includes('Tool list changed'))).toHaveLength(1);
  });

  test('prefix drift: .claude/CLAUDE.md mutation warns', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      dotClaudeMd: '# Dot v1\n',
    });
    const usage = usageWithCache(120_000);
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);

    h.setDotClaudeMd('# Dot v2\n');
    await $.prompt.submit({
      text: 'Continue',
      wait: false,
      origin: COMPOSER_ORIGIN,
    });

    expect(h.logs.filter((line) => line.includes('CLAUDE.md changed'))).toHaveLength(1);
  });

  test('AbovePrompt: WARM band renders and COLD band is silent', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      hidIdleMs: 900_000, // AFK: no keepalive ping refreshes the TTL
    });
    const usage = usageWithCache(120_000);
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);

    const warmBand = await $.ui.mount({
      plugin: 'cache-shield',
      surface: 'terminal',
      component: 'AbovePrompt',
      props: ABOVE_PROMPT_PROPS,
    });
    expect(await warmBand.find({ type: 'Text', text: /Cache warm/ })).toBeDefined();
    await warmBand.unmount();

    await h.clock.advance(300_000);
    const coldBand = await $.ui.mount({
      plugin: 'cache-shield',
      surface: 'terminal',
      component: 'AbovePrompt',
      props: ABOVE_PROMPT_PROPS,
    });
    expect(await coldBand.find({ type: 'Text', text: /Cache warm/ })).toBeUndefined();
    await coldBand.unmount();
  });

  test('AbovePrompt: COOLED_DOWN band explains the disarmed prefix', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      forkHandler: () => ({
        isAnswered: true,
        text: 'ok',
        usage: {
          input_tokens: 10,
          output_tokens: 4,
          cache_read_input_tokens: 12_000,
          cache_creation_input_tokens: 108_000,
        },
      }),
    });
    const usage = usageWithCache(120_000);
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);
    await h.clock.advance(270_000);

    const band = await $.ui.mount({
      plugin: 'cache-shield',
      surface: 'terminal',
      component: 'AbovePrompt',
      props: ABOVE_PROMPT_PROPS,
    });
    expect(await band.find({ type: 'Text', text: /disarmed/ })).toBeDefined();
    await band.unmount();
  });

  test('native resets: /clear, /rewind, and session.compact reset cache state', async ($, on) => {
    const h = setupHarness(on, {
      model: 'claude-sonnet-4-6',
      askAnswer: 'Proceed anyway',
    });
    const usage = usageWithCache(120_000);
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });

    for (const [index, command] of ['clear', 'rewind'].entries()) {
      await runWarmTurn($, `turn-${command}`, usage);
      expect((h.latestState())?.phase).toBe('WARM');

      const result = await $.command.run({
        command,
        args: '',
        origin: COMPOSER_ORIGIN,
        presentation: TERM_PRESENTATION,
      });
      expect(result.text).toBe(`Ran ${command}.`);
      expect(h.guardedCommandCalls[index]).toBe(command);

      const state = h.latestState();
      expect(state?.phase).toBe('COLD');
      expect(state?.cachedTokens).toBe(0);
    }

    await runWarmTurn($, 'turn-compact', usage);
    await $.session.compact({
      trigger: 'manual',
      messages: [{ role: 'user', text: 'Continue', toolUses: [] }],
    });
    const compacted = h.latestState();
    expect(compacted?.phase).toBe('COLD');
    expect(compacted?.cachedTokens).toBe(18_000);
  });

  test('session.end cancels the background tick timer', async ($, on) => {
    const h = setupHarness(on, { model: 'claude-sonnet-4-6' });
    const usage = usageWithCache(120_000);
    registerWarmTurnStep(on, usage);

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true });
    await runWarmTurn($, 'turn-1', usage);

    await $.session.end({
      reason: 'prompt_input_exit',
      sessionId: 'session-1',
      resume: { id: 'session-1' },
    });
    await h.clock.advance(270_000);

    expect(h.forkRequests).toHaveLength(0);
  });
});
