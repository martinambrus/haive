import { describe, expect, it, vi } from 'vitest';
import {
  DOCKER_CONTEXT_TIMEOUT_MS,
  productionDockerPort,
} from '../src/benchmark/docker-context.js';
import { ResourceRefusal } from '../src/benchmark/resource-guards.js';
import type { spawnAndCollect } from '../src/sandbox/docker-runner.js';

type Collect = typeof spawnAndCollect;
type Collected = Awaited<ReturnType<Collect>>;
const result = (over: Partial<Collected> = {}): Collected => ({
  exitCode: 0,
  stdout: '',
  stderr: '',
  timedOut: false,
  durationMs: 1,
  ...over,
});
const ENV = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', SECRET_THING: 'x' };

const fakeCollect = (answer: Collected) => {
  const collect = vi.fn(async () => answer);
  return { collect, port: collect as unknown as Collect };
};
const code = async (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: unknown) => (e instanceof ResourceRefusal ? e.code : 'other'),
  );

describe('productionDockerPort', () => {
  it('pins the context timeout', () => {
    expect(DOCKER_CONTEXT_TIMEOUT_MS).toBe(5_000);
  });

  it('accepts the default context after exactly one `docker context show`', async () => {
    const f = fakeCollect(result({ stdout: 'default\n' }));
    await productionDockerPort({ env: ENV, collect: f.port });
    expect(f.collect).toHaveBeenCalledTimes(1);
    const [command, argv, opts] = f.collect.mock.calls[0] as unknown as [
      string,
      string[],
      Record<string, unknown>,
    ];
    expect(command).toBe('docker');
    expect(argv).toEqual(['context', 'show']);
    expect(opts.commandEnv).toEqual({ PATH: ENV.PATH, LANG: ENV.LANG });
    expect(opts.timeoutMs).toBe(DOCKER_CONTEXT_TIMEOUT_MS);
    expect(opts.maxOutputBytes).toBe(4096);
  });

  it('honours an injected timeout', async () => {
    const f = fakeCollect(result({ stdout: 'default\n' }));
    await productionDockerPort({ env: ENV, collect: f.port, timeoutMs: 7 });
    expect(
      (f.collect.mock.calls[0] as unknown as [string, string[], { timeoutMs: number }])[2],
    ).toMatchObject({ timeoutMs: 7 });
  });

  it('refuses a named context', async () => {
    const f = fakeCollect(result({ stdout: 'remote-box\n' }));
    expect(await code(productionDockerPort({ env: ENV, collect: f.port }))).toBe(
      'docker_context_named',
    );
  });

  it.each([
    ['a failing exit code', result({ exitCode: 1, stdout: 'default\n' })],
    ['a timeout', result({ exitCode: null, timedOut: true, stdout: 'default\n' })],
  ])('refuses %s even when stdout says default', async (_l, answer) => {
    const f = fakeCollect(answer);
    expect(await code(productionDockerPort({ env: ENV, collect: f.port }))).toBe(
      'docker_context_named',
    );
  });

  it('refuses a spawn that rejects', async () => {
    const collect = vi.fn(async () => {
      throw new Error('spawn failed');
    }) as unknown as Collect;
    expect(await code(productionDockerPort({ env: ENV, collect }))).toBe('docker_context_named');
  });

  it.each(['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG'])(
    'refuses %s before any spawn',
    async (name) => {
      const f = fakeCollect(result({ stdout: 'default\n' }));
      expect(
        await code(productionDockerPort({ env: { ...ENV, [name]: 'tcp://x' }, collect: f.port })),
      ).toBe('docker_context_named');
      expect(f.collect).not.toHaveBeenCalled();
    },
  );

  it('returns a port that forwards argv and passes only PATH and LANG', async () => {
    const f = fakeCollect(result({ stdout: 'default\n' }));
    const port = await productionDockerPort({ env: ENV, collect: f.port });
    f.collect.mockClear();
    f.collect.mockResolvedValueOnce(result({ stdout: 'ok' }));
    const out = await port(['ps', '-a']);
    expect(out.stdout).toBe('ok');
    const [command, argv, opts] = f.collect.mock.calls[0] as unknown as [
      string,
      string[],
      Record<string, unknown>,
    ];
    expect(command).toBe('docker');
    expect(argv).toEqual(['ps', '-a']);
    expect(opts.commandEnv).toEqual({ PATH: ENV.PATH, LANG: ENV.LANG });
  });
});
