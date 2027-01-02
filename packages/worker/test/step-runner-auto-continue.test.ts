import { rolePin, REVIEW, PRODUCER } from './replacement-fixtures.js';
import { CODE_REVIEW_OUTPUT_CONTRACT } from '@haive/shared/step-outputs';
import { CODE_AUDIT_OUTPUT_CONTRACT } from '@haive/shared/step-outputs';
import { validateSuccessfulStepOutput } from '../src/step-engine/step-output-contract.js';
vi.mock('../src/step-engine/step-output-contract.js', async (original) => {
  const actual = await original<typeof import('../src/step-engine/step-output-contract.js')>();
  return { ...actual, validateSuccessfulStepOutput: vi.fn(actual.validateSuccessfulStepOutput) };
});
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';
import {
  CONFIG_KEYS,
  configService,
  extractFormDefaults,
  FIX_LOOP_ACTION_FIELD,
  type FormSchema,
} from '@haive/shared';
import * as verificationStamps from '../src/step-engine/steps/workflow/_verification-stamps.js';
import { gate3CommitStep } from '../src/step-engine/steps/workflow/10-gate-3-commit.js';
import { syncBaseStep } from '../src/step-engine/steps/workflow/00a-sync-base.js';
import { declareDepsStep } from '../src/step-engine/steps/env-replicate/01-declare-deps.js';
import {
  buildSmokeChecks,
  verifyEnvironmentStep,
} from '../src/step-engine/steps/env-replicate/04-verify-environment.js';
import { planReconcileStep } from '../src/step-engine/steps/workflow/11f-plan-reconcile.js';
import { makeModelHealthStep } from '../src/step-engine/steps/_model-health.js';
import { restoreDatabaseStep } from '../src/step-engine/steps/workflow/01c1-restore-database.js';
import { resolveSpecWarningsStep } from '../src/step-engine/steps/workflow/05a-resolve-spec-warnings.js';
import { insightsTriageStep } from '../src/step-engine/steps/workflow/08e-insights-triage.js';
import { browserSetupStep } from '../src/step-engine/steps/workflow/08a-browser-setup.js';
import * as browserRuntime from '../src/step-engine/steps/workflow/_browser-runtime.js';
import * as appRuntime from '../src/step-engine/steps/workflow/_app-runtime.js';
import * as appRunner from '../src/sandbox/app-runner.js';
import * as gitWorkspace from '../src/repo/git-workspace.js';
import { RuntimeAdmissionDeferredError } from '../src/sandbox/runtime-wait.js';
import * as gitPush from '../src/repo/git-push.js';
import * as branchRevert from '../src/project-state/branch-revert.js';
import { ToolOutputError } from '../src/tool-output-error.js';
import * as preview from '../src/repo/git-preview.js';
import * as gitlinks from '../src/step-engine/steps/workflow/_gitlink-registration.js';
import { runAppReadyStep } from '../src/step-engine/steps/run-app/99-run-app-ready.js';
import { runConfigStep } from '../src/step-engine/steps/workflow/06-run-config.js';
import { staleSubmitAction } from '../src/queues/_advance-guards.js';
import * as activation from '../src/modules/activation.js';
import * as dagExecutor from '../src/step-engine/dag-executor.js';
import * as dispatcher from '../src/orchestrator/dispatcher.js';
import { advanceStep, checkpointPreFormContinuation } from '../src/step-engine/step-runner.js';
import { randomUUID } from 'node:crypto';
import type { StepContext } from '../src/step-engine/step-definition.js';
import { recordLedgerEntry } from '../src/step-engine/task-ledger.js';
import { ReopenStepFormError, type StepDefinition } from '../src/step-engine/step-definition.js';
import { preRagSourceSelectionStep } from '../src/step-engine/steps/workflow/01g-rag-source-selection.js';
import { kbCommitStep } from '../src/step-engine/steps/workflow/11b-kb-commit.js';
import { workflowRagSourceSelectionStep } from '../src/step-engine/steps/workflow/11b1-rag-source-selection.js';
import { ragSourceSelectionStep } from '../src/step-engine/steps/onboarding/09_7-rag-source-selection.js';

vi.mock('../src/step-engine/task-ledger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/step-engine/task-ledger.js')>();
  return { ...actual, recordLedgerEntry: vi.fn(async () => undefined) };
});

interface MockState {
  cleanupDefaults?: {
    payload: {
      requireFinish?: boolean;
      defaults: Record<string, unknown>;
      rerunGeneration: number;
    };
  };
  previousSetup?: Record<string, unknown>;
  taskStepRow: Record<string, unknown>;
  taskRow: Record<string, unknown> | null;
  updates: { table: string; patch: Record<string, unknown> }[];
  invocation?: Record<string, unknown>;
  invocations?: Record<string, unknown>[];
  beforeWrite?: (table: string, patch: Record<string, unknown>) => void;
  gate?: GateWorld;
  continuationEvent?: {
    id: string;
    taskId: string;
    taskStepId: string;
    eventType: string;
    payload: {
      version: number;
      rerunGeneration: number;
      checkpointEventId?: string;
      notice?: string;
      decisionForm?: boolean;
    };
  };
  workspaceResumeEvent?: MockState['continuationEvent'];
  appSessionEvent?: MockState['continuationEvent'];
}

/** What the insight-gate predicates read: events and the task's other step rows. */
interface GateWorld {
  /** `insight.continuation` events, newest first. */
  continuations: { id: string; payload: Record<string, unknown> }[];
  /** `insight.check` events, oldest first. */
  checks: { payload: Record<string, unknown> }[];
  /** Step rows other than the one being advanced. */
  rows: Record<string, unknown>[];
  /** The newest `step.form_submitted` event after the anchor, as the anchor query would return it. */
  submission?: { payload: Record<string, unknown> };
  /** A prior completed task's saved answers for the step. */
  prior?: Record<string, unknown>;
}

/** Every number a condition binds, a raw `sql` template value included (it sits in the chunks bare). */
function conditionNumbers(node: unknown, acc: number[] = []): number[] {
  if (typeof node === 'number') acc.push(node);
  else if (Array.isArray(node)) for (const item of node) conditionNumbers(item, acc);
  else if (node && typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    if ('value' in obj && 'encoder' in obj) conditionNumbers(obj.value, acc);
    conditionNumbers(obj.queryChunks, acc);
  }
  return acc;
}

/** The gate predicates' step-row reads, evaluated against the rows of the world by the values their
 *  conditions bind: a QA lookup by round range, a settled gate-3 lookup by round range, a source
 *  row lookup by id. */
function gateRowLookup(world: GateWorld, cond: unknown): Record<string, unknown> | undefined {
  const values = conditionValues(cond);
  const numbers = conditionNumbers(cond);
  const settled = (r: Record<string, unknown>) => r.status === 'done' || r.status === 'skipped';
  if (values.includes('08d2-adversarial-qa-review'))
    return world.rows
      .filter(
        (r) =>
          r.stepId === '08d2-adversarial-qa-review' &&
          settled(r) &&
          (r.round as number) >= numbers[0]! &&
          (r.round as number) <= numbers[1]!,
      )
      .sort((a, b) => (b.round as number) - (a.round as number))[0];
  if (values.includes('10-gate-3-commit') && values.includes('step.form_submitted'))
    return world.rows.find(
      (r) =>
        r.stepId === '10-gate-3-commit' &&
        settled(r) &&
        r.ownerAnswered === true &&
        (r.round as number) >= numbers[0]! &&
        (r.round as number) < numbers[1]!,
    );
  if (values.includes('10-gate-3-commit'))
    return world.rows.find(
      (r) =>
        r.stepId === '10-gate-3-commit' &&
        settled(r) &&
        (r.round as number) >= numbers[0]! &&
        (r.round as number) < numbers[1]!,
    );
  return world.rows.find((r) => values.includes(r.id));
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

/** Values a drizzle condition binds, in order. */
function conditionValues(node: unknown, acc: unknown[] = []): unknown[] {
  // A value interpolated into a raw `sql` template sits in the chunks bare.
  if (typeof node === 'string') acc.push(node);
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

/** Column references let an omitted SQL filter mean unrestricted, as it does in Postgres. */
function conditionColumns(node: unknown, acc: string[] = []): string[] {
  if (Array.isArray(node)) for (const item of node) conditionColumns(item, acc);
  else if (node && typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    if ('table' in obj && typeof obj.name === 'string') acc.push(obj.name);
    conditionColumns(obj.queryChunks, acc);
  }
  return acc;
}

/** Evaluate SQL IS NULL guards, including a missing timestamp on a fresh fake row. */
function nullPredicatesHold(node: unknown, row: Record<string, unknown>): boolean {
  if (Array.isArray(node)) return node.every((part) => nullPredicatesHold(part, row));
  if (!node || typeof node !== 'object') return true;
  const chunks = (node as { queryChunks?: unknown[] }).queryChunks;
  if (!chunks) return true;
  for (let i = 0; i < chunks.length - 1; i++) {
    const column = chunks[i] as { table?: unknown; name?: string };
    const suffix = chunks[i + 1] as { value?: unknown };
    if (
      column?.table &&
      column.name &&
      Array.isArray(suffix?.value) &&
      suffix.value.join('').trim().toLowerCase() === 'is null'
    ) {
      const key = column.name.replace(/_([a-z])/g, (_, char: string) => char.toUpperCase());
      if (row[key] != null) return false;
    }
  }
  return chunks.every((part) => nullPredicatesHold(part, row));
}

/** The row guards, evaluated against the mock row: a pass's write lands only while the row is not
 *  `pending` or `skipped`, and the claim that opens a pass only while it is still `pending`. */
function refusedByRowGuard(cond: unknown, status: unknown): boolean {
  const values = conditionValues(cond);
  if (values.includes('pending') && values.includes('skipped')) {
    return status === 'pending' || status === 'skipped';
  }
  return values.includes('pending') && status !== 'pending';
}

// The identity clear adds owner, pointer and liveness checks to the claim fence.
// An omitted predicate must allow the write so a weakened fence fails the stale-pass tests.
function taskFenceHolds(cond: unknown, task: Record<string, unknown> | null): boolean {
  if (!task) return false;
  const values = conditionValues(cond);
  const columns = conditionColumns(cond);
  const numbers = conditionNumbers(cond);
  const epoch = columns.includes('orchestration_epoch') ? numbers.shift() : undefined;
  return (
    (!columns.includes('id') || values.includes(task.id)) &&
    (epoch === undefined || epoch === task.orchestrationEpoch) &&
    !values.includes(task.status) &&
    (!columns.includes('user_id') || values.includes(task.userId)) &&
    (!columns.includes('current_step_id') || values.includes(task.currentStepId)) &&
    (!columns.includes('current_round') || numbers[0] === task.currentRound) &&
    nullPredicatesHold(cond, task)
  );
}

function persistedRow(state: MockState) {
  return { ...state.taskStepRow, detectOutput: structuredClone(state.taskStepRow.detectOutput) };
}

function makeMockDb(state: MockState): Database {
  let nextId = 1;
  const db = {
    // Rolls the mock back on a throw, as Postgres rolls the claim's flip back.
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const row = { ...state.taskStepRow };
      const writes = state.updates.length;
      const task = state.taskRow && { ...state.taskRow };
      const event = state.continuationEvent;
      const resumeEvent = state.workspaceResumeEvent;
      const appSessionEvent = state.appSessionEvent;
      const invocation = state.invocation && { ...state.invocation };
      try {
        return await fn(db);
      } catch (err) {
        state.taskStepRow = row;
        state.taskRow = task;
        state.continuationEvent = event;
        state.workspaceResumeEvent = resumeEvent;
        state.appSessionEvent = appSessionEvent;
        if (invocation && state.invocation) Object.assign(state.invocation, invocation);
        state.updates.length = writes;
        throw err;
      }
    },
    select: () => ({
      from: (table: unknown) => {
        const tableName = tableNameOf(table);
        return {
          innerJoin: () => ({
            where: () => ({
              orderBy: () => ({
                limit: async () => (state.gate?.prior ? [{ formValues: state.gate.prior }] : []),
              }),
            }),
          }),
          where: (cond: unknown) => ({
            then: (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve),
            limit: async () => {
              if (tableName === 'tasks') return state.taskRow ? [state.taskRow] : [];
              if (tableName === 'task_steps') {
                return state.taskStepRow.id ? [persistedRow(state)] : [];
              }
              return tableName === 'cli_invocations' &&
                state.invocation &&
                state.invocation.endedAt === null &&
                !state.invocation.supersededAt
                ? [state.invocation]
                : [];
            },
            orderBy: () => ({
              then: (resolve: (value: unknown[]) => unknown) =>
                Promise.resolve(tableName === 'task_events' ? (state.gate?.checks ?? []) : []).then(
                  resolve,
                ),
              limit: async () => {
                if (
                  tableName === 'task_steps' &&
                  state.previousSetup &&
                  conditionValues(cond).includes('08a-browser-setup')
                )
                  return [state.previousSetup];
                return tableName === 'cli_invocations' &&
                  state.invocation &&
                  !state.invocation.consumedAt &&
                  !state.invocation.supersededAt
                  ? [state.invocation]
                  : [];
              },
            }),
            for: async () => {
              if (tableName === 'task_steps') {
                return refusedByRowGuard(cond, state.taskStepRow.status) ||
                  state.taskStepRow.status === 'failed'
                  ? []
                  : [persistedRow(state)];
              }
              if (tableName === 'cli_invocations')
                return state.invocation ? [state.invocation] : [];
              return tableName === 'tasks' && taskFenceHolds(cond, state.taskRow)
                ? [state.taskRow!]
                : [];
            },
          }),
        };
      },
    }),
    insert: (table: unknown) => {
      const tableName = tableNameOf(table);
      return {
        values: (v: Record<string, unknown>) => ({
          onConflictDoNothing: async () => undefined,
          then: (resolve: (value: unknown) => unknown) => {
            if (tableName === 'task_events') {
              const event = {
                id: randomUUID(),
                taskId: v.taskId as string,
                taskStepId: v.taskStepId as string,
                eventType: v.eventType as string,
                payload: v.payload as { version: number; rerunGeneration: number },
              };
              if (v.eventType === 'step.app_session_reopen') state.appSessionEvent = event;
              if (v.eventType === 'step.pre_form_continuation') state.continuationEvent = event;
              if (v.eventType === 'step.pre_form_workspace_resume_deferred')
                state.workspaceResumeEvent = event;
            }
            return Promise.resolve().then(resolve);
          },
          returning: async () => {
            const row = {
              id: `mock-${state.invocations ? state.invocations.length + 1 : nextId++}`,
              createdAt: new Date(),
              ...v,
            };
            if (tableName === 'cli_invocations' && state.invocations) {
              state.invocation = { ...row, endedAt: null };
              state.invocations.push(state.invocation);
            }
            if (tableName === 'task_steps') {
              state.taskStepRow = { ...state.taskStepRow, ...row };
            }
            return [row];
          },
          onConflictDoUpdate: async () => undefined,
        }),
      };
    },
    update: (table: unknown) => {
      const tableName = tableNameOf(table);
      return {
        set: (v: Record<string, unknown>) => ({
          where: (cond: unknown) => {
            const write = (): unknown[] => {
              state.beforeWrite?.(tableName, v);
              if (
                tableName === 'task_steps' &&
                (refusedByRowGuard(cond, state.taskStepRow.status) ||
                  state.taskStepRow.status === 'failed')
              ) {
                return [];
              }
              if (
                tableName === 'cli_invocations' &&
                state.invocation &&
                (!conditionValues(cond).includes(state.invocation.id) ||
                  !nullPredicatesHold(cond, state.invocation))
              )
                return [];
              if (tableName === 'tasks' && state.taskRow) {
                if ('modelIdentity' in v && !taskFenceHolds(cond, state.taskRow)) return [];
                Object.assign(state.taskRow, v);
                state.updates.push({ table: tableName, patch: v });
                return [state.taskRow];
              }
              state.updates.push({ table: tableName, patch: v });
              if (tableName === 'cli_invocations' && state.invocation) {
                Object.assign(state.invocation, v);
                return [state.invocation];
              }
              if (tableName === 'task_steps') {
                state.taskStepRow = {
                  ...state.taskStepRow,
                  ...v,
                  ...('detectOutput' in v ? { detectOutput: structuredClone(v.detectOutput) } : {}),
                };
                return [persistedRow(state)];
              }
              return [];
            };
            return {
              returning: async () => write(),
              // Awaited directly by a write that needs no row back.
              then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
                Promise.resolve()
                  .then(() => {
                    write();
                  })
                  .then(res, rej),
            };
          },
        }),
      };
    },
    query: {
      userStepCliPreferences: { findFirst: async () => undefined },
      userStepCliRolePreferences: { findFirst: async () => undefined },
      taskAttachments: { findMany: async () => [] },
      taskStepCliChoices: { findFirst: async () => undefined },
      tasks: {
        findFirst: async () => state.taskRow ?? undefined,
      },
      taskSteps: {
        findFirst: async ({ where }: { where: unknown }) =>
          state.gate ? gateRowLookup(state.gate, where) : undefined,
      },
      taskEvents: {
        findMany: async () => state.gate?.continuations ?? [],
        findFirst: async ({ where }: { where: unknown }) => {
          const values = conditionValues(where);
          if (
            values.includes('step.cleanup_defaults') &&
            values.includes('ts-1') &&
            values.includes('task-1')
          )
            return state.cleanupDefaults;
          if (values.includes('step.app_session_reopen')) return state.appSessionEvent;
          if (values.includes('step.pre_form_workspace_resume_deferred'))
            return state.workspaceResumeEvent;
          const columns = conditionColumns(where);
          if (values.includes('step.pre_form_continuation') || !columns.includes('event_type')) {
            const event = state.continuationEvent;
            return event &&
              (!columns.includes('task_id') || values.includes(event.taskId)) &&
              (!columns.includes('task_step_id') || values.includes(event.taskStepId)) &&
              (!columns.includes('event_type') || values.includes(event.eventType))
              ? event
              : undefined;
          }
          if (values.includes('step.form_submitted')) return state.gate?.submission;
          return state.gate?.checks.at(-1);
        },
      },
    },
  } as unknown as Database;
  return db;
}

function freshState(): MockState {
  return {
    taskStepRow: {
      id: 'ts-1',
      taskId: 'task-1',
      stepId: 'cfg-step',
      stepIndex: 0,
      title: 'cfg step',
      status: 'pending',
      formSchema: null,
      formValues: null,
      detectOutput: null,
      output: null,
      iterations: null,
      iterationCount: 0,
      errorMessage: null,
      startedAt: null,
      endedAt: null,
    },
    taskRow: null,
    updates: [],
  };
}

interface StepOpts {
  form?: (() => FormSchema | null) | undefined;
  hasFormMethod?: boolean;
  autoSubmitDefaults?: boolean;
}

function makeStep(opts: StepOpts): StepDefinition {
  const def: StepDefinition = {
    metadata: {
      id: 'cfg-step',
      workflowType: 'workflow',
      index: 0,
      title: 'cfg step',
      description: 'config test step',
      requiresCli: false,
      autoSubmitDefaults: opts.autoSubmitDefaults ?? false,
    },
    async detect() {
      return { ok: true };
    },
    async apply(_ctx, args) {
      return { applied: true, values: args.formValues };
    },
  };
  if (opts.hasFormMethod !== false && opts.form) {
    def.form = opts.form;
  }
  return def;
}

function run(
  state: MockState,
  stepDef: StepDefinition,
  formValues?: Record<string, unknown>,
  dispatch: Pick<
    Parameters<typeof advanceStep>[0],
    'providers' | 'deps' | 'epoch' | 'round' | 'canRetry'
  > = {},
) {
  return advanceStep({
    db: makeMockDb(state),
    taskId: 'task-1',
    userId: 'user-1',
    repoPath: '/tmp',
    workspacePath: '/tmp',
    cliProviderId: null,
    stepDef,
    ...(formValues ? { formValues } : {}),
    ...dispatch,
  });
}

const ZERO_FIELD_FORM: FormSchema = { title: 'Info only', fields: [], submitLabel: 'OK' };

describe('pre-form report completion', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('hands the accumulated report to the form instead of only the last invocation output', async () => {
    vi.stubEnv('HAIVE_TEST_BYPASS_LLM', '1');
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    const form = vi.fn((_ctx, _detected, output) => ({
      title: 'Findings',
      fields: [
        { type: 'note' as const, id: 'report', label: 'Report', body: JSON.stringify(output) },
      ],
    }));
    const def = makeStep({});
    def.form = form;
    def.llm = {
      preForm: true,
      requiredCapabilities: [],
      buildPrompt: () => '',
      bypassStub: () => ({ last: true }),
      completePreForm: async () => ({
        llmOutput: { initial: true, last: true },
        continueRequested: false,
      }),
    };
    expect((await run(state, def)).status).toBe('waiting_form');
    expect(form.mock.calls[0]![2]).toEqual({ initial: true, last: true });
  });

  it.each([null, { acknowledged: true }])(
    'consumes the completed invocation and clears any previous answers (%j) while follow-up work is owed',
    async (formValues) => {
      const state = freshState();
      state.taskStepRow.formValues = formValues;
      state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
      state.invocation = {
        id: 'inv-1',
        endedAt: new Date(),
        exitCode: 0,
        rawOutput: '{"findings":[]}',
        parsedOutput: null,
        errorMessage: null,
      };
      const form = vi.fn(() => ZERO_FIELD_FORM);
      const def = makeStep({ form });
      def.llm = {
        preForm: true,
        requiredCapabilities: [],
        buildPrompt: () => '',
        completePreForm: async ({ llmInvocationId }) => {
          expect(llmInvocationId).toBe('inv-1');
          return { llmOutput: { findings: [] }, continueRequested: true };
        },
      };
      // No worker dependencies are supplied: a fresh dispatch must fail instead of
      // replaying the just-consumed result and showing a premature results form.
      expect((await run(state, def)).status).toBe('failed');
      expect(state.invocation.consumedAt).toBeInstanceOf(Date);
      expect(form).not.toHaveBeenCalled();
      expect(state.taskStepRow.formSchema).toBeNull();
      expect(state.taskStepRow.formValues).toBeNull();
    },
  );

  it('does not consume a newer live invocation when the completed report is replayed', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    state.invocation = {
      id: 'inv-completed',
      endedAt: new Date(),
      exitCode: 0,
      rawOutput: '{"findings":[]}',
      parsedOutput: null,
      errorMessage: null,
    };
    const followup = {
      id: 'inv-followup',
      startedAt: new Date(),
      endedAt: null,
      exitCode: null,
      consumedAt: null,
      rawOutput: null,
      parsedOutput: null,
      errorMessage: null,
    };
    const form = vi.fn(() => ZERO_FIELD_FORM);
    const def = makeStep({ form });
    def.llm = {
      preForm: true,
      requiredCapabilities: [],
      buildPrompt: () => '',
      completePreForm: async ({ llmInvocationId }) => {
        expect(llmInvocationId).toBe('inv-completed');
        state.invocation = followup;
        return { llmOutput: { findings: [] }, continueRequested: true };
      },
    };
    expect((await run(state, def)).status).toBe('waiting_cli');
    expect(followup.consumedAt).toBeNull();
    expect(form).not.toHaveBeenCalled();
  });
});

