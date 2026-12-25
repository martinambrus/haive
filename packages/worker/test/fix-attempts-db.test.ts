import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { createDatabase, schema, type Database } from '@haive/database';
import { logger } from '@haive/shared';
import type { StepContext } from '../src/step-engine/step-definition.js';
import {
  recordAttempt,
  observeAttempts,
  loadAttempts,
  attemptsRow,
  finalizeAttempts,
  withAttemptOwner,
  loadAttemptPreview,
  ATTEMPT_EVENT,
  SCORE_EVENT,
} from '../src/step-engine/steps/workflow/_fix-attempts.js';
import { recordFixLoopRequest } from '../src/step-engine/steps/workflow/_fix-loop.js';
import { phase2ImplementStep } from '../src/step-engine/steps/workflow/07-phase-2-implement.js';
import { ingestReviewRun } from '../src/step-engine/dag-executor.js';

vi.mock('../src/step-engine/task-claims.js', () => ({ refreshClaimActualFiles: async () => {} }));
vi.mock('../src/step-engine/steps/workflow/_fix-test-store.js', async (original) => ({
  ...(await original<typeof import('../src/step-engine/steps/workflow/_fix-test-store.js')>()),
  finishFixTestCapture: async () => {},
}));
const url = process.env.FIX_ATTEMPTS_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/fix_attempts_test'))
  throw new Error('Use a dedicated fix_attempts_test database');
