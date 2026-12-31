import * as dispatcher from '../src/orchestrator/dispatcher.js';
import * as cliJobs from '../src/queues/cli-invocation-jobs.js';
import * as kbSkip from '../src/queues/kb-skip.js';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { LOG_DETAILS_ONLY } from '@haive/shared/logger';
import { REDIS_UNAVAILABLE_CODE } from '@haive/shared/constants';
import { DelayedError, UnrecoverableError, type Job } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigUnavailableError, configService, logger, TASK_JOB_NAMES } from '@haive/shared';
import {
  finishFailedStep,
  handleResult,
  holdStepAdvance,
  processTaskJob,
  resolveFixLoopGate,
  setContainerCleanupRunner,
} from '../src/queues/task-queue.js';
import { resetStepAndDownstream } from '../src/queues/_step-reset.js';
import { RevivalBusy } from '../src/queues/_revive-check.js';
import * as runList from '../src/queues/run-list.js';
import * as stepOwnership from '../src/step-engine/step-ownership.js';
import * as engine from '../src/step-engine/index.js';
import { advanceStep } from '../src/step-engine/index.js';
import { runtimeAdmission } from '../src/sandbox/runtime-admission.js';
import { PROVIDER_FATAL_HEADLINES } from '../src/queues/cli-exec/failure-class.js';
import { markModuleSchemaReady, markModuleSchemaUnready } from '../src/modules/schema-ready.js';
import { stepRegistry } from '../src/step-engine/registry.js';
import type { StepContext, StepDefinition } from '../src/step-engine/step-definition.js';
import { finishedStepResult } from '../src/step-engine/step-runner.js';
import { adversarialQaReviewStep } from '../src/step-engine/steps/workflow/08d2-adversarial-qa-review.js';
import { phase2ImplementStep } from '../src/step-engine/steps/workflow/07-phase-2-implement.js';
import { phase4ValidateStep } from '../src/step-engine/steps/workflow/07b-phase-4-validate.js';
import * as templates from '../src/step-engine/steps/env-replicate/_shared.js';
import * as taskMeta from '../src/step-engine/steps/workflow/_task-meta.js';
import * as previous from '../src/step-engine/steps/onboarding/_helpers.js';
import { gate2VerifyApprovalStep } from '../src/step-engine/steps/workflow/09-gate-2-verify-approval.js';
import * as attemptsJournal from '../src/step-engine/steps/workflow/_fix-attempts.js';
import { loadFixLoopDiagnosis } from '../src/step-engine/steps/workflow/_fix-loop.js';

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

/** Values a drizzle condition binds, in order. */
function conditionValues(node: unknown, acc: unknown[] = []): unknown[] {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const item of node) conditionValues(item, acc);
    return acc;
  }
  const obj = node as Record<string, unknown>;
  if ('value' in obj && 'encoder' in obj) acc.push(obj.value);
  const chunks = obj.queryChunks;
  if (Array.isArray(chunks)) for (const c of chunks) conditionValues(c, acc);
  return acc;
}

interface Comparison {
  column: string;
  op: string;
  values: unknown[];
}

/** Each comparison a drizzle condition makes: the column it names, its operator and the values it
 *  binds (`eq`, `ne`, `inArray` and `notInArray` alike). */
function comparisons(node: unknown, acc: Comparison[] = []): Comparison[] {
  if (!node || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const item of node) comparisons(item, acc);
    return acc;
  }
  const chunks = (node as { queryChunks?: unknown }).queryChunks;
  if (!Array.isArray(chunks)) return acc;
  const column = chunks.find(
    (c): c is { name: string } =>
      !!c && typeof c === 'object' && 'columnType' in c && typeof c.name === 'string',
  );
  const op = chunks
    .map((c) =>
      !!c && typeof c === 'object' && !('encoder' in c) && 'value' in c && Array.isArray(c.value)
        ? c.value.join('').trim()
        : '',
    )
    .find((text) => text !== '');
  if (column && op) {
    acc.push({ column: column.name, op, values: conditionValues(chunks) });
    return acc;
  }
  for (const c of chunks) comparisons(c, acc);
  return acc;
}

/** A running task at epoch 5 behind a db whose task writes land only while the epoch they name,
 *  if any, is still the task's. `onSelect` stands in for whatever the job does next. */
const h = vi.hoisted(() => {
  const state = {
    taskEpoch: 5,
    persistRows: false,
    onStepWrite: (_patch: Record<string, unknown>) => {},
    onTaskWrite: (_patch: Record<string, unknown>) => {},
    /** Reads answer empty instead of stopping the job. */
    readsAnswer: false,
    onSelect: (() => {}) as () => void,
    /** Runs once a read of the task row has answered, so a Retry can land right after one. */
    onRead: (() => {}) as () => void,
    taskWrites: [] as { epochs: unknown[]; landed: boolean }[],
    events: [] as unknown[],
    inserted: [] as { eventType?: unknown; payload?: unknown }[],
    /** What the task queue is asked to enqueue. */
    add: vi.fn(async (..._args: unknown[]) => undefined),
    /** The source row still reads as this pass's, not reset by a Retry. */
    sourceOwned: true,
    /** The task's fix-round cap; unset means the default. */
    maxFixRounds: undefined as number | undefined,
    /** What a read of the task's recorded fix requests answers. */
    requestedEvents: [] as unknown[],
    /** The task's status: a Stop fails it without moving the epoch. */
    taskStatus: 'running',
    completedAt: null as Date | null,
    /** Set to hold the task on a pause. */
    pausedAt: null as Date | null,
    /** The step row an advance reads before it runs the step. */
    existingRow: null as Record<string, unknown> | null,
    /** The row a park writes to, as upsertRow answers it. */
    parkRow: {} as Record<string, unknown>,
    /** The envelope seen under the park transaction's row lock, independent of the older snapshot. */
    currentIntegrationWait: null as null | { causes: unknown[]; continuation?: true },
    /** What the runtime-admission gate answers. */
    admission: { decision: 'admit' } as Record<string, unknown>,
    /** Reads that confirm the job still holds the task. */
    taskHolds: [] as { epochs: unknown[]; landed: boolean }[],
    /** Every patch written to a step row. */
    stepPatches: [] as Record<string, unknown>[],
    /** Every patch a task write landed. */
    landedTaskPatches: [] as Record<string, unknown>[],
    taskType: 'workflow',
    currentStepId: 'epoch-job-step',
    currentRound: 0,
    /** Set when the task's repository is gone, so the job cannot resolve the task. */
    repoGone: false,
    /** Set when the task row itself cannot be read. */
    taskReadFails: false,
    /** What a read of a step's ended runs answers, newest first. */
    endedRuns: [] as Record<string, unknown>[],
    /** Every error hint written to a step row and not rolled back. */
    hints: [] as Record<string, unknown>[],
    /** Set to fail the step's error-hint write and the usage-snapshot read. */
    hintWriteFails: false,
    snapshotReadFails: false,
    usageSnapshot: null as Record<string, unknown> | null,
    providerAuthMode: 'subscription',
    /** What the skip-first step's shouldRun answers. */
    shouldRun: (async () => true) as () => Promise<boolean>,
    /** What classifyRuntime reports for an if-serving step. */
    runtimeMode: 'none' as string,
    /** What a read of a module's row answers. */
    moduleRows: [] as { deactivatedAt: Date | null }[],
    /** What the reads after the first answer, when an admin switches the module in between. */
    laterModuleRows: null as { deactivatedAt: Date | null }[] | null,
    /** How many reads of a module's row were made. */
    moduleReads: 0,
  };
  return { state };
});

/** Whether a task write or read matches the task: every comparison it makes on the status or the
 *  epoch holds for the task as it stands. */
function taskMatches(cond: unknown): { epochs: unknown[]; landed: boolean } {
  const epochs = conditionValues(cond).filter((v) => typeof v === 'number');
  const status = h.state.taskStatus;
  const landed = comparisons(cond).every(({ column, op, values }) => {
    if (column === 'orchestration_epoch') return values[0] === h.state.taskEpoch;
    if (column === 'current_step_id') return values[0] === h.state.currentStepId;
    if (column === 'current_round') return values[0] === h.state.currentRound;
    if (column !== 'status') return true;
    if (op === '=') return values[0] === status;
    if (op === 'in') return values.includes(status);
    if (op === 'not in') return !values.includes(status);
    throw new Error(`the fake does not model status ${op}`);
  });
  return { epochs, landed };
}

const db = {
  query: {
    taskStepCliChoices: { findFirst: async () => undefined },
    userStepCliPreferences: { findFirst: async () => undefined },
    taskClaims: { findFirst: async () => undefined },
    taskClaimReleases: { findFirst: async () => undefined },
    tasks: {
      findFirst: async () => {
        if (h.state.taskReadFails) throw new Error('the task read failed');
        const task = {
          id: 'task-1',
          userId: 'user-1',
          type: h.state.taskType,
          repositoryId: 'repo-1',
          status: h.state.taskStatus,
          completedAt: h.state.completedAt,
          orchestrationEpoch: h.state.taskEpoch,
          metadata: null,
          cliProviderId: null,
          ignoreSavedStepClis: false,
          executionPath: null,
          currentStepId: h.state.currentStepId,
          currentRound: h.state.currentRound,
          maxFixRounds: h.state.maxFixRounds,
        };
        h.state.onRead();
        return task;
      },
    },
    repositories: {
      findFirst: async () =>
        h.state.repoGone ? undefined : { storagePath: '/tmp/repo', localPath: null },
    },
    cliProviders: {
      findFirst: async () => ({ name: 'claude-code', authMode: h.state.providerAuthMode }),
    },
    // The root merge fence a reopen checks: no setup row, no merge claim, no merge left open.
    taskSteps: { findFirst: async () => undefined, findMany: async () => [] },
    mergeDirClaims: { findFirst: async () => undefined },
    taskEvents: { findFirst: async () => undefined, findMany: async () => [] },
    taskTypeDefinitions: {
      findFirst: async () =>
        h.state.taskType === 'workflow' ? undefined : { runListStrategy: 'static' },
    },
  },
  select: (fields?: Record<string, unknown>) => {
    h.state.onSelect();
    if (!h.state.readsAnswer) throw new Error('the job went no further');
    return {
      // No recorded module intents in this fixture; the keyed moduleRows below are per-step gate probes.
      from: (table: unknown) =>
        Object.assign(tableNameOf(table) === 'modules' ? Promise.resolve([]) : {}, {
          where: (cond: unknown) => {
            const name = tableNameOf(table);
            // Awaited directly by some reads, cut with .limit() by others, and locked by the
            // hand-off and the park.
            return Object.assign(Promise.resolve([]), {
              limit: async () => {
                if (name === 'usage_window_snapshots' && h.state.snapshotReadFails) {
                  throw new Error('the usage snapshot read failed');
                }
                if (name === 'usage_window_snapshots' && h.state.usageSnapshot)
                  return [h.state.usageSnapshot];
                if (name === 'modules') {
                  h.state.moduleReads += 1;
                  return h.state.moduleReads > 1 && h.state.laterModuleRows
                    ? h.state.laterModuleRows
                    : h.state.moduleRows;
                }
                if (fields && 'pausedAt' in fields) {
                  return h.state.pausedAt ? [{ pausedAt: h.state.pausedAt }] : [];
                }
                if (fields && 'status' in fields && name === 'tasks') {
                  return [{ status: h.state.taskStatus }];
                }
                if (
                  name === 'task_steps' &&
                  h.state.existingRow &&
                  (!fields || (!('stepId' in fields) && 'status' in fields))
                ) {
                  return [h.state.existingRow];
                }
                return [];
              },
              for: async () => {
                if (name === 'task_steps' && fields && 'integrationWait' in fields) {
                  return h.state.sourceOwned
                    ? [{ integrationWait: h.state.currentIntegrationWait }]
                    : [];
                }
                if (name === 'usage_window_snapshots' && h.state.usageSnapshot)
                  return [h.state.usageSnapshot];
                if (name === 'modules') {
                  h.state.moduleReads += 1;
                  return h.state.moduleReads > 1 && h.state.laterModuleRows
                    ? h.state.laterModuleRows
                    : h.state.moduleRows;
                }
                if (name === 'tasks') {
                  const held = taskMatches(cond);
                  h.state.taskHolds.push(held);
                  return held.landed ? [{ id: 'task-1' }] : [];
                }
                return h.state.sourceOwned ? [{ id: 'ts-1' }] : [];
              },
              orderBy: () => {
                const rows =
                  name === 'cli_invocations' ? h.state.endedRuns : h.state.requestedEvents;
                return Object.assign(Promise.resolve(rows), { limit: async () => rows });
              },
            });
          },
        }),
    };
  },
  insert: () => ({
    values: async (v: { eventType?: unknown; payload?: unknown }) => {
      h.state.events.push(v.eventType);
      h.state.inserted.push(v);
    },
  }),
  update: (table: unknown) => ({
    set: (patch: Record<string, unknown>) => {
      if (tableNameOf(table) === 'task_steps') h.state.stepPatches.push(patch);
      if (tableNameOf(table) === 'task_steps' && 'errorHint' in patch) h.state.hints.push(patch);
      return {
        where: (cond: unknown) => ({
          then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
            const failed = tableNameOf(table) === 'task_steps' && 'errorHint' in patch;
            return (
              failed && h.state.hintWriteFails
                ? Promise.reject(new Error('the hint write failed'))
                : Promise.resolve(undefined)
            ).then(resolve, reject);
          },
          returning: async () => {
            const values = conditionValues(cond);
            // A step row written under the ownership guard lands only while the pass still owns it.
            if (tableNameOf(table) === 'task_steps') {
              if ('errorHint' in patch && h.state.hintWriteFails) {
                throw new Error('the hint write failed');
              }
              const guarded = values.includes('pending') && values.includes('skipped');
              if (guarded && !h.state.sourceOwned) return [];
              if (h.state.persistRows) {
                h.state.onStepWrite(patch);
                h.state.existingRow = { ...h.state.existingRow, ...patch };
                return [h.state.existingRow];
              }
              return [{ id: 'ts-1' }];
            }
            h.state.onTaskWrite(patch);
            const write = taskMatches(cond);
            h.state.taskWrites.push(write);
            if (write.landed) {
              h.state.landedTaskPatches.push(patch);
              if (h.state.persistRows && typeof patch.status === 'string') {
                h.state.taskStatus = patch.status;
                if (typeof patch.currentStepId === 'string')
                  h.state.currentStepId = patch.currentStepId;
              }
            }
            return write.landed ? [{ id: 'task-1' }] : [];
          },
        }),
      };
    },
  }),
  execute: async () => undefined,
  // A throw rolls back the hints the transaction wrote.
  transaction: async (fn: (tx: unknown) => unknown) => {
    const written = h.state.hints.length;
    try {
      return await fn(db);
    } catch (err) {
      h.state.hints.length = written;
      throw err;
    }
  },
};

vi.mock('../src/db.js', () => ({ getDb: () => db }));
vi.mock('../src/redis.js', () => ({
  getBullRedis: () => ({}),
  getRedis: () => ({ scan: async () => ['0', []], del: async () => 0 }),
}));
vi.mock('bullmq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('bullmq')>()),
  Queue: class {
    add(...args: unknown[]) {
      return h.state.add(...args);
    }
  },
}));
vi.mock('../src/step-engine/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/step-engine/index.js')>()),
  upsertRow: vi.fn(async () => h.state.parkRow),
}));
vi.mock('../src/sandbox/runtime-admission.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/runtime-admission.js')>()),
  runtimeAdmission: vi.fn(async () => h.state.admission),
}));
vi.mock('../src/step-engine/steps/workflow/_app-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/step-engine/steps/workflow/_app-runtime.js')>()),
  classifyRuntime: vi.fn(async () => ({ mode: h.state.runtimeMode })),
}));
vi.mock('../src/queues/_step-reset.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/queues/_step-reset.js')>()),
  resetStepAndDownstream: vi.fn(async () => ({ newEpoch: 7 })),
}));
// A task's teardown would otherwise run docker against the host: every CLI's auth volume on a
// failure, and the runners and the IDE's volume on a definitive end.
vi.mock('../src/sandbox/task-auth-volume.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/task-auth-volume.js')>()),
  findTaskAuthVolumes: async () => [],
  cleanupTaskAuthVolumes: vi.fn(async () => ({ removed: [], failed: [] })),
  syncRefreshedAuthToUserVolumes: vi.fn(async () => undefined),
}));
vi.mock('../src/sandbox/ddev-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/ddev-runner.js')>()),
  killTaskDdevRunners: vi.fn(async () => 0),
}));
vi.mock('../src/sandbox/app-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/app-runner.js')>()),
  killTaskAppRunners: vi.fn(async () => 0),
}));
vi.mock('../src/sandbox/ide-runner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/ide-runner.js')>()),
  killTaskIdeContainers: vi.fn(async () => 0),
}));
vi.mock('../src/sandbox/ollama-provision.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/ollama-provision.js')>()),
  unloadTaskOllamaCliModels: vi.fn(async () => undefined),
}));
vi.mock('@haive/shared/rag', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared/rag')>()),
  resolveTaskEmbedTarget: vi.fn(async () => null),
}));

// 07 is the fix loop's fixed re-entry target.
stepRegistry.register(gate2VerifyApprovalStep as unknown as StepDefinition);

for (const id of ['epoch-job-step', 'epoch-job-target', '07-phase-2-implement']) {
  stepRegistry.register({
    metadata: {
      id,
      workflowType: 'workflow',
      index: id === 'epoch-job-target' ? 0 : 1,
      title: id,
      description: 'a step whose job fails or revises',
      requiresCli: false,
    },
    async detect() {
      return {};
    },
    async apply() {
      return {};
    },
  } as StepDefinition);
}

// A two-step chain of a type no real step uses, so the forward walk has one successor to hand to.
for (const [id, index] of [
  ['epoch-chain-first', 0],
  ['epoch-chain-next', 1],
  ['epoch-chain-runtime', 2],
] as const) {
  stepRegistry.register({
    metadata: {
      id,
      workflowType: 'epoch_chain',
      index,
      title: id,
      description: 'a step whose successor is handed off',
      requiresCli: false,
    },
    ...(id === 'epoch-chain-runtime' ? { needsRuntime: 'ddev' } : {}),
    async detect() {
      return {};
    },
    async apply() {
      return {};
    },
  } as unknown as StepDefinition);
}

