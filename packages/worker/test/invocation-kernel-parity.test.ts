import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configService } from '@haive/shared';
import type { SandboxRunSpec } from '../src/sandbox/sandbox-runner.js';
import type { CliCommandSpec } from '../src/cli-adapters/types.js';

const boundary = vi.hoisted(() => ({
  run: vi.fn(),
  warn: vi.fn(),
  redis: [] as unknown[][],
  db: vi.fn(() => {
    throw new Error('unexpected database access');
  }),
  controller: null as AbortController | null,
  stop: vi.fn(),
  subscriber: null as EventEmitter | null,
  input: [] as string[],
}));
vi.mock('@haive/shared/logger', async (original) => {
  const actual = await original<typeof import('@haive/shared/logger')>();
  return {
    ...actual,
    logger: {
      ...actual.logger,
      child: (...args: Parameters<typeof actual.logger.child>) => {
        const child = actual.logger.child(...args);
        child.warn = boundary.warn;
        return child;
      },
    },
  };
});
vi.mock('../src/db.js', () => ({ getDb: boundary.db }));
vi.mock('../src/redis.js', () => ({
  getRedis: () => ({
    publish: async (channel: string, payload: string) => {
      boundary.redis.push(['publish', channel, payload]);
      boundary.subscriber?.emit('message', channel, payload);
      return 1;
    },
    multi: () => {
      const pipeline = {
        xadd: (...args: unknown[]) => {
          boundary.redis.push(['xadd', ...args]);
          return pipeline;
        },
        expire: (...args: unknown[]) => {
          boundary.redis.push(['expire', ...args]);
          return pipeline;
        },
        exec: async () => [],
      };
      return pipeline;
    },
  }),
  getPatientRedis: () => ({
    duplicate: () => {
      boundary.subscriber = Object.assign(new EventEmitter(), {
        subscribe: async (channel: string) => {
          boundary.input.push(`subscribe:${channel}`);
        },
        unsubscribe: async () => {
          boundary.input.push('unsubscribe');
        },
        quit: async () => {
          boundary.input.push('quit');
        },
      });
      return boundary.subscriber;
    },
  }),
}));
vi.mock('../src/queues/cli-exec/run-superseded.js', () => ({
  SUPERSEDED_RUN_ERROR: 'superseded fixture',
  watchSupersededRun: () => ({
    signal: boundary.controller!.signal,
    poll: async () => boundary.controller!.signal.aborted,
    stop: boundary.stop,
  }),
}));
vi.mock('../src/queues/cli-exec/preempt-mark.js', () => ({
  consumePreemptionMark: async () => false,
}));
vi.mock('../src/sandbox/sandbox-runner.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/sandbox-runner.js')>()),
  runInSandbox: boundary.run,
}));

import { createSandboxSpawner, executeCliSpec } from '../src/queues/cli-exec/exec-core.js';
import { executePreparedInvocation } from '../src/queues/cli-exec/invocation-kernel.js';
import { defaultDeps } from '../src/queues/cli-exec/_shared.js';
import { CodexAdapter } from '../src/cli-adapters/codex.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';

