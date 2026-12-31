import { describe, expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { PlanPatchError } from '@haive/shared/plan';
import { eq } from 'drizzle-orm';
import { applyAgentPatch } from '../src/step-engine/steps/plan/_plan-prompt.js';
import { planChatStep } from '../src/step-engine/steps/plan/01-plan-chat.js';
import { chatPlanContext } from '../src/step-engine/steps/plan/_plan-chat-context.js';
import { createPlanChatSnapshot } from '../src/plan/chat-snapshot.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/plan/mirror.js', () => ({ writePlanMirror: vi.fn(async () => {}) }));
const id = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
async function fixture() {
  const fake = createFakeDb({
    repositories: schema.repositories,
    tasks: schema.tasks,
    taskSteps: schema.taskSteps,
    cliInvocations: schema.cliInvocations,
    planNodes: schema.planNodes,
    planNodeEdges: schema.planNodeEdges,
    planNodeMessages: schema.planNodeMessages,
    planMirrorState: schema.planMirrorState,
  });
  fake.insert(schema.repositories, { id: id(92), userId: id(91), name: 'repo' });
  fake.insert(schema.tasks, {
    id: id(90),
    userId: id(91),
    repositoryId: id(92),
    currentStepId: '01-plan-chat',
    currentRound: 0,
    status: 'running',
    orchestrationEpoch: 0,
    deadAt: null,
    metadata: { planNodeId: id(2) },
  });
  const base = {
    repositoryId: id(92),
    title: 'Title',
    body: 'Original body',
    kind: 'component',
    status: 'todo',
    version: 3,
    ordinal: 0,
    taskable: false,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const rows = [
    { id: id(1), parentId: null, path: `/${id(1)}/` },
    { id: id(2), parentId: id(1), path: `/${id(1)}/${id(2)}/` },
    { id: id(3), parentId: id(1), path: `/${id(1)}/${id(3)}/` },
    {
      id: id(4),
      parentId: id(3),
      path: `/${id(1)}/${id(3)}/${id(4)}/`,
      title: 'Off-focus node ' + 'long '.repeat(40),
    },
  ];
  for (const row of rows) fake.insert(schema.planNodes, { ...base, ...row });
  fake.insert(schema.planMirrorState, { repositoryId: id(92), revision: 1 });
  fake.insert(schema.planNodeMessages, {
    id: id(93),
    nodeId: id(2),
    taskId: id(90),
    role: 'user',
    body: 'Change the other branch',
    createdAt: new Date(0),
  });
  const db = fake.db as unknown as Database;
  const ctx = { db, taskId: id(90), userId: id(91), repoPath: '/unused', logger: { warn() {} } };
  const detected = await planChatStep.detect!(ctx as never);
  const node = async () =>
    (
      await db
        .select()
        .from(schema.planNodes)
        .where(eq(schema.planNodes.id, id(4)))
    )[0];
  const answer = async (op: Record<string, unknown>, useDb = db) => {
    const result = await planChatStep.apply({ ...ctx, db: useDb } as never, {
      detected,
      formValues: {},
      llmOutput: { reply: 'Proposed change', ops: [op] },
      llmInvocationId: null,
      iteration: 0,
      previousIterations: [],
    });
    const turns = await db.select().from(schema.planNodeMessages);
    return { result, last: turns.at(-1) };
  };
  return { db, detected, node, answer, ctx, fake };
}

describe('plan chat patches use the dispatch read', () => {
  async function replayFixture() {
    const { ctx, detected, fake } = await fixture();
    const warn = vi.spyOn(ctx.logger, 'warn');
    const taskStepId = id(95);
    const llmInvocationId = id(96);
    fake.insert(schema.taskSteps, {
      id: taskStepId,
      taskId: ctx.taskId,
      stepId: '01-plan-chat',
      round: 0,
      status: 'waiting_cli',
      rerunGeneration: 0,
      applyReceipt: null,
    });
    fake.insert(schema.cliInvocations, {
      id: llmInvocationId,
      taskId: ctx.taskId,
      taskStepId,
      cliProviderId: id(97),
      endedAt: new Date(),
      supersededAt: null,
      consumedAt: null,
    });
    const answer = () =>
      planChatStep.apply(
        {
          ...ctx,
          taskStepId,
          round: 0,
          epoch: 0,
          rerunGeneration: 0,
          throwIfCancelled() {},
        } as never,
        {
          detected,
          formValues: {},
          llmInvocationId,
          iteration: 0,
          previousIterations: [],
          llmOutput: {
            reply: 'Added a queue.',
            ops: [{ op: 'upsert', nodeRef: 'q', title: 'Queue', parentRef: id(1), ordinal: 1 }],
            taskProposal: {
              nodeRefs: ['q'],
              title: 'Build it',
              description: '',
              reason: '',
              role: 'implements',
            },
          },
        },
      );
    const queues = () => fake.rows(schema.planNodes).filter((n) => n.title === 'Queue');
    return { fake, answer, queues, db: ctx.db, warn, taskStepId };
  }

  it('keeps a refused turn refused after a crash before done', async () => {
    const { fake, answer, queues } = await replayFixture();
    fake.hooks.beforeInsert = (table) => {
      if (table === schema.planNodes) throw new PlanPatchError('conflict', 'Plan changed');
    };
    const refusal = await answer();
    expect(refusal).toMatchObject({
      applied: false,
      error: 'Plan changed',
      continueRequested: true,
    });
    fake.hooks.beforeInsert = null;
    expect(await answer()).toEqual(refusal);
    expect(queues()).toHaveLength(0);
    expect(fake.rows(schema.planNodeMessages).filter((m) => m.role === 'assistant')).toEqual([
      expect.objectContaining({
        body: expect.stringContaining('Plan changed'),
        patchJson: expect.objectContaining({ outcome: { applied: 0 } }),
      }),
    ]);
  });

  it('takes the repository task key before the step so delete cannot wait on the claim', async () => {
    const { fake, answer } = await replayFixture();
    const order: string[] = [];
    fake.hooks.beforeLock = (key) => {
      if (key === 'onboarding-upgrade:' + id(92)) order.push('key');
    };
    fake.hooks.beforeRead = (table) => {
      if (table === schema.taskSteps) order.push('step');
    };
    await answer();
    expect(order.slice(0, 2)).toEqual(['key', 'step']);
  });

  it('reports a rollback safely and logs the step and database code only once', async () => {
    const { fake, answer, queues, warn, taskStepId } = await replayFixture();
    fake.hooks.beforeInsert = (table) => {
      if (table === schema.planNodes)
        throw Object.assign(new Error('query with private value'), {
          params: ['private'],
          cause: Object.assign(new Error('private driver detail'), { code: '23503' }),
        });
    };
    const failure = await answer();
    expect(failure).toMatchObject({
      applied: false,
      error: 'Database operation failed',
      continueRequested: true,
    });
    fake.hooks.beforeInsert = null;
    expect(await answer()).toEqual(failure);
    expect(queues()).toHaveLength(0);
    expect(fake.rows(schema.planNodeMessages).at(-1)?.body).toContain('Database operation failed');
    expect(warn.mock.calls).toEqual([
      [{ taskStepId, cause: { name: 'Error', code: '23503' } }, expect.any(String)],
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
  });

  it('publishes no failure when the commit acknowledgement is lost', async () => {
    const { db, fake, answer, queues } = await replayFixture();
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) => {
      await transaction(fn);
      throw new Error('lost acknowledgement');
    });
    await expect(answer()).rejects.toThrow('lost acknowledgement');
    expect(queues()).toHaveLength(1);
    expect(fake.rows(schema.planNodeMessages)).toHaveLength(1);
    expect(await answer()).toMatchObject({ applied: true, created: 1 });
    expect(queues()).toHaveLength(1);
  });

  it('publishes no failure when the receipt cannot be re-read', async () => {
    const { fake, answer } = await replayFixture();
    fake.hooks.beforeInsert = (table) => {
      if (table !== schema.planNodes) return;
      fake.hooks.beforeRead = (read) => {
        if (read === schema.taskSteps) throw new Error('unreadable receipt');
      };
      throw new Error('patch failed');
    };
    await expect(answer()).rejects.toThrow(/unreadable receipt|patch failed/);
    expect(fake.rows(schema.planNodeMessages)).toHaveLength(1);
  });

  it('rolls back the new node when the patch receipt cannot be saved', async () => {
    const { fake, answer, queues } = await replayFixture();
    fake.hooks.beforeUpdate = (table) => {
      if (table === schema.taskSteps) throw new Error('lost receipt');
    };
    await expect(answer()).rejects.toThrow('lost receipt');
    expect(queues()).toHaveLength(0);
  });

  it('recovers a crash between the patch and the assistant reply', async () => {
    const { fake, answer, queues } = await replayFixture();
    fake.hooks.beforeInsert = (table) => {
      if (table === schema.planNodeMessages) throw new Error('lost reply');
    };
    await expect(answer()).rejects.toThrow('lost reply');
    fake.hooks.beforeInsert = null;
    expect(queues()).toHaveLength(1);
    const first = queues()[0]!.id;
    const replay = await answer();
    expect(queues()).toHaveLength(1);
    expect(replay).toMatchObject({ applied: true, created: 1, proposedTaskNodes: 1, error: null });
    expect(await answer()).toEqual(replay);
    expect(fake.rows(schema.planNodeMessages).filter((m) => m.role === 'assistant')).toEqual([
      expect.objectContaining({
        body: 'Added a queue.',
        cliProviderId: id(97),
        patchJson: expect.objectContaining({
          outcome: { applied: 1 },
          taskProposal: expect.objectContaining({ nodeRefs: [first] }),
        }),
      }),
    ]);
  });

  it('recovers the whole original from durable history after clearing all step output', async () => {
    const f = await fixture();
    const original = 'original '.repeat(2300);
    const recovered = await planChatStep.recoverLegacyFormValues!(
      f.detected,
      { message: original },
      f.ctx as never,
    );
    expect(recovered).not.toBeNull();
    // Reset discards detection, form and output; detect has only durable rows to read.
    const afterReset = await planChatStep.detect!(f.ctx as never);
    expect(afterReset.pendingQuestion).toBe(original);
    expect(afterReset.transcript.at(-1)).toMatchObject({ role: 'user', body: original });
    expect(planChatStep.form!(f.ctx as never, afterReset)?.fields[0]).toMatchObject({
      initialValue: original,
    });
    // A saved/job answer delivered twice must not duplicate the original.
    await planChatStep.recoverLegacyFormValues!(f.detected, { message: original }, f.ctx as never);
    const messages = await f.db.select().from(schema.planNodeMessages);
    expect(messages.filter((m) => m.body === original)).toHaveLength(1);
  });

  it('recovers a legacy detect-only original before accepting an edit', async () => {
    const f = await fixture();
    const original = 'legacy '.repeat(3000);
    const recovered = await planChatStep.recoverLegacyFormValues!(
      { ...f.detected, pendingQuestion: original, pendingFromLegacySubmission: true },
      {},
      f.ctx as never,
    );
    expect(recovered?.detected.pendingFromLegacySubmission).toBeUndefined();
    expect((await planChatStep.detect!(f.ctx as never)).pendingQuestion).toBe(original);
  });

  it('keeps an oversized replacement newer than its recovered original after a reset', async () => {
    const f = await fixture();
    const original = 'old '.repeat(5001);
    const replacement = 'new '.repeat(5001);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-14T00:00:00Z'));
      await planChatStep.recoverLegacyFormValues!(
        { ...f.detected, pendingQuestion: original, pendingFromLegacySubmission: true },
        { message: replacement },
        f.ctx as never,
      );
    } finally {
      vi.useRealTimers();
    }
    // Postgres stamps both rows with one transaction now() and ties have no
    // order; the fake ticks per insert, so pin the explicit stamps instead.
    const rows = await f.db.select().from(schema.planNodeMessages);
    const at = (body: string) => rows.find((r) => r.body === body)!.createdAt.getTime();
    const frozen = Date.parse('2026-11-14T00:00:00Z');
    expect([at(original), at(replacement)]).toEqual([frozen - 1, frozen]);
    const afterReset = await planChatStep.detect!(f.ctx as never);
    expect(afterReset.pendingQuestion).toBe(replacement);
    expect(afterReset.transcript.slice(-2).map((t) => t.body)).toEqual([original, replacement]);
  });

  it('rolls back the durable original if the recovery transaction cannot park', async () => {
    const f = await fixture();
    const original = 'rollback '.repeat(2300);
    await expect(
      f.db.transaction(async (tx) => {
        await planChatStep.recoverLegacyFormValues!(f.detected, { message: original }, {
          ...f.ctx,
          db: tx,
        } as never);
        throw new Error('park refused');
      }),
    ).rejects.toThrow('park refused');
    const messages = await f.db.select().from(schema.planNodeMessages);
    expect(messages.some((m) => m.body === original)).toBe(false);
  });

  it.each(['Edited replacement', ''])(
    'preserves a recovered submitted original in history when edited or ended: %s',
    async (message) => {
      const f = await fixture();
      const original = 'old '.repeat(5001);
      const recovered = (await planChatStep.recoverLegacyFormValues!(
        { ...f.detected, pendingQuestion: original, pendingFromLegacySubmission: true },
        { message },
        f.ctx as never,
      ))!;
      expect(recovered.formValues).toEqual({ message });
      const detected = recovered.detected;
      expect(planChatStep.llm!.skipIf!({ detected, formValues: {} })).toBe(true);
      await planChatStep.apply(f.ctx as never, {
        detected,
        formValues: { message },
        llmOutput: null,
        llmInvocationId: null,
        iteration: 0,
        previousIterations: [],
      });
      const messages = await f.db.select().from(schema.planNodeMessages);
      expect(messages.at(-2)).toMatchObject({ role: 'user', body: original });
      expect(messages.at(-1)).toMatchObject(
        message ? { role: 'user', body: message } : { role: 'assistant' },
      );
    },
  );
  it('allows an unversioned update to a node created earlier in the same chat patch', async () => {
    const f = await fixture();
    const result = await applyAgentPatch(
      f.db,
      {
        ops: [
          { op: 'upsert', nodeRef: 'new-child', parentRef: id(1), title: 'New child', ordinal: 0 },
          { op: 'upsert', nodeRef: 'new-child', body: 'Added in this patch', ordinal: 1 },
        ],
      },
      { repositoryId: id(92), sourceTaskId: id(90), requireAllUpdateVersions: true },
    );
    expect(result.dropped).toEqual([]);
    expect(result.created).toHaveLength(1);
    expect(result.updated).toEqual(result.created);
    const [created] = await f.db
      .select()
      .from(schema.planNodes)
      .where(eq(schema.planNodes.id, result.created[0]!));
    expect(created).toMatchObject({ body: 'Added in this patch', ordinal: 1 });
  });

  it('states the existing-node version rule and omits a zero-omission notice', async () => {
    const f = await fixture();
    const prompt = planChatStep.llm!.buildPrompt({ detected: f.detected, formValues: {} });
    expect(prompt).toContain('Nodes created earlier in this same patch');
    expect(prompt).not.toContain('0 whole node(s) omitted');
  });
  it.each(['Edited replacement', ''])(
    'collects a legacy edit or an explicit end without stranding the stored turn: %s',
    async (message) => {
      const f = await fixture();
      await f.db
        .update(schema.planNodeMessages)
        .set({ body: 'x'.repeat(20_001) })
        .where(eq(schema.planNodeMessages.id, id(93)));
      const detected = await planChatStep.detect!(f.ctx as never);
      const out = await planChatStep.apply(f.ctx as never, {
        detected,
        formValues: { message },
        llmOutput: null,
        llmInvocationId: null,
        iteration: 0,
        previousIterations: [],
      });
      expect(out.pass).toBe('collect');
      expect(out.continueRequested).toBe(Boolean(message));
      const next = await planChatStep.detect!(f.ctx as never);
      expect(next.pendingQuestion).toBe(message || null);
      if (message)
        expect(planChatStep.llm!.skipIf!({ detected: next, formValues: {} })).toBe(false);
    },
  );

  it('hydrates a pre-upgrade plan read while preserving the turn being answered', async () => {
    const f = await fixture();
    const old = { ...f.detected, planRead: undefined, planMarkdown: 'old unversioned whole plan' };
    await f.db
      .update(schema.planNodeMessages)
      .set({ body: 'A newer turn' })
      .where(eq(schema.planNodeMessages.id, id(93)));
    await planChatStep.llm!.prepare!({ ctx: f.ctx as never, detected: old, formValues: {} });
    expect(old.planRead).toBeDefined();
    expect(old.pendingQuestion).toBe('Change the other branch');
    expect(old.transcript.at(-1)?.body).toBe('Change the other branch');
    expect(old.planMarkdown).toBe('');
  });

  it('patches a node beyond the focus neighbourhood using the index version', async () => {
    const f = await fixture();
    const prompt = planChatStep.llm!.buildPrompt({ detected: f.detected, formValues: {} });
    expect(prompt).toContain('pretty-printed JSON');
    expect(prompt).toContain('Search for the node id');
    expect(prompt.split('## Bounded plan index')[0]).not.toContain(`node:${id(4)}`);
    expect(prompt).toContain(`node:${id(4)}`);
    const out = await f.answer({
      op: 'upsert',
      nodeRef: id(4),
      expectedVersion: 3,
      body: 'Changed',
    });
    expect(out.result.updated).toBe(1);
    expect(await f.node()).toMatchObject({ body: 'Changed', version: 4 });
  });
  it('patches an index-omitted node using the same read from the snapshot file', async () => {
    const f = await fixture();
    expect(chatPlanContext(f.detected.planRead!, id(2), 1800)).not.toContain(`node:${id(4)}`);
    const root = await mkdtemp(join(tmpdir(), 'plan-chat-apply-'));
    try {
      const snapshot = await createPlanChatSnapshot(root, {
        schemaVersion: 1,
        userId: id(91),
        taskId: id(90),
        repositoryId: id(92),
        invocationId: id(94),
        ...f.detected.planRead!,
      });
      const read = JSON.parse(await readFile(join(root, snapshot.subpath), 'utf8'));
      const target = read.nodes.find((n: { id: string }) => n.id === id(4));
      const out = await f.answer({
        op: 'upsert',
        nodeRef: target.id,
        expectedVersion: target.version,
        body: 'Snapshot change',
      });
      expect(out.result.updated).toBe(1);
      expect(await f.node()).toMatchObject({ body: 'Snapshot change', version: 4 });
      await snapshot.remove();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it.each([true, false])(
    'refuses a write that races between the applier read and UPDATE (chat=%s)',
    async (chat) => {
      const f = await fixture();
      let raced = false;
      const racing = new Proxy(f.db, {
        get(target, key, receiver) {
          if (key !== 'transaction') return Reflect.get(target, key, receiver);
          return (fn: (tx: unknown) => unknown) =>
            target.transaction(async (tx) =>
              fn(
                new Proxy(tx, {
                  get(inner, method, recv) {
                    if (method !== 'update') return Reflect.get(inner, method, recv);
                    return (table: typeof schema.planNodes) => ({
                      set: (values: Record<string, unknown>) => ({
                        where: (condition: ReturnType<typeof eq>) => {
                          const query = inner.update(table).set(values).where(condition);
                          const race = async () => {
                            if (!raced && table === schema.planNodes) {
                              raced = true;
                              await target
                                .update(schema.planNodes)
                                .set({ version: 4, body: 'Racing canvas edit' })
                                .where(eq(schema.planNodes.id, id(4)));
                            }
                          };
                          return {
                            then: async (
                              resolve: (v: unknown) => unknown,
                              reject: (e: unknown) => unknown,
                            ) => {
                              try {
                                await race();
                                return resolve(await query);
                              } catch (e) {
                                return reject(e);
                              }
                            },
                            returning: (fields: { id: typeof schema.planNodes.id }) => ({
                              then: async (
                                resolve: (v: unknown) => unknown,
                                reject: (e: unknown) => unknown,
                              ) => {
                                try {
                                  await race();
                                  return resolve(await query.returning(fields));
                                } catch (e) {
                                  return reject(e);
                                }
                              },
                            }),
                          };
                        },
                      }),
                    });
                  },
                }),
              ),
            );
        },
      });
      const op = { op: 'upsert', nodeRef: id(4), expectedVersion: 3, body: 'Raced agent change' };
      if (chat) {
        const out = await f.answer(op, racing);
        expect(out.result.updated).toBe(0);
        expect(out.last?.body).toMatch(/changed|modified/);
      } else {
        await expect(
          applyAgentPatch(racing, { ops: [op] }, { repositoryId: id(92), sourceTaskId: id(90) }),
        ).rejects.toMatchObject({ kind: 'conflict' });
      }
      expect(await f.node()).toMatchObject({ body: 'Racing canvas edit', version: 4 });
    },
  );

  it('reports a changed-after-read refusal without retrying at a newer version', async () => {
    const f = await fixture();
    await f.db
      .update(schema.planNodes)
      .set({ version: 4, body: 'Canvas edit' })
      .where(eq(schema.planNodes.id, id(4)));
    const out = await f.answer({
      op: 'upsert',
      nodeRef: id(4),
      expectedVersion: 3,
      body: 'Agent change',
    });
    expect(out.result.error).toMatch(/expected version 3, found 4/);
    expect(out.last?.body).toContain('expected version 3, found 4');
    expect(await f.node()).toMatchObject({ body: 'Canvas edit', version: 4 });
  });
  it.each([{ body: 'Unversioned' }, { ordinal: 2 }])(
    'reports an unversioned existing-node update as dropped: %s',
    async (fields) => {
      const f = await fixture();
      const out = await f.answer({ op: 'upsert', nodeRef: id(4), ...fields });
      expect(out.result.updated).toBe(0);
      expect(out.last?.body).toContain('without its expectedVersion');
      expect(await f.node()).toMatchObject({ body: 'Original body', version: 3 });
    },
  );
});
