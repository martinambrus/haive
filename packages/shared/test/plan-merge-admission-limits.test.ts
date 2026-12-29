import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ code: 'EMFILE' }));
vi.mock('../src/fs-safe.js', async (original) => ({
  ...(await original<typeof import('../src/fs-safe.js')>()),
  lstatNoFollow: async () => {
    throw Object.assign(new Error('read failed'), { code: h.code });
  },
}));

import { planScratchRefusal } from '../src/plan/merge-admission.js';

describe('plan merge admission when the scratch cannot be read', () => {
  it.each(['EMFILE', 'ENFILE'])('lets %s reach the server error', async (code) => {
    h.code = code;
    await expect(planScratchRefusal({} as never, 'repo', '/repo')).rejects.toMatchObject({ code });
  });

  it('answers any other failure as an unverified worktree', async () => {
    h.code = 'EIO';
    await expect(planScratchRefusal({} as never, 'repo', '/repo')).resolves.toEqual({
      reason: 'plan_merge_unverified',
    });
  });
});