stepRegistry.register({
  metadata: {
    id: 'epoch-skip-runtime',
    workflowType: 'epoch_chain_skip',
    index: 0,
    title: 'epoch-skip-runtime',
    description: 'a runtime step that may skip itself',
    requiresCli: false,
  },
  needsRuntime: 'ddev',
  shouldRun: () => h.state.shouldRun(),
  async detect() {
    return {};
  },
  async apply() {
    return {};
  },
} as unknown as StepDefinition);

stepRegistry.register({
  metadata: {
    id: 'module.epoch-skip.runtime',
    workflowType: 'module.epoch-skip',
    index: 0,
    title: 'module.epoch-skip.runtime',
    description: 'a runtime step of a module that may skip itself',
    requiresCli: false,
  },
  needsRuntime: 'ddev',
  shouldRun: () => h.state.shouldRun(),
  async detect() {
    return {};
  },
  async apply() {
    return {};
  },
} as unknown as StepDefinition);

stepRegistry.register({
  metadata: {
    id: 'module.epoch-plain.step',
    workflowType: 'module.epoch-plain',
    index: 0,
    title: 'module.epoch-plain.step',
    description: 'a step of a module that needs no runtime',
    requiresCli: false,
  },
  async detect() {
    return {};
  },
  async apply() {
    return {};
  },
} as StepDefinition);

beforeEach(() => {
  vi.spyOn(engine, 'advanceStep').mockImplementation(async () => ({
    status: 'superseded',
    row: h.state.parkRow as never,
  }));
  vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
  vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');
});

afterEach(() => {
  h.state.taskEpoch = 5;
  h.state.persistRows = false;
  h.state.onStepWrite = () => {};
  h.state.onTaskWrite = () => {};
  h.state.readsAnswer = false;
  h.state.onSelect = () => {};
  h.state.onRead = () => {};
  h.state.taskWrites = [];
  h.state.events = [];
  h.state.inserted = [];
  h.state.add.mockClear();
  h.state.sourceOwned = true;
  h.state.maxFixRounds = undefined;
  h.state.requestedEvents = [];
  h.state.taskStatus = 'running';
  h.state.completedAt = null;
  h.state.pausedAt = null;
  h.state.existingRow = null;
  h.state.parkRow = {};
  h.state.currentIntegrationWait = null;
  h.state.admission = { decision: 'admit' };
  h.state.taskHolds = [];
  h.state.stepPatches = [];
  h.state.hints = [];
  h.state.landedTaskPatches = [];
  h.state.taskType = 'workflow';
  h.state.currentStepId = 'epoch-job-step';
  h.state.currentRound = 0;
  h.state.repoGone = false;
  h.state.taskReadFails = false;
  h.state.endedRuns = [];
  h.state.hintWriteFails = false;
  h.state.snapshotReadFails = false;
  h.state.usageSnapshot = null;
  h.state.providerAuthMode = 'subscription';
  h.state.shouldRun = async () => true;
  h.state.runtimeMode = 'none';
  h.state.moduleRows = [];
  h.state.laterModuleRows = null;
  h.state.moduleReads = 0;
  vi.restoreAllMocks();
  setContainerCleanupRunner(null);
});

describe('infrastructure failures in a task job', () => {
  const stepId = 'epoch-chain-runtime';
  const fault = (code: string) => Object.assign(new Error('opaque failure'), { code });
  const cleanup = vi.fn(async () => 0);

  beforeEach(() => {
    cleanup.mockClear();
    setContainerCleanupRunner(cleanup);
    h.state.readsAnswer = true;
    h.state.taskType = 'epoch_chain';
    h.state.currentStepId = stepId;
  });

  // These deliveries use the real runner and retain the committed step between attempts.
  function realPass(id: string) {
    vi.mocked(advanceStep).mockRestore();
    h.state.persistRows = true;
    h.state.currentStepId = id;
    const step = stepRegistry.require(id);
    h.state.existingRow = {
      id: 'ts-1',
      taskId: 'task-1',
      stepId: id,
      round: 0,
      runSeq: step.metadata.index,
      status: 'pending',
      detectOutput: null,
      formSchema: null,
      formValues: null,
      waitingStartedAt: null,
      iterationCount: 0,
    };
    return step;
  }

  it('retries a real detect pass without ending its row', async () => {
    const step = realPass(stepId);
    const error = fault('40001');
    const detect = vi.spyOn(step, 'detect');
    const apply = vi.spyOn(step, 'apply');
    detect.mockRejectedValueOnce(error);
    const advance = job();
    await expect(deliver(advance)).rejects.toBe(error);
    expect(h.state.existingRow).toMatchObject({ status: 'running' });
    expect(h.state.events).not.toContain('step.failed');
    await deliver({ ...advance, attemptsMade: 1 } as Job);
    expect(h.state.existingRow).toMatchObject({ status: 'done' });
    expect(h.state.taskStatus).toBe('completed');
    expect(detect).toHaveBeenCalledTimes(2);
    expect(apply).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'fails a side-effecting apply without replay (answered gate %s)',
    async (answered) => {
      const step = realPass(stepId);
      if (answered)
        Object.assign(h.state.existingRow!, {
          status: 'waiting_form',
          detectOutput: {},
          formSchema: { title: 'Commit', fields: [] },
          formValues: {},
        });
      const commit = vi.fn();
      const error = fault('40P01');
      vi.spyOn(step, 'apply').mockImplementation(async () => {
        commit();
        throw error;
      });
      await deliver(answered ? job({ stepId, formValues: {} }) : job());
      expect(commit).toHaveBeenCalledOnce();
      expect(h.state.existingRow).toMatchObject({ status: 'failed', errorMessage: error.message });
      expect(h.state.taskStatus).toBe('failed');
      expect(cleanup).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    'retries only the hand-off after a done write error (committed %s)',
    async (committed) => {
      const step = realPass(stepId);
      const apply = vi.spyOn(step, 'apply');
      const error = fault('40P01');
      h.state.onStepWrite = (patch) => {
        if (patch.status !== 'done') return;
        if (committed) h.state.existingRow = { ...h.state.existingRow, ...patch };
        throw error;
      };
      const advance = job();
      if (committed) {
        await expect(deliver(advance)).rejects.toBe(error);
        await deliver({ ...advance, attemptsMade: 1 } as Job);
      } else await deliver(advance);
      expect(h.state.existingRow!.status).toBe(committed ? 'done' : 'failed');
      expect(h.state.taskStatus).toBe(committed ? 'completed' : 'failed');
      expect(apply).toHaveBeenCalledOnce();
    },
  );

  it('retries a CLI park hand-off without dispatching a second run', async ({ onTestFinished }) => {
    const step = realPass(stepId);
    stepRegistry.override({
      ...step,
      attachmentContext: 'none',
      llm: { requiredCapabilities: [], toolProfile: 'none', buildPrompt: () => 'fixture' },
    });
    onTestFinished(() => stepRegistry.override(step));
    vi.spyOn(dispatcher, 'resolveTaskDispatch').mockResolvedValue({
      mode: 'cli',
      providerId: 'provider-1',
      invocation: { kind: 'cli', spec: { command: 'fixture', args: [] } },
    } as never);
    const run = { id: 'run-1', endedAt: null };
    vi.spyOn(stepOwnership, 'insertOwnedRun').mockResolvedValue(run as never);
    const enqueue = vi.spyOn(cliJobs, 'enqueueCliInvocation').mockImplementation(async () => {
      // The next delivery can see the queued invocation before it starts.
      h.state.endedRuns = [run];
    });
    const error = fault('08006');
    h.state.onTaskWrite = () => {
      if (h.state.existingRow?.status !== 'waiting_cli') return;
      h.state.onTaskWrite = () => {};
      throw error;
    };

    const advance = job();
    await expect(deliver(advance)).rejects.toBe(error);
    expect(h.state.existingRow).toMatchObject({ status: 'waiting_cli', waitingStartedAt: null });
    expect(h.state.taskStatus).toBe('running');
    await deliver({ ...advance, attemptsMade: 1 } as Job);
    expect(h.state.events).toContain('step.waiting_cli');
    expect(enqueue).toHaveBeenCalledOnce();
    expect(cleanup).not.toHaveBeenCalled();
  });

  describe.each(['START', 'ADVANCE'])('%s after apply succeeds', (kind) => {
    it.each(['open', 'unreadable', 'failed', 'done'])(
      'retries a lost hand-off only with a durable outcome (%s)',
      async (outcome) => {
        const start = kind === 'START';
        const step = realPass(start ? 'epoch-chain-first' : stepId);
        if (start) h.state.taskStatus = 'queued';
        else Object.assign(h.state.existingRow!, { status: 'waiting_cli', detectOutput: {} });
        const attempt = start ? job({}, TASK_JOB_NAMES.START) : job();
        const apply = vi.spyOn(step, 'apply');
        const writeError = fault('CONNECTION_CLOSED');
        const handoffError = fault('08006');
        h.state.onStepWrite = (patch) => {
          if (patch.status === 'done' && outcome !== 'done') throw writeError;
          if (patch.status !== 'failed' && patch.status !== 'done') return;
          vi.spyOn(db.query.tasks, 'findFirst').mockImplementationOnce(async () => {
            if (outcome === 'unreadable') failQuery(writeError);
            throw handoffError;
          });
          if (patch.status === 'failed') {
            // A lost acknowledgement makes writeEnd return the original row even on commit.
            if (outcome === 'failed') h.state.existingRow = { ...h.state.existingRow, ...patch };
            throw writeError;
          }
        };

        if (outcome === 'done' || outcome === 'failed') {
          await expect(deliver(attempt)).rejects.toBe(handoffError);
          expect(h.state.existingRow!.status).toBe(outcome);
          await deliver({ ...attempt, attemptsMade: 1 } as Job);
          expect(h.state.events).toContain(`step.${outcome}`);
        } else {
          await expect(deliver(attempt)).rejects.toBeInstanceOf(UnrecoverableError);
          expect(attempt.updateData).not.toHaveBeenCalled();
          expect(h.state.taskStatus).toBe('failed');
          expect(cleanup).toHaveBeenCalledOnce();
        }
        expect(apply).toHaveBeenCalledOnce();
      },
    );
  });

  it('fails and settles a real step once on the final attempt with its original message', async () => {
    const step = realPass(stepId);
    const error = fault('CONNECTION_CLOSED');
    const detect = vi.spyOn(step, 'detect').mockRejectedValue(error);
    const advance = job();
    for (let attemptsMade = 0; attemptsMade < 2; attemptsMade++) {
      await expect(deliver({ ...advance, attemptsMade } as Job)).rejects.toBe(error);
      expect(h.state.taskStatus).toBe('running');
      expect(cleanup).not.toHaveBeenCalled();
    }
    await deliver({ ...advance, attemptsMade: 2 } as Job);
    expect(detect).toHaveBeenCalledTimes(3);
    expect(h.state.events.filter((e) => e === 'step.failed')).toHaveLength(1);
    expect(h.state.existingRow).toMatchObject({ status: 'failed', errorMessage: error.message });
    expect(h.state.landedTaskPatches.filter((p) => p.status === 'failed')).toEqual([
      expect.objectContaining({ errorMessage: error.message }),
    ]);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('resumes a real first step in the same START budget after a failed detect', async () => {
    const first = realPass('epoch-chain-first');
    h.state.taskStatus = 'queued';
    const start = job({}, TASK_JOB_NAMES.START);
    const error = fault('40P01');
    const detect = vi.spyOn(first, 'detect').mockRejectedValueOnce(error);
    await expect(deliver(start)).rejects.toBe(error);
    expect(start.data).toMatchObject({ stepId: first.metadata.id, epoch: 5 });
    await deliver({ ...start, attemptsMade: 1 } as Job);
    expect(detect).toHaveBeenCalledTimes(2);
    expect(h.state.existingRow!.status).toBe('done');
    expect(h.state.events.filter((e) => e === 'task.running')).toHaveLength(1);
  });

  it('fails a CLI continuation whose apply throws a transient error, without replaying apply', async () => {
    const step = realPass(stepId);
    const saved = { accepted: true };
    Object.assign(h.state.existingRow!, {
      status: 'waiting_cli',
      detectOutput: {},
      formValues: saved,
    });
    const error = fault('40001');
    const apply = vi.spyOn(step, 'apply').mockRejectedValueOnce(error);
    await deliver(job());
    expect(apply).toHaveBeenCalledOnce();
    expect(h.state.existingRow).toMatchObject({ status: 'failed', errorMessage: error.message });
  });

  it('keeps failure handling while an unanswered form is still parked', async () => {
    const step = realPass(stepId);
    Object.assign(h.state.existingRow!, { status: 'waiting_form', waitingStartedAt: new Date() });
    const error = fault('40001');
    vi.spyOn(step, 'detect').mockRejectedValueOnce(error);
    await deliver(job());
    expect(h.state.existingRow).toMatchObject({ status: 'failed', errorMessage: error.message });
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('keeps loop_back for a permanent error on a real fixLoopOnError step', async () => {
    const step = realPass(stepId);
    const error = fault('23505');
    vi.spyOn(step, 'apply').mockRejectedValue(error);
    await expect(
      advanceStep({
        db: db as never,
        taskId: 'task-1',
        userId: 'user-1',
        epoch: 5,
        repoPath: '/unused',
        workspacePath: '/unused',
        cliProviderId: null,
        stepDef: { ...step, fixLoopOnError: true },
        moduleDeactivation: null,
        canRetry: true,
      }),
    ).resolves.toMatchObject({
      status: 'loop_back',
      diagnosis: error.message,
      row: { status: 'done', errorMessage: error.message },
    });
  });

  it('retries an answer sent after the task failed and lets the form reopen it', async () => {
    const advance = job({ stepId, formValues: { accepted: true } });
    h.state.taskStatus = 'failed';
    h.state.completedAt = new Date(advance.timestamp - 1);
    h.state.existingRow = { status: 'waiting_form', id: 'ts-1', round: 0 };
    const error = fault('40001');
    failQuery(error);
    await expect(deliver(advance)).rejects.toBe(error);
    await deliver({ ...advance, attemptsMade: 1 } as Job);
    expect(h.state.taskStatus).toBe('running');
    expect(advanceStep).toHaveBeenCalledWith(
      expect.objectContaining({ formValues: advance.data.formValues, epoch: 5 }),
    );
  });

  it.each([false, true])(
    'logs a retry with task identity and safe diagnosis (marked %s)',
    async (marked) => {
      const key = Object.getOwnPropertySymbols(logger).find(
        (s) => s.description === 'pino.stream',
      )!;
      const stream = (logger as unknown as Record<symbol, { write: (line: string) => void }>)[key]!;
      const lines: string[] = [];
      vi.spyOn(stream, 'write').mockImplementation((line) => {
        lines.push(line);
      });
      const error = fault('40P01');
      if (marked) Object.assign(error, { [LOG_DETAILS_ONLY]: true });
      failQuery(error);
      await expect(deliver(job())).rejects.toBe(error);
      expect(lines.map((line) => JSON.parse(line))).toContainEqual(
        expect.objectContaining({
          taskId: 'task-1',
          err: marked
            ? { type: 'Error', code: '40P01' }
            : expect.objectContaining({ message: error.message }),
        }),
      );
      if (marked) expect(lines.join('')).not.toContain(error.message);
    },
  );

  it('fails immediately on a wrapped unique violation and hides the bound values', async () => {
    const error = new DrizzleQueryError('select $1', ['private'], fault('23505'));
    failQuery(error);
    await expect(deliver(job())).rejects.toBeInstanceOf(UnrecoverableError);
    expect(h.state.landedTaskPatches).toEqual([
      expect.objectContaining({ status: 'failed', errorMessage: 'Database operation failed' }),
    ]);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  function failQuery(error: Error) {
    vi.spyOn(db, 'select').mockImplementationOnce(() => {
      throw error;
    });
  }

  function job(
    data: Record<string, unknown> = { stepId, epoch: 5 },
    name: string = TASK_JOB_NAMES.ADVANCE_STEP,
  ) {
    return {
      id: 'retry-job',
      name,
      timestamp: Date.now(),
      data: { taskId: 'task-1', userId: 'user-1', ...data },
      attemptsMade: 0,
      opts: { attempts: 3 },
      updateData: vi.fn(async function (this: Job, next: Job['data']) {
        this.data = next;
      }),
    } as unknown as Job;
  }

  // A new delivery sees the status committed by the preceding one.
  async function deliver(attempt: Job) {
    const before = h.state.landedTaskPatches.length;
    try {
      await processTaskJob(attempt, 'tok');
    } finally {
      for (const patch of h.state.landedTaskPatches.slice(before)) {
        if (typeof patch.status === 'string') h.state.taskStatus = patch.status;
      }
    }
  }

  it('completes on redelivery after the first advance query lost its connection', async () => {
    const advance = job();
    const error = fault('CONNECTION_CLOSED');
    failQuery(error);
    await expect(deliver(advance)).rejects.toBe(error);
    const firstStatus = h.state.taskStatus;
    vi.mocked(advanceStep).mockResolvedValueOnce({
      status: 'done',
      row: { id: 'ts-1', round: 0 },
      output: null,
    } as never);
    await deliver({ ...advance, attemptsMade: 1 } as Job);
    expect([firstStatus, h.state.taskStatus]).toEqual(['running', 'completed']);
    expect(advanceStep).toHaveBeenCalledOnce();
    expect(h.state.events).toContain('task.completed');
  });

  it('fails and settles once with the old message after exhausting wrapped serialization failures', async () => {
    const error = new DrizzleQueryError('select $1', ['private'], fault('40001'));
    const advance = job();
    for (let attempt = 0; attempt < 3; attempt++) {
      advance.attemptsMade = attempt;
      failQuery(error);
      await expect(deliver(advance)).rejects.toBe(error);
      expect(h.state.taskStatus).toBe(attempt < 2 ? 'running' : 'failed');
      expect(cleanup).toHaveBeenCalledTimes(attempt < 2 ? 0 : 1);
    }
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: true }]);
    expect(h.state.landedTaskPatches[0]?.errorMessage).toBe('Database operation failed');
  });

  it.each([
    '08006',
    '08P01',
    '40P01',
    '57P01',
    '57P02',
    '57P03',
    'CONNECT_TIMEOUT',
    'CONNECTION_DESTROYED',
    'CONNECTION_ENDED',
    'ECONNRESET',
    'ENOTFOUND',
    REDIS_UNAVAILABLE_CODE,
  ])('leaves the task open on %s', async (code) => {
    const error = new Error('wrapper', { cause: fault(code) });
    failQuery(error);
    await expect(deliver(job())).rejects.toBe(error);
    expect(h.state.taskWrites).toEqual([]);
    expect(cleanup).not.toHaveBeenCalled();
  });

  it('retries a typed configuration store outage', async () => {
    const error = new ConfigUnavailableError('get');
    failQuery(error);
    await expect(deliver(job())).rejects.toBe(error);
    expect(h.state.taskWrites).toEqual([]);
  });

  it.each(['23505', '57014', '08', '57P04', 'EIO'])(
    'fails immediately on %s despite misleading text',
    async (code) => {
      const error = Object.assign(new Error('CONNECTION_CLOSED 40001'), { code });
      failQuery(error);
      await expect(deliver(job())).rejects.toBeInstanceOf(UnrecoverableError);
      expect(h.state.landedTaskPatches).toEqual([
        expect.objectContaining({ status: 'failed', errorMessage: error.message }),
      ]);
      expect(cleanup).toHaveBeenCalledOnce();
    },
  );

  it.each(['Stop', 'Retry'])('drops a stamped advance after %s during backoff', async (action) => {
    // A parked answer would pass the ordinary failed-task guard without the retry check.
    const advance = job({ stepId, epoch: 5, formValues: { accepted: true } });
    h.state.existingRow = { status: 'waiting_form', id: 'ts-1', round: 0 };
    const error = fault('40P01');
    failQuery(error);
    await expect(deliver(advance)).rejects.toBe(error);
    if (action === 'Stop') {
      h.state.taskStatus = 'failed';
      h.state.completedAt = new Date(advance.timestamp + 1);
    } else h.state.taskEpoch++;
    await deliver({ ...advance, attemptsMade: 1 } as Job);
    expect(h.state.taskWrites).toEqual([]);
    expect(h.state.stepPatches).toEqual([]);
    expect(advanceStep).not.toHaveBeenCalled();
  });

  it('cannot fail an unstamped advance that never read an epoch', async () => {
    const advance = job({ stepId });
    advance.attemptsMade = 2;
    const error = fault('08006');
    vi.spyOn(db.query.tasks, 'findFirst').mockRejectedValueOnce(error);
    await expect(deliver(advance)).rejects.toBe(error);
    expect(h.state.taskWrites).toEqual([]);
  });

  it.each(['START', 'submit', 'overtaken'])(
    'closes only the owned step when the retry fence fails after %s',
    async (kind) => {
      const start = kind === 'START';
      const step = realPass(start ? 'epoch-chain-first' : stepId);
      if (start) h.state.taskStatus = 'queued';
      else Object.assign(h.state.existingRow!, { status: 'waiting_form', formValues: {} });
      const attempt = start ? job({}, TASK_JOB_NAMES.START) : job({ stepId, formValues: {} });
      const error = new DrizzleQueryError('select $1', ['private'], fault('40P01'));
      vi.spyOn(step, 'detect').mockRejectedValueOnce(error);
      vi.mocked(attempt.updateData).mockImplementationOnce(async () => {
        if (kind === 'overtaken') {
          h.state.taskEpoch++;
          h.state.existingRow!.status = 'running';
        }
        throw new Error('write refused');
      });
      await expect(deliver(attempt)).rejects.toBeInstanceOf(UnrecoverableError);
      expect(attempt.updateData).toHaveBeenCalledOnce();
      if (kind === 'overtaken') {
        expect(h.state.existingRow!.status).toBe('running');
        expect(h.state.taskStatus).toBe('running');
        expect(cleanup).not.toHaveBeenCalled();
        return;
      }
      expect(h.state.existingRow).toMatchObject({
        status: 'failed',
        errorMessage: 'Database operation failed',
        endedAt: expect.any(Date),
      });
      expect(h.state.taskStatus).toBe('failed');
      expect(cleanup).toHaveBeenCalledOnce();
    },
  );

  it('refuses an unsafe redelivery if the queue cannot save the epoch', async () => {
    const advance = job({ stepId });
    vi.mocked(advance.updateData).mockRejectedValueOnce(new Error('write refused'));
    const error = fault('08006');
    failQuery(error);
    await expect(deliver(advance)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: true }]);
    expect(h.state.landedTaskPatches[0]?.errorMessage).toBe(error.message);
  });

  it.each(['Stop', 'Retry'])('keeps an unstamped form answer out after %s', async (action) => {
    const advance = job({ stepId, formValues: { accepted: true } });
    const error = fault('40001');
    vi.spyOn(db.query.repositories, 'findFirst').mockRejectedValueOnce(error);
    await expect(deliver(advance)).rejects.toBe(error);
    expect(advance.updateData).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ epoch: 5 }),
    );
    h.state.existingRow = { status: 'waiting_form', id: 'ts-1', round: 0 };
    if (action === 'Stop') {
      h.state.taskStatus = 'failed';
      h.state.completedAt = new Date(advance.timestamp + 1);
    } else h.state.taskEpoch++;
    await deliver({ ...advance, attemptsMade: 1 } as Job);
    expect(h.state.taskWrites).toEqual([]);
    expect(h.state.stepPatches).toEqual([]);
    expect(advanceStep).not.toHaveBeenCalled();
  });

  it.each([5, 6])('only claims the queued START on its original epoch (now %i)', async (epoch) => {
    h.state.taskStatus = 'queued';
    const start = job({}, TASK_JOB_NAMES.START);
    const error = fault('57P01');
    vi.spyOn(db.query.repositories, 'findFirst').mockRejectedValueOnce(error);
    await expect(deliver(start)).rejects.toBe(error);
    expect(h.state.taskWrites).toEqual([]);
    h.state.taskEpoch = epoch;
    await deliver({ ...start, attemptsMade: 1 } as Job);
    expect(h.state.events).toEqual(epoch === 5 ? ['task.running'] : []);
    expect(advanceStep).toHaveBeenCalledTimes(epoch === 5 ? 1 : 0);
  });

  it.each([false, true])(
    'finishes a retried ADVANCE park without re-entering the form (autoSubmit %s)',
    async (autoSubmit) => {
      const step = realPass(stepId);
      const schema = {
        title: 'Review',
        fields: [],
        autoSubmit,
        submitAction: autoSubmit ? 'submit' : 'retry',
      };
      Object.assign(h.state.existingRow!, { formSchema: schema, pauseFormOnRetry: true });
      const apply = vi.spyOn(step, 'apply');
      const advance = job();
      const error = fault('40P01');
      h.state.onTaskWrite = (patch) => {
        if (patch.status === 'waiting_user') throw error;
      };
      await expect(deliver(advance)).rejects.toBe(error);
      const marker = h.state.existingRow!.waitingStartedAt;
      expect(marker).toBeInstanceOf(Date);
      expect(h.state.taskStatus).toBe('running');
      h.state.onTaskWrite = () => {};
      await deliver({ ...advance, attemptsMade: 1 } as Job);
      expect(h.state.taskStatus).toBe('waiting_user');
      expect(h.state.events).toEqual(['step.waiting_form']);
      expect(h.state.existingRow).toMatchObject({
        status: 'waiting_form',
        formSchema: schema,
        formValues: null,
        pauseFormOnRetry: false,
      });
      expect(h.state.existingRow!.waitingStartedAt).toBe(marker);
      expect(h.state.stepPatches.filter((p) => p.status === 'waiting_form')).toHaveLength(1);
      expect(apply).not.toHaveBeenCalled();
    },
  );

  it('re-enters a form parked before the retried job was queued', async () => {
    const step = realPass(stepId);
    const parkedAt = new Date(Date.now() - 60_000);
    Object.assign(h.state.existingRow!, {
      status: 'waiting_form',
      waitingStartedAt: parkedAt,
      formSchema: { title: 'Review', fields: [], autoSubmit: true, submitAction: 'submit' },
      pauseFormOnRetry: false,
    });
    const apply = vi.spyOn(step, 'apply');
    await deliver({ ...job(), attemptsMade: 1 } as Job);
    expect(apply).toHaveBeenCalledOnce();
  });

  it('finishes a claimed START form park on redelivery without replacing its marker', async () => {
    const first = realPass('epoch-chain-first');
    h.state.taskStatus = 'queued';
    h.state.existingRow!.formSchema = { title: 'Review', fields: [], submitAction: 'retry' };
    const apply = vi.spyOn(first, 'apply');
    const start = job({}, TASK_JOB_NAMES.START);
    const error = fault('40P01');
    h.state.onTaskWrite = (patch) => {
      if (patch.status === 'waiting_user') throw error;
    };
    await expect(deliver(start)).rejects.toBe(error);
    expect(h.state.existingRow).toMatchObject({
      status: 'waiting_form',
      waitingStartedAt: expect.any(Date),
    });
    const marker = h.state.existingRow!.waitingStartedAt;
    expect(h.state.taskStatus).toBe('running');
    h.state.onTaskWrite = () => {};
    await deliver({ ...start, attemptsMade: 1 } as Job);
    expect(h.state.taskStatus).toBe('waiting_user');
    expect(h.state.events).toEqual(['task.running', 'step.waiting_form']);
    expect(h.state.existingRow!.waitingStartedAt).toBe(marker);
    expect(apply).not.toHaveBeenCalled();
  });

  it.each([5, 6])('recovers a claimed START only at its original epoch (now %i)', async (epoch) => {
    h.state.taskStatus = 'queued';
    h.state.currentStepId = 'epoch-chain-first';
    const start = job({ epoch: 5 }, TASK_JOB_NAMES.START);
    const error = fault('40P01');
    vi.mocked(advanceStep)
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({
        status: 'done',
        row: { id: 'ts-1', round: 0 },
        output: null,
      } as never);
    await expect(deliver(start)).rejects.toBe(error);
    h.state.taskEpoch = epoch;
    await deliver({ ...start, attemptsMade: 1 } as Job);
    expect(h.state.events.filter((e) => e === 'task.running')).toHaveLength(1);
    expect(advanceStep).toHaveBeenCalledTimes(epoch === 5 ? 2 : 1);
    if (epoch === 5) {
      expect(h.state.add).toHaveBeenCalledWith(
        TASK_JOB_NAMES.ADVANCE_STEP,
        expect.objectContaining({ stepId: 'epoch-chain-next', epoch: 5 }),
        expect.anything(),
      );
    } else expect(h.state.add).not.toHaveBeenCalled();
  });
});

