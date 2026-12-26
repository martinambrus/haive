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
] as const)('journals the exhausted revisit hold for startedAt %s', async (startedAt, guidance) => {
  const repositoryId = randomUUID();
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
        invocationId: invocation.id,
        enqueued: true,
        payload: null,
        decision: null,
        failure: null,
      },
    },
  };
  const db = {
    query: {
      taskClaimParks: { findFirst: async () => park },
      taskSteps: { findFirst: async () => planner },
      cliInvocations: { findFirst: async () => invocation },
    },
    transaction: (work: (tx: unknown) => unknown) => work(db),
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
    taskStepId: step.id,
    round: 0,
    rerunGeneration: 0,
    epoch: 0,
    throwIfCancelled: vi.fn(),
  } as unknown as StepContext;
  const advance = () =>
    advanceClaimContinuation(
      ctx,
      parkId,
      [],
      { providers: [], deps: {} } as unknown as AdvanceStepParams,
      { revisitRetryLimit: 0 },
    );
  const result = await advance();
  expect(result.status).toBe('held');
  expect(result.reason).toContain(guidance);
  expect(park.resumeState.revisit).toMatchObject({ holdReason: result.reason });
  expect((await advance()).reason).toBe(result.reason);
});
