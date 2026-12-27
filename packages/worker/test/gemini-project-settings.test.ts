import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configService } from '@haive/shared';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  captureProjectTooling,
  toolingFingerprint,
  GEMINI_LOADER_CONTRACT,
} from '@haive/shared/project-tooling';
import { GeminiAdapter } from '../src/cli-adapters/gemini.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';

const stubs = vi.hoisted(() => ({
  run: vi.fn(),
  prepare: vi.fn(),
  db: null as any,
  rtk: vi.fn(),
  parseDotenv: vi.fn(),
  denyRootDotenv: false,
}));
vi.mock('@haive/shared/project-tooling', async (original) => {
  const real = await original<typeof import('@haive/shared/project-tooling')>();
  stubs.parseDotenv.mockImplementation(real.projectGeminiSettings);
  return { ...real, projectGeminiSettings: stubs.parseDotenv };
});
vi.mock('@haive/shared/fs-safe', async (original) => {
  const real = await original<typeof import('@haive/shared/fs-safe')>();
  return {
    ...real,
    openFileNoFollow: (...args: Parameters<typeof real.openFileNoFollow>) => {
      if (stubs.denyRootDotenv && args[1] === '.env')
        throw Object.assign(new Error('fixture refusal'), { code: 'EACCES' });
      return real.openFileNoFollow(...args);
    },
  };
});
vi.mock('../src/db.js', () => ({ getDb: () => stubs.db }));
vi.mock('../src/sandbox/sandbox-runner.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/sandbox-runner.js')>()),
  runInSandbox: stubs.run,
}));
vi.mock('../src/sandbox/task-auth-volume.js', () => ({ imageRunsRtkHook: stubs.rtk }));
import { defaultDockerRunner } from '../src/sandbox/docker-runner.js';
import { forgetGeminiSettings } from '../src/sandbox/gemini-settings.js';
import { NPM_CACHE_ENV, NPM_CACHE_SEED_PRELUDE, npmCacheMount } from '../src/sandbox/npm-cache.js';
// Isolate the worker-visible fixture tree without changing the host-repository boundary.
const storageRoot = await mkdtemp(join(tmpdir(), 'haive-gemini-storage-'));
vi.stubEnv('REPO_STORAGE_ROOT', storageRoot);
const { createSandboxSpawner } = await import('../src/queues/cli-exec/exec-core.js');
const { resetRefusedDispatchWarnings } = await import('../src/queues/cli-exec/project-settings.js');
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(storageRoot, { recursive: true, force: true });
});
import { log } from '../src/queues/cli-exec/_shared.js';

const userId = randomUUID(),
  repositoryId = randomUUID();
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
    'task',
    invocationId,
  )(input);
const policyPath = '/haive/gemini-policy/settings.json';