describe('a task job that fails', () => {
  it('fails nothing once a Retry moved the task on while the job ran', async () => {
    const cleanup = vi.fn(async () => 0);
    setContainerCleanupRunner(cleanup);
    // The Retry lands, bumping the epoch, just before the job throws.
    h.state.onSelect = () => {
      h.state.taskEpoch = 6;
    };
    const job = {
      id: 'job-1',
      name: TASK_JOB_NAMES.ADVANCE_STEP,
      data: { taskId: 'task-1', userId: 'user-1', stepId: 'epoch-job-step', round: 0, epoch: 5 },
      timestamp: Date.now(),
      moveToDelayed: vi.fn(async () => undefined),
    } as unknown as Job;

    await expect(processTaskJob(job, 'tok')).rejects.toThrow('the job went no further');
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: false }]);
    expect(cleanup).not.toHaveBeenCalled();
  });

  it('fails a job that carries no epoch only at the one it read the task at', async () => {
    const cleanup = vi.fn(async () => 0);
    setContainerCleanupRunner(cleanup);
    h.state.onSelect = () => {
      h.state.taskEpoch = 6;
    };
    const job = {
      id: 'job-2',
      name: TASK_JOB_NAMES.ADVANCE_STEP,
      data: { taskId: 'task-1', userId: 'user-1', stepId: 'epoch-job-step', round: 0 },
      timestamp: Date.now(),
      moveToDelayed: vi.fn(async () => undefined),
    } as unknown as Job;

    await expect(processTaskJob(job, 'tok')).rejects.toThrow('the job went no further');
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: false }]);
    expect(cleanup).not.toHaveBeenCalled();
  });
});

describe("a failed step's hand-off", () => {
  it('records the step failure even when its hint cannot be read', async () => {
    setContainerCleanupRunner(vi.fn(async () => 0));
    // Every read throws here, the hint's lookup of the step's failed runs among them.
    await expect(
      finishFailedStep(
        db as never,
        { taskId: 'task-1', orchestrationEpoch: 5 },
        'epoch-job-step',
        { id: 'ts-1' },
        'boom',
      ),
    ).resolves.toBe(true);
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: true }]);
    expect(h.state.events).toContain('step.failed');
  });

  const finish = () =>
    finishFailedStep(
      db as never,
      { taskId: 'task-1', orchestrationEpoch: 5 },
      'epoch-job-step',
      { id: 'ts-1' },
      'cli invocation failed',
    );
  const armed = () => h.state.landedTaskPatches.filter((p) => 'awaitingProviderReason' in p);
  const pollTicks = () =>
    h.state.add.mock.calls.filter((call) => call[0] !== TASK_JOB_NAMES.ADVANCE_STEP);
  const outage = (reason: 'rate_limit' | 'server_error') => {
    setContainerCleanupRunner(vi.fn(async () => 0));
    h.state.readsAnswer = true;
    // The fail write has landed by the time its teardown reads anything.
    h.state.onSelect = () => {
      h.state.taskStatus = 'failed';
    };
    h.state.endedRuns = [
      { errorMessage: `${PROVIDER_FATAL_HEADLINES[reason]}: 429`, cliProviderId: 'prov-1' },
    ];
  };

  it('arms the allowance watch though the hint write failed', async () => {
    outage('server_error');
    h.state.hintWriteFails = true;
    vi.spyOn(configService, 'get').mockResolvedValue('auto');
    await expect(finish()).resolves.toBe(true);
    expect(armed()).toEqual([expect.objectContaining({ awaitingProviderReason: 'server_error' })]);
  });

  it('arms it as if unset when its mode cannot be read', async () => {
    outage('server_error');
    vi.spyOn(configService, 'get').mockRejectedValue(new Error('config unreadable'));
    await expect(finish()).resolves.toBe(true);
    expect(armed()).toEqual([expect.objectContaining({ awaitingProviderReason: 'server_error' })]);
  });

  // Skipping the arm would lose the watch for good: nothing retries it once the task is failed. The
  // poller reads the mode on every tick, so a row armed on a guess is the safer way to be wrong.
  it('arms it as if unset when the config store is down', async () => {
    outage('server_error');
    vi.spyOn(configService, 'get').mockRejectedValue(new ConfigUnavailableError('test'));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    await expect(finish()).resolves.toBe(true);
    expect(armed()).toEqual([expect.objectContaining({ awaitingProviderReason: 'server_error' })]);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(ConfigUnavailableError) }),
      expect.any(String),
    );
  });

  it('arms nothing, and wakes no poller, once a Retry moved the task on', async () => {
    outage('server_error');
    vi.spyOn(configService, 'get').mockResolvedValue('auto');
    // The Retry is clicked on the failure while its teardown runs.
    h.state.onSelect = () => {
      h.state.taskStatus = 'queued';
      h.state.taskEpoch = 6;
    };
    await expect(finish()).resolves.toBe(true);
    expect(armed()).toEqual([]);
    expect(h.state.taskWrites.slice(1)).toEqual([{ epochs: [5], landed: false }]);
    expect(pollTicks()).toEqual([]);
  });

  const hints = () => h.state.hints;

  it('writes the outage hint on the failure it describes', async () => {
    outage('server_error');
    vi.spyOn(configService, 'get').mockResolvedValue('auto');
    await expect(finish()).resolves.toBe(true);
    expect(hints()).toEqual([
      expect.objectContaining({
        errorHint: expect.objectContaining({
          type: 'provider_unavailable',
          reason: 'server_error',
        }),
      }),
    ]);
  });

  // A Retry resets the row, and its reset clears a hint written before it but not one after.
  it('writes no outage hint once a Retry moved the task on', async () => {
    outage('server_error');
    vi.spyOn(configService, 'get').mockResolvedValue('auto');
    h.state.onSelect = () => {
      h.state.taskStatus = 'queued';
      h.state.taskEpoch = 6;
    };
    await expect(finish()).resolves.toBe(true);
    expect(hints()).toEqual([]);
  });

  it.each(['rate_limit', 'server_error'] as const)(
    'API-key Claude arms only the server-error watch (%s)',
    async (reason) => {
      outage(reason);
      h.state.providerAuthMode = 'api_key';
      h.state.snapshotReadFails = true;
      vi.spyOn(configService, 'get').mockResolvedValue('notify');
      await expect(finish()).resolves.toBe(true);
      expect(armed()).toHaveLength(reason === 'server_error' ? 1 : 0);
      expect(pollTicks()).toHaveLength(reason === 'server_error' ? 1 : 0);
    },
  );

  it.each(['error', 'needs_reconnect', 'ok'])(
    'captures reset times only from ok snapshots (%s)',
    async (status) => {
      outage('rate_limit');
      vi.spyOn(configService, 'get').mockResolvedValue('notify');
      const reset = new Date(Date.now() + 3_600_000);
      h.state.usageSnapshot = {
        status,
        fetchedAt: new Date(),
        fiveHourPct: 100,
        fiveHourResetAt: reset,
      };
      await expect(finish()).resolves.toBe(true);
      expect(armed()).toEqual([
        expect.objectContaining({
          awaitingProviderReason: 'rate_limit',
          allowanceResetAt: status === 'ok' ? reset : null,
        }),
      ]);
    },
  );

  it('arms without a reset from a stale ok snapshot', async () => {
    outage('rate_limit');
    vi.spyOn(configService, 'get').mockResolvedValue('notify');
    h.state.usageSnapshot = {
      status: 'ok',
      fetchedAt: new Date(Date.now() - 13 * 60_000 - 1),
      fiveHourPct: 100,
      fiveHourResetAt: new Date(0),
    };
    await expect(finish()).resolves.toBe(true);
    expect(armed()).toEqual([
      expect.objectContaining({ awaitingProviderReason: 'rate_limit', allowanceResetAt: null }),
    ]);
  });

  const refusal = (detail: string, endedAt = new Date(Date.now() - 30_000)) => {
    outage('rate_limit');
    h.state.endedRuns = [
      {
        errorMessage: `${PROVIDER_FATAL_HEADLINES.rate_limit}: (LLM blocked by rate limit (${detail}))`,
        cliProviderId: 'prov-1',
        endedAt,
      },
    ];
    vi.spyOn(configService, 'get').mockResolvedValue('notify');
  };
  const exhausted = (fiveHourResetAt: Date) => ({
    status: 'ok',
    fetchedAt: new Date(),
    fiveHourPct: 100,
    fiveHourResetAt,
  });

  it('A1 arms with the reset the refusal stated when there is no reading', async () => {
    const reset = new Date(Date.now() + 3_600_000);
    refusal(`five_hour, resets ${reset.toISOString()}`);
    await expect(finish()).resolves.toBe(true);
    expect(armed()).toEqual([expect.objectContaining({ allowanceResetAt: reset })]);
  });

  it('A2 ignores an exhausted window that reset before the refusal', async () => {
    refusal('five_hour, no reset time reported');
    h.state.usageSnapshot = exhausted(new Date(Date.now() - 60_000));
    await expect(finish()).resolves.toBe(true);
    expect(armed()).toEqual([expect.objectContaining({ allowanceResetAt: null })]);
  });

  it('A4 keeps a window reset that passed between the refusal and the arm', async () => {
    refusal('five_hour, no reset time reported', new Date(Date.now() - 600_000));
    const reset = new Date(Date.now() - 60_000);
    h.state.usageSnapshot = exhausted(reset);
    await expect(finish()).resolves.toBe(true);
    expect(armed()).toEqual([expect.objectContaining({ allowanceResetAt: reset })]);
  });

  it("A3 does not stand another window's reset in for the refused limit", async () => {
    refusal('seven_day_opus, org_level_disabled');
    h.state.usageSnapshot = exhausted(new Date(Date.now() + 3_600_000));
    await expect(finish()).resolves.toBe(true);
    expect(armed()).toEqual([expect.objectContaining({ allowanceResetAt: null })]);
  });

  it('arms it with no reset time when the usage snapshot cannot be read', async () => {
    outage('rate_limit');
    h.state.snapshotReadFails = true;
    vi.spyOn(configService, 'get').mockResolvedValue('auto');
    await expect(finish()).resolves.toBe(true);
    expect(armed()).toEqual([
      expect.objectContaining({ awaitingProviderReason: 'rate_limit', allowanceResetAt: null }),
    ]);
  });
});

