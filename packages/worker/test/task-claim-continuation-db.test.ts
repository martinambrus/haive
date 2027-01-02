import { pollClaimPark } from '../src/queues/task-claim-park.js';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { createDatabase, schema, type Database } from '@haive/database';
import { CONFIG_KEYS, configService, logger } from '@haive/shared';
import { recordTaskClaimRelease, taskClaimsLockKey } from '@haive/shared/task-claims';
import { selectClaimBatch } from '../src/step-engine/dag-claim-batches.js';
import { pollLockBarrier } from './support/benchmark-lock-barrier.js';
import {
  advanceClaimContinuation,
  MAX_CLAIM_REVISIT_RETRIES,
} from '../src/step-engine/task-claim-continuation.js';
import { StepSupersededError } from '../src/step-engine/step-ownership.js';
import { hasCliWork, bootRecoveryAction, recoverParkedStep } from '../src/queues/task-queue.js';
import { dagExecuteStep } from '../src/step-engine/steps/workflow/06c-dag-execute.js';
import type { StepContext } from '../src/step-engine/step-definition.js';
import type { AdvanceStepParams } from '../src/step-engine/step-runner.js';
import { blockUnavailableDependencies } from '../src/step-engine/dag-executor.js';
import { gitTemplate } from './support/git-template.js';
import * as dispatcher from '../src/orchestrator/dispatcher.js';
import { revParse } from '../src/step-engine/git-merge.js';
import * as mergeCore from '../src/step-engine/git-merge.js';
import * as gitEnvironment from '../src/secrets/user-git-identity.js';
import { recordMergeGuidance } from '../src/step-engine/merge-resolver.js';

const exec = promisify(execFile);
const gitIdentity = {
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@haive.local',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@haive.local',
};
const git = async (dir: string, args: string[]) =>
  (await exec('git', args, { cwd: dir, env: { ...process.env, ...gitIdentity } })).stdout.trim();
const repositoryTemplate = gitTemplate(async (dir) => {
  await git(dir, ['init', '-b', 'main']);
  await git(dir, ['config', 'gc.auto', '0']);
  await git(dir, ['config', 'maintenance.auto', 'false']);
  await writeFile(path.join(dir, 'shared.txt'), 'base\n');
  await git(dir, ['add', '.']);
  await git(dir, ['commit', '-m', 'base']);
  await git(dir, ['branch', 'waiter']);
  await writeFile(path.join(dir, 'shared.txt'), 'holder\n');
  await git(dir, ['commit', '-am', 'holder landing']);
  return await git(dir, ['rev-parse', 'HEAD']);
});

const url = process.env.TASK_CLAIM_CONTINUATION_TEST_URL;
if (url && new URL(url).pathname !== '/task_claim_continuation_test')
  throw new Error('Use a dedicated task_claim_continuation_test database');
const PIN = 'a'.repeat(40),
  LANDING = 'b'.repeat(40);
