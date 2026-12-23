import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDatabase,
  ROOT_CLAIM_STALE_MS,
  schema,
  UPGRADE_JOURNAL_DDL,
  type Database,
} from '@haive/database';

const url = process.env.MAINTENANCE_API_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/maintenance_api_test'))
  throw new Error('Use a dedicated maintenance_api_test database for maintenance route tests');

const ADMIN = '00000000-0000-4000-8000-0000000000a1';
const OWNER = '00000000-0000-4000-8000-0000000000a2';
const KEY = '11'.repeat(32);

const h = vi.hoisted(() => ({
  db: undefined as unknown,
  state: 'normal' as string,
  stateKeys: [] as string[],
  spawn: undefined as unknown as ReturnType<typeof vi.fn>,
  actor: { id: '00000000-0000-4000-8000-0000000000a1', role: 'admin' },
  stall: null as ((real: unknown) => unknown) | null,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  h.spawn = vi.fn();
  return { ...real, spawn: h.spawn };
});
vi.mock('../src/db.js', () => ({ getDb: () => (h.stall ? h.stall(h.db) : h.db) }));
vi.mock('../src/queues.js', () => ({ getTaskQueue: () => ({ add: async () => undefined }) }));
vi.mock('../src/lib/sandbox-kill.js', () => ({
  killTaskSandboxes: async () => ({ killed: 0, killConfirmed: true }),
}));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', h.actor.id);
    c.set('userRole', h.actor.role);
    await next();
  },
  requireAdmin: async (_c: unknown, next: () => unknown) => next(),
}));
vi.mock('@haive/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared')>()),
  configService: {
    getEncryptionKey: async () => KEY,
    getFresh: async (key: string) => {
      h.stateKeys.push(key);
      return h.state;
    },
  },
}));

import { Hono } from 'hono';
import { CONFIG_KEYS, encryptEmail } from '@haive/shared';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { BLOCKING_LIST_CAP, maintenanceRoutes } from '../src/routes/maintenance.js';
import { findAdminPausedTaskIds } from '../src/routes/tasks/_helpers.js';
import { taskRoutes } from '../src/routes/tasks/index.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const TYPE = 'maintenance-route-test';
const BLIND_INDEXES = ['maintenance-route-test-admin', 'maintenance-route-test-owner'];

const app = new Hono<AppEnv>();
app.onError(errorHandler);
app.route('/admin/maintenance', maintenanceRoutes);
app.route('/tasks', taskRoutes);

interface Blocking {
  tasks: {
    id: string;
    hasLiveCli: boolean;
    currentStepStatus: string | null;
    pausedAt: string | null;
    pausedByAdmin: boolean;
    budgetParkedAt: string | null;
    ownerId: string | null;
    ownerEmail: string | null;
  }[];
  jobs: {
    kind: string;
    id: string;
    name: string;
    status: string;
    updatedAt: string;
    ownerId: string | null;
    ownerName: string | null;
    ownerEmail: string | null;
  }[];
  parked: Blocking['tasks'];
  parkedCapped: boolean;
  viewerId: string;
  total: number;
  capped: boolean;
}