/** The context resolveTaskContext builds for a workflow task: the run-list fields a fix round's
 *  target is looked up in. */
const workflowTaskContext = (stepId = 'epoch-job-step') => ({
  taskId: 'task-1',
  userId: 'user-1',
  orchestrationEpoch: 5,
  workflowType: 'workflow',
  runListStrategy: 'static',
  runListSnapshot: ['epoch-job-target', stepId, '07-phase-2-implement'],
});

describe('off-list fix target reset protection', () => {
  it.each(['loop_back', 'continue'])(
    'refuses %s if its second run list omits the target',
    async (route) => {
      h.state.readsAnswer = true;
      const ctx = workflowTaskContext();
      const steps = await runList.buildRunList(ctx as never, db as never);
      const target = '07-phase-2-implement';
      const list = vi
        .spyOn(runList, 'buildRunList')
        .mockResolvedValueOnce(steps)
        .mockResolvedValueOnce(steps.filter((step) => step.metadata.id !== target));
      vi.mocked(resetStepAndDownstream).mockClear();
      try {
        const gate = { id: 'ts-1', stepId: 'epoch-job-step', round: 0 };
        const attempt =
          route === 'continue'
            ? resolveFixLoopGate(db as never, ctx as never, gate as never, 'continue', 0, '')
            : handleResult(db as never, ctx as never, gate.stepId, {
                status: 'loop_back',
                row: gate,
                sourceStepId: gate.stepId,
                diagnosis: 'defect',
                uncapped: true,
              } as never);
        await expect(attempt).rejects.toMatchObject({ ids: [target] });
        expect(vi.mocked(resetStepAndDownstream)).not.toHaveBeenCalled();
        expect(h.state.add).not.toHaveBeenCalled();
      } finally {
        list.mockRestore();
      }
    },
  );

  it('refuses revise by the registered target name before reset or enqueue when the run list omits it', async () => {
    h.state.readsAnswer = true;
    const ctx = workflowTaskContext();
    const target = 'epoch-job-target';
    expect(stepRegistry.require(target).metadata.id).toBe(target);
    const steps = await runList.buildRunList(ctx as never, db as never);
    const list = vi
      .spyOn(runList, 'buildRunList')
      .mockResolvedValueOnce(steps.filter((step) => step.metadata.id !== target));
    vi.mocked(resetStepAndDownstream).mockClear();
    try {
      await expect(
        handleResult(db as never, ctx as never, 'epoch-job-step', {
          status: 'revise',
          row: { id: 'ts-1', round: 0 },
          sourceStepId: 'epoch-job-step',
          targetStepId: target,
        } as never),
      ).rejects.toMatchObject({ ids: [target] });
      expect(vi.mocked(resetStepAndDownstream)).not.toHaveBeenCalled();
      expect(h.state.add).not.toHaveBeenCalled();
      expect(h.state.events).toEqual([]);
      expect(h.state.taskWrites).toEqual([]);
    } finally {
      list.mockRestore();
    }
  });
});

describe('a job that resets steps itself', () => {
  const revise = {
    status: 'revise',
    row: { id: 'ts-1', round: 0 },
    sourceStepId: 'epoch-job-step',
    targetStepId: 'epoch-job-target',
  };
  // Uncapped, as a person's reject is, so no round cap or oscillation check stands in the way.
  const loopBack = {
    status: 'loop_back',
    row: { id: 'ts-1', round: 0 },
    diagnosis: 'a defect',
    sourceStepId: 'epoch-job-step',
    uncapped: true,
  };

  it('delays a busy revise reset without spending an attempt, then re-drives the saved verdict', async () => {
    vi.useFakeTimers();
    const source = stepRegistry.require('epoch-job-step');
    const evaluate = vi.fn((output: unknown) =>
      (output as { rejected?: boolean })?.rejected ? { targetStepId: 'epoch-job-target' } : null,
    );
    stepRegistry.override({ ...source, reviseLoop: { evaluate } });
    h.state.readsAnswer = true;
    h.state.existingRow = {
      id: 'ts-1',
      stepId: source.metadata.id,
      round: 0,
      status: 'done',
      endedAt: new Date(),
      output: { rejected: true },
      errorMessage: null,
      formValues: null,
    };
    const reset = vi.mocked(resetStepAndDownstream);
    reset.mockClear();
    const busy = new RevivalBusy(Object.assign(new Error('opaque'), { code: '55P03' }));
    reset.mockRejectedValueOnce(busy).mockImplementationOnce(async () => {
      h.state.taskEpoch = 7;
      return { downstreamReset: 1, newEpoch: 7 };
    });
    const job = {
      id: 'busy-revise',
      name: TASK_JOB_NAMES.ADVANCE_STEP,
      data: { taskId: 'task-1', userId: 'user-1', stepId: source.metadata.id, round: 0, epoch: 5 },
      timestamp: Date.now(),
      opts: { attempts: 1 },
      attemptsMade: 0,
      moveToDelayed: vi.fn(async () => undefined),
    };
    try {
      // BullMQ's DelayedError follows moveToDelayed without counting a failed attempt.
      await expect(processTaskJob(job as unknown as Job, 'tok')).rejects.toBeInstanceOf(
        DelayedError,
      );
      expect(job.moveToDelayed).toHaveBeenCalledExactlyOnceWith(Date.now() + 30_000, 'tok');
      expect(job.attemptsMade).toBe(0);
      expect(reset).toHaveBeenCalledTimes(1);
      expect(h.state.taskWrites).toEqual([]);
      expect(h.state.events).toEqual([]);
      expect(h.state.add).not.toHaveBeenCalled();
      expect(h.state.currentStepId).toBe(source.metadata.id);
      expect(h.state.existingRow.status).toBe('done');

      await vi.advanceTimersByTimeAsync(30_000);
      await expect(processTaskJob(job as unknown as Job, 'tok')).resolves.toBeUndefined();
      expect(reset).toHaveBeenCalledTimes(2);
      expect(reset.mock.calls.map((call) => call.slice(1, 5))).toEqual([
        ['task-1', 'epoch-job-target', 1, 5],
        ['task-1', 'epoch-job-target', 1, 5],
      ]);
      expect(evaluate.mock.calls).toEqual([[{ rejected: true }], [{ rejected: true }]]);
      expect(advanceStep).not.toHaveBeenCalled();
      expect(h.state.landedTaskPatches).toEqual([
        expect.objectContaining({
          status: 'running',
          currentStepId: 'epoch-job-target',
          currentRound: 1,
        }),
      ]);
      expect(h.state.events).toEqual(['step.revise']);
      expect(h.state.add).toHaveBeenCalledTimes(1);
      expect(h.state.add.mock.lastCall?.[1]).toMatchObject({
        stepId: 'epoch-job-target',
        round: 1,
        epoch: 7,
      });
      expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
      expect(job.attemptsMade).toBe(0);
    } finally {
      stepRegistry.override(source);
      reset.mockReset().mockResolvedValue({ downstreamReset: 0, newEpoch: 7 });
      vi.useRealTimers();
    }
  });

  it('keeps the original epoch when the revise transaction throws', async () => {
    const ctx = workflowTaskContext();
    // The reset rolls back with the failed handoff, so the job retains its original epoch.
    await expect(
      handleResult(db as never, ctx as never, 'epoch-job-step', revise as never),
    ).rejects.toThrow('the job went no further');
    expect(ctx.orchestrationEpoch).toBe(5);
  });

  it('hands nothing off when its reset finds the task moved on', async () => {
    vi.mocked(resetStepAndDownstream).mockResolvedValueOnce('superseded');
    const ctx = { ...workflowTaskContext(), executionContract: null };
    // Resolving at all shows it stopped before the task writes that follow a reset.
    await handleResult(db as never, ctx as never, 'epoch-job-step', revise as never);
    expect(vi.mocked(resetStepAndDownstream)).toHaveBeenLastCalledWith(
      db,
      'task-1',
      'epoch-job-target',
      1,
      5,
      false,
      ['ts-1'],
      ctx.executionContract,
    );
    expect(ctx.orchestrationEpoch).toBe(5);
  });

  it('enters no fix round when a Retry moved the task on after its reset', async () => {
    h.state.readsAnswer = true;
    // A new round has no row to reset, so the reset takes no swap; the Retry lands while the job
    // counts the rounds already spent, after the hand-off's own epoch check.
    h.state.onSelect = () => {
      h.state.taskEpoch = 6;
    };
    vi.mocked(resetStepAndDownstream).mockResolvedValueOnce(null);
    const ctx = workflowTaskContext();
    await handleResult(db as never, ctx as never, 'epoch-job-step', loopBack as never);
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: false }]);
    // No round recorded as requested or started, and nothing queued for it.
    expect(h.state.events).toEqual([]);
    expect(h.state.add).not.toHaveBeenCalled();
  });

  it('resets the ordered batch before locking the source and re-reading the pointer', async () => {
    h.state.readsAnswer = true;
    vi.mocked(resetStepAndDownstream).mockClear();
    const reset = vi.mocked(resetStepAndDownstream).mockResolvedValueOnce(null);
    const lock = vi.spyOn(stepOwnership, 'lockOwnedStep');
    const read = vi.spyOn(db.query.tasks, 'findFirst');
    try {
      const ctx = workflowTaskContext();
      await handleResult(db as never, ctx as never, 'epoch-job-step', loopBack as never);
      expect(reset).toHaveBeenLastCalledWith(
        db,
        'task-1',
        '07-phase-2-implement',
        1,
        5,
        false,
        ['ts-1'],
        undefined,
      );
      expect(lock).toHaveBeenCalledExactlyOnceWith(db, 'ts-1');
      expect(reset.mock.invocationCallOrder.at(-1)).toBeLessThan(lock.mock.invocationCallOrder[0]!);
      expect(lock.mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder.at(-1)!);
      expect(h.state.add.mock.lastCall?.[1]).toMatchObject({ round: 1, epoch: 5 });
    } finally {
      lock.mockRestore();
      read.mockRestore();
    }
  });

  it('enters no fix round once a Retry reset its source step, whatever the epoch', async () => {
    h.state.readsAnswer = true;
    // The Retry has written the steps and not yet the task, so the epoch still matches.
    h.state.sourceOwned = false;
    vi.mocked(resetStepAndDownstream).mockClear();
    vi.mocked(resetStepAndDownstream).mockResolvedValueOnce(null);
    const ctx = workflowTaskContext();
    await handleResult(db as never, ctx as never, 'epoch-job-step', loopBack as never);
    expect(vi.mocked(resetStepAndDownstream)).toHaveBeenLastCalledWith(
      db,
      'task-1',
      '07-phase-2-implement',
      1,
      5,
      false,
      ['ts-1'],
      undefined,
    );
    expect(h.state.taskWrites).toEqual([]);
    expect(h.state.events).toEqual([]);
    expect(h.state.add).not.toHaveBeenCalled();
  });

  it('enters and records the fix round while the task is still at its epoch', async () => {
    h.state.readsAnswer = true;
    vi.mocked(resetStepAndDownstream).mockResolvedValueOnce(null);
    const ctx = workflowTaskContext();
    await handleResult(db as never, ctx as never, 'epoch-job-step', loopBack as never);
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: true }]);
    expect(h.state.events).toEqual(['step.loop_back', 'fix_loop.requested', 'fix_loop.started']);
    expect(h.state.add).toHaveBeenCalledTimes(1);
    expect(h.state.add.mock.lastCall?.[1]).toMatchObject({ round: 1, epoch: 5 });
  });

  it('hands a revise nothing once a Retry moved the task on after its reset', async () => {
    h.state.readsAnswer = true;
    vi.mocked(resetStepAndDownstream).mockImplementationOnce(async () => {
      h.state.taskEpoch = 7;
      return { downstreamReset: 0, newEpoch: 7 };
    });
    // The Retry lands after the job's own reset, while it reads where to point the task.
    h.state.onSelect = () => {
      h.state.taskEpoch = 8;
    };
    const ctx = workflowTaskContext();
    await handleResult(db as never, ctx as never, 'epoch-job-step', revise as never);
    expect(h.state.taskWrites).toEqual([{ epochs: [7], landed: false }]);
    expect(h.state.add).not.toHaveBeenCalled();
  });

  it('hands a revise off at the epoch its own reset moved the task to', async () => {
    h.state.readsAnswer = true;
    vi.mocked(resetStepAndDownstream).mockImplementationOnce(async () => {
      h.state.taskEpoch = 7;
      return { downstreamReset: 0, newEpoch: 7 };
    });
    const ctx = workflowTaskContext();
    await handleResult(db as never, ctx as never, 'epoch-job-step', revise as never);
    expect(h.state.taskWrites).toEqual([{ epochs: [7], landed: true }]);
    expect(h.state.add).toHaveBeenCalledTimes(1);
    expect(h.state.add.mock.lastCall?.[1]).toMatchObject({ round: 1, epoch: 7 });
  });

  it('enters no fix round when its reset finds the task moved on', async () => {
    h.state.readsAnswer = true;
    vi.mocked(resetStepAndDownstream).mockResolvedValueOnce('superseded');
    const ctx = workflowTaskContext();
    await handleResult(db as never, ctx as never, 'epoch-job-step', loopBack as never);
    const call = vi.mocked(resetStepAndDownstream).mock.lastCall!;
    expect(call[3]).toBe(1);
    expect(call[4]).toBe(5);
    expect(ctx.orchestrationEpoch).toBe(5);
    // The reset refused, so neither the pointer nor the task moved, and no round was recorded as
    // requested or started.
    expect(h.state.taskWrites).toEqual([]);
    expect(h.state.events).toEqual([]);
  });
});