describe('pre-form continuation dispatch and recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('HAIVE_TEST_BYPASS_LLM', '0');
    vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
    vi.spyOn(configService, 'get').mockResolvedValue(null);
    vi.spyOn(dispatcher, 'resolveTaskDispatch').mockResolvedValue({
      mode: 'cli',
      providerId: 'provider',
      invocation: { kind: 'cli', spec: {} },
    } as unknown as Awaited<ReturnType<typeof dispatcher.resolveTaskDispatch>>);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  // The journal models the consumer's independent durable store; each advance
  // rebuilds its DB/context and reads serialized detection, never a closure cursor.
  function sequence(limit = 52) {
    const state = freshState();
    state.taskRow = {
      id: 'task-1',
      status: 'running',
      orchestrationEpoch: 0,
      autoContinue: false,
      summaryLlmEnabled: false,
    };
    state.invocations = [];
    const accepted = new Map<string, number>();
    state.beforeWrite = (table, patch) => {
      if (table === 'cli_invocations' && patch.consumedAt)
        expect(accepted.has(state.invocation!.id as string)).toBe(true);
    };
    const form = vi.fn(() => ZERO_FIELD_FORM);
    const def = makeStep({ form });
    def.detect = vi.fn(async () => ({ pass: 0 }));
    def.llm = {
      preForm: true,
      requiredCapabilities: [],
      buildPrompt: ({ detected }) => JSON.stringify(detected),
      prepare: async ({ detected }) => {
        (detected as { pass: number }).pass = accepted.size;
      },
      completePreForm: async ({ detected, llmInvocationId, llmOutput }) => {
        expect(llmInvocationId).toBe(state.invocation!.id);
        expect(state.invocation!.consumedAt).toBeUndefined();
        const pass = (detected as { pass: number }).pass;
        expect(JSON.parse(llmOutput as string)).toEqual({ pass });
        if (!accepted.has(llmInvocationId!)) {
          expect(pass).toBe(accepted.size);
          accepted.set(llmInvocationId!, pass);
        }
        return { llmOutput: { accepted: accepted.size }, continueRequested: accepted.size < limit };
      },
    };
    const enqueue = vi.fn(async () => {
      expect(state.taskStepRow.detectOutput).toEqual({ pass: accepted.size });
      expect(
        state
          .invocations!.slice(0, -1)
          .every((r) => accepted.has(r.id as string) && (r.consumedAt || r.supersededAt)),
      ).toBe(true);
    });
    const advance = () =>
      run(state, def, undefined, {
        providers: [],
        deps: { enqueueCliInvocation: enqueue },
        epoch: state.taskRow!.orchestrationEpoch as number,
      });
    const finish = () =>
      Object.assign(state.invocation!, {
        endedAt: new Date(),
        exitCode: 0,
        rawOutput: JSON.stringify(state.taskStepRow.detectOutput),
      });
    return { state, accepted, def, form, enqueue, advance, finish };
  }

  it('completes 52 distinct passes, records acceptance before consume and never dispatches twice on a duplicate advance', async () => {
    const h = sequence();
    expect((await h.advance()).status).toBe('waiting_cli');
    for (let pass = 0; pass < 52; pass++) {
      expect((await h.advance()).status).toBe('waiting_cli');
      expect(h.enqueue).toHaveBeenCalledTimes(pass + 1);
      expect(h.form).not.toHaveBeenCalled();
      h.finish();
      expect((await h.advance()).status).toBe(pass === 51 ? 'waiting_form' : 'waiting_cli');
    }
    expect(h.accepted.size).toBe(52);
    expect(new Set(h.state.invocations!.map((r) => r.id)).size).toBe(52);
    expect(h.def.detect).toHaveBeenCalledOnce();
    expect(h.state.taskStepRow.iterations).toBeNull();
    expect(h.form).toHaveBeenCalledOnce();
    h.state.taskStepRow.formValues = {};
    expect((await h.advance()).status).toBe('done');
    expect(h.enqueue).toHaveBeenCalledTimes(52);
    expect(h.state.taskStepRow.output).toMatchObject({ applied: true });
  });

  it.each(['result', 'accepted', 'consumed'] as const)(
    'restarts after %s without losing or charging a pass twice',
    async (point) => {
      const h = sequence(3);
      await h.advance();
      h.finish();
      if (point !== 'result') {
        let snapshot: ReturnType<typeof structuredClone>;
        const beforeWrite = h.state.beforeWrite;
        h.state.beforeWrite = (table, patch) => {
          beforeWrite?.(table, patch);
          const consume = table === 'cli_invocations' && patch.consumedAt;
          const nextPrepare = table === 'task_steps' && patch.detectOutput;
          if ((point === 'accepted' && consume) || (point === 'consumed' && nextPrepare)) {
            snapshot = {
              row: persistedRow(h.state),
              invocation: { ...h.state.invocation },
            };
            throw new Error('simulated process death');
          }
        };
        await h.advance(); // Discard the dying process's catch writes at the crash cut.
        const saved = snapshot as {
          row: Record<string, unknown>;
          invocation: Record<string, unknown>;
        };
        expect(saved).toBeDefined();
        h.state.taskStepRow = saved.row;
        h.state.invocation = saved.invocation;
        h.state.invocations![0] = saved.invocation;
        delete h.state.beforeWrite;
      }
      h.state.taskStepRow.detectOutput = structuredClone(h.state.taskStepRow.detectOutput);
      expect((await h.advance()).status).toBe('waiting_cli');
      expect(h.enqueue).toHaveBeenCalledTimes(2);
      expect(h.accepted.size).toBe(1);
      expect(h.state.taskStepRow.detectOutput).toEqual({ pass: 1 });
      h.finish();
      expect((await h.advance()).status).toBe('waiting_cli');
      h.finish();
      expect((await h.advance()).status).toBe('waiting_form');
      expect([...h.accepted.values()]).toEqual([0, 1, 2]);
      expect(h.enqueue).toHaveBeenCalledTimes(3);
    },
  );

  it.each(['Stop', 'Retry', 'Cancel'] as const)(
    '%s overtakes completion before the next dispatch',
    async (action) => {
      const h = sequence(3);
      await h.advance();
      h.finish();
      const complete = h.def.llm!.completePreForm!;
      h.def.llm!.completePreForm = async (args) => {
        const result = await complete(args);
        if (action === 'Cancel') h.state.taskRow!.status = 'cancelled';
        else if (action === 'Stop') {
          h.state.taskRow!.status = 'failed';
          h.state.taskStepRow.status = 'failed';
        } else {
          h.state.taskRow!.orchestrationEpoch = 1;
          h.state.taskStepRow.status = 'pending';
          h.state.taskStepRow.detectOutput = null;
        }
        await vi.advanceTimersByTimeAsync(2000);
        return result;
      };
      expect((await h.advance()).status).toBe(action === 'Cancel' ? 'failed' : 'superseded');
      expect(h.enqueue).toHaveBeenCalledOnce();
      expect(h.state.invocation!.consumedAt).toBeUndefined();
      if (action === 'Retry') {
        h.def.llm!.completePreForm = complete;
        h.state.invocation!.supersededAt = new Date();
        expect((await h.advance()).status).toBe('waiting_cli');
        expect(h.state.taskStepRow.detectOutput).toEqual({ pass: 1 });
        expect(h.enqueue).toHaveBeenCalledTimes(2);
        expect(h.accepted.size).toBe(1);
      }
    },
  );

  it('fails cleanly when the consumer throws at its injected ceiling', async () => {
    const h = sequence(3);
    await h.advance();
    h.finish();
    const complete = h.def.llm!.completePreForm!;
    h.def.llm!.completePreForm = async (args) => {
      const result = await complete(args);
      if (h.accepted.size >= 1) throw new Error('Consumer pass ceiling reached');
      return result;
    };
    expect((await h.advance()).status).toBe('failed');
    expect(h.state.taskStepRow.errorMessage).toBe('Consumer pass ceiling reached');
    expect(h.enqueue).toHaveBeenCalledOnce();
    expect(h.form).not.toHaveBeenCalled();
  });
});

const QUESTION_FORM: FormSchema = {
  title: 'Pick',
  fields: [
    {
      type: 'radio',
      id: 'action',
      label: 'Action',
      options: [
        { value: 'update', label: 'Update' },
        { value: 'skip', label: 'Skip' },
      ],
      default: 'update',
      required: true,
    },
    { type: 'checkbox', id: 'flag', label: 'Flag', default: true },
  ],
};

