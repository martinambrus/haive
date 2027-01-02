import type { TaskClaimView, TaskClaimParkView } from '@haive/shared/task-claim-paths';
import { randomUUID } from 'node:crypto';
import { afterEach, afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import {
  createDatabase,
  hasPgCode,
  lockRepositoryTasksKey,
  schema,
  type Database,
} from '@haive/database';
import { Hono } from 'hono';
import {
  claimDispatchContext,
  withTaskClaimRevival,
  writeTaskClaim,
  refreshTaskClaim,
  CLAIM_OVERLAP_EVENT,
  CLAIM_WRITE_LIMITS,
  taskClaimsLockKey,
  readTaskClaims,
  readTaskClaimPark,
  claimResumeSchema,
  releaseSetIdentity,
} from '@haive/shared/task-claims';
import { configService } from '@haive/shared';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const url = process.env.TASK_CLAIMS_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/task_claims_test'))
  throw new Error('Use a dedicated task_claims_test database');
const h = vi.hoisted(() => ({
  db: undefined as unknown,
  userId: '',
  enabled: true,
  jobs: [] as unknown[],
  enqueueFailed: false,
}));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (k: string, v: string) => void }, next: () => unknown) => {
    c.set('userId', h.userId);
    await next();
  },
}));
vi.mock('../src/queues.js', () => ({
  getTaskQueue: () => ({
    add: async (...args: unknown[]) => {
      if (h.enqueueFailed) throw new Error('queue offline');
      h.jobs.push(args);
    },
  }),
}));
import { readClaimHistory, CLAIM_HISTORY_PAGE_SIZE } from '../src/lib/task-claim-history.js';
import { signTaskToken } from '@haive/shared/task-token';
import { claimsMcpRoutes } from '../src/routes/claims-mcp.js';
import { taskClaimRoutes } from '../src/routes/tasks/claims.js';

