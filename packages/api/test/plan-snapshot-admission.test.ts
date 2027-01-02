import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const USER = vi.hoisted(() => '00000000-0000-4000-8000-0000000000a1');
const h = vi.hoisted(() => ({ db: undefined as unknown, lock: vi.fn(), add: vi.fn() }));
vi.mock('../src/lib/cancel-task.js', () => ({
  enqueueCancelJob: vi.fn(),
  cancelTaskIfOpen: vi.fn(),
}));
import { enqueueCancelJob } from '../src/lib/cancel-task.js';
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/queues.js', () => ({
  getTaskQueue: vi.fn(),
  getPlanMirrorQueue: () => ({ add: h.add }),
  getPlanMirrorQueueEvents: () => ({}),
}));
vi.mock('../src/lib/plan-mirror.js', () => ({
  enqueuePlanMirrorRefresh: vi.fn(),
  pullPlanMirror: vi.fn(),
  discardUnownedPlanMerge: vi.fn(),
  savePlanMirror: vi.fn(),
}));
vi.mock('../src/lib/spawn-plan-task.js', () => ({ spawnPlanTask: vi.fn() }));
vi.mock('../src/lib/task-start.js', () => ({ enqueueStart: vi.fn() }));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', USER);
    c.set('userRole', 'user');
    await next();
  },
  requireAdmin: async (_c: unknown, next: () => unknown) => next(),
}));
vi.mock('@haive/shared', async (original) => ({
  ...(await original<typeof import('@haive/shared')>()),
  lockNewWorkFenceShared: h.lock,
}));

import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnPlanTask } from '../src/lib/spawn-plan-task.js';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { configService, logger } from '@haive/shared';
import { discardUnownedPlanMerge, pullPlanMirror, savePlanMirror } from '../src/lib/plan-mirror.js';
import { planRoutes } from '../src/routes/plan.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const REPO = randomUUID();
const app = new Hono<AppEnv>();
app.route('/', planRoutes);
app.onError(errorHandler);

let fake: ReturnType<typeof createFakeDb>;
let events: string[];
let fresh: ReturnType<typeof vi.spyOn>;