describe('advanceStep auto-continue', () => {
  for (const picker of [
    preRagSourceSelectionStep,
    workflowRagSourceSelectionStep,
    ragSourceSelectionStep,
  ]) {
    it(`${picker.metadata.id}: auto mode parks for the current RAG scope despite saved defaults`, async () => {
      const state = freshState();
      state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
      const apply = vi.fn(async () => ({}));
      const result = await run(state, {
        ...picker,
        shouldRun: async () => true,
        detect: async () => ({
          framework: null,
          tree: [
            { path: 'src', label: 'src', fileCount: 3 },
            { path: 'vendor', label: 'vendor', fileCount: 1000 },
          ],
          defaultExcludeGlobs: ['vendor'],
          extensionSet: ['.ts'],
          totalCodeFiles: 1003,
        }),
        apply,
      });
      expect(result.status).toBe('waiting_form');
      expect(apply).not.toHaveBeenCalled();
      expect((state.taskStepRow.formSchema as FormSchema).fields[0]).toMatchObject({
        type: 'directory-tree',
        defaults: ['src'],
      });
    });
  }

  it('database restoration waits for the user in automatic mode even with a restore pre-answer', async () => {
    const state = freshState();
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: { '01c1-restore-database': { action: 'restore:snapshot-A' } },
    };
    const apply = vi.fn(async () => ({ imported: false }));
    const step = {
      ...restoreDatabaseStep,
      shouldRun: async () => true,
      detect: async () => ({
        repoSubpath: 'project',
        workspace: null,
        dbUploadId: null,
        dumpWorkerPath: null,
        dumpRunnerPath: null,
        databaseSnapshotId: 'snapshot-A',
        snapshotEngine: 'postgres',
        checkpoint: {
          id: 'snapshot-A',
          sourceTaskId: 'task-A',
          sourceTaskTitle: 'Installed Drupal',
          createdAt: '2026-10-05T08:30:00Z',
          engine: 'postgres',
          engineVersion: '17',
        },
      }),
      apply,
    };
    expect((await run(state, step)).status).toBe('waiting_form');
    expect(apply).not.toHaveBeenCalled();
    expect((state.taskStepRow.formSchema as FormSchema).title).toBe('Restore project database');
    expect((await run(state, step, { action: 'skip' })).status).toBe('done');
    expect(apply).toHaveBeenCalledOnce();
  });

  it('shows an incomplete audit before gate 1 even with a continue preset', async () => {
    const state = freshState();
    const id = resolveSpecWarningsStep.metadata.id;
    state.taskStepRow.stepId = id;
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: { [id]: { action: 'continue' } },
    };
    const step = {
      ...resolveSpecWarningsStep,
      shouldRun: async () => true,
      detect: async () => ({
        spec: 'Draft',
        specFilePath: 'spec-review.md',
        findings: [],
        blockingCount: 0,
        advisoryCount: 0,
        hasAuditFindings: false,
        revising: true,
        auditIncomplete: true,
      }),
    };
    expect((await run(state, step)).status).toBe('waiting_form');
    expect(state.taskStepRow.formValues).toBeNull();
    expect((await run(state, step, { action: 'continue' })).status).toBe('done');
  });

  it('still auto-submits a revise round whose audit is complete', async () => {
    const state = freshState();
    const id = resolveSpecWarningsStep.metadata.id;
    state.taskStepRow.stepId = id;
    state.taskRow = { id: 'task-1', autoContinue: false, preAnswers: null };
    const step = {
      ...resolveSpecWarningsStep,
      shouldRun: async () => true,
      detect: async () => ({
        spec: 'Draft',
        specFilePath: 'spec-review.md',
        findings: [],
        blockingCount: 0,
        advisoryCount: 0,
        hasAuditFindings: false,
        revising: true,
        auditIncomplete: false,
      }),
      apply: async () => ({}),
    };
    expect((await run(state, step as never)).status).toBe('done');
  });

  it('always-wait steps require an explicit submission despite auto mode, pre-answers and defaults', async () => {
    const state = freshState();
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: { 'cfg-step': { action: 'update' } },
    };
    const step = makeStep({
      form: () => ({ ...QUESTION_FORM, autoSubmit: true }),
      autoSubmitDefaults: true,
    });
    step.metadata.alwaysWaitForUser = true;
    const apply = vi.fn(step.apply);
    step.apply = apply;
    expect((await run(state, step)).status).toBe('waiting_form');
    expect(apply).not.toHaveBeenCalled();
    expect((await run(state, step, { action: 'skip', flag: false })).status).toBe('done');
    expect(apply).toHaveBeenCalledOnce();
  });

  it('auto mode passes zero-field info forms without stopping', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    const result = await run(state, makeStep({ form: () => ZERO_FIELD_FORM }));
    expect(result.status).toBe('done');
    expect(state.taskStepRow.formValues).toEqual({});
  });

  it('auto mode parks a recovered app session without an origin until Finish', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    state.taskStepRow.stepId = runAppReadyStep.metadata.id;
    const commit = 'a'.repeat(40);
    const ref = 'refs/heads/main';
    const detect = vi.fn().mockResolvedValue({
      mode: 'host',
      hasGit: true,
      hasOrigin: false,
      landedCommit: { commit, ref, head: 'parent', tree: 'tree', paths: ['a.txt'] },
      commitPreview: { head: commit, ref, tree: 'tree', paths: [] },
    });
    const apply = vi.fn().mockResolvedValue({ finished: true, committed: true, commitSha: commit });
    const result = await run(state, { ...runAppReadyStep, detect, apply } as StepDefinition);
    expect(result.status).toBe('waiting_form');
    expect(apply).not.toHaveBeenCalled();
    expect(state.taskStepRow.formSchema).toMatchObject({
      fields: [{ type: 'note', body: expect.stringContaining(`already committed as ${commit}`) }],
    });
  });

  it('missing task row behaves like auto mode (legacy fixtures)', async () => {
    const state = freshState();
    state.taskRow = null;
    const result = await run(state, makeStep({ form: () => ZERO_FIELD_FORM }));
    expect(result.status).toBe('done');
  });

  it('auto mode still stops on forms with real questions and no pre-answer', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    const result = await run(state, makeStep({ form: () => QUESTION_FORM }));
    expect(result.status).toBe('waiting_form');
    expect(state.taskStepRow.status).toBe('waiting_form');
    // Stamped by the write that parks, so no instant exists where the form is parked unstamped.
    expect(
      state.updates.find((u) => u.table === 'task_steps' && u.patch.status === 'waiting_form')
        ?.patch,
    ).toMatchObject({ waitingStartedAt: expect.any(Date) });
  });

  it('auto mode never auto-passes submitAction retry forms', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    const retryForm: FormSchema = { ...ZERO_FIELD_FORM, submitAction: 'retry' };
    const result = await run(state, makeStep({ form: () => retryForm }));
    expect(result.status).toBe('waiting_form');
  });

  it('auto mode submits a valid pre-answer and fills omitted fields from defaults', async () => {
    const state = freshState();
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: { 'cfg-step': { action: 'skip' } },
    };
    const result = await run(state, makeStep({ form: () => QUESTION_FORM }));
    expect(result.status).toBe('done');
    const values = state.taskStepRow.formValues as Record<string, unknown>;
    expect(values.action).toBe('skip');
    // omitted checkbox falls back to the (overlaid) schema default
    expect(values.flag).toBe(true);
  });

  it.each([
    {
      step: syncBaseStep,
      detected: {
        hasGit: true,
        baseBranch: 'main',
        hasOrigin: false,
        currentBranch: 'main',
        fetchOk: false,
        fetchError: null,
        compareError: null,
        behindBy: 0,
        aheadBy: 0,
        diverged: false,
        branchName: null,
        parentBranch: 'main',
      },
      preset: { base: '   ' },
    },
    {
      step: verifyEnvironmentStep,
      detected: { envTemplateId: 'fixture', imageRef: 'fixture', checks: buildSmokeChecks({}) },
      preset: { selectedChecks: [] },
    },
    {
      step: declareDepsStep,
      detected: {
        runtimes: [],
        containerTool: 'none',
        webserver: 'nginx-fpm',
        ddevProjectName: null,
        database: { kind: 'none', version: null },
        suggestedLsp: [],
        cliSupportsLsp: false,
      },
      preset: { runtimes: [] },
    },
  ])('auto-submits the existing $step.metadata.id preset', async ({ step, detected, preset }) => {
    const state = freshState();
    const id = step.metadata.id;
    state.taskStepRow.stepId = id;
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: { [id]: preset } };
    // Exercise the real form through the runner without running repository or container operations.
    const result = await run(state, {
      ...makeStep({}),
      metadata: step.metadata,
      detect: async () => detected,
      form: step.form!,
    });
    expect(result.status).toBe('done');
    expect(state.taskStepRow.formValues).toMatchObject(preset);
  });

  it('auto mode falls back to waiting_form when the pre-answer fails validation', async () => {
    const state = freshState();
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: { 'cfg-step': { action: 'not-an-option' } },
    };
    const result = await run(state, makeStep({ form: () => QUESTION_FORM }));
    expect(result.status).toBe('waiting_form');
    expect(state.taskStepRow.status).toBe('waiting_form');
    expect(state.taskStepRow.errorMessage).toBeNull();
    // Invalid option must NOT be forced into the persisted schema defaults.
    const schema = state.taskStepRow.formSchema as FormSchema;
    const radio = schema.fields.find((f) => f.id === 'action');
    expect(radio && 'default' in radio ? radio.default : undefined).toBe('update');
  });

  it('pre-answers overlay the persisted schema defaults for forms that stop', async () => {
    const state = freshState();
    state.taskRow = {
      id: 'task-1',
      autoContinue: false,
      preAnswers: { 'cfg-step': { action: 'skip', flag: false } },
    };
    const result = await run(state, makeStep({ form: () => QUESTION_FORM }));
    expect(result.status).toBe('waiting_form');
    const schema = state.taskStepRow.formSchema as FormSchema;
    const radio = schema.fields.find((f) => f.id === 'action');
    const checkbox = schema.fields.find((f) => f.id === 'flag');
    expect(radio && 'default' in radio ? radio.default : undefined).toBe('skip');
    expect(checkbox && 'default' in checkbox ? checkbox.default : undefined).toBe(false);
  });

  it.each([
    ['workflow', 'new-provider', 2, 'skipped', null],
    ['onboarding', null, 2, 'skipped', null],
    ['workflow', null, undefined, 'skipped', 'previous-model'],
    ['onboarding', null, 1, 'superseded', 'previous-model'],
  ] as const)(
    'handles a skipped %s canary with provider %s and epoch %s',
    async (pipeline, cliProviderId, epoch, status, expectedModel) => {
      const step = makeModelHealthStep(pipeline) as StepDefinition;
      const state = freshState();
      state.taskStepRow.stepId = step.metadata.id;
      state.taskRow = {
        id: 'task-1',
        userId: 'user-1',
        status: 'running',
        currentStepId: step.metadata.id,
        currentRound: 0,
        orchestrationEpoch: 2,
        modelIdentity: { served: 'previous-model' },
      };
      const enabled = vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
      try {
        const result = await advanceStep({
          db: makeMockDb(state),
          taskId: 'task-1',
          userId: 'user-1',
          repoPath: '/tmp',
          workspacePath: '/tmp',
          cliProviderId,
          stepDef: step,
          epoch,
        });
        expect(result.status).toBe(status);
        expect(
          enabled.mock.calls.some(([key]) => key === CONFIG_KEYS.MODEL_HEALTH_CHECK_ENABLED),
        ).toBe(cliProviderId !== null);
        expect(state.taskRow.modelIdentity).toEqual(expectedModel && { served: expectedModel });
      } finally {
        enabled.mockRestore();
      }
    },
  );

  it.each([
    ['task', { id: 'another-task' }],
    ['user', { userId: 'another-user' }],
    ['step', { currentStepId: 'another-step' }],
    ['round', { currentRound: 4 }],
    ['dead task', { deadAt: new Date() }],
    ['stopped task', { status: 'failed' }],
  ] as const)(
    'leaves the previous model alone on a skipped canary after a change of %s',
    async (_, change) => {
      const step = makeModelHealthStep('workflow') as StepDefinition;
      const state = freshState();
      state.taskStepRow.stepId = step.metadata.id;
      state.taskRow = {
        id: 'task-1',
        userId: 'user-1',
        status: 'running',
        currentStepId: step.metadata.id,
        currentRound: 0,
        orchestrationEpoch: 2,
        modelIdentity: { served: 'previous-model' },
        ...change,
      };
      await run(state, step, undefined, { epoch: 2 });
      expect(state.taskRow.modelIdentity).toEqual({ served: 'previous-model' });
    },
  );

  it.each([
    ['workflow', 1, 'Provider unavailable'],
    ['onboarding', 0, 'empty response'],
  ] as const)(
    'clears the previous model when the new %s canary fails',
    async (pipeline, exitCode, reason) => {
      const step = makeModelHealthStep(pipeline) as StepDefinition;
      const state = freshState();
      state.taskRow = {
        id: 'task-1',
        userId: 'user-1',
        status: 'running',
        currentStepId: step.metadata.id,
        currentRound: 0,
        orchestrationEpoch: 2,
        autoContinue: false,
        modelIdentity: { served: 'previous-model' },
      };
      Object.assign(state.taskStepRow, { stepId: step.metadata.id, status: 'waiting_cli' });
      state.invocation = {
        id: 'inv-2',
        cliProviderId: 'new-provider',
        endedAt: new Date(),
        exitCode,
        errorMessage: exitCode === 0 ? null : reason,
        rawOutput: '',
      };

      expect(await run(state, step, undefined, { epoch: 2 })).toMatchObject({
        status: 'failed',
        row: { errorMessage: expect.stringContaining(reason) },
      });
      expect(state.taskRow.modelIdentity).toBeNull();
    },
  );

  it.each([
    ['another step', 'other-llm-step', 2],
    ['a canary pass without an epoch', null, undefined],
  ] as const)('keeps the task model for %s', async (_label, stepId, epoch) => {
    const health = makeModelHealthStep('workflow') as StepDefinition;
    const step = stepId ? { ...health, metadata: { ...health.metadata, id: stepId } } : health;
    const state = freshState();
    state.taskRow = {
      id: 'task-1',
      userId: 'user-1',
      status: 'running',
      currentStepId: step.metadata.id,
      currentRound: 0,
      orchestrationEpoch: 2,
      autoContinue: false,
      modelIdentity: { served: 'previous-model' },
    };
    Object.assign(state.taskStepRow, { stepId: step.metadata.id, status: 'waiting_cli' });
    state.invocation = {
      id: 'inv-2',
      cliProviderId: 'new-provider',
      endedAt: new Date(),
      exitCode: 1,
      errorMessage: 'Provider unavailable',
      rawOutput: '',
    };

    await run(state, step, undefined, epoch === undefined ? {} : { epoch });
    expect(state.taskRow.modelIdentity).toEqual({ served: 'previous-model' });
    expect(
      state.updates.some((u) => u.table === 'tasks' && 'modelIdentity' in (u.patch as object)),
    ).toBe(false);
  });

  it.each(['workflow', 'onboarding'])(
    'reports a failed %s health call without a second confirmation when auto-continue is switched off',
    async (pipeline) => {
      const step = makeModelHealthStep(pipeline) as StepDefinition;
      const state = freshState();
      state.taskRow = { id: 'task-1', autoContinue: false };
      Object.assign(state.taskStepRow, { stepId: step.metadata.id, status: 'waiting_cli' });
      state.invocation = {
        id: 'inv-1',
        endedAt: new Date(),
        exitCode: 1,
        errorMessage: 'Provider unavailable',
      };

      expect(await run(state, step)).toMatchObject({
        status: 'failed',
        row: { errorMessage: 'cli invocation failed: Provider unavailable', formSchema: null },
      });
    },
  );

  it.each([false, true])(
    'validates the completed canary reply immediately with auto-continue %s',
    async (autoContinue) => {
      const step = makeModelHealthStep('workflow') as StepDefinition;
      const state = freshState();
      state.taskRow = { id: 'task-1', autoContinue };
      Object.assign(state.taskStepRow, { stepId: step.metadata.id, status: 'waiting_cli' });
      state.invocation = { id: 'inv-1', endedAt: new Date(), exitCode: 0, rawOutput: '' };

      expect(await run(state, step)).toMatchObject({
        status: 'failed',
        row: { errorMessage: expect.stringContaining('empty response'), formSchema: null },
      });
    },
  );

  it('explains what Continue starts before a fresh manual model health check', async () => {
    const step = makeModelHealthStep('workflow') as StepDefinition;
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: false };
    state.taskStepRow.stepId = step.metadata.id;
    step.shouldRun = async () => true;
    expect(await run(state, step)).toMatchObject({
      status: 'waiting_form',
      row: { waitingStartedAt: expect.any(Date) },
      formSchema: { submitLabel: 'Continue', description: expect.stringContaining('Continue') },
    });
  });

  it('keeps driving the DAG after auto-continue is switched off and surfaces its failure', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: false };
    state.taskStepRow.status = 'waiting_cli';
    const step = makeStep({});
    step.dagExecute = { requiredCapabilities: [], buildCoderPrompt: () => 'code' };
    const phase = vi
      .spyOn(dagExecutor, 'resolveDagPhase')
      .mockImplementationOnce(async (_db, _step, row) => ({
        resolved: false,
        result: { status: 'waiting_cli', row },
      }))
      .mockImplementationOnce(async (_db, _step, row) => ({
        resolved: false,
        result: { status: 'failed', row, error: 'coder failed' },
      }));
    try {
      expect(await run(state, step)).toMatchObject({
        status: 'waiting_cli',
        row: { formSchema: null },
      });
      expect(await run(state, step)).toMatchObject({ status: 'failed', error: 'coder failed' });
      expect(phase).toHaveBeenCalledTimes(2);
    } finally {
      phase.mockRestore();
    }
  });

  it.each([
    { exitCode: 1, errorMessage: null, failed: true },
    { exitCode: 0, errorMessage: 'private diagnostic', failed: true },
    { exitCode: 0, errorMessage: null, failed: false },
  ])(
    'explains only a failed optional plan call on Continue ($exitCode, $errorMessage)',
    async ({ exitCode, errorMessage, failed }) => {
      const state = freshState();
      const step = planReconcileStep as StepDefinition;
      state.taskRow = { id: 'task-1', autoContinue: false };
      Object.assign(state.taskStepRow, {
        stepId: step.metadata.id,
        status: 'waiting_cli',
        detectOutput: {
          repositoryId: 'repo',
          planRead: { nodes: [], edges: [], codeLinks: [] },
          nodeCount: 1,
          changedPaths: ['src/example.ts'],
        },
      });
      state.invocation = {
        id: 'inv-1',
        endedAt: new Date(),
        exitCode,
        errorMessage,
        parsedOutput: { ops: [] },
        rawOutput: 'private output',
      };

      expect(await run(state, step)).toMatchObject({
        status: 'waiting_form',
        row: { waitingStartedAt: expect.any(Date), errorMessage: null },
        formSchema: { fields: [], submitLabel: 'Continue' },
      });
      const { description } = state.taskStepRow.formSchema as FormSchema;
      if (failed) {
        expect(description).toMatch(/optional .*failed.*continue.*without/i);
        expect(description).not.toContain('private');
      } else {
        expect(description).toBe(step.metadata.description);
      }
      expect(await run(state, step, {})).toMatchObject({
        status: 'done',
        output: {
          applied: 0,
          summary: failed
            ? expect.stringContaining('skipped')
            : expect.stringContaining('already describes'),
        },
      });
    },
  );

  it('still offers manual confirmation after a pre-form call', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: false };
    state.taskStepRow.status = 'waiting_cli';
    state.invocation = { id: 'inv-1', endedAt: new Date(), exitCode: 0, rawOutput: 'ok' };
    const step = makeStep({});
    step.llm = { preForm: true, requiredCapabilities: [], buildPrompt: () => '' };
    expect((await run(state, step)).status).toBe('waiting_form');
  });

  it('manual mode pauses formless steps on a synthesized Continue schema', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: false, preAnswers: null };
    const result = await run(state, makeStep({}));
    expect(result.status).toBe('waiting_form');
    const schema = state.taskStepRow.formSchema as FormSchema;
    expect(schema.fields).toEqual([]);
    expect(schema.submitLabel).toBe('Continue');
    expect(schema.title).toBe('cfg step');

    // Submitting the empty confirm advances to apply.
    const second = await run(state, makeStep({}), {});
    expect(second.status).toBe('done');
  });

  it('manual mode leaves steps with real forms unchanged', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: false, preAnswers: null };
    const result = await run(state, makeStep({ form: () => QUESTION_FORM }));
    expect(result.status).toBe('waiting_form');
    const schema = state.taskStepRow.formSchema as FormSchema;
    expect(schema.fields).toHaveLength(2);
  });

  it('manual mode pauses zero-field info forms too', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: false, preAnswers: null };
    const result = await run(state, makeStep({ form: () => ZERO_FIELD_FORM }));
    expect(result.status).toBe('waiting_form');
  });

  it('auto mode submits step field defaults when autoSubmitDefaults is set', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    const result = await run(
      state,
      makeStep({ form: () => QUESTION_FORM, autoSubmitDefaults: true }),
    );
    expect(result.status).toBe('done');
    const values = state.taskStepRow.formValues as Record<string, unknown>;
    expect(values.action).toBe('update');
    expect(values.flag).toBe(true);
  });

  it('autoSubmitDefaults never auto-submits a form carrying the fix-loop gate field', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    const gate: FormSchema = {
      title: 'Gate',
      fields: [
        {
          type: 'radio',
          id: FIX_LOOP_ACTION_FIELD,
          label: 'Proceed?',
          options: [
            { value: 'continue', label: 'Go' },
            { value: 'abort', label: 'Stop' },
          ],
          default: 'continue',
        },
      ],
    };
    const result = await run(state, makeStep({ form: () => gate, autoSubmitDefaults: true }));
    expect(result.status).toBe('waiting_form');
    expect(state.taskStepRow.formValues).toBeNull();
  });

  it('a gate pre-answer is never auto-submitted into a gate form', async () => {
    const state = freshState();
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: { 'cfg-step': { [FIX_LOOP_ACTION_FIELD]: 'continue' } },
    };
    const gate: FormSchema = {
      title: 'Gate',
      fields: [
        {
          type: 'radio',
          id: FIX_LOOP_ACTION_FIELD,
          label: 'Proceed?',
          options: [
            { value: 'continue', label: 'Go' },
            { value: 'abort', label: 'Stop' },
          ],
          default: 'continue',
        },
      ],
    };
    const result = await run(state, makeStep({ form: () => gate }));
    expect(result.status).toBe('waiting_form');
    expect(state.taskStepRow.formValues).toBeNull();
  });

  it('a pre-answer to a non-gate form is still auto-submitted', async () => {
    const state = freshState();
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: { 'cfg-step': { action: 'update' } },
    };
    const result = await run(state, makeStep({ form: () => QUESTION_FORM }));
    expect(result.status).toBe('done');
    expect((state.taskStepRow.formValues as Record<string, unknown>).action).toBe('update');
  });

  it('a gate form that sets its own autoSubmit still waits for a person', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: false, preAnswers: null };
    const gate: FormSchema = {
      title: 'Gate',
      autoSubmit: true,
      fields: [
        {
          type: 'radio',
          id: FIX_LOOP_ACTION_FIELD,
          label: 'Proceed?',
          options: [{ value: 'continue', label: 'Go' }],
          default: 'continue',
        },
      ],
    };
    const result = await run(state, makeStep({ form: () => gate }));
    expect(result.status).toBe('waiting_form');
  });

  it('autoSubmitDefaults still stops when a required field has no default', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    const requiredNoDefault: FormSchema = {
      title: 'Need input',
      fields: [{ type: 'text', id: 'name', label: 'Name', required: true }],
    };
    const result = await run(
      state,
      makeStep({ form: () => requiredNoDefault, autoSubmitDefaults: true }),
    );
    expect(result.status).toBe('waiting_form');
  });

  it('autoSubmitDefaults does not auto-submit when auto-continue is off', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: false, preAnswers: null };
    const result = await run(
      state,
      makeStep({ form: () => QUESTION_FORM, autoSubmitDefaults: true }),
    );
    expect(result.status).toBe('waiting_form');
  });

  it('pauseFormOnRetry stops an autoSubmitDefaults step at its form and clears the flag', async () => {
    // A user clicked Retry on a step that would normally auto-submit its defaults.
    const state = freshState();
    state.taskStepRow.pauseFormOnRetry = true;
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    const result = await run(
      state,
      makeStep({ form: () => QUESTION_FORM, autoSubmitDefaults: true }),
    );
    expect(result.status).toBe('waiting_form');
    expect(state.taskStepRow.status).toBe('waiting_form');
    // One-shot: cleared on park so a later automatic re-run auto-continues normally.
    expect(state.taskStepRow.pauseFormOnRetry).toBe(false);
  });

  it('pauseFormOnRetry stops zero-field info forms that would otherwise auto-pass', async () => {
    const state = freshState();
    state.taskStepRow.pauseFormOnRetry = true;
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    const result = await run(state, makeStep({ form: () => ZERO_FIELD_FORM }));
    expect(result.status).toBe('waiting_form');
    expect(state.taskStepRow.pauseFormOnRetry).toBe(false);
  });

  it.each([
    [2, 'remove_only', false, 'merge_remove'],
    [3, 'remove_only', false, 'remove_only'],
    [3, 'create_pr', false, 'keep'],
    [3, 'merge_remove', true, 'keep'],
  ] as const)(
    'uses only this cleanup Retry’s submitted defaults over presets (generation %i, %s, dirty %s)',
    async (generation, action, dirty, expected) => {
      const state = freshState();
      const id = '12-worktree-cleanup';
      Object.assign(state.taskStepRow, { stepId: id, pauseFormOnRetry: true, rerunGeneration: 3 });
      state.taskRow = {
        id: 'task-1',
        autoContinue: true,
        preAnswers: { [id]: { deleteBranch: true, discardUncommitted: true } },
      };
      state.cleanupDefaults = {
        payload: {
          rerunGeneration: generation,
          defaults: {
            action,
            squashMerge: false,
            deleteBranch: false,
            pushBase: true,
            setUpstream: false,
            credentialId: 'gone',
          },
        },
      };
      const def = makeStep({
        form: () => ({
          title: 'Cleanup',
          fields: [
            {
              type: 'radio',
              id: 'action',
              label: 'Action',
              options: [
                { value: 'merge_remove', label: 'Merge' },
                { value: 'remove_only', label: 'Remove' },
                { value: 'keep', label: 'Keep' },
              ],
              default: 'merge_remove',
            },
            ...(dirty
              ? [
                  {
                    type: 'checkbox' as const,
                    id: 'discardUncommitted',
                    label: 'Discard',
                    default: false,
                  },
                ]
              : []),
            { type: 'checkbox', id: 'deleteBranch', label: 'Delete', default: true },
            { type: 'checkbox', id: 'squashMerge', label: 'Squash', default: true },
            { type: 'checkbox', id: 'pushBase', label: 'Push', default: false },
            { type: 'checkbox', id: 'setUpstream', label: 'Track', default: true },
            {
              type: 'select',
              id: 'credentialId',
              label: 'Credential',
              options: [{ value: 'current', label: 'Current' }],
              default: 'current',
            },
          ],
        }),
      });
      def.metadata.id = id;
      expect((await run(state, def)).status).toBe('waiting_form');
      expect(state.taskStepRow.formValues).toBeNull();
      const fresh = generation === 3;
      expect(extractFormDefaults(state.taskStepRow.formSchema as FormSchema)).toMatchObject({
        action: expected,
        ...(dirty ? { discardUncommitted: false } : {}),
        deleteBranch: !fresh,
        squashMerge: !fresh,
        pushBase: fresh,
        setUpstream: !fresh,
        credentialId: 'current',
      });
    },
  );

  it('does not add destructive checkboxes to a sparse cleanup preset', async () => {
    const state = freshState();
    const id = '12-worktree-cleanup';
    Object.assign(state.taskStepRow, { stepId: id });
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: { [id]: { action: 'merge_remove' } },
    };
    const def = makeStep({
      form: () => ({
        title: 'Cleanup',
        fields: [
          {
            type: 'radio',
            id: 'action',
            label: 'Action',
            required: true,
            options: [{ value: 'merge_remove', label: 'Merge and remove' }],
          },
          { type: 'checkbox', id: 'deleteBranch', label: 'Delete', default: true },
          { type: 'checkbox', id: 'squashMerge', label: 'Squash', default: true },
        ],
      }),
    });
    def.metadata.id = id;
    expect((await run(state, def)).status).toBe('done');
    expect(state.taskStepRow.formValues).toMatchObject({
      action: 'merge_remove',
      deleteBranch: false,
      squashMerge: false,
    });
  });

  it('leaves squash unchecked on a hand-finished merge despite prior consent', async () => {
    const state = freshState();
    const id = '12-worktree-cleanup';
    Object.assign(state.taskStepRow, {
      stepId: id,
      pauseFormOnRetry: true,
      rerunGeneration: 1,
      detectOutput: { landing: { squash: 'confirm' } },
    });
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: { [id]: { action: 'merge_remove', squashMerge: true } },
    };
    state.cleanupDefaults = {
      payload: { rerunGeneration: 1, defaults: { action: 'merge_remove', squashMerge: true } },
    };
    const def = makeStep({
      form: () => ({
        title: 'Cleanup',
        fields: [{ type: 'checkbox', id: 'squashMerge', label: 'Squash', default: false }],
      }),
    });
    def.metadata.id = id;
    expect((await run(state, def)).status).toBe('waiting_form');
    expect(extractFormDefaults(state.taskStepRow.formSchema as FormSchema).squashMerge).toBe(false);
  });

  it.each([{ deleteBranch: false }, { action: 'create_pr' }])(
    'keeps a rejected cleanup preset parked on wakeup (%o)',
    async (preset) => {
      const state = freshState();
      const id = '12-worktree-cleanup';
      Object.assign(state.taskStepRow, { stepId: id, rerunGeneration: 2 });
      state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: { [id]: preset } };
      state.cleanupDefaults = {
        payload: { rerunGeneration: 1, defaults: { action: 'merge_remove' } },
      };
      const def = makeStep({
        form: () => ({
          title: 'Cleanup',
          fields: [
            {
              type: 'radio',
              id: 'action',
              label: 'Action',
              options: [{ value: 'merge_remove', label: 'Merge and remove' }],
              default: 'merge_remove',
              required: true,
            },
            { type: 'checkbox', id: 'deleteBranch', label: 'Delete', default: true },
          ],
        }),
      });
      def.metadata.id = id;
      expect((await run(state, def)).status).toBe('waiting_form');
      expect((await run(state, def)).status).toBe('waiting_form');
      expect(state.taskStepRow.formValues).toBeNull();
      // Even a Retry with remembered choices cannot make the preset valid.
      state.cleanupDefaults.payload.rerunGeneration = 2;
      expect((await run(state, def)).status).toBe('waiting_form');
    },
  );

  it.each(['waiting_form', 'pending'] as const)(
    'auto-continue submits the displayed cleanup Retry choices over a conflicting preset (%s)',
    async (status) => {
      const state = freshState();
      const id = '12-worktree-cleanup';
      Object.assign(state.taskStepRow, { stepId: id, pauseFormOnRetry: true, rerunGeneration: 1 });
      state.taskRow = {
        id: 'task-1',
        autoContinue: false,
        preAnswers: { [id]: { deleteBranch: true, prTitle: 'preset', discardUncommitted: true } },
      };
      state.cleanupDefaults = {
        payload: { rerunGeneration: 1, defaults: { deleteBranch: false, prTitle: 'mine' } },
      };
      const def = makeStep({
        form: () => ({
          title: 'Cleanup',
          fields: [
            { type: 'checkbox', id: 'deleteBranch', label: 'Delete', default: true },
            { type: 'text', id: 'prTitle', label: 'Title' },
            { type: 'checkbox', id: 'discardUncommitted', label: 'Discard', default: false },
          ],
        }),
      });
      def.metadata.id = id;
      expect((await run(state, def)).status).toBe('waiting_form');
      const shown = extractFormDefaults(state.taskStepRow.formSchema as FormSchema);
      expect(shown).toEqual({ deleteBranch: false, prTitle: 'mine', discardUncommitted: false });
      state.taskRow.autoContinue = true;
      state.taskStepRow.status = status;
      expect((await run(state, def)).status).toBe('done');
      expect(state.taskStepRow.formValues).toEqual(shown);
    },
  );

  it.each(['keep', 'remove_only'])(
    'runs a valid %s preset after a Retry whose hidden merge boxes are ticked',
    async (action) => {
      const state = freshState();
      const id = '12-worktree-cleanup';
      Object.assign(state.taskStepRow, { stepId: id, rerunGeneration: 1 });
      state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: { [id]: { action } } };
      state.cleanupDefaults = {
        payload: {
          rerunGeneration: 1,
          defaults: { action, deleteBranch: true, squashMerge: true },
        },
      };
      const def = makeStep({
        form: () => ({
          title: 'Cleanup',
          fields: [
            {
              type: 'radio',
              id: 'action',
              label: 'Action',
              required: true,
              default: action,
              options: [
                { value: 'merge_remove', label: 'Merge and remove' },
                { value: action, label: 'Other' },
              ],
            },
            { type: 'checkbox', id: 'deleteBranch', label: 'Delete', default: true },
            { type: 'checkbox', id: 'squashMerge', label: 'Squash', default: true },
          ],
        }),
      });
      def.metadata.id = id;
      state.taskStepRow.formSchema = def.form!({} as never, {} as never);
      expect((await run(state, def)).status).toBe('done');
      expect(state.taskStepRow.formValues).toMatchObject({
        action,
        deleteBranch: false,
        squashMerge: false,
      });
    },
  );

  it('keeps failed cleanup parked across wakeups until a new Finish', async () => {
    const state = freshState();
    const id = '12-worktree-cleanup';
    Object.assign(state.taskStepRow, { stepId: id, pauseFormOnRetry: true, rerunGeneration: 2 });
    const answer = { action: 'merge_remove' };
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: { [id]: answer } };
    state.cleanupDefaults = {
      payload: { rerunGeneration: 2, defaults: answer, requireFinish: true },
    };
    const def = makeStep({
      form: () => ({
        title: 'Cleanup',
        fields: [
          {
            type: 'radio',
            id: 'action',
            label: 'Action',
            required: true,
            options: [{ value: 'merge_remove', label: 'Merge and remove' }],
          },
        ],
      }),
    });
    def.metadata.id = id;
    expect((await run(state, def)).status).toBe('waiting_form');
    expect((await run(state, def)).status).toBe('waiting_form');
    expect(state.taskStepRow.formValues).toBeNull();
    expect((await run(state, def, answer)).status).toBe('done');
  });

  it('pauseFormOnRetry stops a gate pre-answer from auto-submitting on retry', async () => {
    const state = freshState();
    state.taskStepRow.pauseFormOnRetry = true;
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: { 'cfg-step': { action: 'skip' } },
    };
    const result = await run(state, makeStep({ form: () => QUESTION_FORM }));
    expect(result.status).toBe('waiting_form');
    // The pre-answer still overlays as an editable default the user can change.
    const schema = state.taskStepRow.formSchema as FormSchema;
    const radio = schema.fields.find((f) => f.id === 'action');
    expect(radio && 'default' in radio ? radio.default : undefined).toBe('skip');
  });

  it('pauseFormOnRetry stops a self-autoSubmit form even when auto-continue is off', async () => {
    const state = freshState();
    state.taskStepRow.pauseFormOnRetry = true;
    state.taskRow = { id: 'task-1', autoContinue: false, preAnswers: null };
    const selfSubmit: FormSchema = { ...QUESTION_FORM, autoSubmit: true };
    const result = await run(state, makeStep({ form: () => selfSubmit }));
    expect(result.status).toBe('waiting_form');
  });

  it('pauseFormOnRetry parks the form instead of applying values a job carries', async () => {
    // A reopen held the form and the worker died before parking it; the submit that led there is
    // redelivered still carrying the answers typed into the old form.
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    state.taskStepRow = { ...state.taskStepRow, status: 'running', pauseFormOnRetry: true };
    const applied: unknown[] = [];
    const def = makeStep({ form: () => QUESTION_FORM });
    def.apply = async (_ctx, args) => {
      applied.push(args.formValues);
      return { applied: true };
    };
    const result = await run(state, def, { action: 'skip', flag: false });

    expect(result.status).toBe('waiting_form');
    expect(applied).toEqual([]);
    expect(state.taskStepRow.formValues).toBeNull();
    expect(state.taskStepRow.pauseFormOnRetry).toBe(false);
  });

  it('parks a recovered 11b selection with the refreshed snapshot despite a redelivered answer', async ({
    onTestFinished,
  }) => {
    const state = freshState();
    const path = '.haive-data/knowledge_base/extra.md';
    const snapshot = {
      head: 'base',
      dirty: [{ path, identity: 'reviewed', tracked: true, indexed: false }],
    };
    Object.assign(state.taskStepRow, {
      stepId: kbCommitStep.metadata.id,
      status: 'waiting_cli',
      pauseFormOnRetry: true,
      detectOutput: { reviewTicks: [[path, 'reviewed']], explicitSelection: true },
    });
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    const detect = vi.spyOn(kbCommitStep, 'detect').mockResolvedValue({
      hasGit: true,
      workspacePath: '/repo',
      dirtyFiles: [path],
      automatic: [path],
      snapshot,
      statusSummary: 'changed',
      knowledgeDiffArtifactPath: null,
      priorSubmissionId: 'refused',
    });
    onTestFinished(() => {
      detect.mockRestore();
    });
    const result = await run(state, kbCommitStep as StepDefinition, { commit: false });
    expect(result.status).toBe('waiting_form');
    expect(state.taskStepRow).toMatchObject({
      formValues: null,
      pauseFormOnRetry: false,
      detectOutput: {
        snapshot,
        automatic: [],
        explicitSelection: true,
        priorSubmissionId: 'refused',
      },
    });
    expect(extractFormDefaults(state.taskStepRow.formSchema as FormSchema).additionalPaths).toEqual(
      [path],
    );
  });

  it('pauseFormOnRetry does not block the submit that follows the pause', async () => {
    // The pause parks the form and releases the hold, so the submit that answers it runs.
    const state = freshState();
    state.taskStepRow.pauseFormOnRetry = true;
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    const step = makeStep({ form: () => QUESTION_FORM });
    expect((await run(state, step)).status).toBe('waiting_form');
    const result = await run(state, step, { action: 'update', flag: true });
    expect(result.status).toBe('done');
  });
});

/** What a continuation finds: the step parked on its CLI, its form built and its answers saved. */
function parkedWithAnswers(): MockState {
  const state = freshState();
  state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
  state.taskStepRow = {
    ...state.taskStepRow,
    status: 'waiting_cli',
    detectOutput: { ok: true },
    formSchema: QUESTION_FORM,
    formValues: { action: 'update', flag: true },
    startedAt: new Date(),
  };
  return state;
}

describe('advanceStep continuing a parked step with saved answers', () => {
  const applied: unknown[] = [];
  const step = (): StepDefinition => {
    const def = makeStep({ form: () => QUESTION_FORM });
    def.apply = async (_ctx, args) => {
      applied.push(args.formValues);
      return { applied: true };
    };
    return def;
  };

  it('keeps the step parked and its answers as saved, rather than re-submitting them', async () => {
    applied.length = 0;
    const state = parkedWithAnswers();
    // What the task queue passes a continuation: the answers already on the row.
    const result = await run(state, step(), { action: 'update', flag: true });

    expect(result.status).toBe('done');
    expect(state.updates.filter((u) => u.patch.status === 'running')).toEqual([]);
    expect(state.updates.filter((u) => 'formValues' in u.patch)).toEqual([]);
    expect(applied).toEqual([{ action: 'update', flag: true }]);
  });

  it('ignores the values a submit redelivered onto the parked step carries', async () => {
    applied.length = 0;
    const state = parkedWithAnswers();
    await run(state, step(), { action: 'skip', flag: false });

    expect(applied).toEqual([{ action: 'update', flag: true }]);
    expect(state.updates.filter((u) => 'formValues' in u.patch)).toEqual([]);
  });

  it('still saves a submission and runs the step on it', async () => {
    applied.length = 0;
    const state = parkedWithAnswers();
    state.taskStepRow = { ...state.taskStepRow, status: 'waiting_form', formValues: null };
    const result = await run(state, step(), { action: 'skip', flag: false });

    expect(result.status).toBe('done');
    const saved = state.updates.find((u) => 'formValues' in u.patch);
    expect(saved?.patch).toMatchObject({
      status: 'running',
      formValues: { action: 'skip', flag: false },
    });
    expect(applied).toEqual([{ action: 'skip', flag: false }]);
  });

  it('still fails a submission that does not validate', async () => {
    const state = parkedWithAnswers();
    state.taskStepRow = { ...state.taskStepRow, status: 'waiting_form', formValues: null };
    const result = await run(state, step(), { action: 'not-an-option' });

    expect(result.status).toBe('failed');
  });
});