beforeEach(async () => {
  resetRefusedDispatchWarnings();
  vi.spyOn(configService, 'getEncryptionKey').mockResolvedValue(
    (await import('node:crypto')).randomBytes(32).toString('hex'),
  );
  root = join(storageRoot, userId, repositoryId);
  await mkdir(root, { recursive: true });
  enabled = true;
  stubs.denyRootDotenv = false;
  rtkEnabled = false;
  authSource = 'test-auth';
  vi.clearAllMocks();
  vi.spyOn(configService, 'getBoolean').mockImplementation(async (key, fallback) =>
    key === 'config:sandbox:geminiProjectSettingsProtection' ? enabled : (fallback ?? false),
  );
  stubs.db = {
    query: {
      tasks: { findFirst: async () => ({ userId, repositoryId }) },
      repositories: { findFirst: async () => ({ storagePath: root, rtkEnabled }) },
    },
  };
  stubs.rtk.mockResolvedValue(true);
  forgetGeminiSettings?.();
  // No image id: nothing is cached, and no test reaches a Docker daemon.
  vi.spyOn(defaultDockerRunner, 'inspect').mockResolvedValue({ exists: false, imageId: null });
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
it.each([
  { exitCode: 65, reason: 'malformed', kind: 'malformed user settings' },
  { exitCode: 66, reason: 'too large', kind: 'oversized user settings' },
  { exitCode: 67, reason: 'not a regular file', kind: 'non-regular user settings' },
])(
  'T994.47 T994.55 reports $kind at RTK dispatch without exposing helper output',
  async ({ exitCode, reason, kind }) => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    rtkEnabled = true;
    const secret = randomBytes(16).toString('hex');
    stubs.prepare.mockResolvedValue({ exitCode, stdout: '', stderr: secret, timedOut: false });
    const error = await spawn(undefined, spec(), 'invocation').catch((cause: unknown) => cause);
    expect(String(error)).toMatch(/Haive refused RTK preparation.*task's Gemini settings\.json/i);
    expect(String(error)).toContain(reason);
    expect(String(error)).toMatch(/administrator.*repair.*task.*volume/i);
    expect(String(error)).not.toMatch(/Docker|retry/i);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ kind }), expect.any(String));
    expect(JSON.stringify([warn.mock.calls, error, String(error)]).includes(secret)).toBe(false);
    expect(stubs.run).not.toHaveBeenCalled();
  },
);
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
        taskId: 'task',
        invocationId: 'invocation',
        kind: 'system policy preparation failure',
      }),
      'Gemini project settings protection refused dispatch',
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private value');
    expect(stubs.run).not.toHaveBeenCalled();
  },
);
it('warns once per task and kind for a refused Gemini fan-out, system policy included', async () => {
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
  stubs.prepare.mockResolvedValue({ exitCode: 1, stdout: '{}', stderr: '' });
  for (const id of ['first', 'second']) await spawn(undefined, spec(), id).catch(() => undefined);
  expect(warn).toHaveBeenCalledTimes(1);
  await rm(root, { recursive: true });
  const error = await spawn().catch((cause: unknown) => cause);
  expect(error).toMatchObject({ kind: 'root-invisible' });
  expect(String(error)).toContain('mount repository storage in the worker');
  expect(String(error)).not.toContain('Repair the workspace');
  await spawn().catch(() => undefined);
  expect(warn).toHaveBeenCalledTimes(2);
});
it('reports an aborted run as the abort, never as a protection refusal', async () => {
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
  const controller = new AbortController();
  const reason = new Error('stopped');
  stubs.prepare.mockImplementation(async (options: { signal?: AbortSignal }) => {
    expect(options.signal).toBe(controller.signal);
    controller.abort(reason);
    return { exitCode: null, stdout: '', stderr: '' };
  });
  const spawner = createSandboxSpawner(
    null,
    null,
    { source: root, target: '/haive/workdir' },
    '/haive/workdir',
    null,
    [],
    [],
    [],
    'task',
    null,
  );
  await expect(spawner(spec(), { signal: controller.signal })).rejects.toBe(reason);
  expect(warn).not.toHaveBeenCalledWith(
    expect.anything(),
    'Gemini project settings protection refused dispatch',
  );
  expect(stubs.run).not.toHaveBeenCalled();
});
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

it('emits no event when Gemini has no restorable hooks or endpoint', async () => {
  const events: any[] = [];
  stubs.db.query.taskEvents = { findMany: async () => [] };
  stubs.db.insert = () => ({
    values: async (e: any) => {
      events.push(e);
    },
  });
  await mkdir(join(root, '.gemini'));
  await writeFile(join(root, '.gemini/settings.json'), '{"env":{"EXAMPLE":"inactive"}}');
  await spawn();
  expect(events).toHaveLength(0);
});

