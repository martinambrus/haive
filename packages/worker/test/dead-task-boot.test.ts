import { SPEC_ROLES, STEP_ROLE_REGISTRY } from '@haive/shared/step-outputs';
import { readRole } from '../src/step-engine/read-role.js';
import { buildDataEdgePlan } from '@haive/shared/data-edge-plan';
import { dataPortNodes } from '@haive/shared/step-ports';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ExecutionContractError } from '@haive/shared/modularity';
import {
  TASK_START_LOCK_TIMEOUT_MS,
  NEW_WORK_FENCE_LOCK_TIMEOUT_MS,
  createDatabase,
  lockRepositoryTasksKey,
  schema,
  type Database,
  type MergeResolveState,
} from '@haive/database';
import {
  configService,
  lockNewWorkFenceExclusive,
  MERGE_LEFT_OPEN_EVENT,
  TASK_JOB_NAMES,
  type WorkflowType,
} from '@haive/shared';
import {
  handleResult,
  markTaskDead,
  markTaskDeadFromJob,
  processTaskJob,
  reconcileOrphanedSteps,
  resolveFixLoopGate,
} from '../src/queues/task-queue.js';
import {
  DEAD_TASK_REVIVE_RETRY_MS,
  reconcileDeadTasks,
  retryHeldRevivals,
  reviveDeadTask,
  reviveDeadTasks,
  type DeadTaskBootDeps,
  type DeadTaskView,
} from '../src/queues/dead-task-boot.js';
import { redriveStalledTasks } from '../src/queues/stalled-redrive.js';
import { resetStepAndDownstream } from '../src/queues/_step-reset.js';
import type { ResolvedTaskContext } from '../src/queues/run-list.js';
import * as runLists from '../src/queues/run-list.js';
import type { AdvanceStepResult } from '../src/step-engine/index.js';
import { rolePlan } from './replacement-fixtures.js';
import { assertWorkerExecutionContractSupported } from '../src/step-engine/execution-contract-support.js';
import { stepRegistry } from '../src/step-engine/registry.js';
import type { StepDefinition } from '../src/step-engine/step-definition.js';
import {
  FIX_LOOP_TARGET_STEP_ID,
  isFixLoopSuppressed,
} from '../src/step-engine/steps/workflow/_fix-loop.js';

const h = vi.hoisted(() => ({
  db: undefined as unknown,
  release: vi.fn(),
  /** What the task queue was asked to enqueue. */
  adds: [] as { name: string; data: unknown }[],
  /** Each sandbox kill, with what `atKill` read from another connection at that moment. */
  kills: [] as { taskId: string; seen: unknown }[],
  atKill: undefined as ((taskId: string) => Promise<unknown>) | undefined,
}));

vi.mock('@haive/shared/task-claims', async (original) => ({
  ...(await original<object>()),
  requestTaskClaimRelease: h.release,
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
vi.mock('../src/sandbox/sandbox-kill.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/sandbox/sandbox-kill.js')>()),
  killCliSandboxesForTask: async (taskId: string) => {
    h.kills.push({ taskId, seen: await h.atKill?.(taskId) });
    return 0;
  },
}));

const url = process.env.DEAD_TASK_BOOT_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/dead_task_boot_test'))
  throw new Error('Use a dedicated dead_task_boot_test database for dead task boot tests');

const TYPE = 'j4a_dead_boot';
const DYNAMIC = 'fnf136_dead_boot_dynamic';
const LOOP_TYPE = 'fnf137_loop_back';
const A = 'j4a-a';
const B = 'j4a-b';
const REVIEW = 'fnf137-review';
const REVISER = 'fnf137-reviser';
const GONE = 'module.j4a.gone';
const LATER = 'module.j4a.later';
const DEAD_AT = new Date('2026-10-14T08:00:00.000Z');
const DEAD_REASON = `the run list names a step this install does not register: ${GONE}`;

type StepRow = typeof schema.taskSteps.$inferSelect;

function stub(
  id: string,
  index: number,
  workflowType: string = TYPE,
  over: Partial<StepDefinition> = {},
): void {
  stepRegistry.register({
    metadata: {
      id,
      workflowType: workflowType as WorkflowType,
      index,
      title: id,
      description: 'dead-task-boot test stub',
      requiresCli: false,
    },
    async detect() {
      return {};
    },
    form() {
      return { title: id, fields: [] };
    },
    async apply() {
      return {};
    },
    ...over,
  });
}

interface Sent {
  kind: 'start' | 'advance';
  taskId: string;
  stepId?: string;
  round?: number;
  epoch?: number;
}

function recorder(failFor?: string) {
  const sent: Sent[] = [];
  const deps: DeadTaskBootDeps = {
    enqueueStart: async (taskId) => {
      sent.push({ kind: 'start', taskId });
    },
    enqueueAdvance: async (taskId, _userId, stepId, round, epoch) => {
      if (taskId === failFor) throw new Error('queue refused the job');
      sent.push({ kind: 'advance', taskId, stepId, round, epoch });
    },
    redriveRetryDelaysMs: [],
  };
  return { sent, deps };
}

