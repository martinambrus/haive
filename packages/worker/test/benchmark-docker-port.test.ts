import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import { randomBytes } from 'node:crypto';

type Call = { cmd: string; args: string[]; options: { env?: NodeJS.ProcessEnv } };
// spawn is mocked so the options handed to it can be read without launching a process.
const shared = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: string[]; options: { env?: NodeJS.ProcessEnv } }>,
  plan: (() => ({})) as (args: string[]) => { code?: number | null; stdout?: string },
}));

vi.mock('node:child_process', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    spawn: (cmd: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      const child = new EventEmitter() as InstanceType<typeof EventEmitter> &
        Record<string, unknown>;
      let killed = false;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = {
        writable: true,
        write: () => true,
        on: () => {},
        once: () => {},
        end: () => {},
      };
      child.kill = () => {
        killed = true;
        setImmediate(() => child.emit('close', null));
      };
      shared.calls.push({ cmd, args, options });
      const plan = shared.plan(args);
      setImmediate(() => {
        if (plan.stdout !== undefined)
          (child.stdout as InstanceType<typeof EventEmitter>).emit(
            'data',
            Buffer.from(plan.stdout),
          );
        if (!killed) child.emit('close', plan.code ?? 0);
      });
      return child;
    },
  };
});

const { createDockerPort } = await import('../src/benchmark/docker-port.js');
const { spawnAndCollect } = await import('../src/sandbox/docker-runner.js');
const { ResourceRefusal } = await import('../src/benchmark/resource-guards.js');

const hex = (n = 8) => randomBytes(n).toString('hex');
const SENTINEL = `HAIVE_DP_${hex(4).toUpperCase()}`;
let sentinelValue: string;
let previous: Record<string, string | undefined>;
const SELECTORS = ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG'];

