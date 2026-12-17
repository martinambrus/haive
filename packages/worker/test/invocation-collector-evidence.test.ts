import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliCommandSpec } from '../src/cli-adapters/types.js';
import type {
  PreparedInvocation,
  PreparedInvocationSpawner,
} from '../src/queues/cli-exec/invocation-contracts.js';
import { executePreparedInvocation } from '../src/queues/cli-exec/invocation-kernel.js';
import { DEFAULT_RAW_EVIDENCE_BYTES } from '../src/queues/cli-exec/invocation-evidence.js';

const line = (event: unknown) => JSON.stringify(event) + '\n';
const usage = { input_tokens: 10, output_tokens: 2 };
const cases: {
  family: string;
  spec: Partial<CliCommandSpec>;
  stdout: (partial: boolean) => string;
}[] = [
  {
    family: 'claude',
    spec: { outputFormat: 'claude-stream-json' },
    stdout: (partial) =>
      line({ type: 'system', subtype: 'init', model: 'requested' }) +
      line({
        type: 'assistant',
        message: { id: 'm', model: 'served', content: [{ type: 'text', text: 'ANSWER' }], usage },
      }) +
      (partial ? '' : line({ type: 'result', subtype: 'success', result: 'ANSWER', usage })),
  },
  {
    family: 'amp',
    spec: { outputFormat: 'claude-stream-json', streamJsonProvider: 'amp' },
    stdout: (partial) =>
      line({
        type: 'assistant',
        message: {
          id: 'm',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'ANSWER' }],
          usage,
        },
      }) + (partial ? '' : line({ type: 'result', subtype: 'success', result: 'ANSWER' })),
  },
  {
    family: 'codex exec',
    spec: { outputFormat: 'codex-jsonl', args: ['exec', '--model', 'requested'] },
    stdout: (partial) =>
      line({ type: 'thread.started', thread_id: 't' }) +
      line({ type: 'turn.completed', usage }) +
      (partial
        ? ''
        : line({
            type: 'item.completed',
            item: { id: 'm', type: 'agent_message', text: 'ANSWER' },
          })),
  },
  {
    family: 'antigravity',
    spec: { outputFormat: 'antigravity-stream-json' },
    stdout: (partial) =>
      line({ event: 'init', init: {} }) +
      line({ event: 'step_update', step_update: { text_delta: 'ANSWER', usage } }) +
      (partial
        ? ''
        : line({ event: 'result', result: { status: 'SUCCESS', response: 'ANSWER', usage } })),
  },
  {
    family: 'gemini',
    spec: { outputFormat: 'gemini-json' },
    stdout: (partial) =>
      JSON.stringify({
        response: partial ? '' : 'ANSWER',
        stats: {
          models: {
            first: { tokens: { prompt: 8, candidates: 1, total: 9 } },
            second: { tokens: { prompt: 2, candidates: 1, total: 3 } },
          },
        },
      }),
  },
  { family: 'plain', spec: {}, stdout: (partial) => (partial ? 'PARTIAL' : 'ANSWER') },
];
function prepared(
  spec: Partial<CliCommandSpec>,
  spawner: PreparedInvocationSpawner,
): PreparedInvocation {
  return {
    spec: { command: 'fixture', args: [], env: {}, ...spec },
    limits: { timeoutMs: 400_000 },
    fallbackPolicy: 'forbid',
    supervision: { installId: 'bench_collectors', maxRawBytes: 4096 },
    runtime: {
      image: 'pinned',
      workdir: '/fixture',
      mountRoot: '/fixture',
      secrets: {},
      mcpExtraArgs: [],
      validate: async (spec, image) => ({ spec, image }),
      materializeEnvironment: async () => ({}),
      config: { promptCaching1h: async () => false },
      input: {},
      spawner,
    },
    sinks: { chunk: async () => {} },
  };
}
const result = (stdout = '', exitCode: number | null = 0, error?: string) => ({
  stdout,
  stderr: '',
  exitCode,
  error,
  timedOut: false,
  durationMs: 1,
});
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('pins the injectable raw evidence default at 16 MiB', () =>
  expect(DEFAULT_RAW_EVIDENCE_BYTES).toBe(16 * 1024 * 1024));