const jsonl = (...events: unknown[]) => events.map((e) => JSON.stringify(e) + '\n').join('');
const assistant = {
  type: 'assistant',
  message: {
    id: 'm',
    model: 'served-model',
    content: [{ type: 'text', text: 'ANSWER' }],
    usage: { input_tokens: 10, output_tokens: 2 },
  },
};
const cases: {
  name: string;
  spec: CliCommandSpec;
  stdout: string;
  exitCode?: number | null;
  timedOut?: boolean;
  error?: string;
  cancel?: 'before' | 'after';
}[] = [
  {
    name: 'claude-family',
    spec: {
      command: 'claude',
      args: ['-p', 'prompt'],
      env: { ANTHROPIC_AUTH_TOKEN: 'placeholder' },
      outputFormat: 'claude-stream-json',
    },
    stdout: jsonl(
      { type: 'system', subtype: 'init', model: 'requested-model', mcp_servers: [] },
      {
        type: 'system',
        subtype: 'api_retry',
        attempt: 1,
        max_retries: 2,
        error_status: 503,
        error: 'retry',
      },
      assistant,
      {
        type: 'result',
        result: 'ANSWER',
        usage: { input_tokens: 10, output_tokens: 2 },
        total_cost_usd: 0.25,
      },
    ),
  },
  {
    name: 'codex-exec',
    spec: {
      command: 'codex',
      args: ['exec', '--json', '--model', 'requested-model', '-'],
      env: {},
      stdinPrompt: 'prompt',
      outputFormat: 'codex-jsonl',
    },
    stdout: jsonl(
      { type: 'thread.started', thread_id: 't' },
      { type: 'item.completed', item: { id: 'a', type: 'agent_message', text: 'ANSWER' } },
      {
        type: 'turn.completed',
        usage: { input_tokens: 10, cached_input_tokens: 3, output_tokens: 2 },
      },
    ),
  },
  {
    name: 'agy',
    spec: {
      command: 'agy',
      args: ['--output-format', 'stream-json'],
      env: {},
      stdinPrompt: 'prompt\n',
      outputFormat: 'antigravity-stream-json',
    },
    stdout: jsonl(
      { event: 'init', conversation_id: 't', init: {} },
      { event: 'step_update', step_update: { text_delta: 'ANSWER' } },
      {
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: 'ANSWER',
          usage: { input_tokens: 10, output_tokens: 2 },
        },
      },
    ),
  },
  {
    name: 'gemini',
    spec: {
      command: 'gemini',
      args: ['--output-format', 'json'],
      env: {},
      stdinPrompt: 'prompt',
      outputFormat: 'gemini-json',
    },
    stdout: JSON.stringify({
      response: 'ANSWER',
      stats: {
        models: {
          'served-model': {
            api: { totalRequests: 1 },
            tokens: { prompt: 10, candidates: 2, cached: 3, total: 12 },
          },
        },
      },
    }),
  },
  { name: 'plain', spec: { command: 'cli', args: ['prompt'], env: {} }, stdout: 'ANSWER' },
  {
    name: 'exit-zero-with-error',
    spec: { command: 'claude', args: [], env: {}, outputFormat: 'claude-stream-json' },
    stdout: jsonl(assistant, {
      type: 'result',
      is_error: true,
      subtype: 'error_during_execution',
      errors: ['API failed'],
      usage: { input_tokens: 10, output_tokens: 2 },
    }),
  },
  {
    name: 'partial-usage',
    spec: { command: 'claude', args: [], env: {}, outputFormat: 'claude-stream-json' },
    stdout: jsonl(assistant),
    exitCode: 137,
  },
  {
    name: 'timeout',
    spec: { command: 'cli', args: [], env: {} },
    stdout: 'partial',
    exitCode: null,
    timedOut: true,
  },
  {
    name: 'cancel-before-spawn',
    spec: { command: 'cli', args: [], env: {} },
    stdout: '',
    exitCode: null,
    cancel: 'before',
  },
  {
    name: 'cancel-after-spawn',
    spec: { command: 'cli', args: [], env: {} },
    stdout: 'partial',
    exitCode: null,
    cancel: 'after',
  },
  {
    name: 'claude-family-success',
    spec: {
      command: 'claude',
      args: ['-p', 'prompt'],
      env: { ANTHROPIC_AUTH_TOKEN: 'placeholder' },
      outputFormat: 'claude-stream-json',
    },
    stdout: jsonl(
      { type: 'system', subtype: 'init', model: 'requested-model', mcp_servers: [] },
      assistant,
      {
        type: 'result',
        subtype: 'success',
        result: 'ANSWER',
        usage: { input_tokens: 10, output_tokens: 2 },
        total_cost_usd: 0.25,
        duration_api_ms: 1234,
      },
    ),
  },
];
const appSpec = () =>
  new CodexAdapter().buildCliInvocation(
    {
      id: 'provider',
      name: 'codex',
      wrapperPath: null,
      executablePath: null,
      cliArgs: [],
      envVars: {},
      effortLevel: 'high',
      model: 'requested-model',
      cliVersion: '0.154.0',
    } as unknown as CliProviderRecord,
    'prompt',
    { steeringMode: true },
  );