describe('the fix request a loop_back records', () => {
  const GUIDANCE = 'Validate each finding against the code before you act on it.';
  const ctx = () => workflowTaskContext();
  const loopBack = (over: Record<string, unknown> = {}) => ({
    status: 'loop_back',
    row: { id: 'ts-1', round: 0 },
    diagnosis: 'a defect',
    sourceStepId: 'epoch-job-step',
    ...over,
  });
  const requested = () =>
    h.state.inserted
      .filter((v) => v.eventType === 'fix_loop.requested')
      .map((v) => v.payload as Record<string, unknown>);

  it('carries the guidance of the verdict on the normal path', async () => {
    h.state.readsAnswer = true;
    vi.mocked(resetStepAndDownstream).mockResolvedValueOnce(null);
    await handleResult(
      db as never,
      ctx() as never,
      'epoch-job-step',
      loopBack({ guidance: GUIDANCE }) as never,
    );
    expect(h.state.events).toEqual(['step.loop_back', 'fix_loop.requested', 'fix_loop.started']);
    expect(requested()).toEqual([
      expect.objectContaining({ diagnosis: 'a defect', round: 1, guidance: GUIDANCE }),
    ]);
    h.state.inserted = [];
    vi.mocked(resetStepAndDownstream).mockResolvedValueOnce(null);
    await handleResult(db as never, ctx() as never, 'epoch-job-step', loopBack() as never);
    expect(requested()).toHaveLength(1);
    expect('guidance' in requested()[0]!).toBe(false);
  });

  it('carries the guidance of the verdict on the round-cap park', async () => {
    h.state.readsAnswer = true;
    h.state.maxFixRounds = 0;
    await handleResult(
      db as never,
      ctx() as never,
      'epoch-job-step',
      loopBack({ guidance: GUIDANCE }) as never,
    );
    expect(h.state.events).toContain('fix_loop.escalated');
    expect(requested()).toEqual([expect.objectContaining({ round: 1, guidance: GUIDANCE })]);
    h.state.inserted = [];
    await handleResult(db as never, ctx() as never, 'epoch-job-step', loopBack() as never);
    expect('guidance' in requested()[0]!).toBe(false);
  });

  const parkedSections = () => {
    const park = h.state.stepPatches.filter((p) => p.status === 'waiting_form').at(-1);
    return (park?.formSchema as { infoSections: { title: string; body: string }[] }).infoSections;
  };
  const GUIDANCE_TITLE = 'Instructions Haive gave the fixer';

  it('puts the guidance of the verdict in the form the round-cap park shows', async () => {
    h.state.readsAnswer = true;
    h.state.maxFixRounds = 0;
    await handleResult(
      db as never,
      ctx() as never,
      'epoch-job-step',
      loopBack({ guidance: GUIDANCE }) as never,
    );
    expect(parkedSections().map((s) => s.title)).toEqual(['Latest diagnosis', GUIDANCE_TITLE]);
    expect(parkedSections().at(-1)?.body).toBe(GUIDANCE);
    h.state.stepPatches = [];
    await handleResult(db as never, ctx() as never, 'epoch-job-step', loopBack() as never);
    expect(parkedSections().map((s) => s.title)).toEqual(['Latest diagnosis']);
  });

  it('puts the guidance of both sides in the form the oscillation park shows', async () => {
    h.state.currentRound = 2;
    const GUIDANCE_B = 'Treat the other check as authoritative on naming.';
    const events = (guidance?: string) => [
      { payload: { diagnosis: 'a defect', sourceStepId: 'epoch-job-step', round: 1 } },
      {
        payload: {
          diagnosis: 'a different defect',
          sourceStepId: 'another-step',
          round: 2,
          ...(guidance ? { guidance } : {}),
        },
      },
    ];
    const repeated = (over: Record<string, unknown> = {}) =>
      loopBack({ row: { id: 'ts-1', round: 2 }, ...over });
    h.state.readsAnswer = true;
    h.state.requestedEvents = events(GUIDANCE_B);
    await handleResult(
      db as never,
      ctx() as never,
      'epoch-job-step',
      repeated({ guidance: GUIDANCE }) as never,
    );
    expect(h.state.events).toContain('fix_loop.oscillation_detected');
    expect(parkedSections()).toHaveLength(4);
    expect(parkedSections().slice(2)).toEqual([
      expect.objectContaining({ title: `${GUIDANCE_TITLE} (epoch-job-step)`, body: GUIDANCE }),
      expect.objectContaining({ title: `${GUIDANCE_TITLE} (another-step)`, body: GUIDANCE_B }),
    ]);
    h.state.stepPatches = [];
    await handleResult(db as never, ctx() as never, 'epoch-job-step', repeated() as never);
    expect(parkedSections().slice(2)).toEqual([
      expect.objectContaining({ title: `${GUIDANCE_TITLE} (another-step)`, body: GUIDANCE_B }),
    ]);
    h.state.stepPatches = [];
    h.state.requestedEvents = events();
    await handleResult(db as never, ctx() as never, 'epoch-job-step', repeated() as never);
    expect(parkedSections()).toHaveLength(2);
  });

  it('carries the guidance of the verdict on the oscillation park', async () => {
    h.state.currentRound = 2;
    h.state.readsAnswer = true;
    h.state.requestedEvents = [
      { payload: { diagnosis: 'a defect', sourceStepId: 'epoch-job-step', round: 1 } },
      { payload: { diagnosis: 'a different defect', sourceStepId: 'another-step', round: 2 } },
    ];
    const repeated = (over: Record<string, unknown> = {}) =>
      loopBack({ row: { id: 'ts-1', round: 2 }, ...over });
    await handleResult(
      db as never,
      ctx() as never,
      'epoch-job-step',
      repeated({ guidance: GUIDANCE }) as never,
    );
    expect(h.state.events).toContain('fix_loop.oscillation_detected');
    expect(requested()).toEqual([expect.objectContaining({ round: 3, guidance: GUIDANCE })]);
    h.state.inserted = [];
    await handleResult(db as never, ctx() as never, 'epoch-job-step', repeated() as never);
    expect('guidance' in requested()[0]!).toBe(false);
  });

  describe('a diagnosis a step stored before it fenced its agent text', () => {
    const QA = '08d2-adversarial-qa-review';
    const stored = {
      decision: 'fix',
      diagnosis: 'Fix these findings:\n- sqli in src/a.ts',
      selectedCount: 1,
      waivedCount: 0,
    };
    const rowOf = (stepId: string, output: unknown) => ({ id: 'ts-1', round: 0, stepId, output });
    const recordedThrough = async (
      stepDef: StepDefinition,
      output: unknown,
    ): Promise<Record<string, unknown>> => {
      const result = await finishedStepResult(
        {} as never,
        'task-1',
        stepDef,
        rowOf(stepDef.metadata.id, output) as never,
      );
      expect(result.status).toBe('loop_back');
      h.state.readsAnswer = true;
      vi.mocked(resetStepAndDownstream).mockResolvedValueOnce(null);
      await handleResult(db as never, ctx() as never, 'epoch-job-step', result as never);
      return requested()[0]!;
    };
    const readBack = async (payload: Record<string, unknown>) => {
      const eventsDb = {
        select: () => ({ from: () => ({ where: () => ({ orderBy: async () => [{ payload }] }) }) }),
      };
      return loadFixLoopDiagnosis({
        db: eventsDb,
        taskId: 'task-1',
        round: 1,
      } as unknown as StepContext);
    };

    it('is recorded unmarked and read back as machine text', async () => {
      const payload = await recordedThrough(adversarialQaReviewStep as never, stored);
      expect(payload).toMatchObject({ sourceStepId: QA, round: 1 });
      expect('machineFenced' in payload).toBe(false);
      expect('unfencedLegacy' in payload).toBe(false);
      expect((await readBack(payload))?.marked).toBe(false);
    });

    it('is recorded marked when the output says it was fenced', async () => {
      const payload = await recordedThrough(adversarialQaReviewStep as never, {
        ...stored,
        diagnosisFenced: true,
      });
      expect(payload.machineFenced).toBe(true);
      expect((await readBack(payload))?.marked).toBe(true);
    });

    it('is recorded marked for the gate-2 reject and the fix-loop gate as before', async () => {
      const gate2 = await recordedThrough(gate2VerifyApprovalStep as never, {
        decision: 'reject',
        feedback: 'the button does nothing',
      });
      expect(gate2).toMatchObject({
        sourceStepId: '09-gate-2-verify-approval',
        machineFenced: true,
      });
    });

    it('is recorded unmarked on the round-cap and oscillation parks too', async () => {
      const result = await finishedStepResult(
        {} as never,
        'task-1',
        adversarialQaReviewStep as never,
        rowOf(QA, stored) as never,
      );
      h.state.readsAnswer = true;
      h.state.maxFixRounds = 0;
      await handleResult(db as never, ctx() as never, 'epoch-job-step', {
        ...result,
        uncapped: false,
      } as never);
      expect(h.state.events).toContain('fix_loop.escalated');
      expect('machineFenced' in requested()[0]!).toBe(false);
      h.state.inserted = [];
      h.state.events = [];
      h.state.maxFixRounds = undefined;
      h.state.requestedEvents = [
        { payload: { diagnosis: stored.diagnosis, sourceStepId: QA, round: 1 } },
        { payload: { diagnosis: 'a different defect', sourceStepId: 'another-step', round: 2 } },
      ];
      h.state.currentRound = 2;
      await handleResult(db as never, ctx() as never, 'epoch-job-step', {
        ...result,
        row: { id: 'ts-1', round: 2 },
        uncapped: false,
      } as never);
      expect(h.state.events).toContain('fix_loop.oscillation_detected');
      expect('machineFenced' in requested()[0]!).toBe(false);
    });
  });

  describe('when a person answers the gate with a directive', () => {
    const gate = { id: 'ts-1', stepId: 'epoch-job-step', round: 1 };
    const priorRow = (over: Record<string, unknown>) => ({
      payload: { diagnosis: 'a defect', sourceStepId: 'epoch-job-step', round: 2, ...over },
    });

    it("lays it over the diagnosis of the round and carries that row's guidance, if it had any", async () => {
      h.state.readsAnswer = true;
      const answer = () =>
        resolveFixLoopGate(
          db as never,
          ctx() as never,
          gate as never,
          'continue',
          1,
          'use the other flag',
        );
      h.state.requestedEvents = [priorRow({ guidance: GUIDANCE })];
      await answer();
      const [directive] = requested();
      expect(directive).toMatchObject({
        sourceStepId: 'fix-loop-gate',
        round: 2,
        guidance: GUIDANCE,
      });
      expect(directive!.machineFenced).toBe(true);
      expect(String(directive!.diagnosis)).toContain('use the other flag');
      expect(String(directive!.diagnosis)).toContain('a defect');
      h.state.inserted = [];
      h.state.requestedEvents = [priorRow({})];
      await answer();
      expect(requested()).toHaveLength(1);
      expect('guidance' in requested()[0]!).toBe(false);
    });
  });
});

describe('a hand-off that a Retry overtakes after its epoch check', () => {
  const ctx = () => ({
    taskId: 'task-1',
    userId: 'user-1',
    orchestrationEpoch: 5,
    workflowType: 'epoch_chain',
  });
  /** The run list a task that can re-enter implementation holds. */
  const withFixTarget = <T extends object>(c: T) => ({
    ...c,
    runListStrategy: 'static',
    runListSnapshot: ['epoch-chain-first', '07-phase-2-implement'],
  });
  const row = { id: 'ts-1', round: 0 };
  const retryLands = () => {
    h.state.taskEpoch = 6;
  };

  it.each(['refused', 'moved', 'database'])('handles skipped 01e cleanup when %s', async (mode) => {
    h.state.readsAnswer = true;
    const stepId = '01e-external-kb-sync';
    h.state.currentStepId = mode === 'moved' ? 'another' : stepId;
    const def = runList.requireTaskStep(ctx() as never, 'epoch-chain-first');
    const resolve = vi.spyOn(runList, 'requireTaskStep').mockReturnValueOnce(def);
    const kb = await import('../src/step-engine/steps/workflow/_kb-commit.js');
    const Refusal = kb.KnowledgeRevertError;
    const err =
      mode === 'database'
        ? Object.assign(new Error('unavailable'), { code: '57P01' })
        : new Refusal('mine.md');
    const cleanup = vi.spyOn(kbSkip, 'revertSkippedKnowledge').mockRejectedValueOnce(err);
    try {
      const result = handleResult(db as never, ctx() as never, stepId, {
        status: 'skipped',
        row: { ...row, stepId, status: 'skipped', rerunGeneration: 2 },
      } as never);
      if (mode === 'database') await expect(result).rejects.toMatchObject({ cause: err });
      else await result;
      expect(h.state.add).not.toHaveBeenCalled();
      if (mode === 'refused') {
        expect(h.state.stepPatches).toContainEqual(
          expect.objectContaining({
            status: 'failed',
            errorMessage: 'mine.md',
            errorHint: { type: 'knowledge_overlap' },
          }),
        );
        expect(h.state.landedTaskPatches).toContainEqual(
          expect.objectContaining({ status: 'failed' }),
        );
      } else expect(h.state.taskWrites).toEqual([]);
    } finally {
      cleanup.mockRestore();
      resolve.mockRestore();
    }
  });

  it('holds a skipped 01e hand-off until its knowledge cleanup owns the task', async () => {
    h.state.readsAnswer = true;
    const def = runList.requireTaskStep(ctx() as never, 'epoch-chain-first');
    const resolve = vi.spyOn(runList, 'requireTaskStep').mockReturnValueOnce(def);
    const cleanup = vi.spyOn(kbSkip, 'revertSkippedKnowledge').mockResolvedValueOnce(false);
    try {
      await handleResult(db as never, ctx() as never, '01e-external-kb-sync', {
        status: 'skipped',
        row,
      } as never);
      expect(cleanup).toHaveBeenCalledWith(db, ctx(), row);
      expect(h.state.add).not.toHaveBeenCalled();
      expect(h.state.taskWrites).toEqual([]);
    } finally {
      cleanup.mockRestore();
      resolve.mockRestore();
    }
  });

  it('hands the successor off at the epoch the job holds', async () => {
    h.state.readsAnswer = true;
    await handleResult(db as never, ctx() as never, 'epoch-chain-first', {
      status: 'done',
      row,
      output: null,
    } as never);
    expect(h.state.taskWrites.at(-1)).toEqual({ epochs: [5], landed: true });
    expect(h.state.add).toHaveBeenCalledTimes(1);
    expect(h.state.add.mock.lastCall?.[1]).toMatchObject({
      stepId: 'epoch-chain-next',
      epoch: 5,
    });
  });

  it('hands no successor off once a Retry moved the task on', async () => {
    h.state.readsAnswer = true;
    h.state.onSelect = retryLands;
    await handleResult(db as never, ctx() as never, 'epoch-chain-first', {
      status: 'done',
      row,
      output: null,
    } as never);
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: false }]);
    expect(h.state.add).not.toHaveBeenCalled();
  });

  it('hands no successor off once a Stop failed the task', async () => {
    h.state.readsAnswer = true;
    // A Stop fails the task without moving the epoch.
    h.state.onSelect = () => {
      h.state.taskStatus = 'failed';
    };
    await handleResult(db as never, ctx() as never, 'epoch-chain-first', {
      status: 'done',
      row,
      output: null,
    } as never);
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: false }]);
    expect(h.state.add).not.toHaveBeenCalled();
  });

  it('completes nothing, and releases nothing, once a Stop failed the task', async () => {
    h.state.readsAnswer = true;
    h.state.onRead = () => {
      h.state.taskStatus = 'failed';
    };
    const cleanup = vi.fn(async () => 0);
    setContainerCleanupRunner(cleanup);
    // The chain's last step, so its hand-off is the task's completion.
    await handleResult(db as never, ctx() as never, 'epoch-chain-runtime', {
      status: 'done',
      row,
      output: null,
    } as never);
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: false }]);
    expect(cleanup).not.toHaveBeenCalled();
  });

  it('completes even when loading the measurement journal fails', async () => {
    h.state.readsAnswer = true;
    vi.spyOn(attemptsJournal, 'loadAttempts').mockRejectedValueOnce(
      new Error('measurement failed'),
    );
    await expect(
      handleResult(db as never, ctx() as never, 'epoch-chain-runtime', {
        status: 'done',
        row,
        output: null,
      } as never),
    ).resolves.toBeUndefined();
    expect(h.state.landedTaskPatches).toContainEqual(
      expect.objectContaining({ status: 'completed' }),
    );
  });

  it('drops final attempt scoring when a Stop wins after the epoch check', async () => {
    h.state.readsAnswer = true;
    h.state.onRead = () => {
      h.state.taskStatus = 'failed';
    };
    h.state.requestedEvents = [
      {
        eventType: 'fix_loop.attempt',
        payload: {
          version: 1,
          key: '07:0',
          round: 0,
          state: 'unstated',
          rootCause: '',
          rootCauseId: null,
          change: '',
          targets: [],
        },
      },
    ];
    const cleanup = vi.fn(async () => 0);
    setContainerCleanupRunner(cleanup);
    await expect(
      handleResult(db as never, ctx() as never, 'epoch-chain-runtime', {
        status: 'done',
        row,
        output: null,
      } as never),
    ).resolves.toBeUndefined();
    expect(cleanup).not.toHaveBeenCalled();
    expect(h.state.landedTaskPatches).toEqual([]);
    expect(h.state.events).not.toContain('fix_loop.attempt_scored');
  });

  it('marks a stopped task running on no parked run', async () => {
    h.state.readsAnswer = true;
    h.state.onRead = () => {
      h.state.taskStatus = 'failed';
    };
    await handleResult(db as never, ctx() as never, 'epoch-chain-first', {
      status: 'waiting_cli',
      row,
    } as never);
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: false }]);
    expect(h.state.events).not.toContain('step.waiting_cli');
  });

  it('releases what a task a Stop failed holds once the pass it stopped lets go', async () => {
    h.state.readsAnswer = true;
    h.state.taskStatus = 'failed';
    const cleanup = vi.fn(async () => 0);
    setContainerCleanupRunner(cleanup);
    await handleResult(db as never, ctx() as never, 'epoch-chain-first', {
      status: 'superseded',
      row,
    } as never);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('releases nothing for a pass a Retry or a Skip replaced', async () => {
    h.state.readsAnswer = true;
    const cleanup = vi.fn(async () => 0);
    setContainerCleanupRunner(cleanup);
    await handleResult(db as never, ctx() as never, 'epoch-chain-first', {
      status: 'superseded',
      row,
    } as never);
    expect(cleanup).not.toHaveBeenCalled();
  });

  it('parks the task on no form once a Retry moved it on', async () => {
    h.state.readsAnswer = true;
    h.state.onSelect = retryLands;
    await handleResult(db as never, ctx() as never, 'epoch-chain-first', {
      status: 'waiting_form',
      row,
      formSchema: {},
    } as never);
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: false }]);
    expect(h.state.events).not.toContain('step.waiting_form');
  });

  it('marks the task running on no parked run once a Retry moved it on', async () => {
    h.state.readsAnswer = true;
    // Straight after the hand-off's own epoch check, which is the task read it makes.
    h.state.onRead = retryLands;
    await handleResult(db as never, ctx() as never, 'epoch-chain-first', {
      status: 'waiting_cli',
      row,
    } as never);
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: false }]);
    expect(h.state.events).not.toContain('step.waiting_cli');
  });

  it('raises no round-cap gate on a task a Retry moved on', async () => {
    h.state.currentStepId = 'epoch-chain-first';
    h.state.currentRound = 0;
    h.state.readsAnswer = true;
    h.state.maxFixRounds = 0;
    h.state.onSelect = retryLands;
    const capped = {
      status: 'loop_back',
      row,
      diagnosis: 'a defect',
      sourceStepId: 'epoch-chain-first',
    };
    await handleResult(db as never, ctx() as never, 'epoch-chain-first', capped as never);
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: false }]);
    expect(h.state.events).not.toContain('fix_loop.escalated');
  });

  it('raises no oscillation gate on a task a Retry moved on', async () => {
    h.state.currentStepId = 'epoch-chain-first';
    h.state.currentRound = 2;
    h.state.readsAnswer = true;
    h.state.onSelect = retryLands;
    // The same complaint two rounds back, and another step's between them.
    h.state.requestedEvents = [
      { payload: { diagnosis: 'a defect', sourceStepId: 'epoch-chain-first', round: 1 } },
      { payload: { diagnosis: 'a different defect', sourceStepId: 'another-step', round: 2 } },
    ];
    const repeated = {
      status: 'loop_back',
      row: { id: 'ts-1', round: 2 },
      diagnosis: 'a defect',
      sourceStepId: 'epoch-chain-first',
    };
    await handleResult(db as never, ctx() as never, 'epoch-chain-first', repeated as never);
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: false }]);
    expect(h.state.events).not.toContain('fix_loop.oscillation_detected');
    expect(h.state.events).toContain('fix_loop.requested');
  });

  describe('resolving the fix-loop gate', () => {
    // These gates enter a new round with no row for the shared reset to find.
    beforeEach(() => vi.mocked(resetStepAndDownstream).mockResolvedValue(null));
    afterEach(() =>
      vi.mocked(resetStepAndDownstream).mockResolvedValue({ downstreamReset: 0, newEpoch: 7 }),
    );
    const gate = { id: 'ts-1', stepId: 'epoch-chain-first', round: 1 };

    describe('says why it applied nothing', () => {
      let warn: ReturnType<typeof vi.spyOn>;
      beforeEach(() => {
        warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      });
      afterEach(() => {
        warn.mockRestore();
      });
      const resolve = (action: string, c: object = ctx()) =>
        resolveFixLoopGate(db as never, c as never, gate as never, action, 1, '');

      it('abort, once a Retry took the gate row', async () => {
        h.state.readsAnswer = true;
        h.state.sourceOwned = false;
        await resolve('abort');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]?.[0]).toMatchObject({
          stepId: 'epoch-chain-first',
          action: 'abort',
          reason: 'row_not_owned',
        });
      });

      it('accept, once a Retry took the gate row', async () => {
        h.state.readsAnswer = true;
        h.state.sourceOwned = false;
        await resolve('accept');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]?.[0]).toMatchObject({
          stepId: 'epoch-chain-first',
          action: 'accept',
          reason: 'row_not_owned',
        });
      });

      it.each(['accept', 'continue'])(
        '%s, once the task moved to a newer epoch',
        async (action) => {
          h.state.readsAnswer = true;
          h.state.onSelect = retryLands;
          await resolve(action, withFixTarget(ctx()));
          expect(warn).toHaveBeenCalledTimes(1);
          expect(warn.mock.calls[0]?.[0]).toMatchObject({
            stepId: 'epoch-chain-first',
            action,
            reason: 'task_moved',
          });
        },
      );

      it('continue, with no routable target', async () => {
        h.state.readsAnswer = true;
        await resolve('continue');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]?.[0]).toMatchObject({
          stepId: 'epoch-chain-first',
          action: 'continue',
          reason: 'no_routable_target',
        });
      });

      it.each(['accept', 'continue'])('says nothing for a landed %s', async (action) => {
        h.state.readsAnswer = true;
        await resolve(action, withFixTarget(ctx()));
        expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: true }]);
        expect(warn).not.toHaveBeenCalled();
      });
    });

    it('resolves nothing once a Retry reset the gate', async () => {
      h.state.readsAnswer = true;
      h.state.sourceOwned = false;
      await resolveFixLoopGate(db as never, ctx() as never, gate as never, 'accept', 1, '');
      expect(h.state.events).toEqual([]);
      expect(h.state.taskWrites).toEqual([]);
      expect(h.state.add).not.toHaveBeenCalled();
    });

    it('hands an accepted chain off only at the epoch the job holds', async () => {
      h.state.readsAnswer = true;
      h.state.onSelect = retryLands;
      await resolveFixLoopGate(db as never, ctx() as never, gate as never, 'accept', 1, '');
      expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: false }]);
      expect(h.state.add).not.toHaveBeenCalled();
    });

    it('re-enters implementation only at the epoch the job holds', async () => {
      h.state.readsAnswer = true;
      h.state.onSelect = retryLands;
      await resolveFixLoopGate(
        db as never,
        withFixTarget(ctx()) as never,
        gate as never,
        'continue',
        1,
        '',
      );
      expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: false }]);
      expect(h.state.add).not.toHaveBeenCalled();
    });

    it('reopens a task that failed while its gate waited, answering accept', async () => {
      h.state.readsAnswer = true;
      h.state.taskStatus = 'failed';
      const failedCtx = { ...ctx(), status: 'failed' };
      await resolveFixLoopGate(db as never, failedCtx as never, gate as never, 'accept', 1, '');
      expect(h.state.taskWrites.at(-1)).toEqual({ epochs: [5], landed: true });
      expect(h.state.add.mock.lastCall?.[1]).toMatchObject({ stepId: 'epoch-chain-next' });
    });

    it('reopens a task that failed while its gate waited, answering continue', async () => {
      h.state.readsAnswer = true;
      h.state.taskStatus = 'failed';
      const failedCtx = { ...ctx(), status: 'failed' };
      await resolveFixLoopGate(
        db as never,
        withFixTarget(failedCtx) as never,
        gate as never,
        'continue',
        1,
        '',
      );
      expect(h.state.taskWrites.at(-1)).toEqual({ epochs: [5], landed: true });
      expect(h.state.add.mock.lastCall?.[1]).toMatchObject({ stepId: '07-phase-2-implement' });
    });

    it.each(['draining', 'maintenance'])(
      'reopens nothing, and writes nothing, for a task that failed while its gate waited when the system is %s under the transaction',
      async (state) => {
        h.state.readsAnswer = true;
        h.state.taskStatus = 'failed';
        vi.spyOn(configService, 'getFresh').mockResolvedValue(state);
        const failedCtx = { ...ctx(), status: 'failed' };

        for (const [action, target] of [
          ['accept', failedCtx],
          ['continue', withFixTarget(failedCtx)],
        ] as const) {
          await expect(
            resolveFixLoopGate(db as never, target as never, gate as never, action, 1, ''),
          ).rejects.toMatchObject({ name: 'NewWorkHeld' });
        }

        expect(h.state.taskWrites).toEqual([]);
        expect(h.state.add).not.toHaveBeenCalled();
      },
    );

    it.each(['draining', 'maintenance'])(
      'closes no gate and records no answer for a task that failed while its gate waited when the system is %s under the transaction',
      async (state) => {
        h.state.readsAnswer = true;
        h.state.taskStatus = 'failed';
        vi.spyOn(configService, 'getFresh').mockResolvedValue(state);
        const failedCtx = { ...ctx(), status: 'failed' };

        for (const [action, target] of [
          ['accept', failedCtx],
          ['continue', withFixTarget(failedCtx)],
        ] as const) {
          await expect(
            resolveFixLoopGate(
              db as never,
              target as never,
              gate as never,
              action,
              1,
              'use the other flag',
            ),
          ).rejects.toMatchObject({ name: 'NewWorkHeld' });
        }

        expect(h.state.stepPatches).toEqual([]);
        expect(h.state.inserted).toEqual([]);
      },
    );

    it('completes a task that failed while its last gate waited, answering accept', async () => {
      h.state.readsAnswer = true;
      h.state.taskStatus = 'failed';
      const cleanup = vi.fn(async () => 0);
      setContainerCleanupRunner(cleanup);
      const lastGate = { ...gate, stepId: 'epoch-chain-runtime' };
      const failedCtx = { ...ctx(), status: 'failed' };
      await resolveFixLoopGate(db as never, failedCtx as never, lastGate as never, 'accept', 1, '');
      // The completion lands; bookkeeping after it writes the task again.
      expect(h.state.taskWrites).toContainEqual({ epochs: [5], landed: true });
      expect(cleanup).toHaveBeenCalledTimes(1);
    });

    it('leaves a task a Stop failed during the answer stopped', async () => {
      h.state.readsAnswer = true;
      // Running when the job picked it up, so the answer is not what reopens it.
      h.state.onSelect = () => {
        h.state.taskStatus = 'failed';
      };
      await resolveFixLoopGate(
        db as never,
        withFixTarget(ctx()) as never,
        gate as never,
        'continue',
        1,
        '',
      );
      expect(h.state.taskWrites.at(-1)).toEqual({ epochs: [5], landed: false });
      expect(h.state.add).not.toHaveBeenCalled();
    });

    it('re-enters implementation at the next round while the task is still at its epoch', async () => {
      h.state.readsAnswer = true;
      await resolveFixLoopGate(
        db as never,
        withFixTarget(ctx()) as never,
        gate as never,
        'continue',
        1,
        '',
      );
      expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: true }]);
      expect(h.state.add.mock.lastCall?.[1]).toMatchObject({
        stepId: '07-phase-2-implement',
        round: 2,
        epoch: 5,
      });
    });
  });
});

