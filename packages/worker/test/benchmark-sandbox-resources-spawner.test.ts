import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const stubs = vi.hoisted(() => ({
  runInSandbox: vi.fn(),
  watchSupersededRun: vi.fn(),
  protectGemini: vi.fn(),
  protectClaude: vi.fn(),
}));
vi.mock('../src/queues/cli-exec/gemini-project-settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/queues/cli-exec/gemini-project-settings.js')>();
  return {
    ...actual,
    protectGeminiProjectSettings: (
      ...args: Parameters<typeof actual.protectGeminiProjectSettings>
    ) => {
      stubs.protectGemini();
      return actual.protectGeminiProjectSettings(...args);
    },
  };
});
vi.mock('../src/queues/cli-exec/claude-project-settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/queues/cli-exec/claude-project-settings.js')>();
  return {
    ...actual,
    protectClaudeProjectSettings: (
      ...args: Parameters<typeof actual.protectClaudeProjectSettings>
    ) => {
      stubs.protectClaude();
      return actual.protectClaudeProjectSettings(...args);
    },
  };
});
vi.mock('../src/sandbox/sandbox-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/sandbox-runner.js')>()),
  runInSandbox: stubs.runInSandbox,
}));
vi.mock('../src/queues/cli-exec/run-superseded.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/queues/cli-exec/run-superseded.js')>();
  return {
    ...actual,
    watchSupersededRun: (id: string) => {
      stubs.watchSupersededRun(id);
      return actual.watchSupersededRun(id, async () => false);
    },
  };
});
vi.mock('../src/queues/cli-exec/preempt-mark.js', () => ({
  markPreempted: async () => {},
  consumePreemptionMark: async () => false,
}));

import type { CliCommandSpec } from '../src/cli-adapters/types.js';
import { createSandboxSpawner } from '../src/queues/cli-exec/exec-core.js';
import type { OwnedSandboxResources } from '../src/sandbox/owned-resources.js';
import { SANDBOX_WORKDIR } from '../src/sandbox/sandbox-runner.js';

const spec = { command: 'claude', args: ['-p'], env: {} } as unknown as CliCommandSpec;
const ran = {
  exitCode: 0,
  stdout: '',
  stderr: '',
  durationMs: 1,
  timedOut: false,
  resolvedCommand: 'claude',
  wrapperId: null,
};
const install = `bench_${randomBytes(6).toString('hex')}`;
const resources: OwnedSandboxResources = {
  installId: install,
  liveInstallId: 'live_a',
  labels: { 'haive.benchmark.owner': randomBytes(4).toString('hex') },
  wrappers: { volume: `${install}_w`, workerPath: '/tmp/w', sandboxPath: '/haive/wrappers' },
  npmCacheVolume: `${install}_npm_${randomBytes(4).toString('hex')}`,
  networks: {},
  caps: { memoryMb: 512, cpus: 1, pidsLimit: 64 },
  containers: {
    reserve: async (role) => `${install}-${role}-${randomBytes(4).toString('hex')}`,
    created: () => {},
    cleaned: () => {},
  },
  tmpfsBytes: 1024,
  owned: { volumes: [`${install}_w`], networks: [], bindRoots: ['/tmp/w'] },
};
const base: [
  null,
  null,
  null,
  string,
  null,
  string[],
  never[],
  never[],
  string,
  string,
  string[],
  null,
] = [null, null, null, SANDBOX_WORKDIR, null, [], [], [], 'task-1', 'run-1', [], null];

beforeEach(() => {
  stubs.runInSandbox.mockReset();
  stubs.runInSandbox.mockResolvedValue(ran);
  stubs.watchSupersededRun.mockReset();
  stubs.protectGemini.mockReset();
  stubs.protectClaude.mockReset();
});

describe('createSandboxSpawner owned resources', () => {
  it('passes the object, mounts the owned cache and starts no fence or watcher', async () => {
    const spawner = createSandboxSpawner(
      base[0],
      base[1],
      base[2],
      base[3],
      base[4],
      base[5],
      base[6],
      base[7],
      base[8],
      base[9],
      base[10],
      base[11],
      undefined,
      true,
      resources,
    );
    await spawner(spec);
    const [input, options] = stubs.runInSandbox.mock.calls[0]!;
    expect(options.resources).toBe(resources);
    expect(
      options.extraMounts.find((m: { target: string }) => m.target === '/haive-npm-cache-base')
        .source,
    ).toBe(resources.npmCacheVolume);
    expect(input).not.toHaveProperty('createFence');
    expect(input).not.toHaveProperty('beforeRun');
    expect(stubs.watchSupersededRun).not.toHaveBeenCalled();
  });

  it('puts no resources key in the options with 14 arguments and keeps the fence', async () => {
    const spawner = createSandboxSpawner(
      base[0],
      base[1],
      base[2],
      base[3],
      base[4],
      base[5],
      base[6],
      base[7],
      base[8],
      base[9],
      base[10],
      base[11],
      undefined,
      true,
    );
    await spawner(spec);
    const [input, options] = stubs.runInSandbox.mock.calls[0]!;
    expect(options).not.toHaveProperty('resources');
    expect(input).toHaveProperty('createFence');
    expect(input).toHaveProperty('beforeRun');
    expect(stubs.watchSupersededRun).toHaveBeenCalledWith('run-1');
  });

  it('refuses an unowned auth mount before any preparation helper runs', async () => {
    const authMount = {
      source: `${install}x_${randomBytes(4).toString('hex')}`,
      target: '/home/node/.gemini',
    };
    const spawner = createSandboxSpawner(
      base[0],
      base[1],
      base[2],
      base[3],
      base[4],
      base[5],
      base[6],
      [authMount],
      base[8],
      base[9],
      base[10],
      base[11],
      undefined,
      true,
      resources,
    );
    await expect(spawner(spec)).rejects.toMatchObject({ code: 'volume_unowned' });
    expect(stubs.protectGemini).not.toHaveBeenCalled();
    expect(stubs.protectClaude).not.toHaveBeenCalled();
    expect(stubs.runInSandbox).not.toHaveBeenCalled();
  });
});
