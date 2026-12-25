import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDatabase,
  isLockNotAvailable,
  schema,
  type Database,
  type DbTx,
} from '@haive/database';
import type { StepContext } from '@haive/shared/step';
import {
  appendStepWarning,
  insertOwnedRun,
  lockOwnedStep,
  StepSupersededError,
  updateOwnedStep,
} from '../src/step-engine/step-ownership.js';
import { advanceStep, buildStepContext } from '../src/step-engine/step-runner.js';
import type { StepDefinition } from '../src/step-engine/step-definition.js';

const url = process.env.STEP_OWNERSHIP_GUARD_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/step_ownership_guard_test'))
  throw new Error('Use a dedicated step_ownership_guard_test database for step ownership tests');

const STEP_ID = 'ownership-guard';
const EPOCH = 3;
const GENERATION = 2;
const EMAIL_INDEX = 'step-ownership-guard-test-user';

type Takeover = {
  step?: Partial<typeof schema.taskSteps.$inferInsert>;
  task?: Partial<typeof schema.tasks.$inferInsert>;
  unfenced?: boolean;
};

const TAKEOVERS: [string, Takeover][] = [
  [
    'a Retry reset the row',
    { step: { status: 'pending', rerunGeneration: 3 }, task: { orchestrationEpoch: 4 } },
  ],
  [
    'a Retry reset it and the next pass claimed it',
    { step: { rerunGeneration: 3 }, task: { orchestrationEpoch: 4 } },
  ],
  ['a recovery took the task over at a new epoch', { task: { orchestrationEpoch: 4 } }],
  ['a new attempt moved only the generation', { step: { rerunGeneration: 3 } }],
  ['a Skip took the row', { step: { status: 'skipped' } }],
  ['a Stop failed the row', { step: { status: 'failed' } }],
  ['the row was reset to pending', { step: { status: 'pending' } }],
  ['the row already finished', { step: { status: 'done' } }],
  ['the task failed', { task: { status: 'failed' } }],
  ['the task failed under an unfenced pass', { task: { status: 'failed' }, unfenced: true }],
  ['the task was cancelled', { task: { status: 'cancelled' } }],
  ['the task moved to another step', { task: { currentStepId: 'another-step' } }],
  ['the task moved to another round', { task: { currentRound: 1 } }],
  ['the task was marked dead', { task: { deadAt: new Date() } }],
];

const stepDef = (extra: Partial<StepDefinition> = {}): StepDefinition => ({
  metadata: {
    id: STEP_ID,
    workflowType: 'workflow',
    index: 0,
    title: STEP_ID,
    description: STEP_ID,
    requiresCli: false,
  },
  async apply() {
    return {};
  },
  ...extra,
});

/** What a module step does: its own rows, in a transaction the guard opened. */
const write = (ctx: StepContext) =>
  ctx.db.transaction(async (tx) => {
    await ctx.host!.assertStepOwnership(tx);
    await tx
      .insert(schema.taskEvents)
      .values({ taskId: ctx.taskId, taskStepId: ctx.taskStepId, eventType: 'module.write' });
  });

