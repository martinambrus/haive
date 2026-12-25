import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDatabase, schema, type Database } from '@haive/database';
import {
  CLI_EXEC_JOB_NAMES,
  CONFIG_KEYS,
  configService,
  TASK_JOB_NAMES,
  type CliExecJobPayload,
  type WorkflowType,
} from '@haive/shared';
import { DelayedError } from 'bullmq';
import { handleCliExecJob, startCliExecWorker } from '../src/queues/cli-exec/handlers.js';
import { whileInvocationHeld } from '../src/queues/cli-invocation-jobs.js';
import {
  endLostStepRuns,
  StalledTaskSweeper,
  type LostStepRunDeps,
} from '../src/queues/stalled-redrive.js';
import { processTaskJob } from '../src/queues/task-queue.js';
import { stepRegistry } from '../src/step-engine/registry.js';
import type { StepDefinition } from '../src/step-engine/step-definition.js';

// A step's CLI run that ends unrecorded after it is marked started (T898): the handler stamps
// started_at, then throws while loading the git identity. Called with no job, it does not know the
// attempt is the last, so it records nothing (a job's last attempt records the failure, T916) and
// stands in for any job that dies unrecorded: the row is started and unended, and the step waits on it. The sweep ends
// such a run as failed and resumes the step, once no cli-exec job names it, no handler of this worker
// holds it and no sandbox carries its id. Real Postgres and the real job handlers; docker, the
// queues, the stream and the git identity are faked.

const h = vi.hoisted(() => ({
  db: undefined as unknown,
  adds: [] as { name: string; data: Record<string, unknown> }[],
  cliJobs: [] as { data: { invocationId: string } }[],
  gitFails: false,
  exits: [] as string[],
  dockerCalls: [] as string[],
  processor: undefined as unknown as (job: unknown, token?: string) => Promise<unknown>,
}));

vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/redis.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/redis.js')>()),
  getBullRedis: () => ({}),
  // The agent-lane slot the processor reserves before its gates: the pool always has room.
  getRedis: () => ({
    scan: async () => ['0', []],
    del: async () => 0,
    eval: async () => [1, 0],
    hset: async () => 1,
    hdel: async () => 1,
  }),
  getPatientRedis: () => ({ scan: async () => ['0', []], del: async () => 0 }),
}));
vi.mock('bullmq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('bullmq')>()),
  Worker: class {
    constructor(_queue: string, processor: typeof h.processor) {
      h.processor = processor;
    }
    on() {}
  },
  Queue: class {
    async add(name: string, data: Record<string, unknown>) {
      h.adds.push({ name, data });
    }
    async getJobs() {
      return [];
    }
  },
}));
vi.mock('../src/queues/cli-exec/agent-pool-cap.js', async (original) => ({
  ...(await original<object>()),
  currentAgentCap: async () => 8,
  publishAgentCap: () => {},
}));
vi.mock('../src/queues/cli-exec/agent-reserve.js', async (original) => ({
  ...(await original<object>()),
  enforceRuntimeHolderReserve: async () => {},
}));
vi.mock('../src/queues/cli-exec/_shared.js', async (original) => ({
  ...(await original<object>()),
  getCliExecQueue: () => ({ getJobs: async () => h.cliJobs }),
}));
vi.mock('../src/sandbox/sandbox-kill.js', async (original) => ({
  ...(await original<object>()),
  listCliSandboxesForTask: async () => [],
  listSandboxesForInvocation: async (invocationId: string) => {
    h.dockerCalls.push(invocationId);
    return [];
  },
}));
vi.mock('../src/sandbox/task-auth-volume.js', async (original) => ({
  ...(await original<object>()),
  syncRefreshedAuthToUserVolumes: async () => null,
  findTaskAuthVolumes: async () => [],
  cleanupTaskAuthVolumes: async () => ({ removed: [], failed: [] }),
}));
vi.mock('../src/queues/cli-stream-publisher.js', async (original) => ({
  ...(await original<object>()),
  publishCliExit: async (invocationId: string) => {
    h.exits.push(invocationId);
  },
}));
vi.mock('../src/secrets/user-git-identity.js', () => ({
  resolveGitEnv: async () => {
    if (h.gitFails) throw new Error('git identity unreadable');
    return {};
  },
}));

