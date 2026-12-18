import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';

// spawn is mocked so the options handed to it can be read without launching a process.
const shared = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: string[]; options: { env?: NodeJS.ProcessEnv } }>,
}));

vi.mock('node:child_process', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    spawn: (cmd: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      const child = new EventEmitter() as InstanceType<typeof EventEmitter> &
        Record<string, unknown>;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { writable: true, write: () => true, on: () => {}, end: () => {} };
      child.kill = () => {};
      shared.calls.push({ cmd, args, options });
      setImmediate(() => child.emit('close', 0));
      return child;
    },
  };
});

const { spawnAndCollect } = await import('../src/sandbox/docker-runner.js');
const { runOwnedContainer } = await import('../src/sandbox/owned-container.js');

const SENTINEL = 'HAIVE_T2A_ENV_SENTINEL';
let sentinelValue: string;
let previous: string | undefined;

beforeEach(() => {
  shared.calls.length = 0;
  sentinelValue = randomBytes(8).toString('hex');
  previous = process.env[SENTINEL];
  process.env[SENTINEL] = sentinelValue;
});
afterEach(() => {
  if (previous === undefined) delete process.env[SENTINEL];
  else process.env[SENTINEL] = previous;
});

describe('spawnAndCollect environment', () => {
  it('replaces process.env with the supervision command env, opts.env merged on top', async () => {
    const commandEnv = { PATH: '/usr/bin', HOME: `/home/${randomBytes(4).toString('hex')}` };
    const own = { PRIVATE_NAME: randomBytes(8).toString('hex'), HOME: '/override' };
    await spawnAndCollect('docker', ['ps'], {
      timeoutMs: 1000,
      env: own,
      supervision: { installId: 'bench_t2a', commandEnv },
    });
    const env = shared.calls[0]!.options.env!;
    expect(env).toEqual({ ...commandEnv, ...own });
    expect(Object.keys(env)).not.toContain(SENTINEL);
  });

  it('replaces process.env with a per-command commandEnv that needs no supervision, and it wins over the supervision one', async () => {
    const commandEnv = { PATH: '/usr/bin', LANG: 'C' };
    const own = { PRIVATE_NAME: randomBytes(8).toString('hex') };
    await spawnAndCollect('docker', ['ps'], { timeoutMs: 1000, env: own, commandEnv });
    expect(shared.calls[0]!.options.env).toEqual({ ...commandEnv, ...own });
    expect(Object.keys(shared.calls[0]!.options.env!)).not.toContain(SENTINEL);
    await spawnAndCollect('docker', ['ps'], {
      timeoutMs: 1000,
      commandEnv,
      supervision: { installId: 'bench_t2a', commandEnv: { PATH: '/other' } },
    });
    expect(shared.calls[1]!.options.env).toEqual(commandEnv);
  });

  it.each([
    ['supervision without commandEnv', { supervision: { installId: 'bench_t2a' } }],
    ['no supervision', {}],
  ])('keeps process.env merged with opts.env for %s', async (_name, extra) => {
    const own = { PRIVATE_NAME: randomBytes(8).toString('hex') };
    await spawnAndCollect('docker', ['ps'], { timeoutMs: 1000, env: own, ...extra });
    expect(shared.calls[0]!.options.env).toEqual({ ...process.env, ...own });
    expect(shared.calls[0]!.options.env![SENTINEL]).toBe(sentinelValue);
  });
});

describe('runOwnedContainer hands one commandEnv to every docker command', () => {
  it('create, start, probe listing and removal all carry the same object', async () => {
    const ID = 'a'.repeat(64);
    const commandEnv = { PATH: '/usr/bin' };
    let listed = 0;
    const seen: { verb: string; commandEnv: unknown }[] = [];
    const collect = vi.fn(
      async (
        _command: string,
        args: string[],
        o: { supervision?: { commandEnv?: Readonly<Record<string, string>> } },
      ) => {
        seen.push({ verb: args[0]!, commandEnv: o.supervision?.commandEnv });
        const name = args.find((a) => a.startsWith('name='))?.slice('name=^/'.length, -1);
        // The first listing shows the container still present, so cleanup issues kill and rm.
        const listing = args[0] === 'ps' && !listed++ ? `${ID}\t${name}\tbench_t2a\texited\n` : '';
        return {
          stdout: args[0] === 'create' ? `${ID}\n` : listing,
          stderr: '',
          exitCode: 0,
          timedOut: false,
          durationMs: 1,
        };
      },
    );
    await runOwnedContainer(
      {
        image: 'local-fixture',
        cmd: ['cli'],
        supervision: { installId: 'bench_t2a', commandEnv },
      },
      [],
      collect as never,
    );
    const verbs = seen.map((s) => s.verb);
    expect(verbs).toEqual(expect.arrayContaining(['create', 'start', 'ps', 'kill', 'rm']));
    expect(seen.length).toBeGreaterThanOrEqual(5);
    for (const s of seen) expect(s.commandEnv).toBe(commandEnv);
  });
});
