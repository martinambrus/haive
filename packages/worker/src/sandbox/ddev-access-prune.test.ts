import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';

const h = vi.hoisted(() => ({ warn: vi.fn(), storagePath: '' }));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  logger: { child: () => ({ warn: h.warn }) },
}));
import { pruneTaskAccessSnapshots } from './ddev-access-prune.js';

const db = {
  query: {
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
