import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import { type Database, schema } from '@haive/database';
import { TASK_JOB_NAMES, ideSessionKey, logger } from '@haive/shared';
import { RunnerProbeError } from '../src/sandbox/runner-probe.js';
import {
  markTaskCompleted,
  markTaskFailed,
  processTaskJob,
  setContainerCleanupRunner,
} from '../src/queues/task-queue.js';

const h = vi.hoisted(() => ({
  root: '',
  completing: false,
  kept: false,
  events: [] as { eventType: string; payload: unknown }[],
  db: {} as unknown,
  runnerRemovalFails: false,
  cancelReplays: vi.fn(async () => 0),
  killIde: vi.fn(async () => 0),
  del: vi.fn(async () => 0),
  syncAuth: vi.fn(async () => ({ retainTaskCopy: false })),
  columns: {} as { worktreeBranch: string | null; worktreePath: string | null },
  setupStep: null as { status: string; output: unknown } | null,
}));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/redis.js', () => ({ getRedis: () => ({ del: h.del }) }));
vi.mock('../src/repo/worktree-changes.js', () => ({
  readUncommittedChanges: async () => ({ count: 0 }),
}));
vi.mock('node:child_process', async (original) => ({
  ...(await original<object>()),
  spawn: () => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => child.emit('close', 0));
    return child;
  },
}));
vi.mock('@haive/shared/rag', async (original) => ({
  ...(await original<object>()),
  resolveTaskEmbedTarget: async () => null,
}));
vi.mock('../src/sandbox/cli-sandbox-fence.js', async (original) => ({
  ...(await original<object>()),
  supersedeTaskRuns: async () => {},
}));
vi.mock('../src/sandbox/sandbox-kill.js', async (original) => ({
  ...(await original<object>()),
  killCliSandboxesForTask: async () => 0,
  listCliSandboxesForTask: async () => [],
}));
vi.mock('../src/sandbox/task-auth-volume.js', async (original) => ({
  ...(await original<object>()),
  syncRefreshedAuthToUserVolumes: h.syncAuth,
  clearTaskAuthPreparationState: () => {},
  findTaskAuthVolumes: async () => [],
  cleanupTaskAuthVolumes: async () => ({ removed: [], failed: [] }),
}));
vi.mock('../src/sandbox/replay-sweep.js', async (original) => ({
  ...(await original<object>()),
  cancelTaskReplays: h.cancelReplays,
}));
vi.mock('../src/sandbox/ddev-runner.js', async (original) => ({
  ...(await original<object>()),
  killTaskDdevRunners: async () => {
    if (h.runnerRemovalFails) throw new Error('docker rm refused');
    return 0;
  },
}));
vi.mock('../src/sandbox/app-runner.js', async (original) => ({
  ...(await original<object>()),
  killTaskAppRunners: async () => 0,
}));
vi.mock('../src/sandbox/ide-runner.js', async (original) => ({
  ...(await original<object>()),
  killTaskIdeContainers: h.killIde,
}));
vi.mock('../src/sandbox/terminal-session-reaper.js', async (original) => ({
  ...(await original<object>()),
  reapAllSessionsForTask: async () => 0,
}));
vi.mock('../src/sandbox/ollama-provision.js', async (original) => ({
  ...(await original<object>()),
  unloadTaskOllamaCliModels: async () => {},
}));
vi.mock('../src/repo/worktree-remove.js', async (original) => ({
  ...(await original<object>()),
  removeTaskWorktree: async () => ({
    removed: false,
    worktreePath: null,
    method: null,
    branch: null,
    branchDeleted: false,
  }),
}));
vi.mock('../src/repo/scratch-workspace.js', async (original) => ({
  ...(await original<object>()),
  cleanupTaskScratchWorkspace: async () => false,
}));
vi.mock('../src/project-state/set-aside.js', async (original) => ({
  ...(await original<object>()),
  resyncAfterTaskEnd: async () => {},
}));
vi.mock('../src/step-engine/left-open-merge.js', async (original) => ({
  ...(await original<object>()),
  recordLeftOpenMerges: async () => {},
}));
vi.mock('../src/step-engine/merge-dir-claim.js', async (original) => ({
  ...(await original<object>()),
  releaseTaskMergeClaims: async () => {},
}));
vi.mock('../src/step-engine/steps/plan/01-plan-merge.js', async (original) => ({
  ...(await original<object>()),
  discardPlanMerge: async () => {},
}));
vi.mock('../src/step-engine/steps/_global-kb-promote.js', async (original) => ({
  ...(await original<object>()),
  reconcileKbAuthorEntryOnTaskEnd: async () => {},
}));

