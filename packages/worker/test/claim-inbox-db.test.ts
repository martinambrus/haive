import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { and, eq, isNull } from 'drizzle-orm';
import { createDatabase, schema, type Database } from '@haive/database';
import { configService } from '@haive/shared';
import {
  claimDelivery,
  ClaimReservationMiss,
  peekClaimInbox,
  promptReceipt,
  reconcileInbox,
  reserveClaimNotices,
  returnUnstartedNotices,
  type InboxNotice,
} from '../src/step-engine/claim-inbox.js';
import * as dispatcher from '../src/orchestrator/dispatcher.js';
import { advanceStep } from '../src/step-engine/step-runner.js';
import { insertOwnedRun } from '../src/step-engine/step-ownership.js';

const url = process.env.CLAIM_INBOX_TEST_URL;
if (url && new URL(url).pathname !== '/claim_inbox_test')
  throw new Error('Use a dedicated claim_inbox_test database');
describe.skipIf(!url)('claim prompt transactions', () => {
  let db: Database;
  const userId = randomUUID();
  beforeAll(async () => {
    db = createDatabase(url!);
    vi.spyOn(configService, 'getFresh').mockResolvedValue('true');
    await db.insert(schema.users).values({
      id: userId,
      emailEncrypted: 'fixture',
      emailBlindIndex: userId,
      passwordHash: 'fixture',
    });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    if (!db) return;
    await db.delete(schema.users).where(eq(schema.users.id, userId));
    await db.$client.end({ timeout: 5 });
  });
  async function fixture() {
    const repositoryId = randomUUID(),
      taskId = randomUUID(),
      sourceTaskId = randomUUID(),
      eventId = randomUUID();
    await db
      .insert(schema.repositories)
      .values({ id: repositoryId, userId, name: 'inbox', source: 'blank' });
    const common = {
      repositoryId,
      userId,
      type: 'workflow' as const,
      status: 'running' as const,
      currentStepId: 'first',
      title: 'fixture',
      description: 'fixture',
    };
    await db.insert(schema.tasks).values([
      { ...common, id: taskId },
      { ...common, id: sourceTaskId },
    ]);
    const steps = await db
      .insert(schema.taskSteps)
      .values(
        ['first', 'second'].map((stepId, stepIndex) => ({
          taskId,
          stepId,
          stepIndex,
          status: 'running' as const,
          title: 'fixture',
        })),
      )
      .returning();
    const [claim] = await db
      .insert(schema.taskClaims)
      .values({ taskId, repositoryId, expectedFiles: ['a'] })
      .returning();
    await db.insert(schema.taskClaimEvents).values({
      id: eventId,
      publicationKey: eventId,
      repositoryId,
      sourceTaskId,
      sourceUserId: userId,
      kind: 'announce',
      announceKind: 'rename',
      summary: 'private',
      data: { paths: ['a'] },
    });
    await db.insert(schema.taskClaimEventDeliveries).values({
      eventId,
      receiverTaskId: taskId,
      receiverClaimedAt: claim!.claimedAt,
      sameOwnerAtSend: true,
      matchedPaths: ['a'],
      state: 'pending',
    });
    const delivery = () =>
      db.query.taskClaimEventDeliveries.findFirst({
        where: eq(schema.taskClaimEventDeliveries.eventId, eventId),
      });
    const peek = () => peekClaimInbox(db, taskId);
    const insert = (
      entries: InboxNotice[],
      index = 0,
      mode: 'cli' | 'dag_parallel' | 'agent_mining' = 'cli',
    ) => {
      const taskStepId = steps[index]!.id;
      return insertOwnedRun(
        db,
        taskStepId,
        {
          taskId,
          taskStepId,
          mode,
          prompt: entries[0]!.text,
          claimContext: promptReceipt(entries, userId, 0, 0),
        },
        undefined,
        (tx, run) => reserveClaimNotices(tx, run, entries),
      );
    };
    return { delivery, peek, insert, taskId, taskStepId: steps[0]!.id };
  }

  it('rolls back the losing invocation even across two distinct singleton slots', async () => {
    const f = await fixture();
    const selection = await f.peek();
    expect(selection).toHaveLength(1);
    const outcomes = await Promise.allSettled([f.insert(selection, 0), f.insert(selection, 1)]);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.find((o) => o.status === 'rejected')?.reason).toBeInstanceOf(
      ClaimReservationMiss,
    );
    const rows = await db
      .select()
      .from(schema.cliInvocations)
      .where(eq(schema.cliInvocations.taskId, f.taskId));
    expect(rows).toHaveLength(1);
    expect(await f.delivery()).toMatchObject({
      state: 'prompt_reserved',
      reason: null,
      promptInvocationId: rows[0]!.id,
    });
  });

  it.each(['dag_parallel', 'agent_mining'] as const)(
    'binds only one concurrent %s candidate on the same step',
    async (mode) => {
      const f = await fixture();
      const entries = await f.peek();
      expect(entries).toHaveLength(1);
      const outcomes = await Promise.allSettled([
        f.insert(entries, 0, mode),
        f.insert(entries, 0, mode),
      ]);
      expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
      expect(outcomes.find((o) => o.status === 'rejected')?.reason).toBeInstanceOf(
        ClaimReservationMiss,
      );
      const rows = await db
        .select()
        .from(schema.cliInvocations)
        .where(eq(schema.cliInvocations.taskId, f.taskId));
      expect(rows).toHaveLength(1);
      const run = rows[0]!;
      expect(await f.delivery()).toMatchObject({
        state: 'prompt_reserved',
        promptInvocationId: run.id,
      });
      expect(await f.peek()).toEqual([]);
      await db
        .update(schema.cliInvocations)
        .set({ startedAt: new Date() })
        .where(eq(schema.cliInvocations.id, run.id));
      const hooks = claimDelivery(db, run)!;
      await hooks.beforePromptStart();
      hooks.promptHandoff('stdin-written');
      await hooks.flush();
      expect(await f.delivery()).toMatchObject({ state: 'prompted', promptInvocationId: run.id });
    },
  );

  it('refunds the fan-out candidate that lost its agent link and preserves the winner', async () => {
    const f = await fixture();
    const m = schema.taskStepAgentMinings,
      i = schema.cliInvocations;
    const winner = await insertOwnedRun(db, f.taskStepId, {
      taskId: f.taskId,
      taskStepId: f.taskStepId,
      mode: 'agent_mining',
      prompt: 'review',
    });
    // The competing pass takes the reserved agent while this pass builds its prompt.
    // The runner must lose its own link, supersede its run and immediately refund the notice.
    const build = vi
      .spyOn(dispatcher, 'resolveTaskDispatch')
      .mockImplementationOnce(async (_db, _task, request) => {
        if (request.input.kind !== 'prompt') throw new Error('Expected a mining prompt');
        const [linked] = await db
          .update(m)
          .set({ cliInvocationId: winner.id })
          .where(
            and(
              eq(m.taskStepId, f.taskStepId),
              eq(m.agentId, 'reviewer'),
              eq(m.status, 'pending'),
              isNull(m.cliInvocationId),
            ),
          )
          .returning();
        expect(linked).toBeDefined();
        return {
          mode: 'cli',
          invocation: { kind: 'cli', spec: { command: 'fixture', args: [], env: {} } },
          effectivePrompt: request.input.prompt,
          providerId: null,
          providerName: null,
          provider: null,
          adapter: null,
          reason: 'fixture',
        };
      });
    onTestFinished(() => build.mockRestore());
    const enqueue = vi.fn();
    const result = await advanceStep({
      db,
      taskId: f.taskId,
      userId,
      epoch: 0,
      repoPath: '/fixture',
      workspacePath: '/fixture',
      cliProviderId: null,
      providers: [],
      deps: { enqueueCliInvocation: enqueue },
      stepDef: {
        metadata: {
          id: 'first',
          workflowType: 'workflow',
          index: 0,
          title: 'fixture',
          description: 'fixture',
          requiresCli: true,
        },
        attachmentContext: 'none',
        detect: async () => ({}),
        form: () => null,
        agentMining: {
          requiredCapabilities: ['tool_use'],
          selectAgents: async () => [{ agentId: 'reviewer', agentTitle: null, prompt: 'review' }],
        },
        apply: async () => ({}),
      },
    });
    expect(result.status).toBe('waiting_cli');
    expect(build).toHaveBeenCalledOnce();
    expect(enqueue).not.toHaveBeenCalled();
    // Check before peek can reconcile a missed release.
    const delivery = await f.delivery();
    expect(delivery).toMatchObject({
      state: 'prompt_pending',
      reason: 'superseded',
      replayedAt: null,
      promptInvocationId: expect.any(String),
    });
    const lost = await db.query.cliInvocations.findFirst({
      where: eq(i.id, delivery!.promptInvocationId!),
    });
    expect(lost).toMatchObject({
      mode: 'agent_mining',
      supersededAt: expect.any(Date),
      startedAt: null,
      claimContext: { inboundExposed: true },
    });
    expect(
      await db.query.taskStepAgentMinings.findFirst({ where: eq(m.taskStepId, f.taskStepId) }),
    ).toMatchObject({ cliInvocationId: winner.id, dispatchPrompt: 'review' });
    expect(await db.query.cliInvocations.findFirst({ where: eq(i.id, winner.id) })).toMatchObject({
      supersededAt: null,
    });
    const next = await f.insert(await f.peek(), 0, 'agent_mining');
    await returnUnstartedNotices(db, f.taskId, lost!.id);
    expect(await f.delivery()).toMatchObject({
      state: 'prompt_reserved',
      promptInvocationId: next.id,
    });
  });

  it('keeps a queued run, refunds preparation death, and closes the second crash after launch', async () => {
    const f = await fixture();
    const initial = await f.insert(await f.peek());
    expect(await f.peek()).toEqual([]);
    const end = (id: string) =>
      db
        .update(schema.cliInvocations)
        .set({ endedAt: new Date(), exitCode: -1 })
        .where(eq(schema.cliInvocations.id, id));
    await end(initial.id);
    for (let n = 0; n < 2; n++) {
      const run = await f.insert(await f.peek());
      await db
        .update(schema.cliInvocations)
        .set({ startedAt: new Date() })
        .where(eq(schema.cliInvocations.id, run.id));
      await claimDelivery(db, run)!.beforePromptStart();
      await end(run.id);
      await reconcileInbox(db, true, f.taskId);
      expect(await f.delivery()).toMatchObject({
        state: n ? 'uncertain' : 'prompt_pending',
        reason: n ? 'uncertain' : 'no_evidence',
        replayedAt: expect.any(String),
        promptInvocationId: run.id,
      });
    }
    expect(await f.peek()).toEqual([]);
  });

  it('retires only the stale owner and leaves a new reservation intact on redelivery', async () => {
    const f = await fixture();
    const run = await f.insert(await f.peek());
    await db
      .update(schema.cliInvocations)
      .set({ startedAt: new Date() })
      .where(eq(schema.cliInvocations.id, run.id));
    const hooks = claimDelivery(db, run)!;
    expect(await hooks.retire()).toMatchObject({ target: { stepId: 'first' } });
    const ended = await db.query.cliInvocations.findFirst({
      where: eq(schema.cliInvocations.id, run.id),
    });
    expect(ended).toMatchObject({
      endedAt: expect.any(Date),
      supersededAt: expect.any(Date),
      exitCode: -1,
    });
    expect(await f.delivery()).toMatchObject({ state: 'prompt_pending', replayedAt: null });
    const replacement = await f.insert(await f.peek());
    expect(await hooks.retire()).toBeUndefined();
    expect(await f.delivery()).toMatchObject({
      state: 'prompt_reserved',
      promptInvocationId: replacement.id,
    });
  });

  it.each([125, 97, 98])(
    'refunds a failed start (%i) without spending a replay',
    async (exitCode) => {
      const f = await fixture();
      const run = await f.insert(await f.peek());
      await db
        .update(schema.cliInvocations)
        .set({ startedAt: new Date() })
        .where(eq(schema.cliInvocations.id, run.id));
      const input = claimDelivery(db, run)!;
      await input.beforePromptStart();
      input.promptNotSent();
      await input.flush();
      await db
        .update(schema.cliInvocations)
        .set({ endedAt: new Date(), exitCode })
        .where(eq(schema.cliInvocations.id, run.id));
      expect(await f.peek()).toHaveLength(1);
      expect(await f.delivery()).toMatchObject({ state: 'prompt_pending', replayedAt: null });
    },
  );

  it('survives a crash after the handoff write but before invocation completion', async () => {
    const f = await fixture();
    const run = await f.insert(await f.peek());
    await db
      .update(schema.cliInvocations)
      .set({ startedAt: new Date() })
      .where(eq(schema.cliInvocations.id, run.id));
    const input = claimDelivery(db, run)!;
    await input.beforePromptStart();
    input.promptHandoff('stdin-written');
    await input.flush();
    await db
      .update(schema.cliInvocations)
      .set({ supersededAt: new Date() })
      .where(eq(schema.cliInvocations.id, run.id));
    expect(await f.peek()).toEqual([]);
    expect(await f.delivery()).toMatchObject({
      state: 'prompted',
      reason: null,
      promptedAt: expect.any(String),
      promptInvocationId: run.id,
    });
  });
});
