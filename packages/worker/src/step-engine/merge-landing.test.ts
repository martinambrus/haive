import { describe, expect, it, vi } from 'vitest';
import type { MergeResolveState } from '@haive/database';
import { logger } from '@haive/shared/logger';
import { openMerge } from './git-merge.js';
import { featureLanded, openResolverMerge } from './merge-landing.js';

vi.mock('./git-merge.js', () => ({
  openMerge: vi.fn(async () => ({ kind: 'merged' })),
  revParse: async (_repo: string, ref: string) => {
    if (ref === 'merge^2^{commit}') return 'feature';
    if (ref === 'commit^1^{commit}') return 'parent';
    if (ref === 'refs/heads/broken^{commit}')
      throw Object.assign(new Error('private stderr'), { code: 128 });
    if (ref === 'refs/heads/main^{commit}' || ref === 'refs/heads/other^{commit}') return 'base';
    if (ref === 'refs/remotes/origin/main^{commit}') return 'incoming';
    if (ref === 'refs/heads/origin/main^{commit}') return 'local';
    return null;
  },
  isCommitAncestor: async (_repo: string, tip: string, head: string) =>
    (tip === 'incoming' && head === 'base') ||
    (tip === 'commit' && head === 'HEAD') ||
    (tip === 'feature' && head === 'origin/main^{commit}'),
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
    'origin/main',
    expect.any(Array),
    expect.objectContaining({
      ...env,
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_1: 'advice.graftFileDeprecated',
      GIT_CONFIG_VALUE_1: 'false',
    }),
  );
});

describe('featureLanded after the base moved', () => {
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

  it('logs a failed landing read without exposing Git output', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      expect(await featureLanded('repo', { ...state, baseBranch: 'broken' })).toBeNull();
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Error', code: 128 }),
        expect.stringMatching(/landing/i),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private stderr');
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps a local feature named origin/main local in step 12', async () => {
    expect(await featureLanded('repo', state, '12-worktree-cleanup')).toBe(false);
  });

  it('cannot verify a missing tracking ref without a pinned commit', async () => {
    const missing = { ...state, baseBranch: 'other', featureBranch: 'origin/other' };
    expect(await featureLanded('repo', missing, '13-onboarding-push')).toBeNull();
  });
});