const TASK = 'task';
const liveKey = TASK + '-live-1cd6f159-cf02-4881-8c56-b5baf39e7a1a';
const repoRoot = () => path.join(h.root, 'user', 'repo');
const worktree = () => path.join(repoRoot(), '.haive', 'worktrees', 'wt1');
const snapshots = (workspace: string) => path.join(workspace, '.ddev', 'db_snapshots');

/** This task's entries go, every other one stays. */
const OURS = [
  `haive-access-${liveKey}-0-postgres_17.zst`,
  `haive-access-${TASK}-0-mariadb_10.11.gz`,
  `haive-access-pending-${TASK}-postgres_17.zst`,
];
const KEPT = [
  'haive-access-other-0-mariadb_10.11.gz',
  'haive-access-pending-other-x',
  `haive-import-${TASK}-mariadb_10.11.gz`,
  `haive-migrated-${TASK}-mariadb_10.11.gz`,
  `haive-access-${TASK}-notes`,
  `haive-access-${TASK}-7-linked`,
];

async function seed(workspace: string): Promise<void> {
  const dir = snapshots(workspace);
  await mkdir(dir, { recursive: true });
  for (const name of [...OURS, ...KEPT.slice(0, -1)]) await writeFile(path.join(dir, name), 'x');
  await mkdir(path.join(dir, `haive-access-${TASK}-1-dir`));
  await writeFile(path.join(dir, `haive-access-${TASK}-1-dir`, 'inner'), 'x');
  await symlink(path.join(h.root, 'outside'), path.join(dir, KEPT.at(-1)!));
}

