import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Job } from 'bullmq';
import { eq, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { TASK_JOB_NAMES, type RepoResourceCleanupPayload } from '@haive/shared';

const h = vi.hoisted(() => ({
  db: undefined as unknown,
  workspaceRemovalFails: false,
  removed: [] as string[],
  killRepoIde: vi.fn(),
  killTaskIde: vi.fn(),
  killDdev: vi.fn(async () => 0),
  killApp: vi.fn(async () => 0),
  del: vi.fn(),
}));

vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const path = process.getBuiltinModule('node:path');
  process.env.REPO_STORAGE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-cleanup-'));
});

vi.mock('@haive/shared/fs-safe', async (original) => {
  const actual = await original<typeof import('@haive/shared/fs-safe')>();
  return {
    ...actual,
    removeNoFollow: async (...args: Parameters<typeof actual.removeNoFollow>) => {
      if (h.workspaceRemovalFails && args[1] === 'stuck-workspace')
        throw Object.assign(new Error('workspace removal refused'), { code: 'EACCES' });
      return actual.removeNoFollow(...args);
    },
  };
});

vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/sandbox/ide-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/ide-runner.js')>()),
  killRepoIdeRunner: h.killRepoIde,
  killTaskIdeContainers: h.killTaskIde,
}));
vi.mock('../src/redis.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/redis.js')>()),
  getRedis: () => ({ del: h.del }),
}));

vi.mock('../src/sandbox/docker-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/docker-runner.js')>()),
  defaultDockerRunner: {
    remove: async (ref: string) => {
      h.removed.push(ref);
      return { ok: true, stderr: '' };
    },
  },
}));
vi.mock('../src/sandbox/ddev-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/ddev-runner.js')>()),
  killTaskDdevRunners: h.killDdev,
}));
vi.mock('../src/sandbox/app-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/app-runner.js')>()),
  killTaskAppRunners: h.killApp,
}));

import { RunnerCollisionError, RunnerProbeError } from '../src/sandbox/runner-probe.js';
import { processTaskJob } from '../src/queues/task-queue.js';

const TEMPLATE = '00000000-0000-4000-8000-0000000000c1';

function cleanup(payload: Partial<RepoResourceCleanupPayload>) {
  const data: RepoResourceCleanupPayload = {
    userId: '00000000-0000-4000-8000-0000000000a1',
    repositoryId: '00000000-0000-4000-8000-0000000000b1',
    taskIds: ['00000000-0000-4000-8000-0000000000d1'],
    envTemplateIds: [TEMPLATE],
    storagePath: null,
    ...payload,
  };
  return processTaskJob({ name: TASK_JOB_NAMES.CLEANUP_REPO_RESOURCES, data } as unknown as Job);
}

afterAll(() => {
  rmSync(process.env.REPO_STORAGE_ROOT!, { recursive: true, force: true });
});

beforeEach(() => {
  h.workspaceRemovalFails = false;
  h.removed.length = 0;
  h.killRepoIde.mockReset().mockResolvedValue(true);
  h.killTaskIde.mockReset().mockResolvedValue(0);
  h.killDdev.mockReset().mockResolvedValue(0);
  h.killApp.mockReset().mockResolvedValue(0);
  h.del.mockReset().mockResolvedValue(1);
});

