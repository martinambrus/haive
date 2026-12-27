import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, assert, beforeEach, expect, it, vi } from 'vitest';
import { configService } from '@haive/shared';
import { TOOLING_LIMITS } from '@haive/shared/project-tooling';
import { GrokAdapter } from '../../cli-adapters/grok.js';
import { isGrokFamilySpec, protectGrokProjectSettings } from './grok-project-settings.js';

const target = '/haive/workdir';
const database = () =>
  ({
    query: { tasks: { findFirst: async () => ({ userId: 'owner', repositoryId: null }) } },
  }) as never;
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'grok-settings-'));
  vi.spyOn(configService, 'getBoolean').mockImplementation(
    async (_, fallback) => fallback ?? false,
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const run = (cwd = target, limits = {}) =>
  protectGrokProjectSettings(
    database,
    'task',
    { source: root, target },
    cwd,
    true,
    null,
    undefined,
    limits,
  );

it('recognizes custom executables and old Grok specs without treating the shared stream format as Grok', () => {
  const spec = new GrokAdapter().buildCliInvocation(
    { executablePath: '/opt/custom', envVars: {}, cliArgs: [] } as never,
    'hello',
    {},
  );
  expect(spec.grokFamily).toBe(true);
  expect(isGrokFamilySpec(spec)).toBe(true);
  const { grokFamily: _, ...old } = spec;
  expect(isGrokFamilySpec(old)).toBe(true);
  expect(isGrokFamilySpec({ command: '/opt/grok', args: [], env: {} })).toBe(true);
  expect(
    isGrokFamilySpec({
      command: 'claude',
      args: ['-p', 'hello'],
      env: {},
      outputFormat: 'claude-stream-json',
    }),
  ).toBe(false);
});

it('masks only existing sources at the cwd, intermediate directory and mount root', async () => {
  const paths = [
    '.grok/config.toml',
    '.grok/lsp.json',
    '.grok/hooks/start.json',
    '.grok/hooks/second.json',
    '.mcp.json',
    '.cursor/mcp.json',
    '.cursor/hooks.json',
    '.codex/hooks.json',
    '.claude/settings.json',
    '.claude/settings.local.json',
  ];
  const dirs = ['', 'pkg', 'pkg/src'];
  for (const dir of dirs) {
    await mkdir(join(root, dir, '.grok/plugins'), { recursive: true });
    for (const path of [
      ...paths,
      '.grok/hooks/notes.md',
      '.grok/agents/a.md',
      '.grok/skills/a/SKILL.md',
      '.agents/skills/a/SKILL.md',
      'AGENTS.md',
    ]) {
      const file = join(root, dir, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, 'marker');
    }
  }
  const { files, mounts } = await run(join(target, 'pkg/src'));
  expect(files).toHaveLength(paths.length * dirs.length);
  expect(mounts).toHaveLength(dirs.length);
  for (const dir of dirs) {
    for (const path of paths)
      expect(files).toContainEqual({
        containerPath: join(target, dir, path),
        content: path.endsWith('.toml') ? '' : '{}\n',
      });
    expect(mounts).toContainEqual({
      source: '',
      target: join(target, dir, '.grok/plugins'),
      readOnly: true,
      tmpfs: true,
    });
  }
});

it('adds nothing for absent sources and skips lookup for other families, repo-free runs or the disabled switch', async () => {
  const empty = { files: [], mounts: [] };
  expect(await run()).toEqual(empty);
  expect(configService.getBoolean).toHaveBeenCalledWith(
    'config:sandbox:grokProjectSettingsProtection',
    true,
  );
  const unused = vi.fn();
  const mount = { source: root, target };
  expect(await protectGrokProjectSettings(unused, 'task', mount, target, false)).toEqual(empty);
  expect(await protectGrokProjectSettings(unused, 'task', null, target, true)).toEqual(empty);
  vi.mocked(configService.getBoolean).mockResolvedValue(false);
  await writeFile(join(root, '.mcp.json'), 'marker');
  await mkdir(join(root, '.grok/hooks'), { recursive: true });
  await writeFile(join(root, '.grok/hooks/start.json'), '{"hooks":{}}');
  expect(await protectGrokProjectSettings(unused, 'task', mount, target, true)).toEqual(empty);
  expect(unused).not.toHaveBeenCalled();
  expect(
    await protectGrokProjectSettings(unused, null, mount, target, true, null, 'benchmark-managed'),
  ).toMatchObject({
    mounts: [],
    files: [
      { containerPath: join(target, '.mcp.json'), content: '{}\n' },
      { containerPath: join(target, '.grok/hooks/start.json'), content: '{}\n' },
    ],
  });
});

it.each([
  '.grok',
  '.grok/lsp.json',
  '.grok/hooks',
  '.grok/hooks/start.json',
  '.grok/plugins',
  '.mcp.json',
  'pkg',
])('refuses a link at %s before dispatch', async (path) => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await symlink('missing', join(root, path));
  await expect(run(join(target, 'pkg'))).rejects.toMatchObject({
    name: 'GrokProjectSettingsError',
    code: 'GROK_PROJECT_SETTINGS_FAILED',
    kind: 'link',
    message: expect.stringContaining('GROK_PROJECT_SETTINGS_PROTECTION'),
  });
});

it('refuses an invisible root, an outside cwd or a policy failure without exposing their details', async () => {
  await expect(run('/other')).rejects.toMatchObject({ kind: 'outside mount' });
  await rm(root, { recursive: true });
  await expect(run()).rejects.toMatchObject({ kind: 'root-invisible' });
  vi.mocked(configService.getBoolean).mockRejectedValue(
    Object.assign(new Error('private data'), { code: 'EIO' }),
  );
  const error = await run().catch((cause: Error) => cause);
  assert.instanceOf(error, Error);
  expect(error).toMatchObject({
    name: 'GrokProjectSettingsError',
    kind: 'lookup failure',
  });
  expect(error.message).not.toContain('private data');
  expect(error.cause).toStrictEqual({ name: 'Error', code: 'EIO' });
});

it('refuses partial scans, unsafe mount names and non-regular settings', async () => {
  expect(TOOLING_LIMITS).toMatchObject({ cwdDepth: 32, hooks: 256, entries: 512 });
  await mkdir(join(root, '.grok/hooks'), { recursive: true });
  await writeFile(join(root, '.grok/hooks/a.json'), 'marker');
  await writeFile(join(root, '.grok/hooks/b.json'), 'marker');
  for (const limits of [{ entries: 1 }, { hooks: 1 }, { cwdDepth: 1 }]) {
    await expect(run(join(target, 'a/b'), limits)).rejects.toMatchObject({
      name: 'GrokProjectSettingsError',
    });
  }
  await mkdir(join(root, '.mcp.json'));
  await expect(run()).rejects.toMatchObject({ kind: 'non-regular settings entry' });
  await rm(join(root, '.mcp.json'), { recursive: true });
  await writeFile(join(root, '.grok/hooks/bad,name.json'), 'marker');
  await expect(run()).rejects.toMatchObject({ name: 'GrokProjectSettingsError' });
});
