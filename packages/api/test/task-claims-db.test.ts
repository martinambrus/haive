import type { TaskClaimView } from '@haive/shared/task-claim-paths';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { createDatabase, hasPgCode, schema, type Database } from '@haive/database';
import { Hono } from 'hono';
import {
  withTaskClaimRevival,
  writeTaskClaim,
  refreshTaskClaim,
  CLAIM_OVERLAP_EVENT,
  CLAIM_WRITE_LIMITS,
  taskClaimsLockKey,
  readTaskClaims,
} from '@haive/shared/task-claims';
import { configService } from '@haive/shared';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const url = process.env.TASK_CLAIMS_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/task_claims_test'))
  throw new Error('Use a dedicated task_claims_test database');
const h = vi.hoisted(() => ({ db: undefined as unknown, userId: '', enabled: true }));
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (k: string, v: string) => void }, next: () => unknown) => {
    c.set('userId', h.userId);
    await next();
  },
}));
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
    expect(await panel(a)).toEqual({ claims: [] });
    h.enabled = true;
    await claim(await task(owner, 'onboarding'), ['a.ts']);
    expect(await db.select().from(schema.taskClaims)).toHaveLength(1);
  });
  it('refuses another user reading the target task', async () => {
    const id = await task(foreign);
    expect((await app.request(`/${id}/claims`)).status).toBe(404);
  });
});
