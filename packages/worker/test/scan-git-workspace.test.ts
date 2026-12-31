import { execFileSync } from 'node:child_process';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, afterEach, expect, it, vi } from 'vitest';

vi.mock('../src/sandbox/sandbox-kill.js', () => ({ listCliSandboxesForTask: async () => [] }));
const taskId = '11111111-1111-4111-8111-111111111111';
let template: string;
let root: string;
let oid: string;
let mod: typeof import('../src/repo/scan-git-workspace.js');
let scratch: typeof import('../src/repo/scratch-workspace.js');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    encoding: 'utf8',
  }).trim();
beforeAll(async () => {
  template = await mkdtemp(path.join(tmpdir(), 'scan-template-'));
  git(template, 'init');
  git(template, 'config', 'maintenance.auto', 'false');
  await writeFile(path.join(template, 'file'), 'committed\n');
  git(template, 'add', 'file');
  git(
    template,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.test',
    'commit',
    '-m',
    'fixture',
  );
  oid = git(template, 'rev-parse', 'HEAD');
});
afterAll(async () => {
  await rm(template, { recursive: true, force: true });
});
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'scan-lifecycle-'));
  await cp(template, path.join(root, 'source'), { recursive: true });
  vi.stubEnv('REPO_STORAGE_ROOT', root);
  vi.resetModules();
  mod = await import('../src/repo/scan-git-workspace.js');
  scratch = await import('../src/repo/scratch-workspace.js');
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
const opts = () => ({ userId: 'owner', taskId, repositoryRoot: path.join(root, 'source') });
const store = () => path.join(scratch.taskScratchPath('owner', taskId), 'scan.git');
async function inventory(at: string): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (const name of (await readdir(at)).sort()) {
    const child = path.join(at, name);
    const s = await stat(child);
    rows.push([
      name,
      s.mode,
      s.size,
      s.mtimeMs,
      s.isDirectory() ? await inventory(child) : (await readFile(child)).toString('base64'),
    ]);
  }
  return rows;
}
it('creates and reopens a bare repository with only Haive config and borrowed objects, without source writes', async () => {
  const before = await inventory(path.join(root, 'source'));
  await mod.withScanGitWorkspace(opts(), async (handle) => {
    expect((await handle.run(['rev-parse', '--is-bare-repository'])).stdout.trim()).toBe('true');
    expect((await handle.run(['cat-file', '-t', oid])).stdout.trim()).toBe('commit');
    expect(await readdir(path.join(store(), 'objects'))).toEqual(['info', 'pack']);
    expect(await readFile(path.join(store(), 'objects/info/alternates'), 'utf8')).toBe(
      '/proc/self/fd/4\n',
    );
    expect((await handle.run(['config', '--local', '--list'])).stdout.trim().split('\n')).toEqual([
      'core.repositoryformatversion=0',
      'core.bare=true',
    ]);
    await handle.run(['update-ref', 'refs/heads/retained', oid]);
  });
  await mod.withScanGitWorkspace(opts(), async (handle) => {
    expect((await handle.run(['rev-parse', 'refs/heads/retained'])).stdout.trim()).toBe(oid);
  });
  expect(await inventory(path.join(root, 'source'))).toEqual(before);
});
it('ignores hostile source, system, global and ambient command config, and hooks', async () => {
  const marker = path.join(root, 'executed');
  const hostile = `[core]\n fsmonitor = touch ${marker}\n hooksPath = ${path.join(root, 'hooks')}\n[remote "origin"]\n uploadpack = touch ${marker}\n[uploadpack]\n packObjectsHook = touch ${marker}\n[scan]\n hostile = true\n`;
  await writeFile(path.join(root, 'source/.git/config'), hostile);
  const external = path.join(root, 'hostile-config');
  await writeFile(external, hostile);
  await mkdir(path.join(root, 'hooks'));
  await writeFile(
    path.join(root, 'hooks/reference-transaction'),
    `#!/bin/sh\ntouch '${marker}'\n`,
    { mode: 0o755 },
  );
  vi.stubEnv('GIT_CONFIG_SYSTEM', external);
  vi.stubEnv('GIT_CONFIG_GLOBAL', external);
  vi.stubEnv('GIT_CONFIG_COUNT', '1');
  vi.stubEnv('GIT_CONFIG_KEY_0', 'scan.ambient');
  vi.stubEnv('GIT_CONFIG_VALUE_0', 'bad');
  vi.stubEnv('GIT_DIR', path.join(root, 'source/.git'));
  await mod.withScanGitWorkspace(opts(), async (handle) => {
    expect((await handle.run(['cat-file', '-t', oid])).stdout.trim()).toBe('commit');
    const config = await handle.run(['config', '--list']);
    expect(config.stdout).not.toContain('scan.hostile');
    expect(config.stdout).not.toContain('scan.ambient');
    await handle.run(['update-ref', 'refs/heads/test', oid]);
  });
  await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('refuses a source objects directory link by name', async () => {
  await rm(path.join(root, 'source/.git/objects'), { recursive: true });
  await symlink(path.join(template, '.git/objects'), path.join(root, 'source/.git/objects'));
  await expect(mod.withScanGitWorkspace(opts(), async () => {})).rejects.toThrow('objects');
});
it.each(['alternates', 'http-alternates'])(
  'refuses nested objects/info/%s by name',
  async (name) => {
    await writeFile(path.join(root, 'source/.git/objects/info', name), '/outside\n');
    await expect(mod.withScanGitWorkspace(opts(), async () => {})).rejects.toThrow(
      `objects/info/${name}`,
    );
  },
);
it('serializes use against cleanup, removes with task scratch, and expires the handle', async () => {
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((r) => {
    entered = r;
  });
  const held = new Promise<void>((r) => {
    release = r;
  });
  let saved: Parameters<Parameters<typeof mod.withScanGitWorkspace>[1]>[0] | undefined;
  const use = mod.withScanGitWorkspace(opts(), async (handle) => {
    saved = handle;
    entered();
    await held;
  });
  await ready;
  let looked = false;
  const db = {
    query: {
      tasks: {
        findFirst: async () => ({ userId: 'owner', status: 'completed', orchestrationEpoch: 0 }),
      },
      cliInvocations: {
        findFirst: async () => {
          looked = true;
          return undefined;
        },
      },
    },
  } as never;
  const cleanup = scratch.cleanupTaskScratchWorkspace(db, taskId);
  await Promise.resolve();
  expect(looked).toBe(false);
  release();
  await use;
  expect(await cleanup).toBe(true);
  await expect(stat(store())).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(saved!.run(['rev-parse', '--is-bare-repository'])).rejects.toThrow('closed');
});
it('retains failed task scratch and reaps settled cancelled scratch', async () => {
  await mod.withScanGitWorkspace(opts(), async () => {});
  let status = 'failed';
  const db = {
    query: {
      tasks: { findFirst: async () => ({ userId: 'owner', status, orchestrationEpoch: 0 }) },
      cliInvocations: { findFirst: async () => undefined },
    },
  } as never;
  expect(await scratch.cleanupTaskScratchWorkspace(db, taskId)).toBe(false);
  expect((await stat(store())).isDirectory()).toBe(true);
  status = 'cancelled';
  await scratch.sweepOrphanScratchWorkspaces(db);
  await expect(stat(store())).rejects.toMatchObject({ code: 'ENOENT' });
});
it('refuses invalid owner and task ids before creating anything', async () => {
  for (const bad of [
    { userId: '../escape' },
    { userId: '.' },
    { taskId: '../escape' },
    { taskId: 'bad' },
  ]) {
    await expect(mod.withScanGitWorkspace({ ...opts(), ...bad }, async () => {})).rejects.toThrow(
      'Invalid scratch',
    );
  }
  expect(await readdir(root)).toEqual(['source']);
});

it('refuses a pre-existing store whose permissions expose config to the sandbox', async () => {
  await mod.withScanGitWorkspace(opts(), async () => {});
  await chmod(store(), 0o755);
  await expect(mod.withScanGitWorkspace(opts(), async () => {})).rejects.toThrow('non-private');
});
it('holds scratch until a started unawaited command ends, even when the callback fails', async () => {
  const runner = await import('../src/repo/git-tool.js');
  let finish!: () => void;
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const pending = new Promise<{
    stdout: string;
    stdoutBytes: Buffer;
    stderr: string;
    exitCode: number;
  }>((resolve) => {
    finish = () => resolve({ stdout: '', stdoutBytes: Buffer.alloc(0), stderr: '', exitCode: 0 });
  });
  vi.spyOn(runner, 'runGitTool').mockImplementation(() => {
    started();
    return pending;
  });
  const use = mod.withScanGitWorkspace(opts(), async (handle) => {
    void handle.run(['rev-parse', '--is-bare-repository']);
    await ready;
    throw new Error('callback failed');
  });
  const rejected = expect(use).rejects.toThrow('callback failed');
  await ready;
  let entered = false;
  const next = scratch.withTaskScratchWorkspace('owner', taskId, async () => {
    entered = true;
  });
  await Promise.resolve();
  expect(entered).toBe(false);
  finish();
  await rejected;
  await next;
  expect(entered).toBe(true);
});
