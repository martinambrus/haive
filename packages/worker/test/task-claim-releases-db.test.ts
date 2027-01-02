import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { createDatabase, schema, type Database } from '@haive/database';
import { CONFIG_KEYS, configService } from '@haive/shared';
import * as claims from '@haive/shared/task-claims';
import { pollLockBarrier } from './support/benchmark-lock-barrier.js';
import { markTaskRunningWithStep } from '../src/queues/task-queue.js';

const url = process.env.TASK_CLAIM_RELEASES_TEST_URL;
if (url && new URL(url).pathname !== '/task_claim_releases_test')
  throw new Error('Use a dedicated task_claim_releases_test database');
describe.skipIf(!url)('claim releases (real PostgreSQL)', () => {
  let db: Database;
  const owner = randomUUID();
  let repo: string;
  let enabled = true;
  beforeAll(async () => {
    db = createDatabase(url!);
    await db.insert(schema.users).values({
      id: owner,
      emailEncrypted: 'fixture',
      emailBlindIndex: owner,
      passwordHash: 'fixture',
    });
    vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');
    vi.spyOn(configService, 'getBoolean').mockImplementation(
      async (key) => key === CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED && enabled,
    );
  });
  beforeEach(async () => {
    enabled = true;
    await claims.reconcileTaskClaimReleases(db);
    repo = randomUUID();
    await db
      .insert(schema.repositories)
      .values({ id: repo, userId: owner, name: 'release fixture', source: 'blank' });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    if (!db) return;
    await db.execute(
      sql`delete from task_claim_releases where holder_task_id in (select id from tasks where user_id = ${owner}::uuid)`,
    );
    await db.delete(schema.users).where(eq(schema.users.id, owner));
    await db.$client.end({ timeout: 5 });
  });
  async function task() {
    const id = randomUUID();
    await db.insert(schema.tasks).values({
      id,
      userId: owner,
      repositoryId: repo,
      type: 'workflow',
      title: 'fixture',
      status: 'running',
    });
    await claims.writeTaskClaim(db, { taskId: id, expectedFiles: ['a.ts'], componentIds: [] });
    return id;
  }
  const end = (id: string, status: 'completed' | 'failed' | 'cancelled' = 'completed') =>
    db.update(schema.tasks).set({ status, completedAt: new Date() }).where(eq(schema.tasks.id, id));
  const facts = (id: string) =>
    db
      .select()
      .from(schema.taskClaimEvents)
      .where(eq(schema.taskClaimEvents.sourceTaskId, id))
      .orderBy(schema.taskClaimEvents.createdAt);
  const releases = (id: string) =>
    db.select().from(schema.taskClaimReleases).where(eq(schema.taskClaimReleases.holderTaskId, id));
  const claim = async (id: string) =>
    (await db.select().from(schema.taskClaims).where(eq(schema.taskClaims.taskId, id)))[0]!;
  const revive = (id: string) =>
    db.transaction((tx) =>
      claims.withTaskClaimRevival(tx, id, async () => {
        await tx
          .update(schema.tasks)
          .set({ status: 'running', completedAt: null })
          .where(eq(schema.tasks.id, id));
      }),
    );
  const prUrl = 'https://forge.invalid/pr/1';
  async function step(id: string, key: string, output: Record<string, unknown>) {
    await db.insert(schema.taskSteps).values({
      taskId: id,
      stepId: key,
      stepIndex: key.startsWith('12') ? 12 : 13,
      title: 'ending fixture',
      status: 'done',
      output,
    });
  }
  async function assertEnding(id: string, outcome = 'ended_without_landing') {
    await end(id);
    expect(await claims.recordTaskClaimRelease(db, id)).toBe(true);
    expect(await releases(id)).toMatchObject([{ outcome }]);
    expect((await facts(id)).map((f) => f.kind)).toEqual(['made', outcome]);
  }
  async function pollObservation(id: string, state: string, offset: string) {
    await db.execute(sql`update tasks set pr_state = ${state}, pr_url = ${prUrl},
      pr_merged_at = (select claimed_at + ${offset}::interval from task_claims where task_id = ${id}::uuid)
      where id = ${id}::uuid`);
  }
  it('keep leaves a completed cleanup step but no landing proof', async () => {
    const id = await task();
    await step(id, '12-worktree-cleanup', { action: 'keep', worktreeKept: true });
    await assertEnding(id);
  });
  it('remove_only removes a worktree without landing', async () => {
    const id = await task();
    await step(id, '12-worktree-cleanup', { action: 'remove_only', worktreeRemoved: true });
    await assertEnding(id);
  });
  it('closed PR finalization has a poll observation without a merge', async () => {
    const id = await task();
    await pollObservation(id, 'closed', '1 second');
    await step(id, '13-pr-wait', { action: 'finalize', prUrl });
    await assertEnding(id);
  });
  it('manual finalize of 13-pr-wait without any poll observation does not land', async () => {
    const id = await task();
    await db
      .update(schema.tasks)
      .set({ prUrl, prFinalizeMode: 'manual' })
      .where(eq(schema.tasks.id, id));
    await step(id, '13-pr-wait', { action: 'finalize', prUrl, merged: true });
    await assertEnding(id);
  });
  it('unproven merge output and display copy never prove landing', async () => {
    const id = await task();
    await step(id, '12-worktree-cleanup', { action: 'merge_remove', merged: true });
    await db
      .update(schema.tasks)
      .set({ errorMessage: 'merged successfully' })
      .where(eq(schema.tasks.id, id));
    await assertEnding(id);
  });
  it('SQL selects a current-tenure PR event even ahead of its event wall clock', async () => {
    const id = await task();
    const ahead = '2099-01-01 00:00:00.234567';
    await db
      .update(schema.taskClaims)
      .set({ claimedAt: ahead })
      .where(eq(schema.taskClaims.taskId, id));
    await db.insert(schema.taskEvents).values({
      taskId: id,
      eventType: 'task.pr_merged',
      payload: { version: 1, prUrl, claimTenure: ahead },
    });
    await assertEnding(id, 'landed');
  });
  it('SQL excludes a PR event tagged with a different tenure even when created later', async () => {
    const id = await task();
    await db.insert(schema.taskEvents).values({
      taskId: id,
      eventType: 'task.pr_merged',
      payload: { version: 1, prUrl, claimTenure: '2000-01-01 00:00:00.000001' },
    });
    await assertEnding(id);
  });
  it('SQL admits an untagged legacy PR event after the claim', async () => {
    const id = await task();
    await db
      .insert(schema.taskEvents)
      .values({ taskId: id, eventType: 'task.pr_merged', payload: { version: 1, prUrl } });
    await assertEnding(id, 'landed');
  });
  it('SQL excludes an untagged legacy PR event before the claim', async () => {
    const id = await task();
    await db.insert(schema.taskEvents).values({
      taskId: id,
      eventType: 'task.pr_merged',
      createdAt: new Date('2000-01-01T00:00:00Z'),
      payload: { version: 1, prUrl },
    });
    await assertEnding(id);
  });
  it('legacyPrMerged lands a poll observation after the current claim without an event', async () => {
    const id = await task();
    await pollObservation(id, 'merged', '1 microsecond');
    await assertEnding(id, 'landed');
  });
  it('legacyPrMerged excludes a merge before the current claim', async () => {
    const id = await task();
    await pollObservation(id, 'merged', '-1 microsecond');
    await assertEnding(id);
  });
  it('an open poll observation cannot land even with a later merged timestamp', async () => {
    const id = await task();
    await pollObservation(id, 'open', '1 second');
    await assertEnding(id);
  });
  it('double release has exactly one immutable row with full tenure precision', async () => {
    const id = await task();
    const before = await claim(id);
    await end(id);
    await claims.recordTaskClaimRelease(db, id);
    await claims.recordTaskClaimRelease(db, id);
    expect(await releases(id)).toMatchObject([
      { claimedAt: before.claimedAt, outcome: 'ended_without_landing' },
    ]);
    expect(await releases(id)).toHaveLength(1);
  });
  it('keeps release history without delivering to a cancelled waiter or a released tenure', async () => {
    const holder = await task(),
      cancelled = await task(),
      released = await task();
    const tenure = (await claim(holder)).claimedAt;
    await db.insert(schema.taskClaimDependencies).values(
      [cancelled, released].map((waiterTaskId) => ({
        waiterTaskId,
        planningGeneration: randomUUID(),
        unitKind: 'single' as const,
        unitKey: 'spec',
        repositoryId: repo,
        holderTaskId: holder,
        holderClaimedAt: tenure,
        overlapFiles: ['a.ts'],
      })),
    );
    await end(cancelled, 'cancelled');
    await end(released, 'failed');
    expect(await claims.recordTaskClaimRelease(db, released)).toBe(true);
    enabled = false;
    await revive(released);
    enabled = true;
    await assertEnding(holder);
    const release = (await facts(holder))[1]!;
    expect(
      await db.query.taskClaimEventDeliveries.findMany({
        where: eq(schema.taskClaimEventDeliveries.eventId, release.id),
      }),
    ).toEqual([]);
  });
  it('rolls back the ledger on publication failure and reconciles exact waiters after scope moves', async () => {
    const id = await task(),
      waiter = await task(),
      stale = await task();
    const tenure = (await claim(id)).claimedAt;
    await db.insert(schema.taskClaimDependencies).values(
      [waiter, stale].map((waiterTaskId) => ({
        waiterTaskId,
        planningGeneration: randomUUID(),
        unitKind: 'single' as const,
        unitKey: 'spec',
        repositoryId: repo,
        holderTaskId: id,
        holderClaimedAt: waiterTaskId === waiter ? tenure : '2001-01-01 00:00:00.000001',
        overlapFiles: ['a.ts', '😃'.repeat(300)],
      })),
    );
    await claims.writeTaskClaim(db, { taskId: id, expectedFiles: ['moved.ts'], componentIds: [] });
    await end(id);
    const name = 'refuse_' + randomUUID().replaceAll('-', '');
    await db.execute(
      sql.raw(
        `create function ${name}() returns trigger language plpgsql as $$ begin raise exception 'fixture'; end $$`,
      ),
    );
    await db.execute(
      sql.raw(
        `create trigger ${name} before insert on task_claim_event_deliveries for each row execute function ${name}()`,
      ),
    );
    try {
      await expect(claims.recordTaskClaimRelease(db, id)).rejects.toThrow();
      expect(await releases(id)).toEqual([]);
      expect((await facts(id)).map((f) => f.kind)).toEqual(['made', 'grown']);
    } finally {
      await db.execute(sql.raw(`drop trigger ${name} on task_claim_event_deliveries`));
      await db.execute(sql.raw(`drop function ${name}()`));
    }
    expect(await claims.reconcileTaskClaimReleases(db)).toBe(1);
    expect(await claims.recordTaskClaimRelease(db, id)).toBe(false);
    const rows = await facts(id);
    expect(rows.map((f) => f.kind)).toEqual(['made', 'grown', 'ended_without_landing']);
    // The cut is the waiter's own match, so only its delivery carries the flag.
    expect(rows[2]?.data).toMatchObject({ matchesIncomplete: false });
    expect(
      await db.query.taskClaimEventDeliveries.findMany({
        where: eq(schema.taskClaimEventDeliveries.eventId, rows[2]!.id),
      }),
    ).toMatchObject([
      { receiverTaskId: waiter, matchedPaths: ['a.ts'], state: 'visible', matchesIncomplete: true },
    ]);
  });
  it('hook races reconciler behind a repository-lock barrier: one row', async () => {
    const id = await task();
    await end(id);
    const held = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let barrierPid: number;
    const barrier = db.transaction(async (tx) => {
      const [pid] = await tx.execute(sql`select pg_backend_pid() as pid`);
      barrierPid = Number(pid!.pid);
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${claims.taskClaimsLockKey(repo)}, 0))`,
      );
      held.resolve();
      await release.promise;
    });
    await held.promise;
    const hook = claims.recordTaskClaimRelease(db, id);
    const sweep = claims.reconcileTaskClaimReleases(db);
    try {
      await pollLockBarrier(
        async () => {
          const [blocked] = await db.execute(sql`select count(*)::int as n from pg_stat_activity
          where ${barrierPid!}::int = any(pg_blocking_pids(pid))`);
          return Number(blocked!.n) === 2;
        },
        { timeoutMs: 750 },
      );
    } finally {
      release.resolve();
      await Promise.all([barrier, hook, sweep]);
    }
    expect(await releases(id)).toHaveLength(1);
  });
  it('repairs terminal commit followed by a crash before the hook, in bounded batches', async () => {
    expect(claims.CLAIM_RELEASE_BATCH_SIZE).toBe(100);
    const ids = await Promise.all([task(), task()]);
    for (const id of ids) await end(id);
    expect(await releases(ids[0]!)).toHaveLength(0);
    expect(await claims.reconcileTaskClaimReleases(db, { batchSize: 1 })).toBe(1);
    expect(await claims.reconcileTaskClaimReleases(db, { batchSize: 1 })).toBe(1);
    expect(await claims.reconcileTaskClaimReleases(db)).toBe(0);
    for (const id of ids) expect(await releases(id)).toHaveLength(1);
  });
  it.each(['failed', 'completed'] as const)(
    'reviving %s rotates before becoming live and retains the old release',
    async (status) => {
      const id = await task();
      const old = await claim(id);
      await end(id, status);
      // Deliberately omit the hook: revival must preserve the ended tenure itself.
      await revive(id);
      const next = await claim(id);
      expect(next.claimedAt > old.claimedAt).toBe(true);
      expect(await facts(id)).toMatchObject([
        { kind: 'made', sourceClaimedAt: old.claimedAt },
        { kind: 'ended_without_landing', sourceClaimedAt: old.claimedAt },
        { kind: 'made', sourceClaimedAt: next.claimedAt },
      ]);
      expect(await releases(id)).toMatchObject([{ claimedAt: old.claimedAt }]);
      await claims.writeTaskClaim(db, { taskId: id, expectedFiles: ['b.ts'], componentIds: [] });
      expect((await claim(id)).claimedAt).toBe(next.claimedAt);
      await end(id);
      await claims.recordTaskClaimRelease(db, id);
      expect(await releases(id)).toHaveLength(2);
    },
  );
  it('a delayed revival rotates the current tenure after another revival and ending', async () => {
    const id = await task();
    const old = await claim(id);
    await end(id, 'failed');
    const firstPrepared = Promise.withResolvers<void>();
    const finishFirst = Promise.withResolvers<void>();
    const secondRead = Promise.withResolvers<void>();
    const resumeSecond = Promise.withResolvers<void>();
    const first = db.transaction((tx) =>
      claims.withTaskClaimRevival(tx, id, async () => {
        firstPrepared.resolve();
        await finishFirst.promise;
        await tx.update(schema.tasks).set({ status: 'running' }).where(eq(schema.tasks.id, id));
      }),
    );
    let second: Promise<void> | undefined;
    try {
      await firstPrepared.promise;
      second = db.transaction(async (tx) => {
        const readClaim = tx.query.taskClaims.findFirst.bind(tx.query.taskClaims);
        const read = vi.spyOn(tx.query.taskClaims, 'findFirst').mockImplementationOnce((query) => {
          const pending = readClaim(query);
          const execute = pending.execute.bind(pending);
          vi.spyOn(pending, 'execute').mockImplementationOnce(async () => {
            const observed = await execute();
            expect(observed).toMatchObject({ claimedAt: old.claimedAt });
            secondRead.resolve();
            // Hold R2 after its pre-lock read of T0. R1 still owns the claims lock.
            await resumeSecond.promise;
            return observed;
          });
          return pending;
        });
        try {
          await claims.withTaskClaimRevival(tx, id, async () => {
            await tx.update(schema.tasks).set({ status: 'running' }).where(eq(schema.tasks.id, id));
          });
        } finally {
          read.mockRestore();
        }
      });
      await secondRead.promise;
      finishFirst.resolve();
      await first;
      const middle = await claim(id);
      expect(middle.claimedAt > old.claimedAt).toBe(true);
      await end(id, 'failed');
      await claims.recordTaskClaimRelease(db, id);
      expect((await releases(id)).map((row) => row.claimedAt).sort()).toEqual([
        old.claimedAt,
        middle.claimedAt,
      ]);
      resumeSecond.resolve();
      await second;
      const current = await claim(id);
      expect(current.claimedAt > middle.claimedAt).toBe(true);
      expect(await releases(id)).toHaveLength(2);
      expect((await releases(id)).some((row) => row.claimedAt === current.claimedAt)).toBe(false);
      expect(await db.query.tasks.findFirst({ where: eq(schema.tasks.id, id) })).toMatchObject({
        status: 'running',
      });
    } finally {
      finishFirst.resolve();
      resumeSecond.resolve();
      await Promise.allSettled([first, ...(second ? [second] : [])]);
    }
  });
  it('retries when a delayed revival takes the claims key live and Stop commits before its callback read', async () => {
    const id = await task();
    const old = await claim(id);
    await end(id, 'failed');
    const firstPrepared = Promise.withResolvers<void>();
    const finishFirst = Promise.withResolvers<void>();
    const secondRead = Promise.withResolvers<void>();
    const resumeSecond = Promise.withResolvers<void>();
    const first = db.transaction((tx) =>
      claims.withTaskClaimRevival(tx, id, async () => {
        firstPrepared.resolve();
        await finishFirst.promise;
        await tx.update(schema.tasks).set({ status: 'running' }).where(eq(schema.tasks.id, id));
      }),
    );
    let second: Promise<void> | undefined;
    let attempts = 0;
    try {
      await firstPrepared.promise;
      // claimsEnabled is read after R2's failed-task and pre-lock claim reads.
      vi.mocked(configService.getBoolean).mockImplementationOnce(async () => {
        secondRead.resolve();
        await resumeSecond.promise;
        return true;
      });
      second = claims.withClaimRevival(db, id, async (tx) => {
        attempts++;
        if (attempts === 1) {
          // R2 now holds the real claims key, but R1 left the task live. Stop takes
          // no claims key and commits before the callback's production guard reads.
          expect(await tx.query.tasks.findFirst({ where: eq(schema.tasks.id, id) })).toMatchObject({
            status: 'running',
          });
          await end(id, 'failed');
        }
        await tx.insert(schema.taskEvents).values({
          taskId: id,
          eventType: 'fixture.locked_revival_effect',
          payload: { attempt: attempts },
        });
        expect(await markTaskRunningWithStep(tx, id, '07-phase-2-implement', 7)).toBe(true);
      });
      await secondRead.promise;
      finishFirst.resolve();
      await first;
      const middle = await claim(id);
      expect(middle.claimedAt > old.claimedAt).toBe(true);
      resumeSecond.resolve();
      await second;
      // Stop's detached hook runs late and sees a live task, so it cannot repair this.
      expect(await claims.recordTaskClaimRelease(db, id)).toBe(false);
      expect(attempts).toBe(2);
      expect((await releases(id)).map((row) => row.claimedAt).sort()).toEqual([
        old.claimedAt,
        middle.claimedAt,
      ]);
      const current = await claim(id);
      expect(current.claimedAt > middle.claimedAt).toBe(true);
      expect((await releases(id)).some((row) => row.claimedAt === current.claimedAt)).toBe(false);
      expect(await db.query.tasks.findFirst({ where: eq(schema.tasks.id, id) })).toMatchObject({
        status: 'running',
        currentStepId: '07-phase-2-implement',
      });
      const effects = await db.query.taskEvents.findMany({
        where: and(
          eq(schema.taskEvents.taskId, id),
          eq(schema.taskEvents.eventType, 'fixture.locked_revival_effect'),
        ),
      });
      expect(effects).toHaveLength(1);
      expect(effects).toMatchObject([{ payload: { attempt: 2 } }]);
    } finally {
      finishFirst.resolve();
      resumeSecond.resolve();
      await Promise.allSettled([first, ...(second ? [second] : [])]);
    }
  });
  it.each([false, true])(
    'retries a live read raced by a failure (release hook committed: %s)',
    async (hookCommitted) => {
      const id = await task();
      const old = await claim(id);
      // A separate pool commits the ending after the wrapper's live read. The callback
      // is the barrier: it cannot run until that read has completed, and holds no row lock.
      const other = createDatabase(url!);
      let attempts = 0;
      try {
        await claims.withClaimRevival(db, id, async (tx) => {
          attempts++;
          if (attempts === 1) {
            await other
              .update(schema.tasks)
              .set({ status: 'failed', completedAt: new Date() })
              .where(eq(schema.tasks.id, id));
            if (hookCommitted) await claims.recordTaskClaimRelease(other, id);
          }
          // This effect must roll back with the first attempt, even before the guard.
          await tx.insert(schema.taskEvents).values({
            taskId: id,
            eventType: 'fixture.revival_effect',
            payload: { attempt: attempts },
          });
          claims.assertClaimRevivalPrepared(id);
          // Preparation must preserve the ended tenure before the task goes live.
          expect(
            await tx.query.taskClaimReleases.findFirst({
              where: and(
                eq(schema.taskClaimReleases.repositoryId, repo),
                eq(schema.taskClaimReleases.claimedAt, old.claimedAt),
              ),
            }),
          ).toMatchObject({ holderTaskId: id });
          await tx
            .update(schema.tasks)
            .set({ status: 'running', completedAt: null })
            .where(and(eq(schema.tasks.id, id), eq(schema.tasks.status, 'failed')));
        });
      } finally {
        await other.$client.end({ timeout: 5 });
      }
      expect(attempts).toBe(2);
      expect(await releases(id)).toMatchObject([{ claimedAt: old.claimedAt }]);
      expect(await releases(id)).toHaveLength(1);
      expect((await claim(id)).claimedAt > old.claimedAt).toBe(true);
      expect(await db.query.tasks.findFirst({ where: eq(schema.tasks.id, id) })).toMatchObject({
        status: 'running',
      });
      expect(
        await db.query.taskEvents.findMany({
          where: and(
            eq(schema.taskEvents.taskId, id),
            eq(schema.taskEvents.eventType, 'fixture.revival_effect'),
          ),
        }),
      ).toMatchObject([{ payload: { attempt: 2 } }]);
      expect(
        await db.query.taskEvents.findMany({
          where: and(
            eq(schema.taskEvents.taskId, id),
            eq(schema.taskEvents.eventType, 'fixture.revival_effect'),
          ),
        }),
      ).toHaveLength(1);
    },
  );
  it('the production task-write guard retries a failure committed after the live wrapper read', async () => {
    const id = await task();
    const old = await claim(id);
    const other = createDatabase(url!);
    let attempts = 0;
    try {
      await claims.withClaimRevival(db, id, async (tx) => {
        attempts++;
        if (attempts === 1) {
          // The wrapper has observed running. Commit failed now, without its release hook,
          // so only the production guard can detect the race before the task-write tier.
          await other.update(schema.tasks).set({ status: 'failed' }).where(eq(schema.tasks.id, id));
        }
        await tx.insert(schema.taskEvents).values({
          taskId: id,
          eventType: 'fixture.production_guard_effect',
          payload: { attempt: attempts },
        });
        expect(await markTaskRunningWithStep(tx, id, '07-phase-2-implement', 7)).toBe(true);
      });
    } finally {
      await other.$client.end({ timeout: 5 });
    }
    expect(attempts).toBe(2);
    expect(await releases(id)).toMatchObject([{ claimedAt: old.claimedAt }]);
    expect(await releases(id)).toHaveLength(1);
    expect((await claim(id)).claimedAt > old.claimedAt).toBe(true);
    expect(await db.query.tasks.findFirst({ where: eq(schema.tasks.id, id) })).toMatchObject({
      status: 'running',
      currentStepId: '07-phase-2-implement',
    });
    const effects = await db.query.taskEvents.findMany({
      where: and(
        eq(schema.taskEvents.taskId, id),
        eq(schema.taskEvents.eventType, 'fixture.production_guard_effect'),
      ),
    });
    expect(effects).toHaveLength(1);
    expect(effects).toMatchObject([{ payload: { attempt: 2 } }]);
  });
  it('the worker guard waits for an in-flight task write and guards its committed failure', async () => {
    const id = await task();
    const old = await claim(id);
    const held = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const holder = db.transaction(async (tx) => {
      const [backend] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      await tx.update(schema.tasks).set({ status: 'failed' }).where(eq(schema.tasks.id, id));
      held.resolve(backend!.pid);
      await release.promise;
    });
    let action: Promise<void> | undefined;
    let settled = false;
    let failure: unknown;
    let attempts = 0;
    try {
      const pid = await held.promise;
      action = claims
        .withClaimRevival(db, id, async (tx) => {
          attempts++;
          expect(await markTaskRunningWithStep(tx, id, '07-phase-2-implement', 7)).toBe(true);
        })
        .catch((error: unknown) => {
          failure = error;
        })
        .finally(() => {
          settled = true;
        });
      await pollLockBarrier(async () => {
        const [row] = await db.execute<{ blocked: boolean }>(sql`select exists (
          select 1 from pg_stat_activity where wait_event_type = 'Lock'
          and ${pid}::int = any(pg_blocking_pids(pid))) as blocked`);
        return row!.blocked;
      });
      // Real PostgreSQL contention must outlast the former 250 ms guard timeout.
      await db.execute(sql`select pg_sleep(0.35)`);
      expect(settled).toBe(false);
      release.resolve();
      await holder;
      await action;
      expect(failure).toBeUndefined();
      expect(attempts).toBe(2);
      expect(await releases(id)).toMatchObject([{ claimedAt: old.claimedAt }]);
      expect(await releases(id)).toHaveLength(1);
      expect((await claim(id)).claimedAt > old.claimedAt).toBe(true);
      expect(await db.query.tasks.findFirst({ where: eq(schema.tasks.id, id) })).toMatchObject({
        status: 'running',
        currentStepId: '07-phase-2-implement',
      });
    } finally {
      release.resolve();
      await Promise.allSettled([holder, ...(action ? [action] : [])]);
    }
  });
  it('the safety net rolls back an unguarded revival of a tenure already released', async () => {
    const id = await task();
    const old = await claim(id);
    const other = createDatabase(url!);
    let attempts = 0;
    try {
      await claims.withClaimRevival(db, id, async (tx) => {
        attempts++;
        if (attempts === 1) {
          await other.update(schema.tasks).set({ status: 'failed' }).where(eq(schema.tasks.id, id));
          await claims.recordTaskClaimRelease(other, id);
        }
        await tx
          .insert(schema.taskEvents)
          .values({ taskId: id, eventType: 'fixture.safety_effect' });
        // Deliberately omit the guard to prove the end-of-fast-path detector.
        await tx.update(schema.tasks).set({ status: 'running' }).where(eq(schema.tasks.id, id));
      });
    } finally {
      await other.$client.end({ timeout: 5 });
    }
    expect(attempts).toBe(2);
    expect((await claim(id)).claimedAt > old.claimedAt).toBe(true);
    expect(await releases(id)).toMatchObject([{ claimedAt: old.claimedAt }]);
    expect(
      await db.query.taskEvents.findMany({
        where: and(
          eq(schema.taskEvents.taskId, id),
          eq(schema.taskEvents.eventType, 'fixture.safety_effect'),
        ),
      }),
    ).toHaveLength(1);
  });
  it('refused revival rolls back both release and rotation', async () => {
    const id = await task();
    const old = await claim(id);
    await end(id, 'failed');
    await expect(
      db.transaction((tx) =>
        claims.withTaskClaimRevival(tx, id, async () => {
          throw new Error('refused');
        }),
      ),
    ).rejects.toThrow('refused');
    expect(await claim(id)).toEqual(old);
    expect(await releases(id)).toHaveLength(0);
  });
  it('never reissues a released tenure after a clock step; one tenure has one holder across all rows', async () => {
    const oldId = await task(),
      waiter = await task();
    const ahead = '2099-01-01 00:00:00.123456';
    await db.insert(schema.taskClaimReleases).values({
      repositoryId: repo,
      claimedAt: ahead,
      holderTaskId: oldId,
      outcome: 'ended_without_landing',
    });
    const dependency = {
      waiterTaskId: waiter,
      planningGeneration: randomUUID(),
      unitKind: 'dag_issue' as const,
      repositoryId: repo,
      holderClaimedAt: ahead,
      holderTaskId: oldId,
    };
    await db.insert(schema.taskClaimDependencies).values([
      { ...dependency, unitKey: 'A' },
      { ...dependency, unitKey: 'B' },
    ]);
    await db.delete(schema.tasks).where(eq(schema.tasks.id, oldId));
    const id = await task();
    expect((await claim(id)).claimedAt).toBe('2099-01-01 00:00:00.123457');
    await end(id);
    await claims.recordTaskClaimRelease(db, id);
    const duplicates = () =>
      db.execute(sql`select repository_id, claimed_at from (
      select repository_id, claimed_at, task_id as holder from task_claims
      union all select repository_id, claimed_at, holder_task_id from task_claim_releases
      union all select repository_id, holder_claimed_at, holder_task_id from task_claim_dependencies
    ) h group by repository_id, claimed_at having count(distinct holder) > 1`);
    expect(await duplicates()).toHaveLength(0);
    // The schema deliberately has no holder FK: prove this consistency control can fail
    // before PR 4 begins writing several dependent units for a single tenure.
    await db
      .insert(schema.taskClaimDependencies)
      .values({ ...dependency, unitKey: 'C', holderTaskId: id });
    expect(await duplicates()).toHaveLength(1);
    await db
      .delete(schema.taskClaimDependencies)
      .where(
        and(
          eq(schema.taskClaimDependencies.waiterTaskId, waiter),
          eq(schema.taskClaimDependencies.unitKey, 'C'),
        ),
      );
    await db
      .delete(schema.taskClaimReleases)
      .where(eq(schema.taskClaimReleases.holderTaskId, oldId));
  });
  it('binds landing to an allocated tenure ahead of the clock, ignoring wall-clock ordering', async () => {
    const id = await task();
    const ahead = '2099-01-01 00:00:00.234567';
    await db
      .update(schema.taskClaims)
      .set({ claimedAt: ahead })
      .where(eq(schema.taskClaims.taskId, id));
    await db.insert(schema.taskEvents).values({
      taskId: id,
      eventType: 'merge.landed',
      payload: {
        claimTenure: ahead,
        mergeStage: 'feature',
        baseShaBefore: 'a'.repeat(40),
        baseShaAfter: 'b'.repeat(40),
        landedOn: 'main',
        landedAt: new Date().toISOString(),
        repoPath: '/fixture',
        dir: '/fixture/base',
      },
    });
    await end(id);
    await claims.recordTaskClaimRelease(db, id);
    expect(await releases(id)).toMatchObject([{ claimedAt: ahead, outcome: 'landed' }]);
  });
  it('repairs an already released live claim at the next claim write', async () => {
    const id = await task();
    const old = await claim(id);
    await end(id, 'failed');
    await claims.recordTaskClaimRelease(db, id);
    await db.update(schema.tasks).set({ status: 'running' }).where(eq(schema.tasks.id, id));
    await claims.writeTaskClaim(db, { taskId: id, expectedFiles: [], componentIds: [] });
    expect((await claim(id)).claimedAt > old.claimedAt).toBe(true);
    expect(await releases(id)).toHaveLength(1);
  });
  it('refresh re-tenures a live claim released before revival while claims were off', async () => {
    const id = await task();
    const old = await claim(id);
    await end(id, 'failed');
    await claims.recordTaskClaimRelease(db, id);
    enabled = false;
    await revive(id);
    expect((await claim(id)).claimedAt).toBe(old.claimedAt);
    enabled = true;
    const ahead = '2099-01-01 00:00:00.765432';
    await db.insert(schema.taskClaimReleases).values({
      repositoryId: repo,
      claimedAt: ahead,
      holderTaskId: randomUUID(),
      outcome: 'ended_without_landing',
    });
    const readAt = new Date();
    await claims.refreshTaskClaim(db, id, ['refreshed.ts'], readAt);
    const current = await claim(id);
    expect(current).toMatchObject({
      claimedAt: '2099-01-01 00:00:00.765433',
      actualFiles: ['refreshed.ts'],
      actualFilesReadAt: readAt,
    });
    expect(await releases(id)).toMatchObject([{ claimedAt: old.claimedAt }]);
    await claims.refreshTaskClaim(db, id, ['next.ts'], readAt);
    expect((await facts(id)).slice(2)).toMatchObject([
      {
        kind: 'made',
        sourceClaimedAt: current.claimedAt,
        data: { paths: ['a.ts', 'refreshed.ts'] },
      },
      { kind: 'grown', data: { paths: ['next.ts'] } },
    ]);
    expect((await claim(id)).claimedAt).toBe(current.claimedAt);
    await end(id);
    await claims.reconcileTaskClaimReleases(db);
    expect(await releases(id)).toHaveLength(2);
    await db
      .delete(schema.taskClaimReleases)
      .where(
        and(
          eq(schema.taskClaimReleases.repositoryId, repo),
          eq(schema.taskClaimReleases.claimedAt, ahead),
        ),
      );
  });
  it('repository deletion retains release/dependency evidence, skips repo-less tasks', async () => {
    const holder = await task(),
      waiter = await task();
    const old = await claim(holder);
    await end(holder);
    await claims.recordTaskClaimRelease(db, holder);
    await db.insert(schema.taskClaimDependencies).values({
      waiterTaskId: waiter,
      planningGeneration: randomUUID(),
      unitKind: 'single',
      unitKey: 'spec',
      repositoryId: repo,
      holderClaimedAt: old.claimedAt,
      holderTaskId: holder,
    });
    await end(waiter, 'cancelled');
    await db.delete(schema.repositories).where(eq(schema.repositories.id, repo));
    await expect(claims.recordTaskClaimRelease(db, waiter)).resolves.toBe(false);
    await expect(claims.reconcileTaskClaimReleases(db)).resolves.toBe(0);
    expect(await releases(holder)).toHaveLength(1);
    expect(
      await db
        .select()
        .from(schema.taskClaimDependencies)
        .where(eq(schema.taskClaimDependencies.waiterTaskId, waiter)),
    ).toMatchObject([{ state: 'unresolved', holderTaskId: holder }]);
  });
  it('claims gate controls writes independently of the disabled park gate; config failure rejects', async () => {
    const id = await task();
    await end(id);
    enabled = false;
    expect(await claims.recordTaskClaimRelease(db, id)).toBe(false);
    expect(await claims.reconcileTaskClaimReleases(db)).toBe(0);
    enabled = true;
    vi.mocked(configService.getBoolean).mockRejectedValueOnce(
      Object.assign(new Error('unavailable'), { code: 'CONNECTION_CLOSED' }),
    );
    await expect(claims.recordTaskClaimRelease(db, id)).rejects.toThrow('unavailable');
    expect(await claims.recordTaskClaimRelease(db, id)).toBe(true);
  });
  it('durable feature landing survives reset; new tenure cannot inherit old landing', async () => {
    const id = await task();
    const step = randomUUID();
    await db.insert(schema.taskSteps).values({
      id: step,
      taskId: id,
      stepId: '12-worktree-cleanup',
      stepIndex: 12,
      title: 'cleanup',
      status: 'done',
    });
    await db.insert(schema.taskEvents).values({
      taskId: id,
      taskStepId: step,
      eventType: 'merge.landed',
      payload: {
        mergeStage: 'feature',
        baseShaBefore: 'a'.repeat(40),
        baseShaAfter: 'b'.repeat(40),
        landedOn: 'main',
        landedAt: new Date().toISOString(),
        repoPath: '/fixture',
        dir: '/fixture/base',
      },
    });
    await db
      .update(schema.taskSteps)
      .set({ status: 'pending', output: null, mergeResolveState: null })
      .where(eq(schema.taskSteps.id, step));
    await end(id);
    await claims.recordTaskClaimRelease(db, id);
    expect(await releases(id)).toMatchObject([
      { outcome: 'landed', landedCommit: 'b'.repeat(40), landedBase: 'main' },
    ]);
    await revive(id);
    await end(id);
    await claims.recordTaskClaimRelease(db, id);
    expect((await releases(id)).map((r) => r.outcome).sort()).toEqual([
      'ended_without_landing',
      'landed',
    ]);
  });
});
