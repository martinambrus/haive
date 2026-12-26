import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDatabase,
  hasPgCode,
  isLockNotAvailable,
  schema,
  type Database,
} from '@haive/database';
import { resetStepAndDownstream } from '../src/queues/_step-reset.js';
import { RevivalBusy } from '../src/queues/_revive-check.js';
import { foldOtherTaskParks } from '../src/queues/cli-park-timing.js';
import { publishClaimBatch, type DagClaimBatch } from '../src/step-engine/dag-claim-batches.js';
import {
  blockUnavailableDependencies,
  resolveEscalationPhase,
} from '../src/step-engine/dag-executor.js';
import type { StepContext } from '@haive/shared/step';

const url = process.env.WORKER_STEP_ROW_LOCK_ORDER_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/worker_step_row_lock_order_test'))
  throw new Error(
    'Use a dedicated worker_step_row_lock_order_test database for the worker step row lock-order tests',
  );

// task_steps.id is a random uuid, so a worker write that takes the rows of one task in the order its
// caller lists them, or in the order a statement scans them, meets the api writers that lock by id
// (cancelOpenTasksForRepo) the wrong way round: it holds the higher id and waits for the lower one
// while the other holds the lower id and wants the higher (40P01).
//
// Every case seeds step rows A (lower id) and B (higher id), inserted B then A, with step ids that
// make every scan order (physical, task_id index, the unique task/step/round index) reach B first.
// The peer locks A and waits until the code under test is blocked on it, then locks B and commits.
// A write that takes its rows in id order waits for A holding nothing, so both finish.
const A = { id: '00000000-0000-4000-8000-0000000000a1', stepId: 'step-b' } as const;
const B = { id: '00000000-0000-4000-8000-0000000000b1', stepId: 'step-a' } as const;
const KEPT = { id: '00000000-0000-4000-8000-0000000000c1', stepId: 'step-c' } as const;
const NAMES: Record<string, string> = { [A.id]: 'A', [B.id]: 'B' };
const BLIND_INDEX = 'worker-step-row-lock-order-test-user';
const PARK_MESSAGE = 'Waiting for a free runtime slot';
const BLOCKED_WITHIN_MS = 10_000;
const SEED_ATTEMPTS = 10;
const TEST_TIMEOUT = 30_000;

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
type Lock = (tx: Tx) => PromiseLike<unknown>;
type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
type TaskStatus = (typeof schema.tasks.$inferSelect)['status'];
type StepInsert = Partial<typeof schema.taskSteps.$inferInsert>;

const settle = <T>(run: Promise<T>): Promise<Outcome<T>> =>
  run.then(
    (value): Outcome<T> => ({ ok: true, value }),
    (error: unknown): Outcome<T> => ({ ok: false, error }),
  );

const describeError = (error: unknown): string =>
  hasPgCode(error, '40P01') ? 'deadlock detected (40P01)' : String(error);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const backendPid = async (tx: Tx): Promise<number> => {
  const [row] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
  return row!.pid;
};

const lockStepRow =
  (id: string): Lock =>
  (tx) =>
    tx
      .select({ id: schema.taskSteps.id })
      .from(schema.taskSteps)
      .where(eq(schema.taskSteps.id, id))
      .for('no key update');