function runRecord(spec: SandboxRunSpec) {
  return {
    ...spec,
    onStdoutChunk: !!spec.onStdoutChunk,
    onStderrChunk: !!spec.onStderrChunk,
    onStdinWritable: !!spec.onStdinWritable,
    signal: spec.signal?.aborted ?? false,
    beforeRun: !!spec.beforeRun,
    createFence: !!spec.createFence,
  };
}
function appRun(spec: SandboxRunSpec, stdin: string[]) {
  let stdout = '';
  const emit = (event: unknown) => {
    const line = jsonl(event);
    stdout += line;
    spec.onStdoutChunk?.(line);
  };
  const writable = {
    writable: true,
    write: (chunk: string) => {
      stdin.push(chunk);
      const msg = JSON.parse(chunk);
      queueMicrotask(() => {
        if (msg.method === 'initialize')
          emit({ id: msg.id, result: { userAgent: 'haive/0.154.0' } });
        if (msg.method === 'thread/start')
          emit({
            id: msg.id,
            result: { thread: { id: 't', cliVersion: '0.154.0' }, model: 'requested-model' },
          });
        if (msg.method === 'turn/start') {
          emit({ id: msg.id, result: { turn: { id: 'turn', status: 'inProgress' } } });
          emit({
            method: 'item/completed',
            params: { turnId: 'turn', item: { type: 'agentMessage', id: 'a', text: 'ANSWER' } },
          });
          emit({
            method: 'thread/tokenUsage/updated',
            params: {
              threadId: 't',
              turnId: 'turn',
              tokenUsage: { total: { inputTokens: 10, cachedInputTokens: 3, outputTokens: 2 } },
            },
          });
          emit({
            method: 'turn/completed',
            params: { threadId: 't', turn: { id: 'turn', status: 'completed' } },
          });
        }
      });
      return true;
    },
    end: () => {
      writable.writable = false;
    },
  };
  spec.onStdinWritable?.(writable as never);
  return new Promise<ReturnType<typeof result>>((resolve) => {
    queueMicrotask(() =>
      queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => resolve(result(stdout))))),
    );
  });
}
const result = (stdout: string, exitCode: number | null = 0, timedOut = false, error?: string) => ({
  stdout,
  stderr: 'fixture stderr',
  exitCode,
  timedOut,
  error,
  durationMs: 1,
  capturedLog: null,
  resolvedCommand: 'fixture',
  wrapperId: null,
});
async function production(
  spec: CliCommandSpec,
  usage: unknown[],
  status: string[],
  policy?: 'allow' | 'forbid',
  softTimeout = false,
  promptHandoff?: (kind: string) => void,
  promptNotSent?: () => void,
) {
  const args: Parameters<typeof executeCliSpec> = [
    spec,
    defaultDeps,
    60_000,
    { FIXTURE_SECRET: 'fake', ANTHROPIC_AUTH_TOKEN: 'fake-token' },
    null,
    null,
    null,
    '/haive/workdir',
    null,
    [],
    [{ containerPath: '/fixture/mask', content: '' }],
    [],
    (s) => status.push(s),
    null,
    'inv-fixture',
    ['--mcp-config', '/fixture/mcp.json'],
    (u) => usage.push(u),
    softTimeout,
    null,
  ];
  if (policy !== undefined || promptHandoff)
    args.push(undefined, { fallbackPolicy: policy, promptHandoff, promptNotSent });
  return executeCliSpec(...args);
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  boundary.run.mockReset();
  boundary.warn.mockClear();
  boundary.redis.length = 0;
  boundary.db.mockClear();
  boundary.stop.mockClear();
  boundary.controller = new AbortController();
  boundary.subscriber = null;
  boundary.input.length = 0;
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('logs only lengths and the first mismatch when stream text diverges', async () => {
  const stdout = jsonl(assistant, { type: 'result', subtype: 'success', result: 'ANOTHER' });
  boundary.run.mockImplementation(async (spec: SandboxRunSpec) => {
    spec.onStdoutChunk?.(stdout);
    return result(stdout, 0);
  });
  await production(cases[0]!.spec, [], []);
  expect(boundary.warn).toHaveBeenCalledExactlyOnceWith(
    {
      command: cases[0]!.spec.command,
      resultLen: 7,
      assistantTextLen: 6,
      sameLength: false,
      firstDivergeIdx: 2,
      malformedLines: 0,
    },
    'stream-json result event diverges from concatenated assistant deltas',
  );
});

describe('production parity pins', () => {
  it.each(cases)('$name keeps argv, env, stdin, stream entries and complete outcome', async (c) => {
    const calls: unknown[] = [];
    const stdin: string[] = [];
    const usage: unknown[] = [];
    const status: string[] = [];
    if (c.cancel === 'before') boundary.controller!.abort();
    boundary.run.mockImplementation(async (spec: SandboxRunSpec, options: unknown) => {
      calls.push({ spec: runRecord(spec), options });
      if (spec.beforeRun && !(await spec.beforeRun())) return result('', null);
      if (spec.stdinPrompt) stdin.push(spec.stdinPrompt);
      if (spec.stdinInitial) stdin.push(spec.stdinInitial);
      spec.onStdoutChunk?.(c.stdout.slice(0, 7));
      spec.onStdoutChunk?.(c.stdout.slice(7));
      spec.onStderrChunk?.('fixture stderr');
      await vi.advanceTimersByTimeAsync(1500);
      if (c.cancel === 'after') boundary.controller!.abort();
      return result(c.stdout, c.exitCode, c.timedOut, c.error);
    });
    const outcome = await production(c.spec, usage, status);
    if (c.name === 'claude-family-success') {
      expect(outcome).toMatchObject({
        errorMessage: null,
        rawOutput: 'ANSWER',
        apiDurationMs: 1234,
      });
    }
    expect({
      calls,
      stdin,
      redis: boundary.redis,
      outcome,
      usage,
      status,
      stopped: boundary.stop.mock.calls.length,
    }).toMatchSnapshot();
    expect(boundary.db).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each([false, true])(
    'delivers a mid-run steer through production open (soft timeout %s)',
    async (softTimeout) => {
      const calls: unknown[] = [];
      const stdin: string[] = [];
      const usage: unknown[] = [];
      const status: string[] = [];
      vi.spyOn(configService, 'getNumber').mockResolvedValue(80);
      boundary.run.mockImplementation(async (spec: SandboxRunSpec, options: unknown) => {
        // The subscription must already be live when a process can first receive input.
        expect(boundary.input).toEqual(['subscribe:steer:in:inv-fixture']);
        expect(boundary.subscriber?.listenerCount('message')).toBe(1);
        boundary.input.push('spawn');
        calls.push({ spec: runRecord(spec), options });
        if (spec.stdinInitial) stdin.push(spec.stdinInitial);
        const writable = {
          writable: true,
          write: (line: string) => {
            stdin.push(line);
            return true;
          },
          end: () => {
            writable.writable = false;
            boundary.input.push('end');
          },
        };
        spec.onStdinWritable?.(writable as never);
        const before = jsonl(
          { type: 'system', subtype: 'init', model: 'requested-model', mcp_servers: [] },
          {
            ...assistant,
            message: { ...assistant.message, content: [{ type: 'text', text: 'BEFORE' }] },
          },
        );
        spec.onStdoutChunk?.(before);
        boundary.subscriber!.emit(
          'message',
          'steer:in:inv-fixture',
          JSON.stringify({ id: 'steer-1', text: 'Use the second option' }),
        );
        await vi.advanceTimersByTimeAsync(softTimeout ? 48_000 : 1500);
        const after = jsonl(
          {
            type: 'user',
            message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'done' }] },
          },
          { ...assistant, message: { ...assistant.message, id: 'after' } },
          {
            type: 'result',
            subtype: 'success',
            result: 'ANSWER',
            usage: { input_tokens: 10, output_tokens: 2 },
          },
        );
        spec.onStdoutChunk?.(after);
        spec.onStderrChunk?.('fixture stderr');
        return result(before + after);
      });
      const outcome = await production(
        {
          command: 'claude',
          args: ['--input-format', 'stream-json'],
          env: {},
          outputFormat: 'claude-stream-json',
          steerable: true,
          stdinInitial: jsonl({ type: 'user', message: { role: 'user', content: 'prompt' } }),
        },
        usage,
        status,
        undefined,
        softTimeout,
      );
      expect(stdin).toHaveLength(softTimeout ? 3 : 2);
      expect(outcome.errorMessage).toBeNull();
      expect({
        calls,
        stdin,
        input: boundary.input,
        redis: boundary.redis,
        outcome,
        usage,
        status,
      }).toMatchSnapshot();
      expect(boundary.db).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it('codex app-server keeps JSON-RPC stdin and model/usage evidence', async () => {
    const stdin: string[] = [];
    const calls: unknown[] = [];
    const usage: unknown[] = [];
    const status: string[] = [];
    boundary.run.mockImplementation((spec: SandboxRunSpec, options: unknown) => {
      calls.push({ spec: runRecord(spec), options });
      return appRun(spec, stdin);
    });
    const outcome = await production(appSpec(), usage, status);
    expect({ calls, stdin, redis: boundary.redis, outcome, usage, status }).toMatchSnapshot();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('production default falls back exactly once with the existing exec stdin and stream notice', async () => {
    const calls: unknown[] = [];
    const stdin: string[] = [];
    boundary.run
      .mockImplementationOnce(async (spec: SandboxRunSpec, options: unknown) => {
        calls.push({ spec: runRecord(spec), options });
        return result('', 2);
      })
      .mockImplementationOnce(async (spec: SandboxRunSpec, options: unknown) => {
        calls.push({ spec: runRecord(spec), options });
        stdin.push(spec.stdinPrompt!);
        spec.onStdoutChunk?.(cases[1]!.stdout);
        return result(cases[1]!.stdout);
      });
    const outcome = await production(appSpec(), [], []);
    expect({ calls, stdin, redis: boundary.redis, outcome }).toMatchSnapshot();
    expect(boundary.run).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('new execution seams', () => {
  it.each([
    { exitCode: null, timedOut: false, stopped: true },
    { exitCode: 130, timedOut: false, stopped: true },
    { exitCode: 137, timedOut: false, stopped: true },
    { exitCode: 143, timedOut: false, stopped: true },
    { exitCode: 1, timedOut: true, stopped: true },
    { exitCode: 1, timedOut: false, error: 'superseded fixture', stopped: false },
    {
      exitCode: 1,
      timedOut: false,
      error: 'CLI run preempted for a higher-priority task',
      stopped: true,
    },
    { exitCode: 0, timedOut: false, stopped: false },
    { exitCode: 1, timedOut: false, stopped: false },
    { exitCode: 2, timedOut: false, stopped: false },
  ])(
    'keeps stoppedByHaive classification for $exitCode / timeout=$timedOut / error=$error',
    async ({ exitCode, timedOut, error, stopped }) => {
      boundary.run.mockImplementation(async () => result('', exitCode, timedOut, error));
      const outcome = await production(appSpec(), [], [], 'forbid');
      expect(outcome.codexAppServer?.failure?.stage ?? null).toBe(stopped ? null : 'spawn');
      expect(boundary.run).toHaveBeenCalledTimes(1);
    },
  );
  it.each([
    { kernelRaw: true, publishOutput: true },
    { kernelRaw: true, publishOutput: false },
    { kernelRaw: false, publishOutput: true },
  ])(
    'permits one raw publisher (kernel=$kernelRaw, spawner=$publishOutput)',
    async ({ kernelRaw, publishOutput }) => {
      const raw = vi.fn();
      const validate = vi.fn(async (spec, image) => ({ spec, image }));
      const open = vi.fn(async () => ({ steer: null }));
      boundary.run.mockImplementation(async (spec: SandboxRunSpec) => {
        spec.onStdoutChunk?.('ANSWER');
        return result('ANSWER');
      });
      const execution = executePreparedInvocation({
        spec: { command: 'cli', args: [], env: {} },
        limits: { timeoutMs: 100 },
        runtime: {
          image: null,
          workdir: '/haive/workdir',
          mountRoot: '/haive/workdir',
          secrets: {},
          mcpExtraArgs: [],
          validate,
          materializeEnvironment: async () => ({}),
          config: { promptCaching1h: async () => false },
          input: { open, scheduleSoftTimeout: async () => null },
          spawner: createSandboxSpawner(
            null,
            null,
            null,
            '/haive/workdir',
            null,
            [],
            [],
            [],
            null,
            'inv-fixture',
            [],
            null,
            undefined,
            publishOutput,
          ),
        },
        sinks: { chunk: async () => {}, ...(kernelRaw ? { raw } : {}) },
      });
      if (kernelRaw && publishOutput) {
        await expect(execution).rejects.toThrow('Raw output publication has two owners');
        expect(boundary.run).not.toHaveBeenCalled();
        expect(validate).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
      } else {
        await execution;
        expect(boundary.run).toHaveBeenCalledTimes(1);
        expect(raw).toHaveBeenCalledTimes(kernelRaw ? 1 : 0);
        expect(boundary.redis.filter(([command]) => command === 'xadd')).toHaveLength(
          publishOutput ? 1 : 0,
        );
      }
    },
  );
  it('forbid returns the failed app-server outcome without launching exec', async () => {
    boundary.run.mockImplementation(async () => result('', 2));
    const outcome = await production(appSpec(), [], [], 'forbid');
    expect(boundary.run).toHaveBeenCalledTimes(1);
    expect(outcome.codexAppServer?.failure?.stage).toBe('spawn');
    expect(outcome.errorMessage).toContain('codex app-server transport failed');
  });
});

it.each(['stdin-written', 'turn-accepted', 'provider-response', 'completed', 'none'])(
  'reports prompt handoff from %s only',
  async (kind) => {
    const seen = vi.fn();
    const spec =
      kind === 'turn-accepted'
        ? appSpec()
        : { ...cases[0]!.spec, ...(kind === 'stdin-written' ? { stdinPrompt: 'hello' } : {}) };
    boundary.run.mockImplementation(async (s: SandboxRunSpec) => {
      s.onStderrChunk?.('diagnostic');
      expect(seen).not.toHaveBeenCalled();
      if (kind === 'turn-accepted') return appRun(s, []);
      if (kind === 'stdin-written') s.onLifecycle?.({ type: 'stdin-written' });
      // Local evidence needs a real answer: an empty exit 0 returns the reservation instead.
      const output =
        kind === 'provider-response'
          ? jsonl(assistant)
          : kind === 'completed' || kind === 'stdin-written'
            ? 'done'
            : '';
      s.onStdoutChunk?.(output);
      if (kind === 'stdin-written') expect(seen).not.toHaveBeenCalled();
      return result(output, kind === 'completed' || kind === 'stdin-written' ? 0 : 1);
    });
    if (kind === 'completed' || kind === 'stdin-written') spec.outputFormat = undefined;
    await production(spec, [], [], 'forbid', false, seen);
    expect(seen.mock.calls).toEqual(kind === 'none' ? [] : [[kind]]);
  },
);

it.each([
  ['codex-jsonl', { type: 'item.completed', item: { type: 'command_execution' } }],
  [
    'antigravity-stream-json',
    { event: 'step_update', step_update: { usage: { input_tokens: 100, output_tokens: 1 } } },
  ],
  ['gemini-json', { response: 'returned answer', stats: { models: {} } }],
] as const)(
  'uses the first structured %s response even if the run later fails',
  async (outputFormat, event) => {
    const seen = vi.fn();
    boundary.run.mockImplementation(async (s: SandboxRunSpec) => {
      const output = jsonl(event);
      s.onStdoutChunk?.(output);
      return result(output, 1);
    });
    await production(
      { command: 'cli', args: ['prompt'], env: {}, outputFormat },
      [],
      [],
      'forbid',
      false,
      seen,
    );
    expect(seen.mock.calls).toEqual([['provider-response']]);
  },
);

const noLogin = readFileSync(
  new URL('./fixtures/streams/claude-no-login.jsonl', import.meta.url),
  'utf8',
);

it('keeps the Claude login diagnostic in Clean and live text without recording handoff', async () => {
  const seen = vi.fn();
  const diagnostic = 'Not logged in · Please run /login';
  boundary.run.mockImplementation(async (s: SandboxRunSpec) => {
    s.onStdoutChunk?.(noLogin);
    return result(noLogin, 1);
  });
  const outcome = await production(cases[0]!.spec, [], [], 'forbid', false, seen);
  expect(seen).not.toHaveBeenCalled();
  expect(outcome.cleanTranscript?.segments).toMatchObject([{ kind: 'model', text: diagnostic }]);
  expect(
    boundary.redis.filter(([op]) => op === 'xadd').map((frame) => frame.slice(-4)),
  ).toContainEqual(['stream', 'text', 'data', diagnostic]);
});

it.each([
  [
    'placeholder',
    'claude-stream-json',
    jsonl({ ...assistant, message: { ...assistant.message, model: '<future>' } }),
    1,
  ],
  ['assistant error', 'claude-stream-json', jsonl({ ...assistant, error: 'server_error' }), 1],
  [
    'failed turn',
    'codex-jsonl',
    jsonl(
      { type: 'error', message: 'failed' },
      { type: 'turn.failed', error: { message: 'failed' } },
    ),
    1,
  ],
  [
    'failed result with usage',
    'antigravity-stream-json',
    jsonl({ event: 'result', result: { status: 'ERROR', usage: { input_tokens: 10 } } }),
    1,
  ],
  [
    'failed step',
    'antigravity-stream-json',
    jsonl({
      event: 'step_update',
      step_update: { state: 'ERROR', text_delta: 'failed', usage: { input_tokens: 10 } },
    }),
    1,
  ],
] as const)('does not count %s as argv handoff', async (_, outputFormat, output, exitCode) => {
  const seen = vi.fn();
  boundary.run.mockImplementation(async (s: SandboxRunSpec) => {
    s.onStdoutChunk?.(output);
    return result(output, exitCode);
  });
  await production({ ...cases[0]!.spec, outputFormat }, [], [], 'forbid', false, seen);
  expect(seen).not.toHaveBeenCalled();
});

it.each([{ status: 'ERROR' }, { error: 'failed' }])(
  'accepts an Antigravity answer alongside %o without recording handoff',
  async (failure) => {
    const seen = vi.fn();
    const output = jsonl(
      { event: 'step_update', step_update: { state: 'ERROR', text_delta: 'diagnostic' } },
      { event: 'result', result: { ...failure, response: 'ANSWER', usage: { input_tokens: 10 } } },
    );
    boundary.run.mockImplementation(async (s: SandboxRunSpec) => {
      s.onStdoutChunk?.(output);
      return result(output, 0);
    });
    const spec = { ...cases[0]!.spec, outputFormat: 'antigravity-stream-json' as const };
    const outcome = await production(spec, [], [], 'forbid', false, seen);
    expect(outcome).toMatchObject({ exitCode: 0, rawOutput: 'ANSWER', errorMessage: null });
    expect(outcome.cleanTranscript?.segments).toMatchObject([
      { kind: 'model', text: 'diagnostic' },
    ]);
    expect(seen).not.toHaveBeenCalled();
  },
);

it.each([
  { name: 'Claude', spec: { ...cases[0]!.spec, stdinPrompt: 'prompt' }, output: jsonl(assistant) },
  {
    name: 'steerable Claude',
    spec: { ...cases[0]!.spec, stdinInitial: 'prompt', steerable: true },
    output: jsonl(assistant),
  },
  { name: 'Codex exec', spec: cases[1]!.spec, output: cases[1]!.stdout },
  { name: 'Antigravity', spec: cases[2]!.spec, output: cases[2]!.stdout },
])(
  'records the first $name stdin reply before exit, even on a later failure',
  async ({ spec, output }) => {
    const seen = vi.fn();
    const refused = vi.fn();
    boundary.run.mockImplementation(async (s: SandboxRunSpec) => {
      s.onLifecycle!({ type: 'stdin-written' });
      expect(seen).not.toHaveBeenCalled();
      s.onStdoutChunk?.(output);
      expect(seen.mock.calls).toEqual([['provider-response']]);
      return result(output, 1);
    });
    await production(spec, [], [], 'forbid', false, seen, refused);
    expect(seen.mock.calls).toEqual([['provider-response']]);
    expect(refused).not.toHaveBeenCalled();
  },
);

it('checks the final Gemini stdin response before returning a failed run’s reservation', async () => {
  const seen = vi.fn();
  const refused = vi.fn();
  const { spec, stdout } = cases[3]!;
  boundary.run.mockImplementation(async (s: SandboxRunSpec) => {
    s.onLifecycle!({ type: 'stdin-written' });
    s.onStdoutChunk?.(stdout);
    return result(stdout, 1);
  });
  await production(spec, [], [], 'forbid', false, seen, refused);
  expect(seen.mock.calls).toEqual([['provider-response']]);
  expect(refused).not.toHaveBeenCalled();
});

it('returns a stdin reservation after a Claude login diagnostic and exit 1', async () => {
  const seen = vi.fn();
  const refused = vi.fn();
  boundary.run.mockImplementation(async (s: SandboxRunSpec) => {
    s.onLifecycle!({ type: 'stdin-written' });
    s.onStdoutChunk?.(noLogin);
    expect(seen).not.toHaveBeenCalled();
    return result(noLogin, 1);
  });
  await production(
    { ...cases[0]!.spec, stdinPrompt: 'prompt' },
    [],
    [],
    'forbid',
    false,
    seen,
    refused,
  );
  expect(seen).not.toHaveBeenCalled();
  expect(refused).toHaveBeenCalledOnce();
});

it.each([
  {
    name: 'an Antigravity ERROR result',
    spec: cases[2]!.spec,
    output: jsonl({ event: 'result', result: { status: 'ERROR', response: '' } }),
  },
  { name: 'empty Antigravity output', spec: cases[2]!.spec, output: '' },
  {
    name: 'a steerable Claude is_error result',
    spec: { ...cases[0]!.spec, stdinInitial: 'prompt', steerable: true },
    output: jsonl({
      type: 'result',
      subtype: 'success',
      is_error: true,
      terminal_reason: 'api_error',
      result: 'API Error: The response stopped arriving.',
    }),
  },
])('returns a stdin reservation after $name and exit 0', async ({ spec, output }) => {
  const seen = vi.fn();
  const refused = vi.fn();
  boundary.run.mockImplementation(async (s: SandboxRunSpec) => {
    s.onLifecycle!({ type: 'stdin-written' });
    s.onStdoutChunk?.(output);
    return result(output, 0);
  });
  await production(spec, [], [], 'forbid', false, seen, refused);
  expect(seen).not.toHaveBeenCalled();
  expect(refused).toHaveBeenCalledOnce();
});

it('returns an argv reservation after a superseded exit 0', async () => {
  const seen = vi.fn();
  const refused = vi.fn();
  boundary.run.mockImplementation(async () => result('', 0, false, 'superseded by a newer run'));
  await production(
    { ...cases[0]!.spec, outputFormat: undefined },
    [],
    [],
    'forbid',
    false,
    seen,
    refused,
  );
  expect(seen).not.toHaveBeenCalled();
  expect(refused).toHaveBeenCalledOnce();
});

it.each([1, 125, 97, 98])('refunds stdin written before startup failure %i', async (exitCode) => {
  for (const spec of [
    cases[1]!.spec,
    { ...cases[0]!.spec, stdinPrompt: 'prompt' },
    { ...cases[0]!.spec, stdinInitial: 'prompt', steerable: true },
  ]) {
    const seen = vi.fn();
    const refused = vi.fn();
    boundary.run.mockImplementation(async (s: SandboxRunSpec) => {
      s.onLifecycle!({ type: 'stdin-written' });
      return result('', exitCode);
    });
    await production(spec, [], [], 'forbid', false, seen, refused);
    expect(seen, spec.command).not.toHaveBeenCalled();
    expect(refused, spec.command).toHaveBeenCalledOnce();
  }
});
