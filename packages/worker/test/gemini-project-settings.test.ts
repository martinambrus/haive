import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configService } from '@haive/shared';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { GeminiAdapter } from '../src/cli-adapters/gemini.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';

const stubs = vi.hoisted(() => ({
  run: vi.fn(),
  prepare: vi.fn(),
  db: null as unknown,
  rtk: vi.fn(),
}));
vi.mock('../src/db.js', () => ({ getDb: () => stubs.db }));
vi.mock('../src/sandbox/sandbox-runner.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/sandbox-runner.js')>()),
  runInSandbox: stubs.run,
}));
vi.mock('../src/sandbox/task-auth-volume.js', () => ({ imageRunsRtkHook: stubs.rtk }));
import { defaultDockerRunner } from '../src/sandbox/docker-runner.js';
import { NPM_CACHE_ENV, NPM_CACHE_SEED_PRELUDE, npmCacheMount } from '../src/sandbox/npm-cache.js';
// Isolate the worker-visible fixture tree without changing the host-repository boundary.
const storageRoot = await mkdtemp(join(tmpdir(), 'haive-gemini-storage-'));
vi.stubEnv('REPO_STORAGE_ROOT', storageRoot);
const { createSandboxSpawner } = await import('../src/queues/cli-exec/exec-core.js');
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(storageRoot, { recursive: true, force: true });
});
import { log } from '../src/queues/cli-exec/_shared.js';

let root: string;
let enabled: boolean;
let rtkEnabled: boolean;
let authSource: string;
const provider = {
  cliArgs: null,
  envVars: null,
  model: 'test-model',
  authMode: 'api_key',
} as CliProviderRecord;
const spec = () => new GeminiAdapter().buildCliInvocation(provider, 'hello', {});
const taskId = randomUUID();
const spawn = (cwd = '/haive/workdir', input = spec(), invocationId: string | null = null) =>
  createSandboxSpawner(
    null,
    null,
    { source: root, target: '/haive/workdir' },
    cwd,
    null,
    [],
    [],
    [{ source: authSource, target: '/home/node/.gemini', kind: 'auth' }],
    taskId,
    invocationId,
  )(input);
const policyPath = '/haive/gemini-policy/settings.json';