describe.skipIf(!url)('claim continuation (real PostgreSQL; no provider)', () => {
  let db: Database;
  const owner = randomUUID(),
    foreign = randomUUID(),
    provider = randomUUID();
  let ctx: StepContext, params: AdvanceStepParams;
  let repo: string, planner: string, park: string, plan: string, generation: string;
  let holders: { taskId: string; claimedAt: string }[];
  let enabled = true,
    configFailed = false,
    incorporated = false,
    reachable = true;
  const units = [
    { kind: 'dag_issue' as const, key: 'A', description: 'First', estimatedFiles: ['a.ts'] },
    { kind: 'dag_issue' as const, key: 'B', description: 'Second', estimatedFiles: ['b.ts'] },
  ];
  const merge = vi.fn(async () => {
    incorporated = true;
    return { status: 'merged' as const };
  });
  const prepare = vi.fn(async (prompt: string) => ({
    providerId: provider,
    prompt,
    effort: null,
    assignedAgentIds: [],
    spec: { prompt },
  }));
  const enqueue = vi.fn(async () => {});
  const seams = () => ({
    pinBase: async () => PIN,
    contains: async (old: string) => (old === PIN ? incorporated : reachable),
    resolveMerge: merge,
    prepareRevisit: prepare,
  });
  const advance = (extra = {}) =>
    advanceClaimContinuation(ctx, park, units, params, { ...seams(), ...extra });
  beforeAll(async () => {
    db = createDatabase(url!);
    await db.insert(schema.users).values(
      [owner, foreign].map((id) => ({
        id,
        emailEncrypted: 'fixture',
        emailBlindIndex: id,
        passwordHash: 'fixture',
      })),
    );
    await db
      .insert(schema.cliProviders)
      .values({ id: provider, userId: owner, name: 'codex', label: 'fixture' });
    vi.spyOn(configService, 'getBoolean').mockImplementation(async () => {
      if (configFailed) throw new Error('config unavailable');
      return enabled;
    });
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    if (!db) return;
    await db.execute(
      sql`delete from task_claim_releases where holder_task_id in (select id from tasks where user_id in (${owner}::uuid, ${foreign}::uuid))`,
    );
    await db.delete(schema.users).where(eq(schema.users.id, foreign));
    await db.delete(schema.users).where(eq(schema.users.id, owner));
    await db.$client.end({ timeout: 5 });
  });
  beforeEach(async () => {
    enabled = true;
    configFailed = false;
    incorporated = false;
    reachable = true;
    merge.mockClear();
    prepare.mockClear();
    enqueue.mockClear();
    merge.mockImplementation(async () => {
      incorporated = true;
      return { status: 'merged' };
    });
    repo = randomUUID();
    planner = randomUUID();
    plan = randomUUID();
    generation = randomUUID();
    park = randomUUID();
    const taskId = randomUUID(),
      stepId = randomUUID();
    await db
      .insert(schema.repositories)
      .values({ id: repo, userId: owner, name: 'fixture', source: 'blank' });
    await db.insert(schema.tasks).values({
      id: taskId,
      userId: owner,
      repositoryId: repo,
      type: 'workflow',
      title: 'waiter',
      status: 'running',
      currentStepId: '06c-dag-execute',
      currentRound: 0,
      worktreeBranch: 'waiter',
      worktreePath: '/fixture/.haive/worktrees/waiter',
    });
    await db.insert(schema.taskSteps).values([
      {
        id: planner,
        taskId,
        stepId: '06b-sprint-planning',
        stepIndex: 6.2,
        title: 'planner',
        status: 'done',
        output: {
          mode: 'dag',
          claimAdmission: {
            version: 1,
            planningGeneration: generation,
            sourceGeneration: 0,
            state: 'verified',
            claimWritten: true,
            units: units.map((u) => ({
              kind: u.kind,
              key: u.key,
              files: u.estimatedFiles,
              incomplete: false,
            })),
          },
        },
      },
      {
        id: stepId,
        taskId,
        stepId: '06c-dag-execute',
        stepIndex: 6.5,
        title: 'execution',
        status: 'running',
        claimWaitId: park,
        waitingStartedAt: sql`'2026-12-20 12:00:00.123456'::timestamp`,
      },
      {
        taskId,
        stepId: '01-worktree-setup',
        stepIndex: 1,
        title: 'setup',
        status: 'done',
        output: { baseBranch: 'main' },
      },
    ]);
    await db
      .insert(schema.taskDagPlans)
      .values({ id: plan, taskId, taskStepId: planner, mode: 'dag', replannerInvocations: 1 });
    await db.insert(schema.taskDagIssues).values(
      [...units, { ...units[0]!, key: 'C' }].map((u) => ({
        dagPlanId: plan,
        taskId,
        issueKey: u.key,
        title: u.key,
        description: u.description,
        level: u.key === 'C' ? 1 : 0,
        estimatedFiles: u.estimatedFiles,
        dependsOn: u.key === 'C' ? ['A'] : [],
      })),
    );
    await db.insert(schema.taskClaimParks).values({
      id: park,
      waiterTaskId: taskId,
      taskStepId: stepId,
      planningGeneration: generation,
      waitStartedAt: '2026-12-20 12:00:00.123456',
    });
    holders = [];
    const waiterTaskId = taskId;
    for (let i = 0; i < 2; i++) {
      const taskId = randomUUID(),
        claimedAt = `2026-12-20 11:00:00.00000${i + 1}`;
      holders.push({ taskId, claimedAt });
      await db.insert(schema.tasks).values({
        id: taskId,
        userId: foreign,
        repositoryId: repo,
        type: 'workflow',
        title: 'FOREIGN_TITLE_CANARY',
        description: 'FOREIGN_SUMMARY_CANARY',
        status: 'completed',
        changedPaths: ['peer.ts'],
      });
      await db.insert(schema.taskSteps).values({
        taskId,
        stepId: '10-gate-3-commit',
        stepIndex: 10,
        title: 'commit',
        status: 'done',
        summary: 'FOREIGN_SUMMARY_CANARY',
        output: { message: 'FOREIGN_MESSAGE_CANARY' },
      });
      await db.insert(schema.taskClaimDependencies).values(
        units.map((u) => ({
          waiterTaskId,
          planningGeneration: generation,
          unitKind: u.kind,
          unitKey: u.key,
          repositoryId: repo,
          holderTaskId: taskId,
          holderClaimedAt: claimedAt,
          overlapFiles: ['a.ts'],
        })),
      );
    }
    ctx = {
      db,
      taskId,
      taskStepId: stepId,
      userId: owner,
      repoPath: '/fixture',
      workspacePath: '/fixture/.haive/worktrees/waiter',
      sandboxWorkdir: '/workspace',
      cliProviderId: provider,
      round: 0,
      epoch: 0,
      rerunGeneration: 0,
      logger: logger as unknown as StepContext['logger'],
      signal: new AbortController().signal,
      throwIfCancelled() {},
      emitProgress: async () => {},
    };
    params = {
      ...ctx,
      stepDef: dagExecuteStep,
      providers: [],
      deps: { enqueueCliInvocation: enqueue },
    };
  });
  async function release(index: number, outcome: 'landed' | 'ended_without_landing' = 'landed') {
    const h = holders[index]!;
    await db.insert(schema.taskClaimReleases).values({
      repositoryId: repo,
      holderTaskId: h.taskId,
      claimedAt: h.claimedAt,
      outcome,
      landedCommit: outcome === 'landed' ? LANDING : null,
      landedBase: outcome === 'landed' ? 'main' : null,
    });
  }
  async function finish(
    decisions: unknown = units.map((u) => ({ unitKey: u.key, action: 'keep' })),
  ) {
    const p = await db.query.taskClaimParks.findFirst({
      where: eq(schema.taskClaimParks.id, park),
    });
    const id = (p!.resumeState as any).revisit.invocationId;
    await db
      .update(schema.cliInvocations)
      .set({
        endedAt: new Date(),
        startedAt: new Date(),
        exitCode: 0,
        rawOutput: JSON.stringify({ decisions }),
      })
      .where(eq(schema.cliInvocations.id, id));
    return id;
  }
  const journal = async () =>
    (await db.query.taskClaimParks.findFirst({ where: eq(schema.taskClaimParks.id, park) }))!
      .resumeState as any;
  it.each([
    [0, 1],
    [1, 0],
  ])('waits for all holder tenures, in order %j', async (first, second) => {
    await release(first);
    expect((await advance()).status).toBe('waiting_releases');
    expect(merge).not.toHaveBeenCalled();
    await release(second);
    expect((await advance()).status).toBe('waiting_cli');
    expect(merge).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledTimes(1);
    const prompt = prepare.mock.calls[0]![0];
    for (const canary of [
      'FOREIGN_TITLE_CANARY',
      'FOREIGN_SUMMARY_CANARY',
      'FOREIGN_MESSAGE_CANARY',
      ...holders.map((h) => h.taskId),
    ])
      expect(prompt).not.toContain(canary);
    await finish();
    expect((await advance()).status).toBe('complete');
    expect((await advance()).status).toBe('complete');
    expect(merge).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(
      (await db.query.taskDagPlans.findFirst({ where: eq(schema.taskDagPlans.id, plan) }))!
        .replannerInvocations,
    ).toBe(1);
  });
  it('holds visibly when landing cannot reach the waiter base; makes no intent or agent call', async () => {
    await release(0);
    await release(1);
    reachable = false;
    expect((await advance()).status).toBe('held');
    expect(await journal()).toBeNull();
    expect(merge).not.toHaveBeenCalled();
    expect(
      (await db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.id, ctx.taskStepId) }))!
        .statusMessage,
    ).toContain('landing');
  });
  it('resumes after holders whose pull requests merged, on the commit the forge named', async () => {
    for (const holder of holders) {
      await db.insert(schema.taskClaims).values({
        taskId: holder.taskId,
        repositoryId: repo,
        claimedAt: holder.claimedAt,
      });
      await db.insert(schema.taskEvents).values({
        taskId: holder.taskId,
        eventType: 'task.pr_merged',
        payload: {
          version: 1,
          prUrl: 'https://forge.example/pr/1',
          claimTenure: holder.claimedAt,
          mergeCommit: LANDING,
        },
      });
      expect(await recordTaskClaimRelease(db, holder.taskId)).toBe(true);
    }
    expect((await advance()).status).toBe('waiting_cli');
    expect(merge).toHaveBeenCalledTimes(1);
  });
  it('no-landing endings skip sync and still revisit once', async () => {
    await release(0, 'ended_without_landing');
    await release(1, 'ended_without_landing');
    expect((await advance()).status).toBe('waiting_cli');
    expect((await journal()).merge.status).toBe('skipped');
    expect(merge).not.toHaveBeenCalled();
  });
  it('includes same-owner summary/message and changed paths from the released claim tenure', async () => {
    await db
      .update(schema.tasks)
      .set({ userId: owner, changedPaths: [] })
      .where(eq(schema.tasks.id, holders[0]!.taskId));
    await db.insert(schema.taskClaims).values({
      taskId: holders[0]!.taskId,
      repositoryId: repo,
      claimedAt: holders[0]!.claimedAt,
      expectedFiles: [],
      actualFiles: ['cached-actual.ts'],
      componentIds: [],
    });
    await release(0);
    await release(1);
    await advance();
    const prompt = prepare.mock.calls[0]![0];
    expect(prompt).toContain('cached-actual.ts');
    expect(prompt).toContain('FOREIGN_SUMMARY_CANARY');
    expect(prompt).toContain('FOREIGN_MESSAGE_CANARY');
    expect(prompt).not.toContain('FOREIGN_TITLE_CANARY');
  });
  it('recovers Git commit before DB acknowledgement and settles switch-off mid-merge', async () => {
    await release(0);
    await release(1);
    merge.mockImplementationOnce(async () => {
      incorporated = true;
      enabled = false;
      throw new Error('CRASH_AFTER_GIT');
    });
    await expect(advance()).rejects.toThrow('CRASH_AFTER_GIT');
    expect((await journal()).merge.status).toBe('intent');
    expect((await advance()).status).toBe('disabled');
    expect((await journal()).merge.status).toBe('merged');
    expect(merge).toHaveBeenCalledTimes(1);
    expect(prepare).not.toHaveBeenCalled();
  });
  it('recognises an intent as durable work before invocation reservation', async () => {
    await release(0);
    await release(1);
    merge.mockRejectedValueOnce(new Error('CRASH'));
    await expect(advance()).rejects.toThrow('CRASH');
    expect(await hasCliWork(db, ctx.taskStepId, 0, '06c-dag-execute')).toBe(true);
  });
  it('preserves applied release work on boot, but resets a stale generation', async () => {
    await release(0);
    await release(1);
    await advance();
    const id = await finish();
    await expect(
      advance({
        cut: async (stage: string) => {
          if (stage === 'applied') throw new Error('CRASH_APPLIED');
        },
      }),
    ).rejects.toThrow('CRASH_APPLIED');
    // Isolate the journal from invocation evidence: it must own this recovery decision.
    await db
      .update(schema.cliInvocations)
      .set({ supersededAt: new Date() })
      .where(eq(schema.cliInvocations.id, id));
    const work = await hasCliWork(db, ctx.taskStepId, 0, '06c-dag-execute');
    expect(bootRecoveryAction({ current: true, cliWork: work })).toBe('demote');
    await db
      .update(schema.taskSteps)
      .set({ rerunGeneration: 1 })
      .where(eq(schema.taskSteps.id, ctx.taskStepId));
    expect(
      bootRecoveryAction({
        current: true,
        cliWork: await hasCliWork(db, ctx.taskStepId, 0, '06c-dag-execute'),
      }),
    ).toBe('reset');
  });
  it('refuses a pending parked step at the initial fence before any journal or merge', async () => {
    await release(0);
    await release(1);
    await db
      .update(schema.taskSteps)
      .set({ status: 'pending', waitingStartedAt: new Date() })
      .where(eq(schema.taskSteps.id, ctx.taskStepId));
    await expect(advance()).rejects.toBeInstanceOf(StepSupersededError);
    expect(await journal()).toBeNull();
    expect(merge).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });
  it.each(['released', 'proceeded', 'bypassed', 'superseded', 'generation'])(
    'does not preserve CLI work for a settled or stale park: %s',
    async (kind) => {
      await release(0);
      await release(1);
      merge.mockRejectedValueOnce(new Error('CRASH'));
      await expect(advance()).rejects.toThrow('CRASH');
      if (kind === 'generation')
        await db
          .update(schema.taskSteps)
          .set({ rerunGeneration: 1 })
          .where(eq(schema.taskSteps.id, ctx.taskStepId));
      else
        await db
          .update(schema.taskClaimParks)
          .set({ state: kind as 'released' })
          .where(eq(schema.taskClaimParks.id, park));
      expect(await hasCliWork(db, ctx.taskStepId, 0, '06c-dag-execute')).toBe(false);
    },
  );
  it.each(['killed', 'restart', 'cancelled', 'outage', 'unanswered'])(
    're-dispatches a %s revisit within its own bounded retry budget',
    async (kind) => {
      await release(0);
      await release(1);
      await advance();
      const previous = await finish();
      await db
        .update(schema.cliInvocations)
        .set({
          rawOutput: null,
          exitCode: kind === 'killed' ? 137 : kind === 'unanswered' ? 0 : null,
          errorMessage: kind === 'outage' ? 'Provider outage: HTTP 503 Service Unavailable' : null,
          ...(kind === 'restart' ? { startedAt: null } : {}),
          ...(kind === 'cancelled' ? { supersededAt: new Date(), endedAt: null } : {}),
        })
        .where(eq(schema.cliInvocations.id, previous));
      expect((await advance()).status).toBe('retry');
      expect((await advance()).status).toBe('waiting_cli');
      expect((await journal()).revisit.invocationId).not.toBe(previous);
      expect(enqueue).toHaveBeenCalledTimes(2);
      expect(
        (await db.query.taskDagPlans.findFirst({ where: eq(schema.taskDagPlans.id, plan) }))!
          .replannerInvocations,
      ).toBe(1);
      await finish();
      expect((await advance()).status).toBe('complete');
      expect(
        (await db.query.cliInvocations.findFirst({
          where: eq(schema.cliInvocations.id, previous),
        }))!.consumedAt,
      ).not.toBeNull();
    },
  );
  it('holds visibly when the infrastructure retry bound is exhausted', async () => {
    expect(MAX_CLAIM_REVISIT_RETRIES).toBe(2);
    await release(0);
    await release(1);
    await advance({ revisitRetryLimit: 1 });
    for (let attempt = 0; attempt < 2; attempt++) {
      const id = await finish();
      await db
        .update(schema.cliInvocations)
        .set({ exitCode: 137, rawOutput: null })
        .where(eq(schema.cliInvocations.id, id));
      const result = await advance({ revisitRetryLimit: 1 });
      expect(result.status).toBe(attempt === 0 ? 'retry' : 'held');
      if (attempt === 0)
        expect((await advance({ revisitRetryLimit: 1 })).status).toBe('waiting_cli');
    }
    expect((await advance({ revisitRetryLimit: 1 })).status).toBe('held');
    const heldId = (await journal()).revisit.invocationId;
    const heldRun = await db.query.cliInvocations.findFirst({
      where: eq(schema.cliInvocations.id, heldId),
    });
    expect(heldRun!.consumedAt).not.toBeNull();
    expect(heldRun!.supersededAt).not.toBeNull();
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect((await journal()).revisit.failure).toBeNull();
  });
  it('journals only a dispatch envelope, never provider env keys or values', async () => {
    await release(0);
    await release(1);
    const envVars = { PROVIDER_ENV_CANARY: 'private-env-value' };
    await db
      .update(schema.cliProviders)
      .set({ envVars })
      .where(eq(schema.cliProviders.id, provider));
    const configured = (await db.query.cliProviders.findFirst({
      where: eq(schema.cliProviders.id, provider),
    }))!;
    const envPrepare = async (prompt: string) => ({
      providerId: provider,
      prompt,
      effort: null,
      assignedAgentIds: [],
      spec: { command: 'fixture', args: [], env: configured.envVars },
    });
    try {
      expect((await advance({ prepareRevisit: envPrepare })).status).toBe('waiting_cli');
      const saved = JSON.stringify(await journal());
      expect(saved).not.toContain('PROVIDER_ENV_CANARY');
      expect(saved).not.toContain('private-env-value');
      expect((await journal()).revisit.payload).not.toHaveProperty('spec');
      expect((enqueue.mock.calls as any)[0][0].spec.env).toEqual(envVars);
    } finally {
      await db
        .update(schema.cliProviders)
        .set({ envVars: {} })
        .where(eq(schema.cliProviders.id, provider));
    }
  });
  it('refuses a changed rebuilt prompt after a reservation crash', async () => {
    await release(0);
    await release(1);
    await expect(
      advance({
        cut: async (stage: string) => {
          if (stage === 'reservation') throw new Error('CRASH_RESERVED');
        },
      }),
    ).rejects.toThrow('CRASH_RESERVED');
    const changed = async (prompt: string) => ({
      providerId: provider,
      prompt: prompt + '\nchanged persona',
      effort: null,
      assignedAgentIds: [],
      spec: { command: 'fixture', args: [] },
    });
    const result = await advance({ prepareRevisit: changed });
    expect(result.status).toBe('held');
    expect(result.reason).toContain('prompt');
    expect(enqueue).not.toHaveBeenCalled();
    const id = (await journal()).revisit.invocationId;
    await db
      .update(schema.taskSteps)
      .set({ status: 'waiting_cli' })
      .where(eq(schema.taskSteps.id, ctx.taskStepId));
    const wake = vi.fn(async () => {});
    await recoverParkedStep(
      db,
      {
        taskStepId: ctx.taskStepId,
        taskId: ctx.taskId,
        stepId: '06c-dag-execute',
        round: 0,
        userId: owner,
        epoch: 0,
        currentStepId: '06c-dag-execute',
        currentRound: 0,
      },
      new Set(),
      {
        enqueueAdvance: wake,
        queuedInvocationIds: async () => new Set(),
        redriveRetryDelaysMs: [],
      },
    );
    ctx.epoch = 1;
    // Actual boot recovery must not turn a prompt hold into a new reservation/dispatch.
    expect((await advance()).status).toBe('held');
    const held = await db.query.cliInvocations.findFirst({
      where: eq(schema.cliInvocations.id, id),
    });
    expect(held!.consumedAt).not.toBeNull();
    expect(held!.supersededAt).not.toBeNull();
    expect(enqueue).not.toHaveBeenCalled();
  });
  it('honours the step timeout override for a release revisit', async () => {
    await release(0);
    await release(1);
    await db
      .update(schema.taskSteps)
      .set({ cliTimeoutOverrideMs: 5_400_000 })
      .where(eq(schema.taskSteps.id, ctx.taskStepId));
    await advance();
    expect((enqueue.mock.calls as any)[0][0].timeoutMs).toBe(5_400_000);
  });
  it.each(['providers', 'deps'] as const)('holds on missing dispatch %s', async (key) => {
    await release(0);
    await release(1);
    params = { ...params, [key]: undefined };
    expect((await advance()).status).toBe('held');
    expect(prepare).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
  it.each(['description', 'reason', 'reasoning'])(
    'rejects NUL in agent %s as an invalid reply before the JSONB write',
    async (key) => {
      await release(0);
      await release(1);
      await advance();
      const id = await finish();
      const reply =
        key === 'description'
          ? {
              decisions: [
                {
                  unitKey: 'A',
                  action: 'adjust',
                  description: 'invalid\0text',
                  estimatedFiles: [],
                },
                { unitKey: 'B', action: 'keep' },
              ],
            }
          : key === 'reason'
            ? {
                decisions: [
                  {
                    unitKey: 'A',
                    action: 'drop',
                    reason: 'invalid\0text',
                    disposition: 'undelivered',
                  },
                  { unitKey: 'B', action: 'keep' },
                ],
              }
            : {
                decisions: units.map((u) => ({ unitKey: u.key, action: 'keep' })),
                reasoning: 'invalid\0text',
              };
      await db
        .update(schema.cliInvocations)
        .set({ rawOutput: JSON.stringify(reply) })
        .where(eq(schema.cliInvocations.id, id));
      expect((await advance()).status).toBe('failed');
      expect((await advance()).status).toBe('failed');
      expect(prepare).toHaveBeenCalledTimes(1);
    },
  );
  it('settles an admitted merge while config is unreadable, preserving the hold without a revisit', async () => {
    await release(0);
    await release(1);
    merge.mockImplementationOnce(async () => {
      incorporated = true;
      configFailed = true;
      throw new Error('CRASH_UNKNOWN_CONFIG');
    });
    await expect(advance()).rejects.toThrow('CRASH_UNKNOWN_CONFIG');
    expect((await advance()).status).toBe('held');
    expect((await journal()).merge.status).toBe('merged');
    expect(prepare).not.toHaveBeenCalled();
    expect(
      (await db.query.taskClaimParks.findFirst({ where: eq(schema.taskClaimParks.id, park) }))!
        .state,
    ).toBe('resuming');
  });
  it('resumes its recorded conflict and never dispatches revisit before incorporation', async () => {
    await release(0);
    await release(1);
    merge.mockResolvedValueOnce({ status: 'conflicted' } as never);
    expect((await advance()).status).toBe('merging');
    expect((await journal()).merge.status).toBe('conflicted');
    expect(prepare).not.toHaveBeenCalled();
    expect((await advance()).status).toBe('waiting_cli');
  });
  it('records a refused merge and retains the hold without a revisit', async () => {
    await release(0);
    await release(1);
    merge.mockResolvedValueOnce({ status: 'refused', detail: 'local changes' } as never);
    expect((await advance()).status).toBe('held');
    expect((await journal()).merge.status).toBe('refused');
    expect(prepare).not.toHaveBeenCalled();
  });
  it.each(['incomplete', 'duplicate', 'unknown', 'orphan'])(
    'fails closed once on %s and never buys another invocation',
    async (kind) => {
      await release(0);
      await release(1);
      await advance();
      const id = await finish(
        kind === 'incomplete'
          ? [{ unitKey: 'A', action: 'keep' }]
          : kind === 'duplicate'
            ? [
                { unitKey: 'A', action: 'keep' },
                { unitKey: 'A', action: 'keep' },
              ]
            : kind === 'unknown'
              ? [
                  { unitKey: 'A', action: 'keep' },
                  { unitKey: 'X', action: 'keep' },
                ]
              : undefined,
      );
      if (kind === 'orphan')
        await db
          .update(schema.cliInvocations)
          .set({ consumedAt: new Date() })
          .where(eq(schema.cliInvocations.id, id));
      expect((await advance()).status).toBe('failed');
      expect((await advance()).status).toBe('failed');
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledTimes(1);
    },
  );
  it('journals a validated decision before applying it, then replays without another ingestion', async () => {
    await release(0);
    await release(1);
    await advance();
    const id = await finish([
      {
        unitKey: 'A',
        action: 'adjust',
        description: 'New description',
        estimatedFiles: ['new.ts'],
      },
      { unitKey: 'B', action: 'keep' },
    ]);
    await expect(
      advance({
        cut: async (stage: string) => {
          if (stage === 'decision') throw new Error('CRASH_DECISION');
        },
      }),
    ).rejects.toThrow('CRASH_DECISION');
    expect((await journal()).revisit.decision).toBeDefined();
    expect(
      (await db.query.cliInvocations.findFirst({ where: eq(schema.cliInvocations.id, id) }))!
        .consumedAt,
    ).not.toBeNull();
    expect((await advance()).status).toBe('complete');
    const issue = await db.query.taskDagIssues.findFirst({
      where: and(eq(schema.taskDagIssues.dagPlanId, plan), eq(schema.taskDagIssues.issueKey, 'A')),
    });
    expect(issue).toMatchObject({ description: 'New description', estimatedFiles: ['new.ts'] });
    expect(prepare).toHaveBeenCalledTimes(1);
  });
  it('applies a revisit holding its step before the units, so a Retry holding the step writes them', async () => {
    await release(0, 'ended_without_landing');
    await release(1, 'ended_without_landing');
    await advance();
    await finish([
      { unitKey: 'A', action: 'drop', reason: 'Scope removed', disposition: 'undelivered' },
      { unitKey: 'B', action: 'keep' },
    ]);
    await expect(
      advance({
        cut: async (stage: string) => {
          if (stage === 'decision') throw new Error('CRASH_DECISION');
        },
      }),
    ).rejects.toThrow('CRASH_DECISION');
    const lockWaits = async () => {
      const [row] = await db.execute<{ n: number }>(
        sql`select count(*)::int as n from pg_stat_activity
            where wait_event_type = 'Lock' and datname = current_database()`,
      );
      return row!.n;
    };
    // Pause the apply inside its unit write, then take the step row as a Retry does.
    await db.execute(sql`create function claim_unit_pause() returns trigger language plpgsql as
      $$ begin perform pg_advisory_xact_lock_shared(961961); return new; end $$`);
    await db.execute(sql`create trigger claim_unit_pause before update on task_dag_issues
      for each row execute function claim_unit_pause()`);
    try {
      let apply!: Promise<unknown>;
      let retry!: Promise<unknown>;
      await db.transaction(async (pause) => {
        await pause.execute(sql`select pg_advisory_xact_lock(961961)`);
        apply = advance().then(
          (result) => result.status,
          (error: unknown) => error,
        );
        await pollLockBarrier(async () => (await lockWaits()) >= 1);
        retry = db
          .transaction(async (tx) => {
            await tx.execute(
              sql`select 1 from task_steps where id = ${ctx.taskStepId} for no key update`,
            );
            await tx.execute(
              sql`update task_dag_issues set provides = 'retry'
                  where dag_plan_id = ${plan} and issue_key = 'A'`,
            );
          })
          .then(
            () => 'written',
            (error: unknown) => error,
          );
        await pollLockBarrier(async () => (await lockWaits()) >= 2);
      });
      expect([await apply, await retry]).toEqual(['complete', 'written']);
    } finally {
      await db.execute(sql`drop trigger claim_unit_pause on task_dag_issues`);
      await db.execute(sql`drop function claim_unit_pause()`);
    }
  });
  describe('paths a revisit adjusts', () => {
    let claimant: string;
    /** The waiter claimed at 11:30; C holds c.ts without any edge, since no unit named it. */
    async function claimBeside(claimedAt: string) {
      claimant = randomUUID();
      await db.insert(schema.tasks).values({
        id: claimant,
        userId: foreign,
        repositoryId: repo,
        type: 'workflow',
        title: 'other holder',
        status: 'running',
      });
      await db.insert(schema.taskClaims).values([
        {
          taskId: ctx.taskId,
          repositoryId: repo,
          expectedFiles: ['a.ts', 'b.ts'],
          claimedAt: '2026-12-20 11:30:00.000000',
        },
        { taskId: claimant, repositoryId: repo, expectedFiles: ['c.ts'], claimedAt },
      ]);
    }
    async function decide() {
      await release(0, 'ended_without_landing');
      await release(1, 'ended_without_landing');
      await advance();
      await finish([
        { unitKey: 'A', action: 'adjust', description: 'Moved', estimatedFiles: ['c.ts'] },
        { unitKey: 'B', action: 'keep' },
      ]);
    }
    const edges = () =>
      db
        .select()
        .from(schema.taskClaimDependencies)
        .where(
          and(
            eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId),
            eq(schema.taskClaimDependencies.holderTaskId, claimant),
          ),
        );
    const claim = async () =>
      (await db.query.taskClaims.findFirst({
        where: eq(schema.taskClaims.taskId, ctx.taskId),
      }))!;
    it('K1 an adjusted path held by an earlier claim gets an edge and defers the unit', async () => {
      await claimBeside('2026-12-20 11:15:00.000000');
      await decide();
      expect((await advance()).status).toBe('complete');
      expect(await edges()).toMatchObject([
        { unitKey: 'A', planningGeneration: generation, state: 'unresolved' },
      ]);
      expect(await claim()).toMatchObject({
        expectedFiles: ['a.ts', 'b.ts', 'c.ts'],
        claimedAt: '2026-12-20 11:30:00',
      });
      const events = await db
        .select()
        .from(schema.taskEvents)
        .where(
          and(
            eq(schema.taskEvents.taskId, ctx.taskId),
            eq(schema.taskEvents.eventType, 'task.claim_overlap_observed'),
          ),
        );
      expect(events.map((event) => event.payload)).toMatchObject([{ files: ['c.ts'] }]);
      await db.insert(schema.taskDagLevels).values([
        { dagPlanId: plan, level: 0, issueKeys: ['A', 'B'] },
        { dagPlanId: plan, level: 1, issueKeys: ['C'] },
      ]);
      const selection = await selectClaimBatch(
        db,
        ctx,
        (await db.query.taskSteps.findFirst({
          where: eq(schema.taskSteps.id, ctx.taskStepId),
        }))!,
        (await db.query.taskDagPlans.findFirst({ where: eq(schema.taskDagPlans.id, plan) }))!,
        await db
          .select()
          .from(schema.taskDagLevels)
          .where(eq(schema.taskDagLevels.dagPlanId, plan))
          .orderBy(schema.taskDagLevels.level),
      );
      const issues = await db
        .select()
        .from(schema.taskDagIssues)
        .where(eq(schema.taskDagIssues.dagPlanId, plan));
      const id = (key: string) => issues.find((issue) => issue.issueKey === key)!.id;
      expect(selection).toMatchObject({ kind: 'batch', batch: { issueIds: [id('B')] } });
    });
    it('K3 a later claim on an adjusted path makes no edge', async () => {
      await claimBeside('2026-12-20 11:45:00.000000');
      await decide();
      expect((await advance()).status).toBe('complete');
      expect(await edges()).toEqual([]);
    });
    it('K4 parking off at apply time extends the claim and records no edge', async () => {
      await claimBeside('2026-12-20 11:15:00.000000');
      await decide();
      await expect(
        advance({
          cut: async (stage: string) => {
            if (stage === 'decision') throw new Error('CRASH_DECISION');
          },
        }),
      ).rejects.toThrow('CRASH_DECISION');
      const config = vi.mocked(configService.getBoolean);
      const original = config.getMockImplementation()!;
      config.mockImplementation(async (key: string) => key !== CONFIG_KEYS.CROSS_TASK_PARK_ENABLED);
      try {
        expect((await advance()).status).toBe('complete');
      } finally {
        config.mockImplementation(original);
      }
      expect((await claim()).expectedFiles).toEqual(['a.ts', 'b.ts', 'c.ts']);
      expect(await edges()).toEqual([]);
    });
    it('K6 a full claim keeps what it holds and reports the paths it cannot add', async () => {
      const held = Array.from({ length: 199 }, (_, i) => `held/${String(i).padStart(3, '0')}.ts`);
      await claimBeside('2026-12-20 11:15:00.000000');
      await db
        .update(schema.taskClaims)
        .set({ expectedFiles: held })
        .where(eq(schema.taskClaims.taskId, ctx.taskId));
      await release(0, 'ended_without_landing');
      await release(1, 'ended_without_landing');
      await advance();
      // Two new paths, one free slot; both sort before every held path.
      await finish([
        { unitKey: 'A', action: 'adjust', description: 'Moved', estimatedFiles: ['a1.ts', 'c.ts'] },
        { unitKey: 'B', action: 'keep' },
      ]);
      expect((await advance()).status).toBe('complete');
      const claimed = await claim();
      expect(claimed.expectedFiles).toHaveLength(200);
      expect(claimed.expectedFiles).toEqual(expect.arrayContaining(held));
      expect(claimed.expectedFilesTruncated).toBe(true);
      expect(
        await db.query.taskClaimEvents.findMany({
          where: eq(schema.taskClaimEvents.sourceTaskId, ctx.taskId),
        }),
      ).toMatchObject([{ kind: 'grown', data: { paths: ['a1.ts'], matchesIncomplete: true } }]);
    });
    it('K5 a busy claims key retries with nothing written, then applies', async () => {
      await claimBeside('2026-12-20 11:15:00.000000');
      await decide();
      const bounded = { claimLockMs: 100 };
      await db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${taskClaimsLockKey(repo)}, 0))`,
        );
        expect((await advance(bounded)).status).toBe('retry');
      });
      expect((await journal()).applied).toBe(false);
      expect((await claim()).expectedFiles).toEqual(['a.ts', 'b.ts']);
      const issue = await db.query.taskDagIssues.findFirst({
        where: and(
          eq(schema.taskDagIssues.dagPlanId, plan),
          eq(schema.taskDagIssues.issueKey, 'A'),
        ),
      });
      expect(issue!.description).toBe('First');
      expect((await advance(bounded)).status).toBe('complete');
      expect(await edges()).toHaveLength(1);
    });
    /** Run one advance while this process holds the claims key, and call `meanwhile` once that
     * advance waits for it. Releasing the key then lets it go on. */
    async function whileWaitingForKey(meanwhile: () => Promise<void>) {
      let pending!: ReturnType<typeof advance>;
      await db.transaction(async (holder) => {
        await holder.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${taskClaimsLockKey(repo)}, 0))`,
        );
        pending = advance();
        await pollLockBarrier(async () => {
          const [row] = await db.execute(
            sql`select count(*)::int as waiting from pg_locks where locktype = 'advisory' and not granted`,
          );
          return (row as { waiting: number }).waiting > 0;
        });
        await meanwhile();
      });
      return { pending };
    }
    const unitRows = () =>
      sql`select 1 from task_dag_issues where dag_plan_id = ${plan} and issue_key = 'A'`;
    const stepRow = () => sql`select 1 from task_steps where id = ${ctx.taskStepId}`;
    it('K7 waiting for the claims key holds no row of the units or the step', async () => {
      await claimBeside('2026-12-20 11:15:00.000000');
      await decide();
      const { pending } = await whileWaitingForKey(async () => {
        await db.transaction(async (probe) => {
          await probe.execute(sql`${unitRows()} for update nowait`);
          await probe.execute(sql`${stepRow()} for update nowait`);
        });
      });
      expect((await pending).status).toBe('complete');
    });
    it.each(['unit', 'step'] as const)(
      'K8 a locked %s row ends the publish, gives the claims key back and retries',
      async (locked) => {
        await claimBeside('2026-12-20 11:15:00.000000');
        await decide();
        let pending!: ReturnType<typeof advance>;
        await db.transaction(async (rowHolder) => {
          ({ pending } = await whileWaitingForKey(async () => {
            await rowHolder.execute(sql`${locked === 'unit' ? unitRows() : stepRow()} for update`);
          }));
          const first = await Promise.race([
            pending,
            new Promise<string>((resolve) => setTimeout(() => resolve('still blocked'), 5_000)),
          ]);
          expect(first).toMatchObject({ status: 'retry' });
        });
        await pending;
        expect((await advance()).status).toBe('complete');
      },
    );
  });
  it('retains supplied-by-holder drop evidence, satisfies dependents only after merged sync, and reports undelivered scope', async () => {
    await release(0);
    await release(1);
    await advance();
    await finish([
      {
        unitKey: 'A',
        action: 'drop',
        reason: 'Already supplied',
        disposition: 'supplied_by_holder',
      },
      { unitKey: 'B', action: 'drop', reason: 'Scope removed', disposition: 'undelivered' },
    ]);
    expect((await advance()).status).toBe('complete');
    const report = (await dagExecuteStep.apply!(ctx, {
      detected: { mode: 'dag', issueCount: 3, levelCount: 2 },
      formValues: {},
    } as never)) as any;
    expect(report.dropped.find((d: any) => d.issueKey === 'A')).toMatchObject({
      disposition: 'supplied_by_holder',
      evidence: { baseCommit: PIN },
    });
    expect(report.degradedNote).toContain('B');
    expect(report.degradedNote).not.toContain('A (Already supplied)');
    expect((await journal()).applied).toBe(true);
  });
  it.each(['step', 'planner', 'epoch', 'pointer', 'stop', 'owner', 'dead'])(
    'refuses stale %s before consuming a reply',
    async (kind) => {
      await release(0);
      await release(1);
      await advance();
      const id = await finish();
      if (kind === 'step' || kind === 'planner')
        await db
          .update(schema.taskSteps)
          .set({ rerunGeneration: 1 })
          .where(eq(schema.taskSteps.id, kind === 'step' ? ctx.taskStepId : planner));
      else
        await db
          .update(schema.tasks)
          .set(
            kind === 'epoch'
              ? { orchestrationEpoch: 1 }
              : kind === 'pointer'
                ? { currentStepId: '07-phase-2-implement' }
                : kind === 'stop'
                  ? { status: 'failed' }
                  : kind === 'owner'
                    ? { userId: foreign }
                    : { deadAt: new Date() },
          )
          .where(eq(schema.tasks.id, ctx.taskId));
      await expect(advance()).rejects.toBeInstanceOf(StepSupersededError);
      expect(
        (await db.query.cliInvocations.findFirst({ where: eq(schema.cliInvocations.id, id) }))!
          .consumedAt,
      ).toBeNull();
    },
  );
  it('unknown config holds without bypass; off starts no continuation', async () => {
    await release(0);
    await release(1);
    enabled = false;
    expect((await advance()).status).toBe('disabled');
    expect(await journal()).toBeNull();
    configFailed = true;
    expect((await advance()).status).toBe('held');
    expect(await journal()).toBeNull();
  });
  it('recovers the exact reserved invocation before enqueue; an ingested decision survives invocation cleanup', async () => {
    await release(0);
    await release(1);
    await expect(
      advance({
        cut: async (stage: string) => {
          if (stage === 'reservation') throw new Error('CRASH_RESERVED');
        },
      }),
    ).rejects.toThrow('CRASH_RESERVED');
    const id = (await journal()).revisit.invocationId;
    expect(enqueue).not.toHaveBeenCalled();
    expect((await advance()).status).toBe('waiting_cli');
    expect((await journal()).revisit.invocationId).toBe(id);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledTimes(1);
    await finish();
    await expect(
      advance({
        cut: async (stage: string) => {
          if (stage === 'decision') throw new Error('CRASH_INGESTED');
        },
      }),
    ).rejects.toThrow('CRASH_INGESTED');
    await db.delete(schema.cliInvocations).where(eq(schema.cliInvocations.id, id));
    expect((await advance()).status).toBe('complete');
  });
  it('two concurrent passes retain one reservation, merge result and decision', async () => {
    await release(0);
    await release(1);
    const results = await Promise.all([advance(), advance()]);
    expect(results.every((r) => ['retry', 'waiting_cli'].includes(r.status))).toBe(true);
    await advance();
    const invocations = await db
      .select()
      .from(schema.cliInvocations)
      .where(eq(schema.cliInvocations.taskStepId, ctx.taskStepId));
    expect(invocations).toHaveLength(1);
    expect(merge).toHaveBeenCalledTimes(1);
    await finish();
    await Promise.all([advance(), advance()]);
    expect((await advance()).status).toBe('complete');
  });
  it('supplied drops satisfy dependents only with the current incorporated receipt', async () => {
    await release(0);
    await release(1);
    await advance();
    await finish([
      { unitKey: 'A', action: 'drop', reason: 'Supplied', disposition: 'supplied_by_holder' },
      { unitKey: 'B', action: 'keep' },
    ]);
    await advance();
    const current = (await db.query.taskSteps.findFirst({
      where: eq(schema.taskSteps.id, ctx.taskStepId),
    }))!;
    const dependent = () =>
      db.query.taskDagIssues.findFirst({
        where: and(
          eq(schema.taskDagIssues.dagPlanId, plan),
          eq(schema.taskDagIssues.issueKey, 'C'),
        ),
      });
    await blockUnavailableDependencies(db, current, plan, 1);
    expect((await dependent())!.outcome).toBe('pending');
    await db
      .update(schema.taskClaimParks)
      .set({ state: 'superseded' })
      .where(eq(schema.taskClaimParks.id, park));
    await blockUnavailableDependencies(db, current, plan, 1);
    expect((await dependent())!.outcome).toBe('failed_unrecoverable');
  });
  it('a no-landing release cannot be called supplied scope', async () => {
    await release(0, 'ended_without_landing');
    await release(1, 'ended_without_landing');
    await advance();
    await finish([
      {
        unitKey: 'A',
        action: 'drop',
        reason: 'Claimed supplied',
        disposition: 'supplied_by_holder',
      },
      { unitKey: 'B', action: 'keep' },
    ]);
    expect((await advance()).status).toBe('failed');
  });
  it('revisits one whole-spec unit without creating a DAG row and replays its exact adjustment', async () => {
    const spec = {
      kind: 'single' as const,
      key: 'spec',
      description: 'Whole spec',
      estimatedFiles: ['a.ts'],
    };
    await db.delete(schema.taskDagPlans).where(eq(schema.taskDagPlans.id, plan));
    await db
      .update(schema.taskSteps)
      .set({
        output: {
          mode: 'single',
          claimAdmission: {
            version: 1,
            planningGeneration: generation,
            sourceGeneration: 0,
            state: 'verified',
            claimWritten: true,
            units: [{ kind: 'single', key: 'spec', files: ['a.ts'], incomplete: false }],
          },
        },
      })
      .where(eq(schema.taskSteps.id, planner));
    await db
      .delete(schema.taskClaimDependencies)
      .where(eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId));
    await db.insert(schema.taskClaimDependencies).values(
      holders.map((holder) => ({
        waiterTaskId: ctx.taskId,
        planningGeneration: generation,
        unitKind: 'single' as const,
        unitKey: 'spec',
        repositoryId: repo,
        holderTaskId: holder.taskId,
        holderClaimedAt: holder.claimedAt,
        overlapFiles: ['a.ts'],
      })),
    );
    await release(0, 'ended_without_landing');
    await release(1, 'ended_without_landing');
    const run = () => advanceClaimContinuation(ctx, park, [spec], params, seams());
    expect((await run()).status).toBe('waiting_cli');
    await finish([
      {
        unitKey: 'spec',
        action: 'adjust',
        description: 'Revised whole spec',
        estimatedFiles: ['new.ts'],
      },
    ]);
    const completed = await run();
    expect(completed.units).toEqual([
      { ...spec, description: 'Revised whole spec', estimatedFiles: ['new.ts'] },
    ]);
    expect((await run()).units).toEqual(completed.units);
    expect(prepare).toHaveBeenCalledTimes(1);
  });
  it('rolls back issue/dependency application when required journal publication fails', async () => {
    await release(0);
    await release(1);
    await advance();
    await finish([
      { unitKey: 'A', action: 'drop', reason: 'Supplied', disposition: 'supplied_by_holder' },
      { unitKey: 'B', action: 'keep' },
    ]);
    const functionName = 'reject_claim_' + randomUUID().replaceAll('-', '');
    await db.execute(
      sql.raw(
        `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id = '${park}'::uuid AND NEW.resume_state->>'applied' = 'true' THEN RAISE EXCEPTION 'injected required write failure' USING ERRCODE = 'P0001'; END IF; RETURN NEW; END $$`,
      ),
    );
    await db.execute(
      sql.raw(
        `CREATE TRIGGER ${functionName} BEFORE UPDATE ON task_claim_parks FOR EACH ROW EXECUTE FUNCTION ${functionName}()`,
      ),
    );
    try {
      await expect(advance()).rejects.toThrow();
      expect((await journal()).revisit.decision).not.toBeNull();
      expect((await journal()).applied).toBe(false);
      const issue = await db.query.taskDagIssues.findFirst({
        where: and(
          eq(schema.taskDagIssues.dagPlanId, plan),
          eq(schema.taskDagIssues.issueKey, 'A'),
        ),
      });
      expect(issue!.resolution).toBeNull();
      const dependencies = await db
        .select()
        .from(schema.taskClaimDependencies)
        .where(eq(schema.taskClaimDependencies.waiterTaskId, ctx.taskId));
      expect(dependencies.every((d) => d.state === 'unresolved')).toBe(true);
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER ${functionName} ON task_claim_parks`));
      await db.execute(sql.raw(`DROP FUNCTION ${functionName}()`));
    }
    expect((await advance()).status).toBe('complete');
  });
  it.each(['unknown', 'unreachable'] as const)(
    'holds for a real Git %s landing without writing intent or dispatching',
    async (kind) => {
      const { dir, data: pinned } = await repositoryTemplate.copy();
      ctx = { ...ctx, repoPath: dir, workspacePath: dir };
      params = { ...params, repoPath: dir, workspacePath: dir };
      await release(0);
      await release(1);
      await db
        .update(schema.taskClaimReleases)
        .set({
          landedCommit: kind === 'unknown' ? 'c'.repeat(40) : pinned,
        })
        .where(eq(schema.taskClaimReleases.repositoryId, repo));
      if (kind === 'unreachable') await git(dir, ['update-ref', 'refs/heads/main', 'waiter']);
      const result = await advanceClaimContinuation(ctx, park, units, params, {
        prepareRevisit: prepare,
      });
      expect(result.status).toBe('held');
      expect(result.reason).toContain('landing');
      expect(await journal()).toBeNull();
      expect(prepare).not.toHaveBeenCalled();
      expect(
        (await db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.id, ctx.taskStepId) }))!
          .statusMessage,
      ).toContain('landing');
    },
  );
  // These representative cases exercise the actual resolver/core and SQL journal
  // together. The queue is a seam; no CLI, provider or external repository is used.
  it.each([
    'clean',
    'conflicted',
    'refused',
    'commit-before-ack',
    'overtaken-before-state',
    'foreign-resolving',
    'foreign-awaiting-guidance',
    'foreign-abort',
    'foreign-commit',
  ] as const)('runs the integration resolver through %s real Git', async (kind) => {
    const { dir, data: pinned } = await repositoryTemplate.copy();
    const integration = path.join(dir, '.haive/worktrees/waiter');
    await mkdir(path.dirname(integration), { recursive: true });
    await git(dir, ['worktree', 'add', integration, 'waiter']);
    ctx = { ...ctx, repoPath: dir, workspacePath: integration };
    params = { ...params, repoPath: dir, workspacePath: integration };
    await db
      .update(schema.tasks)
      .set({ worktreePath: integration })
      .where(eq(schema.tasks.id, ctx.taskId));
    await db
      .update(schema.repositories)
      .set({ storagePath: dir })
      .where(eq(schema.repositories.id, repo));
    await release(0);
    await release(1);
    await db
      .update(schema.taskClaimReleases)
      .set({ landedCommit: pinned })
      .where(eq(schema.taskClaimReleases.repositoryId, repo));
    if (kind === 'conflicted' || kind === 'refused' || kind.startsWith('foreign-')) {
      await writeFile(path.join(integration, 'shared.txt'), 'waiter\n');
      if (kind !== 'refused') await git(integration, ['commit', '-am', 'waiter conflict']);
    }
    const dispatch = vi.spyOn(dispatcher, 'resolveTaskDispatch').mockResolvedValue({
      mode: 'cli',
      providerId: provider,
      invocation: { kind: 'cli', spec: { assignedAgentIds: [], command: 'fixture', args: [] } },
    } as never);
    const realAdvance = () =>
      advanceClaimContinuation(ctx, park, units, params, { prepareRevisit: prepare });
    try {
      if (kind === 'overtaken-before-state') {
        const reached = Promise.withResolvers<void>(),
          resume = Promise.withResolvers<void>();
        const resolveIdentity = gitEnvironment.resolveGitEnv;
        const identityBarrier = vi
          .spyOn(gitEnvironment, 'resolveGitEnv')
          .mockImplementationOnce(async (...args) => {
            const env = await resolveIdentity(...args);
            reached.resolve();
            await resume.promise;
            return env;
          });
        const head = await revParse(integration, 'HEAD');
        const running = realAdvance();
        try {
          await reached.promise;
          await db
            .update(schema.taskSteps)
            .set({ rerunGeneration: 1 })
            .where(eq(schema.taskSteps.id, ctx.taskStepId));
          await db
            .update(schema.tasks)
            .set({ orchestrationEpoch: 1 })
            .where(eq(schema.tasks.id, ctx.taskId));
          resume.resolve();
          await expect(running).rejects.toBeInstanceOf(StepSupersededError);
          const step = await db.query.taskSteps.findFirst({
            where: eq(schema.taskSteps.id, ctx.taskStepId),
          });
          expect(step!.mergeResolveState).toBeNull();
          expect(await revParse(integration, 'HEAD')).toBe(head);
        } finally {
          resume.resolve();
          identityBarrier.mockRestore();
        }
        return;
      }
      if (kind === 'commit-before-ack') {
        const realOpen = mergeCore.openClaimSync;
        const crash = vi
          .spyOn(mergeCore, 'openClaimSync')
          .mockImplementationOnce(async (...args) => {
            expect((await realOpen(...args)).kind).toBe('merged');
            throw new Error('CRASH_AFTER_REAL_GIT');
          });
        try {
          await expect(realAdvance()).rejects.toThrow('CRASH_AFTER_REAL_GIT');
        } finally {
          crash.mockRestore();
        }
        const committed = await revParse(integration, 'HEAD');
        expect((await journal()).merge.status).toBe('intent');
        enabled = false;
        expect((await realAdvance()).status).toBe('disabled');
        expect((await journal()).merge.status).toBe('merged');
        expect(await revParse(integration, 'HEAD')).toBe(committed);
        const step = await db.query.taskSteps.findFirst({
          where: eq(schema.taskSteps.id, ctx.taskStepId),
        });
        expect(step!.mergeResolveState!.phase).toBe('done');
        expect(
          await db.query.mergeDirClaims.findFirst({
            where: eq(schema.mergeDirClaims.taskStepId, ctx.taskStepId),
          }),
        ).toBeUndefined();
        expect(prepare).not.toHaveBeenCalled();
        return;
      }
      const first = await realAdvance();
      if (kind.startsWith('foreign-')) {
        expect(first.status).toBe('merging');
        const step = (await db.query.taskSteps.findFirst({
          where: eq(schema.taskSteps.id, ctx.taskStepId),
        }))!;
        await db
          .update(schema.cliInvocations)
          .set({
            startedAt: new Date(),
            endedAt: new Date(),
            supersededAt: kind === 'foreign-commit' ? null : new Date(),
            exitCode: kind === 'foreign-commit' ? 0 : 143,
            rawOutput: kind === 'foreign-commit' ? JSON.stringify({ status: 'resolved' }) : null,
          })
          .where(eq(schema.cliInvocations.id, step.mergeResolveState!.fixInvocationId!));
        await db
          .update(schema.taskSteps)
          .set({
            mergeResolveState: {
              ...step.mergeResolveState!,
              phase: kind === 'foreign-awaiting-guidance' ? 'awaiting-guidance' : 'resolving',
              fixInvocationId: ['foreign-abort', 'foreign-commit'].includes(kind)
                ? step.mergeResolveState!.fixInvocationId
                : null,
              fixBaseline: null,
            },
          })
          .where(eq(schema.taskSteps.id, ctx.taskStepId));
        if (kind === 'foreign-awaiting-guidance')
          await recordMergeGuidance(db, ctx.taskId, ctx.taskStepId, 'Retry the pinned sync');
        await git(integration, ['merge', '--abort']);
        await git(dir, ['checkout', '-b', 'repair', `${pinned}^`]);
        await writeFile(path.join(dir, 'shared.txt'), 'repair\n');
        await git(dir, ['commit', '-am', 'repair branch']);
        const repair = await revParse(dir, 'HEAD');
        await expect(git(integration, ['merge', '--no-ff', 'repair'])).rejects.toThrow();
        expect(await revParse(integration, 'MERGE_HEAD')).toBe(repair);
        await writeFile(path.join(integration, 'shared.txt'), 'repair in progress\n');
        await git(integration, ['add', 'shared.txt']);
        const head = await revParse(integration, 'HEAD');
        const index = await git(integration, ['ls-files', '--stage']);
        const calls = dispatch.mock.calls.length;
        const result = await realAdvance();
        expect(await revParse(integration, 'MERGE_HEAD')).toBe(repair);
        expect(await revParse(integration, 'HEAD')).toBe(head);
        expect(await readFile(path.join(integration, 'shared.txt'), 'utf8')).toBe(
          'repair in progress\n',
        );
        expect(await git(integration, ['ls-files', '--stage'])).toBe(index);
        expect(
          await db.query.mergeDirClaims.findFirst({
            where: eq(schema.mergeDirClaims.taskStepId, ctx.taskStepId),
          }),
        ).toBeUndefined();
        expect(result.status).toBe('held');
        expect((await journal()).merge).toMatchObject({ status: 'refused' });
        expect(
          (await db.query.taskSteps.findFirst({
            where: eq(schema.taskSteps.id, ctx.taskStepId),
          }))!.errorMessage,
        ).toMatch(/another merge/i);
        expect(dispatch).toHaveBeenCalledTimes(calls);
        expect(prepare).not.toHaveBeenCalled();
        return;
      }
      if (kind === 'refused') {
        expect(first.status).toBe('held');
        expect((await journal()).merge.status).toBe('refused');
        expect(await revParse(integration, 'MERGE_HEAD')).toBeNull();
        expect(prepare).not.toHaveBeenCalled();
        expect(
          await db.query.mergeDirClaims.findFirst({
            where: eq(schema.mergeDirClaims.taskStepId, ctx.taskStepId),
          }),
        ).toBeUndefined();
        return;
      }
      if (kind === 'conflicted') {
        expect(first.status).toBe('merging');
        expect(prepare).not.toHaveBeenCalled();
        const step = (await db.query.taskSteps.findFirst({
          where: eq(schema.taskSteps.id, ctx.taskStepId),
        }))!;
        expect(step.mergeResolveState!.fixBaseline).toHaveProperty('tree');
        let fixId = step.mergeResolveState!.fixInvocationId!;
        await db
          .update(schema.cliInvocations)
          .set({
            startedAt: new Date(),
            endedAt: new Date(),
            exitCode: 0,
            rawOutput: JSON.stringify({ status: 'uncertain', question: 'Which side?' }),
          })
          .where(eq(schema.cliInvocations.id, fixId));
        expect((await realAdvance()).status).toBe('merging');
        const question = (await db.query.taskSteps.findFirst({
          where: eq(schema.taskSteps.id, ctx.taskStepId),
        }))!;
        expect(question.status).toBe('waiting_form');
        expect(question.formSchema).toMatchObject({ submitAction: 'clarify' });
        const exact = await db.execute(sql`select s.waiting_started_at = p.wait_started_at as same
          from task_steps s join task_claim_parks p on s.claim_wait_id = p.id where s.id = ${ctx.taskStepId}::uuid`);
        expect(exact[0]!.same).toBe(true);
        await recordMergeGuidance(db, ctx.taskId, ctx.taskStepId, 'Keep the resolved version');
        expect((await realAdvance()).status).toBe('merging');
        fixId = (await db.query.taskSteps.findFirst({
          where: eq(schema.taskSteps.id, ctx.taskStepId),
        }))!.mergeResolveState!.fixInvocationId!;
        await writeFile(path.join(integration, 'shared.txt'), 'resolved\n');
        await writeFile(path.join(integration, 'stray.txt'), 'fixer scratch\n');
        await db
          .update(schema.cliInvocations)
          .set({
            endedAt: new Date(),
            startedAt: new Date(),
            exitCode: 0,
            rawOutput: '{"status":"resolved"}',
          })
          .where(eq(schema.cliInvocations.id, fixId));
        expect((await realAdvance()).status).toBe('waiting_cli');
        await expect(readFile(path.join(integration, 'stray.txt'))).rejects.toThrow();
        expect(
          await db.query.taskEvents.findFirst({
            where: and(
              eq(schema.taskEvents.taskId, ctx.taskId),
              eq(schema.taskEvents.eventType, 'merge.fixer_leftovers'),
            ),
          }),
        ).toBeDefined();
      } else expect(first.status).toBe('waiting_cli');
      const head = await revParse(integration, 'HEAD');
      await finish();
      expect((await realAdvance()).status).toBe('complete');
      expect((await realAdvance()).status).toBe('complete');
      expect(await revParse(integration, 'HEAD')).toBe(head);
      expect(await revParse(dir, 'HEAD')).toBe(pinned);
      if (kind === 'conflicted') {
        const current = (await db.query.taskSteps.findFirst({
          where: eq(schema.taskSteps.id, ctx.taskStepId),
        }))!;
        expect(current.formSchema).toMatchObject({ submitAction: 'clarify' });
        expect(
          (await pollClaimPark(ctx, current, params, { enqueueAdvance: async () => {} })).status,
        ).toBe('woken');
        expect(
          (await db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.id, ctx.taskStepId) }))!
            .formSchema,
        ).toBeNull();
      }
    } finally {
      dispatch.mockRestore();
    }
  });
});
