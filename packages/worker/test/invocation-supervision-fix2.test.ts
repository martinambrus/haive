import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliCommandSpec } from '../src/cli-adapters/types.js';
import type {
  PreparedInvocation,
  PreparedInvocationSpawner,
} from '../src/queues/cli-exec/invocation-contracts.js';
import { executePreparedInvocation } from '../src/queues/cli-exec/invocation-kernel.js';
import { runOwnedContainer } from '../src/sandbox/owned-container.js';

const sandboxRun = vi.hoisted(() => vi.fn());
vi.mock('../src/sandbox/sandbox-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/sandbox-runner.js')>()),
  runInSandbox: sandboxRun,
}));
import { createSandboxSpawner } from '../src/queues/cli-exec/exec-core.js';

const result = (exitCode: number | null = 0) => ({
  stdout: '',
  stderr: '',
  exitCode,
  timedOut: false,
  durationMs: 1,
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const steerSpec = {
  command: 'fixture',
  args: [],
  env: {},
  steerable: true,
} as unknown as CliCommandSpec;
function prepared(
  spawner: PreparedInvocationSpawner,
  over: Partial<PreparedInvocation> = {},
): PreparedInvocation {
  return {
    spec: steerSpec,
    invocationId: 'inv-fix2',
    limits: { timeoutMs: 1000 },
    fallbackPolicy: 'allow',
    supervision: { installId: 'bench_fix2', maxRawBytes: 1024, cleanupTimeoutMs: 500 },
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
    ...over,
  };
}
const rawSpawner = (fn: (...args: never[]) => Promise<unknown>) =>
  Object.assign(vi.fn(fn), { capturesRawBytes: true }) as unknown as PreparedInvocationSpawner;
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});
// Advances the fake clock by `ms`, then reports whether the promise had settled by then.
const settledWithin = async <T>(promise: Promise<T>, ms: number) => {
  let settled = false;
  let value: T | undefined;
  void promise.then((v) => {
    settled = true;
    value = v;
  });
  await vi.advanceTimersByTimeAsync(ms);
  return settled ? (value as T) : ('HUNG' as const);
};

describe('steering teardown rejection during a cancelled run', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  afterEach(() => process.off('unhandledRejection', onUnhandled));
  it('a late teardown after the outcome returned leaves the returned evidence unchanged', async () => {
    process.on('unhandledRejection', onUnhandled);
    const ctl = new AbortController();
    let release: (() => void) | undefined;
    const spawner = rawSpawner(async () => result(null));
    const input = prepared(spawner, { signal: ctl.signal });
    input.runtime.steering = {
      open: () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              steer: {
                captureWritable: () => {},
                onResult: () => {},
                teardown: () => {
                  throw new Error('late teardown boom');
                },
              },
            });
        }),
      scheduleSoftTimeout: async () => null,
    };
    setTimeout(() => ctl.abort(), 5);
    const out = (await settledWithin(executePreparedInvocation(input), 100)) as Awaited<
      ReturnType<typeof executePreparedInvocation>
    >;
    expect(out).not.toBe('HUNG');
    const atReturn = [...(out.evidence?.cleanupFailures ?? [])];
    expect(release).toBeDefined();
    release!();
    await vi.advanceTimersByTimeAsync(20);
    expect(unhandled).toEqual([]);
    expect(out.evidence?.cleanupFailures).toEqual(atReturn);
  });
  it('is recorded as a cleanup failure and never left unhandled', async () => {
    process.on('unhandledRejection', onUnhandled);
    const ctl = new AbortController();
    const spawner = rawSpawner(async (_spec: never, options: { signal: AbortSignal }) => {
      ctl.abort();
      if (!options.signal.aborted)
        await new Promise((resolve) => options.signal.addEventListener('abort', resolve));
      await sleep(10);
      return result(null);
    });
    const input = prepared(spawner, { signal: ctl.signal });
    input.runtime.steering = {
      open: async () => ({
        steer: {
          captureWritable: () => {},
          onResult: () => {},
          teardown: () => {
            throw new Error('teardown boom');
          },
        },
      }),
      scheduleSoftTimeout: async () => null,
    };
    const out = (await settledWithin(executePreparedInvocation(input), 100)) as Awaited<
      ReturnType<typeof executePreparedInvocation>
    >;
    expect(out).not.toBe('HUNG');
    await vi.advanceTimersByTimeAsync(20);
    expect(unhandled).toEqual([]);
    expect(out.evidence?.cleanupFailures).toContain('steering-teardown');
  });
});

