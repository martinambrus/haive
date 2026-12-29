import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';

const h = vi.hoisted(() => ({ warn: vi.fn(), storagePath: '', kept: vi.fn() }));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { child: () => ({ warn: h.warn }) },
}));
import { pruneTaskAccessSnapshots } from './ddev-access-prune.js';

const db = {
  query: {
    taskSteps: { findFirst: async () => undefined },
    taskEvents: { findFirst: h.kept },
    tasks: {
      findFirst: async () => ({ userId: 'user', repositoryId: 'repo', worktreePath: null }),
    },
    repositories: { findFirst: async () => ({ storagePath: h.storagePath }) },
  },
} as unknown as Database;

let root = '';
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'access-prune-host-'));
  vi.stubEnv('REPO_STORAGE_ROOT', root);
  h.warn.mockClear();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('skips a read-only host repository without a warning', async () => {
  h.storagePath = '/host-fs/projects/app';
  await expect(pruneTaskAccessSnapshots(db, 'task')).resolves.toBe(0);
  expect(h.warn).not.toHaveBeenCalled();
});

it('warns when a repository in the volume has lost its directory', async () => {
  h.storagePath = path.join(root, 'user', 'repo');
  await expect(pruneTaskAccessSnapshots(db, 'task')).resolves.toBe(0);
  expect(h.warn).toHaveBeenCalledOnce();
});

it.each([true, false])(
  'prunes terminal access slots except the newest committed Keep slot (Keep %s)',
  async (kept) => {
    h.storagePath = path.join(root, 'user', 'repo');
    const dir = path.join(h.storagePath, '.ddev/db_snapshots');
    await mkdir(dir, { recursive: true });
    const key = 'task-live-1cd6f159-cf02-4881-8c56-b5baf39e7a1a';
    h.kept.mockResolvedValue(
      kept ? { payload: { outcome: 'keep_live', durabilityKey: key } } : undefined,
    );
    const newest = 'haive-access-' + key + '-0-mysql.gz';
    const unrelated = [
      'haive-access-other-0-mysql.gz',
      'haive-import-task-mysql.gz',
      'superseded-haive-access-task-0-notes.txt',
      'superseded-haive-import-task-mysql_8.gz',
      'superseded-haive-access-other-0-mysql_8.gz',
    ];
    const files = [
      'haive-access-' + key + '-1-mysql.gz',
      newest,
      'haive-access-' + key + '-2-mysql.gz',
      'haive-access-pending-' + key + '-mysql.gz',
      'haive-access-task-live-2cd6f159-cf02-4881-8c56-b5baf39e7a1a-0-mysql.gz',
      'haive-access-task-0-mysql.gz',
      'superseded-haive-access-task-0-mysql_8.bak',
      'superseded-haive-access-task-0-mysql_8.gz',
      'superseded-haive-access-' + key + '-0-mariadb_11.4.zst',
      ...unrelated,
    ];
    for (const [index, name] of files.entries()) {
      const file = path.join(dir, name);
      await writeFile(file, name.endsWith('-2-mysql.gz') ? '' : 'data');
      await utimes(file, index + 1, index + 1);
    }
    expect(await pruneTaskAccessSnapshots(db, 'task')).toBe(kept ? 8 : 9);
    expect((await readdir(dir)).sort()).toEqual((kept ? [...unrelated, newest] : unrelated).sort());
  },
);