describe('advanceStep outcome after a Retry or Skip took the row over', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const doneWrites = (state: MockState) =>
    state.updates.filter((u) => u.table === 'task_steps' && u.patch.status === 'done');

  it('writes no outcome over a row a Retry reset while apply ran', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    const def = makeStep({ form: () => ZERO_FIELD_FORM });
    def.apply = async () => {
      // The api's Retry resets the row to pending while this pass is still applying.
      state.taskStepRow.status = 'pending';
      return { applied: true };
    };

    const result = await run(state, def);

    expect(result.status).toBe('superseded');
    expect(state.taskStepRow.status).toBe('pending');
    expect(doneWrites(state)).toEqual([]);
  });

  it('stops at its next write, whatever it is, once a Retry reset the row', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    const applied: unknown[] = [];
    const def = makeStep({ form: () => ZERO_FIELD_FORM });
    def.detect = async () => {
      state.taskStepRow.status = 'pending';
      return { ok: true };
    };
    def.apply = async () => {
      applied.push(1);
      return { applied: true };
    };

    expect((await run(state, def)).status).toBe('superseded');
    expect(applied).toEqual([]);
    expect(state.taskStepRow.status).toBe('pending');
    // The pass's own write that opened it is the last one that landed.
    expect(state.updates.map((u) => u.patch.status).filter(Boolean)).toEqual(['running']);
  });

  it('writes no failure over a row a Skip took while apply failed', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    const def = makeStep({ form: () => ZERO_FIELD_FORM });
    def.apply = async () => {
      state.taskStepRow.status = 'skipped';
      throw new Error('apply lost its workspace');
    };

    const result = await run(state, def);

    expect(result.status).toBe('superseded');
    expect(state.taskStepRow.status).toBe('skipped');
    expect(state.updates.filter((u) => u.patch.status === 'failed')).toEqual([]);
  });

  /** An agent step whose own phase has nothing to do here, so apply's recap is what is tested. */
  const recappingStep = (apply: () => Promise<unknown>) => {
    const def = makeStep({ form: () => ZERO_FIELD_FORM });
    def.llm = { skipIf: () => true } as never;
    def.apply = apply as never;
    return def;
  };

  it('leaves no recap behind for a pass a Retry replaced', async () => {
    vi.mocked(recordLedgerEntry).mockClear();
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    const def = recappingStep(async () => {
      state.taskStepRow.status = 'pending';
      return { summary: 'what the replaced pass did' };
    });

    expect((await run(state, def)).status).toBe('superseded');
    expect(vi.mocked(recordLedgerEntry)).not.toHaveBeenCalled();
  });

  it('records the recap once the outcome has landed', async () => {
    vi.mocked(recordLedgerEntry).mockClear();
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: true, preAnswers: null };
    const def = recappingStep(async () => ({ summary: 'what the pass did' }));

    expect((await run(state, def)).status).toBe('done');
    expect(vi.mocked(recordLedgerEntry)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(recordLedgerEntry).mock.calls[0]![3]).toMatchObject({
      text: 'what the pass did',
      kind: 'summary',
    });
    // Recorded only while the row still reads done, so a Retry that lands first leaves none.
    expect(vi.mocked(recordLedgerEntry).mock.calls[0]![4]).toEqual({ whileStepDone: true });
  });

  it('stops a pass whose task a Retry moved to a newer epoch, writing nothing', async () => {
    vi.useFakeTimers();
    const state = freshState();
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: null,
      status: 'running',
      orchestrationEpoch: 5,
    };
    const def = makeStep({ form: () => ZERO_FIELD_FORM });
    def.apply = async (ctx) => {
      state.taskRow!.orchestrationEpoch = 6;
      // A long deterministic apply that checks for cancellation, as RAG sync does.
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      ctx.throwIfCancelled();
      return { applied: true };
    };

    const pass = advanceStep({
      db: makeMockDb(state),
      taskId: 'task-1',
      userId: 'user-1',
      repoPath: '/tmp',
      workspacePath: '/tmp',
      cliProviderId: null,
      stepDef: def,
      epoch: 5,
    });
    await vi.advanceTimersByTimeAsync(3_000);
    const result = await pass;

    expect(result.status).toBe('superseded');
    expect(state.taskStepRow.status).toBe('running');
    expect(state.updates.filter((u) => u.patch.status === 'failed')).toEqual([]);
    expect(doneWrites(state)).toEqual([]);
  });

  /** A step whose shouldRun is where a Retry or a Skip lands, and whose detect says it ran. */
  const guardedStep = (onShouldRun: () => void, should = true) => {
    const def = makeStep({ form: () => ZERO_FIELD_FORM });
    const detected: unknown[] = [];
    def.shouldRun = async () => {
      onShouldRun();
      return should;
    };
    def.detect = async () => {
      detected.push(1);
      return { ok: true };
    };
    return { def, detected };
  };

  const runAtEpoch = (state: MockState, stepDef: StepDefinition, epoch: number) =>
    advanceStep({
      db: makeMockDb(state),
      taskId: 'task-1',
      userId: 'user-1',
      repoPath: '/tmp',
      workspacePath: '/tmp',
      cliProviderId: null,
      stepDef,
      epoch,
    });

  const atEpoch = (epoch: number) => ({
    id: 'task-1',
    autoContinue: true,
    preAnswers: null,
    status: 'running',
    orchestrationEpoch: epoch,
  });

  it('refuses the claim when a Retry landed while shouldRun ran, keeping no flip', async () => {
    const state = freshState();
    state.taskRow = atEpoch(5);
    // The Retry's reset leaves the row `pending`, so only the epoch says it happened.
    const { def, detected } = guardedStep(() => {
      state.taskRow!.orchestrationEpoch = 6;
    });

    expect((await runAtEpoch(state, def, 5)).status).toBe('superseded');
    expect(detected).toEqual([]);
    expect(state.taskStepRow.status).toBe('pending');
    expect(state.taskStepRow.startedAt).toBeNull();
    expect(state.updates.filter((u) => u.patch.status === 'running')).toEqual([]);
  });

  it('refuses the skip shouldRun chose when a Retry landed meanwhile', async () => {
    const state = freshState();
    state.taskRow = atEpoch(5);
    const { def } = guardedStep(() => {
      state.taskRow!.orchestrationEpoch = 6;
    }, false);

    expect((await runAtEpoch(state, def, 5)).status).toBe('superseded');
    expect(state.taskStepRow.status).toBe('pending');
    expect(state.taskStepRow.endedAt).toBeNull();
    expect(state.updates.filter((u) => u.patch.status === 'skipped')).toEqual([]);
  });

  it('refuses the claim on a task a Stop failed at the same epoch', async () => {
    const state = freshState();
    state.taskRow = atEpoch(5);
    // A Stop fails the task without moving the epoch.
    const { def, detected } = guardedStep(() => {
      state.taskRow!.status = 'failed';
    });

    expect((await runAtEpoch(state, def, 5)).status).toBe('superseded');
    expect(detected).toEqual([]);
    expect(state.taskStepRow.status).toBe('pending');
    expect(state.updates.filter((u) => u.patch.status === 'running')).toEqual([]);
  });

  it('leaves a Skip that landed while shouldRun ran in place', async () => {
    const state = freshState();
    state.taskRow = atEpoch(5);
    const { def, detected } = guardedStep(() => {
      state.taskStepRow = { ...state.taskStepRow, status: 'skipped' };
    });

    expect((await runAtEpoch(state, def, 5)).status).toBe('superseded');
    expect(detected).toEqual([]);
    expect(state.taskStepRow.status).toBe('skipped');
    expect(state.updates.filter((u) => u.patch.status === 'running')).toEqual([]);
  });

  it('claims the row as before when nothing landed during shouldRun', async () => {
    const state = freshState();
    state.taskRow = atEpoch(5);
    const { def, detected } = guardedStep(() => {});

    expect((await runAtEpoch(state, def, 5)).status).toBe('done');
    expect(detected).toHaveLength(1);
    expect(state.taskStepRow.status).toBe('done');
  });

  it('lets a pass at the task epoch finish as before', async () => {
    vi.useFakeTimers();
    const state = freshState();
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: null,
      status: 'running',
      orchestrationEpoch: 6,
    };
    const def = makeStep({ form: () => ZERO_FIELD_FORM });
    def.apply = async (ctx) => {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      ctx.throwIfCancelled();
      return { applied: true };
    };

    const pass = advanceStep({
      db: makeMockDb(state),
      taskId: 'task-1',
      userId: 'user-1',
      repoPath: '/tmp',
      workspacePath: '/tmp',
      cliProviderId: null,
      stepDef: def,
      epoch: 6,
    });
    await vi.advanceTimersByTimeAsync(3_000);

    expect((await pass).status).toBe('done');
    expect(doneWrites(state)).toHaveLength(1);
  });
});
it.each(['submitted', 'pre_answer'] as const)(
  'normalizes the known push gate URL before %s answer and schema persistence',
  async (source) => {
    const state = freshState();
    state.taskStepRow.stepId = '11a-gate-4-push';
    const values = {
      push: true,
      remoteUrl: 'https://fixture-user:fixture-password@example.test:443/repo',
    };
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: source === 'pre_answer' ? { '11a-gate-4-push': values } : null,
    };
    const def = makeStep({
      form: () => ({
        title: 'Push',
        fields: [
          { type: 'checkbox', id: 'push', label: 'Push' },
          { type: 'text', id: 'remoteUrl', label: 'Remote' },
        ],
      }),
    });
    def.metadata.id = '11a-gate-4-push';
    const result = await run(state, def, source === 'submitted' ? values : undefined);
    expect(result.status).toBe('done');
    expect(
      JSON.stringify(
        state.updates.map(({ patch }) => ({
          formValues: patch.formValues,
          formSchema: patch.formSchema,
          output: patch.output,
        })),
      ).includes('fixture-password'),
    ).toBe(false);
    expect(state.taskStepRow.formValues).toMatchObject({
      remoteUrl: 'https://example.test:443/repo',
    });
  },
);
it('refuses an invalid push gate URL without saving it or echoing credentials', async () => {
  const state = freshState();
  state.taskStepRow.stepId = '11a-gate-4-push';
  const def = makeStep({
    form: () => ({ title: 'Push', fields: [{ type: 'text', id: 'remoteUrl', label: 'Remote' }] }),
  });
  def.metadata.id = '11a-gate-4-push';
  const result = await run(state, def, {
    remoteUrl: 'file://fixture-user:fixture-password@example.test/repo',
  });
  expect(result.status).toBe('failed');
  expect(state.taskStepRow.formValues).toBeNull();
  expect(
    JSON.stringify(
      state.updates.map(({ patch }) => ({
        formValues: patch.formValues,
        errorMessage: patch.errorMessage,
      })),
    ).includes('fixture-password'),
  ).toBe(false);
});
const legacyGateSchema: FormSchema = {
  title: 'Push',
  fields: [
    { type: 'checkbox', id: 'push', label: 'Push' },
    {
      type: 'text',
      id: 'remoteUrl',
      label: 'Remote',
      default: 'https://fixture-user:fixture-password@example.test:443/repo',
    },
    { type: 'text', id: 'note', label: 'Note', default: 'keep' },
  ],
};
const copiedForms = (state: MockState) =>
  JSON.stringify(
    state.updates.map(({ patch }) => ({
      formValues: patch.formValues,
      formSchema: patch.formSchema,
      output: patch.output,
    })),
  );
describe('App session stale preview', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([false, true])(
    'retries a failed desktop after a reopen with a failed runtime ensure (deferred=%s)',
    async (deferred) => {
      const state = freshState();
      Object.assign(state.taskStepRow, { stepId: runAppReadyStep.metadata.id, rerunGeneration: 2 });
      const step = {
        ...runAppReadyStep,
        async apply() {
          throw new ReopenStepFormError('The edits changed.');
        },
      } as StepDefinition;
      vi.spyOn(gitWorkspace, 'gitWorkspaceStatus').mockResolvedValue('absent');
      const ensure = vi.spyOn(appRuntime, 'ensureAppServing').mockResolvedValue({
        mode: 'app-runner',
        url: 'http://app.local',
        port: null,
        handle: { taskId: 'task-1', container: 'app', projectDir: '/app' },
      });
      const start = vi.spyOn(appRunner, 'startBrowserDesktop').mockRejectedValue(new Error());
      expect((await run(state, step)).status).toBe('waiting_form');
      expect(state.taskStepRow.detectOutput).toMatchObject({ liveBrowser: { available: false } });

      ensure.mockRejectedValueOnce(new Error());
      expect((await run(state, step, {})).status).toBe('waiting_form');
      expect(state.taskStepRow.detectOutput).toMatchObject({
        runtimeFailed: true,
        liveBrowser: null,
      });
      expect(start).toHaveBeenCalledOnce();

      if (deferred) {
        ensure.mockRejectedValueOnce(new RuntimeAdmissionDeferredError('Waiting for admission'));
        expect((await run(state, step, {})).status).toBe('deferred');
      }
      const result = await run(state, step, deferred ? undefined : {});
      expect(result.status).toBe('waiting_form');
      expect(start).toHaveBeenCalledTimes(2);
      expect(state.taskStepRow.detectOutput).toMatchObject({ liveBrowser: { available: false } });
      expect(state.taskStepRow.formSchema).toMatchObject({
        description: expect.stringContaining('browser could not start'),
      });
      expect(state.appSessionEvent?.payload).toMatchObject({ previousBrowserAvailable: false });
    },
  );

  it.each([
    ['Git preview', 'git preview failed'],
    ['Git commit', 'git preview commit read failed'],
    ['put-back history', 'Database operation failed'],
  ])('fails the step on a %s read error without reopening review', async (source, message) => {
    const state = freshState();
    const reviewed = { head: 'head', ref: 'refs/heads/main', tree: 'tree', paths: ['a.txt'] };
    const detected = { hasGit: true, branch: 'main', commitPreview: reviewed };
    Object.assign(state.taskStepRow, {
      stepId: runAppReadyStep.metadata.id,
      status: 'running',
      detectOutput: detected,
      formValues: { commit: true },
    });
    vi.spyOn(gitPush, 'gitRun').mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    vi.spyOn(gitlinks, 'unregisteredGitlinks').mockResolvedValue([]);
    const read = vi.spyOn(preview, 'gitPreview').mockResolvedValue({ ...reviewed, head: 'tip' });
    const landed = vi.spyOn(preview, 'gitPreviewWasCommitted').mockResolvedValue(false);
    if (source === 'Git preview') read.mockRejectedValue(new ToolOutputError(message));
    else if (source === 'Git commit') landed.mockRejectedValue(new ToolOutputError(message));
    else {
      vi.spyOn(branchRevert, 'commitBeforeProjectionPutBack').mockRejectedValue(
        Object.assign(new Error('query failed with private value'), { params: ['private value'] }),
      );
    }
    const detect = vi.fn().mockResolvedValue(detected);
    const step = { ...runAppReadyStep, detect } as StepDefinition;
    await expect(run(state, step)).resolves.toMatchObject({ status: 'failed', error: message });
    expect(state.taskStepRow.errorMessage).toBe(message);
    expect(detect).not.toHaveBeenCalled();
    expect(state.appSessionEvent).toBeUndefined();
  });

  it.each([false, true])(
    'shows the notice with Commit and Push unticked (deferred=%s)',
    async (deferred) => {
      const state = freshState();
      const answers = { commit: true, commitMessage: 'Keep my edits', push: true };
      const old = { head: 'head', ref: 'refs/heads/main', tree: 'old', paths: ['a.txt'] };
      const fresh = { ...old, tree: 'fresh' };
      const detected = {
        hasGit: true,
        hasOrigin: true,
        commitPreview: old,
        liveBrowser: { available: false },
      };
      Object.assign(state.taskStepRow, {
        stepId: runAppReadyStep.metadata.id,
        rerunGeneration: 2,
        status: 'running',
        detectOutput: detected,
        formValues: answers,
      });
      vi.spyOn(gitPush, 'gitRun').mockResolvedValue({ code: 0, stdout: '', stderr: '' });
      vi.spyOn(gitlinks, 'unregisteredGitlinks').mockResolvedValue([]);
      vi.spyOn(preview, 'gitPreview').mockResolvedValue(fresh);
      const apply = vi.fn(runAppReadyStep.apply);
      const detect = vi.fn().mockResolvedValue({ ...detected, commitPreview: fresh });
      const step = { ...runAppReadyStep, detect, apply } as StepDefinition;
      if (deferred) {
        detect.mockRejectedValueOnce(new RuntimeAdmissionDeferredError('Waiting for admission'));
        await expect(run(state, step)).resolves.toMatchObject({
          status: 'deferred',
          delayMs: 15_000,
        });
        expect(state.taskStepRow).toMatchObject({
          pauseFormOnRetry: true,
          formValues: null,
          formSchema: null,
          detectOutput: null,
        });

        const retry = structuredClone(state);
        retry.taskStepRow.rerunGeneration = 3;
        const retried = await run(retry, step);
        expect(retried.status).toBe('waiting_form');
        expect(detect.mock.lastCall?.[0].appSessionReopen).toBeFalsy();
        if (retried.status === 'waiting_form') {
          expect(retried.formSchema.fields.some((f) => f.id === 'reopenedFormNotice')).toBe(false);
          expect(extractFormDefaults(retried.formSchema).commit).toBe(false);
        }

        // A task preset must not approve changed edits on recovery either.
        state.taskRow = { id: 'task-1', preAnswers: { [step.metadata.id]: answers } };
      }

      // Even a redelivered submit cannot approve the new preview.
      const result = await run(state, step, answers);
      expect(result.status).toBe('waiting_form');
      expect(apply).toHaveBeenCalledOnce();
      expect(detect).toHaveBeenLastCalledWith(
        expect.objectContaining({ appSessionReopen: true, previousBrowserAvailable: false }),
      );
      expect(state.taskStepRow).toMatchObject({
        waitingStartedAt: expect.any(Date),
        formValues: null,
        detectOutput: { commitPreview: fresh },
        formSchema: {
          fields: expect.arrayContaining([
            expect.objectContaining({
              id: 'reopenedFormNotice',
              body: expect.stringContaining('The edits changed'),
            }),
          ]),
        },
      });
      expect(extractFormDefaults(state.taskStepRow.formSchema as FormSchema)).toMatchObject({
        commit: false,
        push: false,
        commitMessage: 'chore: run-app session edits',
      });
      expect(state.appSessionEvent?.payload).toMatchObject({ previousBrowserAvailable: false });
      expect(state.appSessionEvent?.payload).not.toHaveProperty('defaults');
    },
  );
});

it('fails the reopened form row when detect throws transiently after apply', async () => {
  const state = freshState();
  const def = makeStep({ form: () => ZERO_FIELD_FORM });
  const error = Object.assign(new Error('refresh failed'), { code: '40001' });
  const detect = vi.spyOn(def, 'detect').mockResolvedValueOnce({}).mockRejectedValueOnce(error);
  def.apply = async () => {
    throw new ReopenStepFormError();
  };

  expect((await run(state, def, {}, { canRetry: true })).status).toBe('failed');
  expect(detect).toHaveBeenCalledTimes(2);
  expect(state.taskStepRow).toMatchObject({
    status: 'failed',
    errorMessage: error.message,
    pauseFormOnRetry: true,
    formValues: null,
  });
});

it.each([false, true])(
  'reopened form newAttempt=%s preserves or advances the durable generation before detect',
  async (newAttempt) => {
    const state = freshState();
    state.taskStepRow.rerunGeneration = 4;
    const generations: number[] = [];
    const def = makeStep({ form: () => ZERO_FIELD_FORM });
    def.detect = async (ctx) => {
      generations.push(ctx.rerunGeneration!);
      return { generation: ctx.rerunGeneration };
    };
    def.apply = async () => {
      throw new ReopenStepFormError('Another decision', { newAttempt });
    };
    expect((await run(state, def, {})).status).toBe('waiting_form');
    const expected = newAttempt ? 5 : 4;
    expect(generations).toEqual([4, expected]);
    expect(state.taskStepRow).toMatchObject({
      rerunGeneration: expected,
      detectOutput: { generation: expected },
      formValues: null,
    });
  },
);
it.each(['', null, undefined])(
  'normalizes the final default-expanded submitted gate answer: case %#',
  async (remoteUrl) => {
    const state = freshState();
    Object.assign(state.taskStepRow, {
      stepId: '11a-gate-4-push',
      status: 'running',
      formSchema: legacyGateSchema,
    });
    const def = makeStep({ form: () => legacyGateSchema });
    def.metadata.id = '11a-gate-4-push';
    const result = await run(state, def, {
      push: false,
      ...(remoteUrl === undefined ? {} : { remoteUrl }),
    });
    expect(result.status).toBe('done');
    expect(copiedForms(state).includes('fixture-password')).toBe(false);
    expect(state.taskStepRow.formValues).toMatchObject({
      push: false,
      remoteUrl: 'https://example.test:443/repo',
      note: 'keep',
    });
  },
);
it('normalizes the final default-expanded automatic answer', async () => {
  const state = freshState();
  Object.assign(state.taskStepRow, { stepId: '11a-gate-4-push', formSchema: legacyGateSchema });
  state.taskRow = {
    id: 'task-1',
    autoContinue: true,
    preAnswers: { '11a-gate-4-push': { push: false, remoteUrl: '' } },
  };
  const def = makeStep({ form: () => legacyGateSchema });
  def.metadata.id = '11a-gate-4-push';
  expect((await run(state, def)).status).toBe('done');
  expect(copiedForms(state).includes('fixture-password')).toBe(false);
});
it('normalizes a legacy schema copied at a Retry park without consuming the stale submit', async () => {
  const state = freshState();
  Object.assign(state.taskStepRow, {
    stepId: '11a-gate-4-push',
    status: 'running',
    formSchema: legacyGateSchema,
    pauseFormOnRetry: true,
  });
  const def = makeStep({ form: () => legacyGateSchema });
  def.metadata.id = '11a-gate-4-push';
  const result = await run(state, def, { push: true });
  expect(result.status).toBe('waiting_form');
  expect(
    JSON.stringify(result.status === 'waiting_form' ? result.formSchema : {}).includes(
      'fixture-password',
    ),
  ).toBe(false);
  expect(state.taskStepRow.formValues).toBeNull();
});
it('normalizes a saved legacy answer before continuation creates new output', async () => {
  const state = freshState();
  Object.assign(state.taskStepRow, {
    stepId: '11a-gate-4-push',
    status: 'waiting_cli',
    formSchema: legacyGateSchema,
    formValues: {
      push: false,
      remoteUrl: 'https://fixture-user:fixture-password@example.test:443/repo',
    },
  });
  const def = makeStep({ form: () => legacyGateSchema });
  def.metadata.id = '11a-gate-4-push';
  expect((await run(state, def)).status).toBe('done');
  expect(copiedForms(state).includes('fixture-password')).toBe(false);
});

it('normalizes a newly rendered gate schema before its first park', async () => {
  const state = freshState();
  state.taskStepRow.stepId = '11a-gate-4-push';
  state.taskRow = { id: 'task-1', autoContinue: false };
  const def = makeStep({ form: () => legacyGateSchema });
  def.metadata.id = '11a-gate-4-push';
  expect((await run(state, def)).status).toBe('waiting_form');
  expect(copiedForms(state).includes('fixture-password')).toBe(false);
});
it('normalizes the refreshed gate schema before a reopened form is copied', async () => {
  const state = freshState();
  state.taskStepRow.stepId = '11a-gate-4-push';
  const def = makeStep({ form: () => legacyGateSchema });
  def.metadata.id = '11a-gate-4-push';
  def.apply = async () => {
    throw new ReopenStepFormError();
  };
  expect((await run(state, def, { push: false })).status).toBe('waiting_form');
  expect(copiedForms(state).includes('fixture-password')).toBe(false);
});
it.each(['', null, undefined])(
  'preserves blank/no-default gate answers after validation: case %#',
  async (remoteUrl) => {
    const state = freshState();
    state.taskStepRow.stepId = '11a-gate-4-push';
    const def = makeStep({
      form: () => ({ title: 'Push', fields: [{ type: 'text', id: 'remoteUrl', label: 'Remote' }] }),
    });
    def.metadata.id = '11a-gate-4-push';
    expect(
      (await run(state, def, { ...(remoteUrl === undefined ? {} : { remoteUrl }) })).status,
    ).toBe('done');
    expect(state.taskStepRow.formValues).toMatchObject({ remoteUrl: null });
  },
);
it('preserves an unrelated form default even when its field is called remoteUrl', async () => {
  const state = freshState();
  const def = makeStep({ form: () => legacyGateSchema });
  expect((await run(state, def, { push: false, remoteUrl: '' })).status).toBe('done');
  expect(copiedForms(state).includes('fixture-password')).toBe(true);
});

it.each(['submitted', 'saved', 'pre_answer'] as const)(
  'run configuration keeps omitted downstream presets through %s validation',
  async (source) => {
    const state = freshState();
    state.taskStepRow.stepId = '06-run-config';
    const answers = { verifyRunTest: true };
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: {
        '08b-test-management': { action: 'skip', runTests: false },
        '08-phase-5-verify': { runTest: false },
        ...(source === 'pre_answer' ? { '06-run-config': answers } : {}),
      },
    };
    if (source === 'saved') state.taskStepRow.formValues = answers;
    const def = {
      ...runConfigStep,
      llm: undefined,
      detect: async () => ({
        specBody: '',
        ddevMode: true,
        appRunnerMode: false,
        taskAdversarialQaLevel: null,
        taskMaxFixRounds: 10,
        runsBrowserVerify: true,
        runsAdversarialQa: true,
        dbExposeAvailable: false,
        taskExposeDbPort: false,
        reviewDimensionIds: ['security'],
      }),
    } as StepDefinition;
    const result = await run(state, def, source === 'submitted' ? answers : undefined);
    expect(result.status).toBe('done');
    expect(state.taskStepRow.formValues).toEqual(answers);
    const patch = state.updates.find((u) => u.table === 'tasks' && u.patch.preAnswers)?.patch;
    expect(patch?.maxFixRounds).toBe(10);
    expect(patch?.preAnswers).toMatchObject({
      '08b-test-management': { action: 'skip', runTests: false },
      '08-phase-5-verify': { runTest: true, runLint: true, runTypecheck: true },
      '08a-browser-setup': { mode: 'mcp' },
      '08a-browser-verify': { mode: 'mcp' },
    });
  },
);