describe('soft timeout acquisition under supervision', () => {
  const stalled = (late?: () => ReturnType<typeof setTimeout>) =>
    ({
      open: async () => ({ steer: null }),
      scheduleSoftTimeout: () =>
        late ? sleep(80).then(late) : new Promise<never>(() => undefined),
    }) as NonNullable<PreparedInvocation['runtime']['steering']>;
  it('settles at the deadline and runs cleanup when it never settles', async () => {
    const spawner = rawSpawner(async () => result());
    const cleanup = vi.fn(async () => ({ status: 'verified-absent' as const }));
    const input = prepared(spawner, { limits: { timeoutMs: 40, softTimeout: true } });
    input.runtime.steering = stalled();
    input.runtime.cleanup = cleanup;
    const out = await settledWithin(executePreparedInvocation(input), 100);
    expect(out).not.toBe('HUNG');
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
  it('clears a timer it returns after the run was stopped', async () => {
    const spawner = rawSpawner(async () => result());
    const fired = vi.fn();
    const input = prepared(spawner, { limits: { timeoutMs: 30, softTimeout: true } });
    input.runtime.steering = stalled(() => setTimeout(fired, 60));
    const out = await settledWithin(executePreparedInvocation(input), 100);
    expect(out).not.toBe('HUNG');
    await vi.advanceTimersByTimeAsync(250);
    expect(fired).not.toHaveBeenCalled();
  });
});

describe('prepared spec header under supervision', () => {
  it('settles at the deadline and runs cleanup when the chunk sink never settles', async () => {
    const spawner = rawSpawner(async (...args: never[]) => {
      const context = args[2] as unknown as {
        onPreparedSpec(spec: CliCommandSpec): Promise<void>;
      };
      await context.onPreparedSpec(steerSpec);
      return result();
    });
    const cleanup = vi.fn(async () => ({ status: 'verified-absent' as const }));
    const input = prepared(spawner, {
      limits: { timeoutMs: 40 },
      sinks: { chunk: () => new Promise<never>(() => undefined) },
    });
    input.runtime.cleanup = cleanup;
    const out = await settledWithin(executePreparedInvocation(input), 100);
    expect(out).not.toBe('HUNG');
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});

describe('owned create fence', () => {
  const ID = 'a'.repeat(64);
  const owned = (over: Record<string, unknown>) => {
    let grant: (() => Promise<unknown>) | undefined;
    const collect = vi.fn(async (_c: string, args: string[]) => ({
      ...result(args[0] === 'create' ? 0 : 1),
      stdout: args[0] === 'create' ? `${ID}\n` : '',
    }));
    const run = runOwnedContainer(
      {
        image: 'local-fixture',
        cmd: ['cli'],
        supervision: { installId: 'bench_fix2' },
        guardCreate: (create: () => Promise<never>) => {
          grant = create;
          return new Promise<never>(() => undefined);
        },
        ...over,
      } as never,
      [],
      collect as never,
    );
    return { run, collect, grant: () => grant!() };
  };
  const created = (collect: ReturnType<typeof owned>['collect']) =>
    collect.mock.calls.filter((call) => call[1][0] === 'create');
  it('returns at the deadline when the fence never grants, and a late grant creates nothing', async () => {
    const h = owned({ timeoutMs: 40 });
    const out = await settledWithin(h.run, 100);
    expect(out).not.toBe('HUNG');
    expect((out as { timedOut: boolean }).timedOut).toBe(true);
    await h.grant();
    expect(created(h.collect)).toEqual([]);
  });
  it('returns on cancel when the fence never grants, and a late grant creates nothing', async () => {
    const ctl = new AbortController();
    const h = owned({ timeoutMs: 5000, signal: ctl.signal });
    setTimeout(() => ctl.abort(), 20);
    const out = await settledWithin(h.run, 100);
    expect(out).not.toBe('HUNG');
    await h.grant();
    expect(created(h.collect)).toEqual([]);
  });
  it('settles a create issued before a cancel, so cleanup sees what it made', async () => {
    const ctl = new AbortController();
    const order: string[] = [];
    let finishCreate: (() => void) | undefined;
    const collect = vi.fn(async (_c: string, args: string[]) => {
      if (args[0] === 'create') {
        await new Promise<void>((resolve) => (finishCreate = resolve));
        order.push('create-done');
        return { ...result(0), stdout: `${ID}\n` };
      }
      order.push(args[0]!);
      return { ...result(1), stdout: '' };
    });
    const run = runOwnedContainer(
      {
        image: 'local-fixture',
        cmd: ['cli'],
        timeoutMs: 5000,
        signal: ctl.signal,
        supervision: { installId: 'bench_fix2' },
        guardCreate: (create: () => Promise<unknown>) =>
          create().then(() => new Promise<never>(() => undefined)),
      } as never,
      [],
      collect as never,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(finishCreate).toBeDefined();
    ctl.abort();
    setTimeout(() => finishCreate!(), 20);
    const out = await settledWithin(run, 100);
    expect(out).not.toBe('HUNG');
    expect(order[0]).toBe('create-done');
    expect((out as { cleanup?: { id?: string } }).cleanup?.id).toBe(ID);
  });
});

describe('independent input owner on a non-steerable command', () => {
  const plain = { command: 'fixture', args: [], env: {} } as unknown as CliCommandSpec;
  it('asks the spawner for interactive input when runtime.input.onWritable is supplied', async () => {
    const seen = vi.fn();
    const spawner = rawSpawner(async (...args: never[]) => {
      seen(args[2]);
      return result();
    });
    const input = prepared(spawner, { spec: plain });
    input.runtime.input = { onWritable: () => {} };
    await executePreparedInvocation(input);
    expect(seen.mock.calls[0]![0]).toMatchObject({ interactiveInput: true });
  });
  it('leaves the spawner context unchanged without an input owner', async () => {
    const seen = vi.fn();
    const spawner = rawSpawner(async (...args: never[]) => {
      seen(args[2]);
      return result();
    });
    await executePreparedInvocation(prepared(spawner, { spec: plain }));
    expect(seen.mock.calls[0]![0]).not.toHaveProperty('interactiveInput');
  });
  it('the sandbox spawner runs interactive and hands over stdin', async () => {
    sandboxRun.mockImplementation(
      async (run: { interactive?: boolean; onStdinWritable?: (w: unknown) => void }) => {
        if (run.interactive) run.onStdinWritable?.({ writable: true });
        return { ...result(), resolvedCommand: 'fixture', wrapperId: null };
      },
    );
    const onWritable = vi.fn();
    const spawner = createSandboxSpawner(
      null,
      'img',
      null,
      '/workspace',
      null,
      [],
      [],
      [],
      null,
      null,
    );
    const input = prepared(spawner as unknown as PreparedInvocationSpawner, { spec: plain });
    input.runtime.input = { onWritable };
    // The spawner under test is the real factory output; only the sandbox boundary is faked.
    (spawner as unknown as { capturesRawBytes: boolean }).capturesRawBytes = true;
    input.supervision = undefined;
    await executePreparedInvocation(input).catch(() => undefined);
    expect(sandboxRun.mock.calls[0]?.[0]).toMatchObject({ interactive: true });
    expect(onWritable).toHaveBeenCalledTimes(1);
  });
  it('keeps a stdin prompt on the non-interactive path for an input owner', async () => {
    sandboxRun.mockClear();
    sandboxRun.mockImplementation(async () => ({
      ...result(),
      resolvedCommand: 'fixture',
      wrapperId: null,
    }));
    const spawner = createSandboxSpawner(
      null,
      'img',
      null,
      '/workspace',
      null,
      [],
      [],
      [],
      null,
      null,
    );
    const withPrompt = { ...plain, stdinPrompt: 'PROMPT' } as unknown as CliCommandSpec;
    const input = prepared(spawner as unknown as PreparedInvocationSpawner, { spec: withPrompt });
    input.runtime.input = { onWritable: () => {} };
    (spawner as unknown as { capturesRawBytes: boolean }).capturesRawBytes = true;
    input.supervision = undefined;
    await executePreparedInvocation(input).catch(() => undefined);
    expect(sandboxRun.mock.calls[0]?.[0]).toMatchObject({
      interactive: false,
      stdinPrompt: 'PROMPT',
    });
  });
});

describe('sink publication under supervision', () => {
  const codexSpec = {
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
  } as unknown as CliCommandSpec;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  afterEach(() => process.off('unhandledRejection', onUnhandled));
  it('a stalled fallback notice cannot hold a cancelled run', async () => {
    process.on('unhandledRejection', onUnhandled);
    const ctl = new AbortController();
    const spawner = rawSpawner(async () => ({
      ...result(2),
      stderr: 'app-server unavailable',
    }));
    const notices: string[] = [];
    const input = prepared(spawner, {
      spec: codexSpec,
      signal: ctl.signal,
      sinks: {
        chunk: (_stream: 'stdout' | 'text', data: string) => {
          if (!data.includes('re-running on codex exec')) return Promise.resolve();
          notices.push(data);
          return new Promise<void>(() => undefined);
        },
      },
    });
    setTimeout(() => ctl.abort(), 10);
    const out = await settledWithin(executePreparedInvocation(input), 100);
    expect(notices).toHaveLength(1);
    expect(out).not.toBe('HUNG');
    expect(unhandled).toEqual([]);
  });
});
