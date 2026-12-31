import { it, expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { phase8LearningStep } from './11-phase-8-learning.js';

vi.mock('./_knowledge-diff.js', async (original) => {
  const actual = await original<typeof import('./_knowledge-diff.js')>();
  return {
    ...actual,
    buildKnowledgeDiffArtifact: () =>
      actual.buildKnowledgeDiffArtifact('/tmp', async () => ({
        code: 128,
        stdout: '',
        stderr: 'status unavailable',
      })),
  };
});

it('fails learning preparation when KB status is unknown', async () => {
  const worktreePath = await mkdtemp(path.join(tmpdir(), 'knowledge-status-'));
  try {
    await expect(
      phase8LearningStep.prepareForm!(
        { taskId: 't', logger: { warn: vi.fn() } } as never,
        { worktreePath, isBugFix: false, knowledgeDiffArtifactPath: 'preview' } as never,
        { entries: [] },
      ),
    ).rejects.toThrow('git status failed');
  } finally {
    await rm(worktreePath, { recursive: true, force: true });
  }
});

vi.mock('../../../repo/git-workspace.js', () => ({ requireUsableGit: async () => true }));
vi.mock('../onboarding/_helpers.js', async (original) => ({
  ...(await original<typeof import('../onboarding/_helpers.js')>()),
  loadPreviousStepOutput: async () => null,
}));
vi.mock('./_kb-commit.js', async (original) => ({
  ...(await original<typeof import('./_kb-commit.js')>()),
  gitRun: async () => ({ code: 0, stdout: '', stderr: '' }),
}));
it('fails commit detection when the preview status becomes unknown', async () => {
  const { kbCommitStep } = await import('./11b-kb-commit.js');
  await expect(
    kbCommitStep.detect!({
      db: {},
      workspacePath: '/tmp',
      taskId: 't',
      logger: { warn: vi.fn() },
    } as never),
  ).rejects.toThrow('git status failed');
});