const blocking = async (): Promise<Blocking> => {
  const res = await app.request('/admin/maintenance/blocking');
  expect(res.status).toBe(200);
  return (await res.json()) as Blocking;
};
const act = (taskId: string, action: 'pause' | 'resume' | 'stop') =>
  app.request(`/admin/maintenance/tasks/${taskId}/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action }),
  });

describe.skipIf(!url)('maintenance routes on Postgres', () => {
  let db: Database;
  let repositoryId: string;

  const task = async (over: Partial<typeof schema.tasks.$inferInsert> = {}) => {
    const [row] = await db
      .insert(schema.tasks)
      .values({
        userId: OWNER,
        repositoryId,
        type: TYPE,
        title: 'Task',
        status: 'running',
        ...over,
      })
      .returning();
    return row!;
  };
  const run = async (
    taskId: string,
    over: Partial<typeof schema.cliInvocations.$inferInsert> = {},
  ) => {
    const [row] = await db
      .insert(schema.cliInvocations)
      .values({ taskId, mode: 'cli', prompt: 'work', ...over })
      .returning();
    return row!;
  };
  const events = (taskId: string, eventType: string) =>
    db
      .select()
      .from(schema.taskEvents)
      .where(and(eq(schema.taskEvents.taskId, taskId), eq(schema.taskEvents.eventType, eventType)));
  const audits = (taskId: string, action: string) =>
    db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.targetId, taskId), eq(schema.auditEvents.action, action)));

  const refuseAuditInserts = async () => {
    await db.execute(
      sql.raw(
        "CREATE OR REPLACE FUNCTION refuse_audit_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit insert refused'; END $$;",
      ),
    );
    await db.execute(
      sql.raw(
        'CREATE TRIGGER refuse_audit_insert BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION refuse_audit_insert();',
      ),
    );
  };
  const allowAuditInserts = async () => {
    await db.execute(sql.raw('DROP TRIGGER IF EXISTS refuse_audit_insert ON audit_events;'));
    await db.execute(sql.raw('DROP FUNCTION IF EXISTS refuse_audit_insert();'));
  };

  const repository = async (status: 'cloning' | 'ready' | 'error', name: string, at?: Date) => {
    const [row] = await db
      .insert(schema.repositories)
      .values({
        userId: OWNER,
        name,
        source: 'local_path',
        status,
        ...(at ? { updatedAt: at } : {}),
      })
      .returning();
    return row!;
  };
  const bundle = async (
    repositoryId: string,
    status: 'active' | 'syncing' | 'failed',
    name: string,
    at?: Date,
  ) => {
    const [row] = await db
      .insert(schema.customBundles)
      .values({
        userId: OWNER,
        repositoryId,
        name,
        sourceType: 'git',
        storageRoot: '/bundles/blocking-test',
        status,
        ...(at ? { updatedAt: at } : {}),
      })
      .returning();
    return row!;
  };
  const provider = async (
    build: 'idle' | 'building' | 'ready' | 'failed',
    provision: 'idle' | 'provisioning' | 'ready' | 'failed',
    label: string,
    at?: Date,
  ) => {
    const [row] = await db
      .insert(schema.cliProviders)
      .values({
        userId: OWNER,
        name: 'claude-code',
        label,
        sandboxImageBuildStatus: build,
        modelProvisionStatus: provision,
        ...(at ? { updatedAt: at } : {}),
      })
      .returning();
    return row!;
  };

  const clean = async () => {
    await db.delete(schema.tasks).where(eq(schema.tasks.type, TYPE));
    await db.delete(schema.repositories).where(eq(schema.repositories.userId, OWNER));
    await db.delete(schema.cliProviders).where(eq(schema.cliProviders.userId, OWNER));
    await db.delete(schema.auditEvents).where(eq(schema.auditEvents.actorUserId, ADMIN));
  };

  beforeAll(async () => {
    db = createDatabase(url as string);
    h.db = db;
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, BLIND_INDEXES[0]!));
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, BLIND_INDEXES[1]!));
    await db.insert(schema.users).values([
      {
        id: ADMIN,
        emailEncrypted: encryptEmail('admin@maintenance.test', KEY),
        emailBlindIndex: BLIND_INDEXES[0]!,
        passwordHash: 'not-real',
        role: 'admin',
      },
      {
        id: OWNER,
        emailEncrypted: encryptEmail('owner@maintenance.test', KEY),
        emailBlindIndex: BLIND_INDEXES[1]!,
        passwordHash: 'not-real',
        role: 'user',
        name: 'Owner Name',
      },
    ]);
  });

  beforeEach(async () => {
    h.actor = { id: ADMIN, role: 'admin' };
    h.state = 'normal';
    h.stateKeys = [];
    await clean();
    repositoryId = (await repository('ready', 'task-fixture')).id;
  });

  afterEach(async () => {
    await allowAuditInserts();
  });

  afterAll(async () => {
    await clean();
    for (const index of BLIND_INDEXES) {
      await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, index));
    }
    await db.$client.end({ timeout: 5 });
  });

  describe('GET /blocking, the current step for Stop', () => {
    it.each([
      { state: 'normal', taskStatus: 'running', list: 'tasks' },
      { state: 'maintenance', taskStatus: 'waiting_user', list: 'parked' },
    ] as const)(
      'returns the current round status in $list, retaining tasks without a current row',
      async ({ state, taskStatus, list }) => {
        h.state = state;
        const current = await task({
          status: taskStatus,
          currentStepId: 'implement',
          currentRound: 1,
        });
        const missing = await task({
          status: taskStatus,
          currentStepId: 'missing',
          currentRound: 1,
        });
        await db.insert(schema.taskSteps).values([
          {
            taskId: current.id,
            stepId: 'implement',
            stepIndex: 0,
            title: 'Old round',
            round: 0,
            status: 'done',
          },
          {
            taskId: current.id,
            stepId: 'implement',
            stepIndex: 0,
            title: 'Current',
            round: 1,
            status: 'pending',
          },
          {
            taskId: current.id,
            stepId: 'later',
            stepIndex: 1,
            title: 'Future',
            round: 1,
            status: 'pending',
          },
          {
            taskId: missing.id,
            stepId: 'missing',
            stepIndex: 0,
            title: 'Old round only',
            round: 0,
            status: 'running',
          },
        ]);
        const rows = (await blocking())[list];
        expect(rows.filter((r) => r.id === current.id)).toHaveLength(1);
        expect(rows.find((r) => r.id === current.id)?.currentStepStatus).toBe('pending');
        expect(rows.find((r) => r.id === missing.id)?.currentStepStatus).toBeNull();
      },
    );
  });

  describe('GET /blocking, the live CLI', () => {
    it('counts a run that started and not a run the pause held back', async () => {
      const started = await task();
      await run(started.id, { startedAt: new Date() });
      const heldBack = await task();
      await run(heldBack.id, { startedAt: null });
      const idle = await task({ status: 'waiting_user' });

      const byId = new Map((await blocking()).tasks.map((t) => [t.id, t.hasLiveCli]));
      expect(byId.get(started.id)).toBe(true);
      expect(byId.get(heldBack.id)).toBe(false);
      expect(byId.get(idle.id)).toBe(false);
    });

    it('says which task its budget holds', async () => {
      const held = await task({ budgetParkedAt: new Date() });
      const free = await task();

      const byId = new Map((await blocking()).tasks.map((t) => [t.id, t.budgetParkedAt]));
      expect(byId.get(held.id)).toEqual(expect.any(String));
      expect(byId.get(free.id)).toBeNull();
    });

    it('counts a task with one started run beside a held-back one', async () => {
      const mixed = await task();
      await run(mixed.id, { startedAt: new Date() });
      await run(mixed.id, { startedAt: null });

      expect((await blocking()).tasks.find((t) => t.id === mixed.id)?.hasLiveCli).toBe(true);
    });

    it('does not count a run that ended or was superseded', async () => {
      const ended = await task();
      await run(ended.id, { startedAt: new Date(), endedAt: new Date() });
      const superseded = await task();
      await run(superseded.id, { startedAt: new Date(), supersededAt: new Date() });

      const byId = new Map((await blocking()).tasks.map((t) => [t.id, t.hasLiveCli]));
      expect(byId.get(ended.id)).toBe(false);
      expect(byId.get(superseded.id)).toBe(false);
    });
  });

  describe('GET /blocking, a dead task', () => {
    it('leaves a dead task out of the list and the count, whatever status it died in', async () => {
      const alive = await task();
      const parked = await task({ status: 'waiting_user' });
      for (const status of [
        'created',
        'queued',
        'running',
        'waiting_user',
        'waiting_pr',
      ] as const) {
        await task({ status, deadAt: new Date() });
      }

      const body = await blocking();
      expect(body.tasks.map((t) => t.id).sort()).toEqual([alive.id, parked.id].sort());
      expect(body.total).toBe(2);
    });

    it('still lists a task whose dead_reason outlived its dead_at', async () => {
      const revived = await task({ deadAt: null, deadReason: 'a step was missing once' });

      expect((await blocking()).tasks.map((t) => t.id)).toEqual([revived.id]);
    });

    it('names the owner of a task it lists', async () => {
      const alive = await task();

      const listed = (await blocking()).tasks.find((t) => t.id === alive.id);
      expect(listed?.ownerEmail).toBe('owner@maintenance.test');
    });
  });

  describe('GET /blocking, a draft that never started', () => {
    it('leaves a created task out of the list and the count, and keeps a queued one', async () => {
      await task({ status: 'created' });
      const queued = await task({ status: 'queued' });

      const body = await blocking();
      expect(body.tasks.map((t) => t.id)).toEqual([queued.id]);
      expect(body.total).toBe(1);
    });
  });

  describe('GET /blocking, the background jobs', () => {
    const at = (second: number) => new Date(Date.UTC(2026, 9, 16, 10, 0, second));

    it('lists a repository that is cloning, a bundle that is syncing and a provider that is building or provisioning, newest first', async () => {
      const host = await repository('ready', 'host repo');
      const syncing = await bundle(host.id, 'syncing', 'syncing bundle', at(10));
      const cloning = await repository('cloning', 'cloning repo', at(20));
      const building = await provider('building', 'idle', 'building provider', at(30));
      const provisioning = await provider('idle', 'provisioning', 'provisioning provider', at(40));

      const { jobs } = await blocking();

      expect(
        jobs.map(({ kind, id, name, status, updatedAt }) => ({
          kind,
          id,
          name,
          status,
          updatedAt,
        })),
      ).toEqual([
        {
          kind: 'cli_provider',
          id: provisioning.id,
          name: 'provisioning provider',
          status: 'provisioning',
          updatedAt: at(40).toISOString(),
        },
        {
          kind: 'cli_provider',
          id: building.id,
          name: 'building provider',
          status: 'building',
          updatedAt: at(30).toISOString(),
        },
        {
          kind: 'repository',
          id: cloning.id,
          name: 'cloning repo',
          status: 'cloning',
          updatedAt: at(20).toISOString(),
        },
        {
          kind: 'bundle',
          id: syncing.id,
          name: 'syncing bundle',
          status: 'syncing',
          updatedAt: at(10).toISOString(),
        },
      ]);
    });

    it.each(['cloning', 'ready'] as const)(
      'lists a %s repository with pending preparation and stops listing it when settled',
      async (status) => {
        const repo = await repository(status, 'preparing repo');
        await db
          .update(schema.repositories)
          .set({ refreshPending: true })
          .where(eq(schema.repositories.id, repo.id));
        expect((await blocking()).jobs).toMatchObject([
          { kind: 'repository', id: repo.id, status: 'pending preparation' },
        ]);
        await db
          .update(schema.repositories)
          .set({ refreshPending: false, status: 'ready' })
          .where(eq(schema.repositories.id, repo.id));
        expect((await blocking()).jobs).toEqual([]);
      },
    );

    describe('a live root claim', () => {
      const claim = async (id: string, ageMs: number, kind: string | null = 'mutation') => {
        await db
          .update(schema.repositories)
          .set({
            rootClaimedAt: new Date(Date.now() - ageMs),
            rootClaimKind: kind,
            rootClaimOwner: 'test-owner',
          })
          .where(eq(schema.repositories.id, id));
      };

      it('lists a ready repository with a live claim, owner named, and counts it', async () => {
        const repo = await repository('ready', 'claimed repo');
        await claim(repo.id, 1000);

        const body = await blocking();

        expect(body.jobs).toMatchObject([
          {
            kind: 'repository',
            id: repo.id,
            status: 'checkout in use (file change)',
            ownerId: OWNER,
            ownerName: 'Owner Name',
            ownerEmail: 'owner@maintenance.test',
          },
        ]);
        expect(body.jobs[0]).not.toHaveProperty('rootClaimKind');
        expect(body.total).toBe(1);
      });

      it('words a claim without a kind as a reset', async () => {
        const repo = await repository('ready', 'legacy claim');
        await claim(repo.id, 1000, null);
        expect((await blocking()).jobs).toMatchObject([{ status: 'checkout in use (reset)' }]);
      });

      it('leaves out a stale claim and a released one', async () => {
        const stale = await repository('ready', 'stale claim');
        await claim(stale.id, ROOT_CLAIM_STALE_MS + 60_000);
        const released = await repository('ready', 'released claim');
        await claim(released.id, 1000);
        await db
          .update(schema.repositories)
          .set({ rootClaimedAt: null, rootClaimKind: null, rootClaimOwner: null })
          .where(eq(schema.repositories.id, released.id));

        const body = await blocking();

        expect(body.jobs).toEqual([]);
        expect(body.total).toBe(0);
      });

      it('keeps cloning for a cloning repository that also holds a claim', async () => {
        const repo = await repository('cloning', 'cloning claimed');
        await claim(repo.id, 1000);
        expect((await blocking()).jobs).toMatchObject([{ id: repo.id, status: 'cloning' }]);
      });

      it('keeps pending preparation for a repository that also holds a claim', async () => {
        const repo = await repository('ready', 'preparing claimed');
        await db
          .update(schema.repositories)
          .set({ refreshPending: true })
          .where(eq(schema.repositories.id, repo.id));
        await claim(repo.id, 1000);
        expect((await blocking()).jobs).toMatchObject([
          { id: repo.id, status: 'pending preparation' },
        ]);
      });
    });

    it('names the owner of each, as it does for a task', async () => {
      const host = await repository('cloning', 'cloning repo');
      await bundle(host.id, 'syncing', 'syncing bundle');
      await provider('building', 'idle', 'building provider');

      const { jobs } = await blocking();

      expect(jobs).toHaveLength(3);
      for (const job of jobs) {
        expect(job).toMatchObject({
          ownerId: OWNER,
          ownerName: 'Owner Name',
          ownerEmail: 'owner@maintenance.test',
        });
      }
    });

    it('leaves out the ones that finished', async () => {
      const host = await repository('ready', 'ready repo');
      await repository('error', 'failed repo');
      await bundle(host.id, 'active', 'active bundle');
      await bundle(host.id, 'failed', 'failed bundle');
      await provider('idle', 'idle', 'idle provider');
      await provider('ready', 'ready', 'ready provider');
      await provider('failed', 'failed', 'failed provider');

      const body = await blocking();

      expect(body.jobs).toEqual([]);
      expect(body.total).toBe(0);
    });

    it('lists a provider once when its image is building and its model is provisioning', async () => {
      const both = await provider('building', 'provisioning', 'busy provider');

      const { jobs } = await blocking();

      expect(jobs.map(({ id, status }) => ({ id, status }))).toEqual([
        { id: both.id, status: 'building + provisioning' },
      ]);
    });

    it('counts them in the total beside the tasks, and keeps the capped flag for the tasks list', async () => {
      await task();
      await repository('cloning', 'cloning repo');
      await provider('building', 'idle', 'building provider');

      const body = await blocking();

      expect(body.tasks).toHaveLength(1);
      expect(body.jobs).toHaveLength(2);
      expect(body.total).toBe(3);
      expect(body.capped).toBe(false);
    });
  });

  describe('GET /blocking, at the cap', () => {
    it.each([
      { seeded: BLOCKING_LIST_CAP, capped: false },
      { seeded: BLOCKING_LIST_CAP + 1, capped: true },
    ])(
      'with $seeded blocking tasks, lists the cap of them and says capped is $capped',
      async ({ seeded, capped }) => {
        await db.insert(schema.tasks).values(
          Array.from({ length: seeded }, (_, i) => ({
            userId: OWNER,
            type: TYPE,
            title: `Task ${i}`,
            status: 'running' as const,
          })),
        );

        const body = await blocking();

        expect(body.tasks).toHaveLength(BLOCKING_LIST_CAP);
        expect(body.total).toBe(BLOCKING_LIST_CAP);
        expect(body.capped).toBe(capped);
      },
    );

    it.each([
      { seeded: BLOCKING_LIST_CAP, capped: false },
      { seeded: BLOCKING_LIST_CAP + 1, capped: true },
    ])(
      'with $seeded cloning repositories, lists the cap of them and says capped is $capped',
      async ({ seeded, capped }) => {
        await db.insert(schema.repositories).values(
          Array.from({ length: seeded }, (_, i) => ({
            userId: OWNER,
            name: `cloning repo ${i}`,
            source: 'local_path' as const,
            status: 'cloning' as const,
          })),
        );

        const body = await blocking();

        expect(body.jobs).toHaveLength(BLOCKING_LIST_CAP);
        expect(body.total).toBe(BLOCKING_LIST_CAP);
        expect(body.capped).toBe(capped);
      },
    );
  });

  describe('GET /blocking, the viewer and the owners', () => {
    it("names the viewer and each task's owner", async () => {
      const mine = await task({ userId: ADMIN });
      const theirs = await task();

      const body = await blocking();
      expect(body.viewerId).toBe(ADMIN);
      const ownerOf = new Map(body.tasks.map((t) => [t.id, t.ownerId]));
      expect(ownerOf.get(mine.id)).toBe(ADMIN);
      expect(ownerOf.get(theirs.id)).toBe(OWNER);
    });
  });

  describe('POST /tasks/:id/action stop', () => {
    it('records no event and no audit row when it stopped nothing', async () => {
      const idle = await task({ status: 'waiting_user' });

      const res = await act(idle.id, 'stop');

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        ok: true,
        killed: 0,
        killConfirmed: true,
        cancelled: 0,
        stopped: 0,
        failedAt: null,
      });
      expect(await events(idle.id, 'task.stopped')).toEqual([]);
      expect(await audits(idle.id, 'task.admin_stop')).toEqual([]);
      const after = await db.query.tasks.findFirst({ where: eq(schema.tasks.id, idle.id) });
      expect(after?.status).toBe('waiting_user');
    });

    it('records the event and the audit row when it ended a run', async () => {
      const busy = await task();
      const live = await run(busy.id, { startedAt: new Date() });

      const res = await act(busy.id, 'stop');

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, cancelled: 1 });
      const stopped = await events(busy.id, 'task.stopped');
      expect(stopped).toHaveLength(1);
      expect(stopped[0]?.payload).toMatchObject({ by: ADMIN, byAdmin: true, cancelled: 1 });
      expect(await audits(busy.id, 'task.admin_stop')).toHaveLength(1);
      const ended = await db.query.cliInvocations.findFirst({
        where: eq(schema.cliInvocations.id, live.id),
      });
      expect(ended?.supersededAt).toBeInstanceOf(Date);
      const after = await db.query.tasks.findFirst({ where: eq(schema.tasks.id, busy.id) });
      expect(after?.status).toBe('failed');
    });

    it('records them when it ended a run the pause held back', async () => {
      const held = await task();
      await run(held.id, { startedAt: null });

      expect(await (await act(held.id, 'stop')).json()).toMatchObject({ cancelled: 1 });
      expect(await events(held.id, 'task.stopped')).toHaveLength(1);
      expect(await audits(held.id, 'task.admin_stop')).toHaveLength(1);
    });

    it('records them when it failed a stuck step that had no run', async () => {
      const stuck = await task();
      await db.insert(schema.taskSteps).values({
        taskId: stuck.id,
        stepId: '07-phase-2-implement',
        stepIndex: 7,
        round: 0,
        title: 'Implement',
        status: 'running',
      });

      expect(await (await act(stuck.id, 'stop')).json()).toMatchObject({
        cancelled: 0,
        stopped: 1,
      });
      expect(await events(stuck.id, 'task.stopped')).toHaveLength(1);
      expect(await audits(stuck.id, 'task.admin_stop')).toHaveLength(1);
    });

    it('records them when it failed the current step that had not started', async () => {
      const wedged = await task({ currentStepId: '07-phase-2-implement', currentRound: 0 });
      const [row] = await db
        .insert(schema.taskSteps)
        .values({
          taskId: wedged.id,
          stepId: '07-phase-2-implement',
          stepIndex: 7,
          round: 0,
          title: 'Implement',
          status: 'pending',
        })
        .returning();

      expect(await (await act(wedged.id, 'stop')).json()).toMatchObject({
        cancelled: 0,
        stopped: 1,
      });

      expect(await events(wedged.id, 'task.stopped')).toHaveLength(1);
      expect(await audits(wedged.id, 'task.admin_stop')).toHaveLength(1);
      const step = await db.query.taskSteps.findFirst({
        where: eq(schema.taskSteps.id, row!.id),
      });
      expect(step?.status).toBe('failed');
      const after = await db.query.tasks.findFirst({ where: eq(schema.tasks.id, wedged.id) });
      expect(after?.status).toBe('failed');
    });

    it('records nothing a second time once the first stop ended everything', async () => {
      const busy = await task();
      await run(busy.id, { startedAt: new Date() });
      await act(busy.id, 'stop');

      expect(await (await act(busy.id, 'stop')).json()).toMatchObject({
        cancelled: 0,
        stopped: 0,
      });
      expect(await events(busy.id, 'task.stopped')).toHaveLength(1);
      expect(await audits(busy.id, 'task.admin_stop')).toHaveLength(1);
    });
  });

  describe('POST /tasks/:id/action pause and resume', () => {
    it('pauses a task with one audit row and one event', async () => {
      const busy = await task();

      const res = await act(busy.id, 'pause');

      expect(res.status).toBe(200);
      expect(await events(busy.id, 'task.paused')).toHaveLength(1);
      expect(await audits(busy.id, 'task.admin_pause')).toHaveLength(1);
    });

    it('refuses a pause whose audit row cannot be written, and changes nothing', async () => {
      const busy = await task();
      await refuseAuditInserts();

      const res = await act(busy.id, 'pause');

      expect(res.status).toBe(500);
      const after = await db.query.tasks.findFirst({ where: eq(schema.tasks.id, busy.id) });
      expect(after?.pausedAt).toBeNull();
      expect(await events(busy.id, 'task.paused')).toEqual([]);
      await allowAuditInserts();
      expect(await audits(busy.id, 'task.admin_pause')).toEqual([]);
    });

    it('resumes a paused task with one audit row', async () => {
      const paused = await task({ pausedAt: new Date() });

      const res = await act(paused.id, 'resume');

      expect(res.status).toBe(200);
      expect(await audits(paused.id, 'task.admin_resume')).toHaveLength(1);
    });

    it('refuses a resume whose audit row cannot be written, and changes nothing', async () => {
      const paused = await task({ pausedAt: new Date() });
      await refuseAuditInserts();

      const res = await act(paused.id, 'resume');

      expect(res.status).toBe(500);
      const after = await db.query.tasks.findFirst({ where: eq(schema.tasks.id, paused.id) });
      expect(after?.pausedAt).toBeInstanceOf(Date);
      expect(await events(paused.id, 'task.resumed')).toEqual([]);
      await allowAuditInserts();
      expect(await audits(paused.id, 'task.admin_resume')).toEqual([]);
    });
  });

  describe('POST /tasks/:id/action resume of an administrator pause', () => {
    const as = (id: string, role: string) => {
      h.actor = { id, role };
    };
    const ownerAct = (taskId: string, action: 'pause' | 'resume' | 'retry') =>
      app.request(`/tasks/${taskId}/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      });
    const stored = async (taskId: string) =>
      (await db.query.tasks.findFirst({ where: eq(schema.tasks.id, taskId) }))?.pausedAt;

    it('refuses the owner with 409 after an administrator paused, and leaves paused_at and the events as they were', async () => {
      const row = await task();
      expect((await act(row.id, 'pause')).status).toBe(200);
      const stamp = await stored(row.id);
      expect(stamp).toBeInstanceOf(Date);

      as(OWNER, 'user');
      const res = await ownerAct(row.id, 'resume');

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'Paused by an administrator',
        code: 'paused_by_admin',
      });
      expect(await stored(row.id)).toEqual(stamp);
      expect(await events(row.id, 'task.resumed')).toEqual([]);
    });

    it('lets an administrator who owns the task resume it', async () => {
      const row = await task({ userId: ADMIN });
      expect((await act(row.id, 'pause')).status).toBe(200);

      const res = await ownerAct(row.id, 'resume');

      expect(res.status).toBe(200);
      expect(await stored(row.id)).toBeNull();
      expect(await events(row.id, 'task.resumed')).toHaveLength(1);
    });

    it('records an administrator owner lifting an administrator pause like the admin route', async () => {
      const row = await task({ userId: ADMIN });
      expect((await act(row.id, 'pause')).status).toBe(200);

      expect((await ownerAct(row.id, 'resume')).status).toBe(200);

      expect((await events(row.id, 'task.resumed')).map((e) => e.payload)).toEqual([
        { by: ADMIN, byAdmin: true },
      ]);
      const rows = await audits(row.id, 'task.admin_resume');
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actorUserId: ADMIN,
        targetType: 'task',
        metadata: { ownerUserId: ADMIN },
      });
    });

    it('writes no audit row when an administrator owner lifts an owner-style hold', async () => {
      const row = await task({ userId: ADMIN });
      expect((await ownerAct(row.id, 'pause')).status).toBe(200);

      expect((await ownerAct(row.id, 'resume')).status).toBe(200);

      expect((await events(row.id, 'task.resumed')).map((e) => e.payload)).toEqual([{ by: ADMIN }]);
      expect(await audits(row.id, 'task.admin_resume')).toEqual([]);
    });

    it('refuses the owner-route resume whose audit row cannot be written, and changes nothing', async () => {
      const row = await task({ userId: ADMIN });
      expect((await act(row.id, 'pause')).status).toBe(200);
      const stamp = await stored(row.id);
      await refuseAuditInserts();

      const res = await ownerAct(row.id, 'resume');

      await allowAuditInserts();
      expect(res.status).toBe(500);
      expect(await stored(row.id)).toEqual(stamp);
      expect(await events(row.id, 'task.resumed')).toEqual([]);
      expect(await audits(row.id, 'task.admin_resume')).toEqual([]);
    });

    it('the admin route resume writes the same event payload and one audit row', async () => {
      const row = await task();
      expect((await act(row.id, 'pause')).status).toBe(200);

      expect((await act(row.id, 'resume')).status).toBe(200);

      expect((await events(row.id, 'task.resumed')).map((e) => e.payload)).toEqual([
        { by: ADMIN, byAdmin: true },
      ]);
      expect(await audits(row.id, 'task.admin_resume')).toHaveLength(1);
    });

    it("lets the owner pause and resume the owner's own hold", async () => {
      const row = await task();
      as(OWNER, 'user');
      expect((await ownerAct(row.id, 'pause')).status).toBe(200);

      const res = await ownerAct(row.id, 'resume');

      expect(res.status).toBe(200);
      expect(await stored(row.id)).toBeNull();
      expect(await events(row.id, 'task.resumed')).toHaveLength(1);
    });

    it("lifts the owner's own hold on a Retry, matching the stored timestamp", async () => {
      const row = await task({ status: 'failed' });
      as(OWNER, 'user');
      expect((await ownerAct(row.id, 'pause')).status).toBe(200);

      const res = await ownerAct(row.id, 'retry');

      expect(res.status).toBe(200);
      expect(await stored(row.id)).toBeNull();
      expect((await db.query.tasks.findFirst({ where: eq(schema.tasks.id, row.id) }))?.status).toBe(
        'queued',
      );
    });

    it("leaves an administrator's hold standing on the owner's Retry, which still requeues", async () => {
      const row = await task({ status: 'failed' });
      expect((await act(row.id, 'pause')).status).toBe(200);
      const stamp = await stored(row.id);

      as(OWNER, 'user');
      const res = await ownerAct(row.id, 'retry');

      expect(res.status).toBe(200);
      expect(await stored(row.id)).toEqual(stamp);
      expect((await db.query.tasks.findFirst({ where: eq(schema.tasks.id, row.id) }))?.status).toBe(
        'queued',
      );
    });

    describe('on a task that failed on a step', () => {
      const STEP = '07-phase-2-implement';
      const failedOnStep = async () => {
        const row = await task({ status: 'failed', currentStepId: STEP, currentRound: 0 });
        await db.insert(schema.taskSteps).values({
          taskId: row.id,
          stepId: STEP,
          stepIndex: 7,
          round: 0,
          title: 'Implement',
          status: 'failed',
        });
        return row;
      };

      it("lifts the owner's own hold on a Retry", async () => {
        const row = await failedOnStep();
        as(OWNER, 'user');
        expect((await ownerAct(row.id, 'pause')).status).toBe(200);

        const res = await ownerAct(row.id, 'retry');

        expect(res.status).toBe(200);
        expect(await stored(row.id)).toBeNull();
      });

      it("leaves an administrator's hold standing on the owner's Retry", async () => {
        const row = await failedOnStep();
        expect((await act(row.id, 'pause')).status).toBe(200);
        const stamp = await stored(row.id);

        as(OWNER, 'user');
        const res = await ownerAct(row.id, 'retry');

        expect(res.status).toBe(200);
        expect(await stored(row.id)).toEqual(stamp);
      });
    });

    describe('when an administrator pause lands while the owner request waits on the task row lock', () => {
      const adminStamp = () => new Date(Date.now() + 60_000);
      const holdRowLock = async (taskId: string, stamp: Date | null) => {
        let release = () => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let locked = () => {};
        const held = new Promise<void>((resolve) => {
          locked = resolve;
        });
        const done = db.transaction(async (tx) => {
          await tx
            .select({ id: schema.tasks.id })
            .from(schema.tasks)
            .where(eq(schema.tasks.id, taskId))
            .for('update');
          locked();
          await gate;
          if (stamp) {
            await tx
              .update(schema.tasks)
              .set({ pausedAt: stamp })
              .where(eq(schema.tasks.id, taskId));
          }
          await tx.insert(schema.taskEvents).values({
            taskId,
            eventType: 'task.paused',
            payload: { by: ADMIN, byAdmin: true, reason: 'maintenance' },
          });
        });
        await held;
        return { release, done };
      };
      const waitUntilBlocked = async () => {
        for (let tries = 0; tries < 100; tries += 1) {
          const waiting = await db.execute(
            sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
          );
          if (waiting.length > 0) return;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error('the owner request never blocked on the task row lock');
      };

      it('refuses the resume, which read the owner hold the administrator pause replaced', async () => {
        const row = await task();
        as(OWNER, 'user');
        expect((await ownerAct(row.id, 'pause')).status).toBe(200);
        const stamp = adminStamp();
        const lock = await holdRowLock(row.id, stamp);

        const pending = ownerAct(row.id, 'resume');
        await waitUntilBlocked();
        lock.release();
        await lock.done;
        const res = await pending;

        expect(res.status).toBe(409);
        expect(await stored(row.id)).toEqual(stamp);
        expect(await events(row.id, 'task.resumed')).toEqual([]);
      });

      it('leaves the administrator pause in place on a Retry that read the owner hold', async () => {
        const row = await task({ status: 'failed' });
        as(OWNER, 'user');
        expect((await ownerAct(row.id, 'pause')).status).toBe(200);
        const stamp = adminStamp();
        const lock = await holdRowLock(row.id, stamp);

        const pending = ownerAct(row.id, 'retry');
        await waitUntilBlocked();
        lock.release();
        await lock.done;
        const res = await pending;

        expect(res.status).toBe(200);
        expect(await stored(row.id)).toEqual(stamp);
      });

      describe.each([
        ['START replay', false],
        ['step target', true],
      ])('a takeover that keeps the stamp, %s', (_shape, onStep) => {
        it("leaves the administrator's pause in place on a Retry that read the owner hold", async () => {
          const STEP = '07-phase-2-implement';
          const row = await task(
            onStep
              ? { status: 'failed', currentStepId: STEP, currentRound: 0 }
              : { status: 'failed' },
          );
          if (onStep) {
            await db.insert(schema.taskSteps).values({
              taskId: row.id,
              stepId: STEP,
              stepIndex: 7,
              round: 0,
              title: 'Implement',
              status: 'failed',
            });
          }
          as(OWNER, 'user');
          expect((await ownerAct(row.id, 'pause')).status).toBe(200);
          const stamp = await stored(row.id);
          const lock = await holdRowLock(row.id, null);

          const pending = ownerAct(row.id, 'retry');
          await waitUntilBlocked();
          lock.release();
          await lock.done;
          const res = await pending;

          expect(res.status).toBe(200);
          expect(
            (await db.query.tasks.findFirst({ where: eq(schema.tasks.id, row.id) }))?.status,
          ).not.toBe('failed');
          expect(await stored(row.id)).toEqual(stamp);
          expect((await findAdminPausedTaskIds(db, [row.id])).has(row.id)).toBe(true);
        });
      });
    });

    describe("an administrator's pause of a task its owner paused", () => {
      const ownerPaused = async () => {
        const row = await task();
        as(OWNER, 'user');
        expect((await ownerAct(row.id, 'pause')).status).toBe(200);
        as(ADMIN, 'admin');
        return row;
      };
      const holdLock = async (taskId: string, write: (tx: Database) => Promise<void>) => {
        let release = () => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let locked = () => {};
        const held = new Promise<void>((resolve) => {
          locked = resolve;
        });
        const done = db.transaction(async (tx) => {
          await tx
            .select({ id: schema.tasks.id })
            .from(schema.tasks)
            .where(eq(schema.tasks.id, taskId))
            .for('update');
          locked();
          await gate;
          await write(tx as unknown as Database);
        });
        await held;
        return { release, done };
      };
      const waitUntilBlocked = async () => {
        for (let tries = 0; tries < 100; tries += 1) {
          const waiting = await db.execute(
            sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
          );
          if (waiting.length > 0) return;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error('the administrator request never blocked on the task row lock');
      };

      it('takes the pause over through both routes, keeping the stamp', async () => {
        const row = await ownerPaused();
        const stamp = await stored(row.id);

        const res = await act(row.id, 'pause');

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true, pausedAt: stamp!.toISOString() });
        expect(await stored(row.id)).toEqual(stamp);
        expect(await events(row.id, 'task.paused')).toHaveLength(2);
        const [audit, ...rest] = await audits(row.id, 'task.admin_pause');
        expect(rest).toEqual([]);
        expect(audit?.metadata).toMatchObject({
          ownerUserId: OWNER,
          pausedAt: stamp!.toISOString(),
          tookOver: true,
        });
        const listed = (await blocking()).tasks.find((t) => t.id === row.id);
        expect(listed?.pausedByAdmin).toBe(true);

        as(OWNER, 'user');
        expect((await ownerAct(row.id, 'resume')).status).toBe(409);
        as(ADMIN, 'admin');
        expect((await act(row.id, 'resume')).status).toBe(200);
        expect(await stored(row.id)).toBeNull();
      });

      it('lists who holds each pause on GET /blocking', async () => {
        const byOwner = await ownerPaused();
        const byAdmin = await task();
        expect((await act(byAdmin.id, 'pause')).status).toBe(200);
        const free = await task();

        const byId = new Map((await blocking()).tasks.map((t) => [t.id, t]));

        expect(byId.get(byOwner.id)?.pausedByAdmin).toBe(false);
        expect(byId.get(byAdmin.id)?.pausedByAdmin).toBe(true);
        expect(byId.get(free.id)?.pausedByAdmin).toBe(false);
      });

      it('writes nothing for a second administrator pause', async () => {
        const row = await ownerPaused();
        expect((await act(row.id, 'pause')).status).toBe(200);

        expect((await act(row.id, 'pause')).status).toBe(200);

        expect(await events(row.id, 'task.paused')).toHaveLength(2);
        expect(await audits(row.id, 'task.admin_pause')).toHaveLength(1);
      });

      it('leaves the events, the audit rows and the stamp untouched when the audit row is refused', async () => {
        const row = await ownerPaused();
        const stamp = await stored(row.id);
        await refuseAuditInserts();

        const res = await act(row.id, 'pause');

        expect(res.status).toBe(500);
        expect(await stored(row.id)).toEqual(stamp);
        expect(await events(row.id, 'task.paused')).toHaveLength(1);
        await allowAuditInserts();
        expect(await audits(row.id, 'task.admin_pause')).toEqual([]);
      });

      it('pauses outright when a concurrent owner Resume clears the pause first', async () => {
        const row = await ownerPaused();
        const lock = await holdLock(row.id, async (tx) => {
          await tx.update(schema.tasks).set({ pausedAt: null }).where(eq(schema.tasks.id, row.id));
          await tx
            .insert(schema.taskEvents)
            .values({ taskId: row.id, eventType: 'task.resumed', payload: { by: OWNER } });
        });

        const pending = act(row.id, 'pause');
        await waitUntilBlocked();
        lock.release();
        await lock.done;
        const res = await pending;

        expect(res.status).toBe(200);
        const stamp = await stored(row.id);
        expect(stamp).toBeInstanceOf(Date);
        expect(await res.json()).toEqual({ ok: true, pausedAt: stamp!.toISOString() });
        const [audit, ...rest] = await audits(row.id, 'task.admin_pause');
        expect(rest).toEqual([]);
        expect(audit?.metadata).not.toHaveProperty('tookOver');
        expect((await findAdminPausedTaskIds(db, [row.id])).has(row.id)).toBe(true);
      });

      it('takes over the stamp of a concurrent owner Pause that lands first', async () => {
        const row = await task();
        const ownerStamp = new Date(Date.now() - 60_000);
        const lock = await holdLock(row.id, async (tx) => {
          await tx
            .update(schema.tasks)
            .set({ pausedAt: ownerStamp })
            .where(eq(schema.tasks.id, row.id));
          await tx
            .insert(schema.taskEvents)
            .values({ taskId: row.id, eventType: 'task.paused', payload: { by: OWNER } });
        });

        const pending = act(row.id, 'pause');
        await waitUntilBlocked();
        lock.release();
        await lock.done;
        const res = await pending;

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ ok: true, pausedAt: ownerStamp.toISOString() });
        expect(await stored(row.id)).toEqual(ownerStamp);
        const [audit] = await audits(row.id, 'task.admin_pause');
        expect(audit?.metadata).toMatchObject({ tookOver: true });
        expect((await findAdminPausedTaskIds(db, [row.id])).has(row.id)).toBe(true);
      });
    });

    describe('the order of two pauses is the order of their writes, not of their transactions', () => {
      const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const stallNextTransaction = () => {
        const state = { stalled: false };
        h.stall = (real) => {
          return new Proxy(real as object, {
            get(target, prop) {
              if (prop === 'transaction') {
                return (cb: (tx: Database) => Promise<unknown>) => {
                  h.stall = null;
                  return (target as Database).transaction(async (tx) => {
                    await tx.execute(sql`select 1`);
                    state.stalled = true;
                    await sleep(400);
                    return cb(tx as unknown as Database);
                  });
                };
              }
              const value = Reflect.get(target, prop);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        };
        return state;
      };
      const untilStalled = async (state: { stalled: boolean }) => {
        for (let tries = 0; tries < 100 && !state.stalled; tries += 1) await sleep(20);
        if (!state.stalled) throw new Error('the request never reached its transaction');
      };
      const pauseEvents = async (taskId: string) =>
        (await events(taskId, 'task.paused')).sort(
          (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
        );
      const holdRowLock = async (taskId: string) => {
        let release = () => {};
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let locked = () => {};
        const held = new Promise<void>((resolve) => {
          locked = resolve;
        });
        const done = db.transaction(async (tx) => {
          await tx
            .select({ id: schema.tasks.id })
            .from(schema.tasks)
            .where(eq(schema.tasks.id, taskId))
            .for('update');
          locked();
          await gate;
        });
        await held;
        return { release, done };
      };

      afterEach(() => {
        h.stall = null;
      });

      it("reads an administrator's takeover, begun first and written last, as the pause in force", async () => {
        const row = await task();
        const state = stallNextTransaction();
        as(ADMIN, 'admin');
        const admin = act(row.id, 'pause');
        await untilStalled(state);
        as(OWNER, 'user');
        expect((await ownerAct(row.id, 'pause')).status).toBe(200);
        as(ADMIN, 'admin');
        expect((await admin).status).toBe(200);

        const written = await pauseEvents(row.id);
        expect(written.map((e) => e.payload)).toMatchObject([
          { by: OWNER },
          { by: ADMIN, byAdmin: true },
        ]);
        expect((await findAdminPausedTaskIds(db, [row.id])).has(row.id)).toBe(true);
        as(OWNER, 'user');
        expect((await ownerAct(row.id, 'resume')).status).toBe(409);
      });

      it("keeps an owner's pause, begun first and written last, the owner's after an administrator paused and resumed", async () => {
        const row = await task();
        const state = stallNextTransaction();
        as(OWNER, 'user');
        const owner = ownerAct(row.id, 'pause');
        await untilStalled(state);
        as(ADMIN, 'admin');
        expect((await act(row.id, 'pause')).status).toBe(200);
        expect((await act(row.id, 'resume')).status).toBe(200);
        as(OWNER, 'user');
        expect((await owner).status).toBe(200);

        const written = await pauseEvents(row.id);
        expect(written.map((e) => e.payload)).toMatchObject([
          { by: ADMIN, byAdmin: true },
          { by: OWNER },
        ]);
        expect((await findAdminPausedTaskIds(db, [row.id])).has(row.id)).toBe(false);
        expect((await ownerAct(row.id, 'resume')).status).toBe(200);
      });

      it.each([
        ['the owner pause', OWNER, 'user'],
        ['the administrator pause', ADMIN, 'admin'],
      ])('stamps %s with the time it was written, after a lock wait', async (_name, id, role) => {
        const row = await task();
        const lock = await holdRowLock(row.id);
        as(id, role);
        const started = Date.now();

        const pending = role === 'admin' ? act(row.id, 'pause') : ownerAct(row.id, 'pause');
        await sleep(300);
        lock.release();
        await lock.done;
        expect((await pending).status).toBe(200);

        const [event] = await pauseEvents(row.id);
        expect(event!.createdAt.getTime()).toBeGreaterThanOrEqual(started + 250);
      });
    });
  });

  describe('GET and POST /admin/maintenance/upgrade on Postgres', () => {
    const dropJournal = () => db.execute(sql.raw('DROP TABLE IF EXISTS upgrade_runs'));
    const createJournal = () => db.$client.unsafe(UPGRADE_JOURNAL_DDL).simple();
    const journalRow = (status: string, minute: number) =>
      db.execute(
        sql`INSERT INTO upgrade_runs (from_version, to_version, phase, status, started_at)
            VALUES ('1.0.0', '1.1.0', ${status === 'running' ? 'drain' : status}, ${status},
                    ${new Date(Date.UTC(2026, 9, 1, 10, minute)).toISOString()}::timestamp)`,
      );
    const getUpgrade = () => app.request('/admin/maintenance/upgrade');
    const postUpgrade = () =>
      app.request('/admin/maintenance/upgrade', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: '2.0.0' }),
      });
    const startAudits = () =>
      db
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'maintenance.start_upgrade'));

    beforeEach(async () => {
      vi.stubEnv('HAIVE_VERSION', '1.0.0');
      vi.stubEnv('HAIVE_INSTALL_DIR_HOST', '/srv/haive');
      h.spawn.mockReset();
      h.spawn.mockImplementation(() => {
        const child = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          kill: vi.fn(() => true),
        });
        setImmediate(() => {
          child.stdout.emit('data', Buffer.from('container123\n'));
          child.emit('close', 0);
        });
        return child;
      });
      await dropJournal();
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      await dropJournal();
    });

    it('lists no runs and starts the updater when the journal table does not exist', async () => {
      const res = await getUpgrade();
      expect(res.status).toBe(200);
      expect(((await res.json()) as { runs: unknown }).runs).toEqual([]);
      expect((await postUpgrade()).status).toBe(202);
      expect(h.spawn).toHaveBeenCalledTimes(1);
    });

    it('lists no runs and starts the updater when the journal is empty', async () => {
      await createJournal();
      const res = await getUpgrade();
      expect(res.status).toBe(200);
      expect(((await res.json()) as { runs: unknown }).runs).toEqual([]);
      expect((await postUpgrade()).status).toBe(202);
      expect(h.spawn).toHaveBeenCalledTimes(1);
    });

    it('lists finished runs and starts the updater when none is running', async () => {
      await createJournal();
      await journalRow('done', 1);
      await journalRow('failed', 2);
      await journalRow('rolled_back', 3);
      const res = await getUpgrade();
      expect(res.status).toBe(200);
      const runs = ((await res.json()) as { runs: { status: string }[] }).runs;
      expect(runs.map((r) => r.status)).toEqual(['rolled_back', 'failed', 'done']);
      expect((await postUpgrade()).status).toBe(202);
      expect(h.spawn).toHaveBeenCalledTimes(1);
    });

    it('lists a running run and refuses to start a second one', async () => {
      await createJournal();
      await journalRow('running', 1);
      const res = await getUpgrade();
      expect(res.status).toBe(200);
      const runs = ((await res.json()) as { runs: { status: string }[] }).runs;
      expect(runs.map((r) => r.status)).toEqual(['running']);
      const started = await postUpgrade();
      expect(started.status).toBe(409);
      expect(JSON.stringify(await started.json())).toContain('already running');
      expect(h.spawn).not.toHaveBeenCalled();
    });

    it('answers 500 for GET and POST, starts nothing and audits nothing when the journal exists but cannot be read', async () => {
      await db.execute(sql.raw('CREATE TABLE upgrade_runs (id uuid)'));
      expect((await getUpgrade()).status).toBe(500);
      expect((await postUpgrade()).status).toBe(500);
      expect(h.spawn).not.toHaveBeenCalled();
      expect(await startAudits()).toEqual([]);
    });
  });

  describe('findAdminPausedTaskIds on Postgres', () => {
    it('reads two pauses with the same stamp by id, whichever of them was written first', async () => {
      const at = new Date('2026-10-14T09:00:00.000Z');
      const pause = (id: string, taskId: string, payload: Record<string, unknown>) => ({
        id,
        taskId,
        eventType: 'task.paused',
        payload,
        createdAt: at,
      });
      const lowerFirst = await task({ pausedAt: at });
      const higherFirst = await task({ pausedAt: at });
      await db.insert(schema.taskEvents).values([
        pause('00000000-0000-4000-8000-000000000a01', lowerFirst.id, { by: OWNER }),
        pause('00000000-0000-4000-8000-000000000a02', lowerFirst.id, {
          by: ADMIN,
          byAdmin: true,
        }),
      ]);
      await db.insert(schema.taskEvents).values([
        pause('00000000-0000-4000-8000-000000000a04', higherFirst.id, {
          by: ADMIN,
          byAdmin: true,
        }),
        pause('00000000-0000-4000-8000-000000000a03', higherFirst.id, { by: OWNER }),
      ]);

      const named = await findAdminPausedTaskIds(db, [lowerFirst.id, higherFirst.id]);

      expect([...named].sort()).toEqual([lowerFirst.id, higherFirst.id].sort());
    });

    it('answers for more ids than one statement can bind', async () => {
      const held = await task({ pausedAt: new Date() });
      await db.insert(schema.taskEvents).values({
        taskId: held.id,
        eventType: 'task.paused',
        payload: { by: ADMIN, byAdmin: true },
      });
      const ids = [held.id, ...Array.from({ length: 70_000 }, () => randomUUID())];

      expect([...(await findAdminPausedTaskIds(db, ids))]).toEqual([held.id]);
    });
  });

  describe('GET /blocking, the parked list', () => {
    const pausedBy = async (taskId: string, by: string, byAdmin: boolean) => {
      await db.insert(schema.taskEvents).values({
        taskId,
        eventType: 'task.paused',
        payload: byAdmin ? { by, byAdmin: true } : { by },
      });
    };
    const seedParked = async () => {
      const ids: Record<string, string> = {};
      const add = async (key: string, over: Partial<typeof schema.tasks.$inferInsert>) => {
        ids[key] = (await task({ title: key, ...over })).id;
      };
      await add('queued', { status: 'queued' });
      await add('running', { status: 'running' });
      await add('waiting_user', { status: 'waiting_user' });
      await add('waiting_pr', { status: 'waiting_pr' });
      await add('paused', { status: 'paused' });
      await add('admin_waiting', { status: 'waiting_user', userId: ADMIN });
      await add('failed_plain', { status: 'failed' });
      await add('failed_admin_paused', { status: 'failed', pausedAt: new Date() });
      await pausedBy(ids.failed_admin_paused!, ADMIN, true);
      await add('failed_owner_paused', { status: 'failed', pausedAt: new Date() });
      await pausedBy(ids.failed_owner_paused!, OWNER, false);
      await add('failed_admin_dead', {
        status: 'failed',
        pausedAt: new Date(),
        deadAt: new Date(),
      });
      await pausedBy(ids.failed_admin_dead!, ADMIN, true);
      await add('created', { status: 'created' });
      return ids;
    };
    const keysOf = (ids: Record<string, string>, rows: { id: string }[]) => {
      const byId = new Map(Object.entries(ids).map(([key, id]) => [id, key]));
      return rows.map((t) => byId.get(t.id)).sort();
    };

    it('in maintenance parks the tasks the drain does not wait for, and leaves tasks as it was', async () => {
      h.state = 'maintenance';
      const ids = await seedParked();
      const body = await blocking();
      expect(keysOf(ids, body.tasks)).toEqual(['queued', 'running']);
      expect(keysOf(ids, body.parked)).toEqual([
        'admin_waiting',
        'failed_admin_paused',
        'paused',
        'waiting_pr',
        'waiting_user',
      ]);
      expect(body.total).toBe(2 + body.jobs.length);
      expect(body.capped).toBe(false);
    });

    it.each(['draining', 'normal'])(
      'in %s parks only the failed task under an administrator pause',
      async (state) => {
        h.state = state;
        const ids = await seedParked();
        const body = await blocking();
        expect(keysOf(ids, body.parked)).toEqual(['failed_admin_paused']);
        expect(keysOf(ids, body.tasks)).toEqual([
          'admin_waiting',
          'paused',
          'queued',
          'running',
          'waiting_pr',
          'waiting_user',
        ]);
      },
    );

    it('carries pausedByAdmin, the owner and the live CLI on a parked row', async () => {
      h.state = 'maintenance';
      const ids = await seedParked();
      await run(ids.waiting_user!, { startedAt: new Date() });
      const body = await blocking();
      const failed = body.parked.find((t) => t.id === ids.failed_admin_paused);
      expect(failed?.pausedByAdmin).toBe(true);
      expect(failed?.ownerEmail).toBe('owner@maintenance.test');
      const waiting = body.parked.find((t) => t.id === ids.waiting_user);
      expect(waiting?.pausedByAdmin).toBe(false);
      expect(waiting?.hasLiveCli).toBe(true);
    });

    it.each([
      { seeded: BLOCKING_LIST_CAP, capped: false },
      { seeded: BLOCKING_LIST_CAP + 1, capped: true },
    ])(
      'with $seeded parked tasks, lists the cap and says parkedCapped is $capped',
      async ({ seeded, capped }) => {
        h.state = 'maintenance';
        await db.insert(schema.tasks).values(
          Array.from({ length: seeded }, (_, i) => ({
            userId: OWNER,
            type: TYPE,
            title: `Parked ${i}`,
            status: 'waiting_user' as const,
          })),
        );
        const body = await blocking();
        expect(body.parked).toHaveLength(BLOCKING_LIST_CAP);
        expect(body.parkedCapped).toBe(capped);
        expect(body.total).toBe(0);
        expect(body.capped).toBe(false);
      },
    );

    describe('with many failed tasks under a pause', () => {
      const failedPaused = (n: number) =>
        Array.from({ length: n }, (_, i) => ({
          userId: OWNER,
          type: TYPE,
          title: `Failed ${i}`,
          status: 'failed' as const,
          pausedAt: new Date(),
        }));

      it('lists a waiting task that 201 newer failed tasks under no administrator pause would crowd out', async () => {
        h.state = 'maintenance';
        const waiting = await task({
          status: 'waiting_user',
          updatedAt: new Date('2020-01-01T00:00:00Z'),
        });
        await db.insert(schema.tasks).values(failedPaused(BLOCKING_LIST_CAP + 1));
        const body = await blocking();
        expect(body.parked.map((t) => t.id)).toEqual([waiting.id]);
        expect(body.parkedCapped).toBe(false);
      });

      it('lists the one failed task under an administrator pause among 250 that are not', async () => {
        h.state = 'maintenance';
        const held = await task({
          status: 'failed',
          pausedAt: new Date(),
          updatedAt: new Date('2020-01-01T00:00:00Z'),
        });
        await pausedBy(held.id, ADMIN, true);
        await db.insert(schema.tasks).values(failedPaused(250));
        const body = await blocking();
        expect(body.parked.map((t) => t.id)).toEqual([held.id]);
        expect(body.parkedCapped).toBe(false);
      });

      it('lists the cap and says parkedCapped when 201 failed tasks each hold an administrator pause', async () => {
        h.state = 'maintenance';
        const rows = await db
          .insert(schema.tasks)
          .values(failedPaused(BLOCKING_LIST_CAP + 1))
          .returning({ id: schema.tasks.id });
        await db.insert(schema.taskEvents).values(
          rows.map((r) => ({
            taskId: r.id,
            eventType: 'task.paused',
            payload: { by: ADMIN, byAdmin: true },
          })),
        );
        const body = await blocking();
        expect(body.parked).toHaveLength(BLOCKING_LIST_CAP);
        expect(body.parkedCapped).toBe(true);
      });

      it('keeps the newest rows of the union when administrator-held failed tasks outnumber the cap', async () => {
        h.state = 'maintenance';
        const waiting = await task({
          status: 'waiting_user',
          updatedAt: new Date('2026-06-01T00:00:00Z'),
        });
        const rows = await db
          .insert(schema.tasks)
          .values(
            Array.from({ length: BLOCKING_LIST_CAP + 5 }, (_, i) => ({
              userId: OWNER,
              type: TYPE,
              title: `Held ${i}`,
              status: 'failed' as const,
              pausedAt: new Date(),
              updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
            })),
          )
          .returning({ id: schema.tasks.id });
        await db.insert(schema.taskEvents).values(
          rows.map((r) => ({
            taskId: r.id,
            eventType: 'task.paused',
            payload: { by: ADMIN, byAdmin: true },
          })),
        );
        const body = await blocking();
        expect(body.parked).toHaveLength(BLOCKING_LIST_CAP);
        expect(body.parked[0]?.id).toBe(waiting.id);
        expect(body.parked.map((t) => t.id)).not.toContain(rows[0]!.id);
        expect(body.parkedCapped).toBe(true);
      });
    });
  });

  describe('GET /blocking per maintenance state', () => {
    const seed = async () => {
      const ids: Record<string, string> = {};
      const add = async (key: string, over: Partial<typeof schema.tasks.$inferInsert>) => {
        ids[key] = (await task({ title: key, ...over })).id;
      };
      await add('queued', { status: 'queued' });
      await add('running', { status: 'running' });
      await add('waiting_user', { status: 'waiting_user' });
      await add('waiting_pr', { status: 'waiting_pr' });
      await add('paused', { status: 'paused' });
      await add('running_paused_at', { status: 'running', pausedAt: new Date() });
      await add('dead', { status: 'running', deadAt: new Date() });
      await add('created', { status: 'created' });
      await repository('cloning', 'cloning repo');
      return ids;
    };
    const listed = async (ids: Record<string, string>) => {
      const body = await blocking();
      const byId = new Map(Object.entries(ids).map(([key, id]) => [id, key]));
      return {
        body,
        keys: body.tasks.map((t) => byId.get(t.id)).sort(),
      };
    };

    it('in maintenance lists only the tasks that can still run, not the parked ones', async () => {
      h.state = 'maintenance';
      const ids = await seed();
      const { body, keys } = await listed(ids);
      expect(keys).toEqual(['queued', 'running', 'running_paused_at']);
      expect(body.jobs.map((j) => j.kind)).toContain('repository');
      expect(body.total).toBe(3 + body.jobs.length);
    });

    it.each(['draining', 'normal'])(
      'in %s lists every live task but dead and draft ones',
      async (state) => {
        h.state = state;
        const ids = await seed();
        const { body, keys } = await listed(ids);
        expect(keys).toEqual([
          'paused',
          'queued',
          'running',
          'running_paused_at',
          'waiting_pr',
          'waiting_user',
        ]);
        expect(body.total).toBe(6 + body.jobs.length);
      },
    );

    it('reads the maintenance state past the cache', async () => {
      await blocking();
      expect(h.stateKeys).toContain(CONFIG_KEYS.MAINTENANCE_STATE);
    });
  });
});
