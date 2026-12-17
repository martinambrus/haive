import { afterEach, expect, it, vi } from 'vitest';

const denied = vi.hoisted(() => ({
  db: vi.fn(() => {
    throw new Error('DB singleton accessed');
  }),
  redis: vi.fn(() => {
    throw new Error('Redis singleton accessed');
  }),
  queue: vi.fn(() => {
    throw new Error('Queue constructed');
  }),
  network: vi.fn(() => {
    throw new Error('Network opened');
  }),
}));
vi.mock('../src/db.js', () => ({ getDb: denied.db }));
vi.mock('../src/redis.js', () => ({
  getRedis: denied.redis,
  getPatientRedis: denied.redis,
  getBullRedis: denied.redis,
}));
vi.mock('bullmq', () => ({ Queue: denied.queue }));
vi.mock('node:net', () => ({ connect: denied.network, createConnection: denied.network }));
afterEach(() => vi.restoreAllMocks());

it('uses only the injected spawner, materializer, configuration, input lifecycle and sinks', async () => {
  const { executePreparedInvocation } = await import('../src/queues/cli-exec/invocation-kernel.js');
  const spec = { command: 'fake', args: ['prompt'], env: { ORIGINAL: 'yes' } };
  const raw = vi.fn();
  const chunk = vi.fn(async (_stream: string, _data: string) => {});
  const status = vi.fn();
  const usage = vi.fn();
  const open = vi.fn(async () => ({ steer: null, onSteerBoundary: undefined }));
  const scheduleSoftTimeout = vi.fn(async () => null);
  const validate = vi.fn(async (value) => ({ spec: value, image: 'pinned-image' }));
  const materializeEnvironment = vi.fn(async () => ({ MATERIALIZED: 'yes' }));
  const spawner = vi.fn(async (value, options, context) => {
    await context.onPreparedSpec(value);
    options.onStdoutChunk('ANSWER');
    options.onStderrChunk('stderr');
    return { exitCode: 0, stdout: 'ANSWER', stderr: 'stderr', durationMs: 1, timedOut: false };
  });
  const outcome = await executePreparedInvocation({
    spec,
    runtime: {
      spawner,
      image: 'queued-image',
      workdir: '/haive/workdir',
      mountRoot: '/haive/workdir',
      secrets: { SECRET: 'fake' },
      mcpExtraArgs: ['--mcp'],
      validate,
      materializeEnvironment,
      config: { promptCaching1h: async () => false },
      input: { open, scheduleSoftTimeout },
    },
    limits: { timeoutMs: 100 },
    sinks: { raw, chunk, status, usage },
  });
  expect(spawner).toHaveBeenCalledTimes(1);
  expect(spawner.mock.calls[0]![0]).toMatchObject({
    args: ['prompt', '--mcp'],
    env: { ORIGINAL: 'yes', MATERIALIZED: 'yes', SECRET: 'fake' },
  });
  expect(spawner.mock.calls[0]![2].image).toBe('pinned-image');
  expect(validate).toHaveBeenCalledTimes(1);
  expect(materializeEnvironment).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledTimes(1);
  expect(raw.mock.calls).toEqual([
    ['stdout', 'ANSWER'],
    ['stderr', 'stderr'],
  ]);
  expect(chunk.mock.calls[0]![0]).toBe('stdout');
  expect(outcome).toMatchObject({ rawOutput: 'ANSWER', errorMessage: null, tokenUsage: null });
  for (const spy of Object.values(denied)) expect(spy).not.toHaveBeenCalled();
  expect(spec).toEqual({ command: 'fake', args: ['prompt'], env: { ORIGINAL: 'yes' } });
});

function prepared(
  spec: import('../src/cli-adapters/types.js').CliCommandSpec,
): import('../src/queues/cli-exec/invocation-contracts.js').PreparedInvocation {
  return {
    spec,
    limits: { timeoutMs: 100 },
    runtime: {
      image: 'pinned',
      workdir: '/haive/workdir',
      mountRoot: '/haive/workdir',
      secrets: {},
      mcpExtraArgs: [],
      validate: async (value, image) => ({ spec: value, image }),
      materializeEnvironment: async () => ({}),
      config: { promptCaching1h: async () => false },
      input: { open: async () => ({ steer: null }), scheduleSoftTimeout: async () => null },
      spawner: async () => ({
        stdout: '',
        stderr: '',
        exitCode: 0,
        durationMs: 0,
        timedOut: false,
      }),
    },
    sinks: { chunk: async () => {} },
  };
}

