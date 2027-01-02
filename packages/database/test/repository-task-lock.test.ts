import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  boundedLockWait,
  createDatabase,
  isLockNotAvailable,
  type Database,
  schema,
} from '../src/index.js';
import { checkRevive, lockRepositoryTasksKey } from '../src/repository-task-lock.js';

const url = process.env.REPOSITORY_TASK_LOCK_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/repository_task_lock_test'))
  throw new Error('Use a dedicated repository_task_lock_test database');

describe.skipIf(!url)('Retry waiting behind repository deletion, on Postgres', () => {
  let db: Database;
  let userId: string;
  beforeAll(async () => {
    db = createDatabase(url!);
    const [user] = await db
      .insert(schema.users)
      .values({
        emailEncrypted: 'retry-lock',
        emailBlindIndex: 'retry-lock',
        passwordHash: 'x',
        name: 'Retry',
      })
      .returning();
    userId = user!.id;
  });
  afterAll(async () => {
    if (userId) await db.delete(schema.users).where(eq(schema.users.id, userId));
    await db.$client.end({ timeout: 5 });
  });
  it.each(['workflow', 'onboarding', 'onboarding_upgrade'])(
    '%s re-reads existence after its wait',
    async (type) => {
      const [repo] = await db
        .insert(schema.repositories)
        .values({
          userId,
          name: 'deleted',
          source: 'git_https',
        })
        .returning();
      const [task] = await db
        .insert(schema.tasks)
        .values({
          userId,
          repositoryId: repo!.id,
          type,
          title: 'failed',
          status: 'failed',
        })
        .returning();
      let retry: Promise<unknown> | undefined;
      await db.transaction(async (deleting) => {
        await lockRepositoryTasksKey(deleting, repo!.id);
        retry = db.transaction(async (tx) => {
          const checked = await checkRevive(tx, task!.id);
          if (checked?.refusal) return checked.refusal;
          await tx
            .update(schema.tasks)
            .set({ status: 'running' })
            .where(eq(schema.tasks.id, task!.id));
          return null;
        });
        // Observe the real waiter, not a sleep that merely hopes Retry reached the key.
        let waiting = false;
        for (let i = 0; i < 200; i++) {
          const rows = await db.$client.unsafe(
            "select 1 from pg_stat_activity where datname = current_database() and wait_event = 'advisory'",
          );
          if (rows.length) {
            waiting = true;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(waiting).toBe(true);
        await deleting.delete(schema.repositories).where(eq(schema.repositories.id, repo!.id));
      });
      expect(await retry).toEqual({ reason: 'no-repository' });
      const [stored] = await db.select().from(schema.tasks).where(eq(schema.tasks.id, task!.id));
      expect(stored).toMatchObject({ status: 'failed', repositoryId: null });
    },
  );
});

describe.skipIf(!url)('lock key spelling, on Postgres', () => {
  let db: Database;
  beforeAll(() => {
    db = createDatabase(url!);
  });
  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
  });
  const id = randomUUID();
  const waitFor = (spelled: string) =>
    db.transaction((waiter) =>
      boundedLockWait(waiter, () => lockRepositoryTasksKey(waiter, id), 50).then(() => spelled),
    );
  // One representative spelling: the variants are covered by the pure helper's tests
  // (canonical-uuid.test.ts, lock-key-spelling.test.ts).
  it('a holder of a noncanonical spelling excludes a waiter on the canonical id', async () => {
    const spelled = id.replaceAll('-', '').toUpperCase();
    let refused: unknown;
    await db.transaction(async (holder) => {
      await lockRepositoryTasksKey(holder, spelled);
      refused = await waitFor(spelled).catch((err: unknown) => err);
    });
    // The text of a key is not a row: an unfixed key lets the waiter in beside the holder.
    expect(
      isLockNotAvailable(refused),
      `the waiter was not refused beside the holder of ${spelled}: it took its own key`,
    ).toBe(true);
    expect(await waitFor('after')).toBe('after');
  });
  it('a holder of the canonical id excludes a waiter until it commits', async () => {
    let refused: unknown;
    await db.transaction(async (holder) => {
      await lockRepositoryTasksKey(holder, id);
      refused = await waitFor('during').catch((err: unknown) => err);
    });
    expect(isLockNotAvailable(refused)).toBe(true);
    expect(await waitFor('after')).toBe('after');
  });
});