describe('repository resource cleanup', () => {
  it('removes the repository editor and its session even when the repo had no tasks', async () => {
    h.db = createFakeDb({ tasks: schema.tasks, envTemplates: schema.envTemplates }).db;
    await cleanup({ taskIds: [], envTemplateIds: [] });
    expect(h.killRepoIde).toHaveBeenCalledWith('00000000-0000-4000-8000-0000000000b1');
    expect(h.del).toHaveBeenCalledWith('ide:session:repo-00000000-0000-4000-8000-0000000000b1');
  });

  it('tears down every captured task editor despite an ordinary failure on the first', async () => {
    const fake = createFakeDb({ tasks: schema.tasks });
    h.db = fake.db;
    const taskIds = [
      '00000000-0000-4000-8000-0000000000d1',
      '00000000-0000-4000-8000-0000000000d2',
    ];
    for (const id of taskIds)
      fake.insert(schema.tasks, { id, status: 'failed', repositoryId: null });
    h.killTaskIde.mockRejectedValueOnce(new Error('other teardown error'));
    await cleanup({ taskIds, envTemplateIds: [] });
    expect(h.killTaskIde.mock.calls).toEqual(
      taskIds.map((id) => [
        id,
        h.db,
        { requireRemoval: true, onVolumeFailure: expect.any(Function) },
      ]),
    );
    for (const id of taskIds) expect(h.del).toHaveBeenCalledWith(`ide:session:${id}`);
  });

  it('removes the image of a template whose row went with its user', async () => {
    h.db = createFakeDb({ tasks: schema.tasks, envTemplates: schema.envTemplates }).db;
    await cleanup({ envImageTags: { [TEMPLATE]: 'haive-env:abc' } });
    expect(h.removed).toEqual(['haive-env:abc']);
  });

  it("reads the tag from the template's row while the row stands", async () => {
    const fake = createFakeDb({ tasks: schema.tasks, envTemplates: schema.envTemplates });
    fake.insert(schema.envTemplates, { id: TEMPLATE, imageTag: 'haive-env:current' });
    h.db = fake.db;
    await cleanup({ envImageTags: { [TEMPLATE]: 'haive-env:abc' } });
    expect(h.removed).toEqual(['haive-env:current']);
    expect(fake.rows(schema.envTemplates)).toHaveLength(0);
  });

  it('keeps an image whose captured tag another template has taken since', async () => {
    const fake = createFakeDb({ tasks: schema.tasks, envTemplates: schema.envTemplates });
    fake.insert(schema.envTemplates, {
      id: '00000000-0000-4000-8000-0000000000da',
      imageTag: 'haive-env-shop:latest',
    });
    h.db = fake.db;
    await cleanup({ envImageTags: { [TEMPLATE]: 'haive-env-shop:latest' } });
    expect(h.removed).toEqual([]);
    expect(fake.rows(schema.envTemplates)).toHaveLength(1);
  });

  it('keeps a captured template that a task outside the repository still links', async () => {
    const fake = createFakeDb({ tasks: schema.tasks, envTemplates: schema.envTemplates });
    fake.insert(schema.envTemplates, { id: TEMPLATE, imageTag: 'haive-env:current' });
    fake.insert(schema.tasks, {
      id: '00000000-0000-4000-8000-0000000000d9',
      envTemplateId: TEMPLATE,
    });
    h.db = fake.db;
    await cleanup({ envImageTags: { [TEMPLATE]: 'haive-env:abc' } });
    expect(h.removed).toEqual([]);
    expect(fake.rows(schema.envTemplates)).toHaveLength(1);
  });

  describe('its repo_cleanups row', () => {
    const ROW = '00000000-0000-4000-8000-0000000000e1';
    const OTHER = '00000000-0000-4000-8000-0000000000e2';

    function withRows() {
      const fake = createFakeDb({
        tasks: schema.tasks,
        envTemplates: schema.envTemplates,
        repoCleanups: schema.repoCleanups,
      });
      for (const id of [ROW, OTHER]) {
        fake.insert(schema.repoCleanups, {
          id,
          userId: '00000000-0000-4000-8000-0000000000a1',
          repositoryId: '00000000-0000-4000-8000-0000000000b1',
          kind: 'resources',
          payload: {},
        });
      }
      h.db = fake.db;
      return fake;
    }

    it.each(['repository', 'task'] as const)(
      'removes the workspace but retains the row after a %s volume-only failure',
      async (kind) => {
        const fake = withRows();
        const storagePath = path.join(process.env.REPO_STORAGE_ROOT!, 'owner', `volume-${kind}`);
        mkdirSync(storagePath, { recursive: true });
        if (kind === 'repository') h.killRepoIde.mockResolvedValueOnce(false);
        else
          h.killTaskIde.mockImplementationOnce(async (_id, _db, options) => {
            options.onVolumeFailure();
            return 0;
          });
        const payload = { storagePath, cleanupId: ROW, envTemplateIds: [] };
        await cleanup(payload);
        expect(existsSync(storagePath)).toBe(false);
        expect(fake.rows(schema.repoCleanups).map((row) => row.id)).toEqual([ROW, OTHER]);
        await cleanup(payload);
        expect(fake.rows(schema.repoCleanups).map((row) => row.id)).toEqual([OTHER]);
      },
    );

    it.each(['ddev', 'app', 'editor'] as const)(
      'keeps the workspace and row after an ordinary %s teardown failure, then retries',
      async (kind) => {
        const fake = withRows();
        const storagePath = path.join(process.env.REPO_STORAGE_ROOT!, 'owner', 'repo');
        mkdirSync(storagePath, { recursive: true });
        const file = path.join(storagePath, 'open-file');
        writeFileSync(file, 'kept');
        const fail = kind === 'ddev' ? h.killDdev : kind === 'app' ? h.killApp : h.killTaskIde;
        fail.mockRejectedValueOnce(new Error('teardown refused'));
        const payload = {
          storagePath,
          cleanupId: ROW,
          envTemplateIds: [],
          taskIds: ['first', 'second'],
        };
        await cleanup(payload);
        expect(existsSync(file)).toBe(true);
        expect(fake.rows(schema.repoCleanups).map((row) => row.id)).toEqual([ROW, OTHER]);
        expect(h.killApp).toHaveBeenCalledWith('second');
        expect(h.killTaskIde).toHaveBeenCalledTimes(2);
        await cleanup(payload);
        expect(existsSync(storagePath)).toBe(false);
        expect(fake.rows(schema.repoCleanups).map((row) => row.id)).toEqual([OTHER]);
      },
    );

    it.each(['ddev', 'app'] as const)(
      'keeps the workspace and refunds a %s probe failure',
      async (kind) => {
        const fake = withRows();
        const storagePath = path.join(process.env.REPO_STORAGE_ROOT!, 'owner', 'probe-repo');
        mkdirSync(storagePath, { recursive: true });
        const error = new RunnerProbeError('runner', new Error('unavailable'));
        (kind === 'ddev' ? h.killDdev : h.killApp).mockRejectedValueOnce(error);
        const claim = new Date();
        await fake.db
          .update(schema.repoCleanups)
          .set({ attempts: 2, lastEnqueuedAt: claim })
          .where(eq(schema.repoCleanups.id, ROW));
        await expect(
          cleanup({
            storagePath,
            cleanupId: ROW,
            claimStamp: claim.toISOString(),
            envTemplateIds: [],
          }),
        ).rejects.toBe(error);
        expect(existsSync(storagePath)).toBe(true);
        expect(fake.rows(schema.repoCleanups)).toHaveLength(2);
        expect(fake.rows(schema.repoCleanups)[0]!.lastEnqueuedAt).toEqual(
          new Date(claim.getTime() + 1),
        );
        await cleanup({ storagePath, cleanupId: ROW, envTemplateIds: [] });
        expect(existsSync(storagePath)).toBe(false);
      },
    );

    it('keeps its row after workspace removal fails and finishes on a later pass', async () => {
      const fake = withRows();
      const storagePath = path.join(process.env.REPO_STORAGE_ROOT!, 'owner', 'stuck-workspace');
      mkdirSync(storagePath, { recursive: true });
      const file = path.join(storagePath, 'open-file');
      writeFileSync(file, 'kept');
      const payload = { storagePath, cleanupId: ROW, envTemplateIds: [], taskIds: [] };
      h.workspaceRemovalFails = true;
      await cleanup(payload);
      expect(existsSync(file)).toBe(true);
      expect(fake.rows(schema.repoCleanups).map((row) => row.id)).toEqual([ROW, OTHER]);
      h.workspaceRemovalFails = false;
      await cleanup(payload);
      expect(existsSync(storagePath)).toBe(false);
      expect(fake.rows(schema.repoCleanups).map((row) => row.id)).toEqual([OTHER]);
      await cleanup(payload);
      expect(fake.rows(schema.repoCleanups).map((row) => row.id)).toEqual([OTHER]);
    });

    it('is deleted once the cleanup has run, and only that row', async () => {
      const fake = withRows();
      await cleanup({ taskIds: [], envTemplateIds: [], cleanupId: ROW });
      expect(fake.rows(schema.repoCleanups).map((r) => r.id)).toEqual([OTHER]);
    });

    it('keeps the row for a bounded volume retry while completing other cleanup', async () => {
      const fake = withRows();
      const claim = new Date('2026-11-13T08:00:00.000Z');
      await fake.db
        .update(schema.repoCleanups)
        .set({ attempts: 3, lastEnqueuedAt: claim })
        .where(eq(schema.repoCleanups.id, ROW));
      const payload = {
        cleanupId: ROW,
        claimStamp: claim.toISOString(),
        envImageTags: { [TEMPLATE]: 'haive-env:abc' },
      };
      h.killRepoIde.mockResolvedValueOnce(false);

      await cleanup(payload);

      expect(h.killTaskIde).toHaveBeenCalledOnce();
      expect(h.removed).toEqual(['haive-env:abc']);
      expect(h.del).toHaveBeenCalledWith('ide:session:repo-00000000-0000-4000-8000-0000000000b1');
      expect(fake.rows(schema.repoCleanups)[0]).toMatchObject({
        id: ROW,
        attempts: 3,
        lastEnqueuedAt: claim,
      });
      await cleanup(payload);
      expect(h.killRepoIde).toHaveBeenCalledTimes(2);
      expect(fake.rows(schema.repoCleanups).map((row) => row.id)).toEqual([OTHER]);
    });

    it('keeps the row for a failed task volume even after another task succeeds', async () => {
      const fake = withRows();
      const taskIds = [
        '00000000-0000-4000-8000-0000000000d1',
        '00000000-0000-4000-8000-0000000000d2',
      ];
      const claim = new Date('2026-11-13T08:00:00.000Z');
      await fake.db
        .update(schema.repoCleanups)
        .set({ attempts: 3, lastEnqueuedAt: claim })
        .where(eq(schema.repoCleanups.id, ROW));
      const payload = { taskIds, cleanupId: ROW, claimStamp: claim.toISOString() };
      h.killTaskIde.mockImplementationOnce(async (_id, _db, options) => {
        options.onVolumeFailure();
        return 0;
      });
      await cleanup(payload);
      expect(h.killTaskIde).toHaveBeenCalledTimes(2);
      for (const id of taskIds) expect(h.del).toHaveBeenCalledWith(`ide:session:${id}`);
      expect(fake.rows(schema.repoCleanups)[0]).toMatchObject({
        id: ROW,
        attempts: 3,
        lastEnqueuedAt: claim,
      });
      await cleanup(payload);
      expect(fake.rows(schema.repoCleanups).map((row) => row.id)).toEqual([OTHER]);
    });

    it.each(['repository', 'task'])(
      'keeps the %s editor session and refunds an unreadable probe until retry',
      async (kind) => {
        const taskId = '00000000-0000-4000-8000-0000000000d1';
        const isTask = kind === 'task';
        const session = isTask ? taskId : 'repo-00000000-0000-4000-8000-0000000000b1';
        const fake = withRows();
        const claim = new Date('2026-11-13T08:00:00.000Z');
        await fake.db
          .update(schema.repoCleanups)
          .set({
            attempts: 3,
            lastEnqueuedAt: claim,
            createdAt: new Date(claim.getTime() - 60 * 60_000),
          })
          .where(eq(schema.repoCleanups.id, ROW));
        const error = new RunnerProbeError('fixture-editor', new Error('daemon unavailable'));
        (isTask ? h.killTaskIde : h.killRepoIde).mockRejectedValueOnce(error);
        const payload = {
          taskIds: isTask ? [taskId] : [],
          envTemplateIds: [],
          cleanupId: ROW,
          claimStamp: claim.toISOString(),
        };

        await expect(cleanup(payload)).rejects.toBe(error);

        expect(h.del).not.toHaveBeenCalledWith(`ide:session:${session}`);
        expect(fake.rows(schema.repoCleanups).map((row) => row.id)).toEqual([ROW, OTHER]);
        const [kept] = fake.rows(schema.repoCleanups);
        expect(new PgDialect().sqlToQuery(kept!.attempts as SQL).sql).toBe(
          'greatest("repo_cleanups"."attempts" - 1, 0)',
        );
        expect(kept!.lastEnqueuedAt).toEqual(new Date(claim.getTime() + 1));

        await cleanup(payload);
        expect(h.del).toHaveBeenCalledWith(`ide:session:${session}`);
        expect(fake.rows(schema.repoCleanups).map((row) => row.id)).toEqual([OTHER]);
      },
    );

    it('reports the first probe error and keeps every unresolved session', async () => {
      withRows();
      const taskIds = [
        '00000000-0000-4000-8000-0000000000d1',
        '00000000-0000-4000-8000-0000000000d2',
      ];
      const first = new RunnerProbeError('first-editor', new Error('listing timed out'));
      h.killTaskIde
        .mockRejectedValueOnce(first)
        .mockRejectedValueOnce(new RunnerProbeError('second-editor', new Error('daemon down')));
      await expect(cleanup({ taskIds, cleanupId: ROW })).rejects.toBe(first);
      expect(h.killTaskIde).toHaveBeenCalledTimes(2);
      for (const id of taskIds) expect(h.del).not.toHaveBeenCalledWith(`ide:session:${id}`);
    });

    it('keeps the session and row on unknown teardown without a sweep claim', async () => {
      const fake = withRows();
      const error = new RunnerProbeError('fixture-editor', new Error('listing timed out'));
      h.killRepoIde.mockRejectedValueOnce(error);

      await expect(cleanup({ taskIds: [], envTemplateIds: [], cleanupId: ROW })).rejects.toBe(
        error,
      );

      expect(h.del).not.toHaveBeenCalled();
      expect(fake.rows(schema.repoCleanups).map((row) => row.id)).toEqual([ROW, OTHER]);
    });

    it('clears the session and retains the row after a repository editor collision', async () => {
      const fake = withRows();
      h.killRepoIde.mockRejectedValueOnce(new RunnerCollisionError('fixture-editor'));

      await expect(
        cleanup({ taskIds: [], envTemplateIds: [], cleanupId: ROW }),
      ).resolves.toBeUndefined();

      expect(h.del).toHaveBeenCalledTimes(1);
      expect(fake.rows(schema.repoCleanups).map((row) => row.id)).toEqual([ROW, OTHER]);
      await cleanup({ taskIds: [], envTemplateIds: [], cleanupId: ROW });
      expect(fake.rows(schema.repoCleanups).map((row) => row.id)).toEqual([OTHER]);
    });

    it('is kept when the cleanup throws', async () => {
      const fake = withRows();
      h.killRepoIde.mockRejectedValue(new Error('x'));
      h.del.mockImplementation(() => {
        throw new Error('redis gone');
      });
      await expect(cleanup({ taskIds: [], envTemplateIds: [], cleanupId: ROW })).rejects.toThrow();
      expect(fake.rows(schema.repoCleanups)).toHaveLength(2);
    });

    it('is not needed by a payload queued before the table existed', async () => {
      const fake = withRows();
      await cleanup({ taskIds: [], envTemplateIds: [] });
      expect(fake.rows(schema.repoCleanups)).toHaveLength(2);
    });
  });

  describe('its finished upload archive', () => {
    const USER = '00000000-0000-4000-8000-0000000000a1';
    const REPO = '00000000-0000-4000-8000-0000000000b1';
    const OTHER = '00000000-0000-4000-8000-0000000000b2';
    const dir = () => path.join(process.env.REPO_STORAGE_ROOT!, '_uploads', USER);
    const put = (name: string) => {
      mkdirSync(dir(), { recursive: true });
      const file = path.join(dir(), name);
      writeFileSync(file, 'bytes');
      return file;
    };

    beforeEach(() => {
      rmSync(dir(), { recursive: true, force: true });
      h.db = createFakeDb({ tasks: schema.tasks, envTemplates: schema.envTemplates }).db;
    });

    it.each(['task', 'repository'])(
      'keeps the workspace while the %s editor probe is unresolved',
      async (kind) => {
        const first = '00000000-0000-4000-8000-0000000000d1';
        const second = '00000000-0000-4000-8000-0000000000d2';
        const storagePath = path.join(process.env.REPO_STORAGE_ROOT!, USER, REPO);
        mkdirSync(storagePath, { recursive: true });
        const upload = put(`${REPO}.zip`);
        const error = new RunnerProbeError('first-editor', new Error('listing timed out'));
        const session = kind === 'task' ? first : `repo-${REPO}`;
        (kind === 'task' ? h.killTaskIde : h.killRepoIde).mockRejectedValueOnce(error);
        const file = path.join(storagePath, 'open-file');
        writeFileSync(file, 'work in progress');

        await expect(
          cleanup({
            taskIds: [first, second],
            envImageTags: { [TEMPLATE]: 'haive-env:abc' },
            storagePath,
          }),
        ).rejects.toBe(error);

        expect(h.del).not.toHaveBeenCalledWith(`ide:session:${session}`);
        expect(h.killDdev).toHaveBeenCalledWith(second);
        expect(h.killApp).toHaveBeenCalledWith(second);
        expect(h.killTaskIde).toHaveBeenCalledWith(second, h.db, {
          requireRemoval: true,
          onVolumeFailure: expect.any(Function),
        });
        expect(h.del).toHaveBeenCalledWith(`ide:session:${second}`);
        expect(h.removed).toEqual(['haive-env:abc']);
        expect(existsSync(upload)).toBe(false);
        expect(existsSync(file)).toBe(true);

        await cleanup({ taskIds: [first, second], storagePath });
        expect(existsSync(storagePath)).toBe(false);
      },
    );

    it.each(['zip', 'tar', 'tar.gz'])('is removed for .%s', async (ext) => {
      const file = put(`${REPO}.${ext}`);
      await cleanup({ taskIds: [], envTemplateIds: [] });
      expect(existsSync(file)).toBe(false);
    });

    it('leaves every other name in the directory', async () => {
      const kept = [
        put(`${OTHER}.zip`),
        put('db-00000000-0000-4000-8000-0000000000f1.sql'),
        put(`${REPO}.zip.partial`),
        put('notification-sound.mp3'),
      ];
      put(`${REPO}.zip`);
      await cleanup({ taskIds: [], envTemplateIds: [] });
      for (const file of kept) expect(existsSync(file)).toBe(true);
    });

    it('is fine when no archive is there', async () => {
      await expect(cleanup({ taskIds: [], envTemplateIds: [] })).resolves.toBeUndefined();
    });

    it('does not fail the job or keep its row when a removal fails', async () => {
      const fake = createFakeDb({
        tasks: schema.tasks,
        envTemplates: schema.envTemplates,
        repoCleanups: schema.repoCleanups,
      });
      const ROW = '00000000-0000-4000-8000-0000000000e9';
      fake.insert(schema.repoCleanups, {
        id: ROW,
        userId: USER,
        repositoryId: REPO,
        kind: 'resources',
        payload: {},
      });
      h.db = fake.db;
      const stuck = path.join(dir(), `${REPO}.zip`);
      mkdirSync(stuck, { recursive: true });
      writeFileSync(path.join(stuck, 'x'), 'x');
      await cleanup({ taskIds: [], envTemplateIds: [], cleanupId: ROW });
      expect(fake.rows(schema.repoCleanups)).toHaveLength(0);
    });
  });
});
