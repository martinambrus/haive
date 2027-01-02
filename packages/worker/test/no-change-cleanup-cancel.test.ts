import { discardNoChangeCleanupDirectories } from '../src/step-engine/no-change-cleanup.js';
import { access, mkdir, mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveDdevRestore } from '../src/sandbox/ddev-runner.js';
import { restoreTarget, RESTORE_EVENT } from '@haive/shared/database-restore';
import { getTaskQueue } from '../src/queues/task-queue.js';
import { EventEmitter } from 'node:events';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import { schema, type Database } from '@haive/database';
import { TASK_JOB_NAMES, logger } from '@haive/shared';
import {
  markTaskCompleted,
  processTaskJob,
  reapTaskTerminals,
  setContainerCleanupRunner,
  TASK_TERMINAL_REAP_ATTEMPTS,
  TASK_TERMINAL_REAP_RETRY_MS,
} from '../src/queues/task-queue.js';

const h = vi.hoisted(() => ({
  worktree: '',
  legacy: false,
  sharer: false,
  failRefusal: false,
  retainAuth: false,
  authReadThrows: false,
  calls: [] as string[],
  reapError: null as Error | null,
  teardownKind: null as 'editor' | 'ddev' | 'app' | null,
  reapFailures: Infinity,
  completing: false,
  type: 'run_app',
  runList: ['01-worktree-setup'],
  uncommitted: 0,
  events: [] as { eventType: string; payload: unknown }[],
  seen: (name: string, _taskId?: string) => {
    h.calls.push(name);
  },
  db: {} as Database,
  sandboxes: [] as unknown[] | null,
  journal: [] as { payload: unknown }[],
}));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/sandbox/runner-activity.js', async (original) => ({
  ...(await original<object>()),
  runnerExecLive: async () => false,
}));
vi.mock('bullmq', async (original) => ({
  ...(await original<object>()),
  Queue: class {
    add = vi.fn();
  },
}));
vi.mock('../src/redis.js', () => ({
  getBullRedis: () => ({}),
  getRedis: () => ({ del: async () => 0 }),
}));
vi.mock('../src/repo/worktree-changes.js', () => ({
  readUncommittedChanges: async () => ({ count: h.uncommitted }),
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
  resolveTaskEmbedTarget: async () => {
    h.seen('embedUnload');
    return null;
  },
}));
vi.mock('../src/sandbox/cli-sandbox-fence.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  supersedeTaskRuns: async (_db: unknown, taskId: string) => h.seen('supersedeTaskRuns', taskId),
}));
vi.mock('../src/sandbox/sandbox-kill.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  killCliSandboxesForTask: async (taskId: string) => {
    h.seen('killCliSandboxesForTask', taskId);
    return 0;
  },
  listCliSandboxesForTask: async (taskId: string) => {
    h.seen('listCliSandboxesForTask', taskId);
    // No sandbox of the task is left, so the teardown goes on to release its claims and finish.
    return h.sandboxes;
  },
}));
vi.mock('../src/sandbox/task-auth-volume.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  syncRefreshedAuthToUserVolumes: async (_db: unknown, taskId: string) => {
    h.seen('syncRefreshedAuthToUserVolumes', taskId);
    if (h.authReadThrows) throw Object.assign(new Error('fixture'), { code: 'EAGAIN' });
    return { retainTaskCopy: h.retainAuth };
  },
  clearTaskAuthPreparationState: () => h.seen('clearTaskAuthPreparationState'),
  findTaskAuthVolumes: async () => [],
  cleanupTaskAuthVolumes: async (taskId: string) => {
    h.seen('cleanupTaskAuthVolumes', taskId);
    return { removed: [], failed: [] };
  },
}));
vi.mock('../src/sandbox/replay-sweep.js', async (original) => ({
  ...(await original<object>()),
  cancelTaskReplays: async (taskId: string) => {
    h.seen('cancelReplays:' + taskId);
    return 1;
  },
}));
vi.mock('../src/sandbox/ddev-runner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  killTaskDdevRunners: async (taskId: string) => {
    h.seen('killTaskDdevRunners', taskId);
    if (h.teardownKind === 'ddev') throw new Error('ddev teardown refused');
    return 0;
  },
}));
vi.mock('../src/sandbox/app-runner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  killTaskAppRunners: async (taskId: string) => {
    h.seen('killTaskAppRunners', taskId);
    if (h.teardownKind === 'app') throw new Error('app teardown refused');
    return 0;
  },
}));
vi.mock('../src/sandbox/ide-runner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  killTaskIdeContainers: async (taskId: string) => {
    h.seen('killTaskIdeContainers', taskId);
    if (h.teardownKind === 'editor') throw new Error('editor teardown refused');
    return 0;
  },
}));
vi.mock('../src/sandbox/terminal-session-reaper.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  reapAllSessionsForTask: async (_redis: unknown, _docker: unknown, taskId: string) => {
    h.seen('reapAllSessionsForTask', taskId);
    if (h.reapError && h.reapFailures-- > 0) throw h.reapError;
    return 0;
  },
}));
vi.mock('../src/sandbox/ollama-provision.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  unloadTaskOllamaCliModels: async (_db: unknown, taskId: string) =>
    h.seen('unloadTaskOllamaCliModels', taskId),
}));
vi.mock('../src/repo/worktree-remove.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  removeTaskWorktree: async (_db: unknown, taskId: string) => {
    if (h.worktree) {
      const actual = await vi.importActual<typeof import('../src/repo/worktree-remove.js')>(
        '../src/repo/worktree-remove.js',
      );
      return actual.removeTaskWorktree(h.db, taskId);
    }
    h.seen('removeTaskWorktree', taskId);
    return { removed: false, worktreePath: null, method: null, branch: null, branchDeleted: false };
  },
}));
vi.mock('../src/repo/scratch-workspace.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  cleanupTaskScratchWorkspace: async (_db: unknown, taskId: string) => {
    h.seen('cleanupTaskScratchWorkspace', taskId);
    return false;
  },
}));
vi.mock('../src/project-state/set-aside.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resyncAfterTaskEnd: async (_db: unknown, taskId: string) => h.seen('resyncAfterTaskEnd', taskId),
}));
vi.mock('../src/step-engine/left-open-merge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/step-engine/left-open-merge.js')>();
  return {
    ...actual,
    recordLeftOpenMerges: async (_db: Database, taskId: string) => {
      h.seen('recordLeftOpenMerges', taskId);
    },
  };
});
vi.mock('../src/step-engine/merge-dir-claim.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/step-engine/merge-dir-claim.js')>();
  return {
    ...actual,
    releaseTaskMergeClaims: async (_db: Database, taskId: string) => {
      h.seen('releaseTaskMergeClaims', taskId);
    },
  };
});
vi.mock('../src/step-engine/steps/plan/01-plan-merge.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  discardPlanMerge: async (_db: unknown, taskId: string) => h.seen('discardPlanMerge', taskId),
}));
vi.mock('../src/step-engine/steps/_global-kb-promote.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  reconcileKbAuthorEntryOnTaskEnd: async (_db: unknown, taskId: string) =>
    h.seen('reconcileKbAuthorEntryOnTaskEnd', taskId),
}));