it('a refused final policy launches nothing and starts no input lifecycle', async () => {
  const { executePreparedInvocation } = await import('../src/queues/cli-exec/invocation-kernel.js');
  const input = prepared({ command: 'fake', args: [], env: {} });
  const refusal = new Error('policy refused');
  input.runtime.validate = vi.fn(async () => {
    throw refusal;
  });
  input.runtime.spawner = vi.fn();
  input.runtime.input.open = vi.fn();
  await expect(executePreparedInvocation(input)).rejects.toBe(refusal);
  expect(input.runtime.spawner).not.toHaveBeenCalled();
  expect(input.runtime.input.open).not.toHaveBeenCalled();
});

it.each(['before', 'after'] as const)(
  'passes cancellation %s spawn through the supplied signal',
  async (when) => {
    const { executePreparedInvocation } =
      await import('../src/queues/cli-exec/invocation-kernel.js');
    const input = prepared({ command: 'fake', args: [], env: {} });
    const controller = new AbortController();
    input.signal = controller.signal;
    if (when === 'before') controller.abort();
    input.runtime.spawner = vi.fn(async (_spec, options) => {
      expect(options.signal).toBe(controller.signal);
      expect(options.signal?.aborted).toBe(when === 'before');
      controller.abort();
      return { exitCode: null, stdout: '', stderr: '', durationMs: 0, timedOut: false };
    });
    const outcome = await executePreparedInvocation(input);
    expect(outcome.exitCode).toBeNull();
    expect(controller.signal.aborted).toBe(true);
    expect(input.runtime.spawner).toHaveBeenCalledTimes(1);
  },
);

it('a throwing spawner tears down input and clears the usage and handshake timers', async () => {
  vi.useFakeTimers();
  try {
    const { executePreparedInvocation } =
      await import('../src/queues/cli-exec/invocation-kernel.js');
    const input = prepared({
      command: 'codex',
      args: ['app-server'],
      env: {},
      outputFormat: 'codex-app-server',
      codexAppServer: {
        prompt: 'prompt',
        model: 'model',
        effort: null,
        execArgs: ['exec', '--json'],
      },
    });
    const teardown = vi.fn();
    input.runtime.input.open = async () => ({
      steer: { captureWritable: () => {}, onResult: () => {}, teardown },
    });
    input.sinks.usage = vi.fn();
    const error = new Error('spawn failed');
    input.runtime.spawner = async () => {
      throw error;
    };
    await expect(executePreparedInvocation(input)).rejects.toBe(error);
    expect(teardown).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['allow', 'forbid'] as const)(
  '%s keeps final-policy validation on every attempted transport',
  async (fallbackPolicy) => {
    const { executePreparedInvocation } =
      await import('../src/queues/cli-exec/invocation-kernel.js');
    const input = prepared({
      command: 'codex',
      args: ['app-server'],
      env: {},
      outputFormat: 'codex-app-server',
      codexAppServer: {
        prompt: 'prompt',
        model: 'model',
        effort: null,
        execArgs: ['exec', '--json'],
      },
    });
    input.fallbackPolicy = fallbackPolicy;
    const refusal = new Error('exec policy refused');
    input.runtime.validate = vi.fn(async (spec, image) => {
      if (spec.outputFormat === 'codex-jsonl') throw refusal;
      return { spec, image };
    });
    input.runtime.spawner = vi.fn(async () => ({
      exitCode: 2,
      stdout: '',
      stderr: 'app-server unavailable',
      durationMs: 0,
      timedOut: false,
    }));
    if (fallbackPolicy === 'allow') {
      await expect(executePreparedInvocation(input)).rejects.toBe(refusal);
      expect(input.runtime.validate).toHaveBeenCalledTimes(2);
    } else {
      const outcome = await executePreparedInvocation(input);
      expect(outcome.codexAppServer?.failure?.stage).toBe('spawn');
      expect(input.runtime.validate).toHaveBeenCalledTimes(1);
    }
    expect(input.runtime.spawner).toHaveBeenCalledTimes(1);
  },
);