beforeEach(async () => {
  h.root = await mkdtemp(path.join(tmpdir(), 'access-prune-'));
  vi.stubEnv('REPO_STORAGE_ROOT', h.root);
  await mkdir(path.join(h.root, 'outside'));
  await writeFile(path.join(h.root, 'outside', 'precious'), 'x');
  h.completing = false;
  h.kept = false;
  h.events = [];
  h.runnerRemovalFails = false;
  h.cancelReplays.mockClear();
  h.killIde.mockClear();
  h.del.mockClear();
  h.syncAuth.mockClear();
  h.columns = { worktreeBranch: 'wt1', worktreePath: worktree() };
  h.setupStep = null;
  const builder = {
    from: (table: unknown) => {
      builder.table = table;
      return builder;
    },
    table: undefined as unknown,
    where: () => builder,
    orderBy: () => builder,
    for: async () =>
      builder.table === schema.tasks ? [{ status: h.completing ? 'completed' : 'cancelled' }] : [],
    returning: async () => (h.completing ? [{ id: TASK }] : []),
    then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(resolve([])),
  };
  const db = {
    query: {
      taskDagIssues: { findMany: async () => [] },
      tasks: {
        findFirst: async () => ({
          status: h.completing ? 'completed' : 'cancelled',
          type: 'run_app',
          userId: 'user',
          repositoryId: 'repo',
          ...h.columns,
          runListSnapshot: [],
        }),
      },
      repositories: { findFirst: async () => ({ storagePath: repoRoot() }) },
      taskEvents: {
        findMany: async () => [],
        findFirst: async () =>
          h.kept ? { payload: { outcome: 'keep_live', durabilityKey: liveKey } } : undefined,
      },
      taskSteps: { findFirst: async () => h.setupStep },
    },
    select: () => builder,
    update: () => ({ set: () => builder }),
    insert: () => ({
      values: async (event: { eventType: string; payload: unknown }) => {
        h.events.push(event);
      },
    }),
    execute: async () => undefined,
    transaction: async (fn: (tx: unknown) => unknown): Promise<unknown> => fn(db),
  };
  h.db = db;
  setContainerCleanupRunner(async () => 0);
  vi.spyOn(logger, 'warn').mockImplementation(() => {});
  vi.spyOn(logger, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setContainerCleanupRunner(null);
  await rm(h.root, { recursive: true, force: true });
});

const job = { name: TASK_JOB_NAMES.CANCEL, data: { taskId: TASK, userId: 'user' } } as Job;
const cancel = () => processTaskJob(job);
const complete = () => {
  h.completing = true;
  return markTaskCompleted(h.db as Database, TASK, { epoch: 1 });
};
const pruned = () => h.events.filter((e) => e.eventType === 'ddev_access_snapshots.pruned');

it.each([
  ['cancelled', cancel],
  ['completed', complete],
])(
  'a %s task retains the session and continues cleanup on editor probe failure',
  async (reason, end) => {
    const err = new RunnerProbeError('task-editor', new Error('listing timed out'));
    h.killIde.mockRejectedValueOnce(err);
    if (reason === 'cancelled') await expect(end()).rejects.toBe(err);
    else await end();
    expect(h.killIde).toHaveBeenCalledExactlyOnceWith(TASK, h.db, { requireRemoval: true });
    expect(logger.warn).toHaveBeenCalledWith(
      { err, taskId: TASK, reason },
      'cleanup-ide-containers failed',
    );
    expect(h.del).not.toHaveBeenCalledWith(ideSessionKey(TASK));
    expect(h.events.map((event) => event.eventType)).not.toContain('ide_containers.destroyed');
    expect(h.syncAuth).toHaveBeenCalledWith(h.db, TASK);
  },
);

it.each([
  ['cancelled', cancel],
  ['completed', complete],
])('a %s task loses only its own access snapshots, in root and worktree', async (reason, end) => {
  await seed(repoRoot());
  await seed(worktree());
  await end();
  for (const workspace of [repoRoot(), worktree()])
    expect((await readdir(snapshots(workspace))).sort()).toEqual([...KEPT].sort());
  expect(await readdir(path.join(h.root, 'outside'))).toEqual(['precious']);
  expect(pruned()).toEqual([expect.objectContaining({ payload: { reason, count: 8 } })]);
});

it.each([
  ['cancelled', cancel],
  ['completed', complete],
])(
  'the pruner spares the committed Keep slot of a %s task (worktree removal is stubbed)',
  async (reason, end) => {
    h.kept = true;
    await seed(worktree());
    await end();
    expect((await readdir(snapshots(worktree()))).sort()).toEqual([...KEPT, OURS[0]].sort());
    expect(pruned()).toEqual([expect.objectContaining({ payload: { reason, count: 3 } })]);
  },
);

it('a failed task keeps its snapshots for recovery', async () => {
  await seed(repoRoot());
  h.completing = true;
  await markTaskFailed(h.db as Database, TASK, 'boom');
  expect(await readdir(snapshots(repoRoot()))).toHaveLength(KEPT.length + OURS.length + 1);
  expect(pruned()).toEqual([]);
});

it('a missing repository root does not fail the cancel', async () => {
  await cancel();
  expect(h.cancelReplays).toHaveBeenCalledExactlyOnceWith(TASK);
  expect(h.events.map((e) => e.eventType)).toContain('task.cancel_finished');
  expect(pruned()).toEqual([]);
});

it('a symlinked .ddev is refused without failing the cancel or stopping the other tree', async () => {
  await seed(worktree());
  await mkdir(path.join(h.root, 'outside', 'db_snapshots'));
  await writeFile(path.join(h.root, 'outside', 'db_snapshots', OURS[0]!), 'x');
  await symlink(path.join(h.root, 'outside'), path.join(repoRoot(), '.ddev'));
  await cancel();
  expect(await readdir(path.join(h.root, 'outside', 'db_snapshots'))).toEqual([OURS[0]]);
  expect((await readdir(snapshots(worktree()))).sort()).toEqual([...KEPT].sort());
  expect(h.events.map((e) => e.eventType)).toContain('task.cancel_finished');
});

// Keeping them is the safe side: a runner docker did not confirm gone may still be writing one.
it.each([
  ['cancelled', cancel],
  ['completed', complete],
])('a %s task keeps its snapshots when runner removal is not confirmed', async (reason, end) => {
  h.runnerRemovalFails = true;
  await seed(repoRoot());
  if (reason === 'cancelled') await expect(end()).rejects.toThrow('docker rm refused');
  else await end();
  expect(await readdir(snapshots(repoRoot()))).toHaveLength(KEPT.length + OURS.length + 1);
  expect(pruned()).toEqual([]);
});

// The worktree the runner mounted can be named by 01-worktree-setup's output or by the branch
// alone, and a later skip of 01 leaves what was written there.
const worktreeCases: [string, () => typeof h.columns, () => typeof h.setupStep][] = [
  [
    '01 output, with empty columns',
    () => ({ worktreeBranch: null, worktreePath: null }),
    () => ({ status: 'done', output: { branchName: 'wt1', worktreePath: worktree() } }),
  ],
  ['the branch column alone', () => ({ worktreeBranch: 'wt1', worktreePath: null }), () => null],
  [
    'columns that outlive a skip of 01',
    () => ({ worktreeBranch: 'wt1', worktreePath: worktree() }),
    () => ({ status: 'skipped', output: null }),
  ],
];
it.each(worktreeCases)('finds the worktree through %s', async (_name, columns, step) => {
  h.columns = columns();
  h.setupStep = step();
  await seed(worktree());
  await cancel();
  expect((await readdir(snapshots(worktree()))).sort()).toEqual([...KEPT].sort());
});