const job = { name: TASK_JOB_NAMES.CANCEL, data: { taskId: 'task', userId: 'user' } } as Job;
beforeEach(() => {
  h.worktree = '';
  h.legacy = false;
  h.sharer = false;
  h.failRefusal = false;
  h.calls = [];
  h.retainAuth = false;
  h.authReadThrows = false;
  h.teardownKind = null;
  h.reapError = null;
  h.reapFailures = Infinity;
  h.completing = false;
  h.type = 'run_app';
  h.runList = ['01-worktree-setup'];
  h.uncommitted = 0;
  h.events = [];
  h.sandboxes = [];
  h.journal = [{ payload: { version: 999 } }];
  const task = {
    id: 'task',
    userId: 'user',
    currentStepId: null,
    currentRound: 0,
    deadAt: null,
    completedAt: null,
    orchestrationEpoch: 1,
  };
  const builder = {
    from: (table: unknown) => {
      builder.table = table;
      return builder;
    },
    table: undefined as unknown,
    where: () => builder,
    orderBy: () => builder,
    limit: async () =>
      h.legacy && builder.table === schema.taskSteps
        ? [{ output: { mode: 'worktree', worktreePath: h.worktree, branchName: 'feature' } }]
        : [],
    for: async () =>
      builder.table === schema.tasks
        ? [{ ...task, status: h.completing ? 'completed' : 'cancelled' }]
        : [],
    returning: async () => (h.completing ? [{ id: 'task' }] : []),
    then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve(resolve([])),
  };
  const db = {
    query: {
      taskDagIssues: { findMany: async () => [] },
      tasks: {
        findMany: async () => [],
        // Only the deferred cleanup's own lookup reads ended rows (and asks for the path):
        // the ordinary claimant lookup filters out completed tasks.
        findFirst: async ({
          columns,
        }: { columns?: { title?: boolean; worktreePath?: boolean } } = {}) =>
          columns?.title
            ? h.sharer && columns.worktreePath
              ? {
                  id: 'successor',
                  title: 'Successor',
                  status: 'completed',
                  worktreePath: h.worktree,
                }
              : undefined
            : {
                ...task,
                status: h.completing ? 'completed' : 'cancelled',
                type: h.type,
                worktreePath: h.legacy ? null : h.worktree || '/wt',
                runListSnapshot: h.completing ? h.runList : ['12-no-change-cleanup'],
              },
      },
      taskEvents: {
        findFirst: async ({ columns }: { columns?: { payload?: boolean } }) =>
          columns?.payload
            ? h.events.findLast((e) => e.eventType === RESTORE_EVENT)
            : h.events.findLast((e) => e.eventType === 'worktree.removal_refused'),
        // The cancel's journal presence check selects ids; only the discard reads the journal.
        findMany: async (query?: { columns?: unknown }) => {
          if (!query?.columns) h.seen('discardJournalRead');
          return h.journal;
        },
      },
    },
    select: () => builder,
    update: () => ({ set: () => builder }),
    insert: () => ({
      values: async (event: { eventType: string; payload: unknown }) => {
        if (h.failRefusal && event.eventType === 'worktree.removal_refused')
          throw new Error('injected');
        h.events.push(event);
        h.seen(event.eventType);
      },
    }),
    execute: async () => undefined,
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
  };
  h.db = db as unknown as Database;
  setContainerCleanupRunner(async () => 0);
  vi.spyOn(logger, 'warn').mockImplementation(() => {});
  vi.spyOn(logger, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setContainerCleanupRunner(null);
});

it('runs merge, scratch, model and KB cleanup before rethrowing a refused discard, then redrives', async () => {
  await expect(processTaskJob(job)).rejects.toMatchObject({ name: 'ZodError' });
  expect(h.calls).toEqual(
    expect.arrayContaining([
      'cancelReplays:task',
      'recordLeftOpenMerges',
      'releaseTaskMergeClaims',
      'discardPlanMerge',
      'resyncAfterTaskEnd',
      'cleanupTaskScratchWorkspace',
      'embedUnload',
      'unloadTaskOllamaCliModels',
      'reconcileKbAuthorEntryOnTaskEnd',
    ]),
  );
  expect(h.calls.slice(h.calls.indexOf('listCliSandboxesForTask') + 1)).toEqual([
    'recordLeftOpenMerges',
    'releaseTaskMergeClaims',
    'discardPlanMerge',
    'resyncAfterTaskEnd',
    'cleanupTaskScratchWorkspace',
    'discardJournalRead',
    'embedUnload',
    'unloadTaskOllamaCliModels',
    'reconcileKbAuthorEntryOnTaskEnd',
  ]);
  expect(h.calls).not.toContain('task.cancel_finished');
  // A staged cleanup keeps the original path until its directory is checked.
  expect(h.calls).not.toContain('removeTaskWorktree');
  h.journal = [];
  await processTaskJob(job);
  expect(h.calls.at(-1)).toBe('task.cancel_finished');
});

it('removes an unstaged worktree before reporting merges left open in it', async () => {
  h.journal = [];
  await processTaskJob(job);
  expect(h.calls.filter((call) => call === 'removeTaskWorktree')).toHaveLength(1);
  expect(h.calls.indexOf('removeTaskWorktree')).toBeLessThan(
    h.calls.indexOf('recordLeftOpenMerges'),
  );
  expect(h.calls.at(-1)).toBe('task.cancel_finished');
});
it('records a retained issue before finishing cancellation when ownership cannot be confirmed', async () => {
  h.journal = [];
  vi.spyOn(h.db.query.taskDagIssues, 'findMany').mockResolvedValue([
    { id: 'issue', issueKey: 'A', worktreePath: '/untrusted', branchName: 'feature--A' },
  ] as never);
  await processTaskJob(job);
  expect(h.events).toContainEqual(
    expect.objectContaining({
      eventType: 'dag_issue.worktree_cleanup',
      payload: expect.objectContaining({ issueId: 'issue', removed: false, branchDeleted: false }),
    }),
  );
  expect(h.calls.indexOf('dag_issue.worktree_cleanup')).toBeGreaterThan(
    h.calls.indexOf('listCliSandboxesForTask'),
  );
  expect(h.calls.at(-1)).toBe('task.cancel_finished');
});

it('does not discard or release claims while sandbox absence is unknown', async () => {
  h.sandboxes = null;
  const readIssues = vi.spyOn(h.db.query.taskDagIssues, 'findMany');
  await expect(processTaskJob(job)).rejects.toThrow('docker could not list them');
  expect(readIssues).not.toHaveBeenCalled();
  expect(h.calls).not.toContain('discardJournalRead');
  expect(h.calls).not.toContain('releaseTaskMergeClaims');
  expect(h.calls).not.toContain('task.cancel_finished');
  expect(h.calls).toContain('reconcileKbAuthorEntryOnTaskEnd');
});

it('does not read a task without a cleanup journal', async () => {
  h.journal = [];
  const read = vi.spyOn(h.db.query.tasks, 'findFirst');
  await discardNoChangeCleanupDirectories(h.db, 'task');
  expect(read).not.toHaveBeenCalled();
});

it.each(['retry outcome', 'lookup throws'] as const)(
  'task-end retains auth after %s while unrelated teardown finishes',
  async (failure) => {
    h.retainAuth = failure === 'retry outcome';
    h.authReadThrows = failure === 'lookup throws';
    h.journal = [];
    await processTaskJob(job);
    expect(h.calls).toContain('syncRefreshedAuthToUserVolumes');
    expect(h.calls).not.toContain('cleanupTaskAuthVolumes');
    expect(h.calls).not.toContain('clearTaskAuthPreparationState');
    expect(h.calls).toContain('cleanupTaskScratchWorkspace');
    expect(h.calls).toContain('task.cancel_finished');
  },
);
it('retries a terminal reap before worktree removal after a transient outage', async () => {
  vi.useFakeTimers();
  h.journal = [];
  h.reapError = Object.assign(new Error('store unavailable'), { code: 'redis_unavailable' });
  h.reapFailures = 1;
  const result = processTaskJob(job).catch((error) => error);
  await vi.advanceTimersByTimeAsync(1000);
  await result;
  expect(h.calls.filter((call) => call === 'reapAllSessionsForTask')).toHaveLength(2);
  expect(h.calls.indexOf('removeTaskWorktree')).toBeGreaterThan(
    h.calls.lastIndexOf('reapAllSessionsForTask'),
  );
  expect(h.calls.at(-1)).toBe('task.cancel_finished');
});
it('keeps cancel eligible for its production redrive after terminal reap retries are exhausted', async () => {
  vi.useFakeTimers();
  h.journal = [];
  h.reapError = Object.assign(new Error('store unavailable'), { code: 'redis_unavailable' });
  const result = processTaskJob(job).then(
    () => ({ ok: true }),
    (error) => ({ error }),
  );
  await vi.advanceTimersByTimeAsync(1000);
  expect(await result).toEqual({ error: h.reapError });
  expect(h.calls.filter((call) => call === 'reapAllSessionsForTask')).toHaveLength(3);
  expect(h.calls).not.toContain('removeTaskWorktree');
  expect(h.calls).not.toContain('task.cancel_finished');
  expect(h.calls).toContain('reconcileKbAuthorEntryOnTaskEnd');
  h.reapError = null;
  h.calls = [];
  await processTaskJob(job);
  expect(h.calls.indexOf('removeTaskWorktree')).toBeGreaterThan(
    h.calls.indexOf('reapAllSessionsForTask'),
  );
  expect(h.calls.at(-1)).toBe('task.cancel_finished');
});
it.each(['run_app', 'review_only'])(
  'durably identifies a retained %s worktree in Activity without failing completion',
  async (type) => {
    vi.useFakeTimers();
    h.journal = [];
    h.completing = true;
    h.type = type;
    h.reapError = Object.assign(new Error('store unavailable'), { code: 'redis_unavailable' });
    const result = markTaskCompleted(h.db, 'task', { epoch: 1 }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(1000);
    await result;
    expect(h.calls).not.toContain('removeTaskWorktree');
    expect(h.events).toContainEqual(
      expect.objectContaining({
        eventType: 'worktree.cleanup_deferred',
        payload: {
          reason: 'terminal_reap_failed',
          taskEndReason: 'completed',
          worktreePath: '/wt',
        },
      }),
    );
    expect(h.calls).toContain('task.completed');
  },
);

it.each([
  { type: 'workflow', runList: ['01-worktree-setup'], uncommitted: 0 },
  { type: 'workflow', runList: ['01-worktree-setup', '12-worktree-cleanup'], uncommitted: 0 },
  { type: 'review_only', runList: ['01-worktree-setup', '12-worktree-cleanup'], uncommitted: 0 },
  { type: 'review_only', runList: ['01-worktree-setup', '12-no-change-cleanup'], uncommitted: 0 },
  { type: 'review_only', runList: ['01-worktree-setup'], uncommitted: 1 },
  { type: 'review_only', runList: [], uncommitted: 0 },
])('does not report deferred removal when completion owes none: %j', async (control) => {
  vi.useFakeTimers();
  h.journal = [];
  h.completing = true;
  h.type = control.type;
  h.runList = control.runList;
  h.uncommitted = control.uncommitted;
  h.reapError = Object.assign(new Error('store unavailable'), { code: 'redis_unavailable' });
  const result = markTaskCompleted(h.db, 'task', { epoch: 1 });
  await vi.advanceTimersByTimeAsync(1000);
  await result;
  expect(h.calls).not.toContain('removeTaskWorktree');
  expect(h.events.map((event) => event.eventType)).not.toContain('worktree.cleanup_deferred');
  expect(h.calls).toContain('task.completed');
});

it('pins the production terminal reap retry policy', () => {
  expect(TASK_TERMINAL_REAP_ATTEMPTS).toBe(3);
  expect(TASK_TERMINAL_REAP_RETRY_MS).toBe(250);
});

it('honors injected terminal reap attempt and delay bounds', async () => {
  vi.useFakeTimers();
  h.reapError = Object.assign(new Error('store unavailable'), { code: 'redis_unavailable' });
  let settled = false;
  const result = reapTaskTerminals(h.db, 'task', { attempts: 2, retryMs: 7 }).catch((error) => {
    settled = true;
    return error;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(h.calls).toEqual(['reapAllSessionsForTask']);
  await vi.advanceTimersByTimeAsync(6);
  expect(h.calls).toEqual(['reapAllSessionsForTask']);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toBe(h.reapError);
  expect(h.calls).toEqual(['reapAllSessionsForTask', 'reapAllSessionsForTask']);
  expect(vi.getTimerCount()).toBe(0);
});

const cancelRestoreCases = [
  'worktree',
  'staged',
  'staged sharer',
  'write failure',
  'queue failure',
  'completed',
  'successor',
  'legacy successor',
];
it.each(cancelRestoreCases)(
  'Cancel retains an owed backup and Discard retries cleanup (%s)',
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), 'cancel-restore-'));
    try {
      const id = randomUUID();
      const worktreePath = join(root, '.haive/worktrees/feature');
      const staged = mode === 'staged' || mode === 'staged sharer';
      const dir = staged ? join(root, '.haive/no-change-cleanup', id) : worktreePath;
      const snapshot =
        mode === 'staged sharer' ? 'haive-import-owner' : 'haive-pre-rename-task-backup';
      const backup = join(dir, '.ddev/db_snapshots', snapshot);
      await mkdir(join(dir, '.ddev/db_snapshots'), { recursive: true });
      await writeFile(backup, 'data');
      // With a staged sharer, spy on the ordinary branch deletion path.
      h.worktree = mode === 'staged sharer' ? '' : worktreePath;
      h.legacy = mode === 'legacy successor';
      const { dev, ino } = await stat(dir, { bigint: true });
      h.journal = staged
        ? [
            {
              payload: {
                version: 1,
                mode: 'worktree',
                phase: 'staging',
                id,
                worktreePath,
                branchName: 'feature',
                baseBranch: 'main',
                dev: String(dev),
                ino: String(ino),
                head: 'a'.repeat(40),
              },
            },
          ]
        : [];
      const owed = { id: 'owed', eventType: RESTORE_EVENT, payload: { snapshot, restored: false } };
      if (mode === 'staged sharer') {
        vi.spyOn(h.db.query.tasks, 'findMany').mockResolvedValue([
          { id: 'owner', status: 'cancelled' },
        ] as never);
        vi.spyOn(h.db.query.taskEvents, 'findFirst')
          .mockResolvedValueOnce(undefined)
          .mockResolvedValueOnce(owed as never);
        await processTaskJob(job);
        expect(h.calls).not.toContain('removeTaskWorktree');
        expect(h.calls.at(-1)).toBe('task.cancel_finished');
        expect(h.events).toContainEqual(
          expect.objectContaining({ taskId: 'owner', eventType: 'worktree.removal_refused' }),
        );
        await access(backup);
        return;
      }
      h.events.push(owed);
      h.failRefusal = mode === 'write failure';
      if (h.failRefusal) {
        await expect(processTaskJob(job)).rejects.toThrow('Could not record the retained worktree');
        expect(h.calls).not.toContain('task.cancel_finished');
        await access(backup);
        return;
      }
      h.completing = mode === 'completed';
      if (h.completing) await markTaskCompleted(h.db, 'task', { epoch: 1 });
      else await processTaskJob(job);
      await access(backup);
      expect(h.calls).toContain('worktree.removal_refused');
      if (!h.completing) {
        expect(h.calls).toContain('releaseTaskMergeClaims');
        expect(h.calls.at(-1)).toBe('task.cancel_finished');
      }
      const add = vi.mocked(getTaskQueue().add);
      add.mockClear();
      const task = await h.db.query.tasks.findFirst();
      const choice = {
        ...restoreTarget(task!, undefined)!,
        action: 'discard_rename' as const,
        eventId: owed.id,
      };
      if (mode === 'queue failure') {
        add.mockRejectedValueOnce(new Error('queue unavailable'));
        await expect(resolveDdevRestore(choice, null, async () => {})).rejects.toThrow(
          'queue unavailable',
        );
        await access(backup);
        return;
      }
      await expect(resolveDdevRestore(choice, null, async () => {})).resolves.toBe(
        'discard_rename',
      );
      expect(add).toHaveBeenCalledOnce();
      const [name, data] = add.mock.calls[0]!;
      await processTaskJob({ name, data: { ...data, receiptId: 'rolled-back' } } as Job);
      await access(backup);
      // A later task that adopted the directory, even an ended one, keeps it.
      h.sharer = mode === 'successor' || mode === 'legacy successor';
      await processTaskJob({ name, data } as Job);
      if (h.sharer) {
        await access(backup);
        return;
      }
      await expect(access(dir)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(h.calls.filter((c) => c === 'task.cancel_finished')).toHaveLength(
        h.completing ? 0 : 1,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each(['editor', 'ddev', 'app'] as const)(
  'retains completed worktrees after %s teardown failure',
  async (kind) => {
    h.journal = [];
    h.completing = true;
    h.teardownKind = kind;
    await markTaskCompleted(h.db, 'task', { epoch: 1 });
    expect(h.calls).not.toContain('removeTaskWorktree');
    expect(h.calls).toContain('reapAllSessionsForTask');
    expect(h.calls).toContain('syncRefreshedAuthToUserVolumes');
    expect(h.events).toContainEqual(
      expect.objectContaining({
        eventType: 'worktree.cleanup_deferred',
        payload: {
          reason: kind === 'editor' ? 'editor_teardown_failed' : 'runner_teardown_failed',
          taskEndReason: 'completed',
          worktreePath: '/wt',
        },
      }),
    );
    expect(h.calls).toContain('task.completed');
  },
);
it.each(['editor', 'ddev', 'app'] as const)(
  'retries cancelled teardown after %s failure before either worktree release',
  async (kind) => {
    h.journal = [];
    h.teardownKind = kind;
    await expect(processTaskJob(job)).rejects.toThrow(`${kind} teardown refused`);
    expect(h.calls).not.toContain('removeTaskWorktree');
    expect(h.calls).not.toContain('discardJournalRead');
    expect(h.calls).not.toContain('task.cancel_finished');
    expect(h.calls).toContain('reapAllSessionsForTask');
    expect(h.calls).toContain('reconcileKbAuthorEntryOnTaskEnd');
    h.teardownKind = null;
    h.calls = [];
    await processTaskJob(job);
    expect(h.calls.at(-1)).toBe('task.cancel_finished');
  },
);
