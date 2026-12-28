import { describe, expect, it, vi } from 'vitest';
import type { MergeResolveState } from '@haive/database';
import { logger } from '@haive/shared/logger';
import { openMerge } from './git-merge.js';
import {
  detachedCommit,
  featureCoverage,
  featureLanded,
  openResolverMerge,
} from './merge-landing.js';

vi.mock('./git-merge.js', async (original) => ({
  ...(await original<typeof import('./git-merge.js')>()),
  openMerge: vi.fn(async () => ({ kind: 'merged' })),
}));

vi.mock('../repo/git-exec.js', async (original) => ({
  ...(await original<typeof import('../repo/git-exec.js')>()),
  gitRun: async () => ({ code: 128, stdout: '', stderr: 'private stderr' }),
}));

vi.mock('../repo/git-push.js', () => ({
  gitRun: async (_repo: string, args: string[]) => {
    const failure = { code: 128, stdout: '', stderr: 'private stderr' };
    if (args[0] === 'merge-base') {
      const [, , tip, head] = args;
      if (tip === 'broken') return failure;
      const ancestor =
        (tip === 'incoming' && head === 'base') ||
        (tip === 'commit' && head === 'HEAD') ||
        (tip === 'feature' && head === 'refs/heads/origin/main^{commit}');
      return { code: ancestor ? 0 : 1 };
    }
    const ref = args.at(-1)!;
    if (ref === 'refs/heads/broken^{commit}') return failure;
    const refs: Record<string, string> = {
      HEAD: 'base',
      'merge^2^{commit}': 'feature',
      'commit^1^{commit}': 'parent',
      'refs/heads/main^{commit}': 'base',
      'refs/heads/other^{commit}': 'base',
      'refs/remotes/origin/main^{commit}': 'incoming',
      'refs/heads/origin/main^{commit}': 'local',
      'refs/heads/broken': 'broken',
    };
    return { code: refs[ref] ? 0 : 1, stdout: refs[ref] ?? '' };
  },
}));

const state = {
  mode: 'same-branch',
  phase: 'resolving',
  baseBranch: 'main',
  baseShaBefore: 'before',
  featureBranch: 'origin/main',
} as MergeResolveState;

it('appends graft advice to the merge command configuration', async () => {
  const env = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'merge.conflictStyle',
    GIT_CONFIG_VALUE_0: 'diff3',
  };
  await openResolverMerge(
    { ...state, mergeDir: 'repo', priorSquash: { commit: 'commit', merge: 'merge' } },
    env,
    '12-worktree-cleanup',
  );
  expect(openMerge).toHaveBeenCalledWith(
    'repo',
    'refs/heads/origin/main',
    ['-m', 'Merge origin/main'],
    expect.objectContaining({
      ...env,
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_1: 'advice.graftFileDeprecated',
      GIT_CONFIG_VALUE_1: 'false',
    }),
  );
});

describe('featureLanded after the base moved', () => {
  it('qualifies reflog advice for a removed linked checkout', async () => {
    const note = await detachedCommit(
      { ...state, baseBranch: 'HEAD', baseShaBefore: undefined },
      'step',
    );
    expect(note).toMatch(/reflog/i);
    expect(note).toMatch(/removed|still exists/i);
  });

  it('cannot verify a detached retry when the checkout lacks the starting commit', async () => {
    const saved = { ...state, baseBranch: 'HEAD' };
    expect(await featureLanded('repo', saved, '12-worktree-cleanup')).toBeNull();
    expect(
      await featureLanded('repo', { ...saved, baseShaBefore: 'incoming' }, '12-worktree-cleanup'),
    ).toBe(false);
  });

  describe.each(['00a-sync-base', '13-onboarding-push'])('%s', (step) => {
    const fixBaseline = {
      tree: 'tree',
      index: 'index',
      ignored: 'ignored',
      resolving: [],
      head: 'before',
      mergeHead: 'older',
    };

    it('prefers the recorded incoming commit over the fixer baseline', async () => {
      const saved = { ...state, incomingSha: 'incoming', fixBaseline };
      expect(await featureLanded('repo', saved, step)).toBe(true);
    });

    it('checks a legacy fixer pin even when the tracking ref has landed', async () => {
      expect(await featureLanded('repo', { ...state, fixBaseline }, step)).toBe(false);
    });

    it('cannot verify a legacy merge from the current tracking ref alone', async () => {
      expect(await featureLanded('repo', state, step)).toBeNull();
    });
  });

  it.each(['rev-parse', 'merge-base', 'show-ref'])(
    'logs a failed landing read (%s) without exposing Git output',
    async (command) => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        if (command === 'rev-parse')
          expect(
            await featureLanded(
              'repo',
              { ...state, baseBranch: 'broken' },
              '12-worktree-cleanup',
              'step1',
            ),
          ).toBeNull();
        else {
          const branch = command === 'show-ref' ? 'missing' : 'broken';
          expect(await featureCoverage('repo', branch, state, 'step1')).toBe('unknown');
        }
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ name: expect.any(String), code: 128, stepId: 'step1' }),
          expect.stringContaining(command),
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain('private stderr');
      } finally {
        warn.mockRestore();
      }
    },
  );

  it('keeps a local feature named origin/main local in step 12', async () => {
    expect(await featureLanded('repo', state, '12-worktree-cleanup')).toBe(false);
  });

  it('cannot verify a missing tracking ref without a pinned commit', async () => {
    const missing = { ...state, baseBranch: 'other', featureBranch: 'origin/other' };
    expect(await featureLanded('repo', missing, '13-onboarding-push')).toBeNull();
  });
});