describe('08a browser setup presets', () => {
  const id = browserSetupStep.metadata.id;
  const step = browserSetupStep as StepDefinition;
  const base = 'https://app.ddev.site:51000';
  const moved = 'https://app.ddev.site:52000';
  const runtime = {
    browserTesting: true,
    available: true,
    skipReason: null,
    ddevMode: true,
    appRunnerMode: false,
    appUrl: base,
    appBooted: true,
    envImageTag: null,
    repoSubpath: null,
    workspace: null,
  };

  beforeEach(() => {
    vi.spyOn(browserRuntime, 'resolveBrowserRuntime').mockResolvedValue(runtime);
  });
  afterEach(() => vi.restoreAllMocks());

  function setup(preset: Record<string, unknown>) {
    const state = freshState();
    state.taskStepRow.stepId = id;
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      status: 'running',
      orchestrationEpoch: 5,
      preAnswers: { [id]: preset, '08b-test-management': { action: 'skip' } },
    };
    return state;
  }

  function nextRound(state: MockState) {
    state.previousSetup = state.taskStepRow;
    state.taskStepRow = { ...freshState().taskStepRow, id: 'ts-2', stepId: id, round: 1 };
  }

  it.each(['skip', 'interactive'])('keeps %s over the 06 preset on auto-continue', async (mode) => {
    const state = setup({ mode: 'mcp' });
    const choice = { mode, appUrl: base + '/admin' };
    expect((await run(state, step, choice, { epoch: 5 })).status).toBe('done');
    expect(state.taskRow!.preAnswers).toMatchObject({ [id]: choice });
    nextRound(state);
    expect((await run(state, step, undefined, { round: 1 })).status).toBe('done');
    expect(state.taskStepRow.formValues).toEqual(choice);
    expect(state.taskRow!.preAnswers).toMatchObject({ '08b-test-management': { action: 'skip' } });
  });

  it('keeps the edited page over a type preset when the runner moves', async () => {
    const state = setup({ mode: 'mcp', appUrl: base + '/preset' });
    const page = '/admin?q=1#tab';
    expect((await run(state, step, { mode: 'mcp', appUrl: base + page })).status).toBe('done');
    nextRound(state);
    vi.mocked(browserRuntime.resolveBrowserRuntime).mockResolvedValue({
      ...runtime,
      appUrl: moved,
    });
    expect((await run(state, step, undefined, { round: 1 })).status).toBe('done');
    expect(state.taskStepRow.formValues).toEqual({ mode: 'mcp', appUrl: moved + page });
  });

  it('auto-submits an untouched task-type preset', async () => {
    const preset = { mode: 'interactive', appUrl: 'https://service.test:5173/reports' };
    const state = setup(preset);
    expect((await run(state, step)).status).toBe('done');
    expect(state.taskStepRow.formValues).toEqual(preset);
    nextRound(state);
    expect((await run(state, step, undefined, { round: 1 })).status).toBe('done');
    expect(state.taskStepRow.formValues).toEqual(preset);
  });

  it('lets a newly known runtime replace the untouched placeholder', async () => {
    const state = setup({ mode: 'mcp' });
    vi.mocked(browserRuntime.resolveBrowserRuntime).mockResolvedValue({ ...runtime, appUrl: null });
    expect((await run(state, step)).status).toBe('done');
    expect(state.taskStepRow.formValues).toMatchObject({ appUrl: 'http://localhost' });
    nextRound(state);
    vi.mocked(browserRuntime.resolveBrowserRuntime).mockResolvedValue(runtime);
    expect((await run(state, step, undefined, { round: 1 })).status).toBe('done');
    expect(state.taskStepRow.formValues).toMatchObject({ appUrl: base });
  });

  it('rolls back completion and fails if the preset write fails', async () => {
    const state = setup({ mode: 'mcp' });
    state.beforeWrite = (table, patch) => {
      if (table === 'tasks' && patch.preAnswers) throw new Error('preset write failed');
    };
    const result = await run(state, step, { mode: 'skip' }, { epoch: 5 });
    expect(result.status).toBe('failed');
    expect(state.taskStepRow.output).toBeNull();
    expect(state.taskRow!.preAnswers).toMatchObject({ [id]: { mode: 'mcp' } });
  });

  it('does not publish the choice after a Stop at the same epoch', async () => {
    const state = setup({ mode: 'mcp' });
    state.beforeWrite = (table, patch) => {
      if (table === 'task_steps' && patch.status === 'done') state.taskRow!.status = 'failed';
    };
    const result = await run(state, step, { mode: 'skip' }, { epoch: 5 });
    expect(result.status).toBe('superseded');
    expect(state.taskStepRow.output).toBeNull();
    expect(state.taskRow!.preAnswers).toMatchObject({ [id]: { mode: 'mcp' } });
  });

  it.each([0, 1])('offers the page just submitted on Retry in round %i', async (round) => {
    const state = setup({ mode: 'mcp' });
    if (round) {
      expect((await run(state, step, { mode: 'mcp', appUrl: base + '/old' })).status).toBe('done');
      nextRound(state);
    }
    const choice = { mode: 'interactive', appUrl: base + '/just-typed?q=2#new' };
    expect((await run(state, step, choice, { round })).status).toBe('done');

    // Step Retry clears the clicked row in place and holds the form even under auto-continue.
    state.taskStepRow = { ...freshState().taskStepRow, stepId: id, round, pauseFormOnRetry: true };
    const retry = await run(state, step, undefined, { round });
    expect(retry.status).toBe('waiting_form');
    expect(extractFormDefaults(state.taskStepRow.formSchema as FormSchema)).toEqual(choice);
  });
});

describe('successful output contract boundary', () => {
  afterEach(() => vi.mocked(validateSuccessfulStepOutput).mockClear());
  function contracted(): StepDefinition {
    return { ...makeStep({}), outputContract: CODE_AUDIT_OUTPUT_CONTRACT };
  }
  it('validates before loop/routing, and persists the original output without stripping extensions', async () => {
    const state = freshState();
    const value = { audited: true, findings: [], coverage: null, extra: { preserved: true } };
    const def = {
      ...contracted(),
      apply: async () => value,
      fixLoop: { evaluate: vi.fn(() => null) },
    };
    const result = await run(state, def);
    expect(result.status).toBe('done');
    expect(validateSuccessfulStepOutput).toHaveBeenCalledOnce();
    expect(vi.mocked(validateSuccessfulStepOutput).mock.invocationCallOrder[0]).toBeLessThan(
      def.fixLoop.evaluate.mock.invocationCallOrder[0]!,
    );
    expect(state.taskStepRow.output).toBe(value);
  });

  it('a takeover during pinned-role lookup wins before output diagnostics', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', ...rolePin(2) };
    const db = makeMockDb(state);
    Object.defineProperty(db.query.tasks, 'findFirst', {
      value: async (options: { columns?: Record<string, boolean> }) => {
        if (options.columns?.derivedRunPlan) state.taskStepRow.status = 'pending';
        return state.taskRow ?? undefined;
      },
    });
    const stepDef = {
      ...makeStep({}),
      metadata: { ...makeStep({}).metadata, id: PRODUCER },
      outputContract: CODE_REVIEW_OUTPUT_CONTRACT,
      replaces: [REVIEW] as const,
      apply: async () => ({ invalid: true }),
    };
    const result = await advanceStep({
      db,
      taskId: 'task-1',
      userId: 'user-1',
      repoPath: '/tmp',
      workspacePath: '/tmp',
      cliProviderId: null,
      stepDef,
    });
    expect(result.status).toBe('superseded');
    expect(validateSuccessfulStepOutput).not.toHaveBeenCalled();
  });
  it('fails an actual pinned replacement mismatch before host routing or persistence', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', ...rolePin(2) };
    const evaluate = vi.fn(() => null);
    const def = {
      ...makeStep({}),
      metadata: { ...makeStep({}).metadata, id: PRODUCER },
      outputContract: CODE_REVIEW_OUTPUT_CONTRACT,
      replaces: [REVIEW] as const,
      apply: async () => ({ privateValue: 'NEVER LOG' }),
      fixLoop: { evaluate },
    };
    expect((await run(state, def)).status).toBe('failed');
    expect(state.taskStepRow.errorMessage).toContain('step-output-contract-invalid');
    expect(state.taskStepRow.errorMessage).not.toContain('NEVER LOG');
    expect(evaluate).not.toHaveBeenCalled();
    expect(state.updates.some((u) => 'output' in u.patch || 'iterations' in u.patch)).toBe(false);
  });
  it('fails a rejected output before hooks or output writes, without fixLoopOnError routing', async () => {
    const state = freshState();
    const { StepOutputContractInvalidError } =
      await import('../src/step-engine/step-output-contract.js');
    vi.mocked(validateSuccessfulStepOutput).mockImplementationOnce(() => {
      throw new StepOutputContractInvalidError(CODE_AUDIT_OUTPUT_CONTRACT, 'cfg-step', ['audited']);
    });
    const evaluate = vi.fn(() => null);
    const shouldContinue = vi.fn(async () => false);
    const def = {
      ...contracted(),
      fixLoop: { evaluate },
      fixLoopOnError: true,
      loop: { maxIterations: 1, shouldContinue },
    };
    const result = await run(state, def);
    expect(result.status).toBe('failed');
    expect(state.taskStepRow.errorMessage).toContain('step-output-contract-invalid');
    expect(state.updates.some((u) => 'output' in u.patch || 'iterations' in u.patch)).toBe(false);
    expect(evaluate).not.toHaveBeenCalled();
    expect(shouldContinue).not.toHaveBeenCalled();
  });
  it.each(['done', 'skipped'] as const)(
    'does not validate historical %s outputs',
    async (status) => {
      const state = freshState();
      const legacy = { old: true };
      Object.assign(state.taskStepRow, { status, output: legacy });
      expect((await run(state, contracted())).status).toBe(status);
      expect(validateSuccessfulStepOutput).not.toHaveBeenCalled();
      expect(state.taskStepRow.output).toBe(legacy);
    },
  );
  it('does not manufacture or validate an output on shouldRun skip', async () => {
    const state = freshState();
    const apply = vi.fn(async () => ({}));
    const def = { ...contracted(), shouldRun: () => false, apply };
    expect((await run(state, def)).status).toBe('skipped');
    expect(state.taskStepRow.output).toBeNull();
    expect(state.updates.some((u) => 'output' in u.patch)).toBe(false);
    expect(apply).not.toHaveBeenCalled();
    expect(validateSuccessfulStepOutput).not.toHaveBeenCalled();
  });
  it('does not validate a parked form or a reopen continuation throw', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: false };
    const def = {
      ...contracted(),
      form: () => QUESTION_FORM,
      apply: async () => {
        throw new ReopenStepFormError();
      },
    };
    expect((await run(state, def)).status).toBe('waiting_form');
    expect((await run(state, def, { action: 'update' })).status).toBe('waiting_form');
    expect(validateSuccessfulStepOutput).not.toHaveBeenCalled();
  });
});

describe('contract checks preserve pass ownership and continuation semantics', () => {
  afterEach(() => {
    vi.mocked(validateSuccessfulStepOutput).mockClear();
    vi.useRealTimers();
  });
  const output = { audited: true, findings: [], coverage: null };
  const def = (): StepDefinition => ({
    ...makeStep({}),
    outputContract: CODE_AUDIT_OUTPUT_CONTRACT,
    apply: async () => output,
  });
  it.each(['pending', 'skipped', 'failed'] as const)(
    'a %s takeover during apply wins before contract diagnostics',
    async (status) => {
      const state = freshState();
      const step = {
        ...def(),
        apply: async () => {
          state.taskStepRow.status = status;
          return { invalid: true };
        },
      };
      expect((await run(state, step)).status).toBe('superseded');
      expect(validateSuccessfulStepOutput).not.toHaveBeenCalled();
      expect(state.updates.some((u) => 'output' in u.patch)).toBe(false);
    },
  );
  it('validates the successful return of a waiting_cli continuation', async () => {
    const state = freshState();
    Object.assign(state.taskStepRow, { status: 'waiting_cli', detectOutput: { ok: true } });
    expect((await run(state, def())).status).toBe('done');
    expect(validateSuccessfulStepOutput).toHaveBeenCalledOnce();
    expect(state.taskStepRow.output).toBe(output);
  });
  it('a Cancel observed during apply wins before contract diagnostics', async () => {
    vi.useFakeTimers();
    const state = freshState();
    state.taskRow = { id: 'task-1', status: 'running' };
    const step = {
      ...def(),
      apply: async () => {
        state.taskRow!.status = 'cancelled';
        await vi.advanceTimersByTimeAsync(2000);
        return { invalid: true };
      },
    };
    expect((await run(state, step)).status).toBe('failed');
    expect(state.taskStepRow.errorMessage).toBe('task cancelled by user');
    expect(validateSuccessfulStepOutput).not.toHaveBeenCalled();
  });
  it('persists a builtin drifted output even with a live contract declaration', async () => {
    const state = freshState();
    const step = def();
    step.metadata.id = '08c2-code-audit';
    const value = { legacyDrift: true };
    step.apply = async () => value;
    expect((await run(state, step)).status).toBe('done');
    expect(validateSuccessfulStepOutput).toHaveBeenCalledOnce();
    expect(state.taskStepRow.output).toBe(value);
  });
});

describe('mining dependency guard', () => {
  afterEach(() => vi.unstubAllEnvs());
  it.each(['0', '1'])('refuses ordinary mining before selection with bypass=%s', async (bypass) => {
    vi.stubEnv('HAIVE_TEST_BYPASS_LLM', bypass);
    const state = freshState();
    const select = vi.fn(async () => []);
    const def = {
      ...makeStep({}),
      agentMining: { requiredCapabilities: [], selectAgents: select },
    };
    const result = await run(state, def);
    expect(result.status).toBe('failed');
    expect(state.taskStepRow.errorMessage).toBe(
      'agent mining requires CLI invocation but no providers or deps supplied',
    );
    expect(select).not.toHaveBeenCalled();
  });
  it.each(['0', '1'])(
    'refuses a selected insight before any journal intent with bypass=%s',
    async (bypass) => {
      vi.stubEnv('HAIVE_TEST_BYPASS_LLM', bypass);
      const state = freshState();
      state.taskStepRow.stepId = '08e-insights-triage';
      const select = vi.fn(insightsTriageStep.agentMining!.selectAgents);
      const def = {
        ...insightsTriageStep,
        shouldRun: undefined,
        detect: async () => ({
          insights: [{ id: 'one', title: 'One', location: 'a.ts', sourceStep: 'review' }],
        }),
        agentMining: { ...insightsTriageStep.agentMining!, selectAgents: select },
      } as StepDefinition;
      const db = makeMockDb(state);
      const insert = vi.spyOn(db, 'insert');
      const result = await advanceStep({
        db,
        taskId: 'task-1',
        userId: 'user-1',
        repoPath: '/tmp',
        workspacePath: '/tmp',
        cliProviderId: null,
        stepDef: def,
        formValues: { selectedInsights: ['one'] },
      });
      expect(result.status).toBe('failed');
      expect(state.taskStepRow.errorMessage).toBe(
        'agent mining requires CLI invocation but no providers or deps supplied',
      );
      expect(select).not.toHaveBeenCalled();
      expect(insert.mock.calls.some(([table]) => tableNameOf(table) === 'task_events')).toBe(false);
    },
  );
});

describe('manual insight choices under auto-continue', () => {
  it.each([undefined, { selectedInsights: [] }])(
    'parks with choices and legacy preset %j, then accepts a deliberate empty submit',
    async (preset) => {
      const state = freshState();
      state.taskStepRow.stepId = '08e-insights-triage';
      state.taskRow = {
        id: 'task-1',
        autoContinue: true,
        preAnswers: preset ? { '08e-insights-triage': preset } : {},
      };
      const select = vi.fn(insightsTriageStep.agentMining!.selectAgents);
      const def = {
        ...insightsTriageStep,
        shouldRun: undefined,
        detect: async () => ({
          worktreePath: '/tmp',
          sandboxWorktreePath: '/workspace',
          spec: '',
          insights: [
            {
              id: 'i1',
              title: 'Improve handling',
              location: 'a.ts:1',
              sourceStep: '08c-code-review',
            },
          ],
        }),
        agentMining: { ...insightsTriageStep.agentMining!, selectAgents: select },
      } as StepDefinition;
      const first = await run(state, def);
      expect(first.status).toBe('waiting_form');
      expect(state.taskStepRow.formValues).toBeNull();
      expect(select).not.toHaveBeenCalled();
      expect(state.invocation).toBeUndefined();
      expect((await run(state, def, { selectedInsights: [] })).status).toBe('done');
      expect(select).toHaveBeenCalled();
      for (const r of select.mock.results) expect(await r.value).toEqual([]);
      expect(state.invocation).toBeUndefined();
    },
  );
});

it('upgrades a persisted 06 schema in a schema-only write while retaining saved answers and recommendation', async () => {
  const state = freshState();
  const old: FormSchema = {
    title: 'Run',
    fields: [{ id: 'simplifyCode', type: 'checkbox', label: 'Simplify', default: true }],
  };
  state.taskStepRow.stepId = '06-run-config';
  state.taskStepRow.formSchema = old;
  state.taskStepRow.formValues = { simplifyCode: false };
  state.taskStepRow.waitingStartedAt = new Date('2026-01-01');
  const def = makeStep({ form: () => old });
  def.metadata.id = '06-run-config';
  expect((await run(state, def)).status).toBe('done');
  const patch = state.updates.find((u) => u.patch.formSchema)?.patch;
  expect(Object.keys(patch!)).toEqual(['formSchema', 'updatedAt']);
  expect(patch!.formSchema).toMatchObject({
    fields: [
      { id: 'simplifyCode', default: true },
      { id: 'autoActOnInsights', default: false },
    ],
  });
  expect(state.taskStepRow.formValues).toEqual({ simplifyCode: false });
  expect(old.fields).toHaveLength(1);
});

it.each(['answer', 'preset'] as const)(
  'accepts the now-visible insight switch from a worker-validated %s',
  async (source) => {
    const state = freshState();
    state.taskStepRow.stepId = '06-run-config';
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: source === 'preset' ? { '06-run-config': { autoActOnInsights: true } } : {},
    };
    const def = {
      ...makeStep({}),
      metadata: runConfigStep.metadata,
      preserveOmittedFormFields: runConfigStep.preserveOmittedFormFields,
      form: () =>
        ({
          title: 'Run',
          fields: [
            {
              id: 'autoActOnInsights',
              type: 'checkbox',
              label: 'Auto',
              default: false,
              visibleWhen: { field: 'autoActOnInsights', in: [] },
            },
          ],
        }) as FormSchema,
      apply: runConfigStep.apply,
    } as StepDefinition;
    const result = await run(
      state,
      def,
      source === 'answer' ? { autoActOnInsights: true } : undefined,
    );
    expect(result.status).toBe('done');
    expect(state.taskStepRow.output).toMatchObject({ autoActOnInsights: true });
    expect(
      state.updates.find((u) => u.table === 'tasks' && 'autoActOnInsights' in u.patch)?.patch
        .autoActOnInsights,
    ).toBe(true);
    if (source === 'preset')
      expect(state.taskStepRow.formSchema).toMatchObject({ fields: [{ default: true }] });
  },
);

// Both the pre-dispatch gate and a consumer's own read must fail without spending a fix round.
it.each(['required pre-dispatch', 'module loadRoleOutput'])(
  'keeps a data-edge failure from %s out of fixLoopOnError',
  async (path) => {
    const { buildDataEdgePlan } = await import('@haive/shared/data-edge-plan');
    const { dataPortNodes } = await import('@haive/shared/step-ports');
    const { SPEC_ROLES, STEP_ROLE_REGISTRY } = await import('@haive/shared/step-outputs');
    const role = SPEC_ROLES.checked;
    const consumerId = 'module.ports.consumer';
    const nodes = dataPortNodes(['05-phase-0b5-spec-quality', consumerId]);
    nodes[1]!.inputs = [
      {
        id: 'spec',
        role,
        contract: STEP_ROLE_REGISTRY[role].contract,
        authorship: 'mixed',
        optional: false,
      },
    ];
    const plan = buildDataEdgePlan('static', [{ executionPath: null, nodes }]);
    const state = freshState();
    Object.assign(state.taskStepRow, { stepId: consumerId, round: 0 });
    state.taskRow = { id: 'task-1', userId: 'user-1', currentRound: 0, dataEdgePlan: plan };
    const db = makeMockDb(state);
    let producerStatus = path === 'required pre-dispatch' ? 'pending' : 'done';
    // The newest producer is pending, with an older-looking output that must stay unreadable.
    Object.assign(db.query, { taskSteps: { findFirst: async () => state.taskStepRow } });
    const baseSelect = db.select.bind(db);
    Object.assign(db, {
      select: (...args: unknown[]) => {
        const selected = baseSelect(...(args as []));
        const from = selected.from.bind(selected);
        return {
          ...selected,
          from: (table: unknown) => {
            const result = from(table as never);
            if (tableNameOf(table) !== 'task_steps') return result;
            const where = result.where.bind(result);
            return {
              ...result,
              where: (condition: unknown) => {
                const filtered = where(condition as never);
                if (!conditionValues(condition).includes('05-phase-0b5-spec-quality'))
                  return filtered;
                return {
                  ...filtered,
                  orderBy: () => ({
                    limit: async () => [
                      {
                        id: 'producer',
                        taskId: 'task-1',
                        stepId: '05-phase-0b5-spec-quality',
                        round: 0,
                        status: producerStatus,
                        output: { spec: 'stale' },
                      },
                    ],
                  }),
                };
              },
            };
          },
        };
      },
    });
    const detect = vi.fn(async () => {
      producerStatus = 'pending';
      return {};
    });
    const apply = vi.fn(async (ctx: import('@haive/shared/step').StepContext) =>
      ctx.host!.loadRoleOutput('spec'),
    );
    const result = await advanceStep({
      db,
      taskId: 'task-1',
      userId: 'user-1',
      repoPath: '/tmp',
      workspacePath: '/tmp',
      cliProviderId: null,
      moduleDeactivation: null,
      stepDef: {
        metadata: { ...makeStep({}).metadata, id: consumerId },
        fixLoopOnError: true,
        detect,
        apply,
      },
    });
    expect(result.status).toBe('failed');
    expect(state.taskStepRow.status).toBe('failed');
    expect(state.taskStepRow.errorMessage).toContain('spec: required input not ready');
    expect(state.updates.some((u) => u.patch.status === 'done')).toBe(false);
    expect(state.updates.some((u) => u.patch.status === 'pending')).toBe(false);
    expect(state.taskRow.currentRound).toBe(0);
    expect(detect).toHaveBeenCalledTimes(path === 'required pre-dispatch' ? 0 : 1);
    expect(apply).toHaveBeenCalledTimes(path === 'required pre-dispatch' ? 0 : 1);
  },
);

// Human-only form fields: a key a step lists is never taken from a pre-answer.
describe('advanceStep humanOnlyFormFields pre-answers', () => {
  const SECRET_FORM: FormSchema = {
    ...QUESTION_FORM,
    fields: [...QUESTION_FORM.fields, { type: 'checkbox', id: 'secretTick', label: 'Secret' }],
  };
  const humanOnlyStep = () =>
    ({
      ...makeStep({ form: () => SECRET_FORM }),
      humanOnlyFormFields: ['secretTick'],
    }) as StepDefinition;
  const defaultOf = (state: MockState, id: string) => {
    const field = (state.taskStepRow.formSchema as FormSchema).fields.find((f) => f.id === id);
    return field && 'default' in field ? field.default : undefined;
  };

  it('B7 auto mode does not submit a pre-answered human-only key', async () => {
    const state = freshState();
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: { 'cfg-step': { action: 'skip', secretTick: true } },
    };
    expect((await run(state, humanOnlyStep())).status).toBe('done');
    const values = state.taskStepRow.formValues as Record<string, unknown>;
    expect(values.action).toBe('skip');
    expect(values.secretTick).not.toBe(true);
  });

  it('B7 a form that stops does not overlay a pre-answered human-only key', async () => {
    const state = freshState();
    state.taskRow = {
      id: 'task-1',
      autoContinue: false,
      preAnswers: { 'cfg-step': { action: 'skip', secretTick: true } },
    };
    expect((await run(state, humanOnlyStep())).status).toBe('waiting_form');
    expect(defaultOf(state, 'secretTick')).not.toBe(true);
    expect(defaultOf(state, 'action')).toBe('skip');
  });

  it('B7 a pre-answer holding only human-only keys counts as no pre-answer', async () => {
    const state = freshState();
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: { 'cfg-step': { secretTick: true } },
    };
    const step = humanOnlyStep();
    const apply = vi.fn(step.apply);
    step.apply = apply;
    expect((await run(state, step)).status).toBe('waiting_form');
    expect(apply).not.toHaveBeenCalled();
    expect(defaultOf(state, 'secretTick')).not.toBe(true);
  });

  it('B7 a values submit by a person still reaches apply with the human-only key (PIN)', async () => {
    const state = freshState();
    state.taskRow = { id: 'task-1', autoContinue: false, preAnswers: null };
    const result = await run(state, humanOnlyStep(), { action: 'skip', secretTick: true });
    expect(result.status).toBe('done');
    expect(state.taskStepRow.formValues).toMatchObject({ action: 'skip', secretTick: true });
    expect(state.taskStepRow.output).toMatchObject({ values: { secretTick: true } });
  });

  it('B7 a step without the property still receives the same pre-answer unchanged (PIN)', async () => {
    const state = freshState();
    state.taskRow = {
      id: 'task-1',
      autoContinue: true,
      preAnswers: { 'cfg-step': { action: 'skip', secretTick: true } },
    };
    expect((await run(state, makeStep({ form: () => SECRET_FORM }))).status).toBe('done');
    expect(state.taskStepRow.formValues).toMatchObject({ action: 'skip', secretTick: true });
  });
});

