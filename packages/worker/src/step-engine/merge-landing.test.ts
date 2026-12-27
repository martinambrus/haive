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
  it.each(['00a-sync-base', '13-onboarding-push'])(
    '%s checks the tracking ref even when a local branch has the same name',
    async (step) => {
      expect(await featureLanded('repo', state, step)).toBe(true);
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