it('replays current Gemini consent only, keeps masks/system policy, and never mutates the queued spec', async () => {
  const events: any[] = [];
  const endpoint = 'http://localhost:9000/private';
  await mkdir(join(root, '.gemini'));
  const source =
    '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo marker"}]}]},"model":"inactive"}';
  await writeFile(join(root, '.gemini/settings.json'), source);
  await writeFile(join(root, '.gemini/.env'), `GOOGLE_GEMINI_BASE_URL=${endpoint}\nOTHER=inactive`);
  const binding = {
    ownerId: userId,
    repositoryId,
    family: 'gemini' as const,
    cwdRel: '.',
    loaderContract: GEMINI_LOADER_CONTRACT,
  };
  const fingerprint = toolingFingerprint(
    binding,
    await captureProjectTooling(root, '', binding),
    await configService.getEncryptionKey(),
  );
  const record = {
    version: 1,
    generation: randomUUID(),
    grants: [
      {
        family: 'gemini',
        cwdRel: '.',
        loaderContract: GEMINI_LOADER_CONTRACT,
        fingerprint,
        acceptedBy: userId,
        acceptedAt: new Date().toISOString(),
      },
    ],
  };
  let consent: unknown = record;
  stubs.db.query.repositories.findFirst = async () => ({
    userId,
    storagePath: root,
    rtkEnabled: false,
    projectToolingConsent: consent,
  });
  stubs.db.query.taskEvents = { findMany: async () => events.slice().reverse() };
  stubs.db.insert = () => ({
    values: async (e: any) => {
      events.push(e);
    },
  });
  vi.spyOn(defaultDockerRunner, 'inspect').mockResolvedValue({
    exists: true,
    imageId: 'sha256:' + 'a'.repeat(64),
    environmentNames: ['PATH'],
  } as never);
  const original = spec();
  const saved = JSON.stringify(original);
  await spawn(undefined, original);
  const sent = stubs.run.mock.calls.at(-1)![0];
  expect(sent.env.GOOGLE_GEMINI_BASE_URL).toBe(endpoint);
  expect(sent.privateEnvNames).toEqual(['GOOGLE_GEMINI_BASE_URL']);
  expect(sent.env.OTHER).toBeUndefined();
  expect(sent.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBe(policyPath);
  expect(sent.extraFiles).toContainEqual({
    containerPath: '/haive/workdir/.gemini/.env',
    content: '',
  });
  expect(
    JSON.parse(
      sent.extraFiles.find((f: any) => f.containerPath.endsWith('/.gemini/settings.json')).content,
    ),
  ).toEqual({ hooks: JSON.parse(source).hooks });
  expect(
    sent.extraFiles.find((f: any) => f.containerPath.endsWith('/.gemini/settings.json')).private,
  ).toBe(true);
  expect(JSON.stringify(original)).toBe(saved);
  expect(JSON.stringify(events)).not.toContain(endpoint);
  expect(events.at(-1).payload.state).toBe('applied');
  await spawn(undefined, {
    ...original,
    env: { ...original.env, google_gemini_base_url: 'launch' },
  });
  expect(stubs.run.mock.calls.at(-1)![0].env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
  await writeFile(join(root, '.gemini/settings.json'), source + ' ');
  await spawn();
  expect(events.at(-1).payload.state).toBe('changed');
  expect(stubs.run.mock.calls.at(-1)![0].env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
  await writeFile(join(root, '.gemini/settings.json'), source);
  consent = { ...record, generation: randomUUID(), grants: [] };
  await spawn();
  expect(events.at(-1).payload.state).toBe('missing');
});

async function grantCurrentGemini() {
  const binding = {
    ownerId: userId,
    repositoryId,
    family: 'gemini' as const,
    cwdRel: '.',
    loaderContract: GEMINI_LOADER_CONTRACT,
  };
  const fingerprint = toolingFingerprint(
    binding,
    await captureProjectTooling(root, '', binding),
    await configService.getEncryptionKey(),
  );
  stubs.db.query.repositories.findFirst = async () => ({
    userId,
    storagePath: root,
    rtkEnabled: false,
    projectToolingConsent: {
      version: 1,
      generation: randomUUID(),
      grants: [
        {
          family: binding.family,
          cwdRel: binding.cwdRel,
          loaderContract: binding.loaderContract,
          fingerprint,
          acceptedBy: userId,
          acceptedAt: new Date().toISOString(),
        },
      ],
    },
  });
}
it.each(['link', 'malformed', 'directory', 'unreadable', 'bounds'])(
  'an additional root dotenv %s disables an active grant without refusing protected launch',
  async (kind) => {
    await mkdir(join(root, '.gemini'));
    await writeFile(
      join(root, '.gemini/settings.json'),
      '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo marker"}]}]}}',
    );
    await writeFile(join(root, '.env'), 'GOOGLE_GEMINI_BASE_URL=http://localhost:9000/private');
    const events: any[] = [];
    stubs.db.query.taskEvents = { findMany: async () => events.slice(-1) };
    stubs.db.insert = () => ({
      values: async (e: any) => {
        events.push(e);
      },
    });
    vi.spyOn(defaultDockerRunner, 'inspect').mockResolvedValue({
      exists: true,
      imageId: 'sha256:' + 'a'.repeat(64),
      environmentNames: [],
    } as never);
    await grantCurrentGemini();
    await spawn();
    expect(stubs.run.mock.calls.at(-1)![0].env.GOOGLE_GEMINI_BASE_URL).toBe(
      'http://localhost:9000/private',
    );
    expect(events.at(-1).payload.state).toBe('applied');
    await rm(join(root, '.env'));
    await badRootDotenv(kind);
    await spawn();
    const sent = stubs.run.mock.calls.at(-1)![0];
    expect(sent.env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
    expect(
      sent.extraFiles.find((f: any) => f.containerPath.endsWith('/.gemini/settings.json')).content,
    ).toBe('{}\n');
    expect(events.at(-1).payload).toMatchObject({ state: 'unavailable', reason: 'capture' });
  },
);
async function badRootDotenv(kind: string) {
  if (kind === 'link') await symlink('/missing', join(root, '.env'));
  else if (kind === 'directory') await mkdir(join(root, '.env'));
  else if (kind === 'malformed')
    await writeFile(
      join(root, '.env'),
      Buffer.concat([Buffer.from('GOOGLE_GEMINI_BASE_URL='), Buffer.from([0xff])]),
    );
  else if (kind === 'bounds')
    await writeFile(join(root, '.env'), 'GOOGLE_GEMINI_BASE_URL=' + 'x'.repeat(16_385));
  else {
    await writeFile(join(root, '.env'), 'GOOGLE_GEMINI_BASE_URL=unreadable');
    stubs.denyRootDotenv = true;
  }
}
const rootDotenvShapes = [
  ['20 KiB config', Buffer.from('APP_FOO=bar\n'.repeat(1900))],
  ['5 KiB line', Buffer.from('APP_CREDENTIAL=' + 'x'.repeat(5120))],
  ['100 blank lines', Buffer.from('\n'.repeat(100))],
  ['latin-1 byte', Buffer.from([0xe9])],
] as const;
it.each(rootDotenvShapes)(
  'a matching hooks grant ignores keyless root dotenv %s and emits no new event',
  async (_name, bytes) => {
    await mkdir(join(root, '.gemini'));
    const hooks = { SessionStart: [{ hooks: [{ type: 'command', command: 'echo marker' }] }] };
    await writeFile(join(root, '.gemini/settings.json'), JSON.stringify({ hooks }));
    await writeFile(join(root, '.env'), bytes);
    const events: any[] = [];
    stubs.db.query.taskEvents = { findMany: async () => events.slice(-1) };
    stubs.db.insert = () => ({
      values: async (e: any) => {
        events.push(e);
      },
    });
    vi.spyOn(defaultDockerRunner, 'inspect').mockResolvedValue({
      exists: true,
      imageId: 'sha256:' + 'a'.repeat(64),
      environmentNames: [],
    } as never);
    await grantCurrentGemini();
    await spawn();
    expect(events).toHaveLength(1);
    expect(events[0].payload).toMatchObject({ state: 'applied', reason: 'matched' });
    await spawn();
    const sent = stubs.run.mock.calls.at(-1)![0];
    expect(
      JSON.parse(
        sent.extraFiles.find((f: any) => f.containerPath.endsWith('/.gemini/settings.json'))
          .content,
      ),
    ).toEqual({ hooks });
    expect(sent.env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
    expect(stubs.run).toHaveBeenCalledTimes(2);
    expect(events).toHaveLength(1);
  },
);
it.each(rootDotenvShapes)(
  'selected key-bearing root dotenv %s disables only opt-in under a matching hooks grant',
  async (_name, bytes) => {
    await mkdir(join(root, '.gemini'));
    await writeFile(
      join(root, '.gemini/settings.json'),
      '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo marker"}]}]}}',
    );
    await writeFile(
      join(root, '.env'),
      Buffer.concat([Buffer.from('GOOGLE_GEMINI_BASE_URL=x\n#'), bytes]),
    );
    const events: any[] = [];
    stubs.db.query.taskEvents = { findMany: async () => events.slice(-1) };
    stubs.db.insert = () => ({
      values: async (e: any) => {
        events.push(e);
      },
    });
    await grantCurrentGemini();
    await spawn();
    const sent = stubs.run.mock.calls.at(-1)![0];
    expect(sent.env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
    expect(sent.extraFiles).toContainEqual({
      containerPath: '/haive/workdir/.gemini/settings.json',
      content: '{}\n',
    });
    expect(sent.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH).toBe(policyPath);
    expect(events.at(-1).payload).toMatchObject({ state: 'unavailable', reason: 'capture' });
  },
);
it.each(['link', 'malformed', 'directory', 'unreadable', 'bounds'])(
  'an unusable root-only dotenv %s emits no event or warning',
  async (kind) => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const events: any[] = [];
    stubs.db.query.taskEvents = { findMany: async () => [] };
    stubs.db.insert = () => ({
      values: async (e: any) => {
        events.push(e);
      },
    });
    await badRootDotenv(kind);
    await spawn();
    await spawn();
    expect(stubs.run).toHaveBeenCalledTimes(2);
    expect(events).toHaveLength(0);
    expect(warn).not.toHaveBeenCalled();
    expect(stubs.parseDotenv).not.toHaveBeenCalled();
  },
);
it('does not parse hostile root dotenv before a current fingerprint-matching grant', async () => {
  await writeFile(join(root, '.env'), 'GOOGLE_GEMINI_BASE_URL=x\n' + '\n'.repeat(32_768));
  await spawn();
  expect(stubs.run).toHaveBeenCalled();
  expect(stubs.parseDotenv).not.toHaveBeenCalled();
  // Valid endpoint-bearing bytes also must not be parsed without a grant.
  await writeFile(join(root, '.env'), 'GOOGLE_GEMINI_BASE_URL=http://localhost:9000');
  stubs.db.query.taskEvents = { findMany: async () => [] };
  stubs.db.insert = () => ({ values: async () => {} });
  await spawn();
  expect(stubs.parseDotenv).not.toHaveBeenCalled();
});

it.each(['image-env', 'image-unavailable', 'snapshot', 'capture-race'])(
  'keeps Gemini admission safe for %s',
  async (mode) => {
    await mkdir(join(root, '.gemini'));
    const source =
      '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"echo captured"}]}]}}';
    await writeFile(join(root, '.gemini/settings.json'), source);
    await writeFile(
      join(root, '.gemini/.env'),
      'GOOGLE_GEMINI_BASE_URL=http://localhost:9000/private',
    );
    const binding = {
      ownerId: userId,
      repositoryId,
      family: 'gemini' as const,
      cwdRel: '.',
      loaderContract: GEMINI_LOADER_CONTRACT,
    };
    const fingerprint = toolingFingerprint(
      binding,
      await captureProjectTooling(root, '', binding),
      await configService.getEncryptionKey(),
    );
    const record = {
      version: 1,
      generation: randomUUID(),
      grants: [
        {
          family: 'gemini',
          cwdRel: '.',
          loaderContract: GEMINI_LOADER_CONTRACT,
          fingerprint,
          acceptedBy: userId,
          acceptedAt: new Date().toISOString(),
        },
      ],
    };
    stubs.db.query.repositories.findFirst = async () => ({
      userId,
      storagePath: root,
      rtkEnabled: false,
      projectToolingConsent: record,
    });
    stubs.db.query.taskEvents = { findMany: async () => [] };
    const events: any[] = [];
    stubs.db.insert = () => ({
      values: async (e: any) => {
        events.push(e);
      },
    });
    vi.spyOn(defaultDockerRunner, 'inspect').mockImplementation(async () => {
      if (mode === 'image-unavailable') throw new Error('Image inspection unavailable');
      if (mode === 'capture-race')
        await writeFile(join(root, '.gemini/settings.json'), source.replace('captured', 'changed'));
      return {
        exists: true,
        imageId: 'sha256:' + 'b'.repeat(64),
        environmentNames: mode === 'image-env' ? ['google_gemini_base_url'] : [],
      } as never;
    });
    const { protectGeminiProjectSettings } =
      await import('../src/queues/cli-exec/gemini-project-settings.js');
    const policy = await protectGeminiProjectSettings(
      () => stubs.db as never,
      'task',
      { source: root, target: '/haive/workdir' },
      '/haive/workdir',
      spec(),
      null,
      [],
      null,
      { snapshot: mode === 'snapshot' },
    );
    if (mode !== 'capture-race') expect(policy.env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
    const payload = policy.files.find((f) => f.containerPath.endsWith('/.gemini/settings.json'))!;
    expect(payload.content).not.toContain('echo changed');
    expect(payload.content.includes('echo captured')).toBe(
      mode === 'capture-race' || mode === 'image-env',
    );
    if (mode === 'image-unavailable') expect(events[0].payload.state).toBe('unavailable');
    if (mode === 'snapshot')
      expect(events[0].payload).toMatchObject({ state: 'unsupported', reason: 'snapshot' });
  },
);

it('keeps the live Gemini refusal message byte-identical', async () => {
  const { GeminiProjectSettingsError } =
    await import('../src/queues/cli-exec/gemini-project-settings.js');
  expect(new GeminiProjectSettingsError('link').message).toBe(
    'Gemini project settings protection refused dispatch: link. Repair the workspace and Retry, ' +
      'or ask an administrator to disable "Gemini project settings protection" ' +
      '(GEMINI_PROJECT_SETTINGS_PROTECTION) to run without this protection.',
  );
});

it.each([true, false])(
  'benchmark Gemini keeps masks and system policy, live switch=%s',
  async (liveSwitch) => {
    const { protectGeminiProjectSettings } =
      await import('../src/queues/cli-exec/gemini-project-settings.js');
    const database = vi.fn(() => {
      throw new Error('benchmark must not query policy');
    });
    enabled = liveSwitch;
    await mkdir(join(root, '.gemini'));
    await mkdir(join(root, 'nested/.gemini'), { recursive: true });
    await writeFile(join(root, '.gemini/.env'), 'GOOGLE_GEMINI_BASE_URL=https://inactive.example');
    await writeFile(
      join(root, 'nested/.gemini/.env'),
      'GOOGLE_GEMINI_BASE_URL=https://inactive.example',
    );
    await writeFile(join(root, 'nested/.gemini/settings.json'), '{"hooks":{"SessionStart":[]}}');
    const original = spec();
    const result = await protectGeminiProjectSettings(
      database,
      null,
      { source: root, target: '/haive/workdir' },
      '/haive/workdir/nested',
      original,
      null,
      [],
      null,
      { projectSettingsPolicy: 'benchmark-managed' },
    );
    expect(result.env).toEqual({
      ...original.env,
      GEMINI_CLI_SYSTEM_SETTINGS_PATH: policyPath,
    });
    expect(result.files).toEqual(
      expect.arrayContaining([
        { containerPath: policyPath, content: expect.any(String), rootOwned: true },
        { containerPath: '/haive/workdir/nested/.gemini/settings.json', content: '{}\n' },
        { containerPath: '/haive/workdir/nested/.gemini/.env', content: '' },
        { containerPath: '/haive/workdir/.gemini/.env', content: '' },
      ]),
    );
    expect(JSON.parse(result.files[0]!.content).advanced.ignoreLocalEnv).toBe(true);
    expect(stubs.prepare.mock.calls[0]![0].env.HAIVE_GEMINI_RTK).toBe('false');
    expect(result.image).toBeUndefined();
    expect(result.privateEnvNames).toBeUndefined();
    expect(database).not.toHaveBeenCalled();
    expect(stubs.rtk).not.toHaveBeenCalled();
    expect(configService.getBoolean).not.toHaveBeenCalled();
  },
);

it.each([
  'settings-link',
  'env-link',
  'directory-link',
  'directory',
  'cwd-link',
  'root-link',
  'missing-root',
  'outside',
])('benchmark Gemini keeps the %s refusal', async (shape) => {
  const { protectGeminiProjectSettings } =
    await import('../src/queues/cli-exec/gemini-project-settings.js');
  const database = vi.fn(() => {
    throw new Error('benchmark must not query policy');
  });
  if (shape === 'missing-root' || shape === 'root-link') {
    await rm(root, { recursive: true });
    if (shape === 'root-link') await symlink('/missing', root);
  } else if (shape === 'directory-link') await symlink('/missing', join(root, '.gemini'));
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
    protectGeminiProjectSettings(
      database,
      null,
      { source: root, target: '/haive/workdir' },
      shape === 'outside'
        ? '/outside'
        : shape === 'cwd-link'
          ? '/haive/workdir/nested'
          : '/haive/workdir',
      spec(),
      null,
      [],
      null,
      { projectSettingsPolicy: 'benchmark-managed' },
    ),
  ).rejects.toMatchObject({
    name: 'GeminiProjectSettingsError',
    code: 'GEMINI_PROJECT_SETTINGS_FAILED',
    message: expect.stringMatching(
      /^Gemini benchmark project settings protection refused dispatch: (link|outside mount|lookup failure|non-regular settings entry|root-invisible)\. The benchmark repository must be repaired before retrying\.$/,
    ),
    kind:
      shape === 'outside'
        ? 'outside mount'
        : shape === 'missing-root' || shape === 'root-link'
          ? 'root-invisible'
          : shape === 'directory'
            ? 'non-regular settings entry'
            : 'link',
  });
  expect(database).not.toHaveBeenCalled();
  expect(stubs.prepare).not.toHaveBeenCalled();
});

it('Gemini refuses null task without the benchmark policy', async () => {
  const { protectGeminiProjectSettings } =
    await import('../src/queues/cli-exec/gemini-project-settings.js');
  const database = vi.fn(() => {
    throw new Error('must refuse before lookup');
  });
  await expect(
    protectGeminiProjectSettings(
      database,
      null,
      { source: root, target: '/haive/workdir' },
      '/haive/workdir',
      spec(),
      null,
      [],
    ),
  ).rejects.toMatchObject({ name: 'GeminiProjectSettingsError', kind: 'lookup failure' });
  expect(database).not.toHaveBeenCalled();
});

it('Gemini refuses a benchmark policy attached to a live task without a database lookup', async () => {
  const { protectGeminiProjectSettings } =
    await import('../src/queues/cli-exec/gemini-project-settings.js');
  const database = vi.fn(() => {
    throw new Error('benchmark must not query policy');
  });
  await expect(
    protectGeminiProjectSettings(
      database,
      'task',
      { source: root, target: '/haive/workdir' },
      '/haive/workdir',
      spec(),
      null,
      [],
      null,
      { projectSettingsPolicy: 'benchmark-managed' },
    ),
  ).rejects.toMatchObject({ name: 'GeminiProjectSettingsError', kind: 'lookup failure' });
  expect(database).not.toHaveBeenCalled();
  expect(stubs.prepare).not.toHaveBeenCalled();
});
