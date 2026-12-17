import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configService } from '@haive/shared';

const stubs = vi.hoisted(() => ({ run: vi.fn(), db: null as any }));
vi.mock('../src/db.js', () => ({ getDb: () => stubs.db }));
vi.mock('../src/sandbox/sandbox-runner.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/sandbox-runner.js')>()),
  runInSandbox: stubs.run,
}));
import { GeminiAdapter } from '../src/cli-adapters/gemini.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';
import { defaultDockerRunner } from '../src/sandbox/docker-runner.js';
import type { OwnedSandboxResources } from '../src/sandbox/owned-resources.js';

const storageRoot = await mkdtemp(join(tmpdir(), 'haive-helper-storage-'));
vi.stubEnv('REPO_STORAGE_ROOT', storageRoot);
const { createSandboxSpawner } = await import('../src/queues/cli-exec/exec-core.js');
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(storageRoot, { recursive: true, force: true });
});

const userId = randomUUID();
const repositoryId = randomUUID();
const install = `bench_${randomBytes(4).toString('hex')}`;
const authSource = `${install}_auth_${randomBytes(3).toString('hex')}`;
const image = `local-${randomBytes(4).toString('hex')}`;
const provider = {
  cliArgs: null,
  envVars: null,
  model: 'm',
  authMode: 'api_key',
} as CliProviderRecord;
const settingsJson = '{"advanced":{"ignoreLocalEnv":true}}';
let root: string;
const hooks = {
  reserve: vi.fn(async (role: string) => `${install}-${role}-${randomUUID()}`),
  created: vi.fn(),
  cleaned: vi.fn(),
};
const resources = (): OwnedSandboxResources => ({
  installId: install,
  liveInstallId: 'live_a',
  labels: { 'haive.benchmark.owner': randomBytes(4).toString('hex') },
  wrappers: {
    volume: `${install}_w`,
    workerPath: join(storageRoot, 'w'),
    sandboxPath: '/haive/wrappers',
  },
  npmCacheVolume: `${install}_npm`,
  networks: {},
  caps: { memoryMb: 512, cpus: 1, pidsLimit: 64 },
  tmpfsBytes: 1024,
  owned: {
    volumes: [authSource, `${install}_w`, `${install}_npm`],
    networks: [],
    bindRoots: [storageRoot],
  },
  containers: hooks,
});
const spawn = (withResources: boolean, supervised = true) =>
  createSandboxSpawner(
    image,
    null,
    { source: root, target: '/haive/workdir' },
    '/haive/workdir',
    null,
    [],
    [],
    [{ source: authSource, target: '/home/node/.gemini', kind: 'auth' }],
    'task',
    null,
    [],
    null,
    undefined,
    true,
    ...(withResources ? [resources()] : []),
  )(
    new GeminiAdapter().buildCliInvocation(provider, 'hello', {}),
    supervised ? { supervision: { installId: install } } : {},
  );

let helperRun: { mock: { calls: Parameters<typeof defaultDockerRunner.run>[] } };
beforeEach(async () => {
  root = join(storageRoot, userId, repositoryId);
  await mkdir(root, { recursive: true });
  vi.clearAllMocks();
  vi.spyOn(configService, 'getEncryptionKey').mockResolvedValue(randomBytes(32).toString('hex'));
  vi.spyOn(configService, 'getBoolean').mockImplementation(async (key, fallback) =>
    key === 'config:sandbox:geminiProjectSettingsProtection' ? true : (fallback ?? false),
  );
  stubs.db = {
    query: {
      tasks: { findFirst: async () => ({ userId, repositoryId }) },
      repositories: { findFirst: async () => ({ storagePath: root, rtkEnabled: true }) },
    },
  };
  vi.spyOn(defaultDockerRunner, 'inspect').mockResolvedValue({
    exists: true,
    imageId: `sha256:${'a'.repeat(64)}`,
    environmentNames: [],
  } as never);
  helperRun = vi.spyOn(defaultDockerRunner, 'run').mockResolvedValue({
    exitCode: 0,
    stdout: settingsJson,
    stderr: '',
    durationMs: 1,
    timedOut: false,
  });
  stubs.run.mockResolvedValue({
    exitCode: 0,
    stdout: '',
    stderr: '',
    durationMs: 1,
    timedOut: false,
    resolvedCommand: 'gemini',
    wrapperId: null,
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe('gemini preparation helpers under owned resources', () => {
  it('routes every helper container through the owned runner', async () => {
    await spawn(true);
    const calls = helperRun.mock.calls.map(([opts]) => opts);
    expect(calls.length).toBeGreaterThan(0);
    for (const opts of calls) {
      expect(opts.network).toBe('none');
      expect(opts.pull).toBe('never');
      expect(opts.labels).toMatchObject({ 'haive.benchmark.role': 'helper' });
      expect(opts.supervision?.installId).toBe(install);
      expect(opts.supervision?.containerName).toMatch(new RegExp(`^${install}-helper-`));
      expect(opts.memoryLimitMb).toBe(512);
    }
    expect(hooks.reserve).toHaveBeenCalledTimes(calls.length);
    expect(hooks.reserve).toHaveBeenCalledWith('helper');
  });

  it('keeps the helper calls unchanged without resources', async () => {
    await spawn(false, false);
    const calls = helperRun.mock.calls.map(([opts]) => opts);
    expect(calls.length).toBeGreaterThan(0);
    for (const opts of calls) {
      expect(opts).not.toHaveProperty('supervision');
      expect(opts).not.toHaveProperty('labels');
      expect(opts).not.toHaveProperty('memoryLimitMb');
    }
    expect(hooks.reserve).not.toHaveBeenCalled();
  });

  it('an unsupervised owned run refuses its helper before any docker call', async () => {
    await expect(spawn(true, false)).rejects.toBeDefined();
    expect(helperRun).not.toHaveBeenCalled();
    expect(hooks.reserve).not.toHaveBeenCalled();
  });
});