describe('gates after a gate-3 insight cycle (database faked)', () => {
  const OWNER = 'user-1';
  const GATE3 = '10-gate-3-commit';
  const GATE2 = '09-gate-2-verify-approval';
  type Source =
    | 'task preset'
    | 'form autoSubmit'
    | 'step defaults'
    | 'saved synthetic'
    | 'queue answer'
    | 'persisted schema'
    | 'prior reuse';
  const SOURCES: Source[] = [
    'task preset',
    'form autoSubmit',
    'step defaults',
    'saved synthetic',
    'queue answer',
    'persisted schema',
    'prior reuse',
  ];
  type Qa = { round: number; status: 'done' | 'skipped'; decision?: 'accept' | 'fix' };
  const QA_ACCEPT: Qa[] = [{ round: 2, status: 'done', decision: 'accept' }];

  const gateRow = (stepId: string, id: string, round: number, status: string, generation = 0) => ({
    id,
    stepId,
    round,
    status,
    rerunGeneration: generation,
  });

  /** The latest gate-3 apply request, naming `src` as its source row, or an automatic round's event. */
  const continuation = (
    round: number,
    automatic = false,
    sourceStepRow = 'src',
    generation = 0,
  ) => ({
    id: `ev-${round}`,
    payload: {
      continuation: {
        version: 1,
        kind: 'insight_revise',
        batchId: 'batch',
        sourceStepRow,
        generation,
        round,
        ...(automatic ? {} : { mode: 'gate3', stage: 'apply' }),
      },
      targetStepId: '08e-insights-triage',
    },
  });

  interface GateSeed {
    cycle?: 'cycle' | 'none' | 'automatic';
    round?: number;
    qa?: Qa[];
    rows?: Record<string, unknown>[];
    submission?: Record<string, unknown>;
    savedValues?: Record<string, unknown>;
    status?: string;
    /** The round and generation the cycle's event recorded. */
    cycleRound?: number;
    cycleGeneration?: number;
    /** The generation of the gate row being advanced, and whether a Retry holds its form. */
    rowGeneration?: number;
    pauseForm?: boolean;
    /** The cycle's source row: a separate row by default, the gate row itself, or none at all. */
    source?: {
      self?: boolean;
      absent?: boolean;
      round?: number;
      status?: string;
      rerunGeneration?: number;
    };
  }

  /** One pending gate row at `round` holding the pre-answer `source`, with the cycle `opts` names. */
  function seedGate(gate: 3 | 2, source: string, opts: GateSeed = {}) {
    const { cycle = 'cycle', qa = gate === 2 ? QA_ACCEPT : [], status = 'pending' } = opts;
    const round = opts.round ?? (gate === 3 ? 1 : 2);
    const stepId = gate === 3 ? GATE3 : GATE2;
    const answer = gate === 3 ? { commit: true } : { decision: 'approve' };
    const state = freshState();
    const src = opts.source ?? {};
    const sourceId = src.self ? 'ts-1' : 'src';
    const sourceRound = src.round ?? (src.self ? round : gate === 3 ? round - 1 : 0);
    const sourceRow = gateRow(
      GATE3,
      sourceId,
      sourceRound,
      src.status ?? (src.self ? status : 'done'),
      src.rerunGeneration ?? (src.self ? (opts.rowGeneration ?? 0) : 0),
    );
    state.taskRow = {
      id: 'task-1',
      autoContinue: source !== 'form autoSubmit',
      preAnswers: source === 'task preset' || source === 'preAnswers' ? { [stepId]: answer } : {},
      repositoryId: 'repo-1',
      type: 'workflow',
    };
    state.taskStepRow = {
      ...state.taskStepRow,
      stepId,
      round,
      status,
      rerunGeneration: opts.rowGeneration ?? 0,
      ...(opts.pauseForm ? { pauseFormOnRetry: true } : {}),
      waitingStartedAt: null,
      detectOutput: {},
      formValues: opts.savedValues ?? (source === 'saved synthetic' ? answer : null),
    };
    state.gate = {
      continuations:
        cycle === 'none'
          ? []
          : [
              continuation(
                opts.cycleRound ?? (gate === 3 ? round : 1),
                cycle === 'automatic',
                sourceId,
                opts.cycleGeneration ?? 0,
              ),
            ],
      checks: [],
      rows: [
        ...(src.absent ? [] : [sourceRow]),
        ...qa.map((q, i) => ({
          ...gateRow('08d2-adversarial-qa-review', `qa-${i}`, q.round, q.status),
          output: q.decision ? { decision: q.decision } : {},
        })),
        ...(opts.rows ?? []),
      ],
      ...(opts.submission ? { submission: { payload: opts.submission } } : {}),
      ...(source === 'prior reuse' ? { prior: answer } : {}),
    };
    const reconcile = vi.fn((_ctx, _detected, values) => values);
    const apply = vi.fn(async () => ({ applied: true }));
    const field =
      gate === 3
        ? { id: 'commit', type: 'checkbox' as const, label: 'Commit', default: true }
        : {
            id: 'decision',
            type: 'radio' as const,
            label: 'Decision',
            required: true,
            options: [
              { value: 'approve', label: 'Approve' },
              { value: 'reject', label: 'Reject' },
            ],
            default: 'reject',
          };
    const stepDef: StepDefinition = {
      metadata: {
        id: stepId,
        workflowType: 'workflow',
        index: gate === 3 ? 10 : 9,
        title: 'Gate',
        description: '',
        requiresCli: false,
        autoSubmitDefaults: source === 'step defaults',
        reuseLastCompletedFormValues: source === 'prior reuse',
      },
      reconcileReusedFormValues: reconcile,
      form: () => ({ title: 'Gate', autoSubmit: source === 'form autoSubmit', fields: [field] }),
      apply,
    };
    if (source === 'persisted schema')
      state.taskStepRow.formSchema = {
        title: 'Gate',
        autoSubmit: true,
        fields: [{ ...field, default: gate === 3 ? true : 'approve' }],
      };
    const formValues = source === 'queue answer' || source === 'job answer' ? answer : undefined;
    const advance = (values: Record<string, unknown> | undefined = formValues) => {
      const db = makeMockDb(state);
      return advanceStep({
        db,
        taskId: 'task-1',
        userId: OWNER,
        repoPath: '/tmp',
        workspacePath: '/tmp',
        cliProviderId: null,
        stepDef,
        ...(values ? { formValues: values } : {}),
      });
    };
    return { state, advance, apply, reconcile, answer };
  }

  const expectParked = async (
    run: ReturnType<typeof seedGate>,
    id: 'commit' | 'decision',
    label?: string,
  ) => {
    const result = await run.advance();
    expect(result.status, label).toBe('waiting_form');
    expect(result.row.formValues, label).toBeNull();
    expect(result.row.formSchema, label).toMatchObject({
      autoSubmit: false,
      fields: expect.arrayContaining([expect.objectContaining({ id })]),
    });
    expect(run.apply, label).not.toHaveBeenCalled();
    return result;
  };

  /** The owner-authenticated submit route's event, for the row and generation the gate holds. */
  const ownerSubmission = (gate: 3 | 2, payload: Record<string, unknown> = {}) => ({
    stepId: gate === 3 ? GATE3 : GATE2,
    fieldCount: 1,
    userId: OWNER,
    generation: 0,
    ...(gate === 3 ? { commit: true } : { decision: 'approve' }),
    ...payload,
  });

  describe('gate 3', () => {
    it.each(SOURCES.flatMap((source) => [[source, true] as const, [source, false] as const]))(
      'after a clean cycle: %s (cycle=%s)',
      async (source, cycle) => {
        const run = seedGate(3, source, { cycle: cycle ? 'cycle' : 'none' });
        if (!cycle) {
          expect((await run.advance()).status).toBe('done');
          expect(run.apply).toHaveBeenCalledOnce();
          return;
        }
        await expectParked(run, 'commit');
        expect(run.reconcile).not.toHaveBeenCalled();
      },
    );

    it.each(['task preset', 'queue answer'] as const)(
      'after an automatic round is not a cycle and commits: %s',
      async (source) => {
        const run = seedGate(3, source, { cycle: 'automatic' });
        expect((await run.advance()).status).toBe('done');
        expect(run.apply).toHaveBeenCalledOnce();
      },
    );

    it.each([
      ['queue payload alone', {}],
      ['saved values without an event', { savedValues: { commit: true } }],
      [
        'wrong user',
        { savedValues: { commit: true }, submission: ownerSubmission(3, { userId: 'other' }) },
      ],
      [
        'wrong generation',
        { savedValues: { commit: true }, submission: ownerSubmission(3, { generation: 1 }) },
      ],
      [
        'commit mismatch',
        { savedValues: { commit: true }, submission: ownerSubmission(3, { commit: false }) },
      ],
    ] as [string, GateSeed][])('stays parked with invalid human evidence: %s', async (_n, opts) => {
      const run = seedGate(3, 'queue answer', { ...opts, status: 'waiting_form' });
      await expectParked(run, 'commit');
    });

    it.each(['pending', 'running', 'waiting_form'])(
      'an owner answer on a %s row applies once and a duplicate advance does nothing',
      async (status) => {
        const run = seedGate(3, 'task preset', {
          status,
          savedValues: { commit: true },
          submission: ownerSubmission(3),
        });
        expect((await run.advance()).status).toBe('done');
        expect(run.apply).toHaveBeenCalledOnce();
        expect((await run.advance()).status).toBe('done');
        expect(run.apply).toHaveBeenCalledOnce();
      },
    );

    it.each(['done', 'skipped'])(
      'a cycle settled by a %s gate-3 row does not latch the next gate-3 round',
      async (status) => {
        const run = seedGate(3, 'task preset', {
          round: 2,
          cycle: 'none',
          rows: [gateRow(GATE3, 'settled', 1, status)],
        });
        run.state.gate!.continuations = [{ ...continuation(1), id: 'ev-old' }];
        run.state.gate!.rows[0] = gateRow(GATE3, 'src', 0, 'done');
        expect((await run.advance()).status).toBe('done');
        expect(run.apply).toHaveBeenCalledOnce();
      },
    );

    describe('after a Retry reset the source row or pulled the task below the cycle round', () => {
      const RETRY_ROW: GateSeed = {
        round: 0,
        cycleRound: 1,
        rowGeneration: 1,
        source: { self: true },
      };

      it.each(SOURCES.flatMap((source) => [[source, false] as const, [source, true] as const]))(
        'the gate row is the source row, below the cycle round, generation 1: %s (form held=%s)',
        async (source, pauseForm) => {
          const run = seedGate(3, source, { ...RETRY_ROW, pauseForm });
          await expectParked(run, 'commit');
          expect(run.reconcile).not.toHaveBeenCalled();
        },
      );

      it.each(
        SOURCES.flatMap((source) =>
          ['pending', 'running', 'waiting_form', 'failed'].map((s) => [source, s] as const),
        ),
      )(
        'a later round parks while the reset source row is not completed: %s, source %s',
        async (source, sourceStatus) => {
          const run = seedGate(3, source, {
            round: 2,
            cycleRound: 1,
            source: { round: 0, status: sourceStatus, rerunGeneration: 1 },
          });
          await expectParked(run, 'commit');
        },
      );

      const GRID = [0, 1, 2]
        .flatMap((round) =>
          [0, 1].flatMap((generation) =>
            ['pending', 'done'].map((status) => ({ round, generation, status })),
          ),
        )
        .filter((c) => !(c.status === 'done' && c.generation === 1 && c.round > 0));

      it.each(GRID)(
        'gate round $round, source generation $generation, source $status: not settled, parks',
        async ({ round, generation, status }) => {
          const run = seedGate(3, 'task preset', {
            round,
            cycleRound: 1,
            source: { round: 0, status, rerunGeneration: generation },
          });
          await expectParked(run, 'commit');
        },
      );

      it.each(['pending', 'running', 'waiting_form'])(
        'an owner answer for the re-run on a %s row applies once and a duplicate advance does nothing',
        async (status) => {
          const run = seedGate(3, 'task preset', {
            ...RETRY_ROW,
            status,
            savedValues: { commit: true },
            submission: ownerSubmission(3, { generation: 1 }),
          });
          expect((await run.advance()).status).toBe('done');
          expect(run.apply).toHaveBeenCalledOnce();
          expect((await run.advance()).status).toBe('done');
          expect(run.apply).toHaveBeenCalledOnce();
        },
      );

      it.each([
        ['queue payload alone', {}],
        ['saved values without an event', { savedValues: { commit: true } }],
        [
          'wrong user',
          {
            savedValues: { commit: true },
            submission: ownerSubmission(3, { userId: 'other', generation: 1 }),
          },
        ],
        [
          'wrong generation',
          { savedValues: { commit: true }, submission: ownerSubmission(3, { generation: 0 }) },
        ],
        [
          'commit mismatch',
          {
            savedValues: { commit: true },
            submission: ownerSubmission(3, { commit: false, generation: 1 }),
          },
        ],
      ] as [string, GateSeed][])(
        'stays parked with invalid human evidence for the re-run: %s',
        async (_n, opts) => {
          const run = seedGate(3, 'queue answer', {
            ...RETRY_ROW,
            ...opts,
            status: 'waiting_form',
          });
          await expectParked(run, 'commit');
        },
      );

      it.each(['done', 'skipped'])(
        'a source row completed again at a lower round (%s) settles the cycle for a later round',
        async (status) => {
          const run = seedGate(3, 'task preset', {
            round: 2,
            cycleRound: 1,
            source: { round: 0, status, rerunGeneration: 1 },
          });
          expect((await run.advance()).status).toBe('done');
          expect(run.apply).toHaveBeenCalledOnce();
        },
      );

      it.each([
        ['done at the generation the pick completed with', { round: 0, status: 'done' }],
        ['skipped at the generation the pick completed with', { round: 0, status: 'skipped' }],
        ...['pending', 'running', 'waiting_form', 'failed'].map(
          (status) =>
            [`${status} with a higher generation`, { round: 0, status, rerunGeneration: 1 }] as [
              string,
              GateSeed['source'],
            ],
        ),
        [
          'done with a higher generation at the gate row round',
          { round: 2, status: 'done', rerunGeneration: 1 },
        ],
        [
          'done with a higher generation above the gate row round',
          { round: 3, status: 'done', rerunGeneration: 1 },
        ],
        ['absent', { absent: true }],
      ] as [string, GateSeed['source']][])(
        'a later round still parks when the source row is %s',
        async (_n, source) => {
          const run = seedGate(3, 'task preset', { round: 2, cycleRound: 1, source });
          await expectParked(run, 'commit');
        },
      );

      it.each(['task preset', 'queue answer'] as const)(
        'an automatic round event with the Retry shape is not a cycle and commits: %s',
        async (source) => {
          const run = seedGate(3, source, { ...RETRY_ROW, cycle: 'automatic' });
          expect((await run.advance()).status).toBe('done');
          expect(run.apply).toHaveBeenCalledOnce();
        },
      );

      it('no event with the Retry shape commits', async () => {
        const run = seedGate(3, 'task preset', { ...RETRY_ROW, cycle: 'none' });
        expect((await run.advance()).status).toBe('done');
        expect(run.apply).toHaveBeenCalledOnce();
      });
    });

    it('a failed verification keeps the gate parked until a fresh submission arrives', async () => {
      const run = seedGate(3, 'task preset');
      run.state.gate!.checks = [
        { payload: { version: 1, batchId: 'failed', kind: 'verify_failed', round: 1 } },
        { payload: { version: 1, batchId: 'failed', kind: 'gate2_approved', round: 1 } },
      ];
      await expectParked(run, 'commit');
    });
  });

  describe('gate 3 after a re-approved failed verification', () => {
    const APPROVAL_ROUND = 3;
    const approved = (kind = 'gate2_approved') => [
      { payload: { version: 1, batchId: 'b', kind, round: APPROVAL_ROUND } },
    ];
    /** A gate-3 row at `round` with the failed-path latch isolated (no cycle event). */
    const seedFailedPath = (source: Source, opts: GateSeed = {}) => {
      const run = seedGate(3, source, { cycle: 'none', ...opts });
      run.state.gate!.checks = approved();
      return run;
    };
    const answeredRow = (round: number, status: string, flagged = true) => ({
      ...gateRow(GATE3, 'answered', round, status),
      ...(flagged ? { ownerAnswered: true } : {}),
    });

    it.each(
      SOURCES.flatMap((source) =>
        [0, 1, 2, 3, 4].flatMap((round) =>
          [0, 1].flatMap((generation) =>
            [false, true].map((pauseForm) => [source, round, generation, pauseForm] as const),
          ),
        ),
      ),
    )(
      'parks for a fresh answer: %s at round %i, generation %i, form held %s',
      async (source, round, rowGeneration, pauseForm) => {
        const run = seedFailedPath(source, { round, rowGeneration, pauseForm });
        await expectParked(run, 'commit');
      },
    );

    it.each([
      ['queue payload alone', {}],
      ['saved values without an event', { savedValues: { commit: true } }],
      [
        'wrong user',
        { savedValues: { commit: true }, submission: ownerSubmission(3, { userId: 'other' }) },
      ],
      [
        'wrong generation',
        { savedValues: { commit: true }, submission: ownerSubmission(3, { generation: 1 }) },
      ],
      [
        'commit mismatch',
        { savedValues: { commit: true }, submission: ownerSubmission(3, { commit: false }) },
      ],
    ] as [string, GateSeed][])(
      'below the approval round stays parked with invalid human evidence: %s',
      async (_n, opts) => {
        const run = seedFailedPath('queue answer', { ...opts, round: 2, status: 'waiting_form' });
        await expectParked(run, 'commit');
      },
    );

    it.each(
      [0, 1].flatMap((g) => ['pending', 'running', 'waiting_form'].map((s) => [g, s] as const)),
    )(
      'an owner answer below the approval round (generation %i, %s row) applies once',
      async (generation, status) => {
        const run = seedFailedPath('task preset', {
          round: 2,
          rowGeneration: generation,
          status,
          savedValues: { commit: true },
          submission: ownerSubmission(3, { generation }),
        });
        expect((await run.advance()).status).toBe('done');
        expect(run.apply).toHaveBeenCalledOnce();
        expect((await run.advance()).status).toBe('done');
        expect(run.apply).toHaveBeenCalledOnce();
      },
    );

    it.each(
      ['done', 'skipped'].flatMap((status) => [3, 4].map((round) => [status, round] as const)),
    )(
      'a %s gate-3 row answered by the owner after the approval (round %i) settles the latch',
      async (status, round) => {
        const run = seedFailedPath('task preset', {
          round: 5,
          rows: [answeredRow(round, status)],
        });
        expect((await run.advance()).status).toBe('done');
        expect(run.apply).toHaveBeenCalledOnce();
      },
    );

    it.each(
      ['done', 'skipped'].flatMap((status) => [0, 1, 2].map((round) => [status, round] as const)),
    )(
      'a gate-3 row answered below the approval round never settles a later one (%s, round %i)',
      async (status, round) => {
        const run = seedFailedPath('task preset', {
          round: 5,
          rows: [answeredRow(round, status)],
        });
        await expectParked(run, 'commit');
      },
    );

    it.each(
      ['done', 'skipped'].flatMap((status) =>
        [2, 3].flatMap((current) =>
          [3, 4, 6]
            .filter((answered) => answered >= current)
            .map((answered) => [status, answered, current] as const),
        ),
      ),
    )(
      'a later-round answer never settles an earlier-round gate 3 (%s answered at round %i, current round %i)',
      async (status, answered, current) => {
        const run = seedFailedPath('task preset', {
          round: current,
          rows: [answeredRow(answered, status)],
        });
        await expectParked(run, 'commit');
      },
    );

    it.each(
      ['done', 'skipped'].flatMap((status) => [3, 4].map((round) => [status, round] as const)),
    )(
      'a %s gate-3 row without the owner answer after the approval (round %i) does not settle',
      async (status, round) => {
        const run = seedFailedPath('task preset', {
          round: 5,
          rows: [answeredRow(round, status, false)],
        });
        await expectParked(run, 'commit');
      },
    );

    it.each(['pending', 'running', 'waiting_form', 'failed'])(
      'an answered gate-3 row that is %s again no longer settles the latch',
      async (status) => {
        const run = seedFailedPath('task preset', {
          round: 5,
          rows: [answeredRow(4, status)],
        });
        await expectParked(run, 'commit');
      },
    );

    it('no gate-3 row at all does not settle the latch', async () => {
      const run = seedFailedPath('task preset', { round: 2, source: { absent: true } });
      await expectParked(run, 'commit');
    });

    it.each(['task preset', 'queue answer'] as const)(
      'a latest verify_failed check commits with the preset: %s',
      async (source) => {
        const run = seedFailedPath(source, { round: 2 });
        run.state.gate!.checks = approved('verify_failed');
        expect((await run.advance()).status).toBe('done');
        expect(run.apply).toHaveBeenCalledOnce();
      },
    );

    it('no check event commits with the preset', async () => {
      const run = seedFailedPath('task preset', { round: 2 });
      run.state.gate!.checks = [];
      expect((await run.advance()).status).toBe('done');
      expect(run.apply).toHaveBeenCalledOnce();
    });

    it('an automatic round without an approval check commits with the preset', async () => {
      const run = seedGate(3, 'task preset', { cycle: 'automatic', round: 2 });
      expect((await run.advance()).status).toBe('done');
      expect(run.apply).toHaveBeenCalledOnce();
    });
  });

  describe('gate 2 kept for deferred QA findings', () => {
    type Gate2Source =
      | 'preAnswers'
      | 'prior reuse'
      | 'form autoSubmit'
      | 'step defaults'
      | 'saved synthetic'
      | 'job answer'
      | 'persisted schema';
    const GATE2_SOURCES: Gate2Source[] = [
      'preAnswers',
      'prior reuse',
      'form autoSubmit',
      'step defaults',
      'saved synthetic',
      'job answer',
      'persisted schema',
    ];

    it.each(GATE2_SOURCES)('parks for a fresh owner submission: %s', async (source) => {
      await expectParked(seedGate(2, source), 'decision');
    });

    it.each([
      ['QA accepted at the cycle round', [{ round: 1, status: 'done', decision: 'accept' }]],
      ['QA accepted at the gate round', QA_ACCEPT],
    ] as [string, Qa[]][])('parks when %s', async (_name, qa) => {
      await expectParked(seedGate(2, 'preAnswers', { qa }), 'decision');
    });

    it.each([
      ['no QA row', { qa: [] }],
      ['QA skipped', { qa: [{ round: 2, status: 'skipped' }] }],
      ['QA accepted before the cycle', { qa: [{ round: 0, status: 'done', decision: 'accept' }] }],
      [
        'latest QA row skipped',
        {
          qa: [
            { round: 1, status: 'done', decision: 'accept' },
            { round: 2, status: 'skipped' },
          ],
        },
      ],
      ['QA asked for fixes', { qa: [{ round: 2, status: 'done', decision: 'fix' }] }],
    ] as [string, GateSeed][])('honours the pre-answer in a cycle with %s', async (_n, opts) => {
      const run = seedGate(2, 'preAnswers', opts);
      expect((await run.advance()).status).toBe('done');
      expect(run.apply).toHaveBeenCalledOnce();
    });

    it.each([
      ['no cycle', 'none'],
      ['an automatic round', 'automatic'],
    ] as const)('honours the pre-answer with deferred findings and %s', async (_name, cycle) => {
      const run = seedGate(2, 'preAnswers', { cycle });
      expect((await run.advance()).status).toBe('done');
      expect(run.apply).toHaveBeenCalledOnce();
    });

    it('does not latch a gate 2 after a settled cycle', async () => {
      const run = seedGate(2, 'preAnswers', {
        round: 3,
        qa: [{ round: 1, status: 'done', decision: 'accept' }],
        rows: [gateRow(GATE3, 'settled', 2, 'done')],
      });
      expect((await run.advance()).status).toBe('done');
      expect(run.apply).toHaveBeenCalledOnce();
    });

    it.each([
      ['queue payload alone', {}],
      ['saved values without an event', { savedValues: { decision: 'approve' } }],
      [
        'wrong user',
        {
          savedValues: { decision: 'approve' },
          submission: ownerSubmission(2, { userId: 'other' }),
        },
      ],
      [
        'wrong generation',
        { savedValues: { decision: 'approve' }, submission: ownerSubmission(2, { generation: 1 }) },
      ],
      [
        'decision mismatch',
        {
          savedValues: { decision: 'approve' },
          submission: ownerSubmission(2, { decision: 'reject' }),
        },
      ],
    ] as [string, GateSeed][])('stays parked with invalid human evidence: %s', async (_n, opts) => {
      const run = seedGate(2, 'job answer', { ...opts, status: 'waiting_form' });
      await expectParked(run, 'decision');
    });

    it.each(['pending', 'running', 'waiting_form'])(
      'an owner answer on a %s row applies once and a duplicate advance does nothing',
      async (status) => {
        const run = seedGate(2, 'preAnswers', {
          status,
          savedValues: { decision: 'approve' },
          submission: ownerSubmission(2),
        });
        expect((await run.advance()).status).toBe('done');
        expect(run.apply).toHaveBeenCalledOnce();
        expect((await run.advance()).status).toBe('done');
        expect(run.apply).toHaveBeenCalledOnce();
      },
    );
  });
});

