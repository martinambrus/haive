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
