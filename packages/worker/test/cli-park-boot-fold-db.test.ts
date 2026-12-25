import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, schema, type Database } from '@haive/database';
import { foldOrphanedCliParkOnBoot } from '../src/queues/cli-park-timing.js';

const url = process.env.CLI_PARK_BOOT_FOLD_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/cli_park_boot_fold_test'))
  throw new Error('Use a dedicated cli_park_boot_fold_test database for the boot fold tests');

// The boot fold books the gap since the last observed end as idle. Only a run the cli-exec handler ended
// carries duration_ms; recovery ends its orphans at now() and leaves it NULL.
const BLIND_INDEX = 'cli-park-boot-fold-test-user';
const MINUTE = 60_000;
const TOLERANCE = MINUTE;

const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE);

type RunInsert = Partial<typeof schema.cliInvocations.$inferInsert>;

describe.skipIf(!url)('the boot fold of an orphaned cli park, on Postgres', () => {
  let db: Database;
  let userId: string;
  let taskId: string;
  let stepId: string;

  beforeAll(async () => {
    db = createDatabase(url as string);
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, BLIND_INDEX));
    const [user] = await db
      .insert(schema.users)
      .values({
        emailEncrypted: 'cli-park-boot-fold-test@test.local',
        emailBlindIndex: BLIND_INDEX,
        passwordHash: 'not-real',
        role: 'user',
      })
      .returning({ id: schema.users.id });
    userId = user!.id;
  });

  beforeEach(async () => {
    await db.delete(schema.tasks).where(eq(schema.tasks.userId, userId));
    const [task] = await db
      .insert(schema.tasks)
      .values({ userId, type: 'workflow', title: 'cli park boot fold', status: 'running' })
      .returning({ id: schema.tasks.id });
    taskId = task!.id;
    const [step] = await db
      .insert(schema.taskSteps)
      .values({
        taskId,
        stepId: '02-boot-fold',
        stepIndex: 1,
        runSeq: 1,
        round: 0,
        title: '02-boot-fold',
        status: 'waiting_cli',
        startedAt: ago(90),
      })
      .returning({ id: schema.taskSteps.id });
    stepId = step!.id;
  });

  afterAll(async () => {
    await db.delete(schema.tasks).where(eq(schema.tasks.userId, userId));
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, BLIND_INDEX));
    await db.$client.end({ timeout: 5 });
  });

  const seedRun = async (over: RunInsert) => {
    await db
      .insert(schema.cliInvocations)
      .values({ taskId, taskStepId: stepId, mode: 'cli', prompt: 'boot fold', ...over });
  };

  /** A run whose end the handler saw. */
  const observed = (startedMinutes: number, endedMinutes: number): RunInsert => ({
    startedAt: ago(startedMinutes),
    endedAt: ago(endedMinutes),
    durationMs: (startedMinutes - endedMinutes) * MINUTE,
  });

  const fold = async () => {
    await foldOrphanedCliParkOnBoot(db, stepId);
    return (await db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.id, stepId) }))!;
  };

  const expectIdle = (idleMs: number, minutes: number) => {
    expect(Math.abs(idleMs - minutes * MINUTE), `idle_ms ${idleMs}`).toBeLessThan(TOLERANCE);
  };

  it('starts the gap at the latest observed end of a fan-out, not its latest start', async () => {
    await seedRun(observed(60, 20));
    await seedRun({ startedAt: ago(50), endedAt: new Date() });
    expectIdle((await fold()).idleMs, 20);
  });

  it('does not take the end recovery just stamped on an orphan', async () => {
    await seedRun({ startedAt: ago(30), endedAt: new Date() });
    expectIdle((await fold()).idleMs, 30);
  });

  it('does not take the end stamped on a never-queued run', async () => {
    await seedRun(observed(60, 40));
    await seedRun({ startedAt: null, endedAt: new Date() });
    expectIdle((await fold()).idleMs, 40);
  });

  it('folds nothing while a sibling still runs', async () => {
    await seedRun(observed(60, 20));
    await seedRun({ startedAt: ago(50) });
    const row = await fold();
    expect(row.idleMs).toBe(0);
    expect(row.waitingStartedAt).toBeNull();
  });

  it('counts from the marker when one is set, whatever the runs say', async () => {
    await db
      .update(schema.taskSteps)
      .set({ waitingStartedAt: ago(15) })
      .where(eq(schema.taskSteps.id, stepId));
    await seedRun(observed(60, 40));
    expectIdle((await fold()).idleMs, 15);
  });

  it('ignores a superseded run', async () => {
    await seedRun(observed(60, 40));
    await seedRun({ ...observed(30, 5), supersededAt: new Date() });
    expectIdle((await fold()).idleMs, 40);
  });
});
