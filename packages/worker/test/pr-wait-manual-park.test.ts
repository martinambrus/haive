import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { configService } from '@haive/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handleResult } from '../src/queues/task-queue.js';
import { stepRegistry } from '../src/step-engine/registry.js';
import { advanceStep } from '../src/step-engine/step-runner.js';
import { prWaitStep } from '../src/step-engine/steps/workflow/13-pr-wait.js';

vi.mock('../src/db.js', () => ({
  getDb: vi.fn(() => {
    throw new Error('no database in this test');
  }),
}));

// Raw SQL the fake db cannot evaluate; these rows never waited on a CLI.
vi.mock('../src/queues/cli-park-timing.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  foldCliParkOnResume: vi.fn(async () => undefined),
}));

const TASK = '00000000-0000-4000-8000-000000000001';
const USER = '00000000-0000-4000-8000-0000000000a1';
const STEP_ROW = '00000000-0000-4000-8000-0000000000b1';
const STEP = prWaitStep.metadata.id;

if (!stepRegistry.get(STEP)) stepRegistry.register(prWaitStep as never);

function setup(autoContinue: boolean, pending: boolean) {
  const fake = createFakeDb({
    modules: schema.modules,
    tasks: schema.tasks,
    taskClaims: schema.taskClaims,
    taskSteps: schema.taskSteps,
    taskEvents: schema.taskEvents,
    cliInvocations: schema.cliInvocations,
    repositories: schema.repositories,
    userStepCliPreferences: schema.userStepCliPreferences,
    taskStepCliChoices: schema.taskStepCliChoices,
  });
  fake.insert(schema.tasks, {
    id: TASK,
    userId: USER,
    type: 'workflow',
    title: 'pr wait',
    status: 'running',
    autoContinue,
    currentStepId: STEP,
    currentRound: 0,
    orchestrationEpoch: 0,
  });
  fake.insert(schema.taskSteps, {
    id: STEP_ROW,
    taskId: TASK,
    stepId: STEP,
    stepIndex: 15,
    round: 0,
    runSeq: 0,
    title: 'Pull request',
    status: 'pending',
    iterationCount: 0,
    iterations: [],
    detectOutput: {
      pending,
      prUrl: pending ? 'https://forge.example/pr/1' : null,
      prProvider: null,
      finalizeMode: null,
      worktreePath: null,
      branchName: null,
      ragUsage: { queries: [], runs: [] },
    },
  });
  const db = fake.db as unknown as Database;
  const run = async () => {
    const result = await advanceStep({
      db,
      taskId: TASK,
      userId: USER,
      repoPath: '/tmp',
      workspacePath: '/tmp',
      cliProviderId: null,
      providers: [],
      stepDef: prWaitStep as never,
      runSeq: 0,
    });
    if (result.status === 'waiting_form') {
      await handleResult(
        db,
        { taskId: TASK, userId: USER, orchestrationEpoch: 0 } as never,
        STEP,
        result,
      );
    }
    return result;
  };
  const taskStatus = () => fake.rows(schema.tasks)[0]!.status;
  return { run, taskStatus };
}

beforeEach(() => {
  vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');
});

describe('13-pr-wait task status when it parks', () => {
  it('manual mode without a PR parks as waiting_user, again on a redelivered advance', async () => {
    const t = setup(false, false);
    expect((await t.run()).status).toBe('waiting_form');
    expect(t.taskStatus()).toBe('waiting_user');
    expect((await t.run()).status).toBe('waiting_form');
    expect(t.taskStatus()).toBe('waiting_user');
  });

  it.each([
    ['manual', false],
    ['auto', true],
  ])('%s mode with a PR parks as waiting_pr', async (_n, autoContinue) => {
    const t = setup(autoContinue, true);
    expect((await t.run()).status).toBe('waiting_form');
    expect(t.taskStatus()).toBe('waiting_pr');
  });

  it('auto mode without a PR does not park', async () => {
    const t = setup(true, false);
    expect((await t.run()).status).toBe('done');
    expect(t.taskStatus()).toBe('running');
  });
});