// SQL identity, atomic append-once writes and Retry survival require real PostgreSQL.
describe.skipIf(!url)('fix attempt journal', () => {
  let db: Database;
  let userId: string;
  beforeAll(async () => {
    db = createDatabase(url!);
    const [u] = await db
      .insert(schema.users)
      .values({
        emailEncrypted: 'attempts@test.local',
        emailBlindIndex: randomBytes(16).toString('hex'),
        passwordHash: 'test',
        status: 'active',
      })
      .returning();
    userId = u!.id;
  });
  afterAll(async () => {
    if (!db) return;
    await db.delete(schema.tasks).where(eq(schema.tasks.userId, userId));
    await db.delete(schema.users).where(eq(schema.users.id, userId));
    await db.$client.end({ timeout: 5 });
  });
  const seed = async (round = 1) => {
    const [task] = await db
      .insert(schema.tasks)
      .values({
        userId,
        type: 'workflow',
        title: 'Attempt fixture',
        status: 'running',
        currentRound: round,
        orchestrationEpoch: 1,
      })
      .returning();
    const [step] = await db
      .insert(schema.taskSteps)
      .values({
        taskId: task!.id,
        stepId: '07-phase-2-implement',
        stepIndex: 7,
        title: 'Implement',
        round,
        status: 'running',
        output: { old: true },
      })
      .returning();
    return {
      task,
      step,
      ctx: {
        db,
        repoPath: '/fixture',
        workspacePath: '/fixture',
        sandboxWorkdir: '/fixture',
        cliProviderId: null,
        taskId: task!.id,
        taskStepId: step!.id,
        userId,
        round,
        epoch: 1,
        rerunGeneration: 0,
        logger: logger.child<string>({ test: 'fix-attempts' }),
        signal: new AbortController().signal,
        throwIfCancelled() {},
        emitProgress: async () => {},
      } satisfies StepContext,
    };
  };
  const claim = {
    fix_attempt: {
      rootCause: 'new: cache outlives its input',
      change: 'Invalidate the cache.',
      targets: [
        { kind: 'reviewer', id: 'peer-reviewer', path: 'src/a.ts' },
        { kind: 'check', id: '08b-test-management', path: 'src/a.ts' },
      ],
    },
  };
  it('records a fresh round-one claim after a second START and hides the earlier START', async () => {
    const { ctx } = await seed();
    const [first] = await db
      .insert(schema.taskEvents)
      .values({ taskId: ctx.taskId, eventType: 'task.running', createdAt: new Date('2026-01-01') })
      .returning();
    await recordAttempt(ctx, claim);
    const [second] = await db
      .insert(schema.taskEvents)
      .values({ taskId: ctx.taskId, eventType: 'task.running', createdAt: new Date('2026-01-02') })
      .returning();
    await recordAttempt(ctx, {
      fix_attempt: { ...claim.fix_attempt, change: 'Second START claim' },
    });
    const current = await loadAttempts(db, ctx.taskId);
    expect(current).toMatchObject([{ startEventId: second!.id, change: 'Second START claim' }]);
    expect(current).toHaveLength(1);
    expect(await loadAttemptPreview(db, ctx.taskId)).toHaveLength(1);
    await finalizeAttempts(db, ctx.taskId, 1);
    const events = await db
      .select()
      .from(schema.taskEvents)
      .where(
        and(
          eq(schema.taskEvents.taskId, ctx.taskId),
          eq(schema.taskEvents.eventType, ATTEMPT_EVENT),
        ),
      );
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.payload?.startEventId)).toContain(first!.id);
  });

  it.each(['/workspace/src/a.ts', '/fixture/src/a.ts'])(
    'matches a prefixed observed reviewer path %s to a relative claim',
    async (path) => {
      const { ctx } = await seed();
      await recordAttempt({ ...ctx, sandboxWorkdir: '/workspace' }, claim);
      await db.insert(schema.reviewFindings).values({
        taskId: ctx.taskId,
        taskStepId: ctx.taskStepId,
        stepId: '08c-code-review',
        round: 1,
        reviewerId: 'peer-reviewer',
        severity: 'high',
        issue: 'Still stale',
        path,
        fingerprint: randomBytes(32).toString('hex'),
      });
      expect((await loadAttemptPreview(db, ctx.taskId))[0]?.score?.targets[0]?.result).toBe(
        're_raised',
      );
    },
  );

  it('keeps an outer transaction usable after a failed observation statement', async () => {
    const { ctx } = await seed();
    await db.transaction(async (tx) => {
      expect(
        await observeAttempts(tx, ctx.taskId, (measurement) =>
          measurement.execute(sql`select 1/0`),
        ),
      ).toBeUndefined();
      await tx
        .insert(schema.taskEvents)
        .values({ taskId: ctx.taskId, eventType: 'test.after_observation' });
    });
    expect(
      await db.query.taskEvents.findFirst({
        where: and(
          eq(schema.taskEvents.taskId, ctx.taskId),
          eq(schema.taskEvents.eventType, 'test.after_observation'),
        ),
      }),
    ).toBeDefined();
  });

  it('propagates ownership probe failures through the 07 caller', async () => {
    const { ctx } = await seed();
    await recordFixLoopRequest(db, ctx.taskId, ctx.taskStepId, {
      round: 1,
      sourceStepId: '08b-test-management',
      diagnosis: 'fails',
    });
    const failure = new Error('ownership lock timed out');
    // Fail only the ownership row lock, leaving fix-round detection and measurement reads intact.
    const wrap = (tx: Database): Database =>
      new Proxy(tx, {
        get(target, prop) {
          if (prop === 'transaction')
            return (fn: (nested: Database) => unknown) =>
              target.transaction((nested) => fn(wrap(nested as unknown as Database)) as never);
          if (prop === 'select')
            return (...args: unknown[]) => {
              const query = Reflect.apply(target.select, target, args);
              const from = query.from.bind(query);
              query.from = (table: unknown) => {
                const builder = from(table);
                if (table !== schema.taskSteps) return builder;
                const where = builder.where.bind(builder);
                builder.where = (...conditions: unknown[]) => {
                  const filtered = where(...conditions);
                  filtered.for = async () => {
                    throw failure;
                  };
                  return filtered;
                };
                return builder;
              };
              return query;
            };
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    await expect(
      phase2ImplementStep.apply({ ...ctx, db: wrap(db) }, {
        detected: { gateFeedback: '' },
        llmOutput: claim,
      } as never),
    ).rejects.toBe(failure);
  });

  it('ignores a previous START finding at the same round, even when the row is reused', async () => {
    const { ctx } = await seed();
    await db
      .insert(schema.taskEvents)
      .values({ taskId: ctx.taskId, eventType: 'task.running', createdAt: new Date('2026-01-01') });
    await recordAttempt(ctx, claim);
    await db.insert(schema.reviewFindings).values({
      taskId: ctx.taskId,
      taskStepId: ctx.taskStepId,
      stepId: '08c-code-review',
      round: 1,
      reviewerId: 'peer-reviewer',
      severity: 'high',
      issue: 'Old START only',
      path: 'src/a.ts',
      fingerprint: randomBytes(32).toString('hex'),
      createdAt: new Date('2026-01-01'),
    });
    await db
      .insert(schema.taskEvents)
      .values({ taskId: ctx.taskId, eventType: 'task.running', createdAt: new Date('2026-01-02') });
    await recordAttempt(ctx, claim);
    const preview = (await loadAttemptPreview(db, ctx.taskId))[0]?.score;
    expect(preview?.targets[0]?.result).toBe('not_checked');
    expect(preview?.unpredicted).toEqual([]);
    await db.insert(schema.reviewFindings).values({
      taskId: ctx.taskId,
      taskStepId: ctx.taskStepId,
      stepId: '08c-code-review',
      round: 1,
      reviewerId: 'peer-reviewer',
      severity: 'high',
      issue: 'Current START finding',
      path: 'src/a.ts',
      fingerprint: randomBytes(32).toString('hex'),
      createdAt: new Date('2026-01-03'),
    });
    expect((await loadAttemptPreview(db, ctx.taskId))[0]?.score?.targets[0]?.result).toBe(
      're_raised',
    );
  });

  it('keeps cause allocation task-wide but resolves citations only within the current START', async () => {
    const { ctx } = await seed();
    await db
      .insert(schema.taskEvents)
      .values({ taskId: ctx.taskId, eventType: 'task.running', createdAt: new Date('2026-01-01') });
    await recordAttempt(ctx, claim);
    await db
      .insert(schema.taskEvents)
      .values({ taskId: ctx.taskId, eventType: 'task.running', createdAt: new Date('2026-01-02') });
    await recordAttempt(ctx, { fix_attempt: { ...claim.fix_attempt, rootCause: 'R1' } });
    expect(await loadAttempts(db, ctx.taskId)).toMatchObject([
      { state: 'stated', rootCause: 'R1', rootCauseId: null },
    ]);
    await recordAttempt({ ...ctx, round: 2 }, claim);
    await recordAttempt(
      { ...ctx, round: 3 },
      { fix_attempt: { ...claim.fix_attempt, rootCause: 'R2' } },
    );
    expect(
      (await loadAttempts(db, ctx.taskId)).filter((a) => a.round > 1).map((a) => a.rootCauseId),
    ).toEqual(['R2', 'R2']);
  });

  it('hides legacy unstamped attempts once a START exists', async () => {
    const { ctx } = await seed();
    await recordAttempt(ctx, claim);
    expect(await loadAttempts(db, ctx.taskId)).toHaveLength(1);
    await db.insert(schema.taskEvents).values({ taskId: ctx.taskId, eventType: 'task.running' });
    expect(await loadAttempts(db, ctx.taskId)).toEqual([]);
  });

  it('bounds loaded attempts while retaining their newest complete scores', async () => {
    const { ctx } = await seed();
    await recordAttempt(ctx, claim);
    await recordAttempt({ ...ctx, round: 2 }, claim);
    await finalizeAttempts(db, ctx.taskId, 2);
    const newest = await loadAttempts(db, ctx.taskId, { limit: 1 });
    expect(newest).toHaveLength(1);
    expect(newest[0]?.round).toBe(2);
    expect(newest[0]?.score).toBeDefined();
  });

  /** One claim-free attempt, then a done review whose peer raised `count` paths. */
  const attemptWithPeerFindings = async (count: number) => {
    const { ctx } = await seed();
    await recordAttempt(ctx, { fix_attempt: { ...claim.fix_attempt, targets: [] } });
    const [step] = await db
      .insert(schema.taskSteps)
      .values({
        taskId: ctx.taskId,
        stepId: '08c-code-review',
        stepIndex: 8,
        title: 'Review',
        round: 1,
        status: 'done',
        output: { reviewed: true, reviewIncomplete: false },
      })
      .returning();
    await db.insert(schema.taskStepAgentMinings).values({
      taskStepId: step!.id,
      agentId: 'peer-reviewer',
      agentTitle: 'Peer',
      status: 'done',
      output: {
        verdict: 'REQUEST_CHANGES',
        findings: Array.from({ length: count }, (_, i) => ({
          severity: 'high',
          path: `src/f${i}.ts`,
          issue: `defect ${i}`,
        })),
      },
    });
    return ctx;
  };
  const storedScore = async (taskId: string) => {
    const [event] = await db
      .select()
      .from(schema.taskEvents)
      .where(
        and(eq(schema.taskEvents.taskId, taskId), eq(schema.taskEvents.eventType, SCORE_EVENT)),
      );
    return event!.payload!.score as { unpredicted: unknown[]; unpredictedOmitted?: number };
  };

  it('stores only the unpredicted targets an entry shows and renders the full count', async () => {
    const ctx = await attemptWithPeerFindings(7);
    await finalizeAttempts(db, ctx.taskId, 1);
    const score = await storedScore(ctx.taskId);
    expect(score.unpredicted).toHaveLength(3);
    expect(score.unpredictedOmitted).toBe(4);
    expect(attemptsRow(await loadAttempts(db, ctx.taskId))!.body).toContain('+4 more');
  });

  it('stores a score within the limits its caller gives', async () => {
    const ctx = await attemptWithPeerFindings(2);
    await finalizeAttempts(db, ctx.taskId, 1, undefined, undefined, {
      scoreLimits: { targets: 1, idChars: 4, pathChars: 3 },
    });
    expect(await storedScore(ctx.taskId)).toMatchObject({
      unpredicted: [{ kind: 'reviewer', id: 'peer', path: 'src' }],
      unpredictedOmitted: 1,
    });
  });

  it('scores an attempt on a later round that brought no new attempt', async () => {
    const { ctx } = await seed(1);
    await recordAttempt(ctx, {
      fix_attempt: {
        ...claim.fix_attempt,
        targets: ['peer-reviewer', 'security-code-reviewer', 'chaos-creator'].map((id) => ({
          kind: 'reviewer',
          id,
          path: 'src/a.ts',
        })),
      },
    });
    const review = async (round: number, findings: unknown[]) => {
      const [step] = await db
        .insert(schema.taskSteps)
        .values({
          taskId: ctx.taskId,
          stepId: '08c-code-review',
          stepIndex: 8,
          title: 'Review',
          round,
          status: 'done',
          output: { reviewed: true, reviewIncomplete: false },
        })
        .returning();
      await db.insert(schema.taskStepAgentMinings).values([
        {
          taskStepId: step!.id,
          agentId: 'peer-reviewer',
          agentTitle: 'Peer',
          status: 'done',
          output: { verdict: 'REQUEST_CHANGES', findings },
        },
        {
          taskStepId: step!.id,
          agentId: 'security-code-reviewer',
          agentTitle: 'Security',
          status: 'done',
          output: { verdict: 'SECURE', findings: [] },
        },
      ]);
    };
    const raised = [{ severity: 'high', path: 'src/a.ts', issue: 'still stale', fix: 'reset' }];
    await review(2, raised);
    await db.update(schema.tasks).set({ currentRound: 2 }).where(eq(schema.tasks.id, ctx.taskId));
    const results = async () =>
      (await loadAttemptPreview(db, ctx.taskId))[0]!.score!.targets.map((t) => t.result);
    expect(await results()).toEqual(['re_raised', 'not_re_raised', 'not_checked']);
    // The next attempt starts round 3, so what round 3 reviews is not about the first one.
    await recordAttempt({ ...ctx, round: 3 }, claim);
    await finalizeAttempts(db, ctx.taskId, 3);
    expect(await results()).toEqual(['re_raised', 'not_re_raised', 'not_checked']);
  });

  it('does not score an attempt on the round of the next one', async () => {
    const { ctx } = await seed(1);
    await recordAttempt(ctx, claim);
    await recordAttempt({ ...ctx, round: 2 }, claim);
    await db.insert(schema.taskSteps).values({
      taskId: ctx.taskId,
      stepId: '08b-test-management',
      stepIndex: 8,
      title: 'Tests',
      round: 2,
      status: 'done',
      output: { testsPassed: true },
    });
    await finalizeAttempts(db, ctx.taskId, 2);
    const scored = await loadAttempts(db, ctx.taskId);
    expect(scored.map((a) => a.score!.targets[1]!.result)).toEqual([
      'not_checked',
      'not_re_raised',
    ]);
  });

  it('records 07 replies, including absent/malformed blocks, without failing apply', async () => {
    for (const raw of [null, { summary: 'ok', fix_attempt: { targets: 'bad' } }]) {
      const { ctx } = await seed();
      await recordFixLoopRequest(db, ctx.taskId, ctx.taskStepId, {
        round: 1,
        sourceStepId: '08b-test-management',
        diagnosis: 'fails',
      });
      await expect(
        phase2ImplementStep.apply(ctx, { detected: { gateFeedback: '' }, llmOutput: raw } as never),
      ).resolves.toBeDefined();
      expect(await loadAttempts(db, ctx.taskId)).toMatchObject([{ state: 'unstated', round: 1 }]);
    }
  });
  it('recovers the attempt trailer from the raw invocation when 07 receives only parsed main output', async () => {
    const { ctx } = await seed();
    await recordFixLoopRequest(db, ctx.taskId, ctx.taskStepId, {
      round: 1,
      sourceStepId: '08b-test-management',
      diagnosis: 'fails',
    });
    const main = { summary: 'Repaired the cache.', filesTouched: [] };
    const [invocation] = await db
      .insert(schema.cliInvocations)
      .values({
        taskId: ctx.taskId,
        taskStepId: ctx.taskStepId,
        mode: 'cli',
        prompt: 'fixture',
        parsedOutput: main,
        rawOutput:
          JSON.stringify(main) +
          '\n<fix_attempt>' +
          JSON.stringify(claim.fix_attempt) +
          '</fix_attempt>',
      })
      .returning();
    await phase2ImplementStep.apply(ctx, {
      detected: { gateFeedback: '' },
      llmOutput: main,
      llmInvocationId: invocation!.id,
    } as never);
    expect(await loadAttempts(db, ctx.taskId)).toMatchObject([
      { state: 'stated', rootCauseId: 'R1', change: claim.fix_attempt.change },
    ]);
  });
  it('keeps one event after Retry clears output and replay cannot replace the claim or score', async () => {
    const { ctx, step } = await seed();
    await recordAttempt(ctx, claim);
    await db
      .update(schema.taskSteps)
      .set({ output: null, rerunGeneration: 1 })
      .where(eq(schema.taskSteps.id, step!.id));
    await recordAttempt(
      { ...ctx, rerunGeneration: 1 },
      { fix_attempt: { ...claim.fix_attempt, change: 'different' } },
    );
    await db.insert(schema.reviewFindings).values({
      taskId: ctx.taskId,
      taskStepId: ctx.taskStepId,
      stepId: '08c-code-review',
      round: 1,
      reviewerId: 'peer-reviewer',
      severity: 'high',
      issue: 'A new wording of the original defect',
      path: ' SRC/A.TS ',
      fingerprint: randomBytes(32).toString('hex'),
    });
    await recordFixLoopRequest(db, ctx.taskId, ctx.taskStepId, {
      round: 2,
      sourceStepId: '08b-test-management',
      diagnosis: 're-raised',
    });
    const first = await loadAttempts(db, ctx.taskId);
    expect(first).toMatchObject([
      {
        change: claim.fix_attempt.change,
        rootCauseId: 'R1',
        score: { targets: [{ result: 're_raised' }, { result: 're_raised' }] },
      },
    ]);
    await db.delete(schema.reviewFindings).where(eq(schema.reviewFindings.taskId, ctx.taskId));
    await finalizeAttempts(db, ctx.taskId, 1);
    expect(await loadAttempts(db, ctx.taskId)).toEqual(first);
    const detected = {
      round: 2,
      fixContext: 'a downstream diagnosis',
      spec: '',
      taskBrief: 'Repair the cache',
      browserTesting: false,
    };
    await phase2ImplementStep.llm!.prepare!({
      ctx: { ...ctx, round: 2, rerunGeneration: 1 },
      detected,
    } as never);
    const prompt = phase2ImplementStep.llm!.buildPrompt({ detected, formValues: {} } as never);
    expect(prompt).toContain('Attempts so far');
    expect(prompt).toContain('Invalidate the cache.');
    expect(prompt).toContain('re_raised');

    const events = await db
      .select()
      .from(schema.taskEvents)
      .where(
        and(
          eq(schema.taskEvents.taskId, ctx.taskId),
          eq(schema.taskEvents.eventType, ATTEMPT_EVENT),
        ),
      );
    expect(events).toHaveLength(1);
    expect(
      await db
        .select()
        .from(schema.taskEvents)
        .where(
          and(
            eq(schema.taskEvents.taskId, ctx.taskId),
            eq(schema.taskEvents.eventType, SCORE_EVENT),
          ),
        ),
    ).toHaveLength(1);
  });
  it('does not infer absence when a parsed seat reports a finding missing from the journal', async () => {
    const { ctx } = await seed();
    await recordAttempt(ctx, claim);
    const [review] = await db
      .insert(schema.taskSteps)
      .values({
        taskId: ctx.taskId,
        stepId: '08c-code-review',
        stepIndex: 9,
        title: 'Review',
        round: 1,
        status: 'done',
        output: { reviewed: true, reviewIncomplete: false },
      })
      .returning();
    await db.insert(schema.taskStepAgentMinings).values({
      taskStepId: review!.id,
      agentId: 'peer-reviewer',
      status: 'done',
      output: {
        verdict: 'REQUEST_CHANGES',
        findings: [{ severity: 'high', path: '/fixture/src/a.ts', issue: 'Still stale' }],
      },
    });
    expect((await loadAttemptPreview(db, ctx.taskId))[0]?.score?.targets[0]?.result).toBe(
      're_raised',
    );
  });

  it('retains a validator finding even when its findings insert was lost', async () => {
    const { ctx } = await seed();
    await recordAttempt(ctx, {
      fix_attempt: {
        ...claim.fix_attempt,
        targets: [{ kind: 'reviewer', id: 'validator', path: 'src/a.ts' }],
      },
    });
    await db.insert(schema.taskSteps).values({
      taskId: ctx.taskId,
      stepId: '07b-phase-4-validate',
      stepIndex: 8,
      title: 'Validate',
      round: 1,
      status: 'done',
      output: {
        source: 'validator',
        verdict: 'ISSUES_FOUND',
        issues: [{ file: '/fixture/src/a.ts:10', description: 'Still stale', severity: 'high' }],
      },
    });
    expect((await loadAttemptPreview(db, ctx.taskId))[0]?.score?.targets[0]?.result).toBe(
      're_raised',
    );
  });

  it('does not count a done ran:true check from an earlier round as current evidence', async () => {
    const { ctx } = await seed();
    await recordAttempt(ctx, {
      fix_attempt: {
        ...claim.fix_attempt,
        targets: [{ kind: 'check', id: '08-phase-5-verify', path: '' }],
      },
    });
    await db.insert(schema.taskSteps).values({
      taskId: ctx.taskId,
      stepId: '08-phase-5-verify',
      stepIndex: 8,
      title: 'Verify',
      round: 0,
      status: 'done',
      output: { test: { ran: true, passed: true } },
    });
    expect((await loadAttemptPreview(db, ctx.taskId))[0]?.score?.targets[0]?.result).toBe(
      'not_checked',
    );
  });

  it('proves absence only for a completed seat and check, with skipped seats unknown', async () => {
    const { ctx } = await seed();
    await recordAttempt(ctx, {
      fix_attempt: {
        ...claim.fix_attempt,
        targets: [
          ...claim.fix_attempt.targets,
          { kind: 'reviewer', id: 'security-code-reviewer', path: 'a.ts' },
        ],
      },
    });
    const [review] = await db
      .insert(schema.taskSteps)
      .values({
        taskId: ctx.taskId,
        stepId: '08c-code-review',
        stepIndex: 9,
        title: 'Review',
        round: 1,
        status: 'done',
        output: {
          reviewed: true,
          reviewIncomplete: false,
          peer: { verdict: 'APPROVE', findings: [] },
          security: { verdict: 'SECURE', findings: [] },
        },
      })
      .returning();
    await db.insert(schema.taskStepAgentMinings).values({
      taskStepId: review!.id,
      agentId: 'peer-reviewer',
      status: 'done',
      output: { verdict: 'APPROVE', findings: [] },
    });
    await db.insert(schema.taskSteps).values({
      taskId: ctx.taskId,
      stepId: '08b-test-management',
      stepIndex: 8,
      title: 'Tests',
      round: 1,
      status: 'done',
      output: { testsPassed: true },
    });
    const preview = await loadAttemptPreview(db, ctx.taskId);
    expect(preview[0]!.score!.targets.map((t) => t.result)).toEqual([
      'not_re_raised',
      'not_re_raised',
      'not_checked',
    ]);
    expect((await loadAttempts(db, ctx.taskId))[0]!.score).toBeUndefined();
    await withAttemptOwner(ctx, (tx) => finalizeAttempts(tx, ctx.taskId, 1));
    expect((await loadAttempts(db, ctx.taskId))[0]!.score).toEqual(preview[0]!.score);
  });
  it('does not count a done but unreadable reviewer report as completed, while retaining a valid sibling', async () => {
    const { ctx } = await seed();
    await recordAttempt(ctx, {
      fix_attempt: {
        ...claim.fix_attempt,
        targets: [
          { kind: 'reviewer', id: 'peer-reviewer', path: 'a.ts' },
          { kind: 'reviewer', id: 'security-code-reviewer', path: 'a.ts' },
        ],
      },
    });
    const [review] = await db
      .insert(schema.taskSteps)
      .values({
        taskId: ctx.taskId,
        stepId: '08c-code-review',
        stepIndex: 9,
        title: 'Review',
        round: 1,
        status: 'done',
        output: { reviewed: true, reviewIncomplete: true },
      })
      .returning();
    await db.insert(schema.taskStepAgentMinings).values([
      {
        taskStepId: review!.id,
        agentId: 'peer-reviewer',
        status: 'done',
        output: { verdict: 'APPROVE', findings: [], positives: 42 },
      },
      {
        taskStepId: review!.id,
        agentId: 'security-code-reviewer',
        status: 'done',
        output: { verdict: 'SECURE', findings: [] },
      },
    ]);
    expect(
      (await loadAttemptPreview(db, ctx.taskId))[0]!.score!.targets.map((t) => t.result),
    ).toEqual(['not_checked', 'not_re_raised']);
  });
  const auditRound = async (taskId: string, rawOutput: string) => {
    const [audit] = await db
      .insert(schema.taskSteps)
      .values({
        taskId,
        stepId: '08c2-code-audit',
        stepIndex: 9,
        title: 'Audit',
        round: 1,
        status: 'done',
        output: {},
      })
      .returning();
    await db.insert(schema.cliInvocations).values({
      taskId,
      taskStepId: audit!.id,
      mode: 'cli',
      prompt: 'fixture',
      rawOutput,
      endedAt: new Date(),
    });
  };
  const auditClaim = {
    fix_attempt: {
      ...claim.fix_attempt,
      targets: [{ kind: 'reviewer', id: 'code-auditor', path: 'src/a.ts' }],
    },
  };
  it('reads the audit report the audit itself selects, not a quoted JSON object before it', async () => {
    const { ctx } = await seed();
    await recordAttempt(ctx, auditClaim);
    await auditRound(
      ctx.taskId,
      'Quoted fixture:\n```json\n{"findings":[]}\n```\nReport:\n```json\n' +
        JSON.stringify({ findings: [{ severity: 'medium', path: 'src/a.ts', issue: 'x' }] }) +
        '\n```',
    );
    expect(
      (await loadAttemptPreview(db, ctx.taskId))[0]!.score!.targets.map((t) => t.result),
    ).toEqual(['re_raised']);
  });
  it('counts a valid empty audit report after quoted non-report JSON as a completed check', async () => {
    const { ctx } = await seed();
    await recordAttempt(ctx, auditClaim);
    await auditRound(
      ctx.taskId,
      'package.json:\n```json\n{"name":"fixture"}\n```\nReport:\n```json\n{"findings":[]}\n```',
    );
    expect(
      (await loadAttemptPreview(db, ctx.taskId))[0]!.score!.targets.map((t) => t.result),
    ).toEqual(['not_re_raised']);
  });
  it('finalizes the requested DAG issue even when newer attempts fill the read limit', async () => {
    const { ctx } = await seed();
    const slow = 'c0d0e000-0000-4000-8000-0000000000aa';
    const busy = 'c0d0e000-0000-4000-8000-0000000000bb';
    await recordAttempt(ctx, claim, { issueId: slow, iteration: 1 });
    for (let i = 1; i <= 3; i++) await recordAttempt(ctx, claim, { issueId: busy, iteration: i });
    await withAttemptOwner(ctx, (tx) =>
      finalizeAttempts(
        tx,
        ctx.taskId,
        1,
        undefined,
        {
          issueId: slow,
          iteration: 1,
          observations: { raised: [], completed: [], returningChecks: [] },
        },
        { readLimit: 2 },
      ),
    );
    const scored = await loadAttempts(db, ctx.taskId, { preferredIssueId: slow, limit: 1 });
    expect(scored[0]).toMatchObject({ issueId: slow, iteration: 1 });
    expect(scored[0]!.score).toBeDefined();
  });
  it('refuses writes by an overtaken generation, epoch or stopped owner', async () => {
    const { ctx } = await seed();
    await expect(recordAttempt({ ...ctx, rerunGeneration: 99 }, claim)).rejects.toThrow('reset');
    await expect(recordAttempt({ ...ctx, epoch: 99 }, claim)).rejects.toThrow('reset');
    await db.update(schema.tasks).set({ status: 'failed' }).where(eq(schema.tasks.id, ctx.taskId));
    await expect(recordAttempt(ctx, claim)).rejects.toThrow('reset');
    expect(await loadAttempts(db, ctx.taskId)).toEqual([]);
  });
  it('only a fenced workflow tail can finalize through a skipped last row', async () => {
    const { ctx } = await seed();
    await recordAttempt(ctx, claim);
    await db
      .update(schema.taskSteps)
      .set({ status: 'skipped' })
      .where(eq(schema.taskSteps.id, ctx.taskStepId));
    await expect(
      recordAttempt(ctx, claim, { issueId: randomUUID(), iteration: 1 }),
    ).rejects.toThrow('reset');
    await withAttemptOwner(ctx, (tx) => finalizeAttempts(tx, ctx.taskId, 2), true);
    expect((await loadAttempts(db, ctx.taskId))[0]!.score!.targets.map((t) => t.result)).toEqual([
      'not_checked',
      'not_checked',
    ]);
  });
  it('allocates causes per task across DAG and 07, and does not link an unknown citation', async () => {
    const { ctx } = await seed();
    const issueId = 'c0d0e000-0000-4000-8000-000000000001';
    await recordAttempt(ctx, claim, { issueId, iteration: 1 });
    await recordAttempt(ctx, { fix_attempt: { ...claim.fix_attempt, rootCause: 'R1' } });
    await recordAttempt(
      ctx,
      { fix_attempt: { ...claim.fix_attempt, rootCause: 'R99' } },
      { issueId, iteration: 2 },
    );
    await recordAttempt(ctx, claim, { issueId, iteration: 3 });
    expect((await loadAttempts(db, ctx.taskId)).map((a) => a.rootCauseId).sort()).toEqual(
      [null, 'R1', 'R1', 'R2'].sort(),
    );
  });
  it('scores the real DAG reviewer boundary with the issue/pass identity and reworded path', async () => {
    const { ctx, step } = await seed(0);
    await db
      .update(schema.taskSteps)
      .set({ stepId: '06c-dag-execute' })
      .where(eq(schema.taskSteps.id, step!.id));
    const [plan] = await db
      .insert(schema.taskDagPlans)
      .values({ taskId: ctx.taskId, taskStepId: step!.id, mode: 'dag' })
      .returning();
    const [level] = await db
      .insert(schema.taskDagLevels)
      .values({ dagPlanId: plan!.id, level: 0 })
      .returning();
    const [issue] = await db
      .insert(schema.taskDagIssues)
      .values({
        taskId: ctx.taskId,
        dagPlanId: plan!.id,
        issueKey: 'I1',
        title: 'Cache',
        level: 0,
        innerIteration: 1,
      })
      .returning();
    await recordAttempt(
      ctx,
      {
        fix_attempt: {
          ...claim.fix_attempt,
          targets: [{ kind: 'reviewer', id: 'dag-reviewer', path: 'a.ts' }],
        },
      },
      { issueId: issue!.id, iteration: 1 },
    );
    const [run] = await db
      .insert(schema.dagAgentRuns)
      .values({
        taskId: ctx.taskId,
        dagIssueId: issue!.id,
        role: 'reviewer',
        iteration: 1,
        status: 'running',
      })
      .returning();
    const ra = {
      db,
      taskId: ctx.taskId,
      current: step!,
      params: { taskId: ctx.taskId, userId, epoch: 1 },
      stepDef: { metadata: { id: '06c-dag-execute' } },
      level: level!,
      specView: { text: 'SPEC', spec: 'SPEC', condensed: false },
    } as never;
    await ingestReviewRun(ra, issue!, run!, {
      id: randomUUID(),
      parsedOutput: {
        verdict: 'approve',
        criteria_results: [],
        issues: [
          {
            severity: 'low',
            file: ' /FIXTURE/A.TS ',
            description: 'the cache is still stale, in new words',
          },
        ],
      },
      rawOutput: null,
      errorMessage: null,
      startedAt: new Date(),
      exitCode: 0,
    } as never);
    expect((await loadAttempts(db, ctx.taskId))[0]).toMatchObject({
      issueId: issue!.id,
      iteration: 1,
      score: { targets: [{ result: 're_raised' }] },
    });
  });
});