beforeEach(() => {
  shared.calls.length = 0;
  shared.plan = () => ({});
  sentinelValue = hex();
  previous = Object.fromEntries([SENTINEL, ...SELECTORS].map((k) => [k, process.env[k]]));
  for (const k of SELECTORS) delete process.env[k];
  process.env[SENTINEL] = sentinelValue;
});
afterEach(() => {
  for (const [k, v] of Object.entries(previous)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const refusal = async (work: () => unknown | Promise<unknown>) => {
  try {
    await work();
  } catch (err) {
    return err;
  }
  return null;
};
const isRefusal = (err: unknown) =>
  err instanceof ResourceRefusal && err.code === 'docker_context_named';

function leaks(calls: Call[], name: string, value: string): string[] {
  const found: string[] = [];
  for (const c of calls) {
    for (const [k, v] of Object.entries(c.options.env ?? {})) {
      if (k === name || k.includes(value) || v === value || (v ?? '').includes(value))
        found.push(k);
    }
  }
  return found;
}

describe('P1 docker selection is refused at the factory', () => {
  it.each(SELECTORS)('%s planted in the env option throws', (key) => {
    expect(isRefusal(createDockerPortError({ env: { PATH: '/usr/bin', [key]: hex() } }))).toBe(
      true,
    );
  });
  it.each(SELECTORS)('%s planted in process.env, no option, throws', (key) => {
    process.env[key] = hex();
    expect(isRefusal(createDockerPortError())).toBe(true);
  });
  it('contextShow other than default throws; default and default newline do not', () => {
    expect(isRefusal(createDockerPortError({ env: {}, contextShow: 'remote' }))).toBe(true);
    expect(createDockerPortError({ env: {}, contextShow: 'default' })).toBeNull();
    expect(createDockerPortError({ env: {}, contextShow: 'default\n' })).toBeNull();
  });
});
function createDockerPortError(options?: Parameters<typeof createDockerPort>[0]): unknown {
  try {
    createDockerPort(options);
  } catch (err) {
    return err;
  }
  return null;
}

describe('P2 the child env is scrubbed', () => {
  it('every spawn env is PATH and LANG plus the per-call env, main call and probe', async () => {
    const name = `bench-${hex(6)}`;
    const own = { PRIVATE_NAME: hex() };
    shared.plan = (args) =>
      args[0] === 'inspect'
        ? {
            stdout: JSON.stringify({
              Running: false,
              ExitCode: 125,
              StartedAt: '2026-12-25T10:00:00Z',
            }),
          }
        : { code: 125 };
    const port = createDockerPort();
    const out = await port(['run', '--name', name, 'img'], { env: own });
    expect(out.started).toBe(true);
    expect(shared.calls.map((c) => c.args[0])).toEqual(['run', 'inspect']);
    const base = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      LANG: process.env.LANG ?? 'C',
    };
    expect(shared.calls[0]!.options.env).toEqual({ ...base, ...own });
    expect(shared.calls[1]!.options.env).toEqual(base);
    expect(leaks(shared.calls, SENTINEL, sentinelValue)).toEqual([]);
    expect(shared.calls.every((c) => !c.args.join(' ').includes(own.PRIVATE_NAME))).toBe(true);
  });
  it('a leaky port is flagged by the same scan', async () => {
    const leaky = (args: string[]) => spawnAndCollect('docker', args, { timeoutMs: 1000 });
    await leaky(['ps']);
    expect(leaks(shared.calls, SENTINEL, sentinelValue)).toContain(SENTINEL);
  });
  it('a per-call secret reaches the child env and never argv', async () => {
    const secret = hex(12);
    const key = ['PRIVATE', 'VALUE'].join('_');
    await createDockerPort()(['ps'], { env: { [key]: secret } });
    expect(shared.calls[0]!.options.env![key]).toBe(secret);
    expect(shared.calls[0]!.args.join(' ')).not.toContain(secret);
  });
});

describe('P3 a leading option is refused', () => {
  it.each([[['-H', 'tcp://h:1', 'ps']], [['--context', 'x', 'ps']], [['']], [[]]])(
    'refuses %j before any spawn',
    async (args) => {
      const err = await refusal(() => createDockerPort()(args));
      expect(isRefusal(err)).toBe(true);
      expect(shared.calls).toHaveLength(0);
    },
  );
  it('runs ps', async () => {
    const out = await createDockerPort()(['ps']);
    expect(out.exitCode).toBe(0);
    expect(shared.calls).toHaveLength(1);
  });
});

describe('P4 outputLimited', () => {
  it('an oversized chunk kills the command and is flagged', async () => {
    shared.plan = () => ({ stdout: 'x'.repeat(100) });
    const out = await createDockerPort({ maxOutputBytes: 10 })(['ps']);
    expect(out).toMatchObject({ outputLimited: true, exitCode: null });
  });
  it('a run within the cap is not flagged', async () => {
    shared.plan = () => ({ stdout: 'ok' });
    const out = await createDockerPort({ maxOutputBytes: 10 })(['ps']);
    expect(out.outputLimited).toBe(false);
    expect(out.exitCode).toBe(0);
  });
  it('error text that mentions overflow without the event is not flagged', async () => {
    const collect = (async () => ({
      exitCode: 1,
      stdout: '',
      stderr: '',
      durationMs: 0,
      timedOut: false,
      error: 'Docker output exceeded capture limit',
    })) as unknown as typeof spawnAndCollect;
    const out = await createDockerPort({ collect })(['ps']);
    expect(out.outputLimited).toBe(false);
  });
});

describe('P5 started is read from the finished container', () => {
  type Reply = { exitCode?: number; stdout?: string; reject?: boolean };
  const harness = (probe: Reply = {}, runExit: number | null = 125) => {
    const calls: Array<{ args: string[]; opts: Record<string, unknown> }> = [];
    const collect = (async (_cmd: string, args: string[], opts: Record<string, unknown>) => {
      calls.push({ args, opts });
      if (args[0] === 'inspect') {
        if (probe.reject) throw new Error('probe failed');
        return {
          exitCode: probe.exitCode ?? 0,
          stdout: probe.stdout ?? '',
          stderr: '',
          durationMs: 0,
          timedOut: false,
        };
      }
      return { exitCode: runExit, stdout: '', stderr: '', durationMs: 0, timedOut: false };
    }) as unknown as typeof spawnAndCollect;
    return { calls, collect };
  };
  const STARTED = '2026-12-25T10:00:00.123456789Z';
  const state = (patch: Record<string, unknown> = {}) =>
    `${JSON.stringify({ Status: 'exited', Running: false, ExitCode: 125, StartedAt: STARTED, ...patch })}\n`;
  const NAME = `bench-${hex(6)}`;
  const RUN = ['run', '--name', NAME, '--cidfile', '/x', 'img'];

  it.each([125, 126, 127])('exit %i inspects once and a real StartedAt proves it', async (code) => {
    const h = harness({ stdout: state({ ExitCode: code }) }, code);
    const out = await createDockerPort({ collect: h.collect, env: {}, probeTimeoutMs: 1234 })(RUN);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]!.args).toEqual([
      'inspect',
      '--type',
      'container',
      '--format',
      '{{json .State}}',
      NAME,
    ]);
    expect(h.calls[1]!.opts).toMatchObject({
      timeoutMs: 1234,
      maxOutputBytes: 65536,
      commandEnv: { PATH: '/usr/bin:/bin', LANG: 'C' },
    });
    expect(out.started).toBe(true);
  });
  it('the --name=N form works', async () => {
    const h = harness({ stdout: state() });
    const out = await createDockerPort({ collect: h.collect, env: {} })([
      'run',
      `--name=${NAME}`,
      'img',
    ]);
    expect(out.started).toBe(true);
    expect(h.calls[1]!.args.at(-1)).toBe(NAME);
  });
  it.each([
    ['a zero StartedAt', { stdout: state({ StartedAt: '0001-01-01T00:00:00Z' }) }],
    ['a running container', { stdout: state({ Running: true }) }],
    ['another exit code', { stdout: state({ ExitCode: 126 }) }],
    ['no StartedAt', { stdout: state({ StartedAt: undefined }) }],
    ['bad json', { stdout: 'not json\n' }],
    ['null', { stdout: 'null\n' }],
    ['an inspect exit 1', { exitCode: 1, stdout: '' }],
    ['a rejection', { reject: true }],
  ] as Array<[string, Reply]>)('%s leaves started absent', async (_name, reply) => {
    const h = harness(reply);
    const out = await createDockerPort({ collect: h.collect, env: {} })(RUN);
    expect(h.calls.map((c) => c.args[0])).toEqual(['run', 'inspect']);
    expect('started' in out).toBe(false);
    expect(out.exitCode).toBe(125);
  });
  it.each([
    ['exit 0', RUN, 0],
    ['exit 2', RUN, 2],
    ['a null exit code (timeout or output kill)', RUN, null],
    ['docker ps exit 125', ['ps'], 125],
    ['a create with a --name, exit 125', ['create', '--name', NAME, 'img'], 125],
    ['no --name', ['run', 'img'], 125],
    ['a leading dash name', ['run', '--name', '-x', 'img'], 125],
    ['a name with a space', ['run', '--name', 'a b', 'img'], 125],
  ] as Array<[string, string[], number | null]>)(
    '%s makes no second call',
    async (_n, args, code) => {
      const h = harness({ stdout: state() }, code);
      const out = await createDockerPort({ collect: h.collect, env: {} })(args);
      expect(h.calls).toHaveLength(1);
      expect('started' in out).toBe(false);
    },
  );
  it('never carries started: false', async () => {
    const h = harness({ stdout: state({ StartedAt: '0001-01-01T00:00:00Z' }) });
    const out = await createDockerPort({ collect: h.collect, env: {} })(RUN);
    expect(Object.values(out)).not.toContain(undefined);
    expect(out.started).toBeUndefined();
  });
});

describe('per-call output cap', () => {
  it('honours a smaller probe cap without allowing a caller to raise the port cap', async () => {
    const collect = vi.fn<typeof spawnAndCollect>(async () => ({
      durationMs: 0,
      exitCode: 0,
      stdout: '',
      stderr: '',
      timedOut: false,
    }));
    const port = createDockerPort({ env: {}, collect, maxOutputBytes: 32 });
    await port(['start', '-a', 'probe'], { maxOutputBytes: 8 });
    await port(['start', '-a', 'probe'], { maxOutputBytes: 64 });
    expect(collect.mock.calls.map(([, , options]) => options?.maxOutputBytes)).toEqual([8, 32]);
  });
});
