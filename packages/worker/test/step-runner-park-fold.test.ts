import { describe, expect, it, vi, beforeEach } from 'vitest';
import { ConfigUnavailableError } from '@haive/shared';
import { CheckoutUnavailableError } from '@haive/shared/checkout-access';
import { RuntimeListingError } from '../src/sandbox/runtime-admission.js';
import { RuntimeSizingError } from '../src/sandbox/runtime-caps.js';
import { deferRuntimeRefusal } from '../src/sandbox/runtime-wait.js';
import { RedisUnavailableError } from '../src/redis.js';
import * as taskMeta from '../src/step-engine/steps/workflow/_task-meta.js';
import * as gitWorkspace from '../src/repo/git-workspace.js';
import { runAppReadyStep } from '../src/step-engine/steps/run-app/99-run-app-ready.js';
import { phase5VerifyStep } from '../src/step-engine/steps/workflow/08-phase-5-verify.js';
import type { Database } from '@haive/database';
import type { StepDefinition } from '../src/step-engine/step-definition.js';
import type { CliProviderRecord } from '../src/cli-adapters/types.js';

// The park marker (`waiting_started_at`) records the gap between a CLI invocation ending and the
// step being re-driven, so that gap bills as idle. advanceStep used to fold it only on the
// pending -> running flip, so a step resuming from `waiting_cli` — the normal CLI continuation —
// carried a LIVE marker all the way to its `ended_at` stamp. computeStepContribution counts an
// open wait only while `ended_at` is null, so stamping it silently reclassified the whole
// dispatch gap from idle back into WORK (observed: 23min of a wedged advance queue billed as
// work on 11-final-review). These tests pin the fold to the resume for both entry statuses.
//
// The module is mocked rather than asserted through the DB on purpose: foldCliParkOnResume awaits
// `update().set().where()` directly, with no `.returning()`, so the mock-DB shape used by the
// other step-runner tests would swallow the call and let a broken implementation pass.
vi.mock('../src/queues/cli-park-timing.js', () => ({
  foldCliParkOnResume: vi.fn(async () => {}),
  markCliParkBegin: vi.fn(async () => {}),
  foldAbandonedPark: vi.fn(async () => {}),
  foldOtherTaskParks: vi.fn(async () => {}),
  foldOrphanedCliParkOnBoot: vi.fn(async () => {}),
}));

vi.mock('../src/step-engine/step-context-usage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/step-engine/step-context-usage.js')>();
  return { ...actual, writeStepContextUsage: vi.fn(actual.writeStepContextUsage) };
});

const { writeStepContextUsage } = await import('../src/step-engine/step-context-usage.js');
const { foldCliParkOnResume } = await import('../src/queues/cli-park-timing.js');
const { advanceStep } = await import('../src/step-engine/step-runner.js');

interface MockState {
  taskStepRow: Record<string, unknown>;
  updates: { table: string; patch: Record<string, unknown> }[];
  rejectDoneWrite?: boolean;
}

function tableNameOf(table: unknown): string {
  if (table && typeof table === 'object') {
    const obj = table as Record<string, unknown>;
    const sym = Object.getOwnPropertySymbols(obj).find((s) => s.description === 'drizzle:Name');
    if (sym) {
      const name = obj[sym as unknown as string];
      if (typeof name === 'string') return name;
    }
  }
  return '';
}

function makeMockDb(state: MockState): Database {
  const db = {
    // `where()` is both awaitable and chainable: callers here end in `.limit()`, `.orderBy()`
    // or a bare await (writeStepContextUsage), and a shape that only answers one of those makes
    // the others throw into a best-effort catch, which reads as a passing test with a stack
    // trace in the output.
    select: () => ({
      from: (table: unknown) => {
        const rows = tableNameOf(table) === 'task_steps' ? [state.taskStepRow] : [];
        return {
          where: () => {
            const chain = Promise.resolve(rows) as Promise<unknown[]> & Record<string, unknown>;
            chain.limit = async () => rows;
            chain.for = async () => rows;
            chain.orderBy = () => ({ limit: async () => rows });
            return chain;
          },
        };
      },
    }),
    insert: () => ({ values: async () => {} }),
    update: (table: unknown) => ({
      set: (v: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            if (state.rejectDoneWrite && v.status === 'done') throw new Error('write refused');
            state.updates.push({ table: tableNameOf(table), patch: v });
            state.taskStepRow = { ...state.taskStepRow, ...v };
            return [state.taskStepRow];
          },
        }),
      }),
    }),
    // One object satisfies both callers: the cancel poller reads `status`, the form phase reads
    // autoContinue/preAnswers/repositoryId/type. The mock ignores the `columns` projection.
    query: {
      tasks: {
        findFirst: async () => ({
          id: 'task-1',
          status: 'running',
          autoContinue: true,
          preAnswers: {},
          repositoryId: null,
          type: 'env_replicate',
        }),
      },
      cliInvocations: { findFirst: async () => undefined },
      // No Retry with AI repair mark: a resumed row is post-form work.
      taskEvents: { findFirst: async () => undefined, findMany: async () => [] },
    },
  } as unknown as Database;
  return db;
}