describe.skipIf(!url)('a module write fenced to the pass making it, on Postgres', () => {
  let db: Database;
  let peer: Database;
  let userId: string;
  let taskId: string;
  let stepRowId: string;
  let repositoryId: string;

  const context = async (over: { userId?: string; unfenced?: boolean } = {}) => {
    const row = await db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.id, stepRowId) });
    return buildStepContext(
      {
        db,
        taskId,
        userId: over.userId ?? userId,
        repoPath: '/tmp',
        workspacePath: '/tmp',
        cliProviderId: null,
        stepDef: stepDef(),
        epoch: over.unfenced ? undefined : EPOCH,
      },
      row!,
      new AbortController().signal,
      () => {},
    );
  };
  const writes = async () =>
    (await db.select().from(schema.taskEvents).where(eq(schema.taskEvents.taskId, taskId))).filter(
      (event) => event.eventType === 'module.write',
    ).length;
  const setStep = (patch: NonNullable<Takeover['step']>) =>
    peer.update(schema.taskSteps).set(patch).where(eq(schema.taskSteps.id, stepRowId));
  const setTask = (patch: NonNullable<Takeover['task']>) =>
    peer.update(schema.tasks).set(patch).where(eq(schema.tasks.id, taskId));
  const probe = async (lock: PromiseLike<unknown>) => {
    try {
      await lock;
      return 'free';
    } catch (error) {
      if (isLockNotAvailable(error)) return 'held';
      throw error;
    }
  };
  const stepLock = (strength: 'no key update' | 'key share') =>
    probe(
      peer
        .select({ id: schema.taskSteps.id })
        .from(schema.taskSteps)
        .where(eq(schema.taskSteps.id, stepRowId))
        .for(strength, { noWait: true }),
    );
  const taskLock = () =>
    probe(
      peer
        .select({ id: schema.tasks.id })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, taskId))
        .for('no key update', { noWait: true }),
    );

  const repositoryLock = (strength: 'update' | 'no key update') =>
    probe(
      peer
        .select({ id: schema.repositories.id })
        .from(schema.repositories)
        .where(eq(schema.repositories.id, repositoryId))
        .for(strength, { noWait: true }),
    );
  const backendPid = async (tx: DbTx) => {
    const [row] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
    return row!.pid;
  };
  const waitsOn = (pid: number) =>
    expect
      .poll(
        async () => {
          const [row] = await db.execute<{ n: number }>(
            sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`,
          );
          return row!.n;
        },
        { timeout: 5_000, interval: 10 },
      )
      .toBeGreaterThan(0);

  beforeAll(async () => {
    db = createDatabase(url as string);
    peer = createDatabase(url as string);
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, EMAIL_INDEX));
    const [user] = await db
      .insert(schema.users)
      .values({
        emailEncrypted: 'step-ownership-guard-test@test.local',
        emailBlindIndex: EMAIL_INDEX,
        passwordHash: 'not-real',
        role: 'user',
        status: 'active',
        tokenVersion: 0,
      })
      .returning();
    userId = user!.id;
  });

  beforeEach(async () => {
    await db.delete(schema.tasks).where(eq(schema.tasks.userId, userId));
    await db.delete(schema.repositories).where(eq(schema.repositories.userId, userId));
    const [repository] = await db
      .insert(schema.repositories)
      .values({
        userId,
        name: 'guard',
        source: 'local_path',
        localPath: '/tmp',
        storagePath: '/tmp',
      })
      .returning();
    repositoryId = repository!.id;
    const [task] = await db
      .insert(schema.tasks)
      .values({
        userId,
        repositoryId,
        type: 'workflow',
        title: 'step ownership guard',
        status: 'running',
        currentStepId: STEP_ID,
        currentRound: 0,
        orchestrationEpoch: EPOCH,
      })
      .returning();
    taskId = task!.id;
    const [row] = await db
      .insert(schema.taskSteps)
      .values({
        taskId,
        stepId: STEP_ID,
        stepIndex: 100,
        runSeq: 0,
        round: 0,
        title: STEP_ID,
        status: 'running',
        rerunGeneration: GENERATION,
      })
      .returning();
    stepRowId = row!.id;
  });

  afterAll(async () => {
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, EMAIL_INDEX));
    await db.$client.end({ timeout: 5 });
    await peer.$client.end({ timeout: 5 });
  });

  it('lets the pass that still owns its step write', async () => {
    await write(await context());
    expect(await writes()).toBe(1);
  });

  it.each(TAKEOVERS)('refuses the write after %s', async (_label, takeover) => {
    const ctx = await context({ unfenced: takeover.unfenced });
    if (takeover.step) await setStep(takeover.step);
    if (takeover.task) await setTask(takeover.task);
    await expect(write(ctx)).rejects.toBeInstanceOf(StepSupersededError);
    expect(await writes()).toBe(0);
  });

  it('refuses the write of a context that names another owner', async () => {
    const ctx = await context({ userId: randomUUID() });
    await expect(write(ctx)).rejects.toBeInstanceOf(StepSupersededError);
    expect(await writes()).toBe(0);
  });

  it('follows the generation the runner advanced for a new attempt in the same pass', async () => {
    const ctx = await context();
    await setStep({ rerunGeneration: GENERATION + 1 });
    ctx.rerunGeneration = GENERATION + 1;
    await write(ctx);
    expect(await writes()).toBe(1);
  });

  it('keeps the generation fence when a consumer cleared it on the context', async () => {
    const ctx = await context();
    await setStep({ rerunGeneration: GENERATION + 1 });
    ctx.rerunGeneration = undefined;
    await expect(write(ctx)).rejects.toBeInstanceOf(StepSupersededError);
    expect(await writes()).toBe(0);
  });

  it('lets a task with no repository write', async () => {
    await setTask({ repositoryId: null });
    await write(await context());
    expect(await writes()).toBe(1);
  });

  it('holds the step and the task until the write commits', async () => {
    const ctx = await context();
    await db.transaction(async (tx: DbTx) => {
      await ctx.host!.assertStepOwnership(tx);
      // A Retry or a Stop writes both rows; a pass's run insert only takes KEY SHARE on the step.
      expect(await stepLock('no key update')).toBe('held');
      expect(await taskLock()).toBe('held');
      expect(await stepLock('key share')).toBe('free');
      // A repository delete waits; an update of the repository does not.
      expect(await repositoryLock('update')).toBe('held');
      expect(await repositoryLock('no key update')).toBe('free');
    });
    expect(await stepLock('no key update')).toBe('free');
    expect(await taskLock()).toBe('free');
  });

  it('refuses a write whose row a Retry took while the guard waited for it', async () => {
    const ctx = await context();
    let commit!: () => void;
    const held = new Promise<void>((resolve) => {
      commit = resolve;
    });
    let locked!: (pid: number) => void;
    const holder = new Promise<number>((resolve) => {
      locked = resolve;
    });
    const retry = peer.transaction(async (tx) => {
      await tx
        .update(schema.taskSteps)
        .set({ status: 'pending' })
        .where(eq(schema.taskSteps.id, stepRowId));
      locked(await backendPid(tx));
      await held;
    });
    const pid = await holder;
    const outcome = write(ctx).then(
      () => 'written',
      (error: unknown) => error,
    );
    try {
      await waitsOn(pid);
    } finally {
      commit();
      await retry;
    }
    expect(await outcome).toBeInstanceOf(StepSupersededError);
    expect(await writes()).toBe(0);
  });

  it('waits out its repository delete holding neither row, then is refused', async () => {
    const ctx = await context();
    let outcome!: Promise<unknown>;
    // As the delete runs: the repository FOR UPDATE first, then its tasks' rows, then the drop.
    await peer.transaction(async (tx) => {
      await tx
        .select({ id: schema.repositories.id })
        .from(schema.repositories)
        .where(eq(schema.repositories.id, repositoryId))
        .for('update');
      outcome = write(ctx).then(
        () => 'written',
        (error: unknown) => error,
      );
      await waitsOn(await backendPid(tx));
      expect(await stepLock('no key update')).toBe('free');
      expect(await taskLock()).toBe('free');
      await tx.update(schema.tasks).set({ status: 'cancelled' }).where(eq(schema.tasks.id, taskId));
      await tx.delete(schema.repositories).where(eq(schema.repositories.id, repositoryId));
    });
    expect(await outcome).toBeInstanceOf(StepSupersededError);
    expect(await writes()).toBe(0);
  });

  it('follows the generation of the row the pass claimed', async () => {
    await setStep({ status: 'pending' });
    const result = await advanceStep({
      db,
      taskId,
      userId,
      repoPath: '/tmp',
      workspacePath: '/tmp',
      cliProviderId: null,
      providers: [],
      runSeq: 0,
      epoch: EPOCH,
      stepDef: stepDef({
        // A CLI switch on a pending row moves only its generation, before the claim.
        async shouldRun() {
          await setStep({ rerunGeneration: GENERATION + 1 });
          return true;
        },
        async apply(ctx) {
          await write(ctx);
          return {};
        },
      }),
    });
    expect(result.status).toBe('done');
    expect(await writes()).toBe(1);
  });

  it('ends a pass a recovery took over mid-apply as superseded, writing nothing', async () => {
    await setStep({ status: 'pending' });
    let refusal: unknown;
    const result = await advanceStep({
      db,
      taskId,
      userId,
      repoPath: '/tmp',
      workspacePath: '/tmp',
      cliProviderId: null,
      providers: [],
      runSeq: 0,
      epoch: EPOCH,
      stepDef: stepDef({
        async apply(ctx) {
          await setTask({ orchestrationEpoch: EPOCH + 1 });
          await write(ctx).catch((error: unknown) => {
            refusal = error;
            throw error;
          });
          return {};
        },
      }),
    });
    expect(refusal).toBeInstanceOf(StepSupersededError);
    expect(result.status).toBe('superseded');
    expect(await writes()).toBe(0);
    const row = await db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.id, stepRowId) });
    expect(row).toMatchObject({ status: 'running', endedAt: null, errorMessage: null });
  });

  /** The runner's own writes (its row, its runs), which a module never sees. */
  describe('the writes the runner makes for itself', () => {
    const run = async (
      apply: NonNullable<StepDefinition['apply']>,
      over: { epoch?: number | null } = {},
    ) => {
      await setStep({ status: 'pending' });
      return advanceStep({
        db,
        taskId,
        userId,
        repoPath: '/tmp',
        workspacePath: '/tmp',
        cliProviderId: null,
        providers: [],
        runSeq: 0,
        epoch: 'epoch' in over ? over.epoch : EPOCH,
        stepDef: stepDef({ apply }),
      });
    };
    const rowNow = async (id = stepRowId) =>
      (await db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.id, id) }))!;
    const runsNow = async () =>
      db.select().from(schema.cliInvocations).where(eq(schema.cliInvocations.taskId, taskId));
    const sendRun = (ctx: StepContext) =>
      insertOwnedRun(ctx.db, ctx.taskStepId, {
        taskId: ctx.taskId,
        taskStepId: ctx.taskStepId,
        mode: 'cli',
        prompt: 'x',
      });
    const refused = (write: Promise<unknown>) =>
      write.then(
        () => 'written',
        (error: unknown) => (error instanceof StepSupersededError ? 'refused' : error),
      );

    /** A Stop, then a loop Resume or `retry_ai`: the row is `running` again under a new epoch with
     *  no new generation, while the pass the Stop cut off has not yet noticed. */
    const stopThenResume = async () => {
      await setStep({ status: 'failed', endedAt: new Date(), errorMessage: 'stopped' });
      await setTask({ status: 'failed' });
      await setStep({ status: 'running', endedAt: null, errorMessage: null });
      await setTask({ status: 'running', orchestrationEpoch: EPOCH + 1 });
    };

    it('lets a pass at its task epoch write its row and send its run', async () => {
      const outcome: unknown[] = [];
      const result = await run(async (ctx) => {
        outcome.push(
          await refused(updateOwnedStep(ctx.db, ctx.taskStepId, { statusMessage: 'on' })),
        );
        outcome.push(await refused(sendRun(ctx)));
        outcome.push(await ctx.db.transaction((tx) => lockOwnedStep(tx, ctx.taskStepId)));
        return {};
      });
      expect(outcome).toEqual(['written', 'written', true]);
      expect(result.status).toBe('done');
      expect(await runsNow()).toHaveLength(1);
    });

    it('refuses every write of a pass whose reopened row is running at a newer epoch', async () => {
      const outcome: unknown[] = [];
      const result = await run(async (ctx) => {
        await stopThenResume();
        outcome.push(
          await refused(updateOwnedStep(ctx.db, ctx.taskStepId, { statusMessage: 'x' })),
        );
        outcome.push(await refused(appendStepWarning(ctx.db, ctx.taskStepId, 'stale note')));
        outcome.push(await refused(sendRun(ctx)));
        outcome.push(await lockOwnedStep(ctx.db, ctx.taskStepId));
        // A step that takes its row inside its own transaction is fenced the same.
        outcome.push(await ctx.db.transaction((tx) => lockOwnedStep(tx, ctx.taskStepId)));
        return {};
      });
      expect(outcome).toEqual(['refused', 'refused', 'refused', false, false]);
      expect(result.status).toBe('superseded');
      expect(await runsNow()).toHaveLength(0);
      expect(await rowNow()).toMatchObject({
        status: 'running',
        statusMessage: null,
        warningMessage: null,
        endedAt: null,
        output: null,
      });
    });

    it.each([
      ['finishes', async () => ({})],
      [
        'fails',
        async () => {
          throw new Error('the run the pass was waiting on failed');
        },
      ],
    ])('leaves a reopened row open when the pass it replaced %s', async (_label, end) => {
      const result = await run(async () => {
        await stopThenResume();
        return end();
      });
      expect(result.status).toBe('superseded');
      expect(await rowNow()).toMatchObject({
        status: 'running',
        errorMessage: null,
        endedAt: null,
        output: null,
      });
    });

    it('waits out a Resume in flight, holding only the row it writes, and is refused', async () => {
      let outcome: unknown;
      await run(async (ctx) => {
        let go!: () => void;
        const gate = new Promise<void>((resolve) => {
          go = resolve;
        });
        let locked!: (pid: number) => void;
        const holder = new Promise<number>((resolve) => {
          locked = resolve;
        });
        const resume = peer.transaction(async (tx) => {
          await tx
            .update(schema.taskSteps)
            .set({ status: 'running' })
            .where(eq(schema.taskSteps.id, stepRowId));
          locked(await backendPid(tx));
          await gate;
          // The order a Retry and a Resume take: the step rows, then the task. A write that held
          // the task while it waited for the row would deadlock here.
          await tx
            .update(schema.tasks)
            .set({ orchestrationEpoch: EPOCH + 1 })
            .where(eq(schema.tasks.id, taskId));
        });
        const pid = await holder;
        const write = refused(updateOwnedStep(ctx.db, ctx.taskStepId, { statusMessage: 'x' }));
        try {
          await waitsOn(pid);
        } finally {
          go();
          await resume;
        }
        outcome = await write;
        return {};
      });
      expect(outcome).toBe('refused');
      expect(await rowNow()).toMatchObject({ statusMessage: null });
    });

    it('waits out an epoch bump that writes no step row, and is refused', async () => {
      let outcome: unknown;
      await run(async (ctx) => {
        let go!: () => void;
        const gate = new Promise<void>((resolve) => {
          go = resolve;
        });
        let locked!: (pid: number) => void;
        const holder = new Promise<number>((resolve) => {
          locked = resolve;
        });
        const bump = peer.transaction(async (tx) => {
          await tx
            .update(schema.tasks)
            .set({ orchestrationEpoch: EPOCH + 1 })
            .where(eq(schema.tasks.id, taskId));
          locked(await backendPid(tx));
          await gate;
        });
        const pid = await holder;
        const write = refused(updateOwnedStep(ctx.db, ctx.taskStepId, { statusMessage: 'x' }));
        try {
          await waitsOn(pid);
        } finally {
          go();
          await bump;
        }
        outcome = await write;
        return {};
      });
      expect(outcome).toBe('refused');
      expect(await rowNow()).toMatchObject({ statusMessage: null });
    });

    it('leaves a write made for no pass, or for another task, to the row status', async () => {
      const [other] = await db
        .insert(schema.tasks)
        .values({
          userId,
          type: 'workflow',
          title: 'other task',
          status: 'running',
          orchestrationEpoch: EPOCH + 5,
        })
        .returning();
      const [otherRow] = await db
        .insert(schema.taskSteps)
        .values({
          taskId: other!.id,
          stepId: STEP_ID,
          stepIndex: 100,
          title: STEP_ID,
          status: 'running',
        })
        .returning();
      let elsewhere: unknown;
      const unfenced = await run(
        async (ctx) => {
          await setTask({ orchestrationEpoch: EPOCH + 1 });
          await updateOwnedStep(ctx.db, ctx.taskStepId, { statusMessage: 'unfenced' });
          return {};
        },
        { epoch: null },
      );
      expect(unfenced.status).toBe('done');
      await setTask({ orchestrationEpoch: EPOCH });
      await run(async (ctx) => {
        elsewhere = await refused(
          updateOwnedStep(ctx.db, otherRow!.id, { statusMessage: 'theirs' }),
        );
        return {};
      });
      expect(elsewhere).toBe('written');
      // A route or a job that runs no pass is fenced on the row alone.
      await setStep({ status: 'running' });
      await setTask({ orchestrationEpoch: EPOCH + 1 });
      await updateOwnedStep(db, stepRowId, { statusMessage: 'no pass' });
      expect(await rowNow()).toMatchObject({ statusMessage: 'no pass' });
    });
  });
});