beforeEach(async () => {
  vi.spyOn(configService, 'getEncryptionKey').mockResolvedValue(
    (await import('node:crypto')).randomBytes(32).toString('hex'),
  );
  root = join(storageRoot, 'u/r');
  await mkdir(root, { recursive: true });
  enabled = true;
  rtkEnabled = false;
  authSource = 'test-auth';
  vi.clearAllMocks();
  vi.spyOn(configService, 'getBoolean').mockImplementation(async (key, fallback) =>
    key === 'config:sandbox:geminiProjectSettingsProtection' ? enabled : (fallback ?? false),
  );
  stubs.db = {
    query: {
      tasks: { findFirst: async () => ({ userId: 'u', repositoryId: 'r' }) },
      repositories: { findFirst: async () => ({ storagePath: root, rtkEnabled }) },
    },
  };
  stubs.rtk.mockResolvedValue(true);
  vi.spyOn(defaultDockerRunner, 'run').mockImplementation(stubs.prepare);
  stubs.prepare.mockResolvedValue({
    exitCode: 0,
    stdout: '{"advanced":{"ignoreLocalEnv":true},"imageSetting":"kept"}',
    stderr: '',
  });
  stubs.run.mockResolvedValue({
    exitCode: 0,
    stdout: '',
    stderr: '',
    durationMs: 1,
    timedOut: false,
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

it('masks both existing regular inputs at the real spawn, preserving argv and owned system settings', async () => {
  await mkdir(join(root, '.gemini'));
  for (const file of ['settings.json', '.env'])
    await writeFile(join(root, '.gemini', file), 'project');
  const original = spec();
  await spawn(undefined, original);
  const [sent] = stubs.run.mock.calls[0]!;
  expect(sent.args).toEqual(original.args);
  expect(sent.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBe(policyPath);
  expect(sent.extraFiles).toEqual(
    expect.arrayContaining([
      { containerPath: '/haive/workdir/.gemini/settings.json', content: '{}\n' },
      { containerPath: '/haive/workdir/.gemini/.env', content: '' },
      { containerPath: policyPath, content: expect.any(String), rootOwned: true },
    ]),
  );
  expect(
    JSON.parse(
      sent.extraFiles.find((f: { containerPath: string }) => f.containerPath === policyPath)
        .content,
    ),
  ).toMatchObject({ advanced: { ignoreLocalEnv: true }, imageSetting: 'kept' });
});
it('binds nothing over absent inputs and creates no repository stubs', async () => {
  await spawn();
  const [sent] = stubs.run.mock.calls[0]!;
  expect(sent.extraFiles).toHaveLength(1);
  expect(sent.extraFiles[0].containerPath).toBe(policyPath);
  expect(await readdir(root)).toEqual([]);
});
it.each([
  'settings-link',
  'env-link',
  'directory-link',
  'directory',
  'cwd-link',
  'invisible-root',
  'outside',
])('refuses %s before the CLI starts', async (shape) => {
  if (shape === 'invisible-root') await rm(root, { recursive: true });
  else if (shape === 'directory-link') await symlink('/missing', join(root, '.gemini'));
  else if (shape === 'cwd-link') await symlink('/missing', join(root, 'nested'));
  else if (shape !== 'outside') {
    await mkdir(join(root, '.gemini'));
    if (shape === 'directory') await mkdir(join(root, '.gemini/settings.json'));
    else
      await symlink(
        '/missing',
        join(root, '.gemini', shape === 'env-link' ? '.env' : 'settings.json'),
      );
  }
  await expect(
    spawn(
      shape === 'outside' ? '/outside' : shape === 'cwd-link' ? '/haive/workdir/nested' : undefined,
    ),
  ).rejects.toMatchObject({ name: 'GeminiProjectSettingsError' });
  expect(stubs.run).not.toHaveBeenCalled();
});
it('masks ancestor dotenv inputs but only cwd settings for a nested dispatch', async () => {
  await mkdir(join(root, '.gemini'));
  await mkdir(join(root, 'nested'));
  await writeFile(join(root, '.gemini/settings.json'), 'project');
  await writeFile(join(root, '.gemini/.env'), 'project');
  await spawn('/haive/workdir/nested');
  expect(stubs.run.mock.calls[0]![0].extraFiles).toHaveLength(2);
  expect(stubs.run.mock.calls[0]![0].extraFiles).toContainEqual({
    containerPath: '/haive/workdir/.gemini/.env',
    content: '',
  });
});
it.each([
  [false, true],
  [true, false],
  [true, true],
])('carries RTK only when repo=%s and image=%s', async (repo, image) => {
  rtkEnabled = repo!;
  stubs.rtk.mockResolvedValue(image);
  await spawn();
  const [options] = stubs.prepare.mock.calls[0]!;
  expect(options.user).toBe('root');
  expect(options.network).toBe('none');
  expect(options.env.HAIVE_GEMINI_RTK).toBe(repo && image ? 'true' : 'false');
  expect(options.mounts).toEqual(
    repo && image ? [{ source: 'test-auth', target: '/home/node/.gemini', kind: 'auth' }] : [],
  );
});
it('switch off reproduces the original spawn byte for byte and avoids every lookup', async () => {
  enabled = false;
  await spawn();
  const before = JSON.stringify(stubs.run.mock.calls[0]);
  await symlink('/missing', join(root, '.gemini'));
  stubs.run.mockClear();
  await spawn();
  expect(JSON.stringify(stubs.run.mock.calls[0])).toBe(before);
  expect(stubs.prepare).not.toHaveBeenCalled();
  const [sent, options] = stubs.run.mock.calls[0]!;
  expect(sent.args).toEqual(spec().args);
  expect(sent.env).toEqual({ ...NPM_CACHE_ENV, ...spec().env });
  expect(sent.prelude).toBe(NPM_CACHE_SEED_PRELUDE);
  expect(sent.extraFiles).toBeUndefined();
  expect(options.extraMounts).toEqual([
    { source: authSource, target: '/home/node/.gemini', kind: 'auth' },
    { source: root, target: '/haive/workdir' },
    npmCacheMount(),
  ]);
  expect(sent.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBeUndefined();
});
it.each(['docker unavailable', 'helper failure', 'invalid policy'])(
  'reports %s as a system policy preparation failure with invocation identity',
  async (failure) => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    if (failure === 'docker unavailable')
      stubs.prepare.mockRejectedValue(
        Object.assign(new Error('private value'), { code: 'ENOENT' }),
      );
    else
      stubs.prepare.mockResolvedValue({
        exitCode: failure === 'helper failure' ? 1 : 0,
        stdout: '{}',
        stderr: 'private value',
      });
    const error = await spawn(undefined, spec(), 'invocation').catch((cause: unknown) => cause);
    expect(error).toMatchObject({
      name: 'GeminiSettingsPreparationError',
      code: 'GEMINI_PROJECT_SETTINGS_FAILED',
      kind: 'system policy preparation failure',
    });
    expect(String(error)).not.toMatch(/lookup failure|Repair the workspace|private value/);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId,
        invocationId: 'invocation',
        kind: 'system policy preparation failure',
      }),
      'Gemini project settings protection refused dispatch',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private value');
    expect(stubs.run).not.toHaveBeenCalled();
  },
);
it('leaves other adapters and repository-free probes unchanged', async () => {
  await spawn(undefined, { command: 'agy', args: ['--print'], env: {} });
  expect(stubs.prepare).not.toHaveBeenCalled();
  expect(stubs.run.mock.calls[0]![0].extraFiles).toBeUndefined();
  await createSandboxSpawner(null)(spec());
  expect(stubs.prepare).not.toHaveBeenCalled();
});

it('protects custom Gemini executables and old queued Gemini output specs', async () => {
  const custom = new GeminiAdapter().buildCliInvocation(
    { ...provider, executablePath: '/opt/custom' },
    'hello',
    {},
  );
  await spawn(undefined, custom);
  expect(stubs.run.mock.calls[0]![0].env.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBe(policyPath);
  delete custom.geminiFamily;
  await spawn(undefined, custom);
  expect(stubs.run.mock.calls[1]![0].env.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBe(policyPath);
});

it.each([
  'claude-code',
  'codex',
  'zai',
  'ollama',
  'muse',
  'openrouter',
  'amp',
  'grok',
  'antigravity',
] as const)('does not alter the real %s adapter spec', async (name) => {
  const { cliAdapterRegistry } = await import('../src/cli-adapters/registry.js');
  const { protectGeminiProjectSettings } =
    await import('../src/queues/cli-exec/gemini-project-settings.js');
  const original = cliAdapterRegistry
    .get(name)
    .buildCliInvocation({ ...provider, name }, 'hello', {});
  const before = JSON.stringify(original);
  const result = await protectGeminiProjectSettings(
    () => stubs.db as never,
    'task',
    { source: root, target: '/haive/workdir' },
    '/haive/workdir',
    original,
    null,
    [],
  );
  expect(result.env).toBe(original.env);
  expect(result.files).toEqual([]);
  expect(JSON.stringify(original)).toBe(before);
  expect(stubs.prepare).not.toHaveBeenCalled();
});

it('present Gemini project inputs record unsupported without adding replay or storing their values', async () => {
  const fake = createFakeDb({ taskEvents: schema.taskEvents });
  const db = stubs.db as typeof fake.db;
  db.query.taskEvents = fake.db.query.taskEvents;
  db.insert = fake.db.insert;
  const value = (await import('node:crypto')).randomBytes(12).toString('hex');
  await mkdir(join(root, '.gemini'));
  await writeFile(join(root, '.gemini/settings.json'), JSON.stringify({ env: { EXAMPLE: value } }));
  await spawn();
  await spawn();
  const events = fake.rows(schema.taskEvents);
  expect(events).toHaveLength(1);
  expect(events[0]!.payload).toMatchObject({
    state: 'unsupported',
    family: 'gemini',
    reason: 'family',
  });
  expect(JSON.stringify(events)).not.toContain(value);
  expect(JSON.stringify(stubs.run.mock.calls[0]![0].env)).not.toContain(value);
});