describe.skipIf(!url)('dead tasks at worker boot, on Postgres', () => {
  const EMAIL_INDEX = 'dead-task-boot-test-user';
  let db: Database;
  let userId: string;

  const frozenPins = new Map<string, unknown>();
  const make = async (over: Partial<typeof schema.tasks.$inferInsert> = {}): Promise<string> => {
    const pin = buildDataEdgePlan('static', [
      { executionPath: null, nodes: dataPortNodes(over.runListSnapshot ?? [A, B]) },
    ]);
    const [task] = await db
      .insert(schema.tasks)
      .values({
        userId,
        type: TYPE,
        title: 'dead task boot',
        dataEdgePlan: pin,
        metadata: { anchorRepositoryId: null },
        status: 'running',
        orchestrationEpoch: 3,
        currentStepId: A,
        currentRound: 0,
        runListSnapshot: [A, B],
        ...over,
      })
      .returning({ id: schema.tasks.id });
    frozenPins.set(task!.id, pin);
    return task!.id;
  };
  const makeDead = (over: Partial<typeof schema.tasks.$inferInsert> = {}) =>
    make({ deadAt: DEAD_AT, deadReason: DEAD_REASON, ...over });
  const row = async (
    taskId: string,
    stepId: string,
    status: (typeof schema.taskSteps.$inferInsert)['status'],
    over: Partial<typeof schema.taskSteps.$inferInsert> = {},
  ) => {
    const [made] = await db
      .insert(schema.taskSteps)
      .values({ taskId, stepId, stepIndex: 1, round: 0, title: stepId, status, ...over })
      .returning();
    return made!;
  };
  const run = async (
    taskId: string,
    taskStepId: string | null,
    over: Partial<typeof schema.cliInvocations.$inferInsert> = {},
  ) => {
    const [made] = await db
      .insert(schema.cliInvocations)
      .values({ taskId, taskStepId, mode: 'cli', prompt: 'dead-task-boot', ...over })
      .returning();
    return made!;
  };
  const task = async (id: string) => {
    const [found] = await db.select().from(schema.tasks).where(eq(schema.tasks.id, id));
    return found!;
  };
  const view = async (id: string): Promise<DeadTaskView> => {
    const t = await task(id);
    return {
      id: t.id,
      userId: t.userId,
      epoch: t.orchestrationEpoch,
      currentStepId: t.currentStepId,
      currentRound: t.currentRound,
      deadAt: t.deadAt,
      deadReason: t.deadReason,
    };
  };
  const events = (id: string, type?: string) =>
    db
      .select()
      .from(schema.taskEvents)
      .where(
        type
          ? and(eq(schema.taskEvents.taskId, id), eq(schema.taskEvents.eventType, type))
          : eq(schema.taskEvents.taskId, id),
      )
      .orderBy(asc(schema.taskEvents.createdAt));
  const stepRow = async (id: string) => {
    const [found] = await db.select().from(schema.taskSteps).where(eq(schema.taskSteps.id, id));
    return found!;
  };
  const runOf = async (id: string) => {
    const [found] = await db
      .select()
      .from(schema.cliInvocations)
      .where(eq(schema.cliInvocations.id, id));
    return found!;
  };
  const ctxFor = (
    taskId: string,
    snapshot: string[],
    over: Partial<ResolvedTaskContext> = {},
  ): ResolvedTaskContext => ({
    taskId,
    userId,
    workflowType: TYPE as WorkflowType,
    repoPath: '/tmp',
    workspacePath: '/tmp',
    cliProviderId: null,
    ignoreSavedStepClis: false,
    executionPath: null,
    metadata: null,
    orchestrationEpoch: 3,
    currentStepId: A,
    currentRound: 0,
    status: 'running',
    completedAt: null,
    runListStrategy: 'static',
    runListSnapshot: snapshot,
    fixLoop: null,
    ...over,
  });
  let repositoryId: string;
  const job = (name: string, data: Record<string, unknown>) =>
    ({
      id: randomUUID(),
      name,
      data,
      timestamp: Date.now(),
      moveToDelayed: async () => undefined,
    }) as unknown as Parameters<typeof processTaskJob>[0];
  const mergeDirs: string[] = [];
  /** A directory whose merge is left open, claimed by the task and recorded on a step row of it. */
  const openMerge = async (taskId: string) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'haive-fnf137-merge-'));
    mergeDirs.push(dir);
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'gc.auto=0', ...args],
        { stdio: 'pipe' },
      );
    const commitFile = async (branch: string, text: string) => {
      await writeFile(path.join(dir, 'f.txt'), text);
      git('add', 'f.txt');
      git('commit', '-q', '-m', branch);
    };
    git('init', '-q', '-b', 'main');
    await commitFile('main', 'base\n');
    git('checkout', '-q', '-b', 'feature');
    await commitFile('feature', 'feature\n');
    git('checkout', '-q', 'main');
    await commitFile('main again', 'main\n');
    expect(() => git('merge', 'feature')).toThrow();
    const state: MergeResolveState = {
      mode: 'same-branch',
      phase: 'resolving',
      baseBranch: 'main',
      featureBranch: 'feature',
      mergeDir: dir,
      sandboxMergeDir: dir,
      fixInvocationId: null,
      conflictRetries: 0,
      pendingQuestion: null,
      pushAfterMerge: false,
      merged: false,
      skipReason: null,
      pushed: false,
    };
    const step = await row(taskId, B, 'waiting_cli', { mergeResolveState: state });
    const [claim] = await db
      .insert(schema.mergeDirClaims)
      .values({ mergeDir: dir, taskId, taskStepId: step.id })
      .returning();
    return { dir, step, claim: claim! };
  };
  const expectMergeLeftOpen = async (
    taskId: string,
    merge: Awaited<ReturnType<typeof openMerge>>,
  ) => {
    await expect(access(path.join(merge.dir, '.git', 'MERGE_HEAD'))).resolves.toBeUndefined();
    expect(
      await db
        .select()
        .from(schema.mergeDirClaims)
        .where(eq(schema.mergeDirClaims.mergeDir, merge.dir)),
    ).toEqual([merge.claim]);
    expect((await stepRow(merge.step.id)).mergeResolveState).toEqual(merge.step.mergeResolveState);
    expect(await events(taskId, MERGE_LEFT_OPEN_EVENT)).toHaveLength(0);
    expect(h.adds.map((add) => add.name)).not.toContain(TASK_JOB_NAMES.ABORT_LEFT_MERGE);
  };
  const expectEndedAsDead = async (id: string) => {
    const after = await runOf(id);
    expect(after).toMatchObject({ exitCode: 137, errorMessage: 'cancelled: the task is dead' });
    expect(after.endedAt).toBeInstanceOf(Date);
    expect(after.supersededAt).toBeInstanceOf(Date);
  };

  it('holds a root revival until the same-branch merge settles, then retries it', async () => {
    const merger = await make({ repositoryId });
    const merge = await openMerge(merger);
    await db
      .update(schema.repositories)
      .set({ storagePath: merge.dir })
      .where(eq(schema.repositories.id, repositoryId));
    try {
      const id = await makeDead({ repositoryId });
      const { sent, deps } = recorder();
      expect(await reviveDeadTask(db, await view(id), deps)).toBe('held');
      expect((await task(id)).deadAt).toEqual(DEAD_AT);
      expect(await events(id, 'task.revived')).toEqual([]);
      expect(sent).toEqual([]);
      const other = await makeDead({ repositoryId, worktreePath: merge.dir + '/other' });
      expect(await reviveDeadTask(db, await view(other), deps)).toBe('advance');
      await db
        .update(schema.taskSteps)
        .set({ mergeResolveState: { ...merge.step.mergeResolveState!, phase: 'done' } })
        .where(eq(schema.taskSteps.id, merge.step.id));
      expect(await reviveDeadTasks(db, deps)).toMatchObject({ revived: 1, held: 0 });
      expect((await task(id)).deadAt).toBeNull();
      expect(sent.filter((s) => s.taskId === id)).toHaveLength(1);
    } finally {
      await db
        .update(schema.repositories)
        .set({ storagePath: os.tmpdir() })
        .where(eq(schema.repositories.id, repositoryId));
    }
  });

  beforeAll(async () => {
    db = createDatabase(url as string);
    h.db = db;
    h.atKill = async (taskId) => ({
      deadAt: (await task(taskId)).deadAt,
      openRuns: (
        await db
          .select({ id: schema.cliInvocations.id })
          .from(schema.cliInvocations)
          .where(
            and(eq(schema.cliInvocations.taskId, taskId), isNull(schema.cliInvocations.endedAt)),
          )
      ).length,
    });
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, EMAIL_INDEX));
    const [user] = await db
      .insert(schema.users)
      .values({
        emailEncrypted: 'dead-task-boot-test@test.local',
        emailBlindIndex: EMAIL_INDEX,
        passwordHash: 'not-real',
        role: 'user',
        status: 'active',
        tokenVersion: 0,
      })
      .returning();
    userId = user!.id;
    const [repo] = await db
      .insert(schema.repositories)
      .values({
        userId,
        name: 'dead-task-boot',
        source: 'local_path',
        localPath: os.tmpdir(),
        storagePath: os.tmpdir(),
        status: 'ready',
      })
      .returning();
    repositoryId = repo!.id;
    await db
      .insert(schema.taskTypeDefinitions)
      .values({ slug: TYPE, displayName: TYPE, runListStrategy: 'static', source: 'test' })
      .onConflictDoNothing();
    await db
      .insert(schema.taskTypeDefinitions)
      .values({
        slug: DYNAMIC,
        displayName: DYNAMIC,
        runListStrategy: 'workflow_paths',
        source: 'test',
      })
      .onConflictDoNothing();
    stub(A, 1);
    stub(B, 2);
    stub('j4a-fx-provider', 0, 'module.fx', {
      guardPredicates: { guard: { argsSchema: z.strictObject({}), evaluate: async () => true } },
    });
    stub(FIX_LOOP_TARGET_STEP_ID, 0, LOOP_TYPE);
    stub(REVIEW, 1, LOOP_TYPE, {
      fixLoop: { evaluate: () => ({ blocking: true, diagnosis: 'the review found a defect' }) },
    });
    stub(REVISER, 2, LOOP_TYPE, {
      reviseLoop: { evaluate: () => ({ targetStepId: FIX_LOOP_TARGET_STEP_ID }) },
    });
  });

  afterEach(async () => {
    for (const [id, pin] of frozenPins) {
      const t = await task(id);
      if (t) expect(t.dataEdgePlan).toEqual(pin);
    }
    frozenPins.clear();
  });
  beforeEach(async () => {
    h.adds.length = 0;
    h.kills.length = 0;
    vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');
    await db.delete(schema.tasks).where(eq(schema.tasks.userId, userId));
  });

  afterAll(async () => {
    await Promise.all(mergeDirs.map((dir) => rm(dir, { recursive: true, force: true })));
    await db.delete(schema.tasks).where(eq(schema.tasks.userId, userId));
    await db
      .delete(schema.taskTypeDefinitions)
      .where(inArray(schema.taskTypeDefinitions.slug, [TYPE, DYNAMIC]));
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, EMAIL_INDEX));
    await db.$client.end({ timeout: 5 });
  });

  it.each(['boot recovery', 'dead revival', 'duplicate advance'] as const)(
    'keeps the v3 producer and round ceiling through %s',
    async (action) => {
      const draft = STEP_ROLE_REGISTRY[SPEC_ROLES.draft].legacyStepId;
      const consumer = STEP_ROLE_REGISTRY[SPEC_ROLES.checked].legacyStepId;
      for (const id of [draft, consumer])
        stepRegistry.override({
          metadata: {
            id,
            title: id,
            description: '',
            workflowType: TYPE,
            index: 1,
            requiresCli: false,
          },
          apply: async () => ({}),
        });
      const ids = [draft, consumer, ...(action === 'duplicate advance' ? [B] : [])];
      const pin = buildDataEdgePlan('static', [{ executionPath: null, nodes: dataPortNodes(ids) }]);
      const id = await make({
        runListSnapshot: ids,
        dataEdgePlan: pin,
        currentStepId: consumer,
        ...(action === 'dead revival'
          ? { deadAt: DEAD_AT, deadReason: 'temporarily unavailable' }
          : {}),
      });
      const step = await row(
        id,
        consumer,
        action === 'duplicate advance' ? 'done' : 'waiting_cli',
        { output: {}, endedAt: new Date() },
      );
      await row(id, draft, 'done', { round: 0, output: { spec: 'pinned current round' } });
      await row(id, draft, 'done', { round: 2, output: { spec: 'future decoy' } });
      if (action !== 'duplicate advance') await run(id, step.id, { startedAt: DEAD_AT });
      if (action === 'duplicate advance') {
        const pickup = ctxFor(id, ids, { currentStepId: consumer, dataEdgePlan: pin });
        const result = { status: 'done' as const, row: step, output: {} };
        await handleResult(db, pickup, consumer, result);
        await handleResult(db, pickup, consumer, result);
        expect((await task(id)).currentStepId).toBe(B);
      } else if (action === 'dead revival')
        expect(await reviveDeadTask(db, await view(id), recorder().deps)).toBe('advance');
      else
        await reconcileOrphanedSteps(db, {
          enqueueAdvance: async () => undefined,
          queuedInvocationIds: async () => new Set<string>(),
        });
      expect((await task(id)).dataEdgePlan).toEqual(pin);
      expect(
        await readRole({ db, taskId: id, taskStepId: step.id, round: 0 }, SPEC_ROLES.draft),
      ).toMatchObject({
        state: 'ready',
        producer: { stepId: draft, round: 0 },
        data: { spec: 'pinned current round' },
      });
    },
  );

  it('malformed-pin failure requests release after the terminal transaction returns', async () => {
    const id = await makeDead({ status: 'running' });
    await db
      .update(schema.tasks)
      .set({ dataEdgePlan: { version: 3 } })
      .where(eq(schema.tasks.id, id));
    frozenPins.set(id, { version: 3 });
    h.release.mockClear();
    const committed = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let returned = false;
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
      const result = await transaction(...args);
      if (result === true) {
        committed.resolve();
        await finish.promise;
        returned = true;
      }
      return result;
    });
    const observations: unknown[] = [];
    h.release.mockImplementation((pool, taskId) => observations.push({ pool, taskId, returned }));
    const pending = reviveDeadTasks(db, recorder().deps);
    try {
      await committed.promise;
      expect((await task(id)).status).toBe('failed');
      expect(h.release).not.toHaveBeenCalled();
      finish.resolve();
      await pending;
      expect(observations).toEqual([{ pool: db, taskId: id, returned: true }]);
    } finally {
      finish.resolve();
      await pending;
      spy.mockRestore();
      h.release.mockReset();
    }
  });

  it.each(['running', 'failed'] as const)(
    'fails a permanently malformed data pin once from %s instead of keeping the revival timer alive',
    async (status) => {
      const id = await makeDead({ status });
      await db
        .update(schema.tasks)
        .set({ dataEdgePlan: { version: 3 } })
        .where(eq(schema.tasks.id, id));
      frozenPins.set(id, { version: 3 });
      const { deps, sent } = recorder();
      expect(await reviveDeadTasks(db, deps)).toEqual({ revived: 0, held: 0, failed: 1 });
      expect(await task(id)).toMatchObject({ status: 'failed', deadAt: null });
      expect(await reviveDeadTasks(db, deps)).toEqual({ revived: 0, held: 0, failed: 0 });
      expect(await events(id, 'task.failed')).toHaveLength(1);
      await reconcileDeadTasks(db, deps);
      expect(await events(id, 'task.failed')).toHaveLength(1);
      expect(sent).toHaveLength(0);
    },
  );

  it.each(['data', 'derived'] as const)(
    'finishes %s malformed-pin cleanup on the next boot after the run write fails',
    async (kind) => {
      const id = await makeDead({
        ...(kind === 'data'
          ? { dataEdgePlan: { version: 3 } }
          : { derivedRunPlan: { version: 2 } }),
      });
      if (kind === 'data') frozenPins.set(id, { version: 3 });
      const open = await run(id, null);
      const { deps, sent } = recorder();
      await db.execute(sql`CREATE FUNCTION reject_malformed_pin_cleanup() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected run cleanup failure'; END $$`);
      await db.execute(sql`CREATE TRIGGER reject_malformed_pin_cleanup BEFORE UPDATE ON cli_invocations
        FOR EACH ROW EXECUTE FUNCTION reject_malformed_pin_cleanup()`);
      try {
        await expect(reviveDeadTasks(db, deps)).rejects.toThrow();
        expect(await task(id)).toMatchObject({
          status: 'failed',
          deadAt: null,
          orchestrationEpoch: 4,
        });
        expect(await runOf(open.id)).toMatchObject({ endedAt: null, supersededAt: null });
      } finally {
        await db.execute(sql`DROP TRIGGER reject_malformed_pin_cleanup ON cli_invocations`);
        await db.execute(sql`DROP FUNCTION reject_malformed_pin_cleanup()`);
      }
      await reconcileDeadTasks(db, deps);
      await expectEndedAsDead(open.id);
      expect(await events(id, 'task.failed')).toHaveLength(1);
      expect(await task(id)).toMatchObject({
        status: 'failed',
        deadAt: null,
        orchestrationEpoch: 4,
      });
      expect(sent).toHaveLength(0);
    },
  );

  it('the revival retry pass also finishes failed malformed-pin tasks with open runs', async () => {
    const id = await make({ status: 'failed', dataEdgePlan: { version: 3 } });
    frozenPins.set(id, { version: 3 });
    const open = await run(id, null);
    const { deps } = recorder();
    await reviveDeadTasks(db, deps);
    await expectEndedAsDead(open.id);
    expect(await events(id, 'task.failed')).toHaveLength(0);
    expect((await task(id)).orchestrationEpoch).toBe(3);
  });

  describe('a dead task whose run list resolves again', () => {
    const CASES = [
      { status: 'queued', current: null, row: null, job: 'start' },
      { status: 'running', current: A, row: null, job: 'advance' },
      {
        status: 'waiting_user',
        current: A,
        row: { status: 'waiting_form', waitingStartedAt: null, formValues: { ok: true } },
        job: 'advance',
      },
      {
        status: 'waiting_user',
        current: A,
        row: { status: 'waiting_form', waitingStartedAt: DEAD_AT, formValues: null },
        job: 'none',
      },
      {
        status: 'paused',
        current: A,
        row: { status: 'waiting_form', waitingStartedAt: null, formValues: { ok: true } },
        job: 'none',
      },
      { status: 'created', current: null, row: null, job: 'none' },
      {
        status: 'waiting_pr',
        current: A,
        row: { status: 'waiting_form', waitingStartedAt: null, formValues: { ok: true } },
        job: 'advance',
      },
      {
        status: 'waiting_pr',
        current: A,
        row: { status: 'waiting_form', waitingStartedAt: DEAD_AT, formValues: null },
        job: 'none',
      },
      { status: 'failed', current: A, row: { status: 'failed' }, job: 'none' },
    ] as const;

    it.each(CASES)('is revived from $status and gets the $job job', async (c) => {
      const id = await makeDead({ status: c.status, currentStepId: c.current, currentRound: 1 });
      if (c.row) await row(id, A, c.row.status, { round: 1, ...c.row });
      const { sent, deps } = recorder();

      await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({ revived: 1 });

      const t = await task(id);
      expect(t).toMatchObject({
        deadAt: null,
        deadReason: null,
        status: c.status,
        orchestrationEpoch: 4,
        currentStepId: c.current,
        currentRound: 1,
      });
      const expected: Sent[] =
        c.job === 'start'
          ? [{ kind: 'start', taskId: id }]
          : c.job === 'advance'
            ? [{ kind: 'advance', taskId: id, stepId: A, round: 1, epoch: 4 }]
            : [];
      expect(sent).toEqual(expected);
      const revived = await events(id, 'task.revived');
      expect(revived).toHaveLength(1);
      expect(revived[0]?.payload).toMatchObject({ epoch: 4, action: c.job });
    });

    it('walks a finished step on without writing a second step.done or touching its row', async () => {
      const id = await makeDead();
      const done = await row(id, A, 'done', {
        output: { kept: true },
        endedAt: DEAD_AT,
        updatedAt: DEAD_AT,
      });
      await db
        .insert(schema.taskEvents)
        .values({ taskId: id, taskStepId: done.id, eventType: 'step.done', payload: {} });
      const { sent, deps } = recorder();

      await reconcileDeadTasks(db, deps);

      expect(sent).toEqual([{ kind: 'advance', taskId: id, stepId: A, round: 0, epoch: 4 }]);
      expect(await stepRow(done.id)).toEqual(done);
      expect(await events(id, 'step.done')).toHaveLength(1);
    });

    it('leaves a saved answer and the park marker as they were', async () => {
      const answered = await makeDead({ status: 'waiting_user' });
      const answeredRow = await row(answered, A, 'waiting_form', {
        waitingStartedAt: null,
        formValues: { picked: 'x' },
        updatedAt: DEAD_AT,
      });
      const awaiting = await makeDead({ status: 'waiting_user', currentStepId: B });
      const awaitingRow = await row(awaiting, B, 'waiting_form', {
        waitingStartedAt: DEAD_AT,
        updatedAt: DEAD_AT,
      });
      const { deps } = recorder();

      await reconcileDeadTasks(db, deps);

      expect(await stepRow(answeredRow.id)).toEqual(answeredRow);
      expect(await stepRow(awaitingRow.id)).toEqual(awaitingRow);
    });

    it('is revived once the step it names is registered again, and not before', async () => {
      const id = await makeDead({ runListSnapshot: [A, LATER] });
      const before = await task(id);
      const first = recorder();

      await expect(reconcileDeadTasks(db, first.deps)).resolves.toMatchObject({
        marked: 0,
        revived: 0,
      });
      expect(await task(id)).toEqual(before);
      expect(await events(id)).toHaveLength(0);
      expect(first.sent).toEqual([]);

      stub(LATER, 3);
      const second = recorder();
      await expect(reconcileDeadTasks(db, second.deps)).resolves.toMatchObject({ revived: 1 });
      expect(await task(id)).toMatchObject({ deadAt: null, orchestrationEpoch: 4 });
      expect(second.sent).toEqual([{ kind: 'advance', taskId: id, stepId: A, round: 0, epoch: 4 }]);
    });

    it('stays dead while a step it names is still missing', async () => {
      const id = await makeDead({ runListSnapshot: [A, GONE] });
      const before = await task(id);
      const { sent, deps } = recorder();

      await reconcileDeadTasks(db, deps);

      expect(await task(id)).toEqual(before);
      expect(await events(id)).toHaveLength(0);
      expect(sent).toEqual([]);
    });

    it('stays dead while its current step lies outside a static run list', async () => {
      const id = await makeDead({ runListSnapshot: [B], currentStepId: A });
      const before = await task(id);
      const { sent, deps } = recorder();

      await reconcileDeadTasks(db, deps);

      expect(await task(id)).toEqual(before);
      expect(sent).toEqual([]);
    });

    it.each(['cancelled', 'completed'] as const)(
      'stays %s, and dead as history',
      async (status) => {
        const id = await makeDead({ status });
        const before = await task(id);
        const { sent, deps } = recorder();

        await reconcileDeadTasks(db, deps);

        expect(await task(id)).toEqual(before);
        expect(await events(id)).toHaveLength(0);
        expect(sent).toEqual([]);
      },
    );

    it('writes nothing on a second run', async () => {
      const id = await makeDead();
      const first = recorder();
      await reconcileDeadTasks(db, first.deps);
      const after = await task(id);
      const afterEvents = await events(id);

      const second = recorder();
      await expect(reconcileDeadTasks(db, second.deps)).resolves.toMatchObject({
        marked: 0,
        revived: 0,
      });

      expect(await task(id)).toEqual(after);
      expect(await events(id)).toEqual(afterEvents);
      expect(second.sent).toEqual([]);
    });

    it('queues one job when two runs race for the same task', async () => {
      const id = await makeDead();
      const { sent, deps } = recorder();

      await Promise.all([reconcileDeadTasks(db, deps), reconcileDeadTasks(db, deps)]);

      expect(sent).toEqual([{ kind: 'advance', taskId: id, stepId: A, round: 0, epoch: 4 }]);
      expect((await task(id)).orchestrationEpoch).toBe(4);
      expect(await events(id, 'task.revived')).toHaveLength(1);
    });

    it('puts the dead state back when its job cannot be queued, and goes on to the next task', async () => {
      const refused = await makeDead();
      const fine = await makeDead();
      const { sent, deps } = recorder(refused);

      await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({ revived: 1, failed: 1 });

      expect(await task(refused)).toMatchObject({
        deadAt: DEAD_AT,
        deadReason: DEAD_REASON,
        orchestrationEpoch: 4,
      });
      expect(await task(fine)).toMatchObject({ deadAt: null, orchestrationEpoch: 4 });
      expect(sent).toEqual([{ kind: 'advance', taskId: fine, stepId: A, round: 0, epoch: 4 }]);
    });

    it('carries the unresolved ids of the last task.dead event into task.revived', async () => {
      const id = await makeDead();
      await db.insert(schema.taskEvents).values({
        taskId: id,
        eventType: 'task.dead',
        payload: { reason: DEAD_REASON, unresolved: [GONE], epoch: 3 },
      });
      const { deps } = recorder();

      await reconcileDeadTasks(db, deps);

      const [revived] = await events(id, 'task.revived');
      expect(revived?.payload).toMatchObject({ unresolved: [GONE], action: 'advance' });
    });
  });

  describe('the revive fence', () => {
    it.each(['creation', 'new-work', 'task-row'] as const)(
      'holds a revival behind a busy %s fence with no state change',
      async (kind) => {
        const [repo] = await db
          .insert(schema.repositories)
          .values({ userId, name: 'busy repo', source: 'blank', status: 'ready' })
          .returning();
        const id = await makeDead({ repositoryId: repo!.id });
        const read = await view(id);
        const { sent, deps } = recorder();
        const peer = createDatabase(url!);
        let ready!: () => void;
        let release!: () => void;
        const gate = new Promise<void>((r) => {
          release = r;
        });
        const taken = new Promise<void>((r) => {
          ready = r;
        });
        const holder = peer.transaction(async (tx) => {
          if (kind === 'creation') await lockRepositoryTasksKey(tx, repo!.id);
          else if (kind === 'new-work') await lockNewWorkFenceExclusive(tx);
          else await tx.execute(sql`select id from tasks where id = ${id} for update`);
          ready();
          await gate;
        });
        await taken;
        const timer = setTimeout(
          release,
          (kind === 'new-work' ? NEW_WORK_FENCE_LOCK_TIMEOUT_MS : TASK_START_LOCK_TIMEOUT_MS) + 800,
        );
        try {
          await expect(reviveDeadTask(db, read, deps)).resolves.toBe('held');
        } finally {
          clearTimeout(timer);
          release();
          await holder;
          await peer.$client.end({ timeout: 5 });
        }
        expect(await task(id)).toMatchObject({ deadAt: DEAD_AT, orchestrationEpoch: 3 });
        expect(await events(id, 'task.revived')).toHaveLength(0);
        expect(sent).toEqual([]);
        await expect(reviveDeadTask(db, read, deps)).resolves.toBe('advance');
      },
    );

    it.each(['early', 'fenced'] as const)(
      'defers a saved answer when the %s config read fails',
      async (stage) => {
        const id = await make({ status: 'failed', repositoryId });
        await row(id, A, 'waiting_form', {
          formValues: { answer: 'go' },
          waitingStartedAt: new Date('2026-01-01'),
        });
        const before = await task(id);
        const read = vi.spyOn(configService, 'getFresh');
        if (stage === 'early') read.mockRejectedValue(new Error('store failed early'));
        else
          read
            .mockResolvedValueOnce('normal')
            .mockRejectedValueOnce(new Error('store failed under fence'));
        const pending = job(TASK_JOB_NAMES.ADVANCE_STEP, {
          taskId: id,
          userId,
          stepId: A,
          formValues: { answer: 'go' },
        });
        const defer = vi.spyOn(pending, 'moveToDelayed');
        await expect(processTaskJob(pending, 'test-token')).rejects.toMatchObject({
          name: 'DelayedError',
        });
        expect(defer).toHaveBeenCalledTimes(1);
        expect(await task(id)).toEqual(before);
        expect(await events(id, 'task.failed')).toHaveLength(0);
      },
    );

    it('defers an answered failed task behind the creation key without consuming an attempt', async () => {
      const id = await make({ status: 'failed', repositoryId });
      await row(id, A, 'waiting_form', {
        formValues: { answer: 'go' },
        waitingStartedAt: new Date('2026-01-01'),
      });
      const before = await task(id);
      const peer = createDatabase(url!);
      let ready!: () => void;
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const taken = new Promise<void>((r) => {
        ready = r;
      });
      const holder = peer.transaction(async (tx) => {
        await lockRepositoryTasksKey(tx, repositoryId);
        ready();
        await gate;
      });
      await taken;
      const timer = setTimeout(release, TASK_START_LOCK_TIMEOUT_MS + 800);
      const pending = job(TASK_JOB_NAMES.ADVANCE_STEP, {
        taskId: id,
        userId,
        stepId: A,
        formValues: { answer: 'go' },
      });
      const defer = vi.spyOn(pending, 'moveToDelayed');
      try {
        await expect(processTaskJob(pending, 'test-token')).rejects.toMatchObject({
          name: 'DelayedError',
        });
      } finally {
        clearTimeout(timer);
        release();
        await holder;
        await peer.$client.end({ timeout: 5 });
      }
      expect(defer).toHaveBeenCalledTimes(1);
      expect(await task(id)).toEqual(before);
      expect(await events(id, 'task.failed')).toHaveLength(0);
    });

    const PRED = 'module.fx.guard';
    const LATE_PRED = 'module.late.guard';
    const gspan = (over: Record<string, unknown> = {}) => ({
      id: 'planned',
      firstStepId: B,
      lastStepId: B,
      predicateId: PRED,
      args: {},
      ...over,
    });
    const SUPPORTED = { version: 1, guardedSpans: [gspan()] };
    const UNSUPPORTED: [string, unknown, Partial<typeof schema.tasks.$inferInsert>][] = [
      [
        'a core fix target',
        { version: 1, guardedSpans: [], fixTarget: { stepId: A, capabilityVersion: 1 } },
        {},
      ],
      [
        'an unregistered predicate',
        { version: 1, guardedSpans: [gspan({ predicateId: 'module.fx.absent' })] },
        {},
      ],
      ['no run list snapshot', SUPPORTED, { runListSnapshot: null }],
      ['a derived run plan', SUPPORTED, { derivedRunPlan: rolePlan(1) }],
      [
        'an entry at the first index',
        { version: 1, guardedSpans: [gspan({ firstStepId: A, lastStepId: B })] },
        {},
      ],
    ];
    const refusalOf = (
      raw: unknown,
      over: Partial<typeof schema.tasks.$inferInsert>,
      registry: typeof stepRegistry = stepRegistry,
    ): string => {
      try {
        assertWorkerExecutionContractSupported(
          raw,
          {
            runListStrategy: over.derivedRunPlan != null ? 'derived' : 'static',
            runListSnapshot: over.runListSnapshot === undefined ? [A, B] : over.runListSnapshot,
            derivedRunPlan: over.derivedRunPlan ?? null,
          },
          registry,
        );
      } catch (error) {
        if (error instanceof ExecutionContractError) return error.message;
        throw error;
      }
      throw new Error('the shape was expected to be refused');
    };
    const noRedrive = async () => {
      const enqueue = vi.fn();
      const swept = await redriveStalledTasks(
        db,
        {
          enqueueStart: enqueue,
          enqueueAdvance: enqueue,
          failTask: vi.fn(),
          queuedTaskJobs: async () => ({ steps: new Set(), starts: new Set() }),
          queuedInvocationIds: async () => new Set(),
        },
        { staleMs: 0 },
      );
      expect(swept).toBe(0);
      expect(enqueue).not.toHaveBeenCalled();
    };
    const stepRows = (id: string) =>
      db
        .select()
        .from(schema.taskSteps)
        .where(eq(schema.taskSteps.taskId, id))
        .orderBy(asc(schema.taskSteps.stepId));

    describe.each([TASK_JOB_NAMES.START, TASK_JOB_NAMES.ADVANCE_STEP])(
      '%s execution refusal',
      (name) => {
        const start = name === TASK_JOB_NAMES.START;
        const payload = (taskId: string) => ({
          taskId,
          userId,
          ...(start ? {} : { stepId: A, round: 0, epoch: 3 }),
        });
        const shell = (over: Partial<typeof schema.tasks.$inferInsert>) =>
          make({
            status: start ? 'queued' : 'running',
            currentStepId: start ? null : A,
            repositoryId,
            ...over,
          });

        it.each(UNSUPPORTED)(
          'marks %s dead exactly once and excludes stalled redrive',
          async (_shape, executionContract, over) => {
            const id = await shell({ executionContract, ...over });
            if (!start) await row(id, A, 'pending');
            const before = await task(id);
            const rowsBefore = await stepRows(id);
            const adds = h.adds.length;
            await processTaskJob(job(name, payload(id)));
            const after = await task(id);
            const reason = refusalOf(executionContract, over);
            expect(after).toEqual({
              ...before,
              deadAt: expect.any(Date),
              deadReason: reason,
              updatedAt: expect.any(Date),
            });
            expect(await events(id)).toEqual([
              expect.objectContaining({
                eventType: 'task.dead',
                payload: expect.objectContaining({ reason, epoch: 3, unresolved: [] }),
              }),
            ]);
            expect(h.kills.filter((kill) => kill.taskId === id)).toHaveLength(1);
            await processTaskJob(job(name, payload(id)));
            expect(await task(id)).toEqual(after);
            expect(await events(id)).toHaveLength(1);
            expect(h.kills.filter((kill) => kill.taskId === id)).toHaveLength(1);
            expect(await stepRows(id)).toEqual(rowsBefore);
            await noRedrive();
            expect(h.adds).toHaveLength(adds);
            expect(after.executionContract).toEqual(executionContract);
          },
        );

        it.each([
          ['a supported guarded pin', SUPPORTED],
          ['no contract at all', null],
        ])('does not mark %s dead', async (_shape, executionContract) => {
          const id = await shell({ executionContract });
          await processTaskJob(job(name, payload(id)));
          expect(await task(id)).toMatchObject({ deadAt: null, deadReason: null });
          expect(await events(id, 'task.dead')).toHaveLength(0);
          expect(h.kills.filter((kill) => kill.taskId === id)).toHaveLength(0);
          expect((await task(id)).executionContract).toEqual(executionContract);
        });
      },
    );

    it('boot fences a live task in the middle of an unsupported span before orphan recovery or duplicate advance', async () => {
      const executionContract = {
        version: 1,
        guardedSpans: [gspan({ predicateId: 'module.fx.absent' })],
      };
      const id = await make({ repositoryId, currentStepId: B, executionContract });
      const first = await row(id, A, 'done', { output: { summary: 'retained' } });
      const active = await row(id, B, 'waiting_cli');
      const orphan = await run(id, active.id, { startedAt: DEAD_AT });
      const before = await task(id);
      const stepsBefore = [await stepRow(first.id), await stepRow(active.id)];
      const { sent, deps } = recorder();
      await reconcileDeadTasks(db, deps);
      const marked = await task(id);
      expect(marked).toMatchObject({
        status: before.status,
        currentStepId: B,
        orchestrationEpoch: before.orchestrationEpoch,
        executionContract,
        deadAt: expect.any(Date),
        deadReason: refusalOf(executionContract, {}),
      });
      expect((await runOf(orphan.id)).supersededAt).toBeInstanceOf(Date);
      const advances = vi.fn();
      await reconcileOrphanedSteps(db, {
        enqueueAdvance: advances,
        queuedInvocationIds: async () => new Set<string>(),
      });
      const payload = { taskId: id, userId, stepId: B, round: 0, epoch: 3 };
      await processTaskJob(job(TASK_JOB_NAMES.ADVANCE_STEP, payload));
      await processTaskJob(job(TASK_JOB_NAMES.ADVANCE_STEP, payload));
      await reconcileDeadTasks(db, deps);
      expect(await task(id)).toEqual(marked);
      expect([await stepRow(first.id), await stepRow(active.id)]).toEqual(stepsBefore);
      expect(await events(id, 'task.dead')).toHaveLength(1);
      expect(await events(id, 'task.revived')).toHaveLength(0);
      expect(advances).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
      expect(h.adds).toEqual([]);
    });

    it('boot leaves a live task in the middle of a supported span alive', async () => {
      const id = await make({
        repositoryId,
        currentStepId: B,
        executionContract: SUPPORTED,
      });
      await row(id, A, 'done', { output: { summary: 'retained' } });
      const active = await row(id, B, 'waiting_cli');
      const orphan = await run(id, active.id, { startedAt: DEAD_AT });
      const { sent, deps } = recorder();
      await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({ marked: 0, revived: 0 });
      expect(await task(id)).toMatchObject({ deadAt: null, deadReason: null });
      expect(await events(id, 'task.dead')).toHaveLength(0);
      expect(await runOf(orphan.id)).toMatchObject({ supersededAt: null });
      expect(sent).toEqual([]);
    });

    it.each(UNSUPPORTED)(
      'keeps %s dead at direct revival without remapping it',
      async (_shape, executionContract, over) => {
        const id = await makeDead({ repositoryId, executionContract, ...over });
        const before = await task(id);
        const { sent, deps } = recorder();
        expect(await reviveDeadTask(db, await view(id), deps)).toBeNull();
        expect(await task(id)).toEqual(before);
        expect(await events(id)).toHaveLength(0);
        expect(sent).toEqual([]);
      },
    );

    it('revives a dead task that pins a supported guarded span', async () => {
      const id = await makeDead({ repositoryId, executionContract: SUPPORTED });
      const { sent, deps } = recorder();
      expect(await reviveDeadTask(db, await view(id), deps)).toBe('advance');
      expect(await task(id)).toMatchObject({ deadAt: null, orchestrationEpoch: 4 });
      expect((await task(id)).executionContract).toEqual(SUPPORTED);
      expect(await events(id, 'task.revived')).toHaveLength(1);
      expect(sent).toEqual([{ kind: 'advance', taskId: id, stepId: A, round: 0, epoch: 4 }]);
    });

    it('stays dead across two boot passes while its predicate is unregistered, then revives once it is', async () => {
      const executionContract = {
        version: 1,
        guardedSpans: [gspan({ predicateId: LATE_PRED })],
      };
      const id = await makeDead({ repositoryId, executionContract });
      const before = await task(id);
      const first = recorder();
      for (let pass = 0; pass < 2; pass++) {
        await expect(reconcileDeadTasks(db, first.deps)).resolves.toMatchObject({
          marked: 0,
          revived: 0,
        });
        expect(await task(id)).toEqual(before);
        expect(await events(id)).toHaveLength(0);
      }
      expect(first.sent).toEqual([]);

      stub('j4a-late-provider', 0, 'module.late', {
        guardPredicates: {
          guard: { argsSchema: z.strictObject({}), evaluate: async () => true },
        },
      });
      const second = recorder();
      await expect(reconcileDeadTasks(db, second.deps)).resolves.toMatchObject({ revived: 1 });
      expect(await task(id)).toMatchObject({ deadAt: null, orchestrationEpoch: 4 });
      expect(await events(id, 'task.revived')).toHaveLength(1);
      expect(second.sent).toEqual([{ kind: 'advance', taskId: id, stepId: A, round: 0, epoch: 4 }]);
    });

    it('a stray START leaves a deferred created draft untouched', async () => {
      const id = await make({ status: 'created', currentStepId: null, repositoryId });
      const before = await task(id);
      await processTaskJob(job(TASK_JOB_NAMES.START, { taskId: id, userId }));
      expect(await task(id)).toEqual(before);
      expect(await events(id)).toHaveLength(0);
    });

    it('keeps a dead task dead after its repository was deleted', async () => {
      const [repo] = await db
        .insert(schema.repositories)
        .values({
          userId,
          name: 'deleted anchor',
          source: 'git_https',
        })
        .returning();
      const id = await makeDead({
        repositoryId: repo!.id,
        metadata: { anchorRepositoryId: repo!.id },
      });
      const read = await view(id);
      await db.delete(schema.repositories).where(eq(schema.repositories.id, repo!.id));
      const { sent, deps } = recorder();
      await expect(reviveDeadTask(db, read, deps)).resolves.toBeNull();
      expect(await task(id)).toMatchObject({ deadAt: DEAD_AT, orchestrationEpoch: 3 });
      expect(await events(id)).toHaveLength(0);
      expect(sent).toEqual([]);
    });

    it('refuses a task that moved to another epoch since it was read', async () => {
      const id = await makeDead();
      const read = await view(id);
      const { sent, deps } = recorder();

      await expect(
        reviveDeadTask(db, { ...read, epoch: read.epoch - 1 }, deps),
      ).resolves.toBeNull();

      expect(await task(id)).toMatchObject({ deadAt: DEAD_AT, orchestrationEpoch: 3 });
      expect(sent).toEqual([]);
    });

    it.each(['cancelled', 'completed'] as const)(
      'refuses a task that became %s at the same epoch',
      async (status) => {
        const id = await makeDead();
        const read = await view(id);
        await db.update(schema.tasks).set({ status }).where(eq(schema.tasks.id, id));
        const { sent, deps } = recorder();

        await expect(reviveDeadTask(db, read, deps)).resolves.toBeNull();

        expect(await task(id)).toMatchObject({ status, deadAt: DEAD_AT, orchestrationEpoch: 3 });
        expect(await events(id)).toHaveLength(0);
        expect(sent).toEqual([]);
      },
    );

    it('refuses a task that points at another step or round than the one it was read at', async () => {
      const id = await makeDead();
      const read = await view(id);
      const { sent, deps } = recorder();

      await expect(reviveDeadTask(db, { ...read, currentStepId: B }, deps)).resolves.toBeNull();
      await expect(reviveDeadTask(db, { ...read, currentRound: 2 }, deps)).resolves.toBeNull();

      expect(await task(id)).toMatchObject({ deadAt: DEAD_AT, orchestrationEpoch: 3 });
      expect(sent).toEqual([]);
    });

    it('refuses a task that is not dead', async () => {
      const id = await make();
      const read = await view(id);
      const { sent, deps } = recorder();

      await expect(reviveDeadTask(db, { ...read, deadAt: DEAD_AT }, deps)).resolves.toBeNull();

      expect(await task(id)).toMatchObject({ deadAt: null, orchestrationEpoch: 3 });
      expect(sent).toEqual([]);
    });
  });

  describe('while new work is held', () => {
    const stored = (value: string | Error) =>
      vi
        .spyOn(configService, 'getFresh')
        .mockClear()
        .mockImplementation(async () => {
          if (value instanceof Error) throw value;
          return value;
        });

    it('revives at boot, as before, while the state is normal', async () => {
      const id = await makeDead({ status: 'queued', currentStepId: null });
      stored('normal');
      const { sent, deps } = recorder();

      await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({ revived: 1 });

      expect(await task(id)).toMatchObject({ deadAt: null, orchestrationEpoch: 4 });
      expect(sent).toEqual([{ kind: 'start', taskId: id }]);
      expect(await events(id, 'task.revived')).toHaveLength(1);
    });

    it.each(['draining', 'maintenance'])(
      'leaves a dead task dead at boot, queues nothing and writes no event, while the system is %s',
      async (state) => {
        const id = await makeDead({ status: 'queued', currentStepId: null });
        stored(state);
        const before = await task(id);
        const { sent, deps } = recorder();

        await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({
          marked: 0,
          revived: 0,
          held: 1,
        });

        expect(await task(id)).toEqual(before);
        expect(await events(id)).toEqual([]);
        expect(sent).toEqual([]);
      },
    );

    it('leaves a dead task dead, and writes nothing, when the stored state cannot be read', async () => {
      const id = await makeDead({ status: 'queued', currentStepId: null });
      stored(new Error('redis went away'));
      const before = await task(id);
      const { sent, deps } = recorder();

      await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({ revived: 0, held: 1 });

      expect(await task(id)).toEqual(before);
      expect(await events(id)).toEqual([]);
      expect(sent).toEqual([]);
    });

    it('still ends the open runs of a task it holds back, as boot does for any task that stays dead', async () => {
      const id = await makeDead();
      const step = await row(id, A, 'waiting_cli');
      const orphan = await run(id, step.id, { startedAt: DEAD_AT });
      stored('maintenance');
      const { deps } = recorder();

      await reconcileDeadTasks(db, deps);

      expect(await task(id)).toMatchObject({ deadAt: DEAD_AT, orchestrationEpoch: 3 });
      await expectEndedAsDead(orphan.id);
    });

    it('revives only, in a pass of its own: the runs of a task that stays dead are not ended', async () => {
      const held = await makeDead({ status: 'queued', currentStepId: null });
      const stays = await makeDead({ runListSnapshot: [A, GONE] });
      const step = await row(stays, A, 'waiting_cli');
      const open = await run(stays, step.id, { startedAt: DEAD_AT });
      const { sent, deps } = recorder();

      stored('maintenance');
      await expect(reviveDeadTasks(db, deps)).resolves.toEqual({ revived: 0, held: 1, failed: 0 });
      expect(await task(held)).toMatchObject({ deadAt: DEAD_AT, orchestrationEpoch: 3 });
      expect(sent).toEqual([]);

      stored('normal');
      await expect(reviveDeadTasks(db, deps)).resolves.toEqual({ revived: 1, held: 0, failed: 0 });

      expect(await task(held)).toMatchObject({ deadAt: null, orchestrationEpoch: 4 });
      expect(sent).toEqual([{ kind: 'start', taskId: held }]);
      expect(await task(stays)).toMatchObject({ deadAt: DEAD_AT, orchestrationEpoch: 3 });
      expect(await runOf(open.id)).toMatchObject({ endedAt: null, supersededAt: null });
    });

    it('keeps trying after boot, revives the task once the state is normal, and stops', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const id = await makeDead({ status: 'queued', currentStepId: null });
        const stays = await makeDead({ runListSnapshot: [A, GONE] });
        const reads = stored('maintenance');
        const { sent, deps } = recorder();
        await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({ held: 1 });
        const step = await row(stays, A, 'waiting_cli');
        const open = await run(stays, step.id, { startedAt: DEAD_AT });
        const stopRetry = retryHeldRevivals(db, deps);

        await vi.advanceTimersByTimeAsync(DEAD_TASK_REVIVE_RETRY_MS);
        await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
        expect(await task(id)).toMatchObject({ deadAt: DEAD_AT, orchestrationEpoch: 3 });
        expect(sent).toEqual([]);
        expect(vi.getTimerCount()).toBe(1);

        stored('normal');
        await vi.advanceTimersByTimeAsync(2 * DEAD_TASK_REVIVE_RETRY_MS);
        await vi.waitFor(async () => expect((await task(id)).deadAt).toBeNull());
        await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
        expect(sent).toEqual([{ kind: 'start', taskId: id }]);
        expect(await events(id, 'task.revived')).toHaveLength(1);
        expect(await runOf(open.id)).toMatchObject({ endedAt: null, supersededAt: null });

        await vi.advanceTimersByTimeAsync(5 * DEAD_TASK_REVIVE_RETRY_MS);
        expect(sent).toHaveLength(1);
        stopRetry();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('a live task whose run list names a step this install does not register', () => {
    it('is marked dead at the epoch it was read, with its status and step kept', async () => {
      const id = await make({ runListSnapshot: [A, GONE, B] });
      const { sent, deps } = recorder();

      await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({ marked: 1, revived: 0 });

      const t = await task(id);
      expect(t).toMatchObject({ status: 'running', orchestrationEpoch: 3, currentStepId: A });
      expect(t.deadAt).toBeInstanceOf(Date);
      expect(t.deadReason).toContain(GONE);
      const [dead] = await events(id, 'task.dead');
      expect(dead?.payload).toMatchObject({ unresolved: [GONE], stepId: A, round: 0, epoch: 3 });
      expect(sent).toEqual([]);
    });

    it('is marked dead when its current step is not registered', async () => {
      const id = await make({ currentStepId: GONE, runListSnapshot: [A, B, GONE] });
      const { deps } = recorder();

      await reconcileDeadTasks(db, deps);

      expect((await task(id)).deadAt).toBeInstanceOf(Date);
      const [dead] = await events(id, 'task.dead');
      expect((dead?.payload as { unresolved: string[] }).unresolved).toEqual([GONE]);
    });

    it('is marked dead, naming no unresolved id, when its current step is registered but unlisted', async () => {
      const id = await make({ runListSnapshot: [B], currentStepId: A });
      const { deps } = recorder();

      await reconcileDeadTasks(db, deps);

      const t = await task(id);
      expect(t.deadAt).toBeInstanceOf(Date);
      expect(t.deadReason).toContain(A);
      const [dead] = await events(id, 'task.dead');
      expect(dead?.payload).toMatchObject({ unresolved: [], stepId: A });
    });

    it.each(['created', 'queued', 'waiting_user', 'waiting_pr', 'failed'] as const)(
      'is marked dead from %s',
      async (status) => {
        const id = await make({
          runListSnapshot: [A, GONE],
          status,
          currentStepId: status === 'created' || status === 'queued' ? null : A,
        });
        const { deps } = recorder();

        await reconcileDeadTasks(db, deps);

        expect(await task(id)).toMatchObject({ status, orchestrationEpoch: 3 });
        expect((await task(id)).deadAt).toBeInstanceOf(Date);
      },
    );

    it('ends every run it has open, started or not', async () => {
      const id = await make({ runListSnapshot: [A, GONE] });
      const step = await row(id, A, 'waiting_cli');
      const queued = await run(id, step.id);
      const started = await run(id, step.id, { mode: 'agent_mining', startedAt: DEAD_AT });
      const { deps } = recorder();

      await reconcileDeadTasks(db, deps);

      for (const r of [queued, started]) {
        const after = await runOf(r.id);
        expect(after.exitCode).toBe(137);
        expect(after.endedAt).toBeInstanceOf(Date);
        expect(after.supersededAt).toBeInstanceOf(Date);
      }
    });

    it.each(['cancelled', 'completed'] as const)('leaves a %s task alone', async (status) => {
      const id = await make({ status, runListSnapshot: [A, GONE] });
      const before = await task(id);
      const { deps } = recorder();

      await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({ marked: 0 });

      expect(await task(id)).toEqual(before);
      expect(await events(id)).toHaveLength(0);
    });

    it('is marked once when two runs race for it', async () => {
      const id = await make({ runListSnapshot: [A, GONE] });
      const { deps } = recorder();

      await Promise.all([reconcileDeadTasks(db, deps), reconcileDeadTasks(db, deps)]);

      expect(await events(id, 'task.dead')).toHaveLength(1);
    });
  });

  describe('a live task that resolves, or that the pass cannot judge', () => {
    it('is untouched', async () => {
      const id = await make();
      await row(id, A, 'running');
      const before = await task(id);
      const { sent, deps } = recorder();

      await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({ marked: 0, revived: 0 });

      expect(await task(id)).toEqual(before);
      expect(await events(id)).toHaveLength(0);
      expect(sent).toEqual([]);
    });

    it('is left alone without a run list snapshot', async () => {
      const id = await make({ runListSnapshot: null, currentStepId: GONE });
      const before = await task(id);
      const { deps } = recorder();

      await reconcileDeadTasks(db, deps);

      expect(await task(id)).toEqual(before);
    });

    it('is skipped, with the rest still judged, when its task type has no definition', async () => {
      const unjudged = await make({ type: 'j4a_no_such_type', runListSnapshot: [GONE] });
      const judged = await make({ runListSnapshot: [A, GONE] });
      const before = await task(unjudged);
      const { deps } = recorder();

      await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({ marked: 1 });

      expect(await task(unjudged)).toEqual(before);
      expect((await task(judged)).deadAt).toBeInstanceOf(Date);
    });
  });

  describe('a dead task without a run list snapshot', () => {
    const makeDynamicDead = (over: Partial<typeof schema.tasks.$inferInsert> = {}) =>
      makeDead({ type: DYNAMIC, runListSnapshot: null, ...over });

    it.each([
      { status: 'queued', current: null, job: 'start' },
      { status: 'running', current: A, job: 'advance' },
    ] as const)(
      'is revived from $status once its current step resolves, and gets the $job job',
      async (c) => {
        const id = await makeDynamicDead({
          status: c.status,
          currentStepId: c.current,
          currentRound: 1,
        });
        const { sent, deps } = recorder();

        await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({
          marked: 0,
          revived: 1,
        });

        expect(await task(id)).toMatchObject({
          deadAt: null,
          deadReason: null,
          status: c.status,
          orchestrationEpoch: 4,
          currentStepId: c.current,
          currentRound: 1,
        });
        expect(sent).toEqual(
          c.job === 'start'
            ? [{ kind: 'start', taskId: id }]
            : [{ kind: 'advance', taskId: id, stepId: A, round: 1, epoch: 4 }],
        );
        const revived = await events(id, 'task.revived');
        expect(revived).toHaveLength(1);
        expect(revived[0]?.payload).toMatchObject({ epoch: 4, action: c.job });
      },
    );

    it('is revived the same way on a static type, for a task made before snapshots existed', async () => {
      const id = await makeDead({ runListSnapshot: null });
      const { sent, deps } = recorder();

      await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({ revived: 1 });

      expect(await task(id)).toMatchObject({ deadAt: null, orchestrationEpoch: 4 });
      expect(sent).toEqual([{ kind: 'advance', taskId: id, stepId: A, round: 0, epoch: 4 }]);
    });

    it('stays dead while a step its death named is missing, even with no current step', async () => {
      const id = await makeDynamicDead({ status: 'queued', currentStepId: null });
      await db.insert(schema.taskEvents).values({
        taskId: id,
        eventType: 'task.dead',
        payload: { reason: DEAD_REASON, unresolved: [GONE], epoch: 3 },
      });
      const before = await task(id);
      const { sent, deps } = recorder();

      await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({ marked: 0, revived: 0 });
      await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({ marked: 0, revived: 0 });

      expect(await task(id)).toEqual(before);
      expect(await events(id, 'task.revived')).toHaveLength(0);
      expect(sent).toEqual([]);
    });

    it('is revived once every step its death named is registered again', async () => {
      const id = await makeDynamicDead({ status: 'queued', currentStepId: null });
      await db.insert(schema.taskEvents).values({
        taskId: id,
        eventType: 'task.dead',
        payload: { reason: DEAD_REASON, unresolved: [B], epoch: 3 },
      });
      const { sent, deps } = recorder();

      await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({ revived: 1 });

      expect(await task(id)).toMatchObject({ deadAt: null, orchestrationEpoch: 4 });
      expect(sent).toEqual([{ kind: 'start', taskId: id }]);
    });

    it('is left alone while its current step is not registered', async () => {
      const id = await makeDynamicDead({ currentStepId: GONE });
      const before = await task(id);
      const { sent, deps } = recorder();

      await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({ marked: 0, revived: 0 });

      expect(await task(id)).toEqual(before);
      expect(await events(id)).toHaveLength(0);
      expect(sent).toEqual([]);
    });

    it.each(['cancelled', 'completed'] as const)('is left alone once %s', async (status) => {
      const id = await makeDynamicDead({ status });
      const before = await task(id);
      const { sent, deps } = recorder();

      await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({ marked: 0, revived: 0 });

      expect(await task(id)).toEqual(before);
      expect(sent).toEqual([]);
    });
  });

  describe('a live task without a run list snapshot', () => {
    it.each([A, GONE])('is not marked dead when its current step is %s', async (current) => {
      const id = await make({ type: DYNAMIC, runListSnapshot: null, currentStepId: current });
      const before = await task(id);
      const { sent, deps } = recorder();

      await expect(reconcileDeadTasks(db, deps)).resolves.toMatchObject({ marked: 0, revived: 0 });

      expect(await task(id)).toEqual(before);
      expect(await events(id)).toHaveLength(0);
      expect(sent).toEqual([]);
    });
  });

  describe('the runs a dead task has open at boot', () => {
    it('are ended when the task stays dead, started or not, whenever it was marked', async () => {
      const id = await makeDead({ runListSnapshot: [A, GONE] });
      const step = await row(id, A, 'waiting_cli');
      const queued = await run(id, step.id);
      const started = await run(id, null, { startedAt: DEAD_AT });
      const { deps } = recorder();

      await reconcileDeadTasks(db, deps);

      for (const r of [queued, started]) {
        const after = await runOf(r.id);
        expect(after.endedAt).toBeInstanceOf(Date);
        expect(after.supersededAt).toBeInstanceOf(Date);
      }
      expect(await task(id)).toMatchObject({ deadAt: DEAD_AT, orchestrationEpoch: 3 });
    });

    it('are left to the reconcile when the task is revived', async () => {
      const id = await makeDead();
      const step = await row(id, A, 'waiting_cli');
      const orphan = await run(id, step.id, { startedAt: DEAD_AT });
      const { deps } = recorder();

      await reconcileDeadTasks(db, deps);

      expect(await runOf(orphan.id)).toMatchObject({ endedAt: null, supersededAt: null });
    });

    it('are left alone on a task that is not dead', async () => {
      const id = await make();
      const step = await row(id, A, 'waiting_cli');
      const live = await run(id, step.id, { startedAt: DEAD_AT });
      const { deps } = recorder();

      await reconcileDeadTasks(db, deps);

      expect(await runOf(live.id)).toMatchObject({ endedAt: null, supersededAt: null });
    });

    it('are left alone on a task that was cancelled while dead', async () => {
      const id = await makeDead({ status: 'cancelled', runListSnapshot: [A, GONE] });
      const open = await run(id, null, { startedAt: DEAD_AT });
      const before = await runOf(open.id);
      const { deps } = recorder();

      await reconcileDeadTasks(db, deps);

      expect(await runOf(open.id)).toEqual(before);
    });
  });

  describe('markTaskDead', () => {
    it('supersedes every open run, started or not, and leaves the others alone', async () => {
      const id = await make();
      const step = await row(id, A, 'waiting_cli');
      const queued = await run(id, step.id);
      const recap = await run(id, null, { summaryForStepId: step.id });
      const started = await run(id, step.id, { mode: 'agent_mining', startedAt: DEAD_AT });
      const ended = await run(id, step.id, { startedAt: DEAD_AT, endedAt: DEAD_AT, exitCode: 0 });
      const superseded = await run(id, step.id, { supersededAt: DEAD_AT });
      const otherTask = await make();
      const elsewhere = await run(otherTask, null);
      const before = {
        ended: await runOf(ended.id),
        superseded: await runOf(superseded.id),
        elsewhere: await runOf(elsewhere.id),
      };

      await expect(markTaskDead(db, id, 'gone', { epoch: 3, unresolved: [GONE] })).resolves.toBe(
        true,
      );

      for (const r of [queued, recap, started]) await expectEndedAsDead(r.id);
      expect((await runOf(queued.id)).startedAt).toBeNull();
      expect((await runOf(recap.id)).startedAt).toBeNull();
      expect((await runOf(started.id)).startedAt).toEqual(DEAD_AT);
      expect(await runOf(ended.id)).toEqual(before.ended);
      expect(await runOf(superseded.id)).toEqual(before.superseded);
      expect(await runOf(elsewhere.id)).toEqual(before.elsewhere);
    });

    it.each([
      ['an epoch it was not at', { status: 'running', epoch: 2 }],
      ['a cancelled task', { status: 'cancelled', epoch: 3 }],
      ['a completed task', { status: 'completed', epoch: 3 }],
    ] as const)('supersedes nothing for %s', async (_name, c) => {
      const id = await make({ status: c.status });
      const queued = await run(id, null);
      const before = await runOf(queued.id);

      await expect(markTaskDead(db, id, 'gone', { epoch: c.epoch })).resolves.toBe(false);

      expect(await runOf(queued.id)).toEqual(before);
    });

    it('supersedes nothing a second time', async () => {
      const id = await make();
      await expect(markTaskDead(db, id, 'gone', { epoch: 3 })).resolves.toBe(true);
      const late = await run(id, null);
      const before = await runOf(late.id);

      await expect(markTaskDead(db, id, 'gone', { epoch: 3 })).resolves.toBe(false);

      expect(await runOf(late.id)).toEqual(before);
    });

    it('does not wait for a run another transaction holds', async () => {
      const id = await make();
      const held = await run(id, null);
      const free = await run(id, null);

      await db.transaction(async (tx) => {
        await tx
          .select({ id: schema.cliInvocations.id })
          .from(schema.cliInvocations)
          .where(eq(schema.cliInvocations.id, held.id))
          .for('update');
        await expect(markTaskDead(db, id, 'gone', { epoch: 3 })).resolves.toBe(true);
      });

      expect((await runOf(free.id)).supersededAt).toBeInstanceOf(Date);
      expect((await runOf(held.id)).supersededAt).toBeNull();
    });
  });

  describe('the sandboxes of a task marked dead', () => {
    type Over = Partial<typeof schema.tasks.$inferInsert>;
    const WAYS: Record<
      string,
      (over?: Over) => Promise<{ id: string; fire: () => Promise<unknown> }>
    > = {
      'a job that meets an unresolved step, on its step row': async (over) => {
        const id = await make(over);
        await row(id, A, 'waiting_cli');
        const opts = { epoch: 3, unresolved: [GONE], stepId: A, round: 0 };
        return { id, fire: () => markTaskDeadFromJob(db, id, 'gone', opts) };
      },
      'a job that meets an unresolved step, with no step row': async (over) => {
        const id = await make(over);
        const opts = { epoch: 3, unresolved: [GONE] };
        return { id, fire: () => markTaskDeadFromJob(db, id, 'gone', opts) };
      },
      'a hand-off from a step outside the run list': async (over) => {
        const id = await make({ runListSnapshot: [B], currentStepId: A, ...over });
        const finished = await row(id, A, 'done');
        const result = { status: 'done', row: finished, output: {} } as const;
        return { id, fire: () => handleResult(db, ctxFor(id, [B]), A, result) };
      },
      'a START whose run list names a missing step': async (over) => {
        const id = await make({
          status: 'queued',
          currentStepId: null,
          runListSnapshot: [A, GONE],
          repositoryId,
          ...over,
        });
        const start = job(TASK_JOB_NAMES.START, { taskId: id, userId });
        return { id, fire: () => processTaskJob(start) };
      },
    };

    it.each(Object.entries(WAYS))(
      'ends every open run, started or not: %s',
      async (_name, build) => {
        const { id, fire } = await build();
        const queued = await run(id, null);
        const started = await run(id, null, { startedAt: DEAD_AT });
        const elsewhere = await run(await make(), null);
        const before = await runOf(elsewhere.id);

        await fire();

        expect((await task(id)).deadAt).toBeInstanceOf(Date);
        for (const r of [queued, started]) await expectEndedAsDead(r.id);
        expect(await runOf(elsewhere.id)).toEqual(before);
      },
    );

    it.each(Object.entries(WAYS))(
      'kills the sandboxes once, after the mark committed, and leaves a merge open: %s',
      async (_name, build) => {
        const { id, fire } = await build();
        await run(id, null);
        await run(id, null, { startedAt: DEAD_AT });
        const merge = await openMerge(id);

        await fire();

        expect(h.kills).toEqual([{ taskId: id, seen: { deadAt: expect.any(Date), openRuns: 0 } }]);
        await expectMergeLeftOpen(id, merge);
      },
    );

    it.each(
      Object.entries(WAYS).flatMap(([name, build]) => [
        [`a cancelled task: ${name}`, build, { status: 'cancelled' }] as const,
        [
          `a task already dead: ${name}`,
          build,
          { deadAt: DEAD_AT, deadReason: DEAD_REASON },
        ] as const,
      ]),
    )('kills nothing for %s', async (_name, build, over) => {
      const { id, fire } = await build(over);
      const started = await run(id, null, { startedAt: DEAD_AT });
      const before = await runOf(started.id);

      await fire();

      expect(h.kills).toEqual([]);
      expect(await runOf(started.id)).toEqual(before);
    });

    it('kills nothing and ends nothing when the transaction the mark ran in rolls back', async () => {
      const id = await make();
      const step = await row(id, A, 'waiting_cli');
      const queued = await run(id, step.id);
      const started = await run(id, null, { startedAt: DEAD_AT });
      const before = [await runOf(queued.id), await runOf(started.id)];

      await expect(
        db.transaction(async (tx) => {
          await expect(markTaskDead(tx, id, 'gone', { epoch: 3 })).resolves.toBe(true);
          throw new Error('rolled back');
        }),
      ).rejects.toThrow('rolled back');

      expect(h.kills).toEqual([]);
      expect([await runOf(queued.id), await runOf(started.id)]).toEqual(before);
      expect((await task(id)).deadAt).toBeNull();
    });

    it('kills nothing when the job that marks it fails before the mark commits', async () => {
      const id = await make();
      const step = await row(id, A, 'waiting_cli');
      const started = await run(id, step.id, { startedAt: DEAD_AT });
      const before = await runOf(started.id);
      // A BigInt cannot be written to the task.dead event's JSON, so the append in the mark throws.
      const unserializable = [1n] as unknown as string[];

      await expect(
        markTaskDeadFromJob(db, id, 'gone', {
          epoch: 3,
          unresolved: unserializable,
          stepId: A,
          round: 0,
        }),
      ).rejects.toThrow();

      expect(h.kills).toEqual([]);
      expect(await runOf(started.id)).toEqual(before);
      expect((await task(id)).deadAt).toBeNull();
    });
  });

  describe.each([
    {
      event: 'step.done',
      source: A,
      snapshot: [A, B],
      next: { stepId: B, round: 0 },
      result: (finished: StepRow): AdvanceStepResult => ({
        status: 'done',
        row: finished,
        output: {},
      }),
    },
    {
      event: 'step.loop_back',
      source: REVIEW,
      snapshot: [FIX_LOOP_TARGET_STEP_ID, REVIEW],
      next: { stepId: FIX_LOOP_TARGET_STEP_ID, round: 1 },
      result: (finished: StepRow): AdvanceStepResult => ({
        status: 'loop_back',
        row: finished,
        diagnosis: 'the review found a defect',
        sourceStepId: REVIEW,
      }),
    },
    {
      event: 'step.revise',
      source: REVISER,
      snapshot: [FIX_LOOP_TARGET_STEP_ID, REVISER],
      next: { stepId: FIX_LOOP_TARGET_STEP_ID, round: 1 },
      result: (finished: StepRow): AdvanceStepResult => ({
        status: 'revise',
        row: finished,
        targetStepId: FIX_LOOP_TARGET_STEP_ID,
        sourceStepId: REVISER,
      }),
    },
  ])('a duplicate delivery of the advance of a finished step, $event', (kind) => {
    const deliver = (taskId: string, epoch = 3) =>
      processTaskJob(
        job(TASK_JOB_NAMES.ADVANCE_STEP, { taskId, userId, stepId: kind.source, round: 0, epoch }),
      );
    const finished = async () => {
      const id = await make({
        repositoryId,
        currentStepId: kind.source,
        runListSnapshot: kind.snapshot,
      });
      const done = await row(id, kind.source, 'done', {
        output: {},
        endedAt: DEAD_AT,
        updatedAt: DEAD_AT,
      });
      return { id, done };
    };
    const firstPass = (id: string, done: StepRow) =>
      handleResult(
        db,
        ctxFor(id, kind.snapshot, { currentStepId: kind.source }),
        kind.source,
        kind.result(done),
      );
    const loseHandOff = async (id: string) => {
      await db
        .update(schema.tasks)
        .set({ currentStepId: kind.source, currentRound: 0 })
        .where(eq(schema.tasks.id, id));
      h.adds.length = 0;
    };
    const recorded = async (id: string, done: StepRow) =>
      (await events(id, kind.event)).filter((e) => e.taskStepId === done.id);
    const expectHandedOn = async (id: string, epoch = 3) => {
      expect((await task(id)).currentStepId).toBe(kind.next.stepId);
      expect(h.adds).toEqual([
        {
          name: TASK_JOB_NAMES.ADVANCE_STEP,
          data: { taskId: id, userId, stepId: kind.next.stepId, round: kind.next.round, epoch },
        },
      ]);
    };

    it('records no second event when the first pass recorded one, and still hands the task on', async () => {
      const { id, done } = await finished();
      await firstPass(id, done);
      await loseHandOff(id);

      await deliver(id);

      expect(await recorded(id, done)).toHaveLength(1);
      await expectHandedOn(id);
    });

    it('stamps the event with the ended_at of the row it ends', async () => {
      const { id, done } = await finished();

      await firstPass(id, done);

      expect((await recorded(id, done)).map((e) => e.payload)).toMatchObject([
        { endedAt: DEAD_AT.toISOString() },
      ]);
    });

    it('appends the event of a first pass whatever is recorded', async () => {
      const { id, done } = await finished();
      await firstPass(id, done);
      await loseHandOff(id);

      await firstPass(id, done);

      expect(await recorded(id, done)).toHaveLength(2);
    });

    it('records the event a first pass died before recording, once however often it is re-driven', async () => {
      const { id, done } = await finished();
      const earlier = await row(id, 'j4a-earlier', 'done');
      const otherRound = await row(id, kind.source, 'done', { round: 1 });
      const stamped = { stepId: kind.source, endedAt: DEAD_AT.toISOString() };
      await db.insert(schema.taskEvents).values([
        { taskId: id, taskStepId: earlier.id, eventType: kind.event, payload: stamped },
        { taskId: id, taskStepId: otherRound.id, eventType: kind.event, payload: stamped },
        { taskId: id, taskStepId: done.id, eventType: 'step.waiting_cli', payload: stamped },
      ]);

      await deliver(id);
      // Both fork routes reset the existing downstream row without a target row.
      // That reset bumps the epoch; replay the lost handoff at its current epoch.
      const resetsFork = kind.event === 'step.loop_back' || kind.event === 'step.revise';
      const redriveEpoch = resetsFork ? 4 : 3;
      expect((await task(id)).orchestrationEpoch).toBe(redriveEpoch);
      if (resetsFork) {
        const fresh = await db.query.taskSteps.findFirst({
          where: eq(schema.taskSteps.id, otherRound.id),
        });
        expect(fresh).toMatchObject({ status: 'pending', output: null, rerunGeneration: 1 });
      }
      await loseHandOff(id);
      await deliver(id, redriveEpoch);

      expect(await recorded(id, done)).toHaveLength(1);
      expect(await events(id, kind.event)).toHaveLength(3);
      await expectHandedOn(id, resetsFork ? 5 : 3);
    });

    it('records the event of a rerun after a Retry whose pass died before recording', async () => {
      const { id, done } = await finished();
      await firstPass(id, done);
      const rerunEndedAt = new Date(DEAD_AT.getTime() + 3_600_000);
      await resetStepAndDownstream(db, id, kind.source, 0);
      await db
        .update(schema.taskSteps)
        .set({ status: 'done', output: {}, endedAt: rerunEndedAt, updatedAt: rerunEndedAt })
        .where(eq(schema.taskSteps.id, done.id));
      await loseHandOff(id);

      await deliver(id, 4);

      const both = await recorded(id, done);
      expect(both).toHaveLength(2);
      expect(both.map((e) => e.payload)).toMatchObject([
        { endedAt: DEAD_AT.toISOString() },
        { endedAt: rerunEndedAt.toISOString() },
      ]);
      await expectHandedOn(id, 4);
    });

    it('records no second event when the epoch moved on after the first pass, as a revive or a stalled re-drive moves it', async () => {
      const { id, done } = await finished();
      await firstPass(id, done);
      await loseHandOff(id);
      await db.update(schema.tasks).set({ orchestrationEpoch: 4 }).where(eq(schema.tasks.id, id));

      await deliver(id, 4);

      expect(await recorded(id, done)).toHaveLength(1);
      await expectHandedOn(id, 4);
    });

    it('records the event again when the earlier one carries no stamp', async () => {
      const { id, done } = await finished();
      await db.insert(schema.taskEvents).values({
        taskId: id,
        taskStepId: done.id,
        eventType: kind.event,
        payload: { stepId: kind.source },
      });

      await deliver(id);

      expect(await recorded(id, done)).toHaveLength(2);
      await expectHandedOn(id);
    });

    it('records the event again when the row carries no ended_at', async () => {
      const { id, done } = await finished();
      await db
        .update(schema.taskSteps)
        .set({ endedAt: null })
        .where(eq(schema.taskSteps.id, done.id));
      await db.insert(schema.taskEvents).values({
        taskId: id,
        taskStepId: done.id,
        eventType: kind.event,
        payload: { stepId: kind.source, endedAt: null },
      });

      await deliver(id);

      expect(await recorded(id, done)).toHaveLength(2);
      await expectHandedOn(id);
    });
  });

  describe('a duplicate delivery of the advance of a skipped step', () => {
    const deliver = (taskId: string) =>
      processTaskJob(
        job(TASK_JOB_NAMES.ADVANCE_STEP, { taskId, userId, stepId: A, round: 0, epoch: 3 }),
      );
    const loseHandOff = async (id: string) => {
      await db
        .update(schema.tasks)
        .set({ currentStepId: A, currentRound: 0 })
        .where(eq(schema.tasks.id, id));
      h.adds.length = 0;
    };
    const skippedEvents = async (id: string, skippedId: string) =>
      (await events(id, 'step.skipped')).filter((e) => e.taskStepId === skippedId);

    it('records step.skipped once for a step the api skipped, however often its advance is delivered', async () => {
      const id = await make({ repositoryId });
      const skipped = await row(id, A, 'skipped', { endedAt: DEAD_AT, updatedAt: DEAD_AT });

      await deliver(id);
      await loseHandOff(id);
      await deliver(id);

      expect((await skippedEvents(id, skipped.id)).map((e) => e.payload)).toMatchObject([
        { stepId: A, endedAt: DEAD_AT.toISOString() },
      ]);
      expect((await task(id)).currentStepId).toBe(B);
      expect(h.adds).toEqual([
        {
          name: TASK_JOB_NAMES.ADVANCE_STEP,
          data: { taskId: id, userId, stepId: B, round: 0, epoch: 3 },
        },
      ]);
    });

    it('records it again for a skip that ended at another time', async () => {
      const id = await make({ repositoryId });
      const skipped = await row(id, A, 'skipped', { endedAt: DEAD_AT, updatedAt: DEAD_AT });
      await deliver(id);
      await loseHandOff(id);
      const later = new Date(DEAD_AT.getTime() + 60_000);
      await db
        .update(schema.taskSteps)
        .set({ endedAt: later, updatedAt: later })
        .where(eq(schema.taskSteps.id, skipped.id));

      await deliver(id);

      expect(await skippedEvents(id, skipped.id)).toHaveLength(2);
    });
  });

  describe('a registered handoff target absent from the run list', () => {
    it.each(['loop_back', 'revise', 'continue'] as const)(
      'refuses %s with its own reason code before reset',
      async (kind) => {
        const sourceId = kind === 'revise' ? REVISER : REVIEW;
        const id = await make({
          type: LOOP_TYPE,
          currentStepId: sourceId,
          runListSnapshot: [FIX_LOOP_TARGET_STEP_ID, sourceId],
        });
        const source = await row(id, sourceId, kind === 'continue' ? 'waiting_form' : 'done');
        const target = stepRegistry.require(FIX_LOOP_TARGET_STEP_ID);
        const def = stepRegistry.require(sourceId);
        const ctx = ctxFor(id, [FIX_LOOP_TARGET_STEP_ID, sourceId], {
          workflowType: LOOP_TYPE as WorkflowType,
          currentStepId: sourceId,
        });
        const before = await task(id);
        const list = vi.spyOn(runLists, 'buildRunList');
        if (kind !== 'revise') list.mockResolvedValueOnce([target, def]);
        list.mockResolvedValueOnce([def]);
        try {
          const operation =
            kind === 'continue'
              ? resolveFixLoopGate(db, ctx, source, 'continue', 0, '')
              : handleResult(
                  db,
                  ctx,
                  sourceId,
                  kind === 'revise'
                    ? {
                        status: 'revise',
                        row: source,
                        targetStepId: target.metadata.id,
                        sourceStepId: sourceId,
                      }
                    : {
                        status: 'loop_back',
                        row: source,
                        diagnosis: 'defect',
                        sourceStepId: sourceId,
                      },
                );
          await expect(operation).rejects.toMatchObject({
            code: 'step-not-in-run-list',
            ids: [target.metadata.id],
            message: `the run list does not include the requested step: ${target.metadata.id}`,
          });
          expect(await task(id)).toEqual(before);
          expect(await stepRow(source.id)).toEqual(source);
          expect(await events(id, 'step.revise')).toEqual([]);
          expect(await events(id, 'fix_loop.started')).toEqual([]);
          expect(await events(id, 'fix_loop.continued')).toEqual([]);
          expect(h.adds).toEqual([]);
        } finally {
          list.mockRestore();
        }
      },
    );

    it('marks an ADVANCE dead with accurate reason copy and the same unresolved payload', async () => {
      const id = await make({
        repositoryId,
        currentStepId: REVISER,
        runListSnapshot: [REVISER],
      });
      await row(id, REVISER, 'done', { output: {}, endedAt: DEAD_AT });
      await processTaskJob(
        job(TASK_JOB_NAMES.ADVANCE_STEP, {
          taskId: id,
          userId,
          stepId: REVISER,
          round: 0,
          epoch: 3,
        }),
      );
      const reason = `the run list does not include the requested step: ${FIX_LOOP_TARGET_STEP_ID}`;
      expect(await task(id)).toMatchObject({
        status: 'running',
        deadAt: expect.any(Date),
        deadReason: reason,
        orchestrationEpoch: 3,
      });
      const [dead] = await events(id, 'task.dead');
      expect(dead?.payload).toMatchObject({
        reason,
        unresolved: [FIX_LOOP_TARGET_STEP_ID],
        stepId: REVISER,
        round: 0,
      });
      expect(h.adds).toEqual([]);
    });
  });

  describe('a walk that finds the task on a step outside its run list', () => {
    it('names no unresolved id when the finished step is registered', async () => {
      const id = await make({ runListSnapshot: [B], currentStepId: A });
      const finished = await row(id, A, 'done');

      await handleResult(db, ctxFor(id, [B]), A, { status: 'done', row: finished, output: {} });

      expect((await task(id)).deadAt).toBeInstanceOf(Date);
      const [dead] = await events(id, 'task.dead');
      expect(dead?.payload).toMatchObject({ unresolved: [], stepId: A, round: 0 });
      expect((await task(id)).deadReason).toContain(A);
    });

    it('names no unresolved id when a fix-loop gate is accepted on a registered step', async () => {
      const id = await make({ runListSnapshot: [B], currentStepId: A });
      const gate = await row(id, A, 'waiting_form');

      await resolveFixLoopGate(db, ctxFor(id, [B]), gate, 'accept', 0, '');

      expect((await task(id)).deadAt).toBeInstanceOf(Date);
      const [dead] = await events(id, 'task.dead');
      expect(dead?.payload).toMatchObject({ unresolved: [], stepId: A });
    });

    it('still names the target of a revise that does not resolve', async () => {
      const id = await make({ runListSnapshot: [A, B], currentStepId: A });
      const finished = await row(id, A, 'done');

      await handleResult(db, ctxFor(id, [A, B]), A, {
        status: 'revise',
        row: finished,
        targetStepId: GONE,
        sourceStepId: A,
      });

      const [dead] = await events(id, 'task.dead');
      expect(dead?.payload).toMatchObject({ unresolved: [GONE], stepId: A });
    });
  });

  describe('an answered fix-loop gate that reopens the task', () => {
    const FAILED = { status: 'failed' as const, completedAt: DEAD_AT };
    const LOOP = [FIX_LOOP_TARGET_STEP_ID, REVIEW];
    const parked = async (
      gateStep: string,
      snapshot: string[],
      over: Partial<typeof schema.tasks.$inferInsert> = {},
    ) => {
      const id = await make({
        repositoryId,
        currentStepId: gateStep,
        runListSnapshot: snapshot,
        ...over,
      });
      return { id, gate: await row(id, gateStep, 'waiting_form') };
    };
    const expectParked = async (id: string, gate: StepRow) => {
      expect(await stepRow(gate.id)).toMatchObject({ status: 'waiting_form', endedAt: null });
      expect(await events(id, 'fix_loop.accepted')).toHaveLength(0);
      expect(await events(id, 'fix_loop.continued')).toHaveLength(0);
      expect(await events(id, 'fix_loop.requested')).toHaveLength(0);
      expect(h.adds).toEqual([]);
    };

    it('leaves the gate parked and records no accept when a hold lands after the early check', async () => {
      const { id, gate } = await parked(A, [A, B], FAILED);
      vi.spyOn(configService, 'getFresh').mockResolvedValue('draining');

      await expect(
        resolveFixLoopGate(db, ctxFor(id, [A, B], { status: 'failed' }), gate, 'accept', 0, ''),
      ).rejects.toMatchObject({ name: 'NewWorkHeld' });

      await expectParked(id, gate);
      expect(await task(id)).toMatchObject({ status: 'failed', currentStepId: A });
    });

    it('leaves the gate parked and records no accept when a Retry moved the task on', async () => {
      const { id, gate } = await parked(A, [A, B], { orchestrationEpoch: 4 });

      await resolveFixLoopGate(db, ctxFor(id, [A, B]), gate, 'accept', 0, '');

      await expectParked(id, gate);
      expect(await task(id)).toMatchObject({
        status: 'running',
        currentStepId: A,
        orchestrationEpoch: 4,
      });
    });

    it('closes the gate, records the accept and reopens a failed task together, and hands it on', async () => {
      const { id, gate } = await parked(A, [A, B], FAILED);

      await resolveFixLoopGate(db, ctxFor(id, [A, B], { status: 'failed' }), gate, 'accept', 0, '');

      expect(await stepRow(gate.id)).toMatchObject({ status: 'done' });
      expect(await events(id, 'fix_loop.accepted')).toHaveLength(2);
      expect(await isFixLoopSuppressed(db, id)).toBe(true);
      expect(await task(id)).toMatchObject({
        status: 'running',
        currentStepId: B,
        completedAt: null,
      });
      expect(h.adds).toEqual([
        {
          name: TASK_JOB_NAMES.ADVANCE_STEP,
          data: { taskId: id, userId, stepId: B, round: 0, epoch: 3 },
        },
      ]);
    });

    it.each(['draining', 'maintenance'])(
      'leaves the gate parked and records nothing when the system turns %s after the early check, answering continue',
      async (state) => {
        const { id, gate } = await parked(REVIEW, LOOP, FAILED);
        vi.spyOn(configService, 'getFresh').mockResolvedValue(state);

        await expect(
          resolveFixLoopGate(
            db,
            ctxFor(id, LOOP, { status: 'failed', currentStepId: REVIEW }),
            gate,
            'continue',
            1,
            'use the other flag',
          ),
        ).rejects.toMatchObject({ name: 'NewWorkHeld' });

        await expectParked(id, gate);
        expect(await task(id)).toMatchObject({ status: 'failed', currentStepId: REVIEW });
      },
    );

    it('closes the gate, records the directive and reopens a failed task together, answering continue', async () => {
      const { id, gate } = await parked(REVIEW, LOOP, FAILED);

      await resolveFixLoopGate(
        db,
        ctxFor(id, LOOP, { status: 'failed', currentStepId: REVIEW }),
        gate,
        'continue',
        1,
        'use the other flag',
      );

      expect(await stepRow(gate.id)).toMatchObject({ status: 'done' });
      expect(await events(id, 'fix_loop.requested')).toMatchObject([
        { payload: { sourceStepId: 'fix-loop-gate', round: 2 } },
      ]);
      expect(await events(id, 'fix_loop.continued')).toMatchObject([
        { payload: { round: 2, directed: true } },
      ]);
      expect(await task(id)).toMatchObject({
        status: 'running',
        currentStepId: FIX_LOOP_TARGET_STEP_ID,
        currentRound: 2,
      });
      expect(h.adds).toEqual([
        {
          name: TASK_JOB_NAMES.ADVANCE_STEP,
          data: { taskId: id, userId, stepId: FIX_LOOP_TARGET_STEP_ID, round: 2, epoch: 3 },
        },
      ]);
    });
  });

  describe('boot order', () => {
    const orphanedRun = async (taskId: string) => {
      const step = await row(taskId, A, 'waiting_cli');
      return run(taskId, step.id, { startedAt: DEAD_AT });
    };
    const reconcile = () => {
      const advances: Sent[] = [];
      return {
        advances,
        deps: {
          enqueueAdvance: async (
            taskId: string,
            _userId: string,
            stepId: string,
            round: number,
            epoch: number,
          ) => {
            advances.push({ kind: 'advance', taskId, stepId, round, epoch });
          },
          queuedInvocationIds: async () => new Set<string>(),
        },
      };
    };

    it('ends the orphaned run of a revived task when the revive comes first', async () => {
      const id = await makeDead();
      const orphan = await orphanedRun(id);
      const revive = recorder();
      const after = reconcile();

      await reconcileDeadTasks(db, revive.deps);
      expect((await runOf(orphan.id)).endedAt).toBeNull();
      await reconcileOrphanedSteps(db, after.deps);

      expect((await runOf(orphan.id)).endedAt).toBeInstanceOf(Date);
      expect(after.advances).toEqual([
        { kind: 'advance', taskId: id, stepId: A, round: 0, epoch: 5 },
      ]);
      expect((await task(id)).orchestrationEpoch).toBe(5);
    });

    it('leaves the run open when the reconcile comes first', async () => {
      const id = await makeDead();
      const orphan = await orphanedRun(id);
      const revive = recorder();
      const before = reconcile();

      await reconcileOrphanedSteps(db, before.deps);
      await reconcileDeadTasks(db, revive.deps);

      expect((await runOf(orphan.id)).endedAt).toBeNull();
      expect(before.advances).toEqual([]);
    });
  });
});
