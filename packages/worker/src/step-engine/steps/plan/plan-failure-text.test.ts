import { afterEach, expect, it, vi } from 'vitest';
import { HAIVE_DATA_FILES } from '@haive/shared';
import { logger } from '@haive/shared/logger';
import { openFileNoFollow } from '@haive/shared/fs-safe';
import { mergePlanMirror } from '@haive/shared/plan-mirror-merge';
import { PROJECT_STATE_DIR } from '@haive/shared/project-state';
import { resolveHaiveProjectionConflicts } from '../../../plan/projection-merge.js';
import { gitRun } from '../../../repo/git-exec.js';
import { abortMerge, unmergedPaths } from '../../git-merge.js';
import { loadPlanInputsOutput } from './00-plan-inputs.js';
import { recordCodeLinksDropped } from './_plan-events.js';
import { markPlanCodeLinksStale } from '../../../plan/code-link-staleness.js';
import { extractPlanInput } from './_plan-inputs.js';
import { discardPlanMerge } from './01-plan-merge.js';

vi.mock('@haive/shared/fs-safe', async (original) => ({
  ...(await original<typeof import('@haive/shared/fs-safe')>()),
  openFileNoFollow: vi.fn(),
}));
vi.mock('@haive/shared/plan-mirror-merge', () => ({ mergePlanMirror: vi.fn() }));
vi.mock('../../../repo/git-exec.js', async (original) => ({
  ...(await original<typeof import('../../../repo/git-exec.js')>()),
  gitRun: vi.fn(),
}));
vi.mock('../../git-merge.js', async (original) => ({
  ...(await original<typeof import('../../git-merge.js')>()),
  unmergedPaths: vi.fn(),
  abortMerge: vi.fn(),
}));
vi.mock('@haive/shared/plan-merge-admission', () => ({
  lockPlanScratch: async () => ['repo'],
  planScratchOwner: async () => 'task',
}));
vi.mock('../../../plan/merge-baseline.js', () => ({ moveAsideRecordedLeftovers: async () => {} }));
vi.mock('../../../plan/merge.js', () => ({
  PLAN_MERGE_LIVE_STATUSES: ['running'],
  planMergeWorktreePath: () => '/scratch',
  removePlanMergeWorktree: async () => {},
}));

const value = ['sample', 'input', 'body'].join(' ');
const bound = Object.assign(new Error(`query failed: ${value}`), {
  params: [value],
  code: '23505',
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('keeps bound values out of the extraction note', async () => {
  vi.mocked(openFileNoFollow).mockRejectedValueOnce(bound);
  const result = await extractPlanInput('pdf', { anchor: '/unused', rel: 'input.pdf' });
  expect(result.error).toBe('Database operation failed');
});

it('keeps bound values out of the plan merge fallback warning', async () => {
  const path = HAIVE_DATA_FILES.plan;
  const root = {
    id: '11111111-1111-4111-8111-111111111111',
    parentId: null,
    ordinal: 0,
    title: 'Root',
    kind: 'component',
    body: null,
    status: 'todo',
    taskable: false,
  };
  const blob = JSON.stringify({ schemaVersion: 2, nodes: [root], edges: [], codeLinks: [] });
  vi.mocked(unmergedPaths).mockResolvedValue([path]);
  vi.mocked(gitRun).mockImplementation(async (_, args) => ({
    code: 0,
    stderr: '',
    stdout: args[0] === 'ls-files' ? `100644 aa 2\t${path}\0` + `100644 bb 3\t${path}\0` : blob,
  }));
  vi.mocked(mergePlanMirror).mockImplementationOnce(() => {
    throw bound;
  });
  const result = await resolveHaiveProjectionConflicts('/scratch');
  expect(result.warnings).toEqual([
    `${path}: the plans could not be merged (Database operation failed); took the incoming side`,
  ]);
});

it('keeps bound values out of the state merge fallback warning', async () => {
  vi.mocked(unmergedPaths)
    .mockResolvedValueOnce([`${PROJECT_STATE_DIR}/file`])
    .mockResolvedValue([]);
  vi.mocked(gitRun).mockRejectedValueOnce(bound);
  const result = await resolveHaiveProjectionConflicts('/scratch');
  expect(result.warnings).toEqual([
    `${PROJECT_STATE_DIR}: Database operation failed; took the incoming side`,
  ]);
});

it.each(['lookup', 'abort'])('keeps a bound %s error out of the discard event', async (phase) => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const values = vi.fn().mockResolvedValue(undefined);
  const db = {
    query: {
      tasks: {
        findFirst: async () => {
          if (phase === 'lookup') throw bound;
          return { type: 'plan_merge', repositoryId: 'repo' };
        },
        findMany: async () => [],
      },
      repositories: { findFirst: async () => ({ storagePath: '/repo' }) },
    },
    insert: () => ({ values }),
    transaction: async (run: (tx: unknown) => unknown) => run(db),
  };
  vi.mocked(gitRun)
    .mockResolvedValueOnce({ code: 0, stdout: 'main', stderr: '' })
    .mockResolvedValueOnce({ code: 0, stdout: 'worktree /scratch\0', stderr: '' });
  vi.mocked(abortMerge).mockRejectedValueOnce(bound);
  await discardPlanMerge(db as never, 'task');
  expect(values).toHaveBeenCalledWith(
    expect.objectContaining({
      eventType: 'plan_merge.discard_failed',
      payload: {
        error:
          phase === 'lookup'
            ? 'Database operation failed'
            : 'the scratch worktree is still there; the merge abort also failed: Database operation failed',
      },
    }),
  );
  expect(JSON.stringify(warn.mock.calls)).not.toContain(value);
});

it('logs only structural fields for bound input, activity and staleness errors', async () => {
  const fail = () => {
    throw bound;
  };
  const db = { select: fail, insert: fail } as never;
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const ctx = { db, logger, taskId: 'task' } as never;
  expect(await loadPlanInputsOutput(ctx)).toBeNull();
  await recordCodeLinksDropped(ctx, 'agent', ['link']);
  expect(await markPlanCodeLinksStale(db, 'task')).toEqual({ marked: 0 });
  const details = { name: 'Error', code: '23505' };
  expect(warn.mock.calls.map(([fields]) => fields)).toEqual([
    details,
    { ...details, agentId: 'agent' },
    { ...details, taskId: 'task' },
  ]);
});