describe('a park or a step start that a Retry or a Stop overtakes', () => {
  const job = (stepId: string, extra: Record<string, unknown> = {}) => {
    // Every hand-off points the task at a step before it queues the step's advance.
    h.state.currentStepId = stepId;
    return {
      id: 'job-park',
      name: TASK_JOB_NAMES.ADVANCE_STEP,
      data: { taskId: 'task-1', userId: 'user-1', stepId, round: 0, epoch: 5, ...extra },
      timestamp: Date.now(),
      moveToDelayed: vi.fn(async () => undefined),
    } as unknown as Job;
  };
  const unparked = {
    id: 'ts-1',
    status: 'pending',
    waitingStartedAt: null,
    startedAt: null,
    endedAt: null,
    idleMs: 0,
    userActiveMs: 0,
    carriedWorkMs: 0,
    carriedIdleMs: 0,
    carriedUserActiveMs: 0,
  };
  // The first read after the job picked the task up, so the job's own epoch check has passed.
  const retryLands = () => {
    h.state.taskEpoch = 6;
  };
  const stopLands = () => {
    h.state.taskStatus = 'failed';
  };
  const parkQueued = (delay: number) => {
    expect(h.state.add).toHaveBeenCalledTimes(1);
    expect(h.state.add.mock.lastCall?.[1]).toMatchObject({ stepId: expect.any(String), epoch: 5 });
    expect(h.state.add.mock.lastCall?.[2]).toMatchObject({ delay });
  };

  it('retries skipped knowledge cleanup through the processor without failing the task', async () => {
    h.state.readsAnswer = true;
    const stepId = '01e-external-kb-sync';
    const def = stepRegistry.require('epoch-chain-first');
    const resolve = vi.spyOn(runList, 'resolveTaskStep').mockReturnValue(def);
    const requireStep = vi.spyOn(runList, 'requireTaskStep').mockReturnValue(def);
    const err = Object.assign(new Error('unavailable'), { code: '57P01' });
    const cleanup = vi
      .spyOn(kbSkip, 'revertSkippedKnowledge')
      .mockRejectedValueOnce(err)
      .mockResolvedValueOnce(false);
    h.state.existingRow = { ...unparked, stepId, status: 'skipped', round: 0, rerunGeneration: 2 };
    const advance = job(stepId);
    advance.opts = { attempts: 2 };
    try {
      await expect(processTaskJob(advance, 'tok')).rejects.toBe(err);
      expect(cleanup).toHaveBeenCalledOnce();
      expect(h.state.landedTaskPatches).not.toContainEqual(
        expect.objectContaining({ status: 'failed' }),
      );
      expect(h.state.add).not.toHaveBeenCalled();
      advance.attemptsMade = 1;
      await processTaskJob(advance, 'tok');
      expect(cleanup).toHaveBeenCalledTimes(2);
    } finally {
      cleanup.mockRestore();
      requireStep.mockRestore();
      resolve.mockRestore();
    }
  });

  describe('on a pause', () => {
    afterEach(() => {
      // Every case here wrote its park, so none of them passes by never parking at all.
      expect(
        h.state.stepPatches.some((p) => String(p.statusMessage ?? '').startsWith('Paused')),
      ).toBe(true);
    });
    it('parks without copying a stale integration envelope after a reset', async () => {
      h.state.readsAnswer = true;
      h.state.pausedAt = new Date();
      h.state.parkRow = { ...unparked, integrationWait: { causes: [], continuation: true } };
      await processTaskJob(job('epoch-chain-first'), 'tok');
      expect(h.state.taskWrites.at(-1)).toEqual({ epochs: [5], landed: true });
      // Pause owns neither the current cause nor the entry decision. Omitting this column
      // preserves a same-epoch reset's NULL rather than writing the stale snapshot back.
      for (const patch of h.state.stepPatches) expect(patch).not.toHaveProperty('integrationWait');
      parkQueued(30_000);
    });

    it('parks nothing once a Retry moved the task on', async () => {
      h.state.readsAnswer = true;
      h.state.pausedAt = new Date();
      h.state.parkRow = unparked;
      h.state.onSelect = retryLands;
      await processTaskJob(job('epoch-chain-first'), 'tok');
      expect(h.state.taskWrites.at(-1)).toEqual({ epochs: [5], landed: false });
      expect(h.state.add).not.toHaveBeenCalled();
    });

    it('parks nothing once a Stop failed the task', async () => {
      h.state.readsAnswer = true;
      h.state.pausedAt = new Date();
      h.state.parkRow = unparked;
      h.state.onSelect = stopLands;
      await processTaskJob(job('epoch-chain-first'), 'tok');
      expect(h.state.taskWrites.at(-1)).toEqual({ epochs: [5], landed: false });
      expect(h.state.add).not.toHaveBeenCalled();
    });

    it('re-parks a step already parked only while the job still holds the task', async () => {
      h.state.readsAnswer = true;
      h.state.pausedAt = new Date();
      // Already parked, and the task points at it, so the tick only confirms its hold.
      h.state.parkRow = { ...unparked, waitingStartedAt: new Date() };
      h.state.onSelect = retryLands;
      await processTaskJob(job('epoch-job-step'), 'tok');
      expect(h.state.taskHolds).toEqual([{ epochs: [5], landed: false }]);
      expect(h.state.add).not.toHaveBeenCalled();
    });

    it('keeps a parked step polling while the job holds the task', async () => {
      h.state.readsAnswer = true;
      h.state.pausedAt = new Date();
      h.state.parkRow = { ...unparked, waitingStartedAt: new Date() };
      await processTaskJob(job('epoch-job-step'), 'tok');
      expect(h.state.taskHolds).toEqual([{ epochs: [5], landed: true }]);
      parkQueued(30_000);
    });
  });

  describe('on the runtime pool', () => {
    afterEach(() => {
      // Every case here reached the gate, so none of them passes by never parking at all.
      expect(vi.mocked(runtimeAdmission)).toHaveBeenCalled();
      vi.mocked(runtimeAdmission).mockClear();
    });
    const full = {
      decision: 'park',
      position: 1,
      waiting: 1,
      busyMb: 1,
      budgetMb: 1,
      myWeightMb: 1,
    };

    it('parks the step and keeps polling while the job holds the task', async () => {
      h.state.readsAnswer = true;
      h.state.admission = full;
      h.state.parkRow = unparked;
      await processTaskJob(job('epoch-chain-runtime'), 'tok');
      expect(h.state.taskWrites.at(-1)).toEqual({ epochs: [5], landed: true });
      parkQueued(15_000);
    });

    it('explains an unknown RAM budget while polling for runtime admission', async () => {
      h.state.readsAnswer = true;
      h.state.admission = { ...full, waiting: 0, unreadable: true, sizingFailed: true };
      h.state.parkRow = unparked;
      await processTaskJob(job('epoch-chain-runtime'), 'tok');
      const park = h.state.stepPatches.find((p) => p.waitingStartedAt instanceof Date);
      expect(park?.statusMessage).toMatch(/runtime limits could not be read/i);
      expect(park?.statusMessage).toMatch(/step will retry automatically/i);
      expect(park?.statusMessage).toMatch(/admin.*worker log or.*runtime settings/i);
      parkQueued(15_000);
    });

    it('identifies a failed Docker listing while polling for runtime admission', async () => {
      h.state.readsAnswer = true;
      h.state.admission = { ...full, waiting: 0, unreadable: true, listingFailed: true };
      h.state.parkRow = unparked;
      await processTaskJob(job('epoch-chain-runtime'), 'tok');
      const park = h.state.stepPatches.find((p) => p.waitingStartedAt instanceof Date);
      expect(String(park?.statusMessage)).toMatch(/Docker/);
      parkQueued(15_000);
    });

    it('says the runtime limits cannot be read, not that the pool is full, when admission is unreadable', async () => {
      h.state.readsAnswer = true;
      h.state.admission = { ...full, waiting: 0, unreadable: true };
      h.state.parkRow = unparked;
      await processTaskJob(job('epoch-chain-runtime'), 'tok');
      const park = h.state.stepPatches.find((p) => p.waitingStartedAt instanceof Date);
      expect(String(park?.statusMessage)).toMatch(/configuration store/i);
      expect(String(park?.statusMessage)).not.toMatch(/free runtime slot/i);
      parkQueued(15_000);
    });

    it('parks nothing once a Retry moved the task on', async () => {
      h.state.readsAnswer = true;
      h.state.admission = full;
      h.state.parkRow = unparked;
      h.state.onSelect = retryLands;
      await processTaskJob(job('epoch-chain-runtime'), 'tok');
      expect(h.state.taskWrites.at(-1)).toEqual({ epochs: [5], landed: false });
      expect(h.state.add).not.toHaveBeenCalled();
    });

    it('re-parks a step already parked only while the job still holds the task', async () => {
      h.state.readsAnswer = true;
      h.state.admission = full;
      // Already parked, and the task points at it, so the tick only confirms its hold.
      h.state.parkRow = { ...unparked, waitingStartedAt: new Date() };
      h.state.onSelect = retryLands;
      await processTaskJob(job('epoch-chain-runtime'), 'tok');
      expect(h.state.taskHolds).toEqual([{ epochs: [5], landed: false }]);
      expect(h.state.add).not.toHaveBeenCalled();
    });
  });

  describe('on a module schema setup', () => {
    const stepId = 'module.epoch-plain.step';
    const on = [{ deactivatedAt: null }];
    const off = [{ deactivatedAt: new Date() }];
    const unready = () => {
      markModuleSchemaUnready('epoch-plain');
      h.state.moduleRows = on;
    };
    const waitingRow = (status: string) => ({ ...unparked, stepId, round: 0, status });
    const parkPatches = () =>
      h.state.stepPatches.filter((p) => /schema is being set up/.test(String(p.statusMessage)));
    afterEach(() => {
      markModuleSchemaReady('epoch-plain');
    });

    it('parks a fresh step, polling every 5 s, and runs nothing while the job holds the task', async () => {
      h.state.readsAnswer = true;
      h.state.parkRow = unparked;
      const shouldRun = vi.fn(async () => true);
      h.state.shouldRun = shouldRun;
      unready();
      await processTaskJob(job(stepId), 'tok');
      expect(parkPatches()).toHaveLength(1);
      expect(parkPatches()[0]).toMatchObject({
        status: 'pending',
        waitingStartedAt: expect.any(Date),
        statusMessage: expect.stringMatching(/epoch-plain.*schema is being set up/),
      });
      expect(h.state.taskWrites.at(-1)).toEqual({ epochs: [5], landed: true });
      expect(h.state.add).toHaveBeenCalledTimes(1);
      expect(h.state.add.mock.lastCall?.[0]).toBe(TASK_JOB_NAMES.ADVANCE_STEP);
      expect(h.state.add.mock.lastCall?.[1]).toMatchObject({ stepId, epoch: 5 });
      expect(h.state.add.mock.lastCall?.[2]).toMatchObject({ delay: 5_000 });
      expect(vi.mocked(advanceStep)).not.toHaveBeenCalled();
      expect(vi.mocked(runtimeAdmission)).not.toHaveBeenCalled();
      expect(shouldRun).not.toHaveBeenCalled();
    });

    it('re-parks a schema wait using current integration state without resetting its marker', async () => {
      h.state.readsAnswer = true;
      h.state.parkRow = {
        ...unparked,
        waitingStartedAt: new Date(),
        integrationWait: { causes: [], continuation: true },
      };
      h.state.currentIntegrationWait = null; // The pending CLI reset committed after the snapshot.
      unready();
      await processTaskJob(job(stepId), 'tok');
      expect(parkPatches()).toHaveLength(1);
      expect(Object.keys(parkPatches()[0]!).sort()).toEqual([
        'integrationWait',
        'providerWaitProviderId',
        'statusMessage',
        'updatedAt',
      ]);
      expect(parkPatches()[0]?.integrationWait).toBeNull();
      expect(parkPatches()[0]?.providerWaitProviderId).toBeNull();
      expect(h.state.taskHolds).toEqual([{ epochs: [5], landed: true }]);
      parkQueued(5_000);
    });

    it.each([
      ['a Retry', retryLands],
      ['a Stop', stopLands],
    ])('parks nothing once %s overtook the advance', async (_l, overtake) => {
      h.state.readsAnswer = true;
      h.state.parkRow = unparked;
      h.state.onSelect = overtake;
      unready();
      await processTaskJob(job(stepId), 'tok');
      expect(parkPatches()).toHaveLength(1);
      expect(h.state.taskWrites.at(-1)).toEqual({ epochs: [5], landed: false });
      expect(h.state.add).not.toHaveBeenCalled();
    });

    it('lets a pause win: the park says Paused and polls at the pause rate', async () => {
      h.state.readsAnswer = true;
      h.state.pausedAt = new Date();
      h.state.parkRow = unparked;
      unready();
      await processTaskJob(job(stepId), 'tok');
      expect(
        h.state.stepPatches.some((p) => String(p.statusMessage ?? '').startsWith('Paused')),
      ).toBe(true);
      expect(parkPatches()).toEqual([]);
      parkQueued(30_000);
    });

    it('runs the step through advanceStep, with no module hold, once the flag is clear', async () => {
      h.state.readsAnswer = true;
      h.state.parkRow = unparked;
      h.state.moduleRows = on;
      await processTaskJob(job(stepId), 'tok');
      expect(vi.mocked(advanceStep)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(advanceStep).mock.calls[0]?.[0]?.moduleDeactivation).toBeNull();
      expect(parkPatches()).toEqual([]);
    });

    it.each([
      ['no step row yet', null],
      ['a pending step row', waitingRow('pending')],
    ])(
      'hands a deactivated module to advanceStep with the deactivation words (%s)',
      async (_l, row) => {
        h.state.readsAnswer = true;
        h.state.parkRow = unparked;
        h.state.existingRow = row;
        h.state.moduleRows = off;
        markModuleSchemaUnready('epoch-plain');
        await processTaskJob(job(stepId), 'tok');
        expect(parkPatches()).toEqual([]);
        expect(h.state.add).not.toHaveBeenCalled();
        expect(vi.mocked(advanceStep)).toHaveBeenCalledTimes(1);
        const handed = vi.mocked(advanceStep).mock.calls[0]?.[0]?.moduleDeactivation;
        expect(handed).toEqual(expect.stringContaining('is deactivated'));
        expect(handed).not.toEqual(expect.stringMatching(/schema/));
      },
    );

    it.each(['waiting_cli', 'waiting_form', 'running'])(
      'defers a %s continuation: no row write, one delayed advance without the form values',
      async (status) => {
        h.state.readsAnswer = true;
        h.state.parkRow = unparked;
        h.state.existingRow = waitingRow(status);
        unready();
        await processTaskJob(job(stepId, { formValues: { answer: 'yes' } }), 'tok');
        expect(h.state.stepPatches).toEqual([]);
        expect(h.state.add).toHaveBeenCalledTimes(1);
        expect(h.state.add.mock.lastCall?.[1]).toEqual(
          expect.objectContaining({ stepId, round: 0, epoch: 5 }),
        );
        expect(h.state.add.mock.lastCall?.[1]).not.toHaveProperty('formValues');
        expect(h.state.add.mock.lastCall?.[2]).toMatchObject({ delay: 5_000 });
        expect(vi.mocked(advanceStep)).not.toHaveBeenCalled();
      },
    );

    it('hands a START of a first module step to the advance path, undelayed, with no step row', async () => {
      h.state.readsAnswer = true;
      h.state.taskType = 'module.epoch-plain';
      h.state.taskStatus = 'queued';
      unready();
      await processTaskJob(
        {
          id: 'job-start',
          name: TASK_JOB_NAMES.START,
          data: { taskId: 'task-1', userId: 'user-1' },
          timestamp: Date.now(),
          moveToDelayed: vi.fn(async () => undefined),
        } as unknown as Job,
        'tok',
      );
      expect(vi.mocked(advanceStep)).not.toHaveBeenCalled();
      expect(h.state.stepPatches).toEqual([]);
      expect(h.state.add).toHaveBeenCalledTimes(1);
      expect(h.state.add.mock.lastCall?.[0]).toBe(TASK_JOB_NAMES.ADVANCE_STEP);
      expect(h.state.add.mock.lastCall?.[1]).toMatchObject({ stepId, round: 0, epoch: 5 });
      expect(h.state.add.mock.lastCall?.[2]).not.toHaveProperty('delay');
    });

    it('adds no module read for a ready module step or a core step', async () => {
      h.state.readsAnswer = true;
      h.state.parkRow = unparked;
      h.state.moduleRows = on;
      await processTaskJob(job(stepId), 'tok');
      expect(h.state.moduleReads).toBe(2);
      h.state.moduleReads = 0;
      await processTaskJob(job('epoch-chain-first'), 'tok');
      expect(h.state.moduleReads).toBe(0);
    });
  });

  describe('on the runtime pool, for a step that may skip itself', () => {
    const full = {
      decision: 'park',
      position: 1,
      waiting: 1,
      busyMb: 1,
      budgetMb: 1,
      myWeightMb: 1,
    };
    afterEach(() => {
      vi.mocked(runtimeAdmission).mockClear();
    });

    it('takes no slot, ticket or preemption for a step whose shouldRun says skip', async () => {
      h.state.readsAnswer = true;
      h.state.admission = full;
      h.state.parkRow = unparked;
      h.state.shouldRun = async () => false;
      await processTaskJob(job('epoch-skip-runtime'), 'tok');
      expect(vi.mocked(runtimeAdmission)).not.toHaveBeenCalled();
      expect(vi.mocked(advanceStep)).toHaveBeenCalledTimes(1);
      expect(h.state.add).not.toHaveBeenCalled();
    });

    it('still parks a step whose shouldRun says run', async () => {
      h.state.readsAnswer = true;
      h.state.admission = full;
      h.state.parkRow = unparked;
      await processTaskJob(job('epoch-skip-runtime'), 'tok');
      expect(vi.mocked(runtimeAdmission)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(advanceStep)).not.toHaveBeenCalled();
      parkQueued(15_000);
    });

    it('still parks a step whose shouldRun throws', async () => {
      h.state.readsAnswer = true;
      h.state.admission = full;
      h.state.parkRow = unparked;
      h.state.shouldRun = async () => {
        throw new Error('no ddev for a pending saved database');
      };
      await processTaskJob(job('epoch-skip-runtime'), 'tok');
      expect(vi.mocked(runtimeAdmission)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(advanceStep)).not.toHaveBeenCalled();
      parkQueued(15_000);
    });

    it('still consults admission for a continuation, whatever its shouldRun says', async () => {
      h.state.readsAnswer = true;
      h.state.admission = full;
      h.state.shouldRun = async () => false;
      h.state.parkRow = unparked;
      h.state.existingRow = {
        ...unparked,
        stepId: 'epoch-skip-runtime',
        round: 0,
        status: 'waiting_form',
        formValues: null,
      };
      await processTaskJob(job('epoch-skip-runtime', { formValues: { answer: 'yes' } }), 'tok');
      expect(vi.mocked(runtimeAdmission)).toHaveBeenCalledTimes(1);
    });
  });

  describe('on the runtime pool, for a step of a module', () => {
    const full = {
      decision: 'park',
      position: 1,
      waiting: 1,
      busyMb: 1,
      budgetMb: 1,
      myWeightMb: 1,
    };
    afterEach(() => {
      vi.mocked(runtimeAdmission).mockClear();
    });
    const off = [{ deactivatedAt: new Date() }];

    it.each([false, true])(
      'asks no shouldRun (it would say %s) and takes no slot while the module is deactivated',
      async (answer) => {
        h.state.readsAnswer = true;
        h.state.admission = full;
        h.state.parkRow = unparked;
        h.state.moduleRows = off;
        const shouldRun = vi.fn(async () => answer);
        h.state.shouldRun = shouldRun;
        await processTaskJob(job('module.epoch-skip.runtime'), 'tok');
        expect(shouldRun).not.toHaveBeenCalled();
        expect(vi.mocked(runtimeAdmission)).not.toHaveBeenCalled();
        expect(vi.mocked(advanceStep)).toHaveBeenCalledTimes(1);
        expect(h.state.add).not.toHaveBeenCalled();
      },
    );

    it('takes no slot for the continuation of a deactivated module either', async () => {
      h.state.readsAnswer = true;
      h.state.admission = full;
      h.state.parkRow = unparked;
      h.state.moduleRows = off;
      h.state.existingRow = {
        ...unparked,
        stepId: 'module.epoch-skip.runtime',
        round: 0,
        status: 'waiting_form',
        formValues: null,
      };
      await processTaskJob(
        job('module.epoch-skip.runtime', { formValues: { answer: 'yes' } }),
        'tok',
      );
      expect(vi.mocked(runtimeAdmission)).not.toHaveBeenCalled();
      expect(vi.mocked(advanceStep)).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['is active', [{ deactivatedAt: null }]],
      ['has no row', []],
    ])(
      'still lets shouldRun skip the step, with no slot, while the module %s',
      async (_l, rows) => {
        h.state.readsAnswer = true;
        h.state.admission = full;
        h.state.parkRow = unparked;
        h.state.moduleRows = rows;
        const shouldRun = vi.fn(async () => false);
        h.state.shouldRun = shouldRun;
        await processTaskJob(job('module.epoch-skip.runtime'), 'tok');
        expect(shouldRun).toHaveBeenCalledTimes(1);
        expect(vi.mocked(runtimeAdmission)).not.toHaveBeenCalled();
        expect(vi.mocked(advanceStep)).toHaveBeenCalledTimes(1);
      },
    );

    it('still parks the step while the module is active and its shouldRun says run', async () => {
      h.state.readsAnswer = true;
      h.state.admission = full;
      h.state.parkRow = unparked;
      h.state.moduleRows = [{ deactivatedAt: null }];
      await processTaskJob(job('module.epoch-skip.runtime'), 'tok');
      expect(vi.mocked(runtimeAdmission)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(advanceStep)).not.toHaveBeenCalled();
      parkQueued(15_000);
    });
  });

  describe('on the module decision an advance hands to advanceStep', () => {
    const full = {
      decision: 'park',
      position: 1,
      waiting: 1,
      busyMb: 1,
      budgetMb: 1,
      myWeightMb: 1,
    };
    afterEach(() => {
      vi.mocked(runtimeAdmission).mockClear();
    });
    const off = [{ deactivatedAt: new Date() }];
    const on = [{ deactivatedAt: null }];
    const handedOn = () => vi.mocked(advanceStep).mock.calls[0]?.[0]?.moduleDeactivation;

    it('reads off once, so a runtime step asks no shouldRun, takes no slot and hands the message on', async () => {
      h.state.readsAnswer = true;
      h.state.admission = full;
      h.state.parkRow = unparked;
      h.state.moduleRows = off;
      h.state.laterModuleRows = on;
      const shouldRun = vi.fn(async () => true);
      h.state.shouldRun = shouldRun;
      await processTaskJob(job('module.epoch-skip.runtime'), 'tok');
      expect(h.state.moduleReads).toBe(1);
      expect(shouldRun).not.toHaveBeenCalled();
      expect(vi.mocked(runtimeAdmission)).not.toHaveBeenCalled();
      expect(vi.mocked(advanceStep)).toHaveBeenCalledTimes(1);
      expect(handedOn()).toEqual(expect.stringContaining('module.epoch-skip.runtime'));
    });

    it('reads on, then again once the task is live, and hands on a deactivation that landed between', async () => {
      h.state.readsAnswer = true;
      h.state.parkRow = unparked;
      h.state.moduleRows = on;
      h.state.laterModuleRows = off;
      await processTaskJob(job('module.epoch-skip.runtime'), 'tok');
      expect(h.state.moduleReads).toBe(2);
      expect(vi.mocked(runtimeAdmission)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(advanceStep)).toHaveBeenCalledTimes(1);
      expect(handedOn()).toEqual(expect.stringContaining('module.epoch-skip.runtime'));
    });

    it('reads on twice and hands on when the module stays active', async () => {
      h.state.readsAnswer = true;
      h.state.parkRow = unparked;
      h.state.moduleRows = on;
      await processTaskJob(job('module.epoch-skip.runtime'), 'tok');
      expect(h.state.moduleReads).toBe(2);
      expect(handedOn()).toBeNull();
    });

    it('reads a step that needs no runtime once too, and hands what it read on', async () => {
      h.state.readsAnswer = true;
      h.state.parkRow = unparked;
      h.state.moduleRows = off;
      h.state.laterModuleRows = on;
      await processTaskJob(job('module.epoch-plain.step'), 'tok');
      expect(h.state.moduleReads).toBe(1);
      expect(vi.mocked(advanceStep)).toHaveBeenCalledTimes(1);
      expect(handedOn()).toEqual(expect.stringContaining('module.epoch-plain.step'));
    });

    it('queries no module for a core step, and hands an on decision on', async () => {
      h.state.readsAnswer = true;
      h.state.parkRow = unparked;
      h.state.moduleRows = off;
      await processTaskJob(job('epoch-chain-first'), 'tok');
      expect(h.state.moduleReads).toBe(0);
      expect(vi.mocked(advanceStep)).toHaveBeenCalledTimes(1);
      expect(handedOn()).toBeNull();
    });
  });

  describe('on the runtime pool, for browser steps', () => {
    const full = {
      decision: 'park',
      position: 1,
      waiting: 1,
      busyMb: 1,
      budgetMb: 1,
      myWeightMb: 1,
    };
    afterEach(() => {
      vi.mocked(runtimeAdmission).mockClear();
    });
    const implement = phase2ImplementStep.metadata.id;
    const validate = phase4ValidateStep.metadata.id;
    const gate = gate2VerifyApprovalStep.metadata.id;

    function browserTask(browserTesting: boolean, mode?: string, containerTool = 'none') {
      h.state.readsAnswer = true;
      h.state.admission = full;
      h.state.parkRow = unparked;
      h.state.runtimeMode = 'app-runner';
      const template = vi.spyOn(templates, 'getTaskEnvTemplate').mockResolvedValue({
        status: 'ready',
        imageTag: 'img',
        declaredDeps: { browserTesting, containerTool },
      } as unknown as templates.EnvTemplateRow);
      vi.spyOn(previous, 'loadPreviousStepOutput').mockImplementation(async (_db, _task, id) =>
        id === '08a-browser-setup' && mode ? ({ output: { mode } } as never) : null,
      );
      vi.spyOn(taskMeta, 'resolveDdevWorkspace').mockResolvedValue({
        workspace: '/repo',
        repoSubpath: 'u/r',
      });
      vi.spyOn(taskMeta, 'hasDdevConfig').mockResolvedValue(false);
      vi.spyOn(taskMeta, 'loadAppBootOutput').mockResolvedValue({
        booted: true,
        skipped: false,
        bootCommand: 'npm start',
        healthCheckPassed: true,
        appUrl: null,
        containerized: true,
        runtimeContainer: 'app',
      });
      return template;
    }

    async function run(id: string, round = 0) {
      const step = [phase2ImplementStep, phase4ValidateStep, gate2VerifyApprovalStep].find(
        (s) => s.metadata.id === id,
      )!;
      vi.spyOn(runList, 'resolveTaskStep').mockReturnValue(step as StepDefinition);
      vi.spyOn(runList, 'requireTaskStep').mockReturnValue(step as StepDefinition);
      h.state.currentRound = round;
      await processTaskJob(job(id, { round }), 'tok');
    }

    function noSlot() {
      expect(runtimeAdmission).not.toHaveBeenCalled();
      expect(advanceStep).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ runtimeAdmitted: false }),
      );
      expect(h.state.add).not.toHaveBeenCalled();
    }

    it('takes no slot for a task with no runtime to serve', async () => {
      browserTask(true);
      h.state.runtimeMode = 'none';
      vi.mocked(taskMeta.loadAppBootOutput).mockResolvedValue(null);
      await run(gate);
      noSlot();
    });

    it('still parks for a task serving a ddev runtime', async () => {
      browserTask(true, 'direct');
      h.state.runtimeMode = 'ddev';
      vi.mocked(taskMeta.hasDdevConfig).mockResolvedValue(true);
      await run(gate);
      expect(runtimeAdmission).toHaveBeenCalledWith('task-1', 'ddev');
      parkQueued(15_000);
    });

    it('reserves an app slot for Gate 2 recovery after an unhealthy launch', async () => {
      browserTask(true, 'interactive');
      h.state.runtimeMode = 'none';
      vi.mocked(taskMeta.loadAppBootOutput).mockResolvedValue({
        booted: false,
        skipped: false,
        bootCommand: 'npm start',
        healthCheckPassed: false,
        appUrl: null,
        containerized: true,
        runtimeContainer: 'app',
      });
      await run(gate);
      expect(runtimeAdmission).toHaveBeenCalledWith('task-1', 'app');
      parkQueued(15_000);
    });

    it('takes no slot when Gate 2 resumes after its browser detection', async () => {
      browserTask(true);
      h.state.runtimeMode = 'ddev';
      vi.mocked(taskMeta.hasDdevConfig).mockResolvedValue(true);
      h.state.existingRow = { ...unparked, detectOutput: { liveBrowser: { available: true } } };
      await run(gate);
      noSlot();
    });

    it('keeps the original validation browser pass', async () => {
      browserTask(true);
      await run(validate);
      expect(runtimeAdmission).toHaveBeenCalledWith('task-1', 'app');
      parkQueued(15_000);
    });

    it('takes no slot on the original implementation pass', async () => {
      browserTask(true);
      await run(implement);
      noSlot();
    });

    for (const id of [implement, validate, gate]) {
      it.each([
        [false, undefined],
        [true, 'skip'],
      ] as const)(
        id + ' takes no slot with browserTesting=%s and mode=%s',
        async (enabled, mode) => {
          browserTask(enabled, mode);
          if (mode === 'skip') {
            h.state.runtimeMode = 'ddev';
            vi.mocked(taskMeta.hasDdevConfig).mockResolvedValue(true);
          }
          await run(id, 1);
          noSlot();
        },
      );
    }

    for (const id of [implement, validate]) {
      it(id + ' still parks for browser testing on a fix round', async () => {
        browserTask(true);
        await run(id, 1);
        expect(runtimeAdmission).toHaveBeenCalledWith('task-1', 'app');
        parkQueued(15_000);
      });

      it.each([
        [false, undefined],
        [true, 'skip'],
      ] as const)(
        id + ' takes no DDEV slot with browserTesting=%s and mode=%s',
        async (enabled, mode) => {
          browserTask(enabled, mode, 'ddev');
          h.state.runtimeMode = 'ddev';
          await run(id, 1);
          noSlot();
        },
      );

      it(id + ' still parks for a DDEV browser on a fix round', async () => {
        browserTask(true, 'direct', 'ddev');
        h.state.runtimeMode = 'ddev';
        await run(id, 1);
        expect(runtimeAdmission).toHaveBeenCalledWith('task-1', 'ddev');
        parkQueued(15_000);
      });
    }

    it('takes no DDEV slot on the original implementation pass', async () => {
      browserTask(true, 'direct', 'ddev');
      h.state.runtimeMode = 'ddev';
      await run(implement);
      noSlot();
    });

    it('uses the runtime classification even on a ready DDEV template', async () => {
      browserTask(true, 'direct', 'ddev');
      h.state.runtimeMode = 'none';
      await run(validate);
      noSlot();
    });

    it('keeps the gate when the runtime predicate throws', async () => {
      browserTask(false).mockRejectedValue(new Error('template unavailable'));
      await run(validate);
      expect(runtimeAdmission).toHaveBeenCalledWith('task-1', 'ddev');
      parkQueued(15_000);
    });
  });

  describe('when the step is about to run', () => {
    it('runs it while the job holds the task', async () => {
      h.state.readsAnswer = true;
      await processTaskJob(job('epoch-chain-first'), 'tok');
      expect(vi.mocked(advanceStep)).toHaveBeenCalledTimes(1);
    });

    it('does not run it once a Stop failed the task', async () => {
      h.state.readsAnswer = true;
      h.state.onSelect = stopLands;
      await processTaskJob(job('epoch-chain-first'), 'tok');
      expect(h.state.taskWrites.at(-1)).toEqual({ epochs: [5], landed: false });
      expect(vi.mocked(advanceStep)).not.toHaveBeenCalled();
    });

    it('does not run it once a Retry moved the task on', async () => {
      h.state.readsAnswer = true;
      h.state.onSelect = retryLands;
      await processTaskJob(job('epoch-chain-first'), 'tok');
      expect(vi.mocked(advanceStep)).not.toHaveBeenCalled();
    });

    it('does not run a form answer once a Stop failed the task after the job picked it up', async () => {
      h.state.readsAnswer = true;
      h.state.existingRow = {
        ...unparked,
        stepId: 'epoch-chain-first',
        round: 0,
        status: 'waiting_form',
        formValues: null,
      };
      h.state.onSelect = stopLands;
      await processTaskJob(job('epoch-chain-first', { formValues: { answer: 'yes' } }), 'tok');
      expect(h.state.taskWrites.at(-1)).toEqual({ epochs: [5], landed: false });
      expect(vi.mocked(advanceStep)).not.toHaveBeenCalled();
    });

    // Its job died between failing the step and failing the task; every reopen resets the row first.
    it('fails the task for a failed row instead of running the row', async () => {
      h.state.readsAnswer = true;
      setContainerCleanupRunner(vi.fn(async () => 0));
      h.state.existingRow = {
        ...unparked,
        stepId: 'epoch-chain-first',
        round: 0,
        status: 'failed',
        errorMessage: 'kaboom',
      };
      await processTaskJob(job('epoch-chain-first'), 'tok');
      expect(vi.mocked(advanceStep)).not.toHaveBeenCalled();
      expect(h.state.landedTaskPatches.at(-1)).toMatchObject({
        status: 'failed',
        errorMessage: 'kaboom',
      });
      expect(h.state.events).toContain('step.failed');
    });

    it('runs an answer to a form still parked on a failed task, which reopens it', async () => {
      h.state.readsAnswer = true;
      h.state.taskStatus = 'failed';
      h.state.existingRow = {
        ...unparked,
        stepId: 'epoch-chain-first',
        round: 0,
        status: 'waiting_form',
        formValues: null,
      };
      await processTaskJob(job('epoch-chain-first', { formValues: { answer: 'yes' } }), 'tok');
      expect(h.state.taskWrites.at(-1)).toEqual({ epochs: [5], landed: true });
      expect(vi.mocked(advanceStep)).toHaveBeenCalledTimes(1);
    });
  });
});

