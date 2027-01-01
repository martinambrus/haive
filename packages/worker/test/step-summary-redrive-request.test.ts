import { afterEach, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import { cliAdapterRegistry } from '../src/cli-adapters/registry.js';
import { redriveStepSummaries } from '../src/queues/step-summary-redrive.js';

vi.mock('@haive/shared/stats-server', async (original) => ({
  ...(await original<object>()),
  reconcileTaskBudget: async () => false,
}));
afterEach(() => vi.restoreAllMocks());

it('requires tools off when rebuilding a recovered Muse recap', async () => {
  const row = {
    id: 'run',
    taskId: 'task',
    cliProviderId: 'native',
    summaryForStepId: 'step',
    prompt: 'recap',
    createdAt: new Date(2),
    effort: null,
  };
  const tx = {
    select: () => ({
      from: () => ({
        where: () => ({
          for: async () => [row],
          orderBy: async () => [],
        }),
      }),
    }),
    query: {
      tasks: { findFirst: async () => ({ status: 'running', userId: 'owner' }) },
      taskSteps: {
        findFirst: async () => ({ taskId: 'task', status: 'done', endedAt: new Date(1) }),
      },
    },
    insert: () => ({ values: async () => {} }),
  };
  const select = vi
    .fn()
    .mockReturnValueOnce({
      from: () => ({ where: async () => [{ id: row.id, taskId: row.taskId }] }),
    })
    .mockReturnValueOnce({ from: () => ({ where: async () => [] }) });
  const provider = { id: 'native', name: 'muse-code', enabled: true, authMode: 'subscription' };
  const db = {
    select,
    query: { cliProviders: { findFirst: async () => provider } },
    transaction: async (run: (handle: typeof tx) => unknown) => run(tx),
  } as unknown as Database;
  const build = vi.spyOn(cliAdapterRegistry.get('muse-code'), 'buildCliInvocation');
  const enqueue = vi.fn();
  const invocationSandboxes = vi.fn();
  expect(
    await redriveStepSummaries(db, {
      queuedInvocationIds: async () => new Set(),
      enqueue,
      invocationSandboxes,
    }),
  ).toBe(0);
  expect(build).toHaveBeenCalledExactlyOnceWith(provider, row.prompt, {
    disableTools: true,
    requireToolsOff: true,
    effortLevel: undefined,
  });
  expect(enqueue).not.toHaveBeenCalled();
  expect(invocationSandboxes).not.toHaveBeenCalled();
});
