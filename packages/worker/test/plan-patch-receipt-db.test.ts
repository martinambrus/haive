import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createDatabase,
  hasPgCode,
  lockRepositoryTasksKey,
  lockStepRows,
  schema,
  type Database,
  type DbTx,
} from '@haive/database';
import { applyPlanPatch, PlanPatchError } from '@haive/shared/plan';
import type { StepContext } from '../src/step-engine/step-definition.js';
import { runFencedPass, StepSupersededError } from '../src/step-engine/step-ownership.js';
import { planChatStep } from '../src/step-engine/steps/plan/01-plan-chat.js';
import { planReconcileStep } from '../src/step-engine/steps/workflow/11f-plan-reconcile.js';
import * as retry from '../src/plan/patch-retry.js';

vi.mock('../src/plan/mirror.js', () => ({ writePlanMirror: async () => {} }));

const url = process.env.PLAN_PATCH_RECEIPT_TEST_URL;
if (url && !/^\/(?:plan_patch_receipt|t\d+[a-z]*)_test$/.test(new URL(url).pathname))
  throw new Error('Use a dedicated plan_patch_receipt_test or task test database');

// Attach rejection handlers before observing the wait, so a failed peer cannot go unhandled.
async function settle<T>(work: Promise<T>) {
  // Bound the whole peer as well as each SQL statement, including waits between statements.
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error('Peer did not finish')), 12_000);
  try {
    const value = await Promise.race([work, deadline.promise]);
    return { value, error: undefined };
  } catch (error) {
    return { value: undefined, error };
  } finally {
    clearTimeout(timer);
  }
}

