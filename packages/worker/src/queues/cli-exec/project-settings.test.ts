import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { captureProjectTooling, CLAUDE_LOADER_CONTRACT } from '@haive/shared/project-tooling';
vi.stubEnv('HOST_REPO_ROOT', tmpdir());
const { probeProjectSettings } = await import('./project-settings.js');
afterAll(() => vi.unstubAllEnvs());
it('canonicalizes a bind worktree prefix for consent capture and event contexts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tooling-bind-'));
  try {
    const treeRel = '.haive/worktrees/feature',
      tree = join(root, treeRel);
    await mkdir(join(tree, '.claude'), { recursive: true });
    await writeFile(join(tree, '.claude/settings.json'), '{}');
    const ownerId = randomUUID(),
      repositoryId = randomUUID();
    const db = {
      query: {
        tasks: { findFirst: async () => ({ userId: ownerId, repositoryId }) },
        repositories: { findFirst: async () => ({ storagePath: tree, rtkEnabled: false }) },
      },
    };
    const probe = await probeProjectSettings(
      () => db as never,
      'task',
      { source: tree, target: '/haive/workdir' },
      '/haive/workdir',
      ['.claude/settings.json'],
      () => new Error('refused'),
    );
    expect(probe.root).toEqual({ anchor: root, rel: treeRel });
    const inputs = await captureProjectTooling(probe.root.anchor, probe.root.rel, {
      ownerId,
      repositoryId,
      family: 'claude',
      cwdRel: probe.cwdRel,
      loaderContract: CLAUDE_LOADER_CONTRACT,
    });
    expect(inputs[0]!.bytes!.toString()).toBe('{}');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
