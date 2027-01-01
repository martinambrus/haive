import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executePreparedInvocation } from '../src/queues/cli-exec/invocation-kernel.js';
import type {
  PreparedInvocation,
  PreparedInvocationSpawner,
} from '../src/queues/cli-exec/invocation-contracts.js';
import type { SpawnOptions } from '../src/cli-executor/runner.js';

const result = (stdout = '', exitCode: number | null = 0) => ({
  stdout,
  stderr: '',
  exitCode,
  timedOut: false,
  durationMs: 1,
});
function fixture(run: (opts: SpawnOptions) => ReturnType<PreparedInvocationSpawner>) {
  const spawner = Object.assign(
    vi.fn(async (_spec, opts: SpawnOptions) => run(opts)),
    { capturesRawBytes: true },
  );
  const input: PreparedInvocation = {
    spec: { command: 'cli', args: [], env: {} },
    runtime: {
      image: null,
      workdir: '/fixture',
      mountRoot: '/fixture',
      secrets: {},
      mcpExtraArgs: [],
      validate: async (spec, image) => ({ spec, image }),
      materializeEnvironment: async () => ({}),
      config: { promptCaching1h: async () => false },
      spawner,
      input: { open: async () => ({ steer: null }), scheduleSoftTimeout: async () => null },
    },
    limits: { timeoutMs: 100 },
    sinks: { chunk: async () => {} },
    fallbackPolicy: 'forbid',
    supervision: { installId: 'bench_test', maxRawBytes: 1024 },
  };
  return { input, spawner };
}
function emit(opts: SpawnOptions, stream: 'stdout' | 'stderr', chunk: Buffer) {
  opts.onOutputBytes?.(stream, chunk);
  (stream === 'stdout' ? opts.onStdoutChunk : opts.onStderrChunk)?.(chunk.toString());
}
const line = (event: unknown) => JSON.stringify(event) + '\n';
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('bounded kernel evidence', () => {
  it('retains exact bytes across split UTF-8 separately from headers and display output', async () => {
    const bytes = Buffer.from('Aé🙂Z');
    const { input } = fixture(async (opts) => {
      opts.onOutputBytes?.('stdout', bytes.subarray(0, 3));
      opts.onOutputBytes?.('stderr', Buffer.from([0xff]));
      opts.onOutputBytes?.('stdout', bytes.subarray(3));
      opts.onStdoutChunk?.(bytes.toString());
      return result(bytes.toString());
    });
    const out = await executePreparedInvocation(input);
    expect(out.evidence?.raw.frames.map((f) => [f.stream, [...f.bytes]])).toEqual([
      ['stdout', [...bytes.subarray(0, 3)]],
      ['stderr', [255]],
      ['stdout', [...bytes.subarray(3)]],
    ]);
    expect(out.evidence?.raw.complete).toBe(true);
    expect(out.evidence?.termination.cause).toBe('exit');
  });
  it('overflow latches before cancel or exit and stops without silently truncating', async () => {
    const cancel = new AbortController();
    const { input } = fixture(async (opts) => {
      emit(opts, 'stdout', Buffer.from('1234'));
      const runningBeforeOverflow = opts.signal?.aborted === false;
      emit(opts, 'stderr', Buffer.from('56'));
      if (!runningBeforeOverflow || !opts.signal?.aborted)
        throw new Error('overflow did not stop the run');
      cancel.abort();
      return result('1234', null);
    });
    input.supervision!.maxRawBytes = 4;
    input.signal = cancel.signal;
    const out = await executePreparedInvocation(input);
    expect(out.evidence?.termination.cause).toBe('overflow');
    expect(out.evidence?.raw).toMatchObject({
      complete: false,
      retainedBytes: 4,
      observedBytes: 6,
    });
    expect(out.evidence?.raw.frames).toHaveLength(1);
  });
  it('retains all requested, served and billed identities including child turns and recovery', async () => {
    const stdout = [
      { type: 'system', subtype: 'init', model: 'requested' },
      {
        type: 'assistant',
        parent_tool_use_id: 'child',
        message: { model: 'child-model', content: [] },
      },
      { type: 'assistant', message: { model: 'old', content: [] } },
      { type: 'assistant', message: { model: '<synthetic>', content: [] } },
      { type: 'assistant', message: { model: 'new', content: [] } },
      { type: 'result', subtype: 'success', result: 'OK', modelUsage: { billed: {} } },
    ]
      .map(line)
      .join('');
    const { input } = fixture(async (opts) => {
      emit(opts, 'stdout', Buffer.from(stdout));
      return result(stdout);
    });
    input.spec.outputFormat = 'claude-stream-json';
    const out = await executePreparedInvocation(input);
    expect(out.evidence?.models).toEqual([
      { channel: 'requested', model: 'requested', source: 'stream-json' },
      { channel: 'served', model: 'child-model', source: 'stream-json' },
      { channel: 'served', model: 'old', source: 'stream-json' },
      { channel: 'served', model: 'new', source: 'stream-json' },
      { channel: 'billed', model: 'billed', source: 'stream-json' },
    ]);
    expect(out.modelIdentity?.served).toBe('new');
  });
  it('retains every raw Antigravity label while resolving the completion identity', async () => {
    const labels = ['Gemini Neon (High)', 'Gemini Helium (High)'];
    const { input } = fixture(async () => ({
      ...result('answer'),
      capturedLog: labels
        .map((label) => `selected model override to backend: label="${label}"`)
        .join('\n'),
    }));
    input.spec.args = ['--model', 'gemini-4-neon-high'];
    const out = await executePreparedInvocation(input);
    expect(out.evidence?.models).toEqual(
      labels.map((model) => ({ channel: 'label', model, source: 'antigravity-log' })),
    );
    expect(out.modelIdentity).toMatchObject({
      served: 'Gemini Helium (High)',
      match: 'differs',
      rawLabels: labels,
    });
  });
  it('records send and creation events structurally, never from an error sentence', async () => {
    const cancel = new AbortController();
    const { input } = fixture(async (opts) => {
      opts.onLifecycle?.({ type: 'created', id: 'id', name: 'name', installId: 'bench' });
      opts.onLifecycle?.({ type: 'stdin-written' });
      opts.onLifecycle?.({ type: 'stdin-closed' });
      cancel.abort();
      return { ...result('', 0), error: 'deadline exceeded' };
    });
    input.signal = cancel.signal;
    const out = await executePreparedInvocation(input);
    expect(out.evidence?.termination).toMatchObject({ cause: 'cancel', phase: 'after-create' });
    expect(out.evidence?.send).toMatchObject({
      stdinWritten: true,
      stdinClosed: true,
      turnSent: false,
    });
  });
  it('signal before create runs no preparation and sends no prompt', async () => {
    const { input, spawner } = fixture(async () => result());
    const validate = vi.spyOn(input.runtime, 'validate');
    input.signal = AbortSignal.abort();
    const out = await executePreparedInvocation(input);
    expect(spawner).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();
    expect(out.evidence?.termination).toMatchObject({ cause: 'cancel', phase: 'before-create' });
    expect(out.evidence?.send.stdinWritten).toBe(false);
  });
  it('awaits independent input teardown and cleanup without masking the model outcome', async () => {
    const order: string[] = [];
    const { input } = fixture(async () => result('ANSWER'));
    input.runtime.input = {
      onResult: () => {
        order.push('result');
      },
      teardown: async () => {
        await Promise.resolve();
        order.push('input');
      },
    };
    input.runtime.cleanup = async () => {
      order.push('cleanup');
      throw new Error('removal failed');
    };
    const out = await executePreparedInvocation(input);
    expect(order).toEqual(['input', 'cleanup']);
    expect(out.rawOutput).toBe('ANSWER');
    expect(out.errorMessage).toBeNull();
    expect(out.evidence?.cleanup).toMatchObject({ status: 'failed' });
  });
  it('one monotonic deadline covers preparation and cannot be extended by wall-clock changes', async () => {
    let now = 0;
    const { input, spawner } = fixture(async (opts) => {
      expect(opts.timeoutMs).toBe(40);
      return new Promise((resolve) =>
        opts.signal!.addEventListener('abort', () => resolve(result('partial', null)), {
          once: true,
        }),
      );
    });
    input.limits.deadline = { atMs: 100, now: () => now };
    input.runtime.validate = async (spec, image) => {
      now = 60;
      vi.setSystemTime(new Date('1900-01-01'));
      return { spec, image };
    };
    const pending = executePreparedInvocation(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawner).toHaveBeenCalledOnce();
    now = 100;
    await vi.advanceTimersByTimeAsync(100);
    const out = await pending;
    expect(out.evidence?.termination.cause).toBe('deadline');
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('retains the complete raw tee when the independently bounded display log is elided', async () => {
  const stdout = 'abcdefghijklmnop';
  const { input } = fixture(async (opts) => {
    emit(opts, 'stdout', Buffer.from(stdout));
    return result(stdout);
  });
  input.limits.streamLog = { headChars: 4, tailChars: 4 };
  const out = await executePreparedInvocation(input);
  expect(out.streamLog).toContain('characters elided');
  expect(out.evidence?.raw.complete).toBe(true);
  expect(Buffer.concat(out.evidence!.raw.frames.map((frame) => frame.bytes)).toString()).toBe(
    stdout,
  );
});

it('input cleanup failure survives a successful runtime cleanup without replacing the answer', async () => {
  const { input } = fixture(async () => result('ANSWER'));
  input.runtime.input.teardown = async () => {
    throw new Error('input cleanup failed');
  };
  input.runtime.cleanup = async () => ({ status: 'verified-absent' });
  const out = await executePreparedInvocation(input);
  expect(out.rawOutput).toBe('ANSWER');
  expect(out.errorMessage).toBeNull();
  expect(out.evidence?.cleanup?.status).toBe('failed');
  expect(out.evidence?.cleanupFailures).toEqual(['input-teardown']);
});

it('every input and runtime cleanup is bounded and awaited independently', async () => {
  const { input } = fixture(async () => result('ANSWER'));
  input.supervision!.cleanupTimeoutMs = 10;
  let releaseInput!: () => void;
  let releaseRuntime!: () => void;
  const pendingInput = new Promise<void>((resolve) => {
    releaseInput = resolve;
  });
  const pendingRuntime = new Promise<void>((resolve) => {
    releaseRuntime = resolve;
  });
  input.runtime.input.teardown = () => pendingInput;
  input.runtime.cleanup = async () => {
    await pendingRuntime;
    return { status: 'verified-absent' };
  };
  let settled = false;
  const pending = executePreparedInvocation(input).then((out) => {
    settled = true;
    return out;
  });
  await vi.advanceTimersByTimeAsync(30);
  const finishedWithinBounds = settled;
  releaseInput();
  releaseRuntime();
  const out = await pending;
  expect(finishedWithinBounds).toBe(true);
  expect(out.rawOutput).toBe('ANSWER');
  expect(out.evidence?.cleanupFailures).toEqual(['input-teardown', 'runtime-cleanup']);
  expect(vi.getTimerCount()).toBe(0);
});

it('a real exit observed before cancellation during cleanup keeps the first termination cause', async () => {
  const cancel = new AbortController();
  const { input } = fixture(async (opts) => {
    opts.onLifecycle?.({ type: 'created', id: 'id', name: 'name', installId: 'bench' });
    opts.onLifecycle?.({ type: 'exit', exitCode: 0, timedOut: false });
    cancel.abort();
    return result('ANSWER');
  });
  input.signal = cancel.signal;
  const out = await executePreparedInvocation(input);
  expect(out.evidence?.termination).toEqual({ cause: 'exit', phase: 'after-create' });
  expect(out.rawOutput).toBe('ANSWER');
});

it('preparation expiry returns without spawning even if the late validator eventually resolves', async () => {
  const { input, spawner } = fixture(async () => result());
  let release!: () => void;
  input.runtime.validate = async (spec, image) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { spec, image };
  };
  const environment = vi.spyOn(input.runtime, 'materializeEnvironment');
  const pending = executePreparedInvocation(input);
  await vi.advanceTimersByTimeAsync(100);
  const out = await pending;
  release();
  await Promise.resolve();
  expect(out.evidence?.termination).toEqual({ cause: 'deadline', phase: 'before-create' });
  expect(spawner).not.toHaveBeenCalled();
  expect(environment).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('the monotonic deadline bounds optional steering setup before any prompt can be sent', async () => {
  const { input, spawner } = fixture(async () => result());
  let release!: () => void;
  input.runtime.steering = {
    open: async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { steer: null };
    },
    scheduleSoftTimeout: async () => null,
  };
  let settled = false;
  const pending = executePreparedInvocation(input).then((out) => {
    settled = true;
    return out;
  });
  await vi.advanceTimersByTimeAsync(100);
  const stoppedAtDeadline = settled;
  release();
  const out = await pending;
  expect(stoppedAtDeadline).toBe(true);
  expect(out.evidence?.termination.cause).toBe('deadline');
  expect(spawner).not.toHaveBeenCalled();
});

it('unverified attached-client death makes raw evidence incomplete and seals the returned transcript', async () => {
  let receive: NonNullable<SpawnOptions['onOutputBytes']> | undefined;
  const { input } = fixture(async (opts) => {
    receive = opts.onOutputBytes;
    receive?.('stdout', Buffer.from('partial'));
    return {
      ...result('partial', null),
      clientClosed: false,
      cleanup: { status: 'unknown' } as const,
    };
  });
  const out = await executePreparedInvocation(input);
  expect(out.evidence?.raw.complete).toBe(false);
  expect(out.evidence?.termination.cause).toBeNull();
  receive?.('stdout', Buffer.from('late'));
  expect(out.evidence?.raw.observedBytes).toBe(7);
  expect(out.evidence?.raw.frames).toHaveLength(1);
});

it('cancellation while create is unacknowledged stays distinct from a signal before create', async () => {
  const cancel = new AbortController();
  const { input } = fixture(async (opts) => {
    opts.onLifecycle?.({ type: 'creating' });
    cancel.abort();
    opts.onLifecycle?.({ type: 'created', id: 'id', name: 'name', installId: 'bench' });
    return result('', null);
  });
  input.signal = cancel.signal;
  const out = await executePreparedInvocation(input);
  expect(out.evidence?.termination).toEqual({ cause: 'cancel', phase: 'creating' });
  expect(out.evidence?.send.stdinWritten).toBe(false);
});