const mirror = { save: savePlanMirror, pull: pullPlanMirror } as const;
const post = (kind: 'save' | 'pull') =>
  app.request(`/${REPO}/plan/snapshot/${kind}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(spawnPlanTask).mockResolvedValue(randomUUID());
  fake = createFakeDb({
    repositories: schema.repositories,
    tasks: schema.tasks,
    taskEvents: schema.taskEvents,
    cliProviders: schema.cliProviders,
  });
  fake.insert(schema.repositories, { id: REPO, userId: USER, name: 'repo', status: 'ready' });
  // The fake cannot sort by coalesce, so a test with several outcomes inserts them newest first.
  const tasks = fake.db.query.tasks!;
  const findFirst = tasks.findFirst.bind(tasks);
  vi.spyOn(tasks, 'findFirst').mockImplementation((opts) =>
    findFirst(opts?.orderBy ? { ...opts, orderBy: [] } : opts),
  );
  h.db = fake.db;
  events = [];
  fake.hooks.beforeCommit = () => {
    events.push('fence-committed');
  };
  h.lock.mockReset().mockImplementation(async () => {
    events.push('fence-lock');
  });
  for (const fn of Object.values(mirror)) {
    vi.mocked(fn).mockImplementation((async () => {
      events.push('mirror');
      return { ok: true };
    }) as never);
  }
  vi.spyOn(configService, 'get').mockResolvedValue('true');
  fresh = vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('plan merge admission after a failed conversation', () => {
  let template: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=T', '-c', 'user.email=t@example.org', '-c', 'gc.auto=0', ...args],
      { cwd, stdio: 'pipe' },
    );
  beforeAll(async () => {
    template = await mkdtemp(path.join(tmpdir(), 'plan-merge-template-'));
    git(template, 'init', '-q', '-b', 'main');
    git(template, 'commit', '--allow-empty', '-qm', 'checkout');
  });
  afterAll(async () => {
    await rm(template, { recursive: true, force: true });
  });

  it.each(['pending', 'finished', 'rewritten'])(
    'checks a %s discard or idle scratch',
    async (state) => {
      const root = await mkdtemp(path.join(tmpdir(), 'plan-merge-cancel-'));
      const scratch = path.join(root, '.haive/worktrees/plan-merge');
      try {
        await cp(template, root, { recursive: true });
        git(root, 'commit', '--allow-empty', '-qm', 'old tip');
        git(root, 'worktree', 'add', '-q', '--detach', scratch);
        git(scratch, 'update-ref', 'refs/worktree/haive-plan-base', 'HEAD');
        fake.patch(schema.repositories, REPO, { storagePath: root });
        const task = { repositoryId: REPO, userId: USER, type: 'plan_merge', title: 'Merge' };
        fake.insert(schema.tasks, {
          ...task,
          id: randomUUID(),
          status: 'failed',
          createdAt: new Date(1),
          completedAt: new Date(2),
        });
        const id = randomUUID();
        if (state === 'rewritten') git(root, 'reset', '--hard', 'HEAD^');
        else {
          git(scratch, 'commit', '--allow-empty', '-qm', 'answer');
          fake.insert(schema.tasks, {
            ...task,
            id,
            status: 'cancelled',
            createdAt: new Date(3),
            completedAt: new Date(4),
          });
          if (state === 'finished')
            fake.insert(schema.taskEvents, {
              taskId: id,
              eventType: 'task.cancel_finished',
              payload: {},
            });
        }
        const res = await app.request('/' + REPO + '/plan/merge', { method: 'POST', body: '{}' });
        if (state === 'rewritten') expect(res.status).toBe(201);
        else {
          expect.soft(enqueueCancelJob).toHaveBeenCalledExactlyOnceWith(id, USER);
          expect(res.status).toBe(409);
          expect(await res.json()).toMatchObject({
            code: 'plan_merge_cancelled',
            retryable: true,
            taskId: id,
            error: expect.stringContaining(id),
          });
          expect(spawnPlanTask).not.toHaveBeenCalled();
          const read = await app.request('/' + REPO + '/plan/merge');
          expect(await read.json()).toMatchObject({
            failedMerge: { status: 'failed' },
            scratch: { reason: 'plan_merge_cancelled', taskId: id, finished: state === 'finished' },
          });
          expect(enqueueCancelJob).toHaveBeenCalledOnce();
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('refuses a stale Discard after a scratch edit and withholds the token if status fails', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'plan-merge-edit-'));
    try {
      await cp(template, root, { recursive: true });
      const scratch = path.join(root, '.haive/worktrees/plan-merge');
      git(root, 'worktree', 'add', '--detach', scratch);
      await writeFile(path.join(scratch, 'answer'), 'staged');
      git(scratch, 'add', 'answer');
      const admin = path.join(root, '.git/worktrees/plan-merge');
      await writeFile(path.join(admin, 'haive-plan-task'), randomUUID());
      fake.patch(schema.repositories, REPO, { storagePath: root });
      const url = '/' + REPO + '/plan/merge';
      const get = async () =>
        (await (await app.request(url)).json()) as { scratch: { scratchId: string } };
      const before = await get();
      await writeFile(path.join(scratch, 'answer'), 'unstaged');
      const res = await app.request(url + '/unowned?scratchId=' + before.scratch.scratchId, {
        method: 'DELETE',
      });
      expect.soft(res.status).toBe(409);
      expect.soft(discardUnownedPlanMerge).not.toHaveBeenCalled();
      await writeFile(path.join(admin, 'index'), 'broken');
      expect((await get()).scratch).toEqual({ reason: 'plan_merge_unverified' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['running', 'failed'])(
    'blocks GET and DELETE for a shared folder with a %s owner',
    async (status) => {
      const root = await mkdtemp(path.join(tmpdir(), 'plan-merge-shared-'));
      try {
        await cp(template, root, { recursive: true });
        const scratch = path.join(root, '.haive/worktrees/plan-merge');
        git(root, 'worktree', 'add', '--detach', scratch);
        git(scratch, 'commit', '--allow-empty', '-m', 'answer');
        const alias = randomUUID(),
          owner = randomUUID(),
          otherUser = randomUUID();
        await writeFile(path.join(root, '.git/worktrees/plan-merge/haive-plan-task'), owner);
        const repo = { source: 'local_path', writable: false, localPath: root, storagePath: root };
        fake.patch(schema.repositories, REPO, repo);
        const url = '/' + REPO + '/plan/merge';
        const old = (await (await app.request(url)).json()) as { scratch: { scratchId: string } };
        fake.insert(schema.repositories, {
          ...repo,
          storagePath: root + '/.',
          id: alias,
          status: 'ready',
          userId: otherUser,
        });
        fake.insert(schema.tasks, {
          id: owner,
          repositoryId: alias,
          userId: otherUser,
          type: 'plan_merge',
          title: 'Merge',
          status,
        });
        const state = (await (await app.request(url)).json()) as { scratch: unknown };
        expect.soft(state.scratch).toEqual({ reason: 'plan_merge_shared' });
        const response = await app.request(url + '/unowned?scratchId=' + old.scratch.scratchId, {
          method: 'DELETE',
        });
        expect.soft(await response.json()).toMatchObject({ code: 'plan_merge_shared' });
        expect(discardUnownedPlanMerge).not.toHaveBeenCalled();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ['worker', 409, 'plan_merge_discard_failed', /checkout is busy/],
    ['blocked', 409, 'plan_merge_discard_blocked', /unlock the worktree/],
    ['enqueue', 503, 'queue_outcome_unknown', /may still complete/i],
    ['wait', 503, 'plan_merge_discard_timeout', /timed out/i],
    ['offline', 503, 'queue_unavailable', /unavailable/i],
  ] as const)(
    'reports a discard %s failure without logging remote text',
    async (stage, status, code, message) => {
      const root = await mkdtemp(path.join(tmpdir(), 'plan-merge-discard-'));
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      try {
        await cp(template, root, { recursive: true });
        const scratch = path.join(root, '.haive/worktrees/plan-merge');
        git(root, 'worktree', 'add', '--detach', scratch);
        git(scratch, 'commit', '--allow-empty', '-m', 'answer');
        await writeFile(path.join(root, '.git/worktrees/plan-merge/haive-plan-task'), randomUUID());
        fake.patch(schema.repositories, REPO, { storagePath: root });
        const url = '/' + REPO + '/plan/merge';
        const state = (await (await app.request(url)).json()) as { scratch: { scratchId: string } };
        const actual = await vi.importActual<typeof import('../src/lib/plan-mirror.js')>(
          '../src/lib/plan-mirror.js',
        );
        vi.mocked(discardUnownedPlanMerge).mockImplementationOnce(actual.discardUnownedPlanMerge);
        const waiting = Promise.withResolvers<void>();
        const stalled = () => {
          waiting.resolve();
          return new Promise(() => {});
        };
        h.add.mockImplementationOnce(async () => {
          if (stage === 'enqueue') return stalled();
          if (stage === 'offline') throw new Error('private redis details');
          return {
            waitUntilFinished: () => {
              if (stage === 'wait') return stalled();
              if (stage === 'blocked') return { discardBlocked: 'Please unlock the worktree.' };
              throw new Error('The checkout is busy at /private/repo');
            },
          };
        });
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const pending = app.request(url + '/unowned?scratchId=' + state.scratch.scratchId, {
          method: 'DELETE',
        });
        if (stage === 'enqueue' || stage === 'wait') {
          await waiting.promise;
          await vi.advanceTimersByTimeAsync(120_000);
        }
        const res =
          stage === 'wait' ? await Promise.race([pending, Promise.resolve(null)]) : await pending;
        expect(res?.status).toBe(status);
        const body = await res!.json();
        expect(body).toMatchObject({ code, error: expect.stringMatching(message) });
        expect(JSON.stringify(body)).not.toContain('private');
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ repositoryId: REPO, name: expect.any(String) }),
          expect.any(String),
        );
        expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private|checkout is busy/);
      } finally {
        warn.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('links the last failed holder of an unmarked answer across two imports', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'plan-merge-failures-'));
    try {
      await cp(template, root, { recursive: true });
      const scratch = path.join(root, '.haive/worktrees/plan-merge');
      git(root, 'worktree', 'add', '--detach', scratch);
      git(scratch, 'commit', '--allow-empty', '-m', 'answer');
      const repo = { source: 'local_path', writable: false, localPath: root, status: 'ready' };
      const alias = randomUUID();
      fake.patch(schema.repositories, REPO, repo);
      fake.insert(schema.repositories, { ...repo, id: alias, userId: USER });
      const task = { type: 'plan_merge', title: 'Merge', userId: USER, status: 'failed' };
      const old = randomUUID();
      const holder = randomUUID();
      fake.insert(schema.tasks, {
        ...task,
        id: old,
        repositoryId: alias,
        createdAt: new Date(1),
        completedAt: new Date(2),
      });
      fake.insert(schema.tasks, {
        ...task,
        id: holder,
        repositoryId: REPO,
        createdAt: new Date(3),
        completedAt: new Date(4),
      });
      const read = async (id: string) => (await app.request('/' + id + '/plan/merge')).json();
      const held = {
        failedMerge: { taskId: holder },
        scratch: { reason: 'plan_merge_failed', taskId: holder },
      };
      expect.soft(await read(REPO)).toMatchObject(held);
      expect(await read(alias)).toMatchObject({
        failedMerge: { taskId: old },
        scratch: { reason: 'plan_merge_shared' },
      });
      fake.patch(schema.tasks, old, { status: 'cancelled', completedAt: new Date(5) });
      expect(await read(REPO)).toMatchObject(held);
      expect(enqueueCancelJob).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('links an older failure hidden by a later completed merge when the folder is shared', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'plan-merge-hidden-'));
    try {
      await cp(template, root, { recursive: true });
      const scratch = path.join(root, '.haive/worktrees/plan-merge');
      git(root, 'worktree', 'add', '--detach', scratch);
      git(scratch, 'commit', '--allow-empty', '-m', 'answer');
      const repo = { source: 'local_path', writable: false, localPath: root, status: 'ready' };
      const alias = randomUUID();
      fake.patch(schema.repositories, REPO, repo);
      fake.insert(schema.repositories, { ...repo, id: alias, userId: USER });
      const task = { type: 'plan_merge', title: 'Merge', userId: USER };
      const failed = randomUUID();
      // The fake ignores orderBy, so rows go in newest first, as the real order reads them. The
      // other import's failure comes first, so only the repository filter keeps it out.
      fake.insert(schema.tasks, {
        ...task,
        id: randomUUID(),
        status: 'failed',
        repositoryId: alias,
        createdAt: new Date(7),
        completedAt: new Date(8),
      });
      fake.insert(schema.tasks, {
        ...task,
        id: randomUUID(),
        status: 'cancelled',
        repositoryId: alias,
        createdAt: new Date(5),
        completedAt: new Date(6),
      });
      fake.insert(schema.tasks, {
        ...task,
        id: randomUUID(),
        status: 'completed',
        repositoryId: REPO,
        createdAt: new Date(3),
        completedAt: new Date(4),
      });
      fake.insert(schema.tasks, {
        ...task,
        id: failed,
        status: 'failed',
        repositoryId: REPO,
        createdAt: new Date(1),
        completedAt: new Date(2),
      });
      const res = await app.request('/' + REPO + '/plan/merge');
      expect(await res.json()).toMatchObject({
        merge: null,
        failedMerge: { taskId: failed, status: 'failed' },
        scratch: { reason: 'plan_merge_shared' },
      });
      expect(enqueueCancelJob).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // An unmarked scratch: only task history can name its holder.
  it.each([
    [
      'a failure after a newer cancel',
      [
        ['failed', 1, 4],
        ['cancelled', 2, 3],
      ],
      'plan_merge_failed',
      0,
    ],
    [
      'a cancel of an older task',
      [
        ['cancelled', 1, 4],
        ['failed', 2, 3],
      ],
      'plan_merge_unowned',
      null,
    ],
    ['no conversation at all', [], null, null],
  ] as const)(
    'names the holder of an unmarked answer after %s',
    async (_name, history, code, named) => {
      const root = await mkdtemp(path.join(tmpdir(), 'plan-merge-legacy-'));
      const scratch = path.join(root, '.haive/worktrees/plan-merge');
      try {
        await cp(template, root, { recursive: true });
        git(root, 'worktree', 'add', '-q', '--detach', scratch);
        git(scratch, 'commit', '--allow-empty', '-qm', 'answer');
        fake.patch(schema.repositories, REPO, {
          localPath: root,
          source: 'local_path',
          writable: false,
        });
        const ids = history.map(() => randomUUID());
        history.forEach(([status, created, completed], i) =>
          fake.insert(schema.tasks, {
            id: ids[i],
            userId: USER,
            repositoryId: REPO,
            type: 'plan_merge',
            title: 'Merge',
            status,
            createdAt: new Date(created),
            completedAt: new Date(completed),
          }),
        );
        const res = await app.request('/' + REPO + '/plan/merge', { method: 'POST', body: '{}' });
        expect(enqueueCancelJob).not.toHaveBeenCalled();
        if (!code) {
          expect(res.status).toBe(201);
          return;
        }
        expect(res.status).toBe(409);
        const body = (await res.json()) as Record<string, unknown>;
        expect(body).toMatchObject({ code });
        expect(body.taskId).toBe(named === null ? undefined : ids[named]);
        if (code === 'plan_merge_unowned') {
          const url = '/' + REPO + '/plan/merge';
          const state = (await (await app.request(url)).json()) as {
            scratch: { scratchId: string };
          };
          expect(state.scratch).toMatchObject({ reason: code, scratchId: expect.any(String) });
          expect(body.error).toContain('Discard');
          const { scratchId } = state.scratch;
          const discard = () =>
            app.request(url + '/unowned?scratchId=' + scratchId, { method: 'DELETE' });
          vi.mocked(discardUnownedPlanMerge).mockResolvedValue(true);
          expect((await discard()).status).toBe(200);
          expect(discardUnownedPlanMerge).toHaveBeenCalledExactlyOnceWith({
            repositoryId: REPO,
            userId: USER,
            scratchId,
          });
          fake.patch(schema.tasks, ids[1]!, { status: 'running' });
          expect((await discard()).status).toBe(409);
          expect(discardUnownedPlanMerge).toHaveBeenCalledOnce();
          expect(enqueueCancelJob).not.toHaveBeenCalled();
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('refuses a scratch it cannot verify instead of failing the request', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'plan-merge-unverified-'));
    try {
      await cp(template, root, { recursive: true });
      await mkdir(path.join(root, '.haive/worktrees/plan-merge'), { recursive: true });
      await writeFile(path.join(root, '.haive/worktrees/plan-merge/.git'), 'gitdir: missing\n');
      fake.patch(schema.repositories, REPO, { storagePath: root });
      const res = await app.request('/' + REPO + '/plan/merge', { method: 'POST', body: '{}' });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: 'plan_merge_unverified',
        error: expect.stringContaining('git worktree list'),
      });
      expect(spawnPlanTask).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['committed', 'staged', 'open', 'idle', 'gone', 'landed', 'completed'])(
    'checks the %s scratch before starting',
    async (state) => {
      const root = await mkdtemp(path.join(tmpdir(), 'plan-merge-admission-'));
      const scratch = path.join(root, '.haive/worktrees/plan-merge');
      try {
        await cp(template, root, { recursive: true });
        if (state !== 'gone') git(root, 'worktree', 'add', '-q', '--detach', scratch);
        if (['committed', 'completed', 'landed'].includes(state))
          git(scratch, 'commit', '--allow-empty', '-qm', 'answer');
        if (state === 'landed') git(root, 'merge', '--ff-only', 'worktrees/plan-merge/HEAD');
        if (state === 'staged') {
          await writeFile(path.join(scratch, 'answer'), 'choice');
          git(scratch, 'add', 'answer');
        }
        if (state === 'open') {
          git(root, 'commit', '--allow-empty', '-qm', 'incoming');
          git(scratch, 'merge', '--no-ff', '--no-commit', 'main');
        }
        const id = randomUUID();
        fake.patch(schema.repositories, REPO, { storagePath: root });
        fake.insert(schema.tasks, {
          id,
          userId: USER,
          repositoryId: REPO,
          type: 'plan_merge',
          title: 'Merge',
          status: state === 'completed' ? 'completed' : 'failed',
          createdAt: new Date(),
          completedAt: new Date(),
        });
        const response = await app.request('/' + REPO + '/plan/merge', {
          method: 'POST',
          body: '{}',
        });
        if (state === 'completed') {
          expect(response.status).toBe(409);
          expect(await response.json()).toMatchObject({ code: 'plan_merge_unowned' });
        } else if (['idle', 'gone', 'landed'].includes(state)) {
          expect(response.status).toBe(201);
          expect(spawnPlanTask).toHaveBeenCalledOnce();
        } else {
          expect(response.status).toBe(409);
          expect(await response.json()).toMatchObject({
            code: 'plan_merge_failed',
            taskId: id,
            error: expect.stringMatching(new RegExp(id + '.*Retry or Cancel')),
          });
          expect(spawnPlanTask).not.toHaveBeenCalled();
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe.each(['save', 'pull'] as const)('snapshot %s admission', (kind) => {
  it('takes the fence and releases it before the mirror call', async () => {
    const res = await post(kind);
    expect(res.status).toBe(200);
    expect(mirror[kind]).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['fence-lock', 'fence-committed', 'mirror']);
  });

  it.each(['draining', 'maintenance'])(
    'answers 503 while %s, with no fence and no job',
    async (state) => {
      fresh.mockResolvedValue(state);
      const res = await post(kind);
      expect(res.status).toBe(503);
      expect(mirror[kind]).not.toHaveBeenCalled();
      expect(h.lock).not.toHaveBeenCalled();
    },
  );

  it('answers 503, not 409, when the state turns draining after the early check', async () => {
    fresh.mockResolvedValueOnce('normal').mockResolvedValue('draining');
    const res = await post(kind);
    expect(res.status).toBe(503);
    expect(mirror[kind]).not.toHaveBeenCalled();
  });

  it('answers 409 busy when the fence wait times out', async () => {
    vi.useFakeTimers();
    h.lock.mockImplementation(
      () =>
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(Object.assign(new Error('lock wait'), { code: '55P03' })), 1_000),
        ),
    );
    const outcome = post(kind);
    await vi.advanceTimersByTimeAsync(1_000);
    const res = await outcome;
    expect(res.status).toBe(409);
    expect(mirror[kind]).not.toHaveBeenCalled();
  });

  it('refuses while a merge conversation is open, before taking the fence', async () => {
    fake.insert(schema.tasks, {
      userId: USER,
      repositoryId: REPO,
      type: 'plan_merge',
      title: 't',
      status: 'running',
    });
    const res = await post(kind);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code?: string }).code).toBe('plan_merge_open');
    expect(h.lock).not.toHaveBeenCalled();
    expect(mirror[kind]).not.toHaveBeenCalled();
  });
});

it('passes the reviewed destination to the plan save queue', async () => {
  const pushApproval = '2'.repeat(64);
  const res = await app.request(`/${REPO}/plan/snapshot/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ push: true, pushApproval }),
  });
  expect(res.status).toBe(200);
  expect(savePlanMirror).toHaveBeenCalledWith({
    repositoryId: REPO,
    userId: USER,
    push: true,
    pushApproval,
  });
});
