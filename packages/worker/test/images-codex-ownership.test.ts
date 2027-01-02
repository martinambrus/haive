import { randomBytes } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';

const seam = vi.hoisted(() => ({
  factory: vi.fn(),
  spawn: vi.fn(async (_spec: unknown, _opts: { startRefusal?: () => Promise<string | null> }) => ({
    exitCode: 1,
    stdout: '',
    stderr: 'synthetic stop',
  })),
}));
vi.mock('../src/queues/cli-exec/exec-core.js', () => ({
  createSandboxSpawner: (...args: unknown[]) => {
    seam.factory(...args);
    return seam.spawn;
  },
}));
vi.mock('../src/sandbox/login-destinations.js', () => ({
  watchLogin: async () => undefined,
  storedLoginRefusal: async () => null,
  usableLoginMounts: async (_db: unknown, _row: unknown, mounts: unknown) => mounts,
}));
vi.mock('../src/sandbox/image-cache.js', () => ({ resolveImageTag: () => ({ tag: 'fixture' }) }));
vi.mock('../src/sandbox/docker-runner.js', () => ({
  defaultDockerRunner: { inspect: async () => ({ exists: true }) },
}));
vi.mock('@haive/database', async (original) => ({
  ...(await original<object>()),
  tryCliAuthLock: async () => Object.assign(async () => {}, { assertHeld: async () => {} }),
}));
const { probeCliPath } = await import('../src/queues/cli-exec/images.js');
const { cliAdapterRegistry } = await import('../src/cli-adapters/registry.js');
const db = {
  query: {
    cliProviderSecrets: { findMany: async () => [] },
  },
} as unknown as Database;
const provider = (authMode: 'subscription' | 'api_key') =>
  ({
    id: 'provider',
    userId: 'user',
    name: 'codex',
    authMode,
    isolateAuth: false,
    envVars: {},
  }) as CliProviderRecord;
beforeEach(() => {
  seam.spawn.mockClear();
});

it('keeps API-key version probes on the plain Docker path', async () => {
  await probeCliPath(db, cliAdapterRegistry.get('codex'), provider('api_key'));
  expect(seam.spawn.mock.calls[0]?.[1].startRefusal).toBeUndefined();
});

it('gives Test a genuine probe identity and scope without invented task or invocation ids', async () => {
  const { cliAuthScope } = await import('@haive/shared/cli-auth-state');
  await probeCliPath(db, cliAdapterRegistry.get('codex'), provider('subscription'));
  const args = seam.factory.mock.calls.at(-1)!;
  expect(args[8] ?? null).toBeNull();
  expect(args[9] ?? null).toBeNull();
  expect(args.at(-1)).toMatchObject({
    scope: cliAuthScope(provider('subscription')),
    id: expect.any(String),
  });
});

it('carries probe and scope labels to Docker without task or invocation labels', async () => {
  const { runInSandbox } = await import('../src/sandbox/sandbox-runner.js');
  const run = vi.fn(async (_opts: unknown) => ({
    exitCode: 0,
    stdout: '',
    stderr: '',
    durationMs: 0,
    timedOut: false,
  }));
  await runInSandbox(
    { command: 'codex', args: ['--version'] },
    {
      image: 'fixture',
      docker: { run } as never,
      probeIdentity: { id: 'real-probe', scope: 'real-scope' },
    },
  );
  expect(run).toHaveBeenCalledOnce();
  expect(run.mock.calls[0]?.[0]).toMatchObject({
    labels: { 'haive.probe.id': 'real-probe', 'haive.auth.scope': 'real-scope' },
  });
  const labels = (run.mock.calls[0]?.[0] as unknown as { labels: Record<string, string> }).labels;
  expect(labels['haive.task.id']).toBeUndefined();
  expect(labels['haive.invocation.id']).toBeUndefined();
});

