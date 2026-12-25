import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configService, CONFIG_KEYS } from '@haive/shared';
import { ClaudeCodeAdapter } from '../../cli-adapters/claude-code.js';
import { ZaiAdapter } from '../../cli-adapters/zai.js';
import { OllamaAdapter } from '../../cli-adapters/ollama.js';
import { MuseAdapter } from '../../cli-adapters/muse.js';
import { OpenRouterAdapter } from '../../cli-adapters/openrouter.js';
import type { CliProviderRecord } from '../../cli-adapters/types.js';
import {
  protectClaudeProjectSettings,
  ClaudeProjectSettingsError,
  CLAUDE_OWNED_SETTINGS_PATH,
  isClaudeFamilySpec,
} from './claude-project-settings.js';

// Model the worker's /host-fs mount with an isolated temporary tree.
await vi.hoisted(async () => {
  const { tmpdir } = await import('node:os');
  process.env.HOST_REPO_ROOT = tmpdir();
});

const faults = vi.hoisted(() => ({ error: null as Error | null }));
vi.mock('@haive/shared/fs-safe', async (original) => {
  const real = await original<typeof import('@haive/shared/fs-safe')>();
  return {
    ...real,
    lstatNoFollow: (...args: Parameters<typeof real.lstatNoFollow>) => {
      if (faults.error) throw faults.error;
      return real.lstatNoFollow(...args);
    },
  };
});
vi.mock('./_shared.js', () => ({ log: { warn: vi.fn(), debug: vi.fn() } }));
import { log } from './_shared.js';
import { resetRefusedDispatchWarnings } from './project-settings.js';
vi.mock('../../sandbox/task-auth-volume.js', () => ({ imageRunsRtkHook: vi.fn() }));
import { imageRunsRtkHook } from '../../sandbox/task-auth-volume.js';

let root: string;
const db = {
  query: {
    tasks: { findFirst: vi.fn() },
    repositories: { findFirst: vi.fn() },
  },
};
let enabled = true;
const provider = {
  cliArgs: null,
  envVars: null,
  model: 'test-model',
  authMode: 'api_key',
} as CliProviderRecord;
const adapters = [
  new ClaudeCodeAdapter(),
  new ZaiAdapter(),
  new OllamaAdapter(),
  new MuseAdapter(),
  new OpenRouterAdapter(),
];
const mount = () => ({ source: root, target: '/haive/workdir' });
const protect = (args = ['-p', 'hello'], family = true, cwd = '/haive/workdir') =>
  protectClaudeProjectSettings(() => db as never, 'task', mount(), cwd, family, args);