describe.skipIf(!url)('ordering revival admission, on Postgres', () => {
  let db: Database;
  let userId: string;
  beforeAll(async () => {
    db = createDatabase(url!);
    const [user] = await db
      .insert(schema.users)
      .values({
        emailEncrypted: 'ordering-revival',
        emailBlindIndex: randomBytes(16).toString('hex'),
        passwordHash: randomBytes(32).toString('hex'),
      })
      .returning();
    userId = user!.id;
  });
  afterAll(async () => {
    if (userId) await db.delete(schema.users).where(eq(schema.users.id, userId));
    await db.$client.end({ timeout: 5 });
  });

  async function seed(type = 'plan_sequence') {
    const [repo] = await db
      .insert(schema.repositories)
      .values({
        userId,
        name: 'ordering',
        source: 'blank',
      })
      .returning();
    const [task] = await db
      .insert(schema.tasks)
      .values({
        userId,
        repositoryId: repo!.id,
        type,
        title: 'old ordering',
        status: 'failed',
      })
      .returning();
    return { repositoryId: repo!.id, taskId: task!.id };
  }

  it.each(['queued', 'running', 'paused', 'waiting_user', 'waiting_pr'] as const)(
    'refuses a failed ordering revival beside a %s pass',
    async (status) => {
      const { repositoryId, taskId } = await seed();
      const [other] = await db
        .insert(schema.tasks)
        .values({
          userId,
          repositoryId,
          type: 'plan_sequence',
          title: 'new ordering',
          status,
        })
        .returning();
      const refusal = await db.transaction((tx) => checkRevive(tx, taskId));
      expect(refusal).toMatchObject({
        refusal: { reason: 'live-plan-sequence', taskId: other!.id },
      });
      const [stored] = await db.select().from(schema.tasks).where(eq(schema.tasks.id, taskId));
      expect(stored!.status).toBe('failed');
    },
  );

  it('a live ordering task retains Retry admission beside another open pass', async () => {
    const { repositoryId, taskId } = await seed();
    await db.update(schema.tasks).set({ status: 'running' }).where(eq(schema.tasks.id, taskId));
    await db.insert(schema.tasks).values({
      userId,
      repositoryId,
      type: 'plan_build',
      title: 'legacy peer',
      status: 'running',
    });
    expect(await db.transaction((tx) => checkRevive(tx, taskId))).toBeNull();
  });

  it('lets just one of two failed passes revive under their creation key', async () => {
    const { repositoryId, taskId } = await seed();
    const [other] = await db
      .insert(schema.tasks)
      .values({
        userId,
        repositoryId,
        type: 'plan_sequence',
        title: 'other failed',
        status: 'failed',
      })
      .returning();
    let release!: () => void;
    let ready!: () => void;
    let holderPid!: number;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const taken = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const first = db.transaction(async (tx) => {
      const verdict = await checkRevive(tx, taskId);
      if (verdict?.refusal) throw new Error('First revival unexpectedly refused');
      const [pid] = await tx.execute(sql`select pg_backend_pid() as pid`);
      holderPid = Number(pid!.pid);
      ready();
      await gate;
      await tx.update(schema.tasks).set({ status: 'running' }).where(eq(schema.tasks.id, taskId));
      return 'revived';
    });
    await Promise.race([taken, first]);
    const second = db.transaction(async (tx) => {
      const verdict = await checkRevive(tx, other!.id);
      if (verdict?.refusal) return verdict.refusal.reason;
      await tx
        .update(schema.tasks)
        .set({ status: 'running' })
        .where(eq(schema.tasks.id, other!.id));
      return 'revived';
    });
    try {
      let waiting = false;
      for (let i = 0; i < 200; i++) {
        const rows = await db.execute(
          sql`select 1 from pg_stat_activity where datname = current_database() and wait_event = 'advisory' and ${holderPid} = any(pg_blocking_pids(pid))`,
        );
        if (rows.length) {
          waiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waiting, 'Second revival must wait on the first actor’s advisory lock').toBe(true);
    } finally {
      release();
      await Promise.allSettled([first, second]);
    }
    const results = await Promise.all([first, second]);
    expect(results.sort()).toEqual(['live-plan-sequence', 'revived']);
  });

  it.each([
    ['plan_build', 'plan_sequence'],
    ['plan_sequence', 'plan_build'],
    ['plan_build', 'plan_build'],
  ])('refuses a failed %s revival beside an open %s', async (type, otherType) => {
    const { repositoryId, taskId } = await seed(type);
    const [other] = await db
      .insert(schema.tasks)
      .values({
        userId,
        repositoryId,
        type: otherType,
        title: 'other ordering',
        status: 'running',
        currentStepId: otherType === 'plan_build' ? '03-plan-sequence' : '00-plan-sequence',
      })
      .returning();
    expect(await db.transaction((tx) => checkRevive(tx, taskId))).toMatchObject({
      refusal: { reason: 'live-plan-sequence', taskId: other!.id },
    });
  });

  it('allows revival when other passes ended or belong to a different repository', async () => {
    const { repositoryId, taskId } = await seed();
    for (const status of ['completed', 'failed', 'cancelled'] as const) {
      await db.insert(schema.tasks).values({
        userId,
        repositoryId,
        type: 'plan_sequence',
        title: status,
        status,
      });
    }
    const other = await seed();
    await db
      .update(schema.tasks)
      .set({ status: 'running' })
      .where(eq(schema.tasks.id, other.taskId));
    expect(await db.transaction((tx) => checkRevive(tx, taskId))).toBeNull();
  });
});