function makeProvider(): CliProviderRecord {
  return {
    id: 'prov-1',
    userId: 'user-1',
    name: 'claude-code',
    label: 'Claude Code',
    executablePath: '/usr/bin/claude',
    authMode: 'subscription',
    enabled: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as CliProviderRecord;
}

/** Formless, LLM-less step: reaches apply() without needing a form submit or an invocation. */
function applyingStep(): StepDefinition {
  return {
    metadata: {
      id: 'park-step',
      workflowType: 'env_replicate',
      index: 0,
      title: 'park step',
      description: 'park step',
      requiresCli: false,
    },
    async apply() {
      return { ok: true };
    },
  } as unknown as StepDefinition;
}

function runParams(state: MockState) {
  return {
    db: makeMockDb(state),
    taskId: 'task-1',
    userId: 'user-1',
    repoPath: '/tmp',
    workspacePath: '/tmp',
    cliProviderId: null,
    stepDef: applyingStep(),
    providers: [makeProvider()],
    runSeq: 0, // non-null so upsertRow returns the row as-is (no self-heal update)
    deps: {
      async enqueueCliInvocation() {
        throw new Error('no CLI invocation expected');
      },
    },
  };
}

function stepRow(status: string, parked: boolean): Record<string, unknown> {
  return {
    id: 'ts-1',
    taskId: 'task-1',
    stepId: 'park-step',
    stepIndex: 0,
    round: 0,
    runSeq: 0,
    status,
    output: null,
    formSchema: null,
    formValues: null,
    detectOutput: { ready: true },
    iterations: [],
    iterationCount: 0,
    idleMs: 0,
    userActiveMs: 0,
    carriedWorkMs: 0,
    carriedIdleMs: 0,
    carriedUserActiveMs: 0,
    pauseFormOnRetry: false,
    startedAt: status === 'pending' ? null : new Date('2026-08-17T07:42:23Z'),
    endedAt: null,
    // The post-invocation park markCliParkBegin stamped when the CLI exited.
    waitingStartedAt: parked ? new Date('2026-08-17T08:03:14Z') : null,
  };
}

describe('advanceStep park fold on resume', () => {
  beforeEach(() => {
    vi.mocked(foldCliParkOnResume).mockClear();
  });

  it('folds the park when the CLI continuation resumes a waiting_cli row', async () => {
    const state: MockState = { taskStepRow: stepRow('waiting_cli', true), updates: [] };

    const result = await advanceStep(runParams(state));

    // The regression this test exists for: without the fold the marker rides to `ended_at`.
    expect(foldCliParkOnResume).toHaveBeenCalledTimes(1);
    expect(foldCliParkOnResume).toHaveBeenCalledWith(expect.anything(), 'ts-1');
    expect(result.status).toBe('done');
  });

  it.each([
    [new CheckoutUnavailableError(), /checkout/i],
    [new RuntimeSizingError('sizing failed'), /limits/i],
    [new RuntimeListingError('listing failed'), /Docker/i],
    [new ConfigUnavailableError('get'), /configuration/i],
    [new RedisUnavailableError(new Error('connection lost')), /Redis/i],
  ] as const)(
    'retries 01a with the accepted answer and the cause of the wait: %s',
    async (error, cause) => {
      const stepId = '01a-app-boot';
      const formValues = { bootCommand: 'npm run dev' };
      const state: MockState = {
        taskStepRow: { ...stepRow('running', false), stepId, formValues },
        updates: [],
      };
      const params = runParams(state);
      params.stepDef.metadata.id = stepId;
      const apply = vi
        .fn()
        .mockImplementationOnce(() => deferRuntimeRefusal(error))
        .mockResolvedValueOnce({ booted: true });
      params.stepDef.apply = apply;
      await expect(advanceStep(params)).resolves.toMatchObject({
        status: 'deferred',
        delayMs: 15_000,
      });
      expect(state.taskStepRow.statusMessage).toMatch(cause);
      expect(state.taskStepRow).toMatchObject({ status: 'running', output: null, formValues });
      await expect(advanceStep(params)).resolves.toMatchObject({
        status: 'done',
        output: { booted: true },
      });
      expect(apply).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ formValues }),
      );
    },
  );

  it('defers 99 before saving a session form on a checkout refusal', async () => {
    vi.useFakeTimers();
    const workspace = vi
      .spyOn(taskMeta, 'resolveDdevWorkspace')
      .mockRejectedValueOnce(new CheckoutUnavailableError())
      .mockResolvedValue(null);
    const git = vi.spyOn(gitWorkspace, 'gitWorkspaceStatus').mockResolvedValue('absent');
    try {
      const state: MockState = {
        taskStepRow: {
          ...stepRow('running', false),
          stepId: runAppReadyStep.metadata.id,
          detectOutput: null,
        },
        updates: [],
      };
      const params = { ...runParams(state), stepDef: runAppReadyStep as StepDefinition };
      await expect(advanceStep(params)).resolves.toMatchObject({
        status: 'deferred',
        delayMs: 15_000,
      });
      expect(state.taskStepRow).toMatchObject({
        detectOutput: null,
        formSchema: null,
        output: null,
      });
      expect(git).not.toHaveBeenCalled();
      await expect(advanceStep(params)).resolves.toMatchObject({ status: 'waiting_form' });
      expect(workspace).toHaveBeenCalledTimes(2);
    } finally {
      git.mockRestore();
      workspace.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([
    ['app smoke', false, false],
    ['initial DDEV ensure', true, false],
    ['DDEV smoke', true, true],
  ] as const)(
    'defers 08 with its accepted checks on refusal during %s',
    async (_phase, ddevMode, secondEnsure) => {
      vi.useFakeTimers();
      const workspace = vi.spyOn(taskMeta, 'resolveDdevWorkspace').mockResolvedValue(null);
      if (secondEnsure) workspace.mockResolvedValueOnce(null);
      workspace.mockRejectedValueOnce(new CheckoutUnavailableError());
      try {
        const formValues = { runTest: false, runLint: false, runTypecheck: false };
        const detectOutput = {
          workspacePath: '/repos/u/r',
          ddevMode,
          test: null,
          lint: null,
          typecheck: null,
        };
        const state: MockState = {
          taskStepRow: {
            ...stepRow('running', false),
            stepId: phase5VerifyStep.metadata.id,
            formValues,
            detectOutput,
          },
          updates: [],
        };
        const apply = vi.fn(phase5VerifyStep.apply);
        const params = {
          ...runParams(state),
          stepDef: { ...phase5VerifyStep, apply } as StepDefinition,
        };
        await expect(advanceStep(params)).resolves.toMatchObject({
          status: 'deferred',
          delayMs: 15_000,
        });
        expect(state.taskStepRow).toMatchObject({
          formValues,
          detectOutput,
          output: null,
          endedAt: null,
        });
        await expect(advanceStep(params)).resolves.toMatchObject({ status: 'done' });
        expect(apply).toHaveBeenCalledTimes(2);
        expect(apply).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({ formValues }),
        );
      } finally {
        workspace.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it('passes runtimeAdmitted false to apply when the advance took no runtime slot', async () => {
    const state: MockState = { taskStepRow: stepRow('waiting_cli', true), updates: [] };
    const params = runParams(state);
    params.stepDef.apply = async (ctx) => ({ runtimeAdmitted: ctx.runtimeAdmitted });

    const result = await advanceStep({ ...params, runtimeAdmitted: false });

    expect(result).toMatchObject({ status: 'done', output: { runtimeAdmitted: false } });
  });

  it('captures the explicit rerun generation in the apply context', async () => {
    const state: MockState = {
      taskStepRow: { ...stepRow('waiting_cli', true), rerunGeneration: 5 },
      updates: [],
    };
    const params = runParams(state);
    params.stepDef.apply = async (ctx) => {
      state.taskStepRow.rerunGeneration = 6;
      return { generation: ctx.rerunGeneration };
    };
    const result = await advanceStep(params);
    expect(result.status).toBe('done');
    if (result.status === 'done') expect(result.output).toEqual({ generation: 5 });
  });

  it('still folds on the pending -> running flip (runtime-slot park unchanged)', async () => {
    const state: MockState = { taskStepRow: stepRow('pending', true), updates: [] };

    await advanceStep(runParams(state));

    expect(foldCliParkOnResume).toHaveBeenCalledTimes(1);
    expect(foldCliParkOnResume).toHaveBeenCalledWith(expect.anything(), 'ts-1');
  });

  it('continues an entered integration dispatch through another hold, then a reset asks its entry predicate again', async () => {
    const state: MockState = {
      taskStepRow: {
        ...stepRow('pending', true),
        integrationWait: { causes: [], continuation: true },
      },
      updates: [],
    };
    const shouldRun = vi.fn(() => false);
    const params = runParams(state);
    params.stepDef = { ...applyingStep(), shouldRun } as StepDefinition;
    expect((await advanceStep(params)).status).toBe('done');
    expect(shouldRun).not.toHaveBeenCalled();
    expect(state.taskStepRow.integrationWait).toBeNull();
    // Reset/Retry clear the whole integration_wait envelope. A genuinely fresh row still asks.
    state.taskStepRow = { ...stepRow('pending', false), integrationWait: null };
    expect((await advanceStep(params)).status).toBe('skipped');
    expect(shouldRun).toHaveBeenCalledTimes(1);
  });

  it('does not fold a terminal row (short-circuit runs before the resume block)', async () => {
    for (const status of ['done', 'skipped'] as const) {
      vi.mocked(foldCliParkOnResume).mockClear();
      const state: MockState = { taskStepRow: stepRow(status, true), updates: [] };
      await advanceStep(runParams(state));
      expect(foldCliParkOnResume).not.toHaveBeenCalled();
    }
  });

  it('folds a runtime-slot park before a shouldRun skip, so the wait stays in timing', async () => {
    const state: MockState = { taskStepRow: stepRow('pending', true), updates: [] };
    const params = runParams(state);
    params.stepDef = { ...applyingStep(), shouldRun: () => false } as StepDefinition;

    const result = await advanceStep(params);

    expect(result.status).toBe('skipped');
    expect(foldCliParkOnResume).toHaveBeenCalledWith(expect.anything(), 'ts-1');
    expect(state.updates.at(-1)?.patch).toMatchObject({ status: 'skipped' });
  });
});

describe('advanceStep usage stamp across attempts', () => {
  it.each(['done', 'failed', 'skipped'] as const)(
    'finishes a reopened attempt %s without retaining the old figures',
    async (status) => {
      const oldStamp = {
        contextLeftPercent: 40,
        contextTokens: 120000,
        contextWindowSize: 200000,
        usageFiveHourPct: 25,
        usageSevenDayPct: 50,
        usageDailyPct: 75,
      };
      const state: MockState = {
        taskStepRow: { ...stepRow('pending', false), ...oldStamp },
        updates: [],
      };
      const params = runParams(state);
      if (status === 'failed') {
        params.stepDef.apply = async () => {
          throw new Error('second attempt failed');
        };
      }
      if (status === 'skipped') params.stepDef.shouldRun = () => false;
      expect((await advanceStep(params)).status).toBe(status);
      expect(state.taskStepRow).toMatchObject(
        Object.fromEntries(Object.keys(oldStamp).map((key) => [key, null])),
      );
    },
  );
});

describe('advanceStep usage completion wiring', () => {
  it('stamps the id and endedAt returned by the done write', async () => {
    vi.mocked(writeStepContextUsage).mockClear();
    const state: MockState = { taskStepRow: stepRow('waiting_cli', false), updates: [] };
    const params = runParams(state);
    const result = await advanceStep(params);
    expect(result.status).toBe('done');
    expect(result.row.endedAt).toBeInstanceOf(Date);
    expect(writeStepContextUsage).toHaveBeenCalledExactlyOnceWith(
      params.db,
      result.row.id,
      result.row.endedAt,
    );
  });
});

describe('advanceStep routing usage completion wiring', () => {
  it.each(['loop_back', 'revise', 'fixLoopOnError'] as const)(
    'stamps the completion returned by the %s branch',
    async (branch) => {
      vi.mocked(writeStepContextUsage).mockClear();
      const state: MockState = { taskStepRow: stepRow('waiting_cli', false), updates: [] };
      const params = runParams(state);
      if (branch === 'loop_back') {
        params.stepDef.restartLoop = { evaluate: () => ({ diagnosis: 'repair required' }) };
      } else if (branch === 'revise') {
        params.stepDef.reviseLoop = { evaluate: () => ({ targetStepId: 'earlier-step' }) };
      } else {
        params.stepDef.fixLoopOnError = true;
        params.stepDef.apply = async () => {
          throw new Error('repair required');
        };
      }
      const result = await advanceStep(params);
      expect(result.status).toBe(branch === 'revise' ? 'revise' : 'loop_back');
      expect(result.row.status).toBe('done');
      expect(result.row.endedAt).toBeInstanceOf(Date);
      expect(writeStepContextUsage).toHaveBeenCalledExactlyOnceWith(
        params.db,
        result.row.id,
        result.row.endedAt,
      );
    },
  );
});

it('does not stamp a fixLoopOnError completion whose done write failed', async () => {
  vi.mocked(writeStepContextUsage).mockClear();
  const state: MockState = {
    taskStepRow: stepRow('waiting_cli', false),
    updates: [],
    rejectDoneWrite: true,
  };
  const params = runParams(state);
  params.stepDef.fixLoopOnError = true;
  params.stepDef.apply = async () => {
    throw new Error('repair required');
  };
  await advanceStep(params);
  expect(state.taskStepRow.status).toBe('waiting_cli');
  expect(writeStepContextUsage).not.toHaveBeenCalled();
});
