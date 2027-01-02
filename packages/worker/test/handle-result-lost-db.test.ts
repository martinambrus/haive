import {
  recordAttempt,
  loadAttempts,
  SCORE_EVENT,
} from '../src/step-engine/steps/workflow/_fix-attempts.js';
import * as validationSnapshots from '../src/step-engine/steps/workflow/_validation-snapshot.js';
import { ValidationSnapshotError } from '../src/queues/validation-recheck.js';
import {
  ensureInsightIntent,
  appendInsightBatch,
} from '../src/step-engine/steps/workflow/_insight-batch.js';
import { continuationForOutcome } from '../src/step-engine/steps/workflow/_insight-continuation.js';
import { resetStepAndDownstream } from '../src/queues/_step-reset.js';
import { readValidationSnapshot } from '../src/step-engine/steps/workflow/_validation-snapshot.js';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDatabase, hasPgCode, schema, type Database } from '@haive/database';
import {
  logger,
  configService,
  CONFIG_KEYS,
  formSchemaSchema,
  TASK_JOB_NAMES,
  type WorkflowType,
} from '@haive/shared';
import { promptStepEntrySchema } from '@haive/shared/modularity';
import {
  handleResult,
  processTaskJob,
  markTaskCancelled,
  markTaskFailed,
  setContainerCleanupRunner,
} from '../src/queues/task-queue.js';
import type { ResolvedTaskContext } from '../src/queues/run-list.js';
import { stepRegistry } from '../src/step-engine/registry.js';
import type { StepDefinition } from '../src/step-engine/step-definition.js';
import { finishedRoutingVerdict, type AdvanceStepResult } from '../src/step-engine/step-runner.js';
import { phase4ValidateStep } from '../src/step-engine/steps/workflow/07b-phase-4-validate.js';

const h = vi.hoisted(() => ({
  db: undefined as unknown,
  adds: [] as { name: string; data: unknown }[],
}));

vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/redis.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/redis.js')>()),
  getBullRedis: () => ({}),
  getRedis: () => ({ scan: async () => ['0', []], del: async () => 0 }),
}));
vi.mock('bullmq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('bullmq')>()),
  Queue: class {
    async add(name: string, data: unknown) {
      h.adds.push({ name, data });
    }
  },
}));
// A task the hand-off fails releases what it holds; none of that may reach this host's Docker.
vi.mock('../src/sandbox/task-auth-volume.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/task-auth-volume.js')>()),
  findTaskAuthVolumes: async () => [],
  cleanupTaskAuthVolumes: async () => ({ removed: [], failed: [] }),
  syncRefreshedAuthToUserVolumes: async () => undefined,
}));
vi.mock('../src/sandbox/ollama-provision.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/ollama-provision.js')>()),
  unloadTaskOllamaCliModels: async () => undefined,
}));
vi.mock('@haive/shared/rag', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared/rag')>()),
  resolveTaskEmbedTarget: async () => null,
}));

const url = process.env.HANDLE_RESULT_LOST_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/handle_result_lost_test'))
  throw new Error('Use a dedicated handle_result_lost_test database for the lost hand-off tests');

const EMAIL_INDEX = 'handle-result-lost-test-user';
const TYPE = 'handle_result_lost';
const S = 'hrl-source-step';
const FIX_TARGET = '07-phase-2-implement';
const E = 3;

type TaskInsert = typeof schema.tasks.$inferInsert;
type StepInsert = typeof schema.taskSteps.$inferInsert;
type StepRow = typeof schema.taskSteps.$inferSelect;
type Level = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

const LEVELS: Level[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];
const lines: { level: Level; fields: Record<string, unknown> }[] = [];

const recordLogs = () => {
  for (const level of LEVELS) {
    vi.spyOn(logger, level).mockImplementation(((first?: unknown) => {
      lines.push({
        level,
        fields:
          typeof first === 'object' && first !== null ? (first as Record<string, unknown>) : {},
      });
    }) as never);
  }
};
/** The lines that say a hand-off write lost its row or task: the ones that name a site. */
const handoffLines = () => lines.filter((line) => 'site' in line.fields);
const loudLines = () => lines.filter((line) => ['warn', 'error', 'fatal'].includes(line.level));

/** Where handleResult's hand-off can lose a write. `readsRow`: the write was on the pass's row, so
 *  its line carries the row's status. `parks`: a write that lands there parks the row. `recorded`:
 *  the events the hand-off has written by then. */
interface Site {
  name: string;
  readsRow: boolean;
  parks: boolean;
  task?: Partial<TaskInsert>;
  row: Partial<StepInsert>;
  ctx?: Partial<ResolvedTaskContext>;
  seed?: (taskId: string) => Promise<void>;
  result: (row: StepRow) => AdvanceStepResult;
  recorded: string[];
}

