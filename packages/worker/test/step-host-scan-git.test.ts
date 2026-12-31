import { randomUUID } from 'node:crypto';
import { expect, it, vi, beforeEach } from 'vitest';
import { logger } from '@haive/shared';
import { TaskCancelledError, type StepContext } from '@haive/shared/step';
import { createStepHostServices } from '../src/step-engine/step-host-services.js';
import * as reads from '../src/repo/scan-git-ancestry.js';
import { withScanGitWorkspace, ScanGitRefusalError } from '../src/repo/scan-git-workspace.js';

vi.mock('../src/repo/scan-git-workspace.js', async (original) => {
  const actual = await original<typeof import('../src/repo/scan-git-workspace.js')>();
  return { ...actual, withScanGitWorkspace: vi.fn(async (_options, use) => use({ run: vi.fn() })) };
});
vi.mock('../src/repo/scan-git-ancestry.js', () => ({
  listSourceRefs: vi.fn(async () => []),
  resolveSourceTip: vi.fn(async (_w, _source, name) => ({
    kind: 'branch',
    name,
    oid: 'a'.repeat(40),
  })),
  isAncestor: vi.fn(async (_w, _source, ancestor, descendant) => ({
    ancestor,
    descendant,
    isAncestor: true,
    depth: 1,
  })),
}));
beforeEach(() => vi.clearAllMocks());
function setup() {
  const userId = randomUUID(),
    taskId = randomUUID(),
    repositoryId = randomUUID();
  const task = { userId, repositoryId, currentRound: 0 };
  const repo = {
    userId,
    source: 'clone',
    storagePath: '/stored/repo',
    localPath: null,
    remoteUrl: 'https://example.test/repo',
    credentialsSecretId: randomUUID(),
  };
  const controller = new AbortController();
  const ctx = {
    userId,
    taskId,
    taskStepId: randomUUID(),
    round: 0,
    repoPath: '/forged/path',
    signal: controller.signal,
    throwIfCancelled() {},
    logger,
    db: {
      query: {
        tasks: { findFirst: async () => task },
        taskSteps: { findFirst: async () => ({ taskId, round: 0 }) },
        repositories: { findFirst: async () => repo },
      },
    },
  } as unknown as StepContext;
  return { ctx, task, repo, controller, host: createStepHostServices(ctx) };
}
it('binds all reads to the captured task and stored source, including credentials', async () => {
  const f = setup();
  f.ctx.taskId = randomUUID();
  f.ctx.repoPath = '/another/forged/path';
  expect(await f.host.listSourceRefs()).toEqual({ ok: true, value: [] });
  expect(await f.host.resolveSourceTip('main')).toMatchObject({
    ok: true,
    value: { name: 'main' },
  });
  expect(
    await f.host.isAncestor('a'.repeat(40), 'b'.repeat(40), [{ kind: 'branch', name: 'main' }]),
  ).toMatchObject({ ok: true });
  for (const [options] of vi.mocked(withScanGitWorkspace).mock.calls) {
    expect(options.repositoryRoot).toBe(f.repo.storagePath);
    expect(options.taskId).not.toBe(f.ctx.taskId);
  }
  expect(vi.mocked(reads.resolveSourceTip).mock.calls[0]![1]).toMatchObject({
    source: 'clone',
    remoteUrl: f.repo.remoteUrl,
    credentialsId: f.repo.credentialsSecretId,
    repositoryRoot: f.repo.storagePath,
    owner: { userId: f.repo.userId, db: f.ctx.db },
  });
});
it('refuses another task or repository owner before touching scratch', async () => {
  const f = setup();
  f.task.userId = randomUUID();
  await expect(f.host.listSourceRefs()).rejects.toThrow('ownership');
  const g = setup();
  g.repo.userId = randomUUID();
  await expect(g.host.resolveSourceTip('main')).rejects.toThrow('ownership');
  expect(withScanGitWorkspace).not.toHaveBeenCalled();
});
it('returns a typed safe refusal and preserves task cancellation', async () => {
  const f = setup();
  vi.mocked(reads.listSourceRefs).mockRejectedValueOnce(new ScanGitRefusalError('entry bound'));
  expect(await f.host.listSourceRefs()).toEqual({ ok: false, reason: 'entry bound' });
  vi.mocked(reads.listSourceRefs).mockRejectedValueOnce(new Error('private transport data'));
  expect(await f.host.listSourceRefs()).toEqual({
    ok: false,
    reason: 'Scan git read could not complete',
  });
  f.controller.abort();
  await expect(f.host.listSourceRefs()).rejects.toBeInstanceOf(TaskCancelledError);
});
it('bounds waiting for scratch without abandoning the underlying section', async () => {
  vi.useFakeTimers();
  let release!: () => void;
  vi.mocked(withScanGitWorkspace).mockImplementationOnce(
    async () =>
      new Promise<never>((_, reject) => {
        release = () => reject(new Error('released'));
      }),
  );
  try {
    const f = setup();
    const pending = f.host.listSourceRefs();
    await vi.waitFor(() => expect(withScanGitWorkspace).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await pending).toEqual({ ok: false, reason: 'Scan git read timed out' });
    release();
  } finally {
    vi.useRealTimers();
  }
});