describe.each(cases)(
  '$family through the same shared collector',
  ({ family, spec, stdout: makeStdout }) => {
    it.each(['success', 'exit-0 error', 'partial usage'] as const)(
      '%s retains raw evidence and unchanged outcome/usage',
      async (mode) => {
        const stdout = makeStdout(mode === 'partial usage');
        const diagnostic =
          family === 'antigravity'
            ? 'selected model override to backend: label="Old"\nselected model override to backend: label="New"'
            : undefined;
        const spawner = Object.assign(
          vi.fn(async (_spec, opts) => {
            opts.onOutputBytes?.('stdout', Buffer.from(stdout));
            opts.onStdoutChunk?.(stdout);
            return {
              ...result(
                stdout,
                mode === 'partial usage' ? 137 : 0,
                mode === 'exit-0 error' ? 'structural spawn error' : undefined,
              ),
              capturedLog: diagnostic,
            };
          }) as PreparedInvocationSpawner,
          { capturesRawBytes: true },
        );
        const input = prepared(spec, spawner);
        const out = await executePreparedInvocation(input);
        const baseline = await executePreparedInvocation({ ...input, supervision: undefined });
        const { evidence, ...outcome } = out;
        expect(outcome).toEqual(baseline);
        expect(evidence?.raw.complete).toBe(true);
        expect(Buffer.concat(evidence!.raw.frames.map((frame) => frame.bytes)).toString()).toBe(
          stdout,
        );
        expect(evidence?.termination.cause).toBe('exit');
        if (mode === 'exit-0 error') expect(out.errorMessage).toBe('structural spawn error');
        if (family !== 'plain') expect(out.tokenUsage?.inputTokens).toBe(10);
        if (family === 'plain') expect(out.tokenUsage).toBeNull();
        if (family === 'gemini')
          expect(evidence?.models.map((m) => m.model)).toEqual(['first', 'second']);
        if (family === 'antigravity')
          expect(evidence?.models.map((m) => m.model)).toEqual(['Old', 'New']);
        if (family === 'codex exec') expect(evidence?.models).toEqual([]);
        expect(spawner).toHaveBeenCalledTimes(2);
        expect(vi.getTimerCount()).toBe(0);
      },
    );
  },
);