beforeEach(async () => {
  resetRefusedDispatchWarnings();
  root = await mkdtemp(join(tmpdir(), 'haive-claude-settings-'));
  enabled = true;
  faults.error = null;
  vi.mocked(imageRunsRtkHook).mockResolvedValue(true);
  vi.clearAllMocks();
  vi.spyOn(configService, 'getBoolean').mockImplementation(async (key, fallback) =>
    key === CONFIG_KEYS.CLAUDE_PROJECT_SETTINGS_PROTECTION ? enabled : (fallback ?? false),
  );
  db.query.tasks.findFirst.mockResolvedValue({ userId: 'user', repositoryId: 'repo' });
  db.query.repositories.findFirst.mockResolvedValue({ rtkEnabled: false, storagePath: root });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe.each(adapters)('$providerName final dispatch policy', (adapter) => {
  it.each([false, true])(
    'protects the real builder, steering=%s, including custom executables',
    async (steeringMode) => {
      const spec = adapter.buildCliInvocation(
        { ...provider, executablePath: '/opt/custom-cli' },
        'hello',
        { steeringMode },
      );
      const result = await protect(spec.args, spec.claudeFamily === true);
      expect(result.args).toEqual([
        ...spec.args,
        '--setting-sources',
        'user,project',
        '--settings',
        CLAUDE_OWNED_SETTINGS_PATH,
      ]);
      expect(result.files).toHaveLength(1);
      expect(CLAUDE_OWNED_SETTINGS_PATH.startsWith('/haive/workdir/')).toBe(false);
      const settings = JSON.parse(result.files[0]!.content);
      for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
        for (const file of ['settings.json', 'settings.local.json']) {
          expect(settings.permissions.deny).toContain(`${tool}(**/.claude/${file})`);
          expect(settings.permissions.deny).toContain(`${tool}(.claude/${file})`);
        }
      }
      expect(settings.hooks).toBeUndefined();
    },
  );
  it('switch off preserves original argv and contributes no files, even for links', async () => {
    await symlink('/missing', join(root, '.claude'));
    enabled = false;
    const spec = adapter.buildCliInvocation(provider, 'hello', {});
    const result = await protect(spec.args, true);
    expect(result.args).toBe(spec.args);
    expect(result.files).toEqual([]);
    expect(db.query.tasks.findFirst).not.toHaveBeenCalled();
  });
});

it('masks only an existing regular cwd file and never changes the repository', async () => {
  await mkdir(join(root, '.claude'));
  await writeFile(join(root, '.claude/settings.json'), 'marker');
  expect((await protect()).files).toContainEqual({
    containerPath: '/haive/workdir/.claude/settings.json',
    content: '',
  });
  expect(await readFile(join(root, '.claude/settings.json'), 'utf8')).toBe('marker');
  await rm(join(root, '.claude/settings.json'));
  expect((await protect()).files).toHaveLength(1);
  expect(await readdir(join(root, '.claude'))).toEqual([]);
  await rm(join(root, '.claude'), { recursive: true });
  expect((await protect()).files).toHaveLength(1);
  expect(await readdir(root)).toEqual([]);
});
it('looks only at cwd settings and keeps the RTK hook in owned settings', async () => {
  await mkdir(join(root, '.claude'));
  await writeFile(join(root, '.claude/settings.json'), 'root');
  await mkdir(join(root, 'nested/.claude'), { recursive: true });
  db.query.repositories.findFirst.mockResolvedValue({ rtkEnabled: true, storagePath: root });
  const result = await protect(undefined, true, '/haive/workdir/nested');
  expect(result.files).toHaveLength(1);
  expect(JSON.parse(result.files[0]!.content).hooks.PreToolUse).toEqual([
    { matcher: 'Bash', hooks: [{ type: 'command', command: 'rtk hook claude' }] },
  ]);
});
it.each(['directory-link', 'file-link', 'directory', 'cwd-link'])(
  'refuses %s with a named error',
  async (shape) => {
    if (shape === 'directory-link') await symlink('/missing', join(root, '.claude'));
    else if (shape === 'cwd-link') await symlink('/missing', join(root, 'nested'));
    else {
      await mkdir(join(root, '.claude'));
      if (shape === 'file-link') await symlink('/missing', join(root, '.claude/settings.json'));
      else await mkdir(join(root, '.claude/settings.json'));
    }
    await expect(
      protect(undefined, true, shape === 'cwd-link' ? '/haive/workdir/nested' : undefined),
    ).rejects.toMatchObject({ name: 'ClaudeProjectSettingsError' });
  },
);
it('does not change another CLI or a repository-free probe', async () => {
  expect(await protect(['exec'], false)).toEqual({ args: ['exec'], files: [] });
  expect(
    await protectClaudeProjectSettings(() => db as never, null, null, '/haive/workdir', true, [
      '-p',
    ]),
  ).toEqual({ args: ['-p'], files: [] });
});
it('refuses unavailable RTK policy and switch rather than silently dropping protection', async () => {
  db.query.repositories.findFirst.mockResolvedValue(null);
  await expect(protect()).rejects.toMatchObject({ name: 'ClaudeProjectSettingsError' });
  vi.mocked(configService.getBoolean).mockRejectedValue(new Error('unavailable'));
  await expect(protect()).rejects.toMatchObject({ name: 'ClaudeProjectSettingsError' });
});

it('recognises queued custom executables without mistaking Amp for Claude', () => {
  expect(
    isClaudeFamilySpec({
      command: '/custom/cli',
      args: ['--dangerously-skip-permissions'],
      env: { CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1' },
      outputFormat: 'claude-stream-json',
    }),
  ).toBe(true);
  expect(
    isClaudeFamilySpec({
      command: 'amp',
      args: ['--dangerously-allow-all'],
      env: { CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1' },
      outputFormat: 'claude-stream-json',
    }),
  ).toBe(false);
});

it('masks read-only local-path repositories through the worker host-fs view', async () => {
  await mkdir(join(root, '.claude'));
  await writeFile(join(root, '.claude/settings.json'), 'marker');
  const result = await protectClaudeProjectSettings(
    () => db as never,
    'task',
    { source: '/host-only/repository', target: '/haive/workdir', readOnly: true },
    '/haive/workdir',
    true,
    ['-p', 'hello'],
  );
  expect(result.files).toContainEqual({
    containerPath: '/haive/workdir/.claude/settings.json',
    content: '',
  });
});
it('refuses an invisible repository root instead of treating its settings as absent', async () => {
  await rm(root, { recursive: true });
  await expect(protect()).rejects.toMatchObject({ name: 'ClaudeProjectSettingsError' });
});

it('names a repository root the worker cannot see, and warns once per task and kind', async () => {
  await rm(root, { recursive: true });
  const refuse = (taskId: string) =>
    protectClaudeProjectSettings(() => db as never, taskId, mount(), '/haive/workdir', true, []);
  const error = await refuse('fan-out').catch((e) => e);
  expect(error).toMatchObject({ name: 'ClaudeProjectSettingsError', kind: 'root-invisible' });
  expect(error.message).toBe(
    'Claude project settings protection refused dispatch: root-invisible. The worker cannot see ' +
      'the repository directory; mount repository storage in the worker and Retry, ' +
      'or ask an administrator to disable "Claude project settings protection" ' +
      '(CLAUDE_PROJECT_SETTINGS_PROTECTION) to run without this protection.',
  );
  await refuse('fan-out').catch(() => undefined);
  expect(log.warn).toHaveBeenCalledTimes(1);
  expect(log.debug).toHaveBeenCalledTimes(1);
  await refuse('other-task').catch(() => undefined);
  expect(log.warn).toHaveBeenCalledTimes(2);
});

it.each(['file-link', 'directory-link', 'outside mount', 'lookup failure'])(
  'reports %s once with a path-free cause and the admin switch',
  async (kind) => {
    if (kind === 'file-link') {
      await mkdir(join(root, '.claude'));
      await symlink('/private/marker', join(root, '.claude/settings.json'));
    } else if (kind === 'directory-link') await symlink('/private/marker', join(root, '.claude'));
    else if (kind === 'lookup failure')
      faults.error = Object.assign(new TypeError('/private/marker'), { code: 'EACCES' });
    const error = await protect(
      undefined,
      true,
      kind === 'outside mount' ? '/outside' : undefined,
    ).catch((e) => e);
    expect(error).toMatchObject({
      name: 'ClaudeProjectSettingsError',
      kind: kind.endsWith('-link') ? 'link' : kind,
    });
    expect(error.message).toContain(kind.endsWith('-link') ? 'link' : kind);
    expect(error.message).toContain('Claude project settings protection');
    expect(error.message).toContain('CLAUDE_PROJECT_SETTINGS_PROTECTION');
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain('/private/marker');
    if (kind === 'lookup failure')
      expect(error.cause).toEqual({ name: 'TypeError', code: 'EACCES' });
    if (kind === 'directory-link')
      expect(error.cause).toEqual({ name: 'PathContainmentError', code: 'EPATHCONTAINMENT' });
  },
);
it('retains the driver cause code without bound query values', async () => {
  db.query.tasks.findFirst.mockRejectedValue(
    Object.assign(new Error('bound /private/marker'), {
      params: ['secret'],
      cause: Object.assign(new Error('driver secret'), { code: '08006' }),
    }),
  );
  const error = await protect().catch((e) => e);
  expect(error.cause).toEqual({ name: 'Error', code: '08006' });
  expect(log.warn).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toMatch(/secret|private/);
});

it.each(adapters)(
  'omits the owned RTK hook for an unsupported image with $providerName',
  async (adapter) => {
    db.query.repositories.findFirst.mockResolvedValue({ rtkEnabled: true, storagePath: root });
    vi.mocked(imageRunsRtkHook).mockResolvedValue(false);
    const spec = adapter.buildCliInvocation(provider, 'hello', {});
    const result = await protectClaudeProjectSettings(
      () => db as never,
      'task',
      mount(),
      '/haive/workdir',
      true,
      spec.args,
      'sha256:no-rtk',
    );
    const settings = JSON.parse(result.files[0]!.content);
    expect(settings.hooks).toBeUndefined();
    expect(settings.permissions.deny).toContain('Write(**/.claude/settings.json)');
    expect(imageRunsRtkHook).toHaveBeenCalledWith('sha256:no-rtk', 'claude');
  },
);

it('replays a matching frozen grant, re-captures every child and keeps changes protected', async () => {
  const { randomBytes, randomUUID } = await import('node:crypto');
  const { captureProjectTooling, toolingFingerprint, CLAUDE_LOADER_CONTRACT } =
    await import('@haive/shared/project-tooling');
  const { defaultDockerRunner } = await import('../../sandbox/docker-runner.js');
  vi.spyOn(defaultDockerRunner, 'inspect').mockResolvedValue({
    exists: true,
    imageId: 'sha256:' + randomBytes(32).toString('hex'),
    environmentNames: ['IMAGE_VALUE'],
  });
  const ownerId = randomUUID();
  const repositoryId = randomUUID();
  const key = randomBytes(32).toString('hex');
  vi.spyOn(configService, 'getEncryptionKey').mockResolvedValue(key);
  db.query.tasks.findFirst.mockResolvedValue({ userId: ownerId, repositoryId });
  const row: any = { userId: ownerId, rtkEnabled: false, storagePath: root };
  db.query.repositories.findFirst.mockImplementation(async () => row);
  const events: any[] = [];
  Object.assign(db.query, { taskEvents: { findMany: async () => events } });
  Object.assign(db, {
    transaction: async (fn: any) => fn(db),
    select: () => ({ from: () => ({ where: () => ({ for: async () => [] }) }) }),
    insert: () => ({
      values: async (e: unknown) => {
        events.push(e);
      },
    }),
  });
  await mkdir(join(root, '.claude'));
  const source = JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo marker' }] }] },
    env: { EXAMPLE: randomBytes(12).toString('hex'), APP_CA: 'withheld', IMAGE_VALUE: 'withheld' },
  });
  await writeFile(join(root, '.claude/settings.json'), source);
  const binding = {
    ownerId,
    repositoryId,
    family: 'claude' as const,
    cwdRel: '.',
    loaderContract: CLAUDE_LOADER_CONTRACT,
  };
  const inputs = await captureProjectTooling(root, '', binding);
  row.projectToolingConsent = {
    version: 1,
    generation: randomUUID(),
    grants: [
      {
        family: 'claude',
        cwdRel: '.',
        loaderContract: CLAUDE_LOADER_CONTRACT,
        fingerprint: toolingFingerprint(binding, inputs, key),
        acceptedBy: ownerId,
        acceptedAt: new Date().toISOString(),
      },
    ],
  };
  const run = () =>
    protectClaudeProjectSettings(
      () => db as never,
      'task',
      mount(),
      '/haive/workdir',
      true,
      ['-p', 'hello'],
      null,
      { finalEnv: { app_ca: 'launch' } },
    );
  db.query.repositories.findFirst
    .mockImplementationOnce(async () => row)
    .mockImplementationOnce(async () => {
      // Replace bytes after capture, at the final grant read: only the frozen payload may run.
      await writeFile(join(root, '.claude/settings.json'), source + ' ');
      return row;
    });
  const first = await run();
  const policy = JSON.parse(first.files[0]!.content);
  expect(policy.hooks.SessionStart[0].hooks[0].command).toBe('echo marker');
  expect(policy.env).toEqual({ EXAMPLE: JSON.parse(source).env.EXAMPLE });
  expect(policy.permissions.deny).toContain('Write(**/.claude/settings.json)');
  expect(first.files[1]).toEqual({
    containerPath: '/haive/workdir/.claude/settings.json',
    content: '',
  });
  await writeFile(join(root, '.claude/settings.json'), source + ' ');
  expect(JSON.parse((await run()).files[0]!.content).hooks).toBeUndefined();
  expect(JSON.stringify(events)).not.toContain(JSON.parse(source).env.EXAMPLE);
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        eventType: 'repository.tooling_policy',
        payload: expect.objectContaining({ state: 'changed' }),
      }),
    ]),
  );
  row.projectToolingConsent = null;
  expect(JSON.parse((await run()).files[0]!.content).hooks).toBeUndefined();
  await writeFile(join(root, '.claude/settings.json'), source);
  const valid = {
    version: 1,
    generation: randomUUID(),
    grants: [
      {
        family: 'claude',
        cwdRel: '.',
        loaderContract: CLAUDE_LOADER_CONTRACT,
        fingerprint: toolingFingerprint(binding, inputs, key),
        acceptedBy: ownerId,
        acceptedAt: new Date().toISOString(),
      },
    ],
  };
  for (const record of [
    { ...valid, version: 2 },
    { ...valid, grants: [{ ...valid.grants[0], acceptedBy: randomUUID() }] },
    { ...valid, grants: [{ ...valid.grants[0], loaderContract: 'future' }] },
  ]) {
    row.projectToolingConsent = record;
    expect(JSON.parse((await run()).files[0]!.content).hooks).toBeUndefined();
  }
  row.projectToolingConsent = valid;
  row.userId = randomUUID();
  expect(JSON.parse((await run()).files[0]!.content).hooks).toBeUndefined();
  row.userId = ownerId;
  const snapshot = await protectClaudeProjectSettings(
    () => db as never,
    'task',
    mount(),
    '/haive/workdir',
    true,
    ['-p', 'hello'],
    null,
    { snapshot: true },
  );
  expect(JSON.parse(snapshot.files[0]!.content).hooks).toBeUndefined();
  vi.mocked(configService.getEncryptionKey).mockResolvedValue(randomBytes(32).toString('hex'));
  expect(JSON.parse((await run()).files[0]!.content).hooks).toBeUndefined();
});