describe.skipIf(!url)('a hand-off write that loses its row or task says so, on Postgres', () => {
  let db: Database;
  let userId: string;

  const stub = (id: string, index: number): StepDefinition =>
    ({
      editsCodeOrTests: ['08b-test-management', '08a-browser-verify'].includes(id),
      metadata: {
        id,
        workflowType: 'workflow' as WorkflowType,
        index,
        title: id,
        description: 'lost hand-off test stub',
        requiresCli: false,
      },
      async detect() {
        return {};
      },
      async apply() {
        return {};
      },
    }) as StepDefinition;

  const makeTask = async (over: Partial<TaskInsert> = {}) => {
    const [made] = await db
      .insert(schema.tasks)
      .values({
        userId,
        type: TYPE,
        title: 'lost hand-off',
        status: 'running',
        orchestrationEpoch: E,
        currentStepId: S,
        currentRound: 0,
        runListSnapshot: [S, FIX_TARGET],
        ...over,
      })
      .returning({ id: schema.tasks.id });
    return made!.id;
  };
  const makeRow = async (taskId: string, over: Partial<StepInsert> = {}) => {
    const [made] = await db
      .insert(schema.taskSteps)
      .values({
        taskId,
        stepId: S,
        stepIndex: 1,
        round: 0,
        title: S,
        status: 'running',
        runSeq: 0,
        ...over,
      })
      .returning();
    return made!;
  };
  const rowOf = async (rowId: string) =>
    (await db.select().from(schema.taskSteps).where(eq(schema.taskSteps.id, rowId)))[0];
  const eventTypes = async (taskId: string) =>
    (await db.select().from(schema.taskEvents).where(eq(schema.taskEvents.taskId, taskId)))
      .map((event) => event.eventType)
      .sort();

  const ctxFor = (
    taskId: string,
    over: Partial<ResolvedTaskContext> = {},
  ): ResolvedTaskContext => ({
    taskId,
    userId,
    workflowType: 'workflow' as WorkflowType,
    repoPath: '/tmp',
    workspacePath: '/tmp',
    cliProviderId: null,
    ignoreSavedStepClis: false,
    executionPath: null,
    metadata: null,
    orchestrationEpoch: E,
    currentStepId: S,
    currentRound: 0,
    status: 'running',
    completedAt: null,
    runListStrategy: 'static',
    runListSnapshot: [S, FIX_TARGET],
    customSteps: {},
    fixLoop: null,
    deadAt: null,
    ...over,
  });

  const loopBack =
    (over: Partial<Extract<AdvanceStepResult, { status: 'loop_back' }>> = {}) =>
    (row: StepRow): AdvanceStepResult => ({
      status: 'loop_back',
      row,
      diagnosis: 'a defect',
      sourceStepId: S,
      ...over,
    });
  const waitingForm = (row: StepRow): AdvanceStepResult => ({
    status: 'waiting_form',
    row,
    formSchema: { title: 'form', fields: [] },
  });
  const waitingCli = (row: StepRow): AdvanceStepResult => ({ status: 'waiting_cli', row });

  // Two rounds back the same complaint, and another step's between them: the round after trips it.
  const seedOscillation = async (taskId: string) => {
    await db.insert(schema.taskEvents).values([
      {
        taskId,
        eventType: 'fix_loop.requested',
        payload: { diagnosis: 'a defect', sourceStepId: S, round: 1 },
      },
      {
        taskId,
        eventType: 'fix_loop.requested',
        payload: { diagnosis: 'a different defect', sourceStepId: 'another-step', round: 2 },
      },
    ]);
  };

  // The producer stamps the marker in its park UPDATE; the hand-off preserves it.
  const FORM = {
    row: { status: 'waiting_form', waitingStartedAt: new Date() },
    result: waitingForm,
  } as const;
  const CLI = { row: { status: 'running' }, result: waitingCli } as const;
  const OSCILLATION = {
    row: { status: 'done', round: 2 },
    seed: seedOscillation,
    result: loopBack(),
  } as const;
  const ROUND_CAP = {
    task: { maxFixRounds: 0 },
    row: { status: 'done' },
    result: loopBack(),
  } as const;

  const WAITING_FORM_ROW: Site = {
    name: 'waiting_form_row',
    readsRow: true,
    parks: true,
    ...FORM,
    recorded: [],
  };
  const WAITING_FORM_TASK: Site = {
    name: 'waiting_form_task',
    readsRow: false,
    parks: true,
    ...FORM,
    recorded: [],
  };
  const WAITING_CLI_ROW: Site = {
    name: 'waiting_cli_row',
    readsRow: true,
    parks: false,
    ...CLI,
    recorded: [],
  };
  const WAITING_CLI_TASK: Site = {
    name: 'waiting_cli_task',
    readsRow: false,
    parks: false,
    ...CLI,
    recorded: [],
  };
  const OSCILLATION_ROW: Site = {
    name: 'oscillation_row',
    readsRow: true,
    parks: false,
    ...OSCILLATION,
    recorded: [],
  };
  const OSCILLATION_TASK: Site = {
    name: 'oscillation_task',
    readsRow: false,
    parks: false,
    ...OSCILLATION,
    recorded: [],
  };
  const ROUND_CAP_ROW: Site = {
    name: 'round_cap_row',
    readsRow: true,
    parks: false,
    ...ROUND_CAP,
    recorded: [],
  };
  const ROUND_CAP_TASK: Site = {
    name: 'round_cap_task',
    readsRow: false,
    parks: false,
    ...ROUND_CAP,
    recorded: [],
  };
  // The fix target is not in the run list, so the function would fail the task: unless it lost.
  const FIX_TARGET_SITE: Site = {
    name: 'fix_target',
    readsRow: true,
    parks: false,
    row: { status: 'done' },
    ctx: { runListSnapshot: [S] },
    result: loopBack({ uncapped: true }),
    recorded: [],
  };

  const ROW_SITES = [
    WAITING_FORM_ROW,
    WAITING_CLI_ROW,
    OSCILLATION_ROW,
    ROUND_CAP_ROW,
    FIX_TARGET_SITE,
  ];
  const TASK_SITES = [
    WAITING_FORM_TASK,
    WAITING_CLI_TASK,
    OSCILLATION_TASK,
    ROUND_CAP_TASK,
    FIX_TARGET_SITE,
  ];
  const SITES = [
    WAITING_FORM_ROW,
    WAITING_FORM_TASK,
    WAITING_CLI_ROW,
    WAITING_CLI_TASK,
    OSCILLATION_ROW,
    OSCILLATION_TASK,
    ROUND_CAP_ROW,
    ROUND_CAP_TASK,
    FIX_TARGET_SITE,
  ];

  /** A task and the row its pass left, as they stand when the pass returns its result. */
  interface Case {
    taskId: string;
    row: StepRow;
    ctx: ResolvedTaskContext;
    before: string[];
  }
  const open = async (site: Site, ctx: Partial<ResolvedTaskContext> = {}): Promise<Case> => {
    const taskId = await makeTask({ currentRound: site.row.round ?? 0, ...site.task });
    const row = await makeRow(taskId, site.row);
    await site.seed?.(taskId);
    return {
      taskId,
      row,
      ctx: ctxFor(taskId, { currentRound: row.round, ...site.ctx, ...ctx }),
      before: await eventTypes(taskId),
    };
  };
  const hand = (site: Site, c: Case) => handleResult(db, c.ctx, S, site.result(c.row));

  const seedAttempt = async (c: Case) =>
    recordAttempt(
      {
        db,
        taskId: c.taskId,
        taskStepId: c.row.id,
        round: c.row.round,
        epoch: E,
        rerunGeneration: c.row.rerunGeneration,
      },
      { fix_attempt: { rootCause: 'new: cache', change: 'Clear cached data', targets: [] } },
    );

  it.each([ROUND_CAP_ROW, OSCILLATION_ROW])(
    'stores the attempt row in the actual escalation form: $name',
    async (site) => {
      const c = await open(site);
      await seedAttempt(c);
      await hand(site, c);
      expect(
        formSchemaSchema.parse((await rowOf(c.row.id))?.formSchema).statusSummary,
      ).toContainEqual(
        expect.objectContaining({
          label: 'Fix attempts',
          body: expect.stringContaining('Clear cached data'),
        }),
      );
    },
  );

  it('scores attempts before the workflow tail commits completion', async () => {
    const c = await open({ ...ROUND_CAP_ROW, task: {}, ctx: { runListSnapshot: [S] } });
    await seedAttempt(c);
    const update = db.update.bind(db);
    let checked = false;
    vi.spyOn(db, 'update').mockImplementation(((table: unknown) => {
      const builder = update(table as never);
      if (table !== schema.tasks) return builder;
      const set = builder.set.bind(builder);
      return {
        ...builder,
        set: (patch: Record<string, unknown>) => {
          const statement = set(patch as never);
          if (patch.status !== 'completed') return statement;
          return {
            where: (condition: never) => ({
              returning: async (...args: unknown[]) => {
                const scores = await db
                  .select()
                  .from(schema.taskEvents)
                  .where(
                    and(
                      eq(schema.taskEvents.taskId, c.taskId),
                      eq(schema.taskEvents.eventType, SCORE_EVENT),
                    ),
                  );
                expect(scores).toHaveLength(1);
                checked = true;
                return statement.where(condition).returning(...(args as []));
              },
            }),
          };
        },
      };
    }) as never);
    await handleResult(db, c.ctx, S, { status: 'done', row: c.row, output: {} });
    expect(checked).toBe(true);
    expect((await loadAttempts(db, c.taskId))[0]?.score).toBeDefined();
  });

  it('commits a fix request and pointer despite a PostgreSQL scoring failure', async () => {
    const c = await open({ ...ROUND_CAP_ROW, task: { maxFixRounds: 5 } });
    await seedAttempt(c);
    await db.execute(sql`create or replace function fail_attempt_score() returns trigger language plpgsql as $$
      begin if new.event_type = 'fix_loop.attempt_scored' then raise exception 'measurement rejected'; end if; return new; end $$`);
    await db.execute(
      sql`create trigger reject_attempt_score before insert on task_events for each row execute function fail_attempt_score()`,
    );
    try {
      await hand(ROUND_CAP_ROW, c);
      expect(await eventTypes(c.taskId)).toContain('fix_loop.requested');
      expect(await eventTypes(c.taskId)).toContain('fix_loop.started');
      expect(
        (await db.query.tasks.findFirst({ where: eq(schema.tasks.id, c.taskId) }))?.currentStepId,
      ).toBe(FIX_TARGET);
    } finally {
      await db.execute(sql`drop trigger reject_attempt_score on task_events`);
    }
  });

  it('parks escalation despite a PostgreSQL scoring failure', async () => {
    const c = await open(ROUND_CAP_ROW);
    await seedAttempt(c);
    await db.execute(sql`create or replace function fail_attempt_score() returns trigger language plpgsql as $$
      begin if new.event_type = 'fix_loop.attempt_scored' then raise exception 'measurement rejected'; end if; return new; end $$`);
    await db.execute(
      sql`create trigger reject_attempt_score before insert on task_events for each row execute function fail_attempt_score()`,
    );
    try {
      await hand(ROUND_CAP_ROW, c);
      expect(await eventTypes(c.taskId)).toContain('fix_loop.requested');
      expect(await eventTypes(c.taskId)).toContain('fix_loop.escalated');
      expect((await rowOf(c.row.id))?.status).toBe('waiting_form');
      expect(
        formSchemaSchema.parse((await rowOf(c.row.id))?.formSchema).statusSummary,
      ).toContainEqual(expect.objectContaining({ label: 'Fix attempts' }));
    } finally {
      await db.execute(sql`drop trigger reject_attempt_score on task_events`);
    }
  });

  it('parks escalation without the attempt row when its preview read fails', async () => {
    const c = await open(ROUND_CAP_ROW);
    await seedAttempt(c);
    await db.execute(sql`alter table review_findings rename to review_findings_gone`);
    try {
      await hand(ROUND_CAP_ROW, c);
      expect(await eventTypes(c.taskId)).toContain('fix_loop.requested');
      expect(await eventTypes(c.taskId)).toContain('fix_loop.escalated');
      expect((await rowOf(c.row.id))?.status).toBe('waiting_form');
      expect(
        (await db.query.tasks.findFirst({ where: eq(schema.tasks.id, c.taskId) }))?.status,
      ).toBe('waiting_user');
      expect(
        formSchemaSchema
          .parse((await rowOf(c.row.id))?.formSchema)
          .statusSummary?.map((row) => row.label) ?? [],
      ).not.toContain('Fix attempts');
    } finally {
      await db.execute(sql`alter table review_findings_gone rename to review_findings`);
    }
  });

  const setRow = (c: Case, set: Partial<StepInsert>) =>
    db
      .update(schema.taskSteps)
      .set({
        ...set,
        // These stand in for Retry / Skip / Stop, whose real writes close the marker.
        ...(set.status && ['pending', 'skipped', 'failed'].includes(set.status)
          ? { waitingStartedAt: null }
          : {}),
      })
      .where(eq(schema.taskSteps.id, c.row.id));
  const setTask = (c: Case, set: Partial<TaskInsert>) =>
    db.update(schema.tasks).set(set).where(eq(schema.tasks.id, c.taskId));
  const stopTask = (c: Case) =>
    setTask(c, { status: 'failed', errorMessage: 'Stopped by user', completedAt: new Date() });
  const deleteTask = (c: Case) => db.delete(schema.tasks).where(eq(schema.tasks.id, c.taskId));
  const parkedAt = async (c: Case) => (await rowOf(c.row.id))?.waitingStartedAt ?? null;

  /** Runs `landed` once the pass has read the task for its epoch check, the first read it makes:
   *  a Retry, a Cancel or a delete that commits between that check and a write. */
  const afterEpochCheck = (landed: () => Promise<unknown>) => {
    const read = db.query.tasks.findFirst.bind(db.query.tasks);
    let fired = false;
    vi.spyOn(db.query.tasks, 'findFirst').mockImplementation(((config: never) =>
      Promise.resolve(read(config)).then(async (task) => {
        if (!fired) {
          fired = true;
          await landed();
        }
        return task;
      })) as never);
  };
  /** A write to `table` that finds no row, whatever state the row is in. */
  const refuseWrites = (table: unknown) => {
    const refuseOn = (handle: Pick<Database, 'update'>) => {
      const update = handle.update.bind(handle);
      vi.spyOn(handle, 'update').mockImplementation(((target: unknown) =>
        target === table
          ? { set: () => ({ where: () => ({ returning: async () => [] }) }) }
          : update(target as never)) as never);
    };
    refuseOn(db);
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation(((section: (tx: Database) => unknown) =>
      transaction(async (tx) => {
        refuseOn(tx as unknown as Database);
        return section(tx as unknown as Database);
      })) as never);
  };

  /** Runs `landed` before the first write of a step row, held until it resolves, then makes it. */
  const beforeFirstRowWrite = (landed: () => Promise<unknown>) => {
    let fired = false;
    const hookOn = (handle: Pick<Database, 'update'>) => {
      const update = handle.update.bind(handle);
      vi.spyOn(handle, 'update').mockImplementation(((target: unknown) => {
        if (target !== schema.taskSteps || fired) return update(target as never);
        fired = true;
        return {
          set: (values: never) => ({
            where: (condition: never) =>
              landed().then(() =>
                update(target as never)
                  .set(values)
                  .where(condition),
              ),
          }),
        };
      }) as never);
    };
    hookOn(db);
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation(((section: (tx: Database) => unknown) =>
      transaction(async (tx) => {
        hookOn(tx as unknown as Database);
        return section(tx as unknown as Database);
      })) as never);
  };

  interface Seen {
    level: 'info' | 'warn';
    reason: string;
    rowStatus?: string;
    taskStatus?: string;
    taskEpoch?: number;
  }
  /** Exactly one line for the lost write, with exactly these fields. */
  const expectLost = (site: Site, c: Case, seen: Seen) => {
    expect(handoffLines()).toEqual([
      {
        level: seen.level,
        fields: {
          taskId: c.taskId,
          stepId: S,
          rowId: c.row.id,
          site: site.name,
          reason: seen.reason,
          rowStatus: site.readsRow ? seen.rowStatus : undefined,
          taskStatus: seen.taskStatus,
          jobEpoch: E,
          taskEpoch: seen.taskEpoch,
        },
      },
    ]);
    expect(loudLines()).toHaveLength(seen.level === 'warn' ? 1 : 0);
  };
  /** The write that lost wrote nothing and the code after it did not run: the events are the ones
   *  the hand-off had written by then, and nothing was queued. */
  const expectReturned = async (site: Site, c: Case, ...extra: string[]) => {
    expect(await eventTypes(c.taskId)).toEqual([...c.before, ...site.recorded, ...extra].sort());
    expect(h.adds).toEqual([]);
  };

  beforeAll(async () => {
    db = createDatabase(url as string);
    h.db = db;
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, EMAIL_INDEX));
    const [user] = await db
      .insert(schema.users)
      .values({
        emailEncrypted: 'handle-result-lost-test@test.local',
        emailBlindIndex: EMAIL_INDEX,
        passwordHash: 'not-real',
        role: 'user',
        status: 'active',
        tokenVersion: 0,
      })
      .returning();
    userId = user!.id;
    stepRegistry.override(stub(S, 1));
    stepRegistry.override(stub(FIX_TARGET, 2));
    for (const [index, id] of [
      '01-worktree-setup',
      '07c-ddev-reconcile',
      '07b-phase-4-validate',
      '08b-test-management',
      '08-phase-5-verify',
      '08a-browser-verify',
      '10-gate-3-commit',
      '11-phase-8-learning',
      '11d-skill-sync',
    ].entries()) {
      stepRegistry.override(stub(id, index + 3));
    }
    setContainerCleanupRunner(async () => 0);
  });

  beforeEach(async () => {
    h.adds.length = 0;
    lines.length = 0;
    recordLogs();
    // This suite has PostgreSQL but no ConfigService/Redis boot. Keep claims enabled so
    // Cancel's real detached release hook can read the (empty) ledger without a config error.
    const readBoolean = configService.getBoolean.bind(configService);
    vi.spyOn(configService, 'getBoolean').mockImplementation((key, fallback) =>
      key === CONFIG_KEYS.CROSS_TASK_CLAIMS_ENABLED
        ? Promise.resolve(true)
        : readBoolean(key, fallback),
    );
    await db.delete(schema.tasks).where(eq(schema.tasks.userId, userId));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    stepRegistry.override(stub('07b-phase-4-validate', 5));
  });

  afterAll(async () => {
    setContainerCleanupRunner(null);
    await db.delete(schema.tasks).where(eq(schema.tasks.userId, userId));
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, EMAIL_INDEX));
    await db.$client.end({ timeout: 5 });
  });

  it.each(['insert', 'commit'])(
    'rolls back the START claim when its generation marker fails at %s',
    async (cut) => {
      await db
        .insert(schema.taskTypeDefinitions)
        .values({
          slug: TYPE,
          displayName: TYPE,
          source: 'admin',
          runListStrategy: 'static',
          stepIds: [S],
        })
        .onConflictDoNothing();
      const [repo] = await db
        .insert(schema.repositories)
        .values({
          userId,
          name: 'start-claim',
          source: 'local_path',
          localPath: '/tmp',
        })
        .returning();
      const taskId = await makeTask({
        repositoryId: repo!.id,
        status: 'queued',
        currentStepId: 'before-start',
        currentStepIndex: 9,
        currentRound: 7,
        runListSnapshot: [S],
      });
      await db.execute(sql`CREATE FUNCTION hrl_refuse_start_marker() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'start marker refused'; END $$`);
      try {
        await db.execute(
          sql.raw(
            cut === 'insert'
              ? `CREATE TRIGGER hrl_refuse_start_marker BEFORE INSERT ON task_events
             FOR EACH ROW WHEN (NEW.event_type = 'task.running')
             EXECUTE FUNCTION hrl_refuse_start_marker()`
              : `CREATE CONSTRAINT TRIGGER hrl_refuse_start_marker AFTER INSERT ON task_events
             DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.event_type = 'task.running')
             EXECUTE FUNCTION hrl_refuse_start_marker()`,
          ),
        );
        await expect(
          processTaskJob({
            name: TASK_JOB_NAMES.START,
            data: { taskId, userId },
            opts: {},
            attemptsMade: 0,
          } as unknown as Parameters<typeof processTaskJob>[0]),
        ).rejects.toSatisfy((error: unknown) => hasPgCode(error, 'P0001'));
        // The job catch may fail the still-queued task, but no part of START's claim survives.
        expect(
          await db.query.tasks.findFirst({ where: eq(schema.tasks.id, taskId) }),
        ).toMatchObject({
          status: 'failed',
          currentStepId: 'before-start',
          currentStepIndex: 9,
          currentRound: 7,
          startedAt: null,
          orchestrationEpoch: E,
        });
        expect(await eventTypes(taskId)).not.toContain('task.running');
        expect(
          await db.select().from(schema.taskSteps).where(eq(schema.taskSteps.taskId, taskId)),
        ).toEqual([]);
        expect(h.adds).toEqual([]);
      } finally {
        await db.execute(sql`DROP TRIGGER IF EXISTS hrl_refuse_start_marker ON task_events`);
        await db.execute(sql`DROP FUNCTION hrl_refuse_start_marker()`);
        await db.delete(schema.tasks).where(eq(schema.tasks.id, taskId));
        await db.delete(schema.repositories).where(eq(schema.repositories.id, repo!.id));
        await db
          .delete(schema.taskTypeDefinitions)
          .where(eq(schema.taskTypeDefinitions.slug, TYPE));
      }
    },
  );

  const lateFixerDirs: string[] = [];
  afterEach(async () => {
    for (const dir of lateFixerDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  const lateFixer = async (
    source = '08b-test-management',
    options: { ddev?: boolean; commit?: boolean } = {},
  ) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'haive-late-fixer-'));
    lateFixerDirs.push(dir);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@test.local');
    git('config', 'user.name', 'Test');
    await writeFile(path.join(dir, 'a.ts'), 'export const a = 1;');
    git('add', '-A');
    git('commit', '-qm', 'base');
    await writeFile(path.join(dir, 'a.ts'), 'export const a = 2;');
    const runList = [
      ...(options.ddev === false ? [] : ['07c-ddev-reconcile']),
      '07b-phase-4-validate',
      '08b-test-management',
      '08-phase-5-verify',
      '08a-browser-verify',
      ...(options.commit === false ? [] : ['10-gate-3-commit']),
    ];
    const taskId = await makeTask({
      currentStepId: source,
      runListSnapshot: runList,
      maxFixRounds: 0,
    });
    const setup = await makeRow(taskId, {
      stepId: '01-worktree-setup',
      status: 'done',
      output: { worktreePath: dir, baseBranch: 'main' },
    });
    const snapshot = await readValidationSnapshot({ db, taskId });
    expect(snapshot).not.toBeNull();
    await makeRow(taskId, {
      stepId: '07b-phase-4-validate',
      status: 'done',
      output: { validationSnapshot: snapshot },
    });
    const row = await makeRow(taskId, { stepId: source, status: 'done' });
    const ctx = ctxFor(taskId, { currentStepId: source, runListSnapshot: runList });
    const hand = () => handleResult(db, ctx, source, { status: 'done', row, output: {} });
    return { dir, row, ctx, taskId, hand, setup };
  };

  it('insight rounds leave the fix allowance intact; a real fix inside them still spends it', async () => {
    const taskId = await makeTask({ maxFixRounds: 1, currentRound: 5 });
    const source = await makeRow(taskId, { round: 5, status: 'done' });
    for (let round = 1; round <= 5; round++)
      await db.insert(schema.taskEvents).values({
        taskId,
        taskStepId: source.id,
        eventType: 'insight.continuation',
        payload: {
          continuation: {
            version: 1,
            kind: 'insight_revise',
            batchId: `batch-${round}`,
            sourceStepRow: source.id,
            generation: 0,
            round,
          },
        },
      });
    const ctx = ctxFor(taskId, { currentRound: 5 });
    await handleResult(db, ctx, S, loopBack()(source));
    expect(h.adds.at(-1)?.data).toMatchObject({ stepId: FIX_TARGET, round: 6 });
    expect((await eventTypes(taskId)).filter((t) => t === 'fix_loop.started')).toHaveLength(1);
    const next = await makeRow(taskId, { round: 6, status: 'done' });
    await db
      .update(schema.tasks)
      .set({ currentStepId: S, currentRound: 6 })
      .where(eq(schema.tasks.id, taskId));
    h.adds.length = 0;
    await handleResult(db, { ...ctx, currentRound: 6 }, S, loopBack()(next));
    expect(h.adds).toEqual([]);
    expect(await rowOf(next.id)).toMatchObject({ status: 'waiting_form' });
    expect((await eventTypes(taskId)).filter((t) => t === 'fix_loop.started')).toHaveLength(1);
    expect(await eventTypes(taskId)).toContain('fix_loop.escalated');
  });

  it('skips revalidation when 08b made no edits', async () => {
    const w = await lateFixer();
    await w.hand();
    expect(h.adds.at(-1)?.data).toMatchObject({ stepId: '08-phase-5-verify', round: 0 });
    expect(await eventTypes(w.taskId)).not.toContain('validation.recheck_requested');
  });

  // A prompt step's capabilities select a provider; its shell can edit the worktree even with
  // an empty list, so both shapes must revalidate (validation-recheck.ts).
  it.each([true, false])(
    'rechecks custom prompt source edits whether or not it declares file_write (%s)',
    async (writes) => {
      const source = 'custom.demo.edit';
      const w = await lateFixer(source);
      const runListSnapshot = w.ctx.runListSnapshot!.map((id) =>
        id === '08b-test-management' ? source : id,
      );
      const customSteps = {
        [source]: promptStepEntrySchema.parse({
          slug: 'edit',
          title: 'Edit',
          template: 'Edit the source',
          capabilities: writes ? ['file_write'] : [],
          timeoutMs: 60_000,
        }),
      };
      await db
        .update(schema.tasks)
        .set({ runListSnapshot, customSteps })
        .where(eq(schema.tasks.id, w.taskId));
      await writeFile(path.join(w.dir, 'a.ts'), 'export const a = 3;');
      await handleResult(db, { ...w.ctx, runListSnapshot, customSteps }, source, {
        status: 'done',
        row: w.row,
        output: {},
      });
      expect(h.adds.at(-1)?.data).toMatchObject({ stepId: '07c-ddev-reconcile', round: 1 });
      const events = await db.query.taskEvents.findMany({
        where: eq(schema.taskEvents.taskId, w.taskId),
      });
      const recheck = events.find((event) => event.eventType === 'validation.recheck_requested');
      expect(recheck?.payload).toMatchObject({
        affectedFiles: ['a.ts'],
        resumeStepId: '08-phase-5-verify',
        round: 1,
      });
      expect(await eventTypes(w.taskId)).not.toContain('fix_loop.requested');
    },
  );

  it('reconciles a validation fixer before validating again within the hand-off cap', async () => {
    const w = await lateFixer();
    const validateId = '07b-phase-4-validate';
    await db.update(schema.tasks).set({ maxFixRounds: 2 }).where(eq(schema.tasks.id, w.taskId));
    const baseline = await readValidationSnapshot({ db, taskId: w.taskId });
    await mkdir(path.join(w.dir, '.ddev'));
    await writeFile(path.join(w.dir, '.ddev/config.yaml'), 'php_version: "8.4"');
    const output = {
      runtimeChanged: true as const,
      verdict: 'ISSUES_FOUND' as const,
      issues: [{ severity: 'high' as const, file: '.ddev/config.yaml', description: 'fixed' }],
      validationSnapshot: baseline,
    };
    const [row] = await db
      .update(schema.taskSteps)
      .set({ output })
      .where(and(eq(schema.taskSteps.taskId, w.taskId), eq(schema.taskSteps.stepId, validateId)))
      .returning();
    await db
      .update(schema.tasks)
      .set({ currentStepId: validateId })
      .where(eq(schema.tasks.id, w.taskId));
    expect(await finishedRoutingVerdict(db, w.taskId, phase4ValidateStep, output)).toBeNull();
    const ctx = { ...w.ctx, currentStepId: validateId };
    await handleResult(db, ctx, validateId, { status: 'done', row: row!, output });
    expect(h.adds.at(-1)?.data).toMatchObject({ stepId: '07c-ddev-reconcile', round: 1 });
    expect(await eventTypes(w.taskId)).not.toContain('fix_loop.requested');
    expect(await eventTypes(w.taskId)).not.toContain('fix_loop.started');
    const reconcile = await makeRow(w.taskId, {
      stepId: '07c-ddev-reconcile',
      status: 'done',
      round: 1,
    });
    await handleResult(
      db,
      { ...ctx, currentStepId: reconcile.stepId, currentRound: 1 },
      reconcile.stepId,
      {
        status: 'done',
        row: reconcile,
        output: {},
      },
    );
    expect(h.adds.at(-1)?.data).toMatchObject({ stepId: validateId, round: 1 });
    const validated = await makeRow(w.taskId, {
      stepId: validateId,
      status: 'done',
      round: 1,
      output: { validationSnapshot: await readValidationSnapshot({ db, taskId: w.taskId }) },
    });
    await handleResult(db, { ...ctx, currentRound: 1 }, validateId, {
      status: 'done',
      row: validated,
      output: validated.output,
    });
    expect(h.adds.at(-1)?.data).toMatchObject({ stepId: '08b-test-management', round: 1 });
  });

  it.each([false, true])(
    'bounds repeated runtime hand-offs with legacy events=%s',
    async (legacy) => {
      const w = await lateFixer();
      const validateId = '07b-phase-4-validate';
      stepRegistry.override(phase4ValidateStep as StepDefinition);
      const runListSnapshot = [FIX_TARGET, ...w.ctx.runListSnapshot!];
      await db
        .update(schema.tasks)
        .set({ currentStepId: validateId, runListSnapshot, maxFixRounds: 2 })
        .where(eq(schema.tasks.id, w.taskId));
      const baseline = await readValidationSnapshot({ db, taskId: w.taskId });
      await mkdir(path.join(w.dir, '.ddev'));
      const ctx = { ...w.ctx, runListSnapshot, currentStepId: validateId };
      for (let round = 0; round < 3; round++) {
        await writeFile(path.join(w.dir, '.ddev/config.yaml'), 'php_version: "8.' + round + '"');
        const output = {
          runtimeChanged: true,
          verdict: 'ISSUES_FOUND',
          issues: [
            { severity: 'high', file: '.ddev/config.yaml', description: 'blocking configuration' },
          ],
          validationSnapshot: baseline,
        };
        const row =
          round === 0
            ? (
                await db
                  .update(schema.taskSteps)
                  .set({ output })
                  .where(
                    and(
                      eq(schema.taskSteps.taskId, w.taskId),
                      eq(schema.taskSteps.stepId, validateId),
                    ),
                  )
                  .returning()
              )[0]!
            : await makeRow(w.taskId, { stepId: validateId, round, status: 'done', output });
        // Simulate the forward walk returning to this check before handing its result off.
        await db
          .update(schema.tasks)
          .set({ currentStepId: validateId, currentRound: round })
          .where(eq(schema.tasks.id, w.taskId));
        await handleResult(db, { ...ctx, currentRound: round }, validateId, {
          status: 'done',
          row,
          output,
        });
        expect(h.adds.at(-1)?.data).toMatchObject({
          stepId: round < 2 ? '07c-ddev-reconcile' : FIX_TARGET,
          round: round + 1,
        });
        if (legacy)
          await db.execute(
            sql`update task_events set payload = payload - 'sourceStepId' where task_id = ${w.taskId} and event_type = 'validation.recheck_requested'`,
          );
      }
      const events = await eventTypes(w.taskId);
      expect(events.filter((type) => type === 'validation.recheck_requested')).toHaveLength(2);
      expect(events.filter((type) => type === 'fix_loop.started')).toHaveLength(1);
      expect(events.filter((type) => type === 'step.done')).toHaveLength(2);
      // Once the ordinary fix budget is exhausted, the same output parks at its existing gate.
      await db
        .insert(schema.taskEvents)
        .values({ taskId: w.taskId, eventType: 'fix_loop.started', payload: { round: 99 } });
      const output = {
        runtimeChanged: true,
        verdict: 'ISSUES_FOUND',
        issues: [{ severity: 'high', file: 'a.ts', description: 'still blocking' }],
      };
      const row = await makeRow(w.taskId, { stepId: validateId, round: 3, status: 'done', output });
      await db
        .update(schema.tasks)
        .set({ currentStepId: validateId, currentRound: 3 })
        .where(eq(schema.tasks.id, w.taskId));
      h.adds.length = 0;
      await handleResult(db, { ...ctx, currentRound: 3 }, validateId, {
        status: 'done',
        row,
        output,
      });
      expect(h.adds).toEqual([]);
      expect(await rowOf(row.id)).toMatchObject({ status: 'waiting_form' });
      expect(await eventTypes(w.taskId)).toContain('fix_loop.escalated');
    },
  );
  it.each([
    { later: false, unreadable: false },
    { later: false, unreadable: true },
    { later: true, unreadable: false },
    { later: true, unreadable: true },
  ])(
    'keeps bounded validation routing without an earlier 07c: %j',
    async ({ later, unreadable }) => {
      const w = await lateFixer('08b-test-management', { ddev: false });
      const validateId = '07b-phase-4-validate';
      stepRegistry.override(phase4ValidateStep as StepDefinition);
      const runListSnapshot = [FIX_TARGET, ...w.ctx.runListSnapshot!];
      if (later)
        runListSnapshot.splice(runListSnapshot.indexOf(validateId) + 1, 0, '07c-ddev-reconcile');
      await db
        .update(schema.tasks)
        .set({ currentStepId: validateId, runListSnapshot })
        .where(eq(schema.tasks.id, w.taskId));
      const baseline = await readValidationSnapshot({ db, taskId: w.taskId });
      await mkdir(path.join(w.dir, '.ddev'));
      await writeFile(path.join(w.dir, '.ddev/config.yaml'), 'php_version: "8.4"');
      if (unreadable)
        await db
          .update(schema.taskSteps)
          .set({ output: { worktreePath: path.join(w.dir, 'gone'), baseBranch: 'main' } })
          .where(eq(schema.taskSteps.id, w.setup.id));
      const output = {
        runtimeChanged: true,
        verdict: 'ISSUES_FOUND',
        issues: [
          { severity: 'high', file: '.ddev/config.yaml', description: 'blocking configuration' },
        ],
        validationSnapshot: unreadable ? null : baseline,
      };
      const [row] = await db
        .update(schema.taskSteps)
        .set({ output })
        .where(and(eq(schema.taskSteps.taskId, w.taskId), eq(schema.taskSteps.stepId, validateId)))
        .returning();
      await handleResult(db, { ...w.ctx, currentStepId: validateId, runListSnapshot }, validateId, {
        status: 'done',
        row: row!,
        output,
      });
      expect(await rowOf(row!.id)).toMatchObject({ status: 'waiting_form' });
      const task = await db.query.tasks.findFirst({ where: eq(schema.tasks.id, w.taskId) });
      expect(task).toMatchObject({ status: 'waiting_user' });
      expect(await eventTypes(w.taskId)).toContain('fix_loop.escalated');
      expect(await eventTypes(w.taskId)).not.toContain('validation.recheck_requested');
      expect(h.adds).toEqual([]);
    },
  );
  it.each(['08b-test-management', '08a-browser-verify'])(
    'revalidates actual edits after a successful %s without spending a fix round',
    async (source) => {
      const w = await lateFixer(source);
      await writeFile(path.join(w.dir, 'a.test.ts'), 'test("new test", () => {});');
      await w.hand();
      expect(h.adds.at(-1)?.data).toMatchObject({ stepId: '07c-ddev-reconcile', round: 1 });
      const events = await db.query.taskEvents.findMany({
        where: eq(schema.taskEvents.taskId, w.taskId),
      });
      expect(
        events.find((e) => e.eventType === 'validation.recheck_requested')?.payload,
      ).toMatchObject({
        round: 1,
        affectedFiles: ['a.test.ts'],
        resumeStepId: source === '08b-test-management' ? '08-phase-5-verify' : '10-gate-3-commit',
      });
      expect(await eventTypes(w.taskId)).not.toContain('fix_loop.requested');

      // 07c's existing no-drift skip still advances to 07b; the persisted return address
      // survives a new context (as on worker recovery), and never dispatches the tester twice.
      const reconciled = await makeRow(w.taskId, {
        stepId: '07c-ddev-reconcile',
        status: 'skipped',
        round: 1,
      });
      const recovered = ctxFor(w.taskId, {
        ...w.ctx,
        currentStepId: reconciled.stepId,
        currentRound: 1,
      });
      await handleResult(db, recovered, reconciled.stepId, { status: 'skipped', row: reconciled });
      expect(h.adds.at(-1)?.data).toMatchObject({ stepId: '07b-phase-4-validate', round: 1 });
      const validated = await makeRow(w.taskId, {
        stepId: '07b-phase-4-validate',
        status: 'done',
        round: 1,
        output: { validationSnapshot: await readValidationSnapshot({ db, taskId: w.taskId }) },
      });
      await handleResult(db, { ...recovered, currentStepId: validated.stepId }, validated.stepId, {
        status: 'done',
        row: validated,
        output: validated.output,
      });
      expect(h.adds.at(-1)?.data).toMatchObject({
        stepId: source === '08b-test-management' ? '08-phase-5-verify' : '10-gate-3-commit',
        round: 1,
      });
    },
  );

  it('hands off revalidation when a skipped 08b already changed files', async () => {
    const w = await lateFixer();
    await writeFile(path.join(w.dir, 'a.test.ts'), 'test("new", () => {});');
    const [row] = await db
      .update(schema.taskSteps)
      .set({ status: 'skipped' })
      .where(eq(schema.taskSteps.id, w.row.id))
      .returning();
    await handleResult(db, w.ctx, row!.stepId, { status: 'skipped', row: row! });
    expect(h.adds.at(-1)?.data).toMatchObject({ stepId: '07c-ddev-reconcile', round: 1 });
    expect(await eventTypes(w.taskId)).toContain('validation.recheck_requested');
    expect(await eventTypes(w.taskId)).not.toContain('fix_loop.started');
  });

  it('names the revalidation hand-off site when a Retry took only the source row', async () => {
    const w = await lateFixer();
    await writeFile(path.join(w.dir, 'a.test.ts'), 'test("new", () => {});');
    afterEpochCheck(async () => {
      await db
        .update(schema.taskSteps)
        .set({ status: 'pending' })
        .where(eq(schema.taskSteps.id, w.row.id));
    });
    await w.hand();
    expect(h.adds).toEqual([]);
    expect(handoffLines()).toEqual([
      expect.objectContaining({
        level: 'info',
        fields: expect.objectContaining({ site: 'revalidation_target', reason: 'row_reset' }),
      }),
    ]);
  });

  it('revalidates a non-DDEV custom type through 07b without adding an off-list step', async () => {
    const w = await lateFixer('08b-test-management', { ddev: false });
    await writeFile(path.join(w.dir, 'a.ts'), 'export const a = 3;');
    await w.hand();
    expect(h.adds.at(-1)?.data).toMatchObject({ stepId: '07b-phase-4-validate', round: 1 });
  });

  it.each(['11-phase-8-learning', '11d-skill-sync'])(
    'does not recheck non-code/test edits from %s in a list without a commit gate',
    async (source) => {
      const w = await lateFixer(source, { commit: false });
      const runListSnapshot = [...w.ctx.runListSnapshot!, source];
      await writeFile(path.join(w.dir, 'knowledge.md'), 'learning');
      await handleResult(db, { ...w.ctx, runListSnapshot }, source, {
        status: 'done',
        row: w.row,
        output: {},
      });
      expect(await eventTypes(w.taskId)).not.toContain('validation.recheck_requested');
    },
  );

  it('does not recheck a code/test editor placed after the commit gate', async () => {
    const w = await lateFixer();
    const runListSnapshot = ['07b-phase-4-validate', '10-gate-3-commit', '08b-test-management'];
    await writeFile(path.join(w.dir, 'a.ts'), 'export const a = 3;');
    await handleResult(db, { ...w.ctx, runListSnapshot }, w.row.stepId, {
      status: 'done',
      row: w.row,
      output: {},
    });
    expect(await eventTypes(w.taskId)).not.toContain('validation.recheck_requested');
  });

  it('falls back to 07b for a pinned old-order run list instead of looping at 07c', async () => {
    const w = await lateFixer();
    const runListSnapshot = [
      '07b-phase-4-validate',
      '07c-ddev-reconcile',
      '08b-test-management',
      '08-phase-5-verify',
      '10-gate-3-commit',
    ];
    await db.update(schema.tasks).set({ runListSnapshot }).where(eq(schema.tasks.id, w.taskId));
    await writeFile(path.join(w.dir, 'a.ts'), 'export const a = 3;');
    await handleResult(db, { ...w.ctx, runListSnapshot }, w.row.stepId, {
      status: 'done',
      row: w.row,
      output: {},
    });
    expect(h.adds.at(-1)?.data).toMatchObject({ stepId: '07b-phase-4-validate', round: 1 });
    const row = await makeRow(w.taskId, {
      stepId: '07b-phase-4-validate',
      status: 'done',
      round: 1,
      output: { validationSnapshot: await readValidationSnapshot({ db, taskId: w.taskId }) },
    });
    await handleResult(
      db,
      { ...w.ctx, runListSnapshot, currentRound: 1, currentStepId: row.stepId },
      row.stepId,
      { status: 'done', row, output: row.output },
    );
    expect(h.adds.at(-1)?.data).toMatchObject({ stepId: '08-phase-5-verify', round: 1 });
  });

  it('a missing insight destination fails the handoff step and leaves it retryable', async () => {
    const stepId = '08e-insights-triage';
    stepRegistry.override(stub(stepId, 9));
    const runListSnapshot = ['08-phase-5-verify', stepId, '10-gate-3-commit'];
    const taskId = await makeTask({ currentStepId: stepId, runListSnapshot });
    const row = await makeRow(taskId, { stepId, status: 'done' });
    const continuation = {
      version: 1,
      kind: 'insight_revise',
      batchId: 'batch',
      sourceStepRow: row.id,
      generation: 0,
      round: 1,
    } as const;
    await handleResult(db, ctxFor(taskId, { currentStepId: stepId, runListSnapshot }), stepId, {
      status: 'revise',
      row,
      sourceStepId: stepId,
      targetStepId: '08-phase-5-verify',
      continuation,
    });
    expect(await rowOf(row.id)).toMatchObject({
      status: 'failed',
      errorMessage: expect.stringContaining('run list'),
    });
    expect((await db.query.tasks.findFirst({ where: eq(schema.tasks.id, taskId) }))?.status).toBe(
      'failed',
    );
    expect(h.adds).toEqual([]);
    expect(await resetStepAndDownstream(db, taskId, stepId, 0, E)).toMatchObject({
      newEpoch: E + 1,
    });
    expect(await rowOf(row.id)).toMatchObject({ status: 'pending', rerunGeneration: 1 });
  });

  it('a refused insight selection fails its existing preflight row before any editor dispatch', async () => {
    const stepId = '08e-insights-triage';
    stepRegistry.override(stub(stepId, 9));
    const runListSnapshot = ['08-phase-5-verify', stepId];
    await db
      .insert(schema.taskTypeDefinitions)
      .values({
        slug: TYPE,
        displayName: TYPE,
        runListStrategy: 'static',
        source: 'admin',
        stepIds: runListSnapshot,
      })
      .onConflictDoNothing();
    const [repo] = await db
      .insert(schema.repositories)
      .values({ userId, name: 'preflight', source: 'local_path', localPath: '/tmp' })
      .returning();
    const taskId = await makeTask({
      type: TYPE,
      repositoryId: repo!.id,
      currentStepId: stepId,
      runListSnapshot,
    });
    const row = await makeRow(taskId, {
      stepId,
      status: 'waiting_form',
      formValues: { selectedInsights: ['one'] },
    });
    try {
      await processTaskJob({
        name: TASK_JOB_NAMES.ADVANCE_STEP,
        data: { taskId, userId, stepId, round: 0, epoch: E },
        opts: {},
        attemptsMade: 0,
      } as unknown as Parameters<typeof processTaskJob>[0]);
      expect(await rowOf(row.id)).toMatchObject({
        status: 'failed',
        errorMessage: expect.stringContaining('run list'),
      });
      expect(h.adds).toEqual([]);
    } finally {
      await db.delete(schema.tasks).where(eq(schema.tasks.id, taskId));
      await db.delete(schema.repositories).where(eq(schema.repositories.id, repo!.id));
      await db.delete(schema.taskTypeDefinitions).where(eq(schema.taskTypeDefinitions.slug, TYPE));
    }
  });

  it.each([TASK_JOB_NAMES.ADVANCE_STEP, TASK_JOB_NAMES.START])(
    'refuses a first-entry insight preset before writer selection or any CLI invocation via %s',
    async (jobName) => {
      const stepId = '08e-insights-triage';
      let writerSelections = 0;
      const selectAgents = async () => {
        writerSelections++;
        return [];
      };
      const apply = vi.fn(async () => ({}));
      stepRegistry.override({
        ...stub(stepId, 9),
        form: () => ({
          title: 'Insights',
          fields: [
            {
              type: 'multi-select',
              id: 'selectedInsights',
              label: 'Select',
              options: [{ value: 'one', label: 'One' }],
            },
          ],
        }),
        agentMining: { requiredCapabilities: ['tool_use', 'file_write'], selectAgents },
        apply,
      });
      const runListSnapshot =
        jobName === TASK_JOB_NAMES.START ? [stepId] : ['08-phase-5-verify', stepId];
      await db
        .insert(schema.taskTypeDefinitions)
        .values({
          slug: TYPE,
          displayName: TYPE,
          runListStrategy: 'static',
          source: 'admin',
          stepIds: runListSnapshot,
        })
        .onConflictDoNothing();
      const [repo] = await db
        .insert(schema.repositories)
        .values({ userId, name: 'preset preflight', source: 'local_path', localPath: '/tmp' })
        .returning();
      const taskId = await makeTask({
        type: TYPE,
        status: jobName === TASK_JOB_NAMES.START ? 'queued' : 'running',
        repositoryId: repo!.id,
        currentStepId: stepId,
        runListSnapshot,
        autoContinue: true,
        preAnswers: { [stepId]: { selectedInsights: ['one'] } },
      });
      try {
        // Neither the job nor a step row supplies the selection; advanceStep must resolve the preset.
        await processTaskJob({
          name: jobName,
          data: { taskId, userId, stepId, round: 0, epoch: E },
          opts: {},
          attemptsMade: 0,
        } as unknown as Parameters<typeof processTaskJob>[0]);
        expect(writerSelections).toBe(0);
        expect(apply).not.toHaveBeenCalled();
        const row = await db.query.taskSteps.findFirst({
          where: and(eq(schema.taskSteps.taskId, taskId), eq(schema.taskSteps.stepId, stepId)),
        });
        expect(row).toMatchObject({
          status: 'failed',
          errorMessage: expect.stringContaining('run list'),
        });
        expect(
          (await db.query.tasks.findFirst({ where: eq(schema.tasks.id, taskId) }))?.status,
        ).toBe('failed');
        expect(
          await db.query.cliInvocations.findMany({
            where: eq(schema.cliInvocations.taskId, taskId),
          }),
        ).toEqual([]);
        expect(
          await db.query.taskStepAgentMinings.findMany({
            where: eq(schema.taskStepAgentMinings.taskStepId, row!.id),
          }),
        ).toEqual([]);
        expect(await eventTypes(taskId)).not.toContain('insight.batch');
        expect(h.adds).toEqual([]);
        expect(await resetStepAndDownstream(db, taskId, stepId, 0, E)).toMatchObject({
          newEpoch: E + 1,
        });
        expect(await rowOf(row!.id)).toMatchObject({ status: 'pending', rerunGeneration: 1 });
      } finally {
        await db.delete(schema.tasks).where(eq(schema.tasks.id, taskId));
        await db.delete(schema.repositories).where(eq(schema.repositories.id, repo!.id));
        await db
          .delete(schema.taskTypeDefinitions)
          .where(eq(schema.taskTypeDefinitions.slug, TYPE));
      }
    },
  );

  it.each([TASK_JOB_NAMES.ADVANCE_STEP, TASK_JOB_NAMES.START])(
    'ON validates only writer dispatches after skip via %s',
    async (jobName) => {
      const stepId = '08e-insights-triage';
      const runListSnapshot = [stepId];
      await db
        .insert(schema.taskTypeDefinitions)
        .values({
          slug: TYPE,
          displayName: TYPE,
          runListStrategy: 'static',
          source: 'admin',
          stepIds: runListSnapshot,
        })
        .onConflictDoNothing();
      const [repo] = await db
        .insert(schema.repositories)
        .values({ userId, name: 'auto preflight', source: 'local_path', localPath: '/tmp' })
        .returning();
      try {
        for (const mode of ['skip', 'classify', 'writer'] as const) {
          const taskId = await makeTask({
            type: TYPE,
            status: jobName === TASK_JOB_NAMES.START ? 'queued' : 'running',
            repositoryId: repo!.id,
            currentStepId: stepId,
            runListSnapshot,
            autoActOnInsights: true,
            autoContinue: true,
          });
          // Synthetic dispatches exercise both waves without a provider or sandbox.
          vi.stubEnv('HAIVE_TEST_BYPASS_LLM', '1');
          stepRegistry.override({
            ...stub(stepId, 9),
            shouldRun: () => mode !== 'skip',
            form: () => ({ title: 'Automatic triage', fields: [], autoSubmit: true }),
            agentMining: {
              requiredCapabilities: [],
              selectAgents: async () =>
                mode === 'writer'
                  ? [
                      {
                        agentId: 'implementer-batch',
                        agentTitle: 'Writer',
                        roleKey: 'implementer',
                        prompt: 'Write',
                      },
                    ]
                  : [],
            },
          });
          await processTaskJob({
            name: jobName,
            data: { taskId, userId, stepId, round: 0, epoch: E },
            opts: {},
            attemptsMade: 0,
          } as never);
          const row = await db.query.taskSteps.findFirst({
            where: and(eq(schema.taskSteps.taskId, taskId), eq(schema.taskSteps.stepId, stepId)),
          });
          expect(row).toMatchObject(
            mode === 'writer'
              ? { status: 'failed', errorMessage: expect.stringContaining('run list') }
              : { status: mode === 'skip' ? 'skipped' : 'done' },
          );
          expect(
            await db.query.cliInvocations.findMany({
              where: eq(schema.cliInvocations.taskId, taskId),
            }),
          ).toEqual([]);
          await db.delete(schema.tasks).where(eq(schema.tasks.id, taskId));
          h.adds.length = 0;
        }
      } finally {
        vi.unstubAllEnvs();
        await db.delete(schema.tasks).where(eq(schema.tasks.repositoryId, repo!.id));
        await db.delete(schema.repositories).where(eq(schema.repositories.id, repo!.id));
        await db
          .delete(schema.taskTypeDefinitions)
          .where(eq(schema.taskTypeDefinitions.slug, TYPE));
      }
    },
  );
  it('an unreadable insight handoff snapshot fails the source step with ordinary Retry guidance', async () => {
    const stepId = '08e-insights-triage';
    stepRegistry.override({ ...stub(stepId, 9), editsCodeOrTests: true });
    stepRegistry.override(stub('08c-code-review', 8));
    const runListSnapshot = [
      '07b-phase-4-validate',
      '08-phase-5-verify',
      '08c-code-review',
      stepId,
      '10-gate-3-commit',
    ];
    const taskId = await makeTask({ currentStepId: stepId, runListSnapshot });
    const row = await makeRow(taskId, { stepId, status: 'running' });
    const stepCtx = {
      db,
      taskId,
      taskStepId: row.id,
      userId,
      epoch: E,
      round: 0,
      rerunGeneration: 0,
      throwIfCancelled() {},
    } as unknown as import('../src/step-engine/step-definition.js').StepContext;
    const intent = await ensureInsightIntent(stepCtx, [
      {
        id: 'one',
        legacyId: 'i-1',
        identity: 'a.ts::one',
        title: 'One',
        location: 'a.ts',
        description: 'Detail',
        sourceStep: 'review',
        picked: false,
      },
    ]);
    const outcome = await appendInsightBatch(stepCtx, {
      ...intent,
      stage: 'outcome',
      items: intent.items.map((i) => ({ ...i, outcome: 'applied', changes: ['Changed a.ts'] })),
    });
    const continuation = continuationForOutcome(outcome, 0)!;
    const [source] = await db
      .update(schema.taskSteps)
      .set({ status: 'done', output: { continuation } })
      .where(eq(schema.taskSteps.id, row.id))
      .returning();
    await makeRow(taskId, {
      stepId: '07b-phase-4-validate',
      status: 'done',
      output: { validationSnapshot: { 'a.ts': 'before' } },
    });
    vi.spyOn(validationSnapshots, 'readValidationSnapshot').mockResolvedValue(null);
    await handleResult(db, ctxFor(taskId, { currentStepId: stepId, runListSnapshot }), stepId, {
      status: 'revise',
      row: source!,
      sourceStepId: stepId,
      targetStepId: '08-phase-5-verify',
      continuation,
    });
    expect(await rowOf(row.id)).toMatchObject({
      status: 'failed',
      errorMessage: new ValidationSnapshotError().message,
    });
    expect((await db.query.tasks.findFirst({ where: eq(schema.tasks.id, taskId) }))?.status).toBe(
      'failed',
    );
    expect(h.adds).toEqual([]);
    expect(await eventTypes(taskId)).not.toContain('insight.continuation');
    expect(await eventTypes(taskId)).not.toContain('validation.recheck_requested');
  });

  it('refuses an unreadable final change rather than assuming 08b made no edits', async () => {
    const w = await lateFixer();
    await db
      .update(schema.taskSteps)
      .set({ output: { worktreePath: path.join(w.dir, 'gone'), baseBranch: 'main' } })
      .where(eq(schema.taskSteps.id, w.setup.id));
    await w.hand();
    const row = await db.query.taskSteps.findFirst({ where: eq(schema.taskSteps.id, w.row.id) });
    expect(row).toMatchObject({
      status: 'failed',
      errorMessage: expect.stringContaining('Cannot snapshot final changes'),
    });
    const task = await db.query.tasks.findFirst({ where: eq(schema.tasks.id, w.taskId) });
    // finishFailedStep is the existing hand-off convention: a failed step also fails its task.
    expect(task?.status).toBe('failed');
    expect(h.adds).toEqual([]);
    expect(await eventTypes(w.taskId)).not.toContain('validation.recheck_requested');
  });

  it('rolls back the revalidation pointer when its durable return-address write fails', async () => {
    const w = await lateFixer();
    await writeFile(path.join(w.dir, 'a.test.ts'), 'test("new test", () => {});');
    await db.execute(sql`create function f4_refuse_recheck() returns trigger language plpgsql as $$
      begin
        if NEW.event_type = 'validation.recheck_requested' then raise exception 'recheck event refused'; end if;
        return NEW;
      end $$`);
    await db.execute(
      sql`create trigger f4_refuse_recheck before insert on task_events for each row execute function f4_refuse_recheck()`,
    );
    try {
      await expect(w.hand()).rejects.toThrow();
      const task = await db.query.tasks.findFirst({ where: eq(schema.tasks.id, w.taskId) });
      expect(task).toMatchObject({ currentStepId: '08b-test-management', currentRound: 0 });
      expect(h.adds).toEqual([]);
      expect(await eventTypes(w.taskId)).not.toContain('validation.recheck_requested');
    } finally {
      await db.execute(sql`drop trigger f4_refuse_recheck on task_events`);
      await db.execute(sql`drop function f4_refuse_recheck()`);
    }
  });

  it('hands off no revalidation and records no request after a Retry takes the source', async () => {
    const w = await lateFixer();
    await writeFile(path.join(w.dir, 'a.test.ts'), 'test("new test", () => {});');
    afterEpochCheck(async () => {
      await db
        .update(schema.taskSteps)
        .set({ status: 'pending' })
        .where(eq(schema.taskSteps.id, w.row.id));
      await db
        .update(schema.tasks)
        .set({ orchestrationEpoch: E + 1 })
        .where(eq(schema.tasks.id, w.taskId));
    });
    await w.hand();
    expect(h.adds).toEqual([]);
    expect(await eventTypes(w.taskId)).not.toContain('validation.recheck_requested');
  });

  const ROW_TAKEN: { reason: string; status: StepRow['status']; what: string }[] = [
    {
      reason: 'row_reset',
      status: 'pending',
      what: 'a Retry reset the row and has not moved the epoch yet',
    },
    { reason: 'row_skipped', status: 'skipped', what: 'a Skip took the row' },
    {
      reason: 'row_stopped',
      status: 'failed',
      what: 'a Stop, a cancel or the pass itself failed the row',
    },
  ];

  describe.each(ROW_SITES)('$name: the pass lost its row', (site) => {
    it.each(ROW_TAKEN)('$reason (info): $what', async ({ reason, status }) => {
      const c = await open(site);
      await setRow(c, { status });
      await hand(site, c);
      await expectReturned(site, c);
      expect(await parkedAt(c)).toBeNull();
      expectLost(site, c, {
        level: 'info',
        reason,
        rowStatus: status,
        taskStatus: 'running',
        taskEpoch: E,
      });
    });
  });

  interface TaskCause {
    reason: string;
    what: string;
    seen: { taskStatus: string; taskEpoch: number };
    land: (c: Case) => Promise<unknown>;
    /** After the pass's epoch check, not before it: the epoch check would have dropped the result. */
    afterCheck: boolean;
    events: string[];
  }
  const TASK_CAUSES: TaskCause[] = [
    {
      reason: 'task_failed',
      what: 'a Stop failed the task without moving the epoch',
      seen: { taskStatus: 'failed', taskEpoch: E },
      land: stopTask,
      afterCheck: false,
      events: [],
    },
    {
      reason: 'task_completed',
      what: 'the task completed',
      seen: { taskStatus: 'completed', taskEpoch: E },
      land: (c) => setTask(c, { status: 'completed', completedAt: new Date() }),
      afterCheck: false,
      events: [],
    },
    {
      reason: 'task_cancelled',
      what: 'a Cancel landed after the epoch check, and moved the epoch with it',
      seen: { taskStatus: 'cancelled', taskEpoch: E + 1 },
      land: (c) => markTaskCancelled(db, c.taskId),
      afterCheck: true,
      events: ['task.cancelled'],
    },
    {
      reason: 'epoch_moved',
      what: 'a Retry landed after the epoch check',
      seen: { taskStatus: 'running', taskEpoch: E + 1 },
      land: (c) => setTask(c, { orchestrationEpoch: E + 1 }),
      afterCheck: true,
      events: [],
    },
  ];

  describe.each(TASK_SITES)('$name: the pass lost its task', (site) => {
    it.each(TASK_CAUSES)('$reason (info): $what', async (cause) => {
      const c = await open(site);
      if (cause.afterCheck) afterEpochCheck(() => cause.land(c));
      else await cause.land(c);
      await hand(site, c);
      await expectReturned(site, c, ...cause.events);
      expect((await parkedAt(c)) !== null).toBe(site.parks);
      expectLost(site, c, {
        level: 'info',
        reason: cause.reason,
        rowStatus: site.row.status,
        ...cause.seen,
      });
    });
  });

  it.each([undefined, E])(
    'keeps an ended task unchanged when failure is requested at epoch %s',
    async (epoch) => {
      for (const status of ['failed', 'cancelled', 'completed'] as const) {
        const taskId = await makeTask({
          status,
          errorMessage: 'original failure',
          completedAt: new Date('2026-11-01T00:00:00Z'),
        });
        const read = () => db.query.tasks.findFirst({ where: eq(schema.tasks.id, taskId) });
        const before = await read();
        expect(await markTaskFailed(db, taskId, 'late failure', epoch)).toBe(false);
        expect(await read()).toEqual(before);
        expect(await eventTypes(taskId)).toEqual([]);
      }
    },
  );

  describe('a row or task that is gone, or a loss nothing explains (warn)', () => {
    it('waiting_form_row -> task_gone: the task was deleted after the epoch check, its row with it', async () => {
      const c = await open(WAITING_FORM_ROW);
      afterEpochCheck(() => deleteTask(c));
      await hand(WAITING_FORM_ROW, c);
      expectLost(WAITING_FORM_ROW, c, { level: 'warn', reason: 'task_gone' });
      expect(h.adds).toEqual([]);
    });

    it('waiting_cli_row -> task_gone: the task was deleted after the epoch check, its row with it', async () => {
      const c = await open(WAITING_CLI_ROW);
      afterEpochCheck(() => deleteTask(c));
      await hand(WAITING_CLI_ROW, c);
      expectLost(WAITING_CLI_ROW, c, { level: 'warn', reason: 'task_gone' });
      expect(h.adds).toEqual([]);
    });

    it('waiting_form_row -> row_gone: the row was deleted, the task is healthy', async () => {
      const c = await open(WAITING_FORM_ROW);
      await db.delete(schema.taskSteps).where(eq(schema.taskSteps.id, c.row.id));
      await hand(WAITING_FORM_ROW, c);
      await expectReturned(WAITING_FORM_ROW, c);
      expectLost(WAITING_FORM_ROW, c, {
        level: 'warn',
        reason: 'row_gone',
        taskStatus: 'running',
        taskEpoch: E,
      });
    });

    it('waiting_form_row -> unexplained: the row and the task are healthy and the write found nothing', async () => {
      const c = await open(WAITING_FORM_ROW);
      refuseWrites(schema.taskSteps);
      await hand(WAITING_FORM_ROW, c);
      await expectReturned(WAITING_FORM_ROW, c);
      expectLost(WAITING_FORM_ROW, c, {
        level: 'warn',
        reason: 'unexplained',
        rowStatus: 'waiting_form',
        taskStatus: 'running',
        taskEpoch: E,
      });
    });

    it('waiting_cli_task -> unexplained: the task is healthy and the write found nothing', async () => {
      const c = await open(WAITING_CLI_TASK);
      refuseWrites(schema.tasks);
      await hand(WAITING_CLI_TASK, c);
      await expectReturned(WAITING_CLI_TASK, c);
      expectLost(WAITING_CLI_TASK, c, {
        level: 'warn',
        reason: 'unexplained',
        taskStatus: 'running',
        taskEpoch: E,
      });
    });
  });

  describe('a dead mark (info)', () => {
    it('waiting_cli_task -> task_dead: the task is dead and nothing else explains the loss', async () => {
      const c = await open(WAITING_CLI_TASK);
      await setTask(c, { deadAt: new Date(), deadReason: 'a step this install does not register' });
      refuseWrites(schema.tasks);
      await hand(WAITING_CLI_TASK, c);
      await expectReturned(WAITING_CLI_TASK, c);
      expectLost(WAITING_CLI_TASK, c, {
        level: 'info',
        reason: 'task_dead',
        taskStatus: 'running',
        taskEpoch: E,
      });
    });
  });

  describe('the reason is the first that applies', () => {
    it('waiting_form_row -> row_stopped: the Stop failed the row and the task', async () => {
      const c = await open(WAITING_FORM_ROW);
      await setRow(c, { status: 'failed' });
      await stopTask(c);
      await hand(WAITING_FORM_ROW, c);
      await expectReturned(WAITING_FORM_ROW, c);
      expectLost(WAITING_FORM_ROW, c, {
        level: 'info',
        reason: 'row_stopped',
        rowStatus: 'failed',
        taskStatus: 'failed',
        taskEpoch: E,
      });
    });

    it('waiting_form_row -> row_reset: the Retry that reset the row has moved the epoch too', async () => {
      const c = await open(WAITING_FORM_ROW);
      await setRow(c, { status: 'pending' });
      afterEpochCheck(() => setTask(c, { orchestrationEpoch: E + 1 }));
      await hand(WAITING_FORM_ROW, c);
      await expectReturned(WAITING_FORM_ROW, c);
      expectLost(WAITING_FORM_ROW, c, {
        level: 'info',
        reason: 'row_reset',
        rowStatus: 'pending',
        taskStatus: 'running',
        taskEpoch: E + 1,
      });
    });
  });

  describe('a diagnostic that cannot be read (warn)', () => {
    const unreadable = new Error('connection terminated');
    const handOffWithUnreadableCause = async () => {
      const c = await open(WAITING_FORM_ROW);
      await setRow(c, { status: 'pending' });
      return c;
    };
    const expectOneUnreadLine = async (c: Case) => {
      await expect(hand(WAITING_FORM_ROW, c)).resolves.toBeUndefined();
      await expectReturned(WAITING_FORM_ROW, c);
      expect(handoffLines()).toEqual([
        {
          level: 'warn',
          fields: {
            err: unreadable,
            taskId: c.taskId,
            stepId: S,
            rowId: c.row.id,
            site: 'waiting_form_row',
            reason: 'read_failed',
            jobEpoch: E,
          },
        },
      ]);
      expect(loudLines()).toHaveLength(1);
    };

    it('waiting_form_row -> read_failed: the task cannot be read after the epoch check', async () => {
      const c = await handOffWithUnreadableCause();
      const read = db.query.tasks.findFirst.bind(db.query.tasks);
      let reads = 0;
      vi.spyOn(db.query.tasks, 'findFirst').mockImplementation(((config: never) =>
        ++reads === 1 ? read(config) : Promise.reject(unreadable)) as never);
      await expectOneUnreadLine(c);
    });

    it('waiting_form_row -> read_failed: the row cannot be read', async () => {
      const c = await handOffWithUnreadableCause();
      vi.spyOn(db.query.taskSteps, 'findFirst').mockRejectedValue(unreadable);
      await expectOneUnreadLine(c);
    });
  });

  describe('a result that is not a lost hand-off logs none', () => {
    it.each(SITES)(
      '$name: a task at a newer epoch drops the result on its one existing line',
      async (site) => {
        const c = await open(site);
        await setTask(c, { orchestrationEpoch: E + 1 });
        await hand(site, c);
        expect(lines).toEqual([
          {
            level: 'info',
            fields: { taskId: c.taskId, stepId: S, status: site.result(c.row).status },
          },
        ]);
        expect(await eventTypes(c.taskId)).toEqual(c.before);
        expect(h.adds).toEqual([]);
      },
    );

    it('fix_target: a target the run list lacks fails the task itself and logs no lost hand-off', async () => {
      const c = await open(FIX_TARGET_SITE);
      await hand(FIX_TARGET_SITE, c);
      expect(handoffLines()).toEqual([]);
      await expectReturned(FIX_TARGET_SITE, c, 'step.loop_back', 'fix_loop.unroutable');
      const [task] = await db.select().from(schema.tasks).where(eq(schema.tasks.id, c.taskId));
      expect(task?.status).toBe('failed');
    });

    const LANDING: {
      name: string;
      site: Site;
      ctx: Partial<ResolvedTaskContext>;
      events: string[];
      queued: number;
    }[] = [
      {
        name: 'waiting_form',
        site: WAITING_FORM_ROW,
        ctx: {},
        events: ['step.waiting_form'],
        queued: 0,
      },
      {
        name: 'waiting_cli',
        site: WAITING_CLI_TASK,
        ctx: {},
        events: ['step.waiting_cli'],
        queued: 0,
      },
      {
        name: 'oscillation',
        site: OSCILLATION_ROW,
        ctx: {},
        events: ['step.loop_back', 'fix_loop.requested', 'fix_loop.oscillation_detected'],
        queued: 0,
      },
      {
        name: 'round_cap',
        site: ROUND_CAP_ROW,
        ctx: {},
        events: ['step.loop_back', 'fix_loop.requested', 'fix_loop.escalated'],
        queued: 0,
      },
      {
        name: 'fix_target',
        site: FIX_TARGET_SITE,
        ctx: { runListSnapshot: [S, FIX_TARGET] },
        events: ['step.loop_back', 'fix_loop.requested', 'fix_loop.started'],
        queued: 1,
      },
    ];
    it.each(LANDING)('$name: a hand-off that lands', async ({ site, ctx, events, queued }) => {
      const c = await open(site, ctx);
      await hand(site, c);
      expect(handoffLines()).toEqual([]);
      expect(loudLines()).toEqual([]);
      expect(await eventTypes(c.taskId)).toEqual([...c.before, ...events].sort());
      expect(h.adds).toHaveLength(queued);
    });
  });

  describe('a waiting_cli park and a reopen that lands while it is written', () => {
    it('parks the row and stamps its wait when nothing overtook it', async () => {
      const c = await open(WAITING_CLI_TASK);
      await hand(WAITING_CLI_TASK, c);
      expect(await rowOf(c.row.id)).toMatchObject({ status: 'waiting_cli' });
      expect(await parkedAt(c)).not.toBeNull();
    });

    it('leaves the reopened row running: a Stop, then a Resume at a new epoch', async () => {
      const c = await open(WAITING_CLI_TASK);
      const peer = createDatabase(url as string);
      try {
        let go!: () => void;
        const gate = new Promise<void>((resolve) => {
          go = resolve;
        });
        let locked!: (pid: number) => void;
        const holder = new Promise<number>((resolve) => {
          locked = resolve;
        });
        // A reopen takes the row first and then the task, as a Resume does.
        const reopen = peer.transaction(async (tx) => {
          await tx
            .update(schema.taskSteps)
            .set({ status: 'running' })
            .where(eq(schema.taskSteps.id, c.row.id));
          const [me] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
          locked(me!.pid);
          await gate;
          await tx
            .update(schema.tasks)
            .set({ orchestrationEpoch: E + 1 })
            .where(eq(schema.tasks.id, c.taskId));
        });
        const pid = await holder;
        const handed = hand(WAITING_CLI_TASK, c);
        try {
          await expect
            .poll(
              async () => {
                const [waiting] = await db.execute<{ n: number }>(
                  sql`select count(*)::int as n from pg_stat_activity
                      where ${pid} = any(pg_blocking_pids(pid))`,
                );
                return waiting!.n;
              },
              { timeout: 5_000, interval: 10 },
            )
            .toBeGreaterThan(0);
        } finally {
          go();
          await reopen;
        }
        await handed;
        expect(await rowOf(c.row.id)).toMatchObject({ status: 'running', waitingStartedAt: null });
        await expectReturned(WAITING_CLI_TASK, c);
        expectLost(WAITING_CLI_TASK, c, {
          level: 'info',
          reason: 'epoch_moved',
          taskStatus: 'running',
          taskEpoch: E + 1,
        });
      } finally {
        await peer.$client.end({ timeout: 5 });
      }
    });

    it('holds the row while it parks, so a reopen that arrives meanwhile lands after it', async () => {
      const c = await open(WAITING_CLI_TASK);
      const peer = createDatabase(url as string);
      let reopen: Promise<unknown> | undefined;
      try {
        // Just before the hand-off writes the row: a reopen, which either lands now or has to wait.
        beforeFirstRowWrite(async () => {
          let pid = 0;
          let landed = false;
          reopen = peer.transaction(async (tx) => {
            const [me] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
            pid = me!.pid;
            await tx
              .update(schema.taskSteps)
              .set({ status: 'running' })
              .where(eq(schema.taskSteps.id, c.row.id));
            await tx
              .update(schema.tasks)
              .set({ orchestrationEpoch: E + 1 })
              .where(eq(schema.tasks.id, c.taskId));
          });
          reopen.then(
            () => (landed = true),
            () => (landed = true),
          );
          await expect
            .poll(
              async () => {
                if (landed) return true;
                const [blocked] = await peer.execute<{ n: number }>(
                  sql`select cardinality(pg_blocking_pids(${pid}::int)) as n`,
                );
                return blocked!.n > 0;
              },
              { timeout: 5_000, interval: 10 },
            )
            .toBe(true);
        });
        await hand(WAITING_CLI_TASK, c);
        await reopen;
        expect(reopen).toBeDefined();
        expect(await rowOf(c.row.id)).toMatchObject({ status: 'running' });
      } finally {
        await peer.$client.end({ timeout: 5 });
      }
    });
  });
});