describe.skipIf(!url)('plan patch receipts beside repository deletion', { timeout: 20_000 }, () => {
  const userId = randomUUID();
  let db: Database;

  beforeAll(async () => {
    const bounded = new URL(url!);
    bounded.searchParams.set('options', '-c statement_timeout=10000');
    db = createDatabase(bounded.toString());
    await db.insert(schema.users).values({
      id: userId,
      emailEncrypted: 'test',
      emailBlindIndex: userId,
      passwordHash: 'test',
    });
  });
  afterAll(async () => {
    try {
      await db.delete(schema.users).where(eq(schema.users.id, userId));
    } finally {
      await db.$client.end({ timeout: 5 });
    }
  });

  async function seed(kind: 'plan-chat' | 'plan-reconcile' = 'plan-chat') {
    const repositoryId = randomUUID();
    const taskId = randomUUID();
    const taskStepId = randomUUID();
    const llmInvocationId = randomUUID();
    const chat = kind === 'plan-chat';
    const stepId = chat ? '01-plan-chat' : '11f-plan-reconcile';
    await db.insert(schema.repositories).values({
      id: repositoryId,
      userId,
      name: repositoryId,
      source: 'blank',
    });
    const root = await applyPlanPatch(
      db,
      {
        ops: [{ op: 'upsert', nodeRef: 'root', parentRef: null, title: 'Root' }],
      },
      { repositoryId, origin: 'user' },
    );
    const nodeId = root.refs.root!;
    await db.insert(schema.tasks).values({
      id: taskId,
      userId,
      repositoryId,
      type: chat ? 'plan_chat' : 'workflow',
      title: stepId,
      currentStepId: stepId,
      status: 'running',
    });
    await db.insert(schema.taskSteps).values({
      id: taskStepId,
      taskId,
      stepId,
      stepIndex: 1,
      title: stepId,
      status: 'waiting_cli',
    });
    await db.insert(schema.cliInvocations).values({
      id: llmInvocationId,
      taskId,
      taskStepId,
      mode: 'cli',
      prompt: 'Add a child',
      endedAt: new Date(),
    });
    const warn = vi.fn();
    const ctx = {
      db,
      userId,
      taskId,
      taskStepId,
      epoch: 0,
      rerunGeneration: 0,
      round: 0,
      logger: { warn },
      throwIfCancelled() {},
    } as unknown as StepContext;
    const args = {
      llmInvocationId,
      iteration: 0,
      previousIterations: [],
      llmOutput: {
        reply: 'Added a child.',
        ops: [{ op: 'upsert', nodeRef: 'child', title: 'Child', parentRef: nodeId }],
      },
    };
    const apply = () =>
      settle(
        runFencedPass(taskId, 0, async () => {
          if (chat)
            return planChatStep.apply(ctx, {
              ...args,
              formValues: {},
              detected: {
                repositoryId,
                nodeId,
                nodeTitle: 'Root',
                nodeVersion: 1,
                planMarkdown: '',
                transcript: [],
                pendingQuestion: 'Add a child',
              },
            });
          return planReconcileStep.apply(ctx, {
            ...args,
            formValues: { applyOps: ['0'] },
            detected: {
              repositoryId,
              planMarkdown: '',
              spec: '',
              changedPaths: ['a.ts'],
              affected: [],
              nodeCount: 1,
            },
          });
        }),
      );
    const receipt = async () => {
      const [step] = await db
        .select({ receipt: schema.taskSteps.applyReceipt })
        .from(schema.taskSteps)
        .where(eq(schema.taskSteps.id, taskStepId));
      return step!.receipt;
    };
    const nodes = () =>
      db
        .select({ id: schema.planNodes.id })
        .from(schema.planNodes)
        .where(eq(schema.planNodes.repositoryId, repositoryId));
    const replies = () =>
      db
        .select({ id: schema.planNodeMessages.id })
        .from(schema.planNodeMessages)
        .where(eq(schema.planNodeMessages.taskId, taskId));
    return {
      repositoryId,
      taskId,
      taskStepId,
      llmInvocationId,
      nodeId,
      apply,
      receipt,
      nodes,
      replies,
      warn,
    };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  async function pid(tx: DbTx) {
    const [row] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
    return row!.pid;
  }

  // Each holder is unique to this fixture. Check the actual wait edge and lock type.
  async function waiter(holder: number, lock: 'transactionid' | 'advisory') {
    const deadline = Date.now() + 4_000;
    do {
      const [row] = await db.execute<{ pid: number }>(sql`
        select pid from pg_locks where not granted and locktype = ${lock}
        and ${holder}::int = any(pg_blocking_pids(pid))`);
      if (row) return row.pid;
      await setImmediate();
    } while (Date.now() < deadline);
    throw new Error(`No peer waited on the held ${lock} lock`);
  }

  // Reproduce the delete route's row order and cancellation for the fixture's single live task.
  async function deleteAfterKey(tx: DbTx, f: Fixture) {
    await tx
      .select()
      .from(schema.repositories)
      .where(eq(schema.repositories.id, f.repositoryId))
      .for('update');
    await lockStepRows(tx, eq(schema.taskSteps.taskId, f.taskId));
    await tx
      .update(schema.tasks)
      .set({ status: 'cancelled', orchestrationEpoch: 1 })
      .where(eq(schema.tasks.id, f.taskId));
    await tx
      .update(schema.taskSteps)
      .set({ status: 'failed' })
      .where(eq(schema.taskSteps.id, f.taskStepId));
    await tx.delete(schema.repositories).where(eq(schema.repositories.id, f.repositoryId));
  }

  async function expectDeleted(f: Fixture) {
    expect(
      await db.select().from(schema.repositories).where(eq(schema.repositories.id, f.repositoryId)),
    ).toEqual([]);
    expect(await f.nodes()).toEqual([]);
    expect(await f.replies()).toEqual([]);
    expect(f.warn).not.toHaveBeenCalled();
  }

  it('waits behind delete at the task key and supersedes chat without a receipt', async () => {
    const f = await seed();
    const deletion = await settle(
      db.transaction(async (tx) => {
        await lockRepositoryTasksKey(tx, f.repositoryId);
        const chat = f.apply();
        await waiter(await pid(tx), 'advisory');
        // A waiter that took the step before the key would block the cancellation batch.
        expect(
          await tx
            .select({ id: schema.taskSteps.id })
            .from(schema.taskSteps)
            .where(eq(schema.taskSteps.id, f.taskStepId))
            .for('no key update', { skipLocked: true }),
        ).toEqual([{ id: f.taskStepId }]);
        await deleteAfterKey(tx, f);
        return { chat };
      }),
    );
    expect(hasPgCode(deletion.error, '40P01')).toBe(false);
    expect(deletion.error).toBeUndefined();
    const chat = await deletion.value!.chat;
    expect(hasPgCode(chat.error, '40P01')).toBe(false);
    expect(chat.error).toBeInstanceOf(StepSupersededError);
    expect(await f.receipt()).toBeNull();
    await expectDeleted(f);
  });

  // Holding the task blocks FOR SHARE after the step lock but before any patch write.
  async function raceAfterStep(f: Fixture, peer: 'delete' | 'replay') {
    const { first, second } = await db.transaction(async (tx) => {
      await tx
        .select()
        .from(schema.tasks)
        .where(eq(schema.tasks.id, f.taskId))
        .for('no key update');
      const first = f.apply();
      const writer = await waiter(await pid(tx), 'transactionid');
      expect(
        await tx
          .select()
          .from(schema.taskSteps)
          .where(eq(schema.taskSteps.id, f.taskStepId))
          .for('key share', { skipLocked: true }),
      ).toEqual([]);
      const second =
        peer === 'replay'
          ? f.apply()
          : settle(
              db.transaction(async (del) => {
                await lockRepositoryTasksKey(del, f.repositoryId);
                // The transcript follows the receipt commit. Let its FK insert finish before the cascade.
                await first;
                await deleteAfterKey(del, f);
              }),
            );
      await waiter(writer, 'advisory');
      return { first, second };
    });
    const [a, b] = await Promise.all([first, second]);
    for (const outcome of [a, b]) {
      expect(hasPgCode(outcome.error, '40P01')).toBe(false);
      expect(outcome.error).toBeUndefined();
    }
    expect(a.value).toMatchObject({ created: 1 });
    if (peer === 'replay') expect(b.value).toEqual(a.value);
  }

  it.each(['plan-chat', 'plan-reconcile'] as const)(
    'delete waits for %s at the task key',
    async (kind) => {
      const f = await seed(kind);
      await raceAfterStep(f, 'delete');
      expect(await f.receipt()).toMatchObject({
        kind,
        id: f.llmInvocationId,
        result: { patch: { created: [expect.any(String)] } },
      });
      await expectDeleted(f);
    },
  );

  it('concurrent passes of one chat invocation share one child, receipt and reply', async () => {
    const f = await seed();
    await raceAfterStep(f, 'replay');
    const children = (await f.nodes()).filter((row) => row.id !== f.nodeId);
    expect(children).toHaveLength(1);
    expect(await f.receipt()).toMatchObject({
      kind: 'plan-chat',
      id: f.llmInvocationId,
      result: { patch: { created: [children[0]!.id] } },
    });
    expect(await f.replies()).toEqual([{ id: f.llmInvocationId }]);
    expect(f.warn).not.toHaveBeenCalled();
  });

  it('maps the five-second key timeout to busy, rolls back and permits a later apply', async () => {
    const f = await seed('plan-reconcile');
    // Observe the first real lock timeout before the worker's automatic backoff can hide it.
    const single = vi.spyOn(retry, 'retryPlanPatch').mockImplementationOnce((apply) => apply());
    try {
      await db.transaction(async (tx) => {
        await lockRepositoryTasksKey(tx, f.repositoryId);
        const attempt = f.apply();
        await waiter(await pid(tx), 'advisory');
        const { error } = await attempt;
        expect(hasPgCode(error, '40P01')).toBe(false);
        expect(error).toBeInstanceOf(PlanPatchError);
        expect(error).toMatchObject({ kind: 'busy' });
        expect(await f.receipt()).toBeNull();
        expect(await f.nodes()).toEqual([{ id: f.nodeId }]);
      });
    } finally {
      single.mockRestore();
    }
    const result = await f.apply();
    expect(result.error).toBeUndefined();
    expect(result.value).toMatchObject({ decision: 'applied', created: 1 });
    expect(await f.nodes()).toHaveLength(2);
    expect(await f.receipt()).toMatchObject({ kind: 'plan-reconcile', id: f.llmInvocationId });
  });
});