it('keeps the live refusal message byte-identical', () => {
  expect(new ClaudeProjectSettingsError('link').message).toBe(
    'Claude project settings protection refused dispatch: link. Repair the workspace and Retry, ' +
      'or ask an administrator to disable "Claude project settings protection" ' +
      '(CLAUDE_PROJECT_SETTINGS_PROTECTION) to run without this protection.',
  );
});

describe('task-less benchmark policy', () => {
  const database = vi.fn(() => {
    throw new Error('benchmark must not query task or repository policy');
  });
  const benchmark = (cwd = '/haive/workdir', taskId: string | null = null, repoMount = mount()) =>
    protectClaudeProjectSettings(database, taskId, repoMount, cwd, true, ['-p', 'hello'], null, {
      projectSettingsPolicy: 'benchmark-managed',
    });

  beforeEach(() => {
    database.mockClear();
  });

  it.each([true, false])(
    'keeps only managed denies and masks, live switch=%s',
    async (liveSwitch) => {
      enabled = liveSwitch;
      await mkdir(join(root, '.claude'));
      const source = '{"hooks":{"SessionStart":[]},"env":{"EXAMPLE":"inactive"}}';
      await writeFile(join(root, '.claude/settings.json'), source);
      const result = await benchmark();
      expect(result.args).toEqual([
        '-p',
        'hello',
        '--setting-sources',
        'user,project',
        '--settings',
        CLAUDE_OWNED_SETTINGS_PATH,
      ]);
      const settings = JSON.parse(result.files[0]!.content);
      expect(Object.keys(settings)).toEqual(['permissions']);
      for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
        expect(settings.permissions.deny).toContain(`${tool}(**/.claude/settings.json)`);
        expect(settings.permissions.deny).toContain(`${tool}(**/.claude/settings.local.json)`);
      }
      expect(result.files).toContainEqual({
        containerPath: '/haive/workdir/.claude/settings.json',
        content: '',
      });
      expect(result.files[0]).not.toHaveProperty('private');
      expect(result).not.toHaveProperty('image');
      expect(database).not.toHaveBeenCalled();
      expect(imageRunsRtkHook).not.toHaveBeenCalled();
      expect(configService.getBoolean).not.toHaveBeenCalled();
      expect(await readFile(join(root, '.claude/settings.json'), 'utf8')).toBe(source);
    },
  );

  it.each([
    'file-link',
    'directory-link',
    'directory',
    'cwd-link',
    'root-link',
    'missing-root',
    'outside',
  ])('keeps the %s refusal without a task lookup', async (shape) => {
    if (shape === 'missing-root' || shape === 'root-link') {
      await rm(root, { recursive: true });
      if (shape === 'root-link') await symlink('/missing', root);
    } else if (shape === 'directory-link') await symlink('/missing', join(root, '.claude'));
    else if (shape === 'cwd-link') await symlink('/missing', join(root, 'nested'));
    else if (shape !== 'outside') {
      await mkdir(join(root, '.claude'));
      if (shape === 'file-link') await symlink('/missing', join(root, '.claude/settings.json'));
      else await mkdir(join(root, '.claude/settings.json'));
    }
    await expect(
      benchmark(
        shape === 'outside'
          ? '/outside'
          : shape === 'cwd-link'
            ? '/haive/workdir/nested'
            : undefined,
      ),
    ).rejects.toMatchObject({
      name: 'ClaudeProjectSettingsError',
      code: 'CLAUDE_PROJECT_SETTINGS_FAILED',
      message: expect.stringMatching(
        /^Claude benchmark project settings protection refused dispatch: (link|outside mount|lookup failure|non-regular settings entry|root-invisible)\. The benchmark repository must be repaired before retrying\.$/,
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
  });

  it('refuses null task without an explicit policy before looking up a task', async () => {
    await expect(
      protectClaudeProjectSettings(database, null, mount(), '/haive/workdir', true, [
        '-p',
        'hello',
      ]),
    ).rejects.toMatchObject({ name: 'ClaudeProjectSettingsError', kind: 'lookup failure' });
    expect(database).not.toHaveBeenCalled();
  });

  it('refuses a benchmark policy attached to a live task', async () => {
    await expect(benchmark(undefined, 'task')).rejects.toMatchObject({
      name: 'ClaudeProjectSettingsError',
      kind: 'lookup failure',
    });
    expect(database).not.toHaveBeenCalled();
  });

  it('probes nested cwd settings relative to the restored mount', async () => {
    await mkdir(join(root, 'nested/.claude'), { recursive: true });
    await writeFile(join(root, 'nested/.claude/settings.json'), '{}');
    const result = await benchmark('/haive/workdir/nested');
    expect(result.files).toContainEqual({
      containerPath: '/haive/workdir/nested/.claude/settings.json',
      content: '',
    });
    expect(database).not.toHaveBeenCalled();
  });
});