it.each([
  ['version', 'gone'],
  ['version', 'unknown'],
  ['auth', 'gone'],
  ['auth', 'unknown'],
] as const)(
  'settles a timed-out %s probe only on confirmed removal: %s',
  async (phase, containerRemoval) => {
    const { pendingCodexAuthEffects } = await import('../src/sandbox/codex-auth-effect.js');
    const { cliAuthScope } = await import('@haive/shared/cli-auth-state');
    const row = { ...provider('subscription'), userId: crypto.randomUUID() };
    if (phase === 'auth')
      seam.spawn.mockResolvedValueOnce({ exitCode: 0, stdout: 'codex fixture', stderr: '' });
    seam.spawn.mockResolvedValueOnce({
      exitCode: null,
      stdout: '',
      stderr: 'timeout',
      timedOut: true,
      containerRemoval,
    } as never);
    expect(await probeCliPath(db, cliAdapterRegistry.get('codex'), row)).toMatchObject({
      ok: false,
    });
    expect(pendingCodexAuthEffects(cliAuthScope(row))).toHaveLength(
      containerRemoval === 'gone' ? 0 : 1,
    );
  },
);

it('tracks the probe before spawn and between version and auth effects', async () => {
  const { pendingCodexAuthEffects } = await import('../src/sandbox/codex-auth-effect.js');
  const { cliAuthScope } = await import('@haive/shared/cli-auth-state');
  const row = { ...provider('subscription'), userId: crypto.randomUUID() };
  const scope = cliAuthScope(row);
  const trace: [string, number][] = [];
  const record = (phase: string) => trace.push([phase, pendingCodexAuthEffects(scope).length]);
  let enter!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>((r) => {
    enter = r;
  });
  const barrier = new Promise<void>((r) => {
    resume = r;
  });
  seam.factory.mockImplementationOnce(() => record('before spawn'));
  seam.spawn.mockImplementationOnce(async () => {
    record('version in flight');
    enter();
    await barrier;
    return {
      exitCode: 0,
      get stdout() {
        record('between version and auth');
        return 'codex fixture';
      },
      stderr: '',
    };
  });
  seam.spawn.mockImplementationOnce(async () => {
    record('auth in flight');
    return { exitCode: 1, stdout: '', stderr: 'synthetic stop' };
  });
  const pending = probeCliPath(db, cliAdapterRegistry.get('codex'), row);
  await entered;
  record('version barrier');
  resume();
  await pending;
  record('settled');
  expect(trace).toEqual([
    ['before spawn', 1],
    ['version in flight', 2],
    ['version barrier', 2],
    ['between version and auth', 1],
    ['auth in flight', 2],
    ['settled', 0],
  ]);
});

it('marks plain provider headers private in Test', async () => {
  const value = randomBytes(12).toString('hex');
  const row = { ...provider('subscription'), envVars: { ANTHROPIC_CUSTOM_HEADERS: value } };
  seam.spawn.mockResolvedValueOnce({ exitCode: 0, stdout: 'codex fixture', stderr: '' });
  await probeCliPath(db, cliAdapterRegistry.get('codex'), row);
  const spec = seam.spawn.mock.calls.at(-1)![0] as {
    env: Record<string, string>;
    privateEnvNames: string[];
  };
  expect(spec.env.ANTHROPIC_CUSTOM_HEADERS === value).toBe(true);
  expect(spec.privateEnvNames).toContain('ANTHROPIC_CUSTOM_HEADERS');
});

it('marks plain provider headers private in the Test version probe', async () => {
  const value = randomBytes(12).toString('hex');
  const row = { ...provider('subscription'), envVars: { ANTHROPIC_CUSTOM_HEADERS: value } };
  await probeCliPath(db, cliAdapterRegistry.get('codex'), row);
  const spec = seam.spawn.mock.calls[0]![0] as {
    env: Record<string, string>;
    privateEnvNames: string[];
  };
  expect(spec.env.ANTHROPIC_CUSTOM_HEADERS === value).toBe(true);
  expect(spec.privateEnvNames).toContain('ANTHROPIC_CUSTOM_HEADERS');
});