describe.skipIf(!url)('read-only cross-task claims (real PostgreSQL)', () => {
  let db: Database;
  const owner = randomUUID(),
    foreign = randomUUID(),
    repo = randomUUID(),
    component = randomUUID();
  const taskIds: string[] = [];
  const app = new Hono<AppEnv>().route('/', taskClaimRoutes);
  beforeAll(async () => {
    db = createDatabase(url!);
    h.db = db;
    h.userId = owner;
    await db.insert(schema.users).values([
      {
        id: owner,
        emailEncrypted: 'test',
        emailBlindIndex: owner,
        passwordHash: 'test',
        name: 'Owner secret',
      },
      {
        id: foreign,
        emailEncrypted: 'test',
        emailBlindIndex: foreign,
        passwordHash: 'test',
        name: 'Foreign secret',
      },
    ]);
    await db
      .insert(schema.repositories)
      .values({ id: repo, userId: owner, name: 'claims fixture', source: 'blank' });
    await db.insert(schema.planNodes).values({
      id: component,
      repositoryId: repo,
      title: 'Shared component',
      kind: 'component',
      path: `${component}/`,
    });
    vi.spyOn(configService, 'getBoolean').mockImplementation(async () => h.enabled);
  });
  beforeEach(async () => {
    h.enabled = true;
    await db.delete(schema.tasks).where(eq(schema.tasks.repositoryId, repo));
    taskIds.length = 0;
    await db
      .update(schema.repositories)
      .set({ claimHotspots: [] })
      .where(eq(schema.repositories.id, repo));
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    if (!db) return;
    await db.delete(schema.repositories).where(eq(schema.repositories.id, repo));
    await db.delete(schema.users).where(eq(schema.users.id, owner));
    await db.delete(schema.users).where(eq(schema.users.id, foreign));
    await db.$client.end({ timeout: 5 });
  });
  async function task(userId = owner, type: 'workflow' | 'onboarding' = 'workflow') {
    const id = randomUUID();
    taskIds.push(id);
    await db.insert(schema.tasks).values({
      id,
      userId,
      repositoryId: repo,
      type,
      title: `Private title ${id}`,
      description: 'Private spec text',
      status: 'running',
    });
    return id;
  }
  const claim = (taskId: string, expectedFiles: string[], componentIds: string[] = []) =>
    writeTaskClaim(db, { taskId, expectedFiles, componentIds });
  async function events(id: string) {
    return db
      .select()
      .from(schema.taskEvents)
      .where(
        and(eq(schema.taskEvents.taskId, id), eq(schema.taskEvents.eventType, CLAIM_OVERLAP_EVENT)),
      );
  }
  async function panel(id: string) {
    const res = await app.request(`/${id}/claims`);
    expect(res.status).toBe(200);
    return res.json() as Promise<{ claims: TaskClaimView[] }>;
  }
  async function newOverlaps(id: string) {
    const rows = await db
      .select()
      .from(schema.taskEvents)
      .where(
        and(
          eq(schema.taskEvents.taskId, id),
          eq(schema.taskEvents.eventType, 'task.claim_new_overlap'),
        ),
      );
    return rows.map((row) => row.payload);
  }
  const changed = (taskId: string, files: string[]) =>
    refreshTaskClaim(db, taskId, files, new Date());
  const other = (id: string) => ({ id, title: `Private title ${id}` });
  async function pair(peerUser = owner) {
    const holder = await task(),
      waiter = await task(peerUser);
    await claim(holder, ['plan-h.ts']);
    await claim(waiter, ['plan-w.ts']);
    return { holder, waiter };
  }
  it('flags a newly shared changed file on both tasks, once, then only the next new one', async () => {
    const { holder, waiter } = await pair();
    await changed(holder, ['a.ts', 'b.ts']);
    await changed(waiter, ['b.ts', 'c.ts']);
    expect(await newOverlaps(holder)).toEqual([
      { version: 1, files: ['b.ts'], otherTask: other(waiter) },
    ]);
    expect(await newOverlaps(waiter)).toEqual([
      { version: 1, files: ['b.ts'], otherTask: other(holder) },
    ]);
    await changed(waiter, ['b.ts', 'c.ts']);
    expect(await newOverlaps(holder)).toHaveLength(1);
    expect(await newOverlaps(waiter)).toHaveLength(1);
    await changed(holder, ['a.ts', 'b.ts', 'd.ts']);
    expect(await newOverlaps(holder)).toHaveLength(1);
    await changed(waiter, ['b.ts', 'c.ts', 'd.ts']);
    for (const id of [holder, waiter]) {
      const rows = await newOverlaps(id);
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => (row as { files: string[] }).files).sort()).toEqual([
        ['b.ts'],
        ['d.ts'],
      ]);
    }
  });
  it('flags when the holder newly meets a file the waiter changed earlier', async () => {
    const { holder, waiter } = await pair();
    await changed(waiter, ['b.ts']);
    expect(await newOverlaps(holder)).toEqual([]);
    await changed(holder, ['b.ts']);
    expect(await newOverlaps(holder)).toEqual([
      { version: 1, files: ['b.ts'], otherTask: other(waiter) },
    ]);
    expect(await newOverlaps(waiter)).toEqual([
      { version: 1, files: ['b.ts'], otherTask: other(holder) },
    ]);
  });
  it('gives a pair owned by two users paths only', async () => {
    const { holder, waiter } = await pair(foreign);
    await changed(holder, ['b.ts']);
    await changed(waiter, ['b.ts']);
    expect(await newOverlaps(holder)).toEqual([{ version: 1, files: ['b.ts'] }]);
    expect(await newOverlaps(waiter)).toEqual([{ version: 1, files: ['b.ts'] }]);
  });
  it('never flags default or repository hotspots', async () => {
    const { holder, waiter } = await pair();
    await db
      .update(schema.repositories)
      .set({ claimHotspots: ['src/generated.ts'] })
      .where(eq(schema.repositories.id, repo));
    const hot = ['pnpm-lock.yaml', 'src/generated.ts'];
    await changed(holder, hot);
    await changed(waiter, hot);
    expect(await newOverlaps(holder)).toEqual([]);
    expect(await newOverlaps(waiter)).toEqual([]);
    await changed(waiter, [...hot, 'real.ts']);
    await changed(holder, [...hot, 'real.ts']);
    expect(await newOverlaps(holder)).toEqual([
      { version: 1, files: ['real.ts'], otherTask: other(waiter) },
    ]);
  });
  it('does not flag a completed peer, and writes nothing with claims off', async () => {
    const { holder, waiter } = await pair();
    await changed(holder, ['b.ts']);
    await db.update(schema.tasks).set({ status: 'completed' }).where(eq(schema.tasks.id, holder));
    await changed(waiter, ['b.ts']);
    expect(await newOverlaps(holder)).toEqual([]);
    expect(await newOverlaps(waiter)).toEqual([]);
    await db.update(schema.tasks).set({ status: 'running' }).where(eq(schema.tasks.id, holder));
    h.enabled = false;
    await changed(waiter, ['b.ts', 'c.ts']);
    await changed(holder, ['b.ts', 'c.ts']);
    expect(await newOverlaps(holder)).toEqual([]);
    expect(await newOverlaps(waiter)).toEqual([]);
  });
  it('shows both tasks, emits one later-task event, and deduplicates replay', async () => {
    const a = await task(),
      b = await task();
    await claim(a, ['src/a.ts']);
    await claim(b, ['src/a.ts']);
    expect((await panel(a)).claims[0]).toMatchObject({
      task: { id: b },
      overlappingFiles: ['src/a.ts'],
      priority: 'later',
    });
    expect((await panel(b)).claims[0]).toMatchObject({
      task: { id: a },
      overlappingFiles: ['src/a.ts'],
      priority: 'earlier',
    });
    await claim(b, ['src/a.ts']);
    expect(await events(a)).toHaveLength(0);
    expect(await events(b)).toHaveLength(1);
  });
  it('exempts defaults and repository hotspots, including after a settings change', async () => {
    const a = await task(),
      b = await task();
    await claim(a, ['pnpm-lock.yaml', 'src/generated.ts']);
    await claim(b, ['pnpm-lock.yaml', 'src/generated.ts']);
    expect((await panel(b)).claims[0]!.overlappingFiles).toEqual(['src/generated.ts']);
    expect(await events(b)).toHaveLength(1);
    await db
      .update(schema.repositories)
      .set({ claimHotspots: ['src/generated.ts'] })
      .where(eq(schema.repositories.id, repo));
    await claim(b, ['pnpm-lock.yaml', 'src/generated.ts']);
    expect((await panel(b)).claims[0]!.overlappingFiles).toEqual([]);
    expect(await events(b)).toHaveLength(1);
  });
  it('filters a newly configured hotspot on a third claim write, retaining ordinary overlaps', async () => {
    const a = await task(),
      b = await task(),
      c = await task();
    await claim(a, ['src/generated.ts']);
    await claim(b, ['src/ordinary.ts']);
    await db
      .update(schema.repositories)
      .set({ claimHotspots: ['src/generated.ts'] })
      .where(eq(schema.repositories.id, repo));
    await claim(c, ['src/generated.ts']);
    expect(await events(c)).toEqual([]);
    await claim(c, ['src/generated.ts', 'src/ordinary.ts']);
    expect((await events(c)).map((event) => event.payload)).toEqual([
      { version: 1, files: ['src/ordinary.ts'], readOnly: true },
    ]);
  });
  it('projects another user to paths and component names only; components never emit events', async () => {
    const a = await task(),
      b = await task(foreign);
    await claim(a, ['a.ts'], [component]);
    await claim(b, ['b.ts'], [component]);
    const response = await panel(a),
      text = JSON.stringify(response);
    expect(response.claims[0]).toEqual({
      expectedFiles: ['b.ts'],
      actualFiles: [],
      expectedFilesTruncated: false,
      actualFilesTruncated: false,
      overlapIncomplete: false,
      components: ['Shared component'],
      overlappingFiles: [],
      sharedComponents: ['Shared component'],
      priority: 'later',
    });
    for (const hidden of [
      b,
      foreign,
      component,
      'Private title',
      'Private spec',
      'Foreign secret',
      'userId',
      'taskId',
      'title',
    ])
      expect(text).not.toContain(hidden);
    expect(await events(b)).toHaveLength(0);
  });
  it('projects overlapping cross-user claims as paths and component names only', async () => {
    const a = await task(),
      b = await task(foreign);
    await claim(a, ['shared.ts'], [component]);
    await claim(b, ['shared.ts'], [component]);
    expect(await panel(a)).toEqual({
      park: null,
      claims: [
        {
          expectedFiles: ['shared.ts'],
          actualFiles: [],
          expectedFilesTruncated: false,
          actualFilesTruncated: false,
          overlapIncomplete: false,
          components: ['Shared component'],
          overlappingFiles: ['shared.ts'],
          sharedComponents: ['Shared component'],
          priority: 'later',
        },
      ],
    });
    expect((await events(b)).map((e) => e.payload)).toEqual([
      { version: 1, files: ['shared.ts'], readOnly: true },
    ]);
  });
  it('filters malformed component ids before PostgreSQL uuid lookup', async () => {
    const a = await task(),
      b = await task();
    await claim(a, ['a.ts']);
    await claim(b, ['b.ts'], ['not-a-uuid', component.toUpperCase()]);
    expect((await panel(a)).claims[0]!.components).toEqual(['Shared component']);
  });
  it('bounds stored lists, legacy response lists and overlap evaluation at the cap', async () => {
    const a = await task(),
      b = await task();
    const files = ['a.ts', 'b.ts', 'c.ts'];
    await writeTaskClaim(db, { taskId: a, expectedFiles: files, componentIds: [] }, undefined, {
      maxFiles: 2,
    });
    await refreshTaskClaim(db, a, files, new Date(), undefined, { maxFiles: 2 });
    const [stored] = await db
      .select()
      .from(schema.taskClaims)
      .where(eq(schema.taskClaims.taskId, a));
    expect(stored).toMatchObject({
      expectedFiles: files.slice(0, 2),
      actualFiles: files.slice(0, 2),
      expectedFilesTruncated: true,
      actualFilesTruncated: true,
    });
    await claim(b, ['c.ts']);
    expect(await events(b)).toHaveLength(0);
    // Older oversized rows are bounded at the read boundary too.
    await db
      .update(schema.taskClaims)
      .set({
        expectedFiles: files,
        actualFiles: files,
        expectedFilesTruncated: false,
        actualFilesTruncated: false,
      })
      .where(eq(schema.taskClaims.taskId, a));
    expect((await readTaskClaims(db, b, owner, 2))[0]).toMatchObject({
      expectedFiles: files.slice(0, 2),
      actualFiles: files.slice(0, 2),
      expectedFilesTruncated: true,
      actualFilesTruncated: true,
      overlappingFiles: [],
    });
    await writeTaskClaim(
      db,
      { taskId: a, expectedFiles: files.slice(0, 2), componentIds: [] },
      undefined,
      { maxFiles: 2 },
    );
    await refreshTaskClaim(db, a, files.slice(0, 2), new Date(), undefined, { maxFiles: 2 });
    expect(
      (await db.select().from(schema.taskClaims).where(eq(schema.taskClaims.taskId, a)))[0],
    ).toMatchObject({ expectedFilesTruncated: false, actualFilesTruncated: false });
  });
  it.each(['expected', 'actual'] as const)(
    'discloses a viewer whose %s list exceeds the cap even when the peer is under it',
    async (list) => {
      const viewer = await task(),
        peer = await task();
      const files = ['a.ts', 'b.ts', 'z.ts'];
      await writeTaskClaim(
        db,
        { taskId: viewer, expectedFiles: list === 'expected' ? files : [], componentIds: [] },
        undefined,
        { maxFiles: 2 },
      );
      if (list === 'actual')
        await refreshTaskClaim(db, viewer, files, new Date(), undefined, { maxFiles: 2 });
      await claim(peer, ['z.ts']);
      expect((await panel(viewer)).claims[0]).toMatchObject({
        expectedFilesTruncated: false,
        actualFilesTruncated: false,
        overlappingFiles: [],
        overlapIncomplete: true,
      });
      // Both sides are now within the cap, and the complete overlap is visible.
      await claim(viewer, ['z.ts']);
      await refreshTaskClaim(db, viewer, ['z.ts'], new Date());
      expect((await panel(viewer)).claims[0]).toMatchObject({
        overlappingFiles: ['z.ts'],
        overlapIncomplete: false,
      });
    },
  );
  it('discloses a later viewer with a truncated expected list', async () => {
    const peer = await task(),
      viewer = await task();
    await claim(peer, ['z.ts']);
    // A legacy oversized list is bounded on read, without stored truncation flags.
    await claim(viewer, ['a.ts', 'b.ts', 'z.ts']);
    expect((await readTaskClaims(db, viewer, owner, 2))[0]).toMatchObject({
      priority: 'earlier',
      expectedFilesTruncated: false,
      actualFilesTruncated: false,
      overlappingFiles: [],
      overlapIncomplete: true,
    });
    // A later claim's actual list is not used in this overlap direction.
    await claim(viewer, ['z.ts']);
    await refreshTaskClaim(db, viewer, ['a.ts', 'b.ts', 'z.ts'], new Date());
    expect((await readTaskClaims(db, viewer, owner, 2))[0]).toMatchObject({
      overlappingFiles: ['z.ts'],
      overlapIncomplete: false,
    });
  });
  it('returns before the repository transaction for a task with no claim', async () => {
    const id = await task();
    const transaction = vi.spyOn(db, 'transaction');
    try {
      await refreshTaskClaim(db, id, ['a.ts'], new Date());
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      transaction.mockRestore();
    }
  });
  it('orders a new claim after a future claim even when the wall clock is behind', async () => {
    const a = await task(),
      b = await task();
    await claim(a, ['a.ts']);
    await db
      .update(schema.taskClaims)
      .set({ claimedAt: '9998-01-01 00:00:00.000000' })
      .where(eq(schema.taskClaims.taskId, a));
    await claim(b, ['a.ts']);
    const result = await db.execute(
      sql`select (select claimed_at from task_claims where task_id = ${b}::uuid) = (select claimed_at + interval '1 microsecond' from task_claims where task_id = ${a}::uuid) as bumped`,
    );
    expect(result[0]!.bumped).toBe(true);
    expect(await events(b)).toHaveLength(1);
  });
  it('keeps claimed_at on reapply and strictly orders concurrent claims', async () => {
    const a = await task(),
      b = await task();
    await Promise.all([claim(a, ['a.ts']), claim(b, ['a.ts'])]);
    const rows = await db.select().from(schema.taskClaims);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.claimedAt).not.toBe(rows[1]!.claimedAt);
    const before = rows.find((r) => r.taskId === a)!.claimedAt;
    await claim(a, ['b.ts']);
    const [after] = await db
      .select()
      .from(schema.taskClaims)
      .where(eq(schema.taskClaims.taskId, a));
    expect(after!.claimedAt).toBe(before);
    expect((await events(a)).length + (await events(b)).length).toBe(1);
  });
  it('checks both sides when actual files change; excludes terminal and other repository tasks', async () => {
    const a = await task(),
      b = await task();
    await claim(a, []);
    await claim(b, ['new.ts']);
    await refreshTaskClaim(db, a, ['new.ts'], new Date());
    expect(await events(b)).toHaveLength(1);
    await db.update(schema.tasks).set({ status: 'failed' }).where(eq(schema.tasks.id, a));
    expect((await panel(b)).claims).toEqual([]);
  });
  it('an API revival behind the claims key answers repository busy and stays terminal', async () => {
    const id = await task();
    await claim(id, ['a.ts']);
    await db.update(schema.tasks).set({ status: 'failed' }).where(eq(schema.tasks.id, id));
    const api = new Hono<AppEnv>();
    api.onError(errorHandler);
    api.post('/revive', async (c) => {
      await db.transaction((tx) =>
        withTaskClaimRevival(tx, id, async () => {
          await tx.update(schema.tasks).set({ status: 'running' }).where(eq(schema.tasks.id, id));
        }),
      );
      return c.json({ ok: true });
    });
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${taskClaimsLockKey(repo)}, 0))`,
      );
      held.resolve();
      await release.promise;
    });
    await held.promise;
    try {
      const res = await api.request('/revive', { method: 'POST' });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'The repository is busy, try again', code: null });
      expect((await db.query.tasks.findFirst({ where: eq(schema.tasks.id, id) }))?.status).toBe(
        'failed',
      );
    } finally {
      release.resolve();
      await holder;
    }
  });
  it('shares the advisory key across UUID spellings and rolls back a bounded lock refusal', async () => {
    expect(CLAIM_WRITE_LIMITS).toEqual({ repositoryLockMs: 1000, lateLockMs: 250, maxFiles: 200 });
    const id = await task();
    const taken = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const holder = db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${taskClaimsLockKey(repo.toUpperCase())}, 0))`,
      );
      taken.resolve();
      await release.promise;
    });
    await taken.promise;
    try {
      let rejected: unknown;
      try {
        await writeTaskClaim(
          db,
          { taskId: id, expectedFiles: ['a.ts'], componentIds: [] },
          undefined,
          { repositoryLockMs: 10 },
        );
      } catch (err) {
        rejected = err;
      }
      expect(hasPgCode(rejected, '55P03')).toBe(true);
      expect(await db.select().from(schema.taskClaims)).toHaveLength(0);
    } finally {
      release.resolve();
      await holder;
    }
  });
  it('bounds a claim FK wait behind a concurrent task-row delete lock', async () => {
    const id = await task();
    const taken = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`select id from tasks where id = ${id}::uuid for update`);
      taken.resolve();
      await release.promise;
    });
    await taken.promise;
    try {
      let rejected: unknown;
      try {
        await writeTaskClaim(
          db,
          { taskId: id, expectedFiles: ['locked.ts'], componentIds: [] },
          async (tx) => {
            // A server-side safety net makes the unchanged-code control finite.
            // 57014 means the claim missed its own shorter lock bound.
            await tx.execute(sql`set local statement_timeout = '500ms'`);
          },
          { lateLockMs: 10 },
        );
      } catch (err) {
        rejected = err;
      }
      expect(hasPgCode(rejected, '55P03')).toBe(true);
      expect(await db.select().from(schema.taskClaims)).toHaveLength(0);
    } finally {
      release.resolve();
      await holder;
    }
  });
  it('preserves every legacy event for three claims through rewrites and actual-file refresh', async () => {
    const a = await task(),
      b = await task(),
      c = await task();
    await claim(a, ['a.ts']);
    await claim(b, ['a.ts', 'b.ts']);
    await claim(c, ['a.ts', 'b.ts']);
    const snapshot = async () =>
      (await Promise.all([events(a), events(b), events(c)]))
        .flat()
        .map(({ id, taskId, eventType, payload }) => ({ id, taskId, eventType, payload }))
        .sort((x, y) => x.id.localeCompare(y.id));
    const before = await snapshot();
    expect(before).toHaveLength(3);
    // Rewrites visit the middle, earlier and later positions and must keep all event bytes.
    await claim(b, ['a.ts', 'b.ts']);
    await claim(a, ['a.ts']);
    await claim(c, ['a.ts', 'b.ts']);
    expect(await snapshot()).toEqual(before);
    await refreshTaskClaim(db, a, ['b.ts'], new Date());
    const after = await snapshot();
    expect(after).toHaveLength(5);
    expect(after).toEqual(expect.arrayContaining(before));
    expect(after.filter((event) => !before.some((old) => old.id === event.id))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          taskId: b,
          payload: { version: 1, files: ['a.ts', 'b.ts'], readOnly: true },
        }),
        expect.objectContaining({
          taskId: c,
          payload: { version: 1, files: ['a.ts', 'b.ts'], readOnly: true },
        }),
      ]),
    );
  });
  it('does not expose another repository claim even when it names the same files', async () => {
    const otherRepo = randomUUID(),
      otherTask = randomUUID(),
      id = await task();
    await db
      .insert(schema.repositories)
      .values({ id: otherRepo, userId: owner, name: 'other claims fixture', source: 'blank' });
    try {
      await db.insert(schema.tasks).values({
        id: otherTask,
        userId: owner,
        repositoryId: otherRepo,
        type: 'workflow',
        title: 'other repo private title',
        status: 'running',
      });
      await claim(id, ['a.ts']);
      await claim(otherTask, ['a.ts']);
      expect((await panel(id)).claims).toEqual([]);
      expect(await events(id)).toHaveLength(0);
    } finally {
      await db.delete(schema.repositories).where(eq(schema.repositories.id, otherRepo));
    }
  });
  it('kill switch refuses writes, refreshes and panel data; non-workflow never claims', async () => {
    const a = await task(),
      b = await task();
    await claim(a, ['a.ts']);
    h.enabled = false;
    await claim(b, ['a.ts']);
    await refreshTaskClaim(db, a, ['x.ts'], new Date());
    const rows = await db.select().from(schema.taskClaims);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.actualFiles).toEqual([]);
    expect(await events(b)).toHaveLength(0);
    expect(await panel(a)).toEqual({ claims: [], park: null });
    h.enabled = true;
    await claim(await task(owner, 'onboarding'), ['a.ts']);
    expect(await db.select().from(schema.taskClaims)).toHaveLength(1);
  });
  it('projects both sides after ending and never duplicates Activity or leaks foreign subjects', async () => {
    const first = await task(),
      second = await task(foreign);
    await claim(first, ['shared.ts', 'Cargo.lock'], [component]);
    await claim(second, ['shared.ts', 'private.ts', 'Cargo.lock'], [component]);
    await changed(second, ['shared.ts']);
    await changed(second, ['shared.ts']);
    await db.update(schema.tasks).set({ status: 'completed' }).where(eq(schema.tasks.id, first));
    const request = () => app.request(`/${first}/claims/events`);
    const res = await request();
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toStrictEqual({
      items: [
        {
          kind: 'made',
          paths: ['shared.ts'],
          components: ['Shared component'],
          matchesIncomplete: false,
        },
        {
          kind: 'made',
          source: true,
          paths: ['Cargo.lock', 'shared.ts'],
          components: ['Shared component'],
          matchesIncomplete: false,
        },
      ],
      nextCursor: null,
    });
    expect((await app.request(`/${second}/claims/events`)).status).toBe(404);
    const peer = await readClaimHistory(db, second, foreign);
    expect(peer.items[1]).toStrictEqual({
      kind: 'made',
      paths: ['shared.ts'],
      components: ['Shared component'],
      matchesIncomplete: false,
    });
    expect(
      (await db.select().from(schema.taskEvents).where(eq(schema.taskEvents.taskId, second))).map(
        (row) => row.eventType,
      ),
    ).toEqual([CLAIM_OVERLAP_EVENT]);
    h.enabled = false;
    expect(await (await request()).json()).toEqual({ items: [], nextCursor: null });
    h.enabled = true;
    await db.delete(schema.tasks).where(eq(schema.tasks.id, second));
    expect((await readClaimHistory(db, first, owner)).items).toHaveLength(1);
  });

  it('paginates tied times locally and preserves each genuine re-add exactly once', async () => {
    expect(CLAIM_HISTORY_PAGE_SIZE).toBe(15);
    const first = await task(),
      second = await task();
    await claim(first, ['a']);
    await claim(second, ['a', 'b']);
    await claim(first, ['a', 'b']);
    await claim(first, ['a', 'b']);
    await claim(first, ['a']);
    await claim(first, ['a', 'b']);
    await db
      .update(schema.taskClaimEvents)
      .set({ createdAt: '2026-01-01 00:00:00.123456' })
      .where(eq(schema.taskClaimEvents.repositoryId, repo));
    const head = await readClaimHistory(db, first, owner, undefined, 2);
    expect(head.nextCursor).toMatch(/^[a-f0-9]{64}$/);
    const next = await app.request(`/${first}/claims/events?cursor=${head.nextCursor}`);
    const tail = (await next.json()) as typeof head;
    const all = [...head.items, ...tail.items];
    expect(tail.nextCursor).toBeNull();
    expect(all).toEqual((await readClaimHistory(db, first, owner)).items);
    expect(all.filter((row) => row.kind === 'grown')).toHaveLength(2);
    expect(all.find((row) => row.task)?.task).toEqual(other(second));
    expect(all.find((row) => row.source && row.kind === 'made')?.recipients).toEqual([
      other(second),
    ]);
    expect((await readClaimHistory(db, second, owner, head.nextCursor!)).items).toEqual([]);
    expect((await app.request(`/${first}/claims/events?cursor=bad`)).status).toBe(400);
  });
  describe('authenticated publication', () => {
    const api = new Hono<AppEnv>().route('/claims-mcp', claimsMcpRoutes);
    const secret = 'cd'.repeat(32);
    let enabled = true;
    beforeEach(() => {
      vi.stubEnv('CONFIG_ENCRYPTION_KEY', secret);
      enabled = true;
      vi.spyOn(configService, 'getFresh').mockImplementation(async () => String(enabled));
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.mocked(configService.getFresh).mockRestore();
    });
    async function sender() {
      const taskId = await task(),
        taskStepId = randomUUID(),
        plan = randomUUID();
      const stepId = '06c-dag-execute';
      await db
        .update(schema.tasks)
        .set({ currentStepId: stepId })
        .where(eq(schema.tasks.id, taskId));
      await db.insert(schema.taskSteps).values({
        id: taskStepId,
        taskId,
        stepId,
        stepIndex: 6.3,
        title: 'DAG',
        status: 'waiting_cli',
      });
      await db.insert(schema.taskDagPlans).values({ id: plan, taskId, taskStepId, mode: 'dag' });
      await claim(taskId, ['a', 'b', 'alone', 'Cargo.lock'], [component]);
      const stamp = await claimDispatchContext(db, taskId, repo, {
        stepId,
        seat: 'issue',
        epoch: 0,
        stepGeneration: 0,
        userId: owner,
      });
      expect(stamp).toBeTruthy();
      async function coder() {
        const cliInvocationId = randomUUID();
        await db.insert(schema.cliInvocations).values({
          id: cliInvocationId,
          taskId,
          taskStepId,
          mode: 'dag_parallel',
          prompt: 'test',
          startedAt: new Date(),
          claimContext: stamp,
        });
        const [issue] = await db
          .insert(schema.taskDagIssues)
          .values({
            taskId,
            dagPlanId: plan,
            level: 0,
            title: 'code',
            issueKey: cliInvocationId,
            cliInvocationId,
            outcome: 'running',
          })
          .returning();
        const token = signTaskToken(
          { aud: 'claims-mcp', taskId, taskStepId, cliInvocationId },
          secret,
        );
        const post = (summary: string, patch: Record<string, unknown> = {}) =>
          api.request('/claims-mcp/call', {
            method: 'POST',
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            body: JSON.stringify({
              tool: 'announce',
              arguments: { summary, kind: 'rename', paths: ['alone'], componentIds: [], ...patch },
            }),
          });
        return { post, cliInvocationId, issueId: issue!.id };
      }
      const events = () =>
        db.query.taskClaimEvents.findMany({
          where: and(
            eq(schema.taskClaimEvents.sourceTaskId, taskId),
            eq(schema.taskClaimEvents.kind, 'announce'),
          ),
        });
      return {
        taskId,
        taskStepId,
        stamp: stamp!,
        events,
        first: await coder(),
        second: await coder(),
      };
    }
    it('accepts a review-fix sender linked to a running coder', async () => {
      const { first, taskId, stamp } = await sender();
      await db
        .update(schema.cliInvocations)
        .set({ claimContext: { ...stamp, seat: 'review-fix' } })
        .where(eq(schema.cliInvocations.id, first.cliInvocationId));
      await db
        .update(schema.taskDagIssues)
        .set({ cliInvocationId: null, outcome: 'completed' })
        .where(eq(schema.taskDagIssues.id, first.issueId));
      await db.insert(schema.dagAgentRuns).values({
        taskId,
        dagIssueId: first.issueId,
        cliInvocationId: first.cliInvocationId,
        role: 'coder',
        iteration: 1,
        status: 'running',
        startedAt: new Date(),
      });
      expect((await first.post('review fix')).status).toBe(200);
    });

    it('accepts the repair sender named by Retry with AI', async () => {
      const { first, taskId, taskStepId, stamp } = await sender();
      const stepId = '07-phase-2-implement';
      await db
        .update(schema.tasks)
        .set({ currentStepId: stepId })
        .where(eq(schema.tasks.id, taskId));
      await db
        .update(schema.taskSteps)
        .set({
          stepId,
          aiFixContext: {
            priorError: 'failed',
            priorOutput: '',
            invocationId: first.cliInvocationId,
          },
        })
        .where(eq(schema.taskSteps.id, taskStepId));
      await db
        .update(schema.cliInvocations)
        .set({ mode: 'cli', claimContext: { ...stamp, seat: 'repair' } })
        .where(eq(schema.cliInvocations.id, first.cliInvocationId));
      expect((await first.post('repair')).status).toBe(200);
    });

    it('serializes the last slot across coders, charges zero hits, and replays after scrubbing', async () => {
      const { first, second, events } = await sender();
      for (let i = 0; i < 7; i++) expect((await first.post('change ' + i)).status).toBe(200);
      // Neither request can spend the last slot until both are queued on this repository's key.
      let requests!: Promise<Response[]>;
      const waiters = await db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${taskClaimsLockKey(repo)}, 0))`,
        );
        requests = Promise.all([first.post('left'), second.post('right')]);
        const deadline = Date.now() + CLAIM_WRITE_LIMITS.repositoryLockMs;
        do {
          const [row] = await tx.execute<{ count: number }>(sql`
            select count(distinct waiting.pid)::int as count
            from pg_locks held
            join pg_locks waiting using (locktype, database, classid, objid, objsubid)
            where held.pid = pg_backend_pid() and held.granted and held.locktype = 'advisory'
              and not waiting.granted
          `);
          if (row!.count === 2) return row!.count;
        } while (Date.now() < deadline);
        return 0;
      });
      const results = await requests;
      expect(waiters).toBe(2);
      expect(results.map((r) => r.status).sort()).toEqual([200, 429]);
      const rows = await events();
      expect(rows).toHaveLength(8);
      for (const row of rows)
        expect(
          await db.query.taskClaimEventDeliveries.findMany({
            where: eq(schema.taskClaimEventDeliveries.eventId, row.id),
          }),
        ).toEqual([]);
      const old = rows.find((row) => row.summary === 'change 0')!;
      await db
        .update(schema.taskClaimEvents)
        .set({ summary: null, summaryScrubbedAt: '2027-01-02 00:00:00' })
        .where(eq(schema.taskClaimEvents.id, old.id));
      expect(await (await second.post('change 0', { paths: ['alone', './alone'] })).json()).toEqual(
        { text: 'Accepted.' },
      );
      expect(await events()).toHaveLength(8);
    });
    it('addresses either direction and component-only peers once without foreign prose', async () => {
      const earlier = await task(foreign);
      await claim(earlier, ['b', 'Cargo.lock']);
      const { first, events } = await sender();
      const later = await task(),
        hot = await task();
      await claim(later, [], [component]);
      await claim(hot, ['Cargo.lock']);
      const result = await first.post('PRIVATE CANARY', {
        paths: ['a', 'b'],
        componentIds: [component],
      });
      expect(await result.json()).toEqual({ text: 'Accepted.' });
      const [event] = await events();
      const copies = await db.query.taskClaimEventDeliveries.findMany({
        where: eq(schema.taskClaimEventDeliveries.eventId, event!.id),
      });
      expect(copies).toHaveLength(2);
      expect(copies).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            state: 'prompt_pending',
            receiverTaskId: earlier,
            matchedPaths: ['b'],
            componentNames: [],
            sameOwnerAtSend: false,
          }),
          expect.objectContaining({
            state: 'prompt_pending',
            receiverTaskId: later,
            matchedPaths: [],
            componentNames: ['Shared component'],
          }),
        ]),
      );
      // Delivery rows carry a bigint order key, which JSON.stringify refuses.
      const text = JSON.stringify(
        [copies, await readClaimHistory(db, earlier, foreign)],
        (_k, v) => (typeof v === 'bigint' ? v.toString() : v),
      );
      expect(text).not.toContain('PRIVATE CANARY');
    });
    it('rolls back the source if the pending insert fails', async () => {
      const { first, events } = await sender();
      await claim(await task(), ['alone']);
      await db.execute(
        sql`alter table task_claim_event_deliveries add constraint test_refuse_pending check(state <> 'prompt_pending') not valid`,
      );
      try {
        expect((await first.post('atomic')).status).toBe(503);
        expect(await events()).toEqual([]);
      } finally {
        await db.execute(
          sql`alter table task_claim_event_deliveries drop constraint test_refuse_pending`,
        );
      }
      expect((await first.post('atomic')).status).toBe(200);
    });
    it('refuses direct calls with changed authority even when the bearer still verifies', async () => {
      const { first, taskId, taskStepId, stamp, events } = await sender();
      const inv = schema.cliInvocations;
      const send = () => first.post('rejected');
      enabled = false;
      expect((await send()).status).toBe(403);
      enabled = true;
      for (const patch of [
        { paths: ['Cargo.lock'] },
        { paths: ['unclaimed'] },
        { componentIds: [randomUUID()] },
        { replyTo: taskId },
        { role: 'coder' },
      ])
        expect((await first.post('rejected', patch)).status).toBe(400);
      for (const claimContext of [
        null,
        { ...stamp, inboundExposed: true },
        { ...stamp, seat: 'review-fix' },
        { ...stamp, epoch: 1 },
        { ...stamp, stepGeneration: 1 },
        { ...stamp, claimedAt: stamp.claimedAt + '1' },
      ]) {
        await db.update(inv).set({ claimContext }).where(eq(inv.id, first.cliInvocationId));
        expect((await send()).status).toBe(403);
      }
      await db.update(inv).set({ claimContext: stamp }).where(eq(inv.id, first.cliInvocationId));
      for (const state of [
        { deadAt: new Date() },
        { currentRound: 1 },
        { currentStepId: 'stale' },
        { status: 'failed' as const },
      ]) {
        await db.update(schema.tasks).set(state).where(eq(schema.tasks.id, taskId));
        expect((await send()).status).toBe(403);
        await db
          .update(schema.tasks)
          .set({
            deadAt: null,
            currentRound: 0,
            currentStepId: '06c-dag-execute',
            status: 'running',
          })
          .where(eq(schema.tasks.id, taskId));
      }
      await db
        .update(schema.taskDagIssues)
        .set({ cliInvocationId: null })
        .where(eq(schema.taskDagIssues.id, first.issueId));
      expect((await send()).status).toBe(403);
      await db.update(inv).set({ endedAt: new Date() }).where(eq(inv.taskStepId, taskStepId));
      expect((await send()).status).toBe(401);
      expect(await events()).toEqual([]);
    });
  });
  it('refuses another user reading the target task', async () => {
    const id = await task(foreign);
    expect((await app.request(`/${id}/claims`)).status).toBe(404);
  });
});

describe.skipIf(!url)('claim Proceed and park projection (real PostgreSQL)', () => {
  let db: Database;
  const owner = randomUUID(),
    foreign = randomUUID(),
    repo = randomUUID(),
    component = randomUUID();
  let taskId: string,
    planner: string,
    stepId: string,
    parkId: string,
    generation: string,
    holder: string;
  const stamp = '2026-12-20 11:00:00.123';
  const units = [
    { kind: 'single', key: 'spec', description: 'Our work', estimatedFiles: ['shared.ts'] },
  ];
  const app = new Hono<AppEnv>().route('/', taskClaimRoutes).onError(errorHandler);
  const proceed = (id = parkId, task = taskId) =>
    app.request(`/${task}/claims/proceed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parkId: id }),
    });
  const readPark = async () =>
    ((await (await app.request(`/${taskId}/claims`)).json()) as { park: TaskClaimParkView }).park;
  const park = () =>
    db.query.taskClaimParks.findFirst({ where: eq(schema.taskClaimParks.id, parkId) });
  const step = () => db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.id, stepId) });
  beforeAll(async () => {
    db = createDatabase(url!);
    h.db = db;
    h.userId = owner;
    await db.insert(schema.users).values(
      [owner, foreign].map((id) => ({
        id,
        emailEncrypted: randomUUID(),
        emailBlindIndex: id,
        passwordHash: randomUUID(),
      })),
    );
    await db
      .insert(schema.repositories)
      .values({ id: repo, userId: owner, name: 'proceed fixture', source: 'blank' });
    await db.insert(schema.planNodes).values({
      id: component,
      repositoryId: repo,
      title: 'Parser',
      kind: 'component',
      path: `${component}/`,
    });
    vi.spyOn(configService, 'getBoolean').mockImplementation(async () => h.enabled);
    vi.spyOn(configService, 'get').mockResolvedValue('60');
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    if (!db) return;
    await db.delete(schema.repositories).where(eq(schema.repositories.id, repo));
    await db.delete(schema.users).where(eq(schema.users.id, owner));
    await db.delete(schema.users).where(eq(schema.users.id, foreign));
    await db.$client.end({ timeout: 5 });
  });
  beforeEach(async () => {
    h.userId = owner;
    h.db = db;
    h.jobs = [];
    h.enqueueFailed = false;
    h.enabled = true;
    await db.delete(schema.tasks).where(eq(schema.tasks.repositoryId, repo));
    taskId = randomUUID();
    planner = randomUUID();
    stepId = randomUUID();
    parkId = randomUUID();
    generation = randomUUID();
    holder = randomUUID();
    await db.insert(schema.tasks).values([
      {
        id: taskId,
        userId: owner,
        repositoryId: repo,
        type: 'workflow',
        title: 'waiter',
        status: 'running',
        currentStepId: '07-phase-2-implement',
        currentRound: 0,
      },
      {
        id: holder,
        userId: foreign,
        repositoryId: repo,
        type: 'workflow',
        title: 'FOREIGN PRIVATE TITLE',
        status: 'waiting_user',
        currentStepId: 'gate',
        currentRound: 0,
      },
    ]);
    await db.insert(schema.taskSteps).values([
      {
        id: planner,
        taskId,
        stepId: '06b-sprint-planning',
        stepIndex: 6.2,
        title: 'plan',
        status: 'done',
        output: {
          claimAdmission: {
            version: 1,
            planningGeneration: generation,
            sourceGeneration: 0,
            state: 'verified',
            claimWritten: true,
            units: [],
          },
        },
      },
      {
        id: stepId,
        taskId,
        stepId: '07-phase-2-implement',
        stepIndex: 7,
        title: 'implement',
        status: 'pending',
        claimWaitId: parkId,
        waitingStartedAt: new Date(stamp.replace(' ', 'T') + 'Z'),
        carriedIdleMs: 17,
        output: { retained: true },
        statusMessage: 'obsolete copy',
      },
      {
        taskId: holder,
        stepId: 'gate',
        stepIndex: 8,
        title: 'holder gate',
        status: 'waiting_form',
        waitingStartedAt: new Date('2026-01-01T00:00:00Z'),
      },
    ]);
    await db.insert(schema.taskClaimParks).values({
      id: parkId,
      waiterTaskId: taskId,
      taskStepId: stepId,
      planningGeneration: generation,
      waitStartedAt: stamp,
      resumeState: {
        version: 1,
        phase: 'parked',
        source: { plannerStepId: planner, plannerGeneration: 0, stepGeneration: 0 },
        units,
      },
    });
    await db.insert(schema.taskClaims).values({
      taskId: holder,
      repositoryId: repo,
      claimedAt: '2026-01-01 00:00:00.000001',
      expectedFiles: ['shared.ts'],
      componentIds: [component],
    });
    await db.insert(schema.taskClaimDependencies).values([
      {
        waiterTaskId: taskId,
        planningGeneration: generation,
        unitKind: 'single',
        unitKey: 'spec',
        repositoryId: repo,
        holderTaskId: holder,
        holderClaimedAt: '2026-01-01 00:00:00.000001',
        overlapFiles: ['shared.ts'],
      },
      {
        waiterTaskId: taskId,
        planningGeneration: generation,
        unitKind: 'single',
        unitKey: 'other',
        repositoryId: repo,
        holderTaskId: holder,
        holderClaimedAt: '2026-01-01 00:00:00.000001',
        overlapFiles: ['other.ts'],
      },
      {
        waiterTaskId: taskId,
        planningGeneration: randomUUID(),
        unitKind: 'single',
        unitKey: 'spec',
        repositoryId: repo,
        holderTaskId: holder,
        holderClaimedAt: '2026-01-01 00:00:00.000001',
        overlapFiles: ['old.ts'],
      },
      {
        waiterTaskId: holder,
        planningGeneration: randomUUID(),
        unitKind: 'single',
        unitKey: 'spec',
        repositoryId: repo,
        holderTaskId: taskId,
        holderClaimedAt: '2026-01-01 00:00:00.000002',
        overlapFiles: ['holder.ts'],
      },
    ]);
  });
  it('Proceed retains live admission without taking the repository revival key', async () => {
    await db.transaction(async (tx) => {
      await lockRepositoryTasksKey(tx, repo);
      expect((await proceed()).status).toBe(200);
    });
    expect((await park())?.state).toBe('proceeded');
  }, 15000);
  it('hides an existing live park while the claims kill switch is off', async () => {
    expect(await readPark()).not.toBeNull();
    h.enabled = false;
    const response = await app.request(`/${taskId}/claims`);
    expect(await response.json()).toEqual({ claims: [], park: null });
    expect((await park())?.state).toBe('waiting');
    h.enabled = true;
    expect(await readPark()).not.toBeNull();
  });
  it('orders holders by tenure rather than dependency insertion order', async () => {
    const earlier = randomUUID();
    await db.insert(schema.tasks).values({
      id: earlier,
      userId: owner,
      repositoryId: repo,
      type: 'workflow',
      title: 'Earlier holder',
      status: 'running',
    });
    await db.insert(schema.taskClaimDependencies).values({
      waiterTaskId: taskId,
      planningGeneration: generation,
      unitKind: 'single',
      unitKey: 'spec',
      repositoryId: repo,
      holderTaskId: earlier,
      holderClaimedAt: '2025-12-01 00:00:00.000001',
      overlapFiles: ['earlier.ts'],
    });
    const first = await readPark();
    expect(first.holders.map((h) => h.overlappingFiles)).toEqual([['earlier.ts'], ['shared.ts']]);
    expect((await readPark()).holders).toEqual(first.holders);
  });
  it('retains aggregate path truncation across later edges of the same holder', async () => {
    await db
      .update(schema.taskClaimParks)
      .set({
        resumeState: {
          ...((await park())!.resumeState as object),
          units: ['spec', 'other', 'third'].map((key) => ({ ...units[0]!, key })),
        },
      })
      .where(eq(schema.taskClaimParks.id, parkId));
    await db
      .update(schema.taskClaimDependencies)
      .set({ overlapFiles: ['a.ts', 'b.ts'] })
      .where(
        and(
          eq(schema.taskClaimDependencies.waiterTaskId, taskId),
          eq(schema.taskClaimDependencies.unitKey, 'spec'),
          eq(schema.taskClaimDependencies.planningGeneration, generation),
        ),
      );
    await db.insert(schema.taskClaimDependencies).values({
      waiterTaskId: taskId,
      planningGeneration: generation,
      unitKind: 'single',
      unitKey: 'third',
      repositoryId: repo,
      holderTaskId: holder,
      holderClaimedAt: '2026-01-01 00:00:00.000001',
      overlapFiles: ['a.ts'],
    });
    const view = await readTaskClaimPark(db, taskId, owner, 2);
    expect(view!.holders[0]).toMatchObject({
      overlappingFiles: ['a.ts', 'b.ts'],
      overlappingFilesTruncated: true,
    });
  });
  it.each(['waiting_cli', 'waiting_form'] as const)(
    'Proceed accepts a waiting park whose step is %s',
    async (status) => {
      await db
        .update(schema.taskSteps)
        .set({
          status,
          formSchema:
            status === 'waiting_form'
              ? { title: 'Merge guidance', fields: [], submitAction: 'clarify' }
              : null,
        })
        .where(eq(schema.taskSteps.id, stepId));
      const response = await proceed();
      expect(response.status).toBe(200);
      expect(await step()).toMatchObject({
        status: 'pending',
        claimWaitId: null,
        waitingStartedAt: null,
        formSchema: null,
      });
      expect(h.jobs).toHaveLength(1);
      expect((await park())?.state).toBe('proceeded');
    },
  );
  it('projects a resuming continuation journal with no Proceed action', async () => {
    const releaseSet = [
      {
        repositoryId: repo,
        holderTaskId: holder,
        claimedAt: '2026-01-01 00:00:00.000001',
        outcome: 'ended_without_landing' as const,
        landedCommit: null,
        landedBase: null,
      },
    ];
    const journal = claimResumeSchema.parse({
      version: 1,
      source: { plannerStepId: planner, plannerGeneration: 0, stepGeneration: 0 },
      releaseSet,
      releaseSetId: releaseSetIdentity(releaseSet),
      units,
      baseBranch: null,
      baseCommit: null,
      merge: { status: 'skipped' },
      revisit: {
        invocationId: null,
        payload: null,
        enqueued: false,
        decision: null,
        failure: null,
      },
      applied: false,
    });
    await db
      .update(schema.taskClaimParks)
      .set({ state: 'resuming', resumeState: journal })
      .where(eq(schema.taskClaimParks.id, parkId));
    expect(await readPark()).toMatchObject({
      id: parkId,
      state: 'resuming',
      proceedAvailable: false,
      units: [{ kind: 'single', key: 'spec' }],
    });
    expect((await readPark()).holders).toHaveLength(1);
  });
  it.each([
    [59, false],
    [60, true],
  ] as const)(
    'projects a waiting_pr holder at %s minutes as waitingOnPerson=%s',
    async (minutes, expected) => {
      await db
        .update(schema.tasks)
        .set({ status: 'waiting_pr' })
        .where(eq(schema.tasks.id, holder));
      await db
        .update(schema.taskSteps)
        .set({
          status: 'waiting_form',
          waitingStartedAt: sql`timezone('UTC', clock_timestamp()) - ${minutes} * interval '1 minute'`,
        })
        .where(eq(schema.taskSteps.taskId, holder));
      expect((await readPark()).holders[0]?.waitingOnPerson).toBe(expected);
    },
  );
  it('refuses another owner and invalid body', async () => {
    h.userId = foreign;
    expect((await proceed()).status).toBe(404);
    h.userId = owner;
    expect((await proceed('bad')).status).toBe(400);
    expect((await proceed(parkId, randomUUID())).status).toBe(404);
  });
  it.each([
    'state',
    'pointer',
    'stamp',
    'generation',
    'plannerGeneration',
    'stepGeneration',
    'currentStep',
    'failed',
    'completed',
    'cancelled',
    'dead',
  ])('refuses a stale %s with stable code', async (kind) => {
    if (kind === 'state')
      await db
        .update(schema.taskClaimParks)
        .set({ state: 'superseded' })
        .where(eq(schema.taskClaimParks.id, parkId));
    if (kind === 'pointer')
      await db
        .update(schema.taskSteps)
        .set({ claimWaitId: randomUUID() })
        .where(eq(schema.taskSteps.id, stepId));
    if (kind === 'stamp')
      await db
        .update(schema.taskSteps)
        .set({ waitingStartedAt: null })
        .where(eq(schema.taskSteps.id, stepId));
    if (kind === 'generation')
      await db
        .update(schema.taskClaimParks)
        .set({ planningGeneration: randomUUID() })
        .where(eq(schema.taskClaimParks.id, parkId));
    if (kind === 'plannerGeneration')
      await db
        .update(schema.taskSteps)
        .set({ rerunGeneration: 1 })
        .where(eq(schema.taskSteps.id, planner));
    if (kind === 'stepGeneration')
      await db
        .update(schema.taskSteps)
        .set({ rerunGeneration: 1 })
        .where(eq(schema.taskSteps.id, stepId));
    if (kind === 'currentStep')
      await db
        .update(schema.tasks)
        .set({ currentStepId: 'elsewhere' })
        .where(eq(schema.tasks.id, taskId));
    if (kind === 'failed' || kind === 'completed' || kind === 'cancelled')
      await db.update(schema.tasks).set({ status: kind }).where(eq(schema.tasks.id, taskId));
    if (kind === 'dead')
      await db.update(schema.tasks).set({ deadAt: new Date() }).where(eq(schema.tasks.id, taskId));
    const res = await proceed();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'claim_park_stale' });
    expect(h.jobs).toEqual([]);
  });
  it('refuses resuming with its own code', async () => {
    await db
      .update(schema.taskClaimParks)
      .set({ state: 'resuming' })
      .where(eq(schema.taskClaimParks.id, parkId));
    const res = await proceed();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'claim_park_resuming' });
  });
  it('refuses a park whose base move still owes its file hand-back', async () => {
    const before = (await park())!.resumeState as object;
    const sha = (c: string) => c.repeat(40);
    await db
      .update(schema.taskClaimParks)
      .set({
        resumeState: { ...before, landingMove: { base: 'main', before: sha('a'), tip: sha('b') } },
      })
      .where(eq(schema.taskClaimParks.id, parkId));
    const res = await proceed();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'claim_park_recovering' });
    expect(await park()).toMatchObject({ state: 'waiting' });
  });
  it('publishes once per park, addressing each changed holder tenure with only its paths', async () => {
    const other = randomUUID();
    await db.insert(schema.tasks).values({
      id: other,
      userId: owner,
      repositoryId: repo,
      type: 'workflow',
      title: 'Second',
      status: 'running',
    });
    await db.insert(schema.taskClaims).values({
      taskId: other,
      repositoryId: repo,
      claimedAt: '2026-01-01 00:00:00.000002',
      expectedFiles: ['second.ts'],
    });
    await db.insert(schema.taskClaimDependencies).values({
      waiterTaskId: taskId,
      planningGeneration: generation,
      unitKind: 'single',
      unitKey: 'spec',
      repositoryId: repo,
      holderTaskId: other,
      holderClaimedAt: '2026-01-01 00:00:00.000002',
      overlapFiles: ['second.ts', '😃'.repeat(300)],
    });
    expect((await proceed()).status).toBe(200);
    expect((await proceed()).status).toBe(200);
    const events = await db.query.taskClaimEvents.findMany({
      where: eq(schema.taskClaimEvents.parkId, parkId),
    });
    expect(events).toMatchObject([
      { kind: 'proceeded', data: { paths: ['second.ts', 'shared.ts'], matchesIncomplete: true } },
    ]);
    const deliveries = await db.query.taskClaimEventDeliveries.findMany({
      where: eq(schema.taskClaimEventDeliveries.eventId, events[0]!.id),
    });
    expect(deliveries).toHaveLength(2);
    expect(deliveries).toContainEqual(
      expect.objectContaining({
        receiverTaskId: other,
        receiverClaimedAt: '2026-01-01 00:00:00.000002',
        matchedPaths: ['second.ts'],
        matchesIncomplete: true,
        sameOwnerAtSend: true,
        state: 'visible',
      }),
    );
    expect(deliveries).toContainEqual(
      expect.objectContaining({
        receiverTaskId: holder,
        receiverClaimedAt: '2026-01-01 00:00:00.000001',
        matchedPaths: ['shared.ts'],
        matchesIncomplete: false,
        sameOwnerAtSend: false,
        state: 'visible',
      }),
    );
    expect(h.jobs).toHaveLength(1);
  });
  it('publishes Proceed but hides history while claims are disabled', async () => {
    h.enabled = false;
    expect((await proceed()).status).toBe(200);
    expect(
      await db.query.taskClaimEvents.findFirst({
        where: eq(schema.taskClaimEvents.parkId, parkId),
      }),
    ).toMatchObject({ kind: 'proceeded', sourceTaskId: taskId });
    const history = await app.request(`/${taskId}/claims/events`);
    expect(await history.json()).toEqual({ items: [], nextCursor: null });
  });
  it('settles once, scopes dependencies, keeps released and holder rows, and replays without writes', async () => {
    const releasedHolder = randomUUID();
    await db.insert(schema.taskClaimDependencies).values({
      waiterTaskId: taskId,
      planningGeneration: generation,
      unitKind: 'single',
      unitKey: 'spec',
      repositoryId: repo,
      holderTaskId: releasedHolder,
      holderClaimedAt: '2026-01-01 00:00:00.000003',
      state: 'released',
      resolvedAt: '2026-01-02 00:00:00',
      overlapFiles: [],
    });
    const holderBefore = await db.query.tasks.findFirst({ where: eq(schema.tasks.id, holder) });
    const edgesBefore = await db.select().from(schema.taskClaimDependencies);
    const response = await proceed();
    expect(response.status).toBe(200);
    expect(await park()).toMatchObject({
      state: 'proceeded',
      proceededBy: owner,
      proceededAt: expect.any(String),
    });
    expect(await step()).toMatchObject({
      status: 'pending',
      claimWaitId: null,
      waitingStartedAt: null,
      statusMessage: null,
      output: { retained: true },
    });
    expect((await step())!.carriedIdleMs).toBeGreaterThan(17);
    const edges = await db.select().from(schema.taskClaimDependencies);
    expect(edges.filter((d) => d.state === 'proceeded')).toHaveLength(1);
    expect(edges.find((d) => d.state === 'proceeded')).toMatchObject({
      resolvedByParkId: parkId,
      resolvedAt: expect.any(String),
    });
    for (const old of edgesBefore.filter(
      (d) =>
        d.waiterTaskId === holder ||
        d.state === 'released' ||
        d.unitKey === 'other' ||
        d.planningGeneration !== generation,
    ))
      expect(edges).toContainEqual(old);
    expect(await db.query.tasks.findFirst({ where: eq(schema.tasks.id, holder) })).toEqual(
      holderBefore,
    );
    expect(h.jobs).toHaveLength(1);
    const events = await db.query.taskEvents.findMany({
      where: eq(schema.taskEvents.taskId, taskId),
    });
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(holder);
    const before = { park: await park(), step: await step(), edges, events };
    const replay = await proceed();
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(await response.json());
    expect({
      park: await park(),
      step: await step(),
      edges: await db.select().from(schema.taskClaimDependencies),
      events: await db.query.taskEvents.findMany({ where: eq(schema.taskEvents.taskId, taskId) }),
    }).toEqual(before);
    expect(h.jobs).toHaveLength(1);
  });
  it('keeps the committed pending handoff when enqueue fails', async () => {
    h.enqueueFailed = true;
    expect((await proceed()).status).toBe(200);
    expect(await step()).toMatchObject({
      status: 'pending',
      claimWaitId: null,
      waitingStartedAt: null,
    });
  });
  it.each([true, false])(
    'serializes release continuation and Proceed at a real row-lock barrier (release first=%s)',
    async (releaseFirst) => {
      // Hold the exact ordered step lock; observe the competing request blocked in PG,
      // then commit the winning transition. No sleeps or timing-based ordering.
      let unlock!: () => void, ready!: () => void;
      const acquired = new Promise<void>((r) => {
        ready = r;
      });
      const gate = new Promise<void>((r) => {
        unlock = r;
      });
      const winning = db.transaction(async (tx) => {
        await tx.execute(
          sql`select id from task_steps where task_id = ${taskId}::uuid order by id for no key update`,
        );
        ready();
        await gate;
        if (releaseFirst)
          await tx
            .update(schema.taskClaimParks)
            .set({ state: 'resuming' })
            .where(eq(schema.taskClaimParks.id, parkId));
      });
      await acquired;
      const pending = proceed();
      try {
        const deadline = performance.now() + 5000;
        let blocked = false;
        while (performance.now() < deadline) {
          const result = await db.execute(
            sql`select exists(select 1 from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0) as blocked`,
          );
          if (result[0]?.blocked) {
            blocked = true;
            break;
          }
        }
        expect(blocked).toBe(true);
      } finally {
        unlock();
        await winning;
      }
      const res = await pending;
      expect(res.status).toBe(releaseFirst ? 409 : 200);
      if (!releaseFirst) {
        const result = await db.transaction(async (tx) => {
          await tx.execute(
            sql`select id from task_steps where task_id = ${taskId}::uuid order by id for no key update`,
          );
          return tx
            .update(schema.taskClaimParks)
            .set({ state: 'resuming' })
            .where(
              and(eq(schema.taskClaimParks.id, parkId), eq(schema.taskClaimParks.state, 'waiting')),
            )
            .returning();
        });
        expect(result).toHaveLength(0);
      }
      expect((await park())!.state).toBe(releaseFirst ? 'resuming' : 'proceeded');
      expect((await step())!.claimWaitId).toBe(releaseFirst ? parkId : null);
    },
  );
  it('projects only paths, component names and the person boolean for a foreign holder', async () => {
    const projected = await readPark();
    expect(projected).toMatchObject({
      id: parkId,
      taskStepId: stepId,
      units: [{ kind: 'single', key: 'spec' }],
      thresholdMinutes: 60,
      proceedAvailable: true,
    });
    expect(projected.holders).toEqual([
      {
        overlappingFiles: ['shared.ts'],
        overlappingFilesTruncated: false,
        components: ['Parser'],
        waitingOnPerson: true,
      },
    ]);
    const text = JSON.stringify(projected.holders);
    for (const secret of [
      holder,
      foreign,
      'FOREIGN PRIVATE TITLE',
      '2026-',
      'title',
      'userId',
      'taskId',
      'waitStartedAt',
    ])
      expect(text).not.toContain(secret);
    await db.update(schema.tasks).set({ userId: owner }).where(eq(schema.tasks.id, holder));
    expect((await readPark()).holders[0]!.task).toEqual({
      id: holder,
      title: 'FOREIGN PRIVATE TITLE',
    });
  });

  it('uses the database clock, ignores a submitted form, and keeps a failed holder unresolved', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    try {
      expect((await readPark()).holders[0]!.waitingOnPerson).toBe(true);
    } finally {
      clock.mockRestore();
    }
    await db
      .update(schema.taskSteps)
      .set({ waitingStartedAt: null })
      .where(eq(schema.taskSteps.taskId, holder));
    expect((await readPark()).holders[0]!.waitingOnPerson).toBe(false);
    await db
      .update(schema.tasks)
      .set({ userId: owner, status: 'failed' })
      .where(eq(schema.tasks.id, holder));
    expect((await readPark()).holders[0]).toMatchObject({
      task: { id: holder, notRunning: true },
      waitingOnPerson: false,
    });
    const [edge] = await db
      .select()
      .from(schema.taskClaimDependencies)
      .where(
        and(
          eq(schema.taskClaimDependencies.waiterTaskId, taskId),
          eq(schema.taskClaimDependencies.unitKey, 'spec'),
          eq(schema.taskClaimDependencies.planningGeneration, generation),
        ),
      );
    expect(edge!.state).toBe('unresolved');
  });
  it.each(['task_events', 'task_claim_event_deliveries'])(
    'rolls back park, dependencies and step when %s cannot be written',
    async (table) => {
      const condition =
        table === 'task_events'
          ? `NEW.task_id = '${taskId}'::uuid and NEW.event_type = 'task.claim_proceeded'`
          : `NEW.receiver_task_id = '${holder}'::uuid`;
      const name = 'p6b_event_' + randomUUID().replaceAll('-', '');
      await db.execute(
        sql.raw(
          `create function ${name}() returns trigger language plpgsql as $$ begin if ${condition} then raise exception using errcode = 'P0001', message = 'fixture event refused'; end if; return NEW; end $$`,
        ),
      );
      await db.execute(
        sql.raw(
          `create trigger ${name} before insert on ${table} for each row execute function ${name}()`,
        ),
      );
      const before = {
        park: await park(),
        step: await step(),
        edges: await db.select().from(schema.taskClaimDependencies),
      };
      try {
        expect((await proceed()).status).toBe(500);
        expect({
          park: await park(),
          step: await step(),
          edges: await db.select().from(schema.taskClaimDependencies),
        }).toEqual(before);
        expect(h.jobs).toEqual([]);
        expect(
          await db.query.taskClaimEvents.findFirst({
            where: eq(schema.taskClaimEvents.parkId, parkId),
          }),
        ).toBeUndefined();
        expect(
          await db.query.taskEvents.findFirst({ where: eq(schema.taskEvents.taskId, taskId) }),
        ).toBeUndefined();
      } finally {
        await db.execute(sql.raw(`drop trigger ${name} on ${table}`));
        await db.execute(sql.raw(`drop function ${name}()`));
      }
    },
  );
  it.each(['pointer', 'stamp', 'state', 'generation', 'terminal', 'dead'])(
    'hides a stale park projection (%s)',
    async (kind) => {
      if (kind === 'pointer')
        await db
          .update(schema.taskSteps)
          .set({ claimWaitId: null })
          .where(eq(schema.taskSteps.id, stepId));
      if (kind === 'stamp')
        await db
          .update(schema.taskSteps)
          .set({ waitingStartedAt: null })
          .where(eq(schema.taskSteps.id, stepId));
      if (kind === 'state')
        await db
          .update(schema.taskClaimParks)
          .set({ state: 'proceeded' })
          .where(eq(schema.taskClaimParks.id, parkId));
      if (kind === 'generation')
        await db
          .update(schema.taskClaimParks)
          .set({ planningGeneration: randomUUID() })
          .where(eq(schema.taskClaimParks.id, parkId));
      if (kind === 'terminal')
        await db.update(schema.tasks).set({ status: 'failed' }).where(eq(schema.tasks.id, taskId));
      if (kind === 'dead')
        await db
          .update(schema.tasks)
          .set({ deadAt: new Date() })
          .where(eq(schema.tasks.id, taskId));
      expect(await readPark()).toBeNull();
    },
  );
});
