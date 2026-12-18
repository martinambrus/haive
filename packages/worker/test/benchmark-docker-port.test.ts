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
      args[0] === 'events'
        ? { stdout: `${JSON.stringify({ Type: 'container', Action: 'start' })}\n` }
        : { code: 125 };
    const port = createDockerPort();
    const out = await port(['run', '--rm', '--name', name, 'img'], { env: own });
    expect(out.started).toBe(true);
    expect(shared.calls.map((c) => c.args[0])).toEqual(['run', 'events']);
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

describe('P5 started probe', () => {
  type Reply = {
    exitCode?: number | null;
    stdout?: string;
    timedOut?: boolean;
    reject?: boolean;
  };
  const harness = (probe: Reply = {}, runExit: number | null = 125) => {
    const calls: Array<{ args: string[]; opts: Record<string, unknown> }> = [];
    const collect = (async (_cmd: string, args: string[], opts: Record<string, unknown>) => {
      calls.push({ args, opts });
      if (args[0] === 'events') {
        if (probe.reject) throw new Error('probe failed');
        return {
          exitCode: probe.exitCode ?? 0,
          stdout: probe.stdout ?? '',
          stderr: '',
          durationMs: 0,
          timedOut: probe.timedOut ?? false,
        };
      }
      return { exitCode: runExit, stdout: '', stderr: '', durationMs: 0, timedOut: false };
    }) as unknown as typeof spawnAndCollect;
    return { calls, collect };
  };
  const startLine = (extra: object = { Type: 'container', Action: 'start' }) =>
    `${JSON.stringify(extra)}\n`;
  const NAME = `bench-${hex(6)}`;
  const RUN = ['run', '--rm', '--name', NAME, '--cidfile', '/x', 'img'];

  it.each([125, 126, 127])('exit %i probes once and a start event proves started', async (code) => {
    const h = harness({ stdout: startLine() }, code);
    const times = [1_700_000_000_500, 1_700_000_005_200];
    const out = await createDockerPort({
      collect: h.collect,
      env: {},
      now: () => times.shift() ?? 0,
      probeTimeoutMs: 1234,
    })(RUN);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]!.args).toEqual([
      'events',
      '--since',
      String(1_700_000_000 - 30),
      '--until',
      String(1_700_000_006),
      '--filter',
      'type=container',
      '--filter',
      `container=${NAME}`,
      '--filter',
      'event=start',
      '--format',
      '{{json .}}',
    ]);
    expect(h.calls[1]!.opts).toMatchObject({ timeoutMs: 1234, maxOutputBytes: 65536 });
    expect(out.started).toBe(true);
  });
  it('the legacy status form counts, and so does a timed-out probe holding the line', async () => {
    const legacy = harness({ stdout: startLine({ status: 'start' }) });
    expect((await createDockerPort({ collect: legacy.collect, env: {} })(RUN)).started).toBe(true);
    const partial = harness({ stdout: startLine(), timedOut: true, exitCode: null });
    expect((await createDockerPort({ collect: partial.collect, env: {} })(RUN)).started).toBe(true);
  });
  it('the --name=N form works', async () => {
    const h = harness({ stdout: startLine() });
    const out = await createDockerPort({ collect: h.collect, env: {} })([
      'run',
      `--name=${NAME}`,
      'img',
    ]);
    expect(out.started).toBe(true);
  });
  it.each([
    ['no line', { stdout: '' }],
    ['a die action', { stdout: startLine({ Type: 'container', Action: 'die' }) }],
    ['another type', { stdout: startLine({ Type: 'image', Action: 'start' }) }],
    ['bad json', { stdout: 'not json\n' }],
    ['a rejection', { reject: true }],
    ['a probe exit 1', { exitCode: 1, stdout: '' }],
    ['a timed-out probe with no line', { timedOut: true, exitCode: null }],
  ] as Array<[string, Reply]>)('%s leaves started absent', async (_name, reply) => {
    const h = harness(reply);
    const out = await createDockerPort({ collect: h.collect, env: {} })(RUN);
    expect('started' in out).toBe(false);
    expect(out.exitCode).toBe(125);
  });
  it.each([
    ['exit 0', RUN, 0],
    ['exit 2', RUN, 2],
    ['docker ps exit 125', ['ps'], 125],
    ['a create with a --name, exit 125', ['create', '--name', NAME, 'img'], 125],
    ['no --name', ['run', '--rm', 'img'], 125],
    ['a leading dash name', ['run', '--name', '-x', 'img'], 125],
    ['a name with a space', ['run', '--name', 'a b', 'img'], 125],
  ] as Array<[string, string[], number]>)('%s makes no second call', async (_n, args, code) => {
    const h = harness({ stdout: startLine() }, code);
    const out = await createDockerPort({ collect: h.collect, env: {} })(args);
    expect(h.calls).toHaveLength(1);
    expect('started' in out).toBe(false);
  });
  it('never carries started: false', async () => {
    const h = harness({ stdout: '' });
    const out = await createDockerPort({ collect: h.collect, env: {} })(RUN);
    expect(Object.values(out)).not.toContain(undefined);
    expect(out.started).toBeUndefined();
  });
});