const appSpec: Partial<CliCommandSpec> = {
  command: 'codex',
  args: ['app-server'],
  outputFormat: 'codex-app-server',
  steerable: true,
  codexAppServer: {
    prompt: 'PROMPT',
    model: 'requested',
    effort: null,
    execArgs: ['exec', '--json', '-'],
  },
};
it.each(['success', 'exit-0 error', 'partial usage'] as const)(
  'app-server %s owns stdin without external steering and retains every rerouted model',
  async (mode) => {
    const inputClosed = vi.fn();
    const spawner = Object.assign(
      vi.fn(async (_spec, opts) => {
        let stdout = '';
        return new Promise<ReturnType<typeof result>>((resolve) => {
          const emit = (event: unknown) => {
            const text = line(event);
            stdout += text;
            opts.onOutputBytes?.('stdout', Buffer.from(text));
            opts.onStdoutChunk?.(text);
          };
          const writable = {
            writable: true,
            write: (text: string) => {
              const request = JSON.parse(text);
              queueMicrotask(() => {
                if (request.method === 'initialize') emit({ id: request.id, result: {} });
                if (request.method === 'thread/start')
                  emit({ id: request.id, result: { thread: { id: 't' }, model: 'requested' } });
                if (request.method === 'turn/start') {
                  emit({
                    method: 'model/rerouted',
                    params: { turnId: 'unacknowledged-turn', toModel: 'other-session' },
                  });
                  emit({ id: request.id, result: { turn: { id: 'turn' } } });
                  emit({ method: 'model/rerouted', params: { turnId: 'turn', toModel: 'old' } });
                  emit({ method: 'model/rerouted', params: { turnId: 'turn', toModel: 'new' } });
                  emit({
                    method: 'thread/tokenUsage/updated',
                    params: {
                      threadId: 't',
                      turnId: 'turn',
                      tokenUsage: { total: { inputTokens: 10, outputTokens: 2 } },
                    },
                  });
                  if (mode === 'partial usage') {
                    resolve(result(stdout, 137));
                    return;
                  }
                  if (mode === 'success')
                    emit({
                      method: 'item/completed',
                      params: {
                        turnId: 'turn',
                        item: { id: 'a', type: 'agentMessage', text: 'ANSWER' },
                      },
                    });
                  emit({
                    method: 'turn/completed',
                    params: {
                      threadId: 't',
                      turn: {
                        id: 'turn',
                        status: mode === 'success' ? 'completed' : 'failed',
                        error: { message: 'refused' },
                      },
                    },
                  });
                }
              });
              return true;
            },
            end: () => {
              inputClosed();
              writable.writable = false;
              opts.onLifecycle?.({ type: 'stdin-closed' });
              resolve(result(stdout));
            },
          };
          opts.onStdinWritable?.(writable as never);
        });
      }) as PreparedInvocationSpawner,
      { capturesRawBytes: true },
    );
    const input = prepared(appSpec, spawner);
    const onResult = vi.fn();
    input.runtime.input.onResult = onResult;
    const out = await executePreparedInvocation(input);
    expect(out.tokenUsage?.inputTokens).toBe(10);
    expect(out.evidence?.send).toMatchObject({ turnSent: true, turnAccepted: true });
    expect(out.evidence?.models.map((model) => [model.channel, model.model])).toEqual([
      ['requested', 'requested'],
      ['served', 'other-session'],
      ['served', 'old'],
      ['served', 'new'],
    ]);
    if (mode === 'partial usage') expect(onResult).not.toHaveBeenCalled();
    else {
      expect(inputClosed).toHaveBeenCalledOnce();
      expect(onResult).toHaveBeenCalledOnce();
    }
    if (mode === 'exit-0 error') expect(out.errorMessage).toContain('refused');
    if (mode === 'success') expect(out.rawOutput).toBe('ANSWER');
    expect(spawner).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(['early rejection', 'handshake timeout'] as const)(
  'forbid prevents fallback, retry and the 60-second floor after %s',
  async (mode) => {
    const spawner = Object.assign(
      vi.fn(async (_spec, opts) => {
        if (mode === 'early rejection') return result('', 2);
        return new Promise<ReturnType<typeof result>>((resolve) =>
          opts.signal!.addEventListener('abort', () => resolve(result('', null)), { once: true }),
        );
      }) as PreparedInvocationSpawner,
      { capturesRawBytes: true },
    );
    const input = prepared(appSpec, spawner);
    input.limits.timeoutMs = 300_050;
    const unavailable = vi.fn();
    input.sinks.steeringUnavailable = unavailable;
    const pending = executePreparedInvocation(input);
    await vi.advanceTimersByTimeAsync(mode === 'handshake timeout' ? 300_000 : 0);
    const out = await pending;
    expect(spawner).toHaveBeenCalledOnce();
    expect(unavailable).not.toHaveBeenCalled();
    expect(out.evidence?.termination.cause).toBe(
      mode === 'handshake timeout' ? 'deadline' : 'exit',
    );
    expect(out.codexAppServer?.failure?.stage).toBe(
      mode === 'early rejection' ? 'spawn' : 'handshake_timeout',
    );
    expect(vi.getTimerCount()).toBe(0);
  },
);

it('an explicitly supplied monotonic deadline bounds an allowed fallback without the legacy floor', async () => {
  let now = 0;
  const timeouts: (number | undefined)[] = [];
  const spawner = Object.assign(
    vi.fn(async (_spec, opts) => {
      timeouts.push(opts.timeoutMs);
      if (timeouts.length === 1) {
        now = 90;
        return result('', 2);
      }
      expect(opts.timeoutMs).toBe(10);
      return result('ANSWER');
    }) as PreparedInvocationSpawner,
    { capturesRawBytes: true },
  );
  const input = prepared(appSpec, spawner);
  input.fallbackPolicy = 'allow';
  input.limits = { timeoutMs: 100, deadline: { atMs: 100, now: () => now } };
  const out = await executePreparedInvocation(input);
  expect(timeouts).toEqual([100, 10]);
  expect(out.rawOutput).toBe('ANSWER');
  expect(vi.getTimerCount()).toBe(0);
});

it('Amp completed-assistant EOF uses the independent input lifecycle without a steering subscriber', async () => {
  let release!: () => void;
  const onResult = vi.fn(() => release());
  const stdout = line({
    type: 'assistant',
    message: {
      id: 'm',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'ANSWER' }],
      usage,
    },
  });
  const spawner = Object.assign(
    vi.fn(async (_spec, opts) => {
      const completion = new Promise<void>((resolve) => {
        release = resolve;
      });
      opts.onOutputBytes?.('stdout', Buffer.from(stdout));
      opts.onStdoutChunk?.(stdout);
      await completion;
      return result(stdout);
    }) as PreparedInvocationSpawner,
    { capturesRawBytes: true },
  );
  const input = prepared(
    { outputFormat: 'claude-stream-json', streamJsonProvider: 'amp', steerable: true },
    spawner,
  );
  input.runtime.input.onResult = onResult;
  const pending = executePreparedInvocation(input);
  await vi.advanceTimersByTimeAsync(0);
  const closedByCollector = onResult.mock.calls.length;
  release();
  await pending;
  expect(closedByCollector).toBe(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('a sent turn without acknowledgement remains sent, unaccepted and unretried under forbid', async () => {
  const spawner = Object.assign(
    vi.fn(async (_spec, opts) => {
      let stdout = '';
      return new Promise<ReturnType<typeof result>>((resolve) => {
        const emit = (event: unknown) => {
          const text = line(event);
          stdout += text;
          opts.onOutputBytes?.('stdout', Buffer.from(text));
          opts.onStdoutChunk?.(text);
        };
        const writable = {
          writable: true,
          write: (text: string) => {
            const request = JSON.parse(text);
            queueMicrotask(() => {
              if (request.method === 'initialize') emit({ id: request.id, result: {} });
              if (request.method === 'thread/start')
                emit({ id: request.id, result: { thread: { id: 't' }, model: 'requested' } });
              if (request.method === 'turn/start') resolve(result(stdout, 2));
            });
            return false; // Backpressure still means write accepted the bytes.
          },
          end: () => {
            writable.writable = false;
          },
        };
        opts.onStdinWritable?.(writable as never);
      });
    }) as PreparedInvocationSpawner,
    { capturesRawBytes: true },
  );
  const out = await executePreparedInvocation(prepared(appSpec, spawner));
  expect(out.evidence?.send).toMatchObject({ turnSent: true, turnAccepted: false });
  expect(out.codexAppServer?.failure?.stage).toBe('turn_start');
  expect(spawner).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