const url = process.env.STALLED_LOST_RUN_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/stalled_lost_run_test'))
  throw new Error('Use a dedicated stalled_lost_run_test database for the lost run tests');

const TYPE = 'fnf898_lost_run';
const S = '01-cli-step';
const NEXT = '02-next-step';
const E = 3;
const MIN = 60_000;
const STALE_MS = 5 * MIN;
const OVERDUE = 10 * MIN;
const ago = (offsetMs: number) => new Date(Date.now() - offsetMs);
const LOST =
  'CLI run lost after it started: no queue job or sandbox is left for it. ' +
  'Retry the step; the worker log may say why it stopped.';

function llmStep(id: string, index: number): StepDefinition {
  return {
    metadata: {
      id,
      workflowType: 'workflow' as WorkflowType,
      index,
      title: id,
      description: 'lost run test stub',
      requiresCli: false,
    },
    async detect() {
      return {};
    },
    form() {
      return null;
    },
    shouldRun() {
      return true;
    },
    llm: { requiredCapabilities: [], buildPrompt: () => 'never dispatched' },
    async apply() {
      return {};
    },
  } as StepDefinition;
}

/** Deps that find nothing alive, recording the continuations asked for. */
function rig(over: Partial<LostStepRunDeps> = {}) {
  const resumed: string[] = [];
  const deps: LostStepRunDeps = {
    queuedInvocationIds: async () => new Set<string>(),
    invocationSandboxes: async () => [],
    publishExit: async () => {},
    resumeStep: async (run) => {
      resumed.push(run.invocationId);
    },
    ...over,
  };
  return { deps, resumed };
}