describe.skipIf(!url)(
  'worker multi-row step writes beside a peer that locks step rows in id order, on Postgres',
  () => {
    let db: Database;
    let peer: Database;
    let userId: string;

    beforeAll(async () => {
      db = createDatabase(url as string);
      peer = createDatabase(url as string);
      await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, BLIND_INDEX));
      const [user] = await db
        .insert(schema.users)
        .values({
          emailEncrypted: 'worker-step-row-lock-order-test@test.local',
          emailBlindIndex: BLIND_INDEX,
          passwordHash: 'not-real',
          role: 'user',
        })
        .returning({ id: schema.users.id });
      userId = user!.id;
    });

    beforeEach(async () => {
      await db.delete(schema.tasks).where(eq(schema.tasks.userId, userId));
    });

    afterAll(async () => {
      await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, BLIND_INDEX));
      await db.$client.end({ timeout: 5 });
      await peer.$client.end({ timeout: 5 });
    });

    const seedTask = async (
      status: TaskStatus,
      over: Partial<typeof schema.tasks.$inferInsert> = {},
    ) => {
      const [task] = await db
        .insert(schema.tasks)
        .values({
          userId,
          type: 'workflow',
          title: 'worker step row lock order',
          status,
          orchestrationEpoch: 3,
          ...over,
        })
        .returning({ id: schema.tasks.id });
      return task!.id;
    };

    const seedRow = async (
      taskId: string,
      row: typeof A | typeof B | typeof KEPT,
      over: StepInsert = {},
    ) => {
      await db.insert(schema.taskSteps).values({
        id: row.id,
        taskId,
        stepId: row.stepId,
        stepIndex: row === B ? 1 : 2,
        title: row.stepId,
        status: 'pending',
        ...over,
      });
    };

    /** Postgres may place a new row on an earlier page than the row inserted before it, so a pair that
     *  landed A first is removed and inserted again until a scan reaches B first. */
    const seedSteps = async (taskId: string, b: StepInsert, a: StepInsert) => {
      for (let attempt = 1; attempt <= SEED_ATTEMPTS; attempt++) {
        await db.delete(schema.taskSteps).where(inArray(schema.taskSteps.id, [A.id, B.id]));
        await seedRow(taskId, B, b);
        await seedRow(taskId, A, a);
        const scan = await db.execute<{ id: string }>(
          sql`select id from task_steps where task_id = ${taskId} order by ctid`,
        );
        const order = scan.map((row) => row.id).filter((id) => id === A.id || id === B.id);
        if (order.join() === [B.id, A.id].join()) return;
      }
      throw new Error('test setup: no scan order reached B before A');
    };

    /** An unfinished DAG level with one failed issue, which a Retry resets, and a dependent of it. */
    const seedDag = async (taskId: string, taskStepId: string) => {
      const [plan] = await db
        .insert(schema.taskDagPlans)
        .values({ taskId, taskStepId, mode: 'dag' })
        .returning();
      const [level] = await db
        .insert(schema.taskDagLevels)
        .values({ dagPlanId: plan!.id, level: 0 })
        .returning();
      const issueRow = async (
        issueKey: string,
        over: Partial<typeof schema.taskDagIssues.$inferInsert>,
      ) =>
        (
          await db
            .insert(schema.taskDagIssues)
            .values({ dagPlanId: plan!.id, taskId, issueKey, level: 0, title: issueKey, ...over })
            .returning()
        )[0]!;
      const stuck = await issueRow('I1', {
        outcome: 'failed_unrecoverable',
        resolution: 'failed_unrecoverable',
      });
      const dependent = await issueRow('I2', { level: 1, dependsOn: ['I1'] });
      return { plan: plan!, level: level!, stuck, dependent };
    };
    const issueOf = async (id: string) =>
      (await db.query.taskDagIssues.findFirst({ where: eq(schema.taskDagIssues.id, id) }))!;
    const writeIssue =
      (id: string): Lock =>
      (tx) =>
        tx
          .update(schema.taskDagIssues)
          .set({ provides: 'written beside a Retry' })
          .where(eq(schema.taskDagIssues.id, id));

    const rowOf = async (id: string) =>
      (await db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.id, id) }))!;
    const taskOf = async (id: string) =>
      (await db.query.tasks.findFirst({ where: eq(schema.tasks.id, id) }))!;

    /** Step rows that someone holds right now; asked while the peer holds none of the rows asked about. */
    const stepRowsHeld = async (ids: string[]): Promise<string[]> => {
      const held: string[] = [];
      for (const id of ids) {
        await db
          .transaction((tx) =>
            tx
              .select({ id: schema.taskSteps.id })
              .from(schema.taskSteps)
              .where(eq(schema.taskSteps.id, id))
              .for('no key update', { noWait: true }),
          )
          .catch((error: unknown) => {
            if (!isLockNotAvailable(error)) throw error;
            held.push(id);
          });
      }
      return held;
    };

    /** The peer takes `first`; once the code under test is blocked on it, the peer takes `second` and commits.
     *  `mustNotHold` are the step rows read while the code under test waits. */
    async function interleave<T>(
      codeUnderTest: () => Promise<T>,
      { first, second }: { first: Lock; second: Lock },
      mustNotHold: string[],
      mayRefuse = false,
    ) {
      let peerHolds!: () => void;
      const holding = new Promise<void>((resolve) => (peerHolds = resolve));
      let proceed!: () => void;
      const proceeding = new Promise<void>((resolve) => (proceed = resolve));
      let peerPid = 0;
      let holdsFirst = false;
      const peerRun = settle(
        peer.transaction(async (tx) => {
          peerPid = await backendPid(tx);
          await first(tx);
          holdsFirst = true;
          peerHolds();
          await proceeding;
          await second(tx);
        }),
      );
      await Promise.race([holding, peerRun]);
      if (!holdsFirst) {
        const early = await peerRun;
        throw new Error(
          `the peer ended before holding its first lock: ${early.ok ? 'no error' : describeError(early.error)}`,
        );
      }

      let underTestEnded = false;
      const underTest = settle(codeUnderTest());
      void underTest.then(() => (underTestEnded = true));

      let heldWhileWaiting: string[] = [];
      try {
        const deadline = Date.now() + BLOCKED_WITHIN_MS;
        for (;;) {
          if (underTestEnded) {
            if (mayRefuse) break;
            const early = await underTest;
            throw new Error(
              `the code under test ended without waiting for the peer: ${early.ok ? 'no error' : describeError(early.error)}`,
            );
          }
          const [row] = await db.execute<{ blocked: boolean }>(sql`
            select exists (
              select 1 from pg_stat_activity
              where wait_event_type = 'Lock' and ${peerPid}::int = any (pg_blocking_pids(pid))
            ) as blocked`);
          if (row?.blocked) break;
          if (Date.now() > deadline) {
            throw new Error(
              `the code under test was not blocked by the peer within ${BLOCKED_WITHIN_MS} ms`,
            );
          }
          await sleep(5);
        }
        heldWhileWaiting = await stepRowsHeld(mustNotHold);
      } finally {
        proceed();
        await Promise.all([peerRun, underTest]);
      }

      const [peerOutcome, underTestOutcome] = await Promise.all([peerRun, underTest]);
      return {
        failures: [
          ...(peerOutcome.ok ? [] : [`peer: ${describeError(peerOutcome.error)}`]),
          ...(underTestOutcome.ok
            ? []
            : [`code under test: ${describeError(underTestOutcome.error)}`]),
        ],
        heldWhileWaiting,
        peerOutcome,
        underTestOutcome,
        result: underTestOutcome.ok ? underTestOutcome.value : undefined,
      };
    }

    const expectClean = ({
      failures,
      heldWhileWaiting,
    }: {
      failures: string[];
      heldWhileWaiting: string[];
    }) => {
      const held = heldWhileWaiting.map((id) => NAMES[id] ?? id).join(', ') || 'no step row';
      expect(
        failures,
        `while it waited, the code under test held ${held}; ${failures.join('; ') || 'nothing failed'}`,
      ).toEqual([]);
      expect(heldWhileWaiting, 'step rows the code under test held while it waited').toEqual([]);
    };

    const idOrderedPeer = { first: lockStepRow(A.id), second: lockStepRow(B.id) };

    it(
      'W1: resetStepAndDownstream over the target B and the downstream A waits for A without holding B',
      async () => {
        const taskId = await seedTask('running');
        await seedSteps(
          taskId,
          { status: 'failed', runSeq: 1, stepIndex: 1 },
          { status: 'done', runSeq: 2, stepIndex: 2 },
        );

        const run = await interleave(
          () => resetStepAndDownstream(db, taskId, B.stepId, 0),
          idOrderedPeer,
          [B.id],
        );

        expectClean(run);
        expect(run.result).toEqual({ downstreamReset: 1, newEpoch: 4 });
        expect((await rowOf(B.id)).status).toBe('pending');
        expect((await rowOf(A.id)).status).toBe('pending');
        expect((await taskOf(taskId)).orchestrationEpoch).toBe(4);
      },
      TEST_TIMEOUT,
    );

    it.each([
      ['run', false],
      ['agent', false],
      ['run', true],
      ['agent', true],
    ] as const)(
      'T482 worker: guard addition %s hold (cyclic: %s)',
      async (kind, cyclic) => {
        const taskId = await seedTask('running');
        await seedRow(taskId, B, { status: 'failed', runSeq: 1 });
        await seedRow(taskId, A, { runSeq: 2 });
        const [run] = await db
          .insert(schema.cliInvocations)
          .values({
            taskId,
            taskStepId: A.id,
            mode: 'cli',
            prompt: 'guard addition',
          })
          .returning();
        const [agent] = await db
          .insert(schema.taskStepAgentMinings)
          .values({
            taskStepId: A.id,
            agentId: 'guard-agent',
            status: 'running',
          })
          .returning();
        const contract = {
          version: 1,
          guardedSpans: [
            {
              id: 'tail',
              firstStepId: A.stepId,
              lastStepId: A.stepId,
              predicateId: 'module.test.check',
              args: {},
            },
          ],
        };
        // Commit a decision after the downstream pre-read and before the ordered batch.
        const transaction = db.transaction.bind(db);
        const hook = vi.spyOn(db, 'transaction').mockImplementationOnce(async (callback) => {
          await db
            .update(schema.taskSteps)
            .set({ guardState: { decision: true } })
            .where(eq(schema.taskSteps.id, A.id));
          return transaction(callback);
        });
        try {
          const result = await interleave(
            // Disable only this control's server timer: the explicit peer signal releases
            // the real lock after observing its wait, regardless of observer scheduling.
            () =>
              resetStepAndDownstream(
                db,
                taskId,
                B.stepId,
                0,
                3,
                false,
                [],
                contract,
                cyclic ? 40 : 0,
              ),
            {
              first: (tx) =>
                kind === 'run'
                  ? tx
                      .select()
                      .from(schema.cliInvocations)
                      .where(eq(schema.cliInvocations.id, run!.id))
                      .for('no key update')
                  : tx
                      .select()
                      .from(schema.taskStepAgentMinings)
                      .where(eq(schema.taskStepAgentMinings.id, agent!.id))
                      .for('update'),
              second: cyclic ? lockStepRow(A.id) : async () => undefined,
            },
            [],
            cyclic,
          );
          if (cyclic) {
            expect(result.peerOutcome.ok).toBe(true);
            expect(result.underTestOutcome.ok).toBe(false);
            if (!result.underTestOutcome.ok) {
              expect(result.underTestOutcome.error).toBeInstanceOf(RevivalBusy);
              expect(isLockNotAvailable(result.underTestOutcome.error)).toBe(true);
              expect(hasPgCode(result.underTestOutcome.error, '40P01')).toBe(false);
            }
            expect((await rowOf(B.id)).status).toBe('failed');
            expect((await rowOf(A.id)).guardState).toEqual({ decision: true });
            expect((await taskOf(taskId)).orchestrationEpoch).toBe(3);
            expect(
              (await db.query.cliInvocations.findFirst({
                where: eq(schema.cliInvocations.id, run!.id),
              }))!.supersededAt,
            ).toBeNull();
            expect(await db.$count(schema.taskStepAgentMinings)).toBe(1);
            return;
          }
          expectClean(result);
          expect(result.result).toEqual({ downstreamReset: 1, newEpoch: 4 });
          expect(await rowOf(A.id)).toMatchObject({
            status: 'pending',
            guardState: null,
            rerunGeneration: 1,
          });
          expect(
            (await db.query.cliInvocations.findFirst({
              where: eq(schema.cliInvocations.id, run!.id),
            }))!.supersededAt,
          ).not.toBeNull();
          expect(await db.$count(schema.taskStepAgentMinings)).toBe(0);
        } finally {
          hook.mockRestore();
        }
      },
      TEST_TIMEOUT,
    );

    // Every writer of DAG rows takes its step row first, so a Retry, which takes the step rows
    // and then writes the DAG, never meets one the other way round (40P01).
    it(
      'W3: resetStepAndDownstream resets the DAG only once it holds the step rows, so a writer holding A finishes its DAG write',
      async () => {
        const taskId = await seedTask('running');
        await seedSteps(
          taskId,
          { status: 'failed', runSeq: 1, stepIndex: 1 },
          { status: 'running', runSeq: 2, stepIndex: 2 },
        );
        const { stuck } = await seedDag(taskId, B.id);

        const run = await interleave(
          () => resetStepAndDownstream(db, taskId, B.stepId, 0),
          { first: lockStepRow(A.id), second: writeIssue(stuck.id) },
          [B.id],
        );

        expectClean(run);
        expect(await issueOf(stuck.id)).toMatchObject({
          provides: 'written beside a Retry',
          outcome: 'pending',
          resolution: null,
        });
      },
      TEST_TIMEOUT,
    );

    it(
      'W4: blocking a dependent holds its step row before the DAG rows, so a Retry holding the row finishes its DAG write',
      async () => {
        const taskId = await seedTask('running', { currentStepId: A.stepId });
        await seedRow(taskId, A, { status: 'running' });
        const { plan, stuck, dependent } = await seedDag(taskId, A.id);
        await db
          .update(schema.taskDagIssues)
          .set({ resolution: 'skipped' })
          .where(eq(schema.taskDagIssues.id, stuck.id));
        const current = await rowOf(A.id);

        const run = await interleave(
          () => blockUnavailableDependencies(db, current, plan.id, 1),
          { first: lockStepRow(A.id), second: writeIssue(dependent.id) },
          [],
        );

        expectClean(run);
        expect(await issueOf(dependent.id)).toMatchObject({
          provides: 'written beside a Retry',
          resolution: 'failed_unrecoverable',
        });
      },
      TEST_TIMEOUT,
    );

    it(
      'W5: publishing a claim batch holds its step rows before the plan, so a Retry holding one finishes its plan write',
      async () => {
        const taskId = await seedTask('running', { currentStepId: A.stepId, currentRound: 0 });
        await seedSteps(taskId, { status: 'done' }, { status: 'running' });
        const { plan } = await seedDag(taskId, B.id);
        const batch: DagClaimBatch = {
          version: 1,
          stepRowId: A.id,
          plannerStepId: B.id,
          plannerGeneration: 0,
          planningGeneration: 'generation-1',
          levelId: null,
          issueIds: [],
          settledIssueIds: [],
        };
        const ctx = {
          taskId,
          taskStepId: A.id,
          userId,
          round: 0,
          epoch: 3,
          rerunGeneration: 0,
          throwIfCancelled: () => {},
        } as StepContext;
        const current = await rowOf(A.id);

        const run = await interleave(
          () => publishClaimBatch(db, ctx, current, { ...plan, executionBatch: batch }, batch),
          {
            first: lockStepRow(A.id),
            second: (tx) =>
              tx
                .update(schema.taskDagPlans)
                .set({ replannerInvocations: 1 })
                .where(eq(schema.taskDagPlans.id, plan.id)),
          },
          [B.id],
        );

        expectClean(run);
        expect(
          await db.query.taskDagPlans.findFirst({ where: eq(schema.taskDagPlans.id, plan.id) }),
        ).toMatchObject({ replannerInvocations: 1, executionBatch: batch });
      },
      TEST_TIMEOUT,
    );

    it(
      'W6: folding a replanner holds its step row before the DAG rows, so a Retry holding the row finishes its DAG write',
      async () => {
        const taskId = await seedTask('running', { currentStepId: A.stepId });
        await seedRow(taskId, A, { status: 'running' });
        const { plan, level, stuck } = await seedDag(taskId, A.id);
        const [replan] = await db
          .insert(schema.cliInvocations)
          .values({
            taskId,
            taskStepId: A.id,
            mode: 'cli',
            prompt: 'replan',
            startedAt: new Date(),
            endedAt: new Date(),
            exitCode: 0,
            parsedOutput: {
              action: 'CONTINUE',
              reasoning: 'skip the failed issue',
              skip_downstream: [],
              new_levels: [],
            },
          })
          .returning();
        const current = await rowOf(A.id);
        const ea = {
          db,
          taskId,
          current,
          plan: { ...plan, replannerInvocationId: replan!.id },
          level,
          issues: [stuck],
          stepDef: {
            metadata: { id: '06c-dag-execute' },
            dagExecute: { failurePolicy: 'record-and-continue' },
          },
          params: {},
          providers: [],
          deps: {},
        } as unknown as Parameters<typeof resolveEscalationPhase>[0];

        const run = await interleave(
          () => resolveEscalationPhase(ea),
          { first: lockStepRow(A.id), second: writeIssue(stuck.id) },
          [],
        );

        expectClean(run);
        expect(await issueOf(stuck.id)).toMatchObject({
          provides: 'written beside a Retry',
          resolution: 'skipped',
        });
      },
      TEST_TIMEOUT,
    );

    it(
      'W2: foldOtherTaskParks over the parked B and A waits for A without holding B',
      async () => {
        const taskId = await seedTask('running');
        const parkedAt = new Date(Date.now() - 60_000);
        await seedRow(taskId, KEPT, { status: 'pending', waitingStartedAt: parkedAt });
        await seedSteps(
          taskId,
          { status: 'pending', waitingStartedAt: parkedAt, statusMessage: PARK_MESSAGE },
          { status: 'pending', waitingStartedAt: parkedAt, statusMessage: PARK_MESSAGE },
        );

        const run = await interleave(() => foldOtherTaskParks(db, taskId, KEPT.id), idOrderedPeer, [
          B.id,
        ]);

        expectClean(run);
        expect(await rowOf(B.id)).toMatchObject({ waitingStartedAt: null, statusMessage: null });
        expect(await rowOf(A.id)).toMatchObject({ waitingStartedAt: null, statusMessage: null });
        expect((await rowOf(KEPT.id)).waitingStartedAt).not.toBeNull();
      },
      TEST_TIMEOUT,
    );
  },
);