describe('an advance for a step the task has moved past', () => {
  it('neither runs the step nor points the task back at it', async () => {
    h.state.readsAnswer = true;
    // The task went on to another step while this advance sat in the queue.
    h.state.currentStepId = 'epoch-job-target';
    const job = {
      id: 'job-left-over',
      name: TASK_JOB_NAMES.ADVANCE_STEP,
      data: { taskId: 'task-1', userId: 'user-1', stepId: 'epoch-job-step', round: 0, epoch: 5 },
      timestamp: Date.now(),
      moveToDelayed: vi.fn(async () => undefined),
    } as unknown as Job;

    await processTaskJob(job, 'tok');

    expect(vi.mocked(advanceStep)).not.toHaveBeenCalled();
    expect(h.state.landedTaskPatches).toEqual([]);
  });
});

describe('a START job', () => {
  const start = () =>
    ({
      id: 'job-start',
      name: TASK_JOB_NAMES.START,
      data: { taskId: 'task-1', userId: 'user-1' },
      timestamp: Date.now(),
      moveToDelayed: vi.fn(async () => undefined),
    }) as unknown as Job;

  it('claims a queued task and runs its first step', async () => {
    h.state.readsAnswer = true;
    h.state.taskType = 'epoch_chain';
    h.state.taskStatus = 'queued';
    await processTaskJob(start(), 'tok');
    expect(h.state.taskWrites[0]).toEqual({ epochs: [5], landed: true });
    expect(h.state.landedTaskPatches[0]).toMatchObject({
      status: 'running',
      currentStepId: 'epoch-chain-first',
      currentRound: 0,
    });
    expect(h.state.events).toContain('task.running');
    expect(vi.mocked(advanceStep)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(advanceStep).mock.lastCall?.[0]).toMatchObject({
      stepDef: { metadata: { id: 'epoch-chain-first' } },
      epoch: 5,
    });
  });

  it.each(['created', 'running', 'waiting_user', 'failed', 'cancelled', 'completed'])(
    'does nothing to a %s task',
    async (status) => {
      h.state.readsAnswer = true;
      h.state.taskType = 'epoch_chain';
      h.state.taskStatus = status;
      await processTaskJob(start(), 'tok');
      expect(h.state.taskWrites).toEqual([]);
      expect(h.state.events).toEqual([]);
      expect(vi.mocked(advanceStep)).not.toHaveBeenCalled();
      expect(h.state.add).not.toHaveBeenCalled();
    },
  );

  it('runs its first step only once a pass still on it lets go', async () => {
    h.state.readsAnswer = true;
    h.state.taskType = 'epoch_chain';
    h.state.taskStatus = 'queued';
    // A pass a Stop cut off is still on the first step when the Retry's START arrives.
    const old = { taskId: 'task-1', stepId: 'epoch-chain-first', round: 0 };
    const release = await holdStepAdvance(
      { id: 'job-old', data: old, moveToDelayed: vi.fn() } as never,
      undefined,
    );
    try {
      const started = processTaskJob(start(), 'tok');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(vi.mocked(advanceStep)).not.toHaveBeenCalled();
      release?.();
      await started;
      expect(vi.mocked(advanceStep)).toHaveBeenCalledTimes(1);
    } finally {
      release?.();
    }
  });

  it('claims nothing once the task moved to another epoch after START read it', async () => {
    h.state.readsAnswer = true;
    h.state.taskType = 'epoch_chain';
    h.state.taskStatus = 'queued';
    // After the context read and before the claim, as a cancel's epoch bump would land.
    h.state.onSelect = () => {
      h.state.taskEpoch = 6;
    };
    await processTaskJob(start(), 'tok');
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: false }]);
    expect(vi.mocked(advanceStep)).not.toHaveBeenCalled();
  });

  it('fails nothing when it cannot resolve a task that was cancelled', async () => {
    const cleanup = vi.fn(async () => 0);
    setContainerCleanupRunner(cleanup);
    // Deleting a repository cancels its open tasks, so a START still queued finds no repository.
    h.state.taskStatus = 'cancelled';
    h.state.repoGone = true;
    await expect(processTaskJob(start(), 'tok')).rejects.toThrow('no resolvable repo path');
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: false }]);
    expect(cleanup).not.toHaveBeenCalled();
  });

  it('fails nothing a Retry re-queued while a START that read it failed could not resolve it', async () => {
    h.state.taskStatus = 'failed';
    h.state.repoGone = true;
    // The Retry lands once START has read the task and before its repository read throws.
    h.state.onRead = () => {
      h.state.taskStatus = 'queued';
      h.state.taskEpoch = 6;
    };
    await expect(processTaskJob(start(), 'tok')).rejects.toThrow('no resolvable repo path');
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: false }]);
  });

  it('leaves a task a Retry re-queued after START read it failed, since START claims only queued', async () => {
    h.state.taskType = 'epoch_chain';
    h.state.taskStatus = 'failed';
    // The Retry lands after START read a failed task; START returns before the claim.
    h.state.onRead = () => {
      h.state.taskStatus = 'queued';
      h.state.taskEpoch = 6;
    };
    await processTaskJob(start(), 'tok');
    expect(h.state.taskWrites).toEqual([]);
  });

  it('fails nothing when it could not read the task at all', async () => {
    // Queued, as a Retry leaves it: with no epoch read, this START cannot tell that generation
    // from the one it was sent for.
    h.state.taskStatus = 'queued';
    h.state.taskReadFails = true;
    await expect(processTaskJob(start(), 'tok')).rejects.toThrow('the task read failed');
    expect(h.state.taskWrites).toEqual([]);
  });

  it('fails a task still waiting to start when it cannot resolve it', async () => {
    setContainerCleanupRunner(vi.fn(async () => 0));
    h.state.taskStatus = 'queued';
    h.state.repoGone = true;
    await expect(processTaskJob(start(), 'tok')).rejects.toThrow('no resolvable repo path');
    expect(h.state.taskWrites).toEqual([{ epochs: [5], landed: true }]);
  });

  it('points a paused, retried task at its first step, so a first step already done hands off', async () => {
    h.state.readsAnswer = true;
    h.state.taskType = 'epoch_chain';
    h.state.taskStatus = 'queued';
    h.state.pausedAt = new Date();
    // The step the task failed on, where a task Retry leaves the pointer.
    h.state.currentStepId = 'epoch-chain-runtime';
    await processTaskJob(start(), 'tok');
    expect(vi.mocked(advanceStep)).not.toHaveBeenCalled();
    expect(h.state.add).toHaveBeenCalledTimes(1);
    expect(h.state.add.mock.lastCall?.[1]).toMatchObject({
      stepId: 'epoch-chain-first',
      round: 0,
      epoch: 5,
    });

    // The claim's write as the database applied it, then the advance START queued.
    h.state.taskStatus = 'running';
    h.state.currentStepId = String(h.state.landedTaskPatches[0]?.currentStepId);
    h.state.pausedAt = null;
    h.state.existingRow = {
      id: 'ts-1',
      stepId: 'epoch-chain-first',
      round: 0,
      status: 'done',
      output: null,
      errorMessage: null,
      formValues: null,
    };
    h.state.add.mockClear();
    const advance = {
      id: 'job-advance',
      name: TASK_JOB_NAMES.ADVANCE_STEP,
      data: { taskId: 'task-1', userId: 'user-1', stepId: 'epoch-chain-first', round: 0, epoch: 5 },
      timestamp: Date.now(),
      moveToDelayed: vi.fn(async () => undefined),
    } as unknown as Job;
    await processTaskJob(advance, 'tok');
    expect(h.state.add).toHaveBeenCalledTimes(1);
    expect(h.state.add.mock.lastCall?.[1]).toMatchObject({ stepId: 'epoch-chain-next', epoch: 5 });
  });
});