describe.skipIf(!url)('a step run that was started and then lost, on Postgres', () => {
  const EMAIL_INDEX = 'stalled-lost-run-test-user';
  let db: Database;
  let userId: string;
  let repositoryId: string;
  let bundleRoot: string;

  beforeAll(async () => {
    bundleRoot = await mkdtemp(path.join(os.tmpdir(), 'lost-run-bundles-'));
    db = createDatabase(url as string);
    h.db = db;
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, EMAIL_INDEX));
    const [user] = await db
      .insert(schema.users)
      .values({
        emailEncrypted: 'stalled-lost-run@test.local',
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
        name: 'stalled-lost-run',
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
    stepRegistry.override(llmStep(S, 1));
    stepRegistry.override(llmStep(NEXT, 2));
  });

  beforeEach(async () => {
    h.adds.length = 0;
    h.cliJobs.length = 0;
    h.exits.length = 0;
    h.dockerCalls.length = 0;
    h.gitFails = false;
    vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');
    vi.spyOn(configService, 'getBoolean').mockResolvedValue(false);
    await db.delete(schema.tasks).where(eq(schema.tasks.userId, userId));
  });

  afterAll(async () => {
    await db.delete(schema.tasks).where(eq(schema.tasks.userId, userId));
    await db.delete(schema.taskTypeDefinitions).where(eq(schema.taskTypeDefinitions.slug, TYPE));
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, EMAIL_INDEX));
    await db.$client.end({ timeout: 5 });
    await rm(bundleRoot, { recursive: true, force: true });
  });

  /** A running task waiting on the CLI run of its current step, started long ago unless told. */
  const waiting = async (
    over: {
      task?: Partial<typeof schema.tasks.$inferInsert>;
      step?: Partial<typeof schema.taskSteps.$inferInsert>;
      run?: Partial<typeof schema.cliInvocations.$inferInsert>;
    } = {},
  ) => {
    const [task] = await db
      .insert(schema.tasks)
      .values({
        userId,
        repositoryId,
        type: TYPE,
        title: 'lost run',
        status: 'running',
        orchestrationEpoch: E,
        currentStepId: S,
        currentRound: 0,
        runListSnapshot: [S, NEXT],
        updatedAt: ago(OVERDUE),
        ...over.task,
      })
      .returning();
    const [step] = await db
      .insert(schema.taskSteps)
      .values({
        taskId: task!.id,
        stepId: S,
        stepIndex: 1,
        runSeq: 0,
        round: 0,
        title: S,
        status: 'waiting_cli',
        detectOutput: {},
        startedAt: ago(2 * OVERDUE),
        updatedAt: ago(OVERDUE),
        ...over.step,
      })
      .returning();
    const runId = await seedRun(task!.id, step!.id, over.run);
    return { taskId: task!.id, rowId: step!.id, runId };
  };
  const seedRun = async (
    taskId: string,
    rowId: string,
    over: Partial<typeof schema.cliInvocations.$inferInsert> = {},
  ) => {
    const [run] = await db
      .insert(schema.cliInvocations)
      .values({
        taskId,
        taskStepId: rowId,
        mode: 'cli',
        prompt: 'lost run test',
        createdAt: ago(OVERDUE),
        startedAt: ago(OVERDUE),
        ...over,
      })
      .returning();
    return run!.id;
  };
  const runOf = async (id: string) =>
    (await db.select().from(schema.cliInvocations).where(eq(schema.cliInvocations.id, id)))[0]!;
  const rowOf = async (id: string) =>
    (await db.select().from(schema.taskSteps).where(eq(schema.taskSteps.id, id)))[0]!;
  const taskOf = async (id: string) =>
    (await db.select().from(schema.tasks).where(eq(schema.tasks.id, id)))[0]!;
  const job = (data: Record<string, unknown>) =>
    ({
      id: randomUUID(),
      name: TASK_JOB_NAMES.ADVANCE_STEP,
      data,
      timestamp: Date.now(),
      moveToDelayed: async () => undefined,
    }) as unknown as Parameters<typeof processTaskJob>[0];
  const sweep = () =>
    new StalledTaskSweeper({ db, staleMs: STALE_MS, bundleOrphans: { root: bundleRoot } }).sweep();

  it('T898: a run whose handler threw before it ran is ended by the sweep, and its step fails', async () => {
    const { taskId, rowId, runId } = await waiting({ run: { startedAt: null } });
    const payload: CliExecJobPayload = {
      invocationId: runId,
      taskId,
      taskStepId: rowId,
      userId,
      cliProviderId: null,
      kind: 'cli',
      spec: {},
      timeoutMs: MIN,
    };
    h.gitFails = true;
    // Two calls with no job, as two unrecorded attempts: each stamps the start and throws before the run.
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(handleCliExecJob(db, payload)).rejects.toThrow('git identity unreadable');
    }
    const left = await runOf(runId);
    expect(left.startedAt, 'the run was marked started').not.toBeNull();
    expect(left.endedAt, 'and never ended').toBeNull();
    // Now both attempts are spent: no job names it. Age it past the sweep's cutoff.
    await db
      .update(schema.cliInvocations)
      .set({ startedAt: ago(OVERDUE) })
      .where(eq(schema.cliInvocations.id, runId));

    await sweep();

    const ended = await runOf(runId);
    expect(ended.endedAt, 'the sweep ended the lost run').not.toBeNull();
    expect(ended).toMatchObject({ exitCode: -1, errorMessage: LOST, supersededAt: null });
    expect(h.dockerCalls, 'after docker said no sandbox of it is left').toEqual([runId]);
    expect(h.exits, 'and closed its terminal stream').toEqual([runId]);
    expect(h.adds).toEqual([
      {
        name: TASK_JOB_NAMES.ADVANCE_STEP,
        data: { taskId, userId, stepId: S, round: 0, epoch: E },
      },
    ]);
    expect((await taskOf(taskId)).orchestrationEpoch, 'no epoch bump').toBe(E);

    await processTaskJob(job(h.adds[0]!.data));

    expect(await rowOf(rowId)).toMatchObject({
      status: 'failed',
      errorMessage: `cli invocation failed: ${LOST}`,
    });
    expect(await taskOf(taskId)).toMatchObject({ status: 'failed' });
  });

  // The processor's gates, which `handleCliExecJob` skips: a redelivery of a run whose first attempt
  // threw must not be held back by the row that attempt left started, or the sweep never gets it.
  const invoke = (payload: CliExecJobPayload) =>
    h.processor(
      {
        id: randomUUID(),
        name: CLI_EXEC_JOB_NAMES.INVOKE,
        data: payload,
        moveToDelayed: async () => undefined,
      },
      'token',
    );
  const payloadOf = (runId: string, taskId: string, rowId: string): CliExecJobPayload => ({
    invocationId: runId,
    taskId,
    taskStepId: rowId,
    userId,
    cliProviderId: null,
    kind: 'cli',
    spec: {},
    timeoutMs: MIN,
  });
  const agentCap = (cap: number) =>
    vi
      .spyOn(configService, 'getNumber')
      .mockImplementation(async (key, fallback) =>
        key === CONFIG_KEYS.MAX_PARALLEL_AGENTS_PER_TASK ? cap : (fallback ?? 0),
      );

  it('T898: at the per-task agent cap, lost runs do not hold back their own retries', async () => {
    const { taskId, rowId, runId } = await waiting({
      run: { startedAt: null, mode: 'agent_mining' },
    });
    const sibling = await seedRun(taskId, rowId, { startedAt: null, mode: 'agent_mining' });
    agentCap(1);
    await startCliExecWorker();
    h.gitFails = true;
    for (const id of [runId, runId, sibling, sibling]) {
      await expect(invoke(payloadOf(id, taskId, rowId))).rejects.toThrow('git identity unreadable');
    }
    await db
      .update(schema.cliInvocations)
      .set({ startedAt: ago(OVERDUE) })
      .where(eq(schema.cliInvocations.taskStepId, rowId));
    await sweep();
    expect((await runOf(runId)).errorMessage).toBe(LOST);
    expect((await runOf(sibling)).errorMessage).toBe(LOST);
  });

  it('still holds a new run while a run a handler is on fills the cap', async () => {
    const { taskId, rowId, runId } = await waiting({ run: { mode: 'agent_mining' } });
    const next = await seedRun(taskId, rowId, { startedAt: null, mode: 'agent_mining' });
    agentCap(1);
    await startCliExecWorker();
    await whileInvocationHeld(runId, () =>
      expect(invoke(payloadOf(next, taskId, rowId))).rejects.toBeInstanceOf(DelayedError),
    );
    expect((await runOf(next)).startedAt).toBeNull();
  });

  it('books the time since the lost start as idle and leaves the row waiting for the continuation', async () => {
    const { rowId, runId } = await waiting();
    const { deps, resumed } = rig();
    await expect(endLostStepRuns(db, deps, { staleMs: STALE_MS })).resolves.toBe(1);
    expect(resumed).toEqual([runId]);
    const row = await rowOf(rowId);
    expect(row.status).toBe('waiting_cli');
    expect(row.waitingStartedAt, 'the park is open again').not.toBeNull();
    expect(row.idleMs).toBeGreaterThanOrEqual(OVERDUE - MIN);
    // Ended once, whatever later passes see.
    await expect(endLostStepRuns(db, deps, { staleMs: STALE_MS })).resolves.toBe(0);
    expect(resumed).toHaveLength(1);
  });

  it('ends only the lost run of a fan-out and leaves its agent rows to the resolver', async () => {
    const { taskId, rowId, runId } = await waiting({ run: { mode: 'agent_mining' } });
    const sibling = await seedRun(taskId, rowId, { mode: 'agent_mining' });
    await db.insert(schema.taskStepAgentMinings).values([
      { taskStepId: rowId, agentId: 'lost', status: 'running', cliInvocationId: runId },
      { taskStepId: rowId, agentId: 'alive', status: 'running', cliInvocationId: sibling },
    ]);
    const { deps, resumed } = rig({ queuedInvocationIds: async () => new Set([sibling]) });
    await expect(endLostStepRuns(db, deps, { staleMs: STALE_MS })).resolves.toBe(1);
    expect(resumed).toEqual([runId]);
    expect((await runOf(sibling)).endedAt, 'the sibling a job still owes stands').toBeNull();
    const minings = await db
      .select()
      .from(schema.taskStepAgentMinings)
      .where(eq(schema.taskStepAgentMinings.taskStepId, rowId));
    expect(minings.map((m) => m.status)).toEqual(['running', 'running']);
    // A sibling is still running, so no idle is booked and no park opens.
    expect(await rowOf(rowId)).toMatchObject({ idleMs: 0, waitingStartedAt: null });
  });

  it.each([
    ['its handler ended', { endedAt: new Date(), exitCode: 0 }],
    ['a Retry superseded', { supersededAt: new Date() }],
  ])('leaves a run %s while docker answered as that left it', async (_who, write) => {
    const { runId } = await waiting();
    const { deps, resumed } = rig({
      invocationSandboxes: async () => {
        await db
          .update(schema.cliInvocations)
          .set(write)
          .where(eq(schema.cliInvocations.id, runId));
        return [];
      },
    });
    await expect(endLostStepRuns(db, deps, { staleMs: STALE_MS })).resolves.toBe(0);
    expect(await runOf(runId)).toMatchObject({ errorMessage: null, ...write });
    expect(resumed).toEqual([]);
  });

  it('leaves a run alone that a handler picked up while docker answered', async () => {
    const { runId } = await waiting();
    let release!: () => void;
    let held: Promise<unknown> = Promise.resolve();
    const { deps, resumed } = rig({
      invocationSandboxes: async () => {
        held = whileInvocationHeld(runId, () => new Promise<void>((done) => (release = done)));
        return [];
      },
    });
    try {
      await expect(endLostStepRuns(db, deps, { staleMs: STALE_MS })).resolves.toBe(0);
      expect((await runOf(runId)).endedAt).toBeNull();
      expect(resumed).toEqual([]);
    } finally {
      release();
      await held;
    }
  });

  const ALIVE: {
    why: string;
    seed?: Parameters<typeof waiting>[0];
    deps?: (runId: string) => Partial<LostStepRunDeps>;
    held?: true;
  }[] = [
    {
      why: 'a cli-exec job still names it',
      deps: (runId) => ({ queuedInvocationIds: async () => new Set([runId]) }),
    },
    {
      why: 'the cli-exec queue cannot be read',
      deps: () => ({ queuedInvocationIds: async () => null }),
    },
    {
      why: 'a sandbox of it is live',
      deps: () => ({ invocationSandboxes: async () => ['sandbox'] }),
    },
    { why: 'docker cannot say', deps: () => ({ invocationSandboxes: async () => null }) },
    { why: 'a handler of this worker holds it', held: true },
    { why: 'it started within the cutoff', seed: { run: { startedAt: ago(MIN) } } },
    {
      why: 'it never started (the unstarted run path owns it)',
      seed: { run: { startedAt: null } },
    },
    { why: 'it was superseded', seed: { run: { supersededAt: ago(MIN) } } },
    { why: 'the task failed', seed: { task: { status: 'failed' } } },
    { why: 'the task waits for a person', seed: { task: { status: 'waiting_user' } } },
    { why: 'the task is dead', seed: { task: { deadAt: ago(MIN) } } },
    { why: 'the task has moved past the row', seed: { task: { currentStepId: NEXT } } },
    { why: 'the task is on a later round of the step', seed: { task: { currentRound: 1 } } },
    { why: 'the row does not wait on its CLI', seed: { step: { status: 'running' } } },
  ];

  it.each(ALIVE)('leaves a run alone while $why', async ({ seed, deps, held }) => {
    const { runId } = await waiting(seed);
    const before = await runOf(runId);
    const { deps: rigged, resumed } = rig(deps?.(runId));
    const pass = () => endLostStepRuns(db, rigged, { staleMs: STALE_MS });
    await expect(held ? whileInvocationHeld(runId, pass) : pass()).resolves.toBe(0);
    expect(await runOf(runId)).toEqual(before);
    expect(resumed).toEqual([]);
  });
});
