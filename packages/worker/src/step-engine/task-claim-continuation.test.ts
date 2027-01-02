import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { schema } from '@haive/database';
import { releaseSetIdentity } from '@haive/shared/task-claims';
import { CLI_RUNNER_WAIT_HEADLINE } from '../queues/cli-exec/failure-class.js';
import { advanceClaimContinuation } from './task-claim-continuation.js';
import type { StepContext } from './step-definition.js';
import type { AdvanceStepParams } from './step-runner.js';

vi.mock('@haive/shared/task-claims', async (original) => ({
  ...(await original<object>()),
  claimParkingEnabled: async () => true,
}));

it.each([
  [null, "Retry once the task's runtime is ready."],
  [new Date(), 'Retry after restoring the provider.'],
  ['reservation', 'purpose'],
] as const)('journals the exhausted revisit hold for startedAt %s', async (startedAt, guidance) => {
  const repositoryId = randomUUID();
  const providerId = randomUUID();
  const taskId = randomUUID();
  const parkId = randomUUID();
  const invocation = {
    id: randomUUID(),
    startedAt,
    endedAt: new Date(),
    supersededAt: null,
    exitCode: -1,
    errorMessage: CLI_RUNNER_WAIT_HEADLINE,
  };
  const planner = {
    id: randomUUID(),
    status: 'done',
    rerunGeneration: 0,
    output: {
      claimAdmission: {
        version: 1,
        state: 'verified',
        claimWritten: true,
        sourceGeneration: 0,
        planningGeneration: 1,
      },
    },
  };
  const step = {
    id: randomUUID(),
    taskId,
    status: 'waiting_cli',
    round: 0,
    rerunGeneration: 0,
    claimWaitId: parkId,
  };
  const releaseSet = [
    {
      repositoryId,
      holderTaskId: randomUUID(),
      claimedAt: '2026-01-01 00:00:00',
      outcome: 'ended_without_landing' as const,
      landedCommit: null,
      landedBase: null,
    },
  ];
  const park = {
    id: parkId,
    planningGeneration: 1,
    resumeState: {
      version: 1,
      source: { plannerStepId: planner.id, plannerGeneration: 0, stepGeneration: 0 },
      releaseSet,
      releaseSetId: releaseSetIdentity(releaseSet),
      units: [{ kind: 'single', key: 'spec', description: 'work', estimatedFiles: [] }],
      merge: { status: 'skipped' },
      baseCommit: null,
      baseBranch: null,
      applied: false,
      revisit: {
        invocationId: startedAt === 'reservation' ? null : invocation.id,
        enqueued: startedAt !== 'reservation',
        payload: null,
        decision: null,
        failure: null,
      },
    },
  };
  let inTransaction = false;
  const purposeRows: any[] = [];
  const db = {
    query: {
      taskClaimParks: { findFirst: async () => park },
      taskSteps: {
        findFirst: async (opts: any) =>
          startedAt === 'reservation' && !opts.columns && !opts.orderBy ? step : planner,
      },
      tasks: { findFirst: async () => ({ userId: 'owner' }) },
      taskClaims: { findFirst: async () => ({}) },
      cliInvocations: { findFirst: async () => invocation },
    },
    transaction: async (work: (tx: unknown) => unknown) => {
      inTransaction = true;
      try {
        return await work(db);
      } finally {
        inTransaction = false;
      }
    },
    insert: (table: unknown) => ({
      values: (row: any) => {
        if (table === schema.taskEvents) {
          expect(inTransaction).toBe(false);
          purposeRows.push(row);
        }
        return { onConflictDoNothing: async () => {} };
      },
    }),
    execute: vi.fn(),
    select: () => ({
      from: () => ({
        where: () =>
          Object.assign([planner, step], {
            orderBy: () => ({ for: async () => [planner, step] }),
            for: async () => [{ repositoryId }],
          }),
      }),
    }),
    update: (table: unknown) => ({
      set: (patch: object) => ({
        where: () => {
          if (table === schema.taskClaimParks) Object.assign(park, patch);
          return { returning: async () => [park] };
        },
      }),
    }),
  };
  const ctx = {
    db,
    taskId,
    userId: randomUUID(),
    logger: { warn: vi.fn() },
    taskStepId: step.id,
    round: 0,
    rerunGeneration: 0,
    epoch: 0,
    throwIfCancelled: vi.fn(),
  } as unknown as StepContext;
  const stop = new Error('committed reservation');
  const advance = () =>
    advanceClaimContinuation(
      ctx,
      parkId,
      [],
      {
        providers: [],
        deps: {},
        stepDef: { metadata: { id: '07-phase-2-implement' } },
      } as unknown as AdvanceStepParams,
      {
        revisitRetryLimit: 0,
        prepareRevisit: async () => ({
          providerId,
          effort: null,
          assignedAgentIds: [],
          prompt: 'revisit',
          spec: {},
        }),
        cut: async () => {
          throw stop;
        },
      },
    );
  if (startedAt === 'reservation') {
    await expect(advance()).rejects.toBe(stop);
    expect(purposeRows).toEqual([
      expect.objectContaining({
        taskId,
        taskStepId: step.id,
        eventType: 'invocation.purpose',
        payload: expect.objectContaining({
          invocationId: park.resumeState.revisit.invocationId,
          taskStepId: step.id,
          stepId: '07-phase-2-implement',
          generation: 0,
          round: 0,
          role: 'read_only',
          providerId,
        }),
      }),
    ]);
    return;
  }
  const result = await advance();
  expect(result.status).toBe('held');
  expect(result.reason).toContain(guidance);
  expect(park.resumeState.revisit).toMatchObject({ holdReason: result.reason });
  expect((await advance()).reason).toBe(result.reason);
});
