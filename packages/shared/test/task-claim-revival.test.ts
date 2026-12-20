import { afterEach, expect, it, vi } from 'vitest';
import type { DbTx } from '@haive/database';
import { withTaskClaimRevival } from '../src/task-claim-revival.js';
import { configService } from '../src/config/config.service.js';

afterEach(() => vi.restoreAllMocks());
it.each(['running', 'waiting_form', 'waiting_cli', 'waiting_pr', 'queued'])(
  'a live %s answer takes no admission, creation, claims or repository locks',
  async (status) => {
    const execute = vi.fn(() => {
      throw new Error('unexpected lock');
    });
    const claimRead = vi.fn(async () => ({ repositoryId: 'repo', claimedAt: '2026-01-01' }));
    const gate = vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
    const tx = {
      query: {
        tasks: {
          findFirst: vi.fn(async () => ({ type: 'workflow', repositoryId: 'repo', status })),
        },
        taskClaims: { findFirst: claimRead },
      },
      execute,
    };
    const work = vi.fn(async () => 'answered');
    expect(await withTaskClaimRevival(tx as unknown as DbTx, 'task', work)).toBe('answered');
    expect(work).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
    expect(claimRead).not.toHaveBeenCalled();
    expect(gate).not.toHaveBeenCalled();
  },
);