describe('approved apply pre-form continuation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('HAIVE_TEST_BYPASS_LLM', '0');
    vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
    vi.spyOn(configService, 'get').mockResolvedValue(null);
    vi.spyOn(dispatcher, 'resolveTaskDispatch').mockResolvedValue({
      mode: 'cli',
      providerId: 'provider',
      invocation: { kind: 'cli', spec: {} },
    } as unknown as Awaited<ReturnType<typeof dispatcher.resolveTaskDispatch>>);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  function fixture(rerunPreForm = true) {
    const state = freshState();
    Object.assign(state.taskStepRow, {
      status: 'waiting_form',
      round: 0,
      rerunGeneration: 3,
      detectOutput: { revision: 'old' },
      formSchema: ZERO_FIELD_FORM,
      formValues: {},
    });
    state.taskRow = {
      id: 'task-1',
      userId: 'user-1',
      currentStepId: 'cfg-step',
      currentRound: 0,
      status: 'waiting_user',
      orchestrationEpoch: 7,
      autoContinue: true,
      summaryLlmEnabled: false,
    };
    state.invocation = {
      id: 'old-run',
      taskStepId: 'ts-1',
      endedAt: new Date(),
      exitCode: 0,
      rawOutput: 'old-output',
      parsedOutput: null,
      errorMessage: null,
      consumedAt: null,
    };
    state.invocations = [state.invocation];
    let applied = false;
    const def = makeStep({ form: () => ({ ...ZERO_FIELD_FORM, fields: [] }) });
    def.detect = vi.fn(async () => ({ revision: applied ? 'new' : 'old' }));
    def.prepareForm = vi.fn(async () => {});
    def.llm = {
      preForm: true,
      requiredCapabilities: [],
      buildPrompt: () => 'review refreshed work',
      prepare: vi.fn(async ({ formValues }) => {
        expect(formValues).toEqual({});
      }),
    };
    def.apply = vi.fn(async (_ctx, args) => {
      if (!applied) {
        expect(args.llmInvocationId).toBe('old-run');
        expect(args.llmOutput).toBe('old-output');
        applied = true;
        // Cast keeps the new behavior test runnable on the parent SDK.
        throw new ReopenStepFormError('Continue approved work', {
          notice: true,
          rerunPreForm,
        } as never);
      }
      expect(args.formValues).toEqual({});
      expect(args.llmOutput).not.toBe('old-output');
      return { complete: true };
    });
    const enqueue = vi.fn(async () => {});
    const providers: NonNullable<Parameters<typeof advanceStep>[0]['providers']> = [];
    const advance = (values?: Record<string, unknown>) =>
      run(state, def, values, {
        providers,
        deps: { enqueueCliInvocation: enqueue },
        epoch: 7,
      });
    return { state, def, enqueue, advance, providers };
  }

  it.each([
    { draft: '', repaired: true },
    { draft: 'fix: keep my draft', repaired: true },
    { draft: 'fix: keep my draft', repaired: false },
  ])(
    'parks Gate 3 with the draft or a generated message after refusal %j',
    async ({ draft, repaired }) => {
      const h = fixture();
      vi.spyOn(verificationStamps, 'recordGate3Tree').mockResolvedValue(undefined);
      const stepId = gate3CommitStep.metadata.id;
      const refreshed = {
        hasGit: true,
        workspacePath: '/tmp',
        dirtyFiles: 1,
        diffSummary: 'a.txt | 1 +',
        diffArtifactPath: null,
        changedFileCount: 1,
        diffArtifactTruncated: false,
      };
      const refused = { ...refreshed, commitPreviewError: 'Hidden index entry' };
      Object.assign(h.def, gate3CommitStep, {
        detect: vi.fn(async () => (repaired ? refreshed : refused)),
      });
      Object.assign(h.state.taskRow!, { currentStepId: stepId });
      Object.assign(h.state.taskStepRow, {
        stepId,
        detectOutput: refused,
        formSchema: gate3CommitStep.form!({} as StepContext, refused),
        formValues: null,
      });
      h.state.invocation = undefined;
      h.state.invocations = [];
      let result = await h.advance({ commit: false, commitMessage: draft });
      if (repaired) {
        expect(result.status).toBe('waiting_cli');
        expect(h.enqueue).toHaveBeenCalledOnce();
        Object.assign(h.state.invocation!, {
          endedAt: new Date(),
          exitCode: 0,
          rawOutput: JSON.stringify({ commitMessage: 'fix: restore a' }),
        });
        result = await h.advance();
      } else expect(h.enqueue).not.toHaveBeenCalled();
      expect(result.status).toBe('waiting_form');
      if (result.status !== 'waiting_form') throw new Error('expected fresh form');
      expect(result.row.formValues).toBeNull();
      expect(result.formSchema.fields).toContainEqual(
        expect.objectContaining({ id: 'commit', default: repaired }),
      );
      expect(result.formSchema.fields).toContainEqual(
        expect.objectContaining({ id: 'commitMessage', default: draft || 'fix: restore a' }),
      );
    },
  );

  function decisionFixture() {
    const h = fixture();
    (h.def.llm as unknown as Record<string, unknown>).allowPreFormDecisionFallback = true;
    h.def.llm!.completePreForm = vi.fn(async ({ llmOutput }) => ({
      llmOutput,
      continueRequested: llmOutput != null,
    }));
    h.def.form = vi.fn(() => ({ title: 'Fresh decision', fields: [] }));
    h.def.apply = vi.fn(async () => ({ complete: true }));
    return h;
  }

  function holdDecision(
    h: ReturnType<typeof decisionFixture>,
    decisionForm = true,
    notice = 'Current notice',
  ) {
    Object.assign(h.state.taskStepRow, {
      status: 'waiting_cli',
      pauseFormOnRetry: true,
      formSchema: null,
      formValues: null,
    });
    h.state.invocation = undefined;
    h.state.invocations = [];
    h.state.continuationEvent = {
      id: 'checkpoint',
      taskId: 'task-1',
      taskStepId: 'ts-1',
      eventType: 'step.pre_form_continuation',
      payload: { version: 1, rerunGeneration: 3, decisionForm, notice },
    };
  }

  it('decision fallback held marker fails loudly when the opt-in was removed', async () => {
    const h = decisionFixture();
    holdDecision(h);
    delete h.def.llm!.allowPreFormDecisionFallback;
    const result = await h.advance();
    expect(result.status).toBe('failed');
    expect(result.status === 'failed' && result.error).toContain(
      'Held decision form requires llm.allowPreFormDecisionFallback',
    );
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.def.llm!.prepare).not.toHaveBeenCalled();
  });

  it.each(['output and id', 'id only'] as const)(
    'decision fallback never discards a completed unconsumed follow-up: %s',
    async (shape) => {
      const h = decisionFixture();
      h.def.llm!.optional = shape === 'id only';
      const completed = {
        ...h.state.invocation!,
        id: 'completed-followup',
        rawOutput: shape === 'id only' ? null : 'keep this output',
        // An optional failed follow-up returns null output with its persisted id.
        exitCode: shape === 'id only' ? 1 : 0,
        consumedAt: null,
      };
      h.state.beforeWrite = (table, patch) => {
        if (table === 'task_steps' && patch.pauseFormOnRetry === true) {
          h.state.invocation = completed;
          h.state.invocations!.push(completed);
        }
      };
      const result = await h.advance();
      expect(result.status).toBe('failed');
      expect(result.status === 'failed' && result.error).toContain(
        'Pre-form continuation did not dispatch a fresh invocation',
      );
      expect(completed.consumedAt).toBeNull();
      expect(h.def.llm!.completePreForm).toHaveBeenCalledOnce();
      expect(h.enqueue).not.toHaveBeenCalled();
    },
  );

  it.each([
    'optional missing deps',
    'optional unavailable',
    'optional prompt budget',
    'bypass',
  ] as const)('decision fallback keeps the invariant on a null/null %s follow-up', async (kind) => {
    const h = decisionFixture();
    if (kind === 'bypass') {
      // Bypass begins on the follow-up, after the first completion requested it.
      const complete = h.def.llm!.completePreForm!;
      h.def.llm!.completePreForm = vi.fn(async (args) => {
        const result = await complete(args);
        vi.stubEnv('HAIVE_TEST_BYPASS_LLM', '1');
        return result;
      });
    } else {
      h.def.llm!.optional = true;
      const dispatch = vi.mocked(dispatcher.resolveTaskDispatch);
      if (kind === 'optional prompt budget') {
        const { PromptBudgetExceededError } = await import('@haive/shared/step');
        dispatch.mockRejectedValue(new PromptBudgetExceededError('budget exhausted'));
      } else {
        dispatch.mockResolvedValue({ mode: 'skip', reason: 'no provider' } as never);
      }
    }
    const result =
      kind === 'optional missing deps'
        ? await run(h.state, h.def, undefined, { epoch: 7 })
        : await h.advance();
    expect(result.status).toBe('failed');
    expect(result.status === 'failed' && result.error).toContain(
      'Pre-form continuation did not dispatch a fresh invocation',
    );
    expect(h.def.llm!.completePreForm).toHaveBeenCalledOnce();
    expect(h.state.invocations).toHaveLength(1);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'decision fallback carries a notice only from a held current checkpoint: held=%s',
    async (held) => {
      const h = decisionFixture();
      holdDecision(h, false);
      if (!held) Object.assign(h.state.taskStepRow, { status: 'running', pauseFormOnRetry: false });
      h.def.llm!.prepareWorkspace = async () => {
        const { StepPrepareFormError } = await import('@haive/shared/step');
        throw new StepPrepareFormError();
      };
      const result = await h.advance();
      expect(result.status).toBe('waiting_form');
      expect(h.state.continuationEvent!.payload.notice).toBe(held ? 'Current notice' : undefined);
      expect(JSON.stringify(result.status === 'waiting_form' ? result.formSchema : {})).toContain(
        held ? 'Current notice' : 'Fresh decision',
      );
      if (!held)
        expect(
          JSON.stringify(result.status === 'waiting_form' ? result.formSchema : {}),
        ).not.toContain('Current notice');
    },
  );

  it('decision fallback prepare false carries the notice through its follow-up checkpoint', async () => {
    const h = decisionFixture();
    const completed = h.state.invocation;
    holdDecision(h, false);
    h.state.invocation = completed;
    h.state.invocations = [completed!];
    h.def.llm!.prepare = async () => false;
    const result = await h.advance();
    expect(result.status).toBe('waiting_form');
    expect(h.state.continuationEvent!.payload).toMatchObject({
      decisionForm: true,
      notice: 'Current notice',
    });
    expect(result.status === 'waiting_form' && result.formSchema.fields).toContainEqual(
      expect.objectContaining({ id: 'reopenedFormNotice', body: 'Current notice' }),
    );
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('decision fallback does not inherit a notice from an older generation', async () => {
    const h = decisionFixture();
    holdDecision(h, false);
    h.state.continuationEvent!.payload.rerunGeneration = 2;
    h.def.llm!.prepareWorkspace = async () => {
      const { StepPrepareFormError } = await import('@haive/shared/step');
      throw new StepPrepareFormError();
    };
    expect((await h.advance()).status).toBe('waiting_form');
    expect(h.state.continuationEvent!.payload).not.toHaveProperty('notice');
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('decision fallback apply retry clears earlier answers and accepts the fresh decision once', async () => {
    const h = decisionFixture();
    h.def.llm!.retry = { maxAttempts: 3 };
    h.def.llm!.prepare = vi.fn(async () => {});
    h.def.llm!.completePreForm = vi.fn(async ({ llmOutput }) => ({
      llmOutput,
      continueRequested: false,
    }));
    h.def.llm!.prepareWorkspace = vi.fn(async () => {
      const { StepPrepareFormError } = await import('@haive/shared/step');
      throw new StepPrepareFormError();
    });
    h.def.form = () => ({
      title: 'Owner decision',
      fields: [{ id: 'approve', type: 'checkbox', label: 'Approve' }],
    });
    h.state.taskStepRow.formValues = { approve: false };
    h.def.apply = vi
      .fn()
      .mockRejectedValueOnce(new Error('retryable output'))
      .mockImplementation(async (_ctx, args) => {
        expect(args.formValues).toEqual({ approve: true });
        return { complete: true };
      });
    expect((await h.advance()).status).toBe('waiting_form');
    expect(h.state.taskStepRow.errorMessage).toBeNull();
    // The checkpoint deliberately discards the answer to the earlier schema.
    expect(h.state.taskStepRow.formValues).toBeNull();
    expect(h.state.invocations).toHaveLength(2);
    expect(h.def.llm!.prepare).toHaveBeenCalledOnce();
    expect(h.def.llm!.prepareWorkspace).toHaveBeenCalledOnce();
    h.def.llm!.prepare = vi.fn(async () => false as const);
    h.state.taskStepRow.formValues = { approve: true };
    expect((await h.advance()).status).toBe('done');
    expect(h.def.apply).toHaveBeenCalledTimes(2);
    expect(h.state.taskStepRow.formValues).toEqual({ approve: true });
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('decision fallback releases its reservation when the cleanup transaction has a DB error', async () => {
    const h = decisionFixture();
    holdDecision(h, false);
    h.def.llm!.prepareWorkspace = async () => {
      const { StepPrepareFormError } = await import('@haive/shared/step');
      throw new StepPrepareFormError();
    };
    h.state.beforeWrite = (table, patch) => {
      if (table === 'cli_invocations' && patch.endedAt && patch.consumedAt)
        throw new Error('cleanup DB unavailable');
    };
    expect((await h.advance()).status).toBe('failed');
    expect(h.state.invocation!.supersededAt).toBeInstanceOf(Date);
    expect(h.state.invocation!.consumedAt).toBeUndefined();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it.each(['startedAt', 'endedAt', 'supersededAt', 'consumedAt'] as const)(
    'decision fallback DB-error release respects the %s predicate',
    async (field) => {
      const h = decisionFixture();
      holdDecision(h, false);
      h.def.llm!.prepareWorkspace = async ({ ctx }) => {
        const original = ctx.db.transaction.bind(ctx.db);
        ctx.db.transaction = (async (fn) => {
          try {
            return await original(fn);
          } catch (err) {
            // A peer moves R1 after rollback, before the non-fence release catch.
            h.state.invocation![field] = new Date('2026-01-01T00:00:00.000Z');
            throw err;
          }
        }) as typeof ctx.db.transaction;
        const { StepPrepareFormError } = await import('@haive/shared/step');
        throw new StepPrepareFormError();
      };
      h.state.beforeWrite = (table, patch) => {
        if (table === 'cli_invocations' && patch.endedAt && patch.consumedAt)
          throw new Error('cleanup DB unavailable');
      };
      expect((await h.advance()).status).toBe('failed');
      expect(h.state.invocation![field]).toBeInstanceOf(Date);
      if (field !== 'supersededAt') expect(h.state.invocation!.supersededAt).toBeUndefined();
      else expect(h.state.invocation!.supersededAt).toEqual(new Date('2026-01-01T00:00:00.000Z'));
      expect(h.enqueue).not.toHaveBeenCalled();
    },
  );

  it.each(['truncation', 'capability'] as const)(
    'decision fallback from a %s retry reaches the form',
    async (failure) => {
      const h = decisionFixture();
      const { OUTPUT_TRUNCATION_HEADLINE, MODEL_CAPABILITY_HEADLINES } =
        await import('../src/queues/cli-exec/failure-class.js');
      h.providers.push({
        id: 'provider',
        modelLimits: { model: '', vision: false, learnedAt: new Date().toISOString() },
      } as (typeof h.providers)[number]);
      Object.assign(h.state.invocation!, {
        cliProviderId: 'provider',
        createdAt: new Date(),
        exitCode: 1,
        errorMessage:
          failure === 'truncation'
            ? OUTPUT_TRUNCATION_HEADLINE
            : MODEL_CAPABILITY_HEADLINES.no_image_support,
      });
      h.def.llm!.prepareWorkspace = async () => {
        const { StepPrepareFormError } = await import('@haive/shared/step');
        throw new StepPrepareFormError();
      };
      const result = await h.advance();
      expect(result.status, result.status === 'failed' ? result.error : '').toBe('waiting_form');
      expect(h.def.llm!.completePreForm).toHaveBeenLastCalledWith(
        expect.objectContaining({ llmOutput: null, llmInvocationId: null }),
      );
      expect(h.enqueue).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'decision fallback opt-in=%s: follow-up prepare false clears old output and id',
    async (enabled) => {
      const h = decisionFixture();
      (h.def.llm as unknown as Record<string, unknown>).allowPreFormDecisionFallback =
        enabled || undefined;
      h.def.detect = vi.fn(async () => ({ admission: 'blocked' }));
      h.def.llm!.prepare = vi.fn(async ({ detected }) => {
        Object.assign(detected as object, { admission: 'blocked' });
        return false as const;
      });
      const result = await h.advance({ stale: true });
      expect(result.status).toBe(enabled ? 'waiting_form' : 'failed');
      expect(h.enqueue).not.toHaveBeenCalled();
      expect(h.def.apply).not.toHaveBeenCalled();
      if (enabled) {
        expect(h.def.llm!.completePreForm).toHaveBeenLastCalledWith(
          expect.objectContaining({
            llmOutput: null,
            llmInvocationId: null,
            detected: expect.objectContaining({ admission: 'blocked' }),
          }),
        );
        expect(h.def.form).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({ admission: 'blocked' }),
          null,
        );
        expect(h.state.taskStepRow.formValues).toBeNull();
        expect(h.state.invocations).toHaveLength(1);
        expect(h.state.invocations![0]!.consumedAt).toBeInstanceOf(Date);
      }
    },
  );

  it.each(['initial', 'follow-up'] as const)(
    'decision fallback post-insert %s refuses enqueue and parks a real fresh form',
    async (entry) => {
      const h = decisionFixture();
      if (entry === 'initial') {
        Object.assign(h.state.taskStepRow, {
          status: 'running',
          detectOutput: null,
          formSchema: null,
          formValues: null,
        });
        h.state.invocation = undefined;
        h.state.invocations = [];
      }
      h.def.llm!.prepareWorkspace = vi.fn(async () => {
        const sdk = await import('@haive/shared/step');
        throw new (
          sdk as unknown as { StepPrepareFormError: new () => Error }
        ).StepPrepareFormError();
      });
      const result = await h.advance({ stale: true });
      expect(result.status).toBe('waiting_form');
      expect(h.enqueue).not.toHaveBeenCalled();
      expect(h.def.llm!.prepareWorkspace).toHaveBeenCalledOnce();
      expect(h.state.invocation).toMatchObject({
        endedAt: expect.any(Date),
        supersededAt: expect.any(Date),
        consumedAt: expect.any(Date),
      });
      expect(h.def.llm!.completePreForm).toHaveBeenLastCalledWith(
        expect.objectContaining({ llmOutput: null, llmInvocationId: null }),
      );
      expect(h.state.taskStepRow).toMatchObject({ formValues: null, pauseFormOnRetry: false });
      expect(h.def.apply).not.toHaveBeenCalled();
    },
  );

  it.each(['no form', 'continued again'] as const)(
    'decision fallback refuses %s rather than finalizing or redispatching',
    async (bad) => {
      const h = decisionFixture();
      h.def.llm!.prepare = async () => false;
      if (bad === 'no form') h.def.form = () => null;
      else h.def.llm!.completePreForm = async () => ({ llmOutput: null, continueRequested: true });
      const result = await h.advance();
      expect(result.status).toBe('failed');
      expect(result.status === 'failed' && result.error).toMatch(/decision.*form/i);
      expect(h.def.apply).not.toHaveBeenCalled();
      expect(h.enqueue).not.toHaveBeenCalled();
    },
  );

  it.each([
    'detect',
    'form',
    'completePreForm',
    'preForm',
    'loop',
    'agentMining',
    'dagExecute',
    'mergeResolve',
    'needsRuntime',
  ])('decision fallback rejects unsupported %s before any mutation', async (bad) => {
    const h = decisionFixture();
    if (bad === 'completePreForm') delete h.def.llm!.completePreForm;
    else if (bad === 'preForm') h.def.llm!.preForm = false;
    else
      (h.def as unknown as Record<string, unknown>)[bad] = ['detect', 'form'].includes(bad)
        ? undefined
        : {};
    await expect(h.advance()).rejects.toThrow(/allowPreFormDecisionFallback/);
    expect(h.state.updates).toHaveLength(0);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('decision fallback pauses after cleanup and Resume constructs the form without a new prepare', async () => {
    const h = decisionFixture();
    h.def.llm!.prepareWorkspace = vi.fn(async () => {
      h.state.taskRow!.pausedAt = new Date();
      const sdk = await import('@haive/shared/step');
      throw new (
        sdk as unknown as { StepPrepareFormError: new () => Error }
      ).StepPrepareFormError();
    });
    expect((await h.advance()).status).toBe('deferred');
    expect(h.state.taskStepRow).toMatchObject({
      status: 'waiting_cli',
      pauseFormOnRetry: true,
      formSchema: null,
      formValues: null,
    });
    expect(h.state.invocation!.consumedAt).toBeInstanceOf(Date);
    h.state.taskRow!.pausedAt = null;
    expect((await h.advance({ stale: true })).status).toBe('waiting_form');
    expect(h.def.llm!.prepareWorkspace).toHaveBeenCalledOnce();
    expect(h.def.llm!.prepare).toHaveBeenCalledOnce();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it.each(['prepare', 'workspace without opt-in', 'enqueue'] as const)(
    'decision fallback signal in %s retains ordinary failure handling',
    async (hook) => {
      const h = decisionFixture();
      const sdk = await import('@haive/shared/step');
      const refuse = async () => {
        throw new sdk.StepPrepareFormError();
      };
      if (hook === 'prepare') h.def.llm!.prepare = refuse;
      else if (hook === 'workspace without opt-in') {
        delete h.def.llm!.allowPreFormDecisionFallback;
        h.def.llm!.prepareWorkspace = refuse;
      } else h.enqueue.mockImplementation(refuse);
      const result = await h.advance();
      expect(result.status).toBe('failed');
      expect(h.state.continuationEvent?.payload ?? {}).not.toHaveProperty('decisionForm');
      if (hook === 'enqueue') {
        expect(h.enqueue).toHaveBeenCalledOnce();
        expect(h.state.invocation!.endedAt).toBeNull();
        expect(h.state.invocation!.supersededAt).toBeInstanceOf(Date);
        expect(h.state.invocation!.consumedAt).toBeUndefined();
      } else expect(h.enqueue).not.toHaveBeenCalled();
    },
  );

  it('decision fallback during a pre-form reroll refreshes null inputs instead of another dispatch', async () => {
    const h = decisionFixture();
    h.def.llm!.retry = { maxAttempts: 2 };
    h.def.llm!.shouldRetryPreForm = () => true;
    h.def.llm!.prepareWorkspace = async () => {
      const sdk = await import('@haive/shared/step');
      throw new sdk.StepPrepareFormError();
    };
    expect((await h.advance()).status).toBe('waiting_form');
    expect(h.def.llm!.completePreForm).toHaveBeenLastCalledWith(
      expect.objectContaining({ llmOutput: null, llmInvocationId: null }),
    );
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('decision fallback prepare false honors a pause and rehydrates on Resume without repeating prepare', async () => {
    const h = decisionFixture();
    h.def.llm!.prepare = vi.fn(async () => {
      h.state.taskRow!.pausedAt = new Date();
      return false as const;
    });
    expect((await h.advance()).status).toBe('deferred');
    h.state.taskRow!.pausedAt = null;
    expect((await h.advance({ stale: true })).status).toBe('waiting_form');
    expect(h.def.llm!.prepare).toHaveBeenCalledOnce();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('default notice-only reopen refreshes a form without another dispatch', async () => {
    const h = fixture(false);
    expect((await h.advance({})).status).toBe('waiting_form');
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.def.llm!.prepare).not.toHaveBeenCalled();
    expect(h.state.invocation!.consumedAt).toBeNull();
  });

  it('checkpoints waiting_user as running and re-enters detect then the normal reservation path', async () => {
    const h = fixture();
    h.enqueue.mockImplementation(async () => {
      expect(h.state.taskRow).toMatchObject({ status: 'running', orchestrationEpoch: 7 });
      expect(h.state.taskStepRow).toMatchObject({
        pauseFormOnRetry: true,
        formValues: null,
        rerunGeneration: 3,
      });
    });
    expect((await h.advance({ stale: true })).status).toBe('waiting_cli');
    expect(h.enqueue).toHaveBeenCalledOnce();
    expect(h.def.detect).toHaveBeenCalledOnce();
    expect(h.def.llm!.prepare).toHaveBeenCalledOnce();
    expect(h.state.invocations![0]!.consumedAt).toBeInstanceOf(Date);
    expect(h.state.taskStepRow.detectOutput).toEqual({ revision: 'new' });
    expect((await h.advance({ stale: true })).status).toBe('waiting_cli');
    expect(h.enqueue).toHaveBeenCalledOnce();
    Object.assign(h.state.invocation!, {
      endedAt: new Date(),
      exitCode: 0,
      rawOutput: 'new-output',
    });
    expect((await h.advance({ stale: true })).status).toBe('waiting_form');
    expect(h.def.apply).toHaveBeenCalledOnce();
    expect(h.state.taskStepRow).toMatchObject({ formValues: null, pauseFormOnRetry: false });
  });

  it('shows the continuation notice after dispatch, follow-up and completion', async () => {
    const h = fixture();
    expect((await h.advance({})).status).toBe('waiting_cli');
    Object.assign(h.state.invocation!, { endedAt: new Date(), exitCode: 0, rawOutput: 'first' });
    h.def.llm!.completePreForm = vi.fn(async () => ({
      llmOutput: 'first',
      continueRequested: true,
    }));
    expect((await h.advance()).status).toBe('waiting_cli');
    Object.assign(h.state.invocation!, { endedAt: new Date(), exitCode: 0, rawOutput: 'last' });
    h.def.llm!.completePreForm = vi.fn(async () => ({
      llmOutput: 'last',
      continueRequested: false,
    }));
    const result = await h.advance();
    expect(result.status).toBe('waiting_form');
    if (result.status !== 'waiting_form') throw new Error('expected fresh form');
    expect(result.formSchema.fields).toContainEqual({
      type: 'note',
      id: 'reopenedFormNotice',
      label: 'Review before continuing',
      body: 'Continue approved work',
      variant: 'warning',
    });
  });

  it.each(['newer checkpoint', 'Retry'] as const)(
    'does not resurrect a notice after a %s',
    async (cut) => {
      const h = fixture();
      await h.advance({});
      // Supply the persisted payload on the parent too, so this control tests reading, not writing.
      h.state.continuationEvent!.payload.notice = 'Old notice';
      Object.assign(h.state.invocation!, { endedAt: new Date(), exitCode: 0, rawOutput: 'fresh' });
      if (cut === 'newer checkpoint') {
        h.state.taskRow!.pausedAt = new Date();
        h.def.apply = vi.fn(async () => {
          throw new ReopenStepFormError('internal', { rerunPreForm: true });
        });
        // Finish the first held pass, answer its form, and start a later checkpoint without notice.
        expect((await h.advance()).status).toBe('waiting_form');
        expect((await h.advance({})).status).toBe('deferred');
        expect(h.state.continuationEvent!.payload).not.toHaveProperty('notice');
        h.state.taskRow!.pausedAt = null;
        h.def.llm!.prepare = vi.fn(async () => false as const);
      } else {
        Object.assign(h.state.taskStepRow, {
          status: 'waiting_cli',
          rerunGeneration: 4,
          detectOutput: null,
        });
      }
      const result = await h.advance();
      expect(result.status).toBe('waiting_form');
      if (result.status !== 'waiting_form') throw new Error('expected fresh form');
      expect(result.formSchema.fields.some((f) => f.id === 'reopenedFormNotice')).toBe(false);
    },
  );

  it('bounds persisted continuation notice text', async () => {
    const h = fixture();
    h.def.apply = vi.fn(async () => {
      throw new ReopenStepFormError('x'.repeat(2001), { rerunPreForm: true, notice: true });
    });
    expect((await h.advance({})).status).toBe('waiting_cli');
    expect(h.state.continuationEvent!.payload.notice).toBe('x'.repeat(2000));
  });

  it('the new park rejects the old job timestamp after the durable hold has cleared', async () => {
    const h = fixture();
    const oldTimestamp = Date.now();
    await h.advance({ stale: true });
    await vi.advanceTimersByTimeAsync(1);
    Object.assign(h.state.invocation!, {
      endedAt: new Date(),
      exitCode: 0,
      rawOutput: 'new-output',
    });
    const parked = await h.advance({ stale: true });
    expect(parked.status).toBe('waiting_form');
    expect(h.state.taskStepRow.pauseFormOnRetry).toBe(false);
    expect(staleSubmitAction(parked.row, true, oldTimestamp, 'waiting_user')).toBe('drop');
    expect(staleSubmitAction(parked.row, true, oldTimestamp, 'running')).toBe('repark');
    expect(h.def.apply).toHaveBeenCalledOnce();
  });

  it.each(['schema', 'resolved-guard'] as const)(
    'the %s answer guard refuses before approved publication or fresh dispatch',
    async (guard) => {
      const h = fixture();
      const values = { approve: 'invalid' };
      h.state.taskStepRow.formSchema = {
        title: 'Approve',
        fields: [{ type: 'checkbox', id: 'approve', label: 'Approve', required: true }],
      };
      h.state.taskStepRow.formValues = null;
      const result = await advanceStep({
        db: makeMockDb(h.state),
        taskId: 'task-1',
        userId: 'user-1',
        repoPath: '/tmp',
        workspacePath: '/tmp',
        stepDef: h.def,
        cliProviderId: null,
        formValues: guard === 'schema' ? values : { approve: true },
        epoch: 7,
        providers: [],
        deps: { enqueueCliInvocation: h.enqueue },
        ...(guard === 'resolved-guard'
          ? {
              validateResolvedForm() {
                throw new Error('recorded approval missing');
              },
            }
          : {}),
      });
      expect(result.status).toBe('failed');
      expect(h.def.apply).not.toHaveBeenCalled();
      expect(h.enqueue).not.toHaveBeenCalled();
      expect(h.state.invocation!.consumedAt).toBeNull();
    },
  );

  it('module disable after reservation releases this pass without enqueue', async () => {
    const h = fixture();
    h.def.llm!.prepareWorkspace = async () => {
      vi.spyOn(activation, 'moduleDeactivationMessage').mockResolvedValue(
        'Module fixture is deactivated',
      );
    };
    const result = await h.advance({});
    expect(result.status).toBe('failed');
    expect(h.state.invocation!.supersededAt).toBeInstanceOf(Date);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('module disable after approved publication refuses the fresh dispatch', async () => {
    const h = fixture();
    const apply = h.def.apply;
    h.def.apply = async (ctx, args) => {
      vi.spyOn(activation, 'moduleDeactivationMessage').mockResolvedValue(
        'Module fixture is deactivated',
      );
      return apply(ctx, args);
    };
    const result = await h.advance({});
    expect(result.status).toBe('failed');
    expect(result.status === 'failed' && result.error).toContain('deactivated');
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it.each([true, false])('prepare false continues normally with a form=%s', async (form) => {
    const h = fixture();
    h.def.llm!.prepare = async () => false;
    h.def.form = () => (form ? ZERO_FIELD_FORM : null);
    expect((await h.advance({})).status).toBe(form ? 'waiting_form' : 'done');
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.def.apply).toHaveBeenCalledTimes(form ? 1 : 2);
  });

  it('null-form completion clears the continuation hold only in the done write after apply', async () => {
    const h = fixture();
    h.def.llm!.prepare = async () => false;
    h.def.form = () => null;
    const apply = h.def.apply;
    let applies = 0;
    h.def.apply = vi.fn(async (ctx, args) => {
      if (++applies === 2) {
        expect(h.state.taskStepRow.status).not.toBe('done');
        expect(h.state.taskStepRow.pauseFormOnRetry).toBe(true);
      }
      return apply(ctx, args);
    });
    h.state.beforeWrite = (table, patch) => {
      if (table === 'task_steps' && patch.pauseFormOnRetry === false)
        expect(patch.status).toBe('done');
    };
    expect((await h.advance({ stale: true })).status).toBe('done');
    expect(h.state.taskStepRow.pauseFormOnRetry).toBe(false);
    expect(h.def.apply).toHaveBeenCalledTimes(2);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('bounds synchronous re-entry and parks a repeated request on the decision form', async () => {
    const h = fixture();
    h.def.llm!.prepare = async () => false;
    h.def.form = () => null;
    h.def.apply = vi.fn(async () => {
      throw new ReopenStepFormError('boundary', { rerunPreForm: true } as never);
    });
    expect((await h.advance({})).status).toBe('waiting_form');
    expect(h.def.apply).toHaveBeenCalledTimes(2);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('dispatches an optional call after a rerunPreForm boundary confirm', async () => {
    const h = fixture();
    h.def.llm!.optional = true;
    h.def.llm!.prepare = async () => false;
    h.def.form = () => null;
    h.def.apply = vi.fn(async () => {
      throw new ReopenStepFormError('boundary', { rerunPreForm: true });
    });
    expect(await h.advance({})).toMatchObject({
      status: 'waiting_form',
      formSchema: { fields: [], submitLabel: 'Continue' },
    });
    h.def.llm!.prepare = async () => undefined;
    h.state.taskStepRow.formValues = {};
    expect((await h.advance({})).status).toBe('waiting_cli');
    expect(h.enqueue).toHaveBeenCalledOnce();
    expect(h.def.apply).toHaveBeenCalledTimes(2);
  });

  it.each([
    'detect',
    'form',
    'preForm',
    'newAttempt',
    'loop',
    'agentMining',
    'dagExecute',
    'mergeResolve',
    'needsRuntime',
  ])('refuses incompatible %s before continuation writes or dispatch', async (bad) => {
    const h = fixture();
    if (bad === 'preForm') h.def.llm!.preForm = false;
    else if (bad === 'newAttempt')
      h.def.apply = async () => {
        throw new ReopenStepFormError('invalid', { rerunPreForm: true, newAttempt: true } as never);
      };
    else
      (h.def as unknown as Record<string, unknown>)[bad] = ['detect', 'form'].includes(bad)
        ? undefined
        : bad === 'needsRuntime'
          ? 'app'
          : {};
    // Remove fan-out execution itself: request the invalid config from apply after the earlier phases.
    if (['loop', 'agentMining', 'dagExecute', 'mergeResolve'].includes(bad)) {
      delete (h.def as unknown as Record<string, unknown>)[bad];
      const apply = h.def.apply;
      h.def.apply = async (ctx, args) => {
        (h.def as unknown as Record<string, unknown>)[bad] = {};
        return apply(ctx, args);
      };
    }
    const result = await h.advance({});
    expect(result.status).toBe('failed');
    expect(result.status === 'failed' && result.error).toMatch(/rerunPreForm/);
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.state.invocation!.consumedAt).toBeNull();
    expect(h.state.updates.some(({ patch }) => patch.pauseFormOnRetry === true)).toBe(false);
  });

  it.each(['task', 'global', 'unreadable'] as const)(
    'pause %s defers before prepare, and Resume dispatches once',
    async (scope) => {
      const h = fixture();
      if (scope === 'task') h.state.taskRow!.pausedAt = new Date();
      else if (scope === 'global') vi.mocked(configService.getBoolean).mockResolvedValue(true);
      else {
        const { ConfigUnavailableError } = await import('@haive/shared');
        vi.mocked(configService.getBoolean).mockRejectedValue(new ConfigUnavailableError('pause'));
      }
      expect((await h.advance({})).status).toBe('deferred');
      expect(h.def.llm!.prepare).not.toHaveBeenCalled();
      expect(h.state.taskStepRow).toMatchObject({
        status: 'waiting_cli',
        pauseFormOnRetry: true,
        formValues: null,
      });
      h.state.taskRow!.pausedAt = null;
      vi.mocked(configService.getBoolean).mockResolvedValue(false);
      expect((await h.advance({ stale: true })).status).toBe('waiting_cli');
      expect(h.enqueue).toHaveBeenCalledOnce();
    },
  );

  it('accepts a completed held pass while paused but defers its completePreForm follow-up', async () => {
    const h = fixture();
    await h.advance({});
    Object.assign(h.state.invocation!, { endedAt: new Date(), exitCode: 0, rawOutput: 'accepted' });
    const accept = vi.fn(async () => ({ llmOutput: 'accepted', continueRequested: true }));
    h.def.llm!.completePreForm = accept;
    h.state.taskRow!.pausedAt = new Date();
    expect((await h.advance({ stale: true })).status).toBe('deferred');
    expect(accept).toHaveBeenCalledOnce();
    expect(h.enqueue).toHaveBeenCalledOnce();
    expect(h.state.invocation!.consumedAt).toBeInstanceOf(Date);
  });

  it('Resume between prepare signal and host recheck retries preparation once and dispatches', async () => {
    const h = fixture();
    h.def.llm!.prepare = vi
      .fn()
      .mockRejectedValueOnce(new (await import('@haive/shared/step')).StepPrepareDeferredError())
      .mockResolvedValue(undefined);
    expect((await h.advance({})).status).toBe('waiting_cli');
    expect(h.def.llm!.prepare).toHaveBeenCalledTimes(2);
    expect(h.enqueue).toHaveBeenCalledOnce();
  });

  it('a repeated prepare signal with no pause fails loudly after one retry', async () => {
    const h = fixture();
    h.def.llm!.prepare = vi.fn(async () => {
      throw new (await import('@haive/shared/step')).StepPrepareDeferredError();
    });
    const result = await h.advance({});
    expect(result.status).toBe('failed');
    expect(result.status === 'failed' && result.error).toMatch(/StepPrepareDeferredError.*pause/);
    expect(h.def.llm!.prepare).toHaveBeenCalledTimes(2);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('Resume between workspace signal and recheck releases the reservation and defers briefly', async () => {
    const h = fixture();
    h.def.llm!.prepareWorkspace = vi
      .fn()
      .mockRejectedValueOnce(new (await import('@haive/shared/step')).StepPrepareDeferredError())
      .mockResolvedValue(undefined);
    expect(await h.advance({})).toMatchObject({ status: 'deferred', delayMs: 1_000 });
    expect(h.state.invocation!.supersededAt).toBeInstanceOf(Date);
    expect(h.state.taskStepRow.pauseFormOnRetry).toBe(true);
    expect(h.enqueue).not.toHaveBeenCalled();
    expect((await h.advance({ stale: true })).status).toBe('waiting_cli');
    expect(h.enqueue).toHaveBeenCalledOnce();
  });

  it('workspace races in two later checkpoints of one generation each defer', async () => {
    const h = fixture();
    h.def.llm!.prepareWorkspace = async () => {
      throw new (await import('@haive/shared/step')).StepPrepareDeferredError();
    };
    expect(await h.advance({})).toMatchObject({ status: 'deferred', delayMs: 1_000 });
    const first = h.state.continuationEvent!.id;
    await checkpointPreFormContinuation(
      makeMockDb(h.state),
      {
        taskId: 'task-1',
        taskStepId: 'ts-1',
        userId: 'user-1',
        round: 0,
        epoch: 7,
        rerunGeneration: 3,
      } as StepContext,
      null,
    );
    expect(h.state.continuationEvent!.id).not.toBe(first);
    expect(await h.advance()).toMatchObject({ status: 'deferred', delayMs: 1_000 });
    expect(h.state.workspaceResumeEvent!.payload.checkpointEventId).toBe(
      h.state.continuationEvent!.id,
    );
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it.each(['generation', 'checkpoint'] as const)(
    'a stale workspace allowance from an older %s does not spend the current allowance',
    async (stale) => {
      const h = fixture();
      h.state.taskRow!.pausedAt = new Date();
      expect((await h.advance({})).status).toBe('deferred');
      h.state.workspaceResumeEvent = {
        ...h.state.continuationEvent!,
        id: randomUUID(),
        eventType: 'step.pre_form_workspace_resume_deferred',
        payload: {
          version: 1,
          rerunGeneration: stale === 'generation' ? 2 : 3,
          checkpointEventId:
            stale === 'checkpoint' ? 'older-checkpoint' : h.state.continuationEvent!.id,
        },
      };
      h.state.taskRow!.pausedAt = null;
      h.def.llm!.prepareWorkspace = async () => {
        throw new (await import('@haive/shared/step')).StepPrepareDeferredError();
      };
      expect(await h.advance()).toMatchObject({ status: 'deferred', delayMs: 1_000 });
      expect(h.state.invocation!.supersededAt).toBeInstanceOf(Date);
      expect(h.enqueue).not.toHaveBeenCalled();
    },
  );

  it('a recovered null-form continuation clears the hold only after apply succeeds', async () => {
    const h = fixture();
    h.state.taskRow!.pausedAt = new Date();
    expect((await h.advance({})).status).toBe('deferred');
    h.state.taskRow!.pausedAt = null;
    h.def.llm!.prepare = async () => false;
    h.def.form = () => null;
    h.def.apply = vi.fn(async () => {
      expect(h.state.taskStepRow.status).not.toBe('done');
      expect(h.state.taskStepRow.pauseFormOnRetry).toBe(true);
      return { complete: true };
    });
    h.state.beforeWrite = (table, patch) => {
      if (table === 'task_steps' && patch.pauseFormOnRetry === false)
        expect(patch.status).toBe('done');
    };
    expect((await h.advance({ stale: true })).status).toBe('done');
    expect(h.state.taskStepRow.pauseFormOnRetry).toBe(false);
    expect(h.def.apply).toHaveBeenCalledOnce();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('a repeated workspace signal with no pause fails loudly on redelivery', async () => {
    const h = fixture();
    h.def.llm!.prepareWorkspace = async () => {
      throw new (await import('@haive/shared/step')).StepPrepareDeferredError();
    };
    expect((await h.advance({})).status).toBe('deferred');
    const result = await h.advance();
    expect(result.status).toBe('failed');
    expect(result.status === 'failed' && result.error).toMatch(/StepPrepareDeferredError.*pause/);
    expect(h.state.invocations).toHaveLength(3);
    expect(h.state.invocations![2]!.supersededAt).toBeInstanceOf(Date);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it.each(['generation', 'version', 'other-step', 'other-task', 'event-type'] as const)(
    'rejects a %s continuation event and cannot inherit a stale generation',
    async (invalid) => {
      const check = async (kind: typeof invalid) => {
        const h = fixture();
        h.def.llm!.prepare = async () => false;
        h.def.form = () => null;
        // Commit the real checkpoint through apply before simulating a new delivery.
        h.def.apply = vi
          .fn(h.def.apply)
          .mockImplementationOnce(async () => {
            throw new ReopenStepFormError('hold', { rerunPreForm: true });
          })
          .mockImplementation(async () => {
            throw new Error('cut after checkpoint');
          });
        // Pause halts re-entry before prepare and leaves the checkpoint intact.
        h.state.taskRow!.pausedAt = new Date();
        expect((await h.advance({})).status).toBe('deferred');
        const event = h.state.continuationEvent!;
        expect(event.payload).toMatchObject({ version: 1, rerunGeneration: 3 });
        if (kind === 'generation') h.state.taskStepRow.rerunGeneration = 4;
        if (kind === 'version') event.payload.version = 2;
        if (kind === 'other-step') event.taskStepId = 'other-step';
        if (kind === 'other-task') event.taskId = 'other-task';
        if (kind === 'event-type') event.eventType = 'step.form_submitted';
        h.def.llm!.prepare = async () => {
          throw new (await import('@haive/shared/step')).StepPrepareDeferredError();
        };
        const result = await h.advance();
        expect(result.status).toBe('failed');
        expect(result.status === 'failed' && result.error).toMatch(
          /StepPrepareDeferredError.*held/,
        );
        expect(h.enqueue).not.toHaveBeenCalled();
      };
      await check(invalid);
      // Every variant also proves the generation boundary with a genuine version-1 event.
      if (invalid !== 'generation') await check('generation');
    },
  );

  it('an ordinary Retry hold cannot use continuation-only pause deferral', async () => {
    const h = fixture();
    h.state.invocation = undefined;
    Object.assign(h.state.taskStepRow, {
      status: 'waiting_cli',
      pauseFormOnRetry: true,
      formSchema: null,
      formValues: null,
    });
    h.state.taskRow!.status = 'running';
    h.state.taskRow!.pausedAt = new Date();
    h.def.llm!.prepare = async () => {
      const sdk = await import('@haive/shared/step');
      throw new sdk.StepPrepareDeferredError();
    };
    const result = await h.advance();
    expect(result.status).toBe('failed');
    expect(result.status === 'failed' && result.error).toMatch(/StepPrepareDeferredError.*held/);
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it.each(['prepare', 'prepareWorkspace'] as const)(
    'ordinary pre-form %s cannot use the pause signal',
    async (hook) => {
      const h = fixture();
      h.state.invocation = undefined;
      h.state.taskStepRow.formValues = null;
      h.state.taskStepRow.formSchema = null;
      h.state.taskStepRow.status = 'running';
      h.state.taskRow!.pausedAt = new Date();
      h.def.llm![hook] = async () => {
        const sdk = await import('@haive/shared/step');
        throw new sdk.StepPrepareDeferredError();
      };
      const result = await h.advance();
      expect(result.status).toBe('failed');
      expect(result.status === 'failed' && result.error).toMatch(/StepPrepareDeferredError.*held/);
      expect(h.enqueue).not.toHaveBeenCalled();
    },
  );

  it('a late pause after prepareWorkspace releases only the unqueued reservation even without a signal', async () => {
    const h = fixture();
    h.def.llm!.prepareWorkspace = async () => {
      h.state.taskRow!.pausedAt = new Date();
    };
    expect((await h.advance({})).status).toBe('deferred');
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.state.invocations![0]!.supersededAt).toBeUndefined();
    expect(h.state.invocation!.supersededAt).toBeInstanceOf(Date);
  });

  it.each(['inserted', 'bound', 'enqueue-ack', 'checkpoint-ack'] as const)(
    'redelivery after lost %s never creates a second live invocation or repeats approved publication',
    async (cut) => {
      const h = fixture();
      let snapshot:
        | {
            row: Record<string, unknown>;
            task: Record<string, unknown>;
            invocation: Record<string, unknown>;
            invocations: Record<string, unknown>[];
          }
        | undefined;
      const capture = () => {
        snapshot = {
          row: persistedRow(h.state),
          task: { ...h.state.taskRow! },
          invocation: { ...h.state.invocation! },
          invocations: h.state.invocations!.map((r) => ({ ...r })),
        };
      };
      if (cut === 'checkpoint-ack')
        h.state.beforeWrite = (table, patch) => {
          if (
            table === 'task_steps' &&
            patch.detectOutput &&
            h.state.taskStepRow.pauseFormOnRetry
          ) {
            capture();
            throw new Error('process death after checkpoint');
          }
        };
      else if (cut === 'inserted' || cut === 'bound')
        h.def.llm!.prepareWorkspace = async () => {
          capture();
          throw new Error('process death before enqueue');
        };
      else
        h.enqueue.mockImplementation(async () => {
          capture();
          throw new Error('lost enqueue acknowledgement');
        });
      await h.advance({});
      expect(snapshot).toBeDefined();
      // Restore the durable cut; the dying process's catch writes did not happen.
      h.state.taskStepRow = snapshot!.row;
      h.state.taskRow = snapshot!.task;
      h.state.invocation = snapshot!.invocation;
      h.state.invocations = snapshot!.invocations;
      delete h.state.beforeWrite;
      delete h.def.llm!.prepareWorkspace;
      h.enqueue.mockImplementation(async () => {});
      expect((await h.advance({ stale: true })).status).toBe('waiting_cli');
      expect(h.def.apply).toHaveBeenCalledOnce();
      expect(
        h.state.invocations!.filter((r) => r.endedAt === null && !r.supersededAt),
      ).toHaveLength(1);
      expect(h.enqueue).toHaveBeenCalledTimes(
        cut === 'enqueue-ack' ? 1 : cut === 'checkpoint-ack' ? 1 : 0,
      );
      expect(h.state.taskStepRow.formValues).toBeNull();
    },
  );

  it.each(['prepare', 'prepareWorkspace'] as const)(
    'canonical pause race from %s yields and releases only its unqueued reservation',
    async (hook) => {
      const h = fixture();
      h.def.llm![hook] = async () => {
        h.state.taskRow!.pausedAt = new Date();
        const sdk = await import('@haive/shared/step');
        throw new (
          sdk as unknown as { StepPrepareDeferredError: new () => Error }
        ).StepPrepareDeferredError();
      };
      expect((await h.advance({})).status).toBe('deferred');
      expect(h.enqueue).not.toHaveBeenCalled();
      if (hook === 'prepareWorkspace')
        expect(h.state.invocation!.supersededAt).toBeInstanceOf(Date);
      expect(h.state.taskStepRow).toMatchObject({ status: 'waiting_cli', pauseFormOnRetry: true });
      delete h.def.llm![hook];
      h.state.taskRow!.pausedAt = null;
      expect((await h.advance()).status).toBe('waiting_cli');
      expect(h.enqueue).toHaveBeenCalledOnce();
    },
  );
});

describe('advanceStep tells apply when the runner filled the form itself', () => {
  /** A step whose apply is a spy, so the test reads the args the runner built. */
  function spied(opts: StepOpts) {
    const step = makeStep(opts);
    const apply = vi.fn(step.apply);
    step.apply = apply;
    return { step, apply };
  }
  const auto = { id: 'task-1', autoContinue: true };

  it.each([
    ['a task pre-answer', { ...auto, preAnswers: { 'cfg-step': { action: 'skip' } } }, false],
    ['autoSubmitDefaults', { ...auto, preAnswers: null }, true],
  ])('passes autoSubmitted: true for %s', async (_name, taskRow, autoSubmitDefaults) => {
    const state = freshState();
    state.taskRow = taskRow;
    const { step, apply } = spied({ form: () => QUESTION_FORM, autoSubmitDefaults });
    expect((await run(state, step)).status).toBe('done');
    expect(apply.mock.calls[0]![1].autoSubmitted).toBe(true);
  });

  it('passes autoSubmitted: true for a zero-field form', async () => {
    const state = freshState();
    state.taskRow = { ...auto, preAnswers: null };
    // A fresh schema each call: the runner adds fields to the one a form() returns, and
    // ZERO_FIELD_FORM is shared with tests that reopen it.
    const { step, apply } = spied({
      form: () => ({ title: 'Info only', fields: [], submitLabel: 'OK' }),
    });
    expect((await run(state, step)).status).toBe('done');
    expect(apply.mock.calls[0]![1].autoSubmitted).toBe(true);
  });

  it("passes no such key for a person's submitted values", async () => {
    const state = freshState();
    state.taskRow = { ...auto, autoContinue: false, preAnswers: null };
    const { step, apply } = spied({ form: () => QUESTION_FORM });
    expect((await run(state, step)).status).toBe('waiting_form');
    expect((await run(state, step, { action: 'skip', flag: true })).status).toBe('done');
    expect(apply.mock.calls[0]![1]).not.toHaveProperty('autoSubmitted');
  });
});
