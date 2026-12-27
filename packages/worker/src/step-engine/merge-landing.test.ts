import { describe, expect, it, vi } from 'vitest';
import type { MergeResolveState } from '@haive/database';
import { featureLanded } from './merge-landing.js';

vi.mock('./git-merge.js', () => ({
  revParse: async (_repo: string, ref: string) => {
    if (ref === 'refs/heads/main^{commit}' || ref === 'refs/heads/other^{commit}') return 'base';
    if (ref === 'refs/remotes/origin/main^{commit}') return 'incoming';
    if (ref === 'refs/heads/origin/main^{commit}') return 'local';
    return null;
  },
  isCommitAncestor: async (_repo: string, tip: string, head: string) =>
    tip === 'incoming' && head === 'base',
}));

const state = {
  mode: 'same-branch',
  phase: 'resolving',
  baseBranch: 'main',
  baseShaBefore: 'before',
  featureBranch: 'origin/main',
} as MergeResolveState;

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

  it('keeps a local feature named origin/main local in step 12', async () => {
    expect(await featureLanded('repo', state, '12-worktree-cleanup')).toBe(false);
  });

  it('cannot verify a missing tracking ref without a pinned commit', async () => {
    const missing = { ...state, baseBranch: 'other', featureBranch: 'origin/other' };
    expect(await featureLanded('repo', missing, '13-onboarding-push')).toBeNull();
  });
});
