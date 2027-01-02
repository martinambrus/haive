import { expect, it, vi } from 'vitest';
import { dispatchFixAgent } from './merge-resolver.js';
import { snapshotWriters } from './delivery-writers.js';

vi.mock('./step-runner.js', () => ({
  resolvePreferredCli: async () => ({ cliProviderId: 'p' }),
}));
vi.mock('./terseness-context.js', () => ({ augmentPromptWithTerseness: async (s: string) => s }));
vi.mock('./git-merge.js', async (original) => ({
  ...(await original<object>()),
  unmergedPaths: async () => ['a.ts'],
}));
vi.mock('./step-ownership.js', async (original) => ({
  ...(await original<object>()),
  insertOwnedRun: async () => ({ id: 'inv' }),
}));
vi.mock('../orchestrator/dispatcher.js', () => ({
  resolveTaskDispatch: async () => ({
    mode: 'cli',
    providerId: 'p',
    providerName: 'codex',
    invocation: { kind: 'cli', spec: {} },
  }),
}));
vi.mock('./saved-cli-skip.js', () => ({ noteSavedCliSkip: async () => {} }));
vi.mock('./enqueue-reserved-invocation.js', () => ({
  enqueueReservedInvocation: async (_db: unknown, deps: any, payload: unknown) =>
    deps.enqueueCliInvocation(payload),
}));

it.each([
  ['same-branch', 'base_sync_fixer', []],
  ['cross-branch', 'base_sync_fixer', []],
  ['integration', 'merge_fixer', ['inv']],
] as const)('records %s merge purpose before enqueue', async (mode, role, authors) => {
  const rows: any[] = [];
  const db = {
    insert: () => ({
      values: (row: unknown) => ({
        onConflictDoNothing: async () => {
          rows.push(row);
        },
      }),
    }),
  };
  const enqueueCliInvocation = vi.fn(async () => {
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      taskId: 'task',
      eventType: 'invocation.purpose',
      payload: {
        invocationId: 'inv',
        taskStepId: 'step',
        stepId: '00a-sync-base',
        generation: 2,
        round: 1,
        issueId: null,
        role,
        providerId: 'p',
        cliName: 'codex',
      },
    });
  });
  await dispatchFixAgent(
    db as never,
    { metadata: { id: '00a-sync-base' } } as never,
    { id: 'step', rerunGeneration: 2, round: 1 } as never,
    { taskId: 'task', providers: [], deps: { enqueueCliInvocation } } as never,
    { requiredCapabilities: ['tool_use'], buildFixPrompt: () => 'fix' } as never,
    {
      mode,
      mergeDir: '/tmp/base',
      sandboxMergeDir: '/workspace/base',
      baseBranch: 'main',
      featureBranch: 'feature',
    } as never,
    '',
    async () => {},
  );
  expect(enqueueCliInvocation).toHaveBeenCalledOnce();
  expect(
    snapshotWriters([
      {
        invocationId: 'inv',
        taskStepId: 'step',
        stepId: '00a-sync-base',
        generation: 2,
        round: 1,
        identity: { served: 'm' },
        purpose: rows[0].payload,
      },
    ]).writers.map((w) => w.invocationId),
  ).toEqual(authors);
});