describe('a fix round whose target is not in the task run list', () => {
  const GATE = { id: 'ts-1', stepId: 'epoch-job-step', round: 1 };
  const ctx = (snapshot: string[]) => ({
    taskId: 'task-1',
    userId: 'user-1',
    status: 'running',
    workflowType: 'custom',
    orchestrationEpoch: 5,
    runListStrategy: 'static',
    runListSnapshot: snapshot,
  });
  const loopBack = {
    status: 'loop_back',
    row: { id: 'ts-1', round: 0 },
    diagnosis: 'a defect',
    sourceStepId: 'epoch-job-step',
    uncapped: true,
  };
  const withoutTarget = ['epoch-job-target', 'epoch-job-step'];
  const failure = () => h.state.landedTaskPatches.find((p) => p.status === 'failed');

  it('fails the task naming the target and queues nothing, on a step fix request', async () => {
    h.state.readsAnswer = true;
    vi.mocked(resetStepAndDownstream).mockClear();
    await handleResult(
      db as never,
      ctx(withoutTarget) as never,
      'epoch-job-step',
      loopBack as never,
    );
    expect(failure()?.errorMessage).toBe(
      'fix loop target 07-phase-2-implement is not in the run list of task type custom',
    );
    expect(h.state.events).toContain('fix_loop.unroutable');
    expect(h.state.events).not.toContain('fix_loop.started');
    expect(vi.mocked(resetStepAndDownstream)).not.toHaveBeenCalled();
    expect(h.state.add).not.toHaveBeenCalled();
  });

  it('fails the task naming the target and queues nothing, on the round-limit Continue', async () => {
    h.state.readsAnswer = true;
    await resolveFixLoopGate(
      db as never,
      ctx(withoutTarget) as never,
      GATE as never,
      'continue',
      1,
      '',
    );
    expect(failure()?.errorMessage).toBe(
      'fix loop target 07-phase-2-implement is not in the run list of task type custom',
    );
    expect(h.state.events).toContain('fix_loop.unroutable');
    expect(h.state.events).not.toContain('fix_loop.continued');
    expect(h.state.add).not.toHaveBeenCalled();
  });

  it('leaves the task alone when a Retry already took the source row', async () => {
    h.state.readsAnswer = true;
    h.state.sourceOwned = false;
    await handleResult(
      db as never,
      ctx(withoutTarget) as never,
      'epoch-job-step',
      loopBack as never,
    );
    expect(failure()).toBeUndefined();
    expect(h.state.events).not.toContain('fix_loop.unroutable');
    expect(h.state.add).not.toHaveBeenCalled();
  });

  it('still routes a step fix request when the target is in the run list', async () => {
    h.state.readsAnswer = true;
    vi.mocked(resetStepAndDownstream).mockResolvedValueOnce(null);
    await handleResult(
      db as never,
      ctx([...withoutTarget, '07-phase-2-implement']) as never,
      'epoch-job-step',
      loopBack as never,
    );
    expect(failure()).toBeUndefined();
    expect(h.state.events).toContain('fix_loop.started');
    expect(h.state.add.mock.lastCall?.[1]).toMatchObject({
      stepId: '07-phase-2-implement',
      round: 1,
    });
  });
});

import * as runLists from '../src/queues/run-list.js';
it('a dormant conditional insight tail skips new-work holds before the ordinary runner decides its skip', async () => {
  h.state.readsAnswer = true;
  h.state.pausedAt = new Date();
  vi.spyOn(runLists, 'isConditionalInsightStep').mockReturnValue(true);
  const job = {
    name: TASK_JOB_NAMES.ADVANCE_STEP,
    data: { taskId: 'task-1', userId: 'user-1', stepId: 'epoch-job-step', round: 0, epoch: 5 },
    timestamp: Date.now(),
  } as unknown as Job;
  await processTaskJob(job, 'tok');
  expect(vi.mocked(advanceStep)).toHaveBeenCalledOnce();
  expect(h.state.add).not.toHaveBeenCalled();
  expect(h.state.stepPatches.some((p) => p.waitingStartedAt != null)).toBe(false);
});
