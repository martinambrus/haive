import { beforeEach, describe, expect, it, vi } from 'vitest';

const USER = vi.hoisted(() => '00000000-0000-4000-8000-0000000000a1');
const h = vi.hoisted(() => ({
  db: undefined as unknown,
  add: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
  kill: vi.fn(async (_taskId: string) => ({ killed: 0, killConfirmed: true })),
}));

vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/queues.js', () => ({ getTaskQueue: () => ({ add: h.add }) }));
vi.mock('../src/lib/sandbox-kill.js', () => ({ killTaskSandboxes: h.kill }));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', USER);
    await next();
  },
  requireAdmin: async (_c: unknown, next: () => unknown) => next(),
}));

import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { liveTaskIdOfType, ONE_LIVE_UPGRADE_INDEX, schema } from '@haive/database';
import { createFakeDb, type FakeDbHandle } from '@haive/database/testing';
import { configService } from '@haive/shared';
import { taskRoutes } from '../src/routes/tasks/index.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import { withRepositoryTaskLock } from '../src/routes/upgrades.js';
import type { AppEnv } from '../src/context.js';
import { seedStepCatalog } from './step-flags-fixture.js';

const REPO = '00000000-0000-4000-8000-0000000000c1';
const TASK = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const STEP = '11d-skill-sync';

const app = new Hono<AppEnv>();
app.route('/', taskRoutes);
app.onError(errorHandler);
vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');

beforeEach(() => {
  h.add.mockClear();
  h.kill.mockClear();
});

type Revival = {
  name: string;
  step: Record<string, unknown>;
  task?: Record<string, unknown>;
  mining?: boolean;
  request: () => Response | Promise<Response>;
};

const json = (path: string, body: unknown) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
const stepAction = (action: string) => () =>
  json(`/${TASK}/steps/${STEP}/action`, { action, round: 0 });

const revivals: Revival[] = [
  {
    name: 'a task Retry at the step it stopped on',
    step: { status: 'failed' },
    request: () => json(`/${TASK}/action`, { action: 'retry' }),
  },
  {
    name: 'a task Retry from START',
    step: { status: 'failed' },
    task: { currentStepId: null },
    request: () => json(`/${TASK}/action`, { action: 'retry' }),
  },
  { name: 'a step Retry', step: { status: 'failed' }, request: stepAction('retry') },
  { name: 'a step Retry with AI', step: { status: 'failed' }, request: stepAction('retry_ai') },
  { name: 'a step Skip', step: { status: 'failed' }, request: stepAction('skip') },
  {
    name: 'a loop step Resume',
    step: { status: 'failed', iterationCount: 1 },
    request: stepAction('resume'),
  },
  {
    name: 'a fan-out step Resume',
    step: { status: 'failed' },
    mining: true,
    request: stepAction('resume'),
  },
  {
    name: 'an answer to a clarification',
    step: { status: 'waiting_form', waitingStartedAt: new Date() },
    request: () => json(`/${TASK}/steps/${STEP}/clarify`, { answer: 'keep both' }),
  },
  {
    name: 'an answer to the parked form',
    step: { status: 'waiting_form', waitingStartedAt: new Date() },
    request: () => json(`/${TASK}/steps/${STEP}/submit`, { values: {} }),
  },
  {
    name: 'a CLI switch on the failed step',
    step: { status: 'failed', iterationCount: 0 },
    request: () =>
      app.request(`/${TASK}/steps/${STEP}/cli-provider`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliProviderId: null }),
      }),
  },
];

/** A failed `type` task on a step, and beside it a task of `otherType` at `otherStatus`. */
function setup(
  type: string,
  revival: Revival,
  other?: { type: string; status: string },
  repo: Record<string, unknown> = {},
  conflicts: string[] = [],
) {
  const fake = createFakeDb({
    modules: schema.modules,
    tasks: schema.tasks,
    taskClaims: schema.taskClaims,
    taskSteps: schema.taskSteps,
    taskEvents: schema.taskEvents,
    cliInvocations: schema.cliInvocations,
    taskStepAgentMinings: schema.taskStepAgentMinings,
    taskStepCliChoices: schema.taskStepCliChoices,
    taskDagPlans: schema.taskDagPlans,
    repositories: schema.repositories,
    onboardingArtifacts: schema.onboardingArtifacts,
    projectStateConflicts: schema.projectStateConflicts,
    stepCatalog: schema.stepCatalog,
    taskTypeDefinitions: schema.taskTypeDefinitions,
  });
  seedStepCatalog(fake);
  fake.insert(schema.repositories, {
    id: REPO,
    userId: USER,
    name: 'repo',
    status: 'ready',
    renderContext: null,
    ...repo,
  });
  for (const unit of conflicts) {
    fake.insert(schema.projectStateConflicts, {
      repositoryId: REPO,
      unit,
      base: { v: 1 },
      local: { v: 2 },
      incoming: { v: 3 },
    });
  }
  fake.insert(schema.tasks, {
    id: TASK,
    userId: USER,
    repositoryId: REPO,
    type,
    title: type,
    status: 'failed',
    errorMessage: 'boom',
    orchestrationEpoch: 3,
    currentStepId: STEP,
    currentRound: 0,
    completedAt: fake.now(),
    ...revival.task,
  });
  if (type === 'onboarding_upgrade') {
    fake.insert(schema.tasks, {
      userId: USER,
      repositoryId: REPO,
      type: 'onboarding',
      title: 'onboarding',
      status: 'completed',
      completedAt: new Date(Date.now() - 60_000),
    });
  }
  if (other) {
    fake.insert(schema.tasks, {
      id: OTHER,
      userId: USER,
      repositoryId: REPO,
      type: other.type,
      title: other.type,
      status: other.status,
    });
  }
  const stepRow = fake.insert(schema.taskSteps, {
    taskId: TASK,
    stepId: STEP,
    stepIndex: 1,
    runSeq: 1,
    round: 0,
    idleMs: 0,
    ...revival.step,
  });
  if (revival.mining) {
    fake.insert(schema.taskStepAgentMinings, {
      taskStepId: (stepRow as { id: string }).id,
      agentId: 'peer-reviewer',
      status: 'failed',
    });
  }
  // This fixture has no release ledger rows. The detector's correlated SQL is tested on
  // PostgreSQL in task-claim-releases-db.test.ts, outside this admission-only fake.
  const handle = (tx: FakeDbHandle): FakeDbHandle => ({
    ...tx,
    query: {
      ...tx.query,
      taskClaimReleases: {
        findFirst: async () => undefined,
        findMany: async () => [],
      },
    },
    transaction: (work) => tx.transaction((nested) => work(handle(nested))),
  });
  h.db = handle(fake.db);
  const task = () => fake.rows(schema.tasks).find((r) => r.id === TASK)!;
  return { fake, task };
}

describe.each([
  [
    'an ordering pass',
    'plan_sequence',
    'another ordering pass',
    'plan_sequence',
    'Another ordering pass',
  ],
  ['an onboarding', 'onboarding', 'an upgrade', 'onboarding_upgrade', 'upgrade or rollback'],
  ['an upgrade', 'onboarding_upgrade', 'an onboarding', 'onboarding', 'Onboarding is still'],
  ['an onboarding', 'onboarding', 'another onboarding', 'onboarding', 'Onboarding is already'],
])('reviving a failed %s', (_n, type, _o, otherType, refusal) => {
  describe.each(revivals)('by $name', (revival) => {
    it.each(
      type === 'plan_sequence'
        ? ['queued', 'running', 'waiting_user']
        : ['created', 'queued', 'running', 'waiting_user'],
    )(`answers 409 and stays failed beside a live ${otherType} task (%s)`, async (status) => {
      const t = setup(type, revival, { type: otherType, status });
      const res = await revival.request();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: expect.stringContaining(refusal) });
      expect(t.task()).toMatchObject({ status: 'failed', orchestrationEpoch: 3 });
      expect(h.add).not.toHaveBeenCalled();
    });

    it('answers 409 while the reset holds the root claim', async () => {
      const t = setup(type, revival, undefined, {
        rootClaimedAt: new Date(),
        rootClaimKind: 'reset',
        rootClaimOwner: 'x',
      });
      const res = await revival.request();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: expect.stringContaining('being reset') });
      expect(t.task()).toMatchObject({ status: 'failed', orchestrationEpoch: 3 });
      expect(h.add).not.toHaveBeenCalled();
    });

    it('still revives with no live task beside it, or only a finished one', async () => {
      for (const other of [undefined, { type: otherType, status: 'completed' }]) {
        h.add.mockClear();
        const t = setup(type, revival, other);
        expect((await revival.request()).status).toBe(200);
        expect(t.task().status).not.toBe('failed');
        expect(h.add).toHaveBeenCalledTimes(1);
      }
    });
  });
});

describe('reviving when the repository lock wait times out', () => {
  it.each(revivals)('answers 409 busy by $name and changes nothing', async (revival) => {
    const t = setup('onboarding_upgrade', revival);
    const stepsBefore = t.fake.rows(schema.taskSteps);
    t.fake.hooks.beforeLock = (key) => {
      if (key !== `onboarding-upgrade:${REPO}`) return;
      throw Object.assign(new Error('Failed query'), {
        cause: Object.assign(new Error('canceling statement due to lock timeout'), {
          code: '55P03',
        }),
      });
    };
    const res = await revival.request();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'The repository is busy, try again', code: null });
    expect(t.task()).toMatchObject({ status: 'failed', orchestrationEpoch: 3 });
    expect(t.fake.rows(schema.taskSteps)).toEqual(stepsBefore);
    expect(h.add).not.toHaveBeenCalled();
  });
});

describe.each([
  ['an upgrade', undefined, 'upgraded'],
  ['a rollback', { mode: 'rollback' }, 'rolled back'],
])('reviving a failed %s after a repository reset', (_n, metadata, action) => {
  describe.each(revivals)('by $name', (revival) => {
    const failedWith = { ...revival, task: { ...revival.task, metadata } };

    it('answers 409 and stays failed once a reset has cut it off', async () => {
      const t = setup('onboarding_upgrade', failedWith, undefined, {
        onboardingResetAt: new Date(),
      });
      const res = await revival.request();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: expect.stringContaining(
          `no onboarding has finished since, so it cannot be ${action}`,
        ),
      });
      expect(t.task()).toMatchObject({ status: 'failed', orchestrationEpoch: 3 });
      expect(h.add).not.toHaveBeenCalled();
    });

    it('still revives when no reset happened', async () => {
      const t = setup('onboarding_upgrade', failedWith);
      expect((await revival.request()).status).toBe(200);
      expect(t.task().status).not.toBe('failed');
      expect(h.add).toHaveBeenCalledTimes(1);
    });
  });
});

describe.each([
  ['an upgrade', undefined],
  ['a rollback', { mode: 'rollback' }],
])('reviving a failed %s while a project state conflict is pending', (_n, metadata) => {
  describe.each(revivals)('by $name', (revival) => {
    const failedWith = { ...revival, task: { ...revival.task, metadata } };

    it('answers 409 naming the conflict and stays failed', async () => {
      const t = setup('onboarding_upgrade', failedWith, undefined, {}, [
        'project/render.json#acceptedAgentIds',
      ]);
      const res = await revival.request();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: expect.stringContaining('Accepted agents'),
      });
      expect(t.task()).toMatchObject({ status: 'failed', orchestrationEpoch: 3 });
      expect(h.add).not.toHaveBeenCalled();
    });
  });
});

describe('reviving a failed onboarding while a project state conflict is pending', () => {
  it('is not held by it: only an upgrade or a rollback writes the contested state', async () => {
    const revival = revivals[0]!;
    const t = setup('onboarding', revival, undefined, {}, ['project/render.json#framework']);
    expect((await revival.request()).status).toBe(200);
    expect(t.task().status).not.toBe('failed');
  });
});

describe('reviving a task of another type', () => {
  it('is not held by a live onboarding or upgrade', async () => {
    const t = setup('workflow', revivals[2]!, { type: 'onboarding_upgrade', status: 'running' });
    expect((await revivals[2]!.request()).status).toBe(200);
    expect(t.task().status).toBe('running');
  });
});

describe('an answer to the parked form of a failed upgrade that another upgrade overtakes', () => {
  it('answers 409 and leaves the form unanswered when the index refuses the revival', async () => {
    const answer = revivals.find((r) => r.name === 'an answer to the parked form')!;
    const t = setup('onboarding_upgrade', answer);
    const stepsBefore = t.fake.rows(schema.taskSteps);
    t.fake.hooks.beforeUpdate = (table) => {
      if (table !== schema.tasks) return;
      throw new Error('query failed', {
        cause: { code: '23505', constraint_name: ONE_LIVE_UPGRADE_INDEX },
      });
    };

    const res = await answer.request();

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: expect.stringContaining('already in progress'),
    });
    expect(t.task()).toMatchObject({ status: 'failed', orchestrationEpoch: 3 });
    expect(t.fake.rows(schema.taskSteps)).toEqual(stepsBefore);
    expect(t.fake.rows(schema.taskEvents)).toEqual([]);
    expect(h.add).not.toHaveBeenCalled();
  });
});

describe('creating an onboarding', () => {
  it.each(['the queued mark', 'the created event'])(
    'leaves no task row when %s fails',
    async (failing) => {
      const t = setup('onboarding', revivals[0]!);
      const refuseWrite = vi.fn(() => {
        throw new Error(`refused ${failing}`);
      });
      t.fake.hooks.beforeUpdate = async (table) => {
        if (failing === 'the queued mark' && table === schema.tasks) refuseWrite();
      };
      t.fake.hooks.beforeInsert = async (table) => {
        if (failing === 'the created event' && table === schema.taskEvents) refuseWrite();
      };
      const res = await json('/', { type: 'onboarding', title: 'Onboarding', repositoryId: REPO });
      expect(res.status).toBe(500);
      expect(refuseWrite).toHaveBeenCalledExactlyOnceWith();
      expect(h.add).not.toHaveBeenCalled();
      expect(t.fake.rows(schema.tasks).map((r) => r.id)).toEqual([TASK]);
    },
  );
});

describe('a task Retry from START that is refused', () => {
  const parked: Revival = {
    name: 'a task Retry from START',
    step: { status: 'waiting_form', waitingStartedAt: new Date(), formSchema: { title: 'f' } },
    task: { currentStepId: null },
    request: () => json(`/${TASK}/action`, { action: 'retry' }),
  };

  function withRun(type: string) {
    const t = setup(type, parked);
    const step = t.fake.rows(schema.taskSteps)[0]!;
    t.fake.insert(schema.cliInvocations, {
      taskId: TASK,
      taskStepId: step.id,
      mode: 'cli',
      prompt: 'implement',
    });
    const run = () => t.fake.rows(schema.cliInvocations)[0]!;
    const parkedStep = () => t.fake.rows(schema.taskSteps)[0]!;
    return { ...t, run, parkedStep };
  }

  const untouched = (t: ReturnType<typeof withRun>) => {
    expect(t.run()).toMatchObject({ supersededAt: null, endedAt: null });
    expect(t.parkedStep()).toMatchObject({ status: 'waiting_form' });
    expect(t.task()).toMatchObject({ status: 'failed', orchestrationEpoch: 3 });
    expect(h.kill).not.toHaveBeenCalled();
    expect(h.add).not.toHaveBeenCalled();
  };

  it.each(['onboarding', 'onboarding_upgrade'])(
    'touches nothing of a failed %s when an opposing task holds the lock first',
    async (type) => {
      const t = withRun(type);
      const other = type === 'onboarding' ? 'onboarding_upgrade' : 'onboarding';
      let fired = false;
      t.fake.hooks.beforeLock = () => {
        if (fired) return;
        fired = true;
        t.fake.insert(schema.tasks, {
          userId: USER,
          repositoryId: REPO,
          type: other,
          title: other,
          status: 'running',
        });
      };
      const res = await parked.request();
      expect(res.status).toBe(409);
      untouched(t);
    },
  );

  it('refuses an opposing creator that arrives mid-cleanup instead of failing after it', async () => {
    const t = withRun('onboarding');
    let creation: Promise<unknown> | undefined;
    t.fake.hooks.beforeUpdate = async (table) => {
      if (table !== schema.cliInvocations || creation) return;
      creation = withRepositoryTaskLock(t.fake.db as never, REPO, async (tx) => {
        if (await liveTaskIdOfType(tx, REPO, 'onboarding')) throw new Error('refused');
        await tx.insert(schema.tasks).values({
          userId: USER,
          repositoryId: REPO,
          type: 'onboarding_upgrade',
          title: 'upgrade',
          status: 'running',
        });
      }).catch((err: unknown) => err);
      await Promise.race([creation, new Promise((r) => setTimeout(r, 20))]);
    };
    const res = await parked.request();
    const outcome = await creation;
    expect(res.status).toBe(200);
    expect(outcome).toBeInstanceOf(Error);
    expect(t.task()).toMatchObject({ status: 'queued', orchestrationEpoch: 4 });
    expect(t.fake.rows(schema.tasks).filter((r) => r.type === 'onboarding_upgrade')).toEqual([]);
  });

  it.each(['onboarding', 'workflow'])(
    'touches nothing of a %s when a Cancel lands before the task is requeued',
    async (type) => {
      const t = withRun(type);
      t.fake.hooks.beforeUpdate = (table) => {
        if (table !== schema.tasks) return;
        t.fake.hooks.beforeUpdate = null;
        t.fake.patch(schema.tasks, TASK, { status: 'cancelled' });
      };
      const res = await parked.request();
      expect(res.status).toBe(409);
      expect(t.run()).toMatchObject({ supersededAt: null, endedAt: null });
      expect(t.parkedStep()).toMatchObject({ status: 'waiting_form' });
      expect(h.kill).not.toHaveBeenCalled();
      expect(h.add).not.toHaveBeenCalled();
    },
  );

  it.each(['onboarding', 'onboarding_upgrade', 'workflow'])(
    'still requeues a failed %s, supersedes its run, re-offers the form and kills',
    async (type) => {
      const t = withRun(type);
      const res = await parked.request();
      expect(res.status).toBe(200);
      expect(t.run()).toMatchObject({ exitCode: 137, supersededAt: expect.any(Date) });
      expect(t.parkedStep()).toMatchObject({ status: 'pending', waitingStartedAt: null });
      expect(t.task()).toMatchObject({ status: 'queued', orchestrationEpoch: 4 });
      expect(h.kill).toHaveBeenCalled();
      expect(h.add).toHaveBeenCalledTimes(1);
    },
  );
});

describe('reviving a task whose repository was deleted', () => {
  describe.each(['workflow', 'onboarding', 'onboarding_upgrade', 'kb_author'])('%s', (type) => {
    it.each(revivals)('refuses $name with an actionable 409', async (revival) => {
      const t = setup(type, revival);
      await t.fake.db.delete(schema.repositories).where(eq(schema.repositories.id, REPO));
      const res = await revival.request();
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: 'task_repository_deleted',
        error: 'The repository of this task was deleted; it cannot be retried.',
      });
      expect(t.task()).toMatchObject({ status: 'failed', orchestrationEpoch: 3 });
      expect(h.add).not.toHaveBeenCalled();
    });
  });
  it('still admits a task explicitly created without a repository', async () => {
    const revival = revivals[0]!;
    const t = setup('kb_author', revival);
    await t.fake.db.delete(schema.repositories).where(eq(schema.repositories.id, REPO));
    await t.fake.db
      .update(schema.tasks)
      .set({ repositoryId: null, metadata: { anchorRepositoryId: null } })
      .where(eq(schema.tasks.id, TASK));
    const res = await revival.request();
    expect(res.status).toBe(200);
  });
});

describe('T594 C2: workflow revival during checkout rebuild', () => {
  it.each(revivals)('refuses $name while the root lease remains held', async (revival) => {
    const t = setup('workflow', revival, undefined, {
      rootClaimedAt: new Date(),
      rootClaimKind: 'rebuild',
    });
    const res = await revival.request();
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('being rebuilt from its source');
    expect(t.task().status).toBe('failed');
    expect(h.add).not.toHaveBeenCalled();
    expect(h.kill).not.toHaveBeenCalled();
  });
});

describe('T594 M1: live workflow actions retain admission under a root claim', () => {
  it.each(
    ['running', 'paused', 'waiting_user'].flatMap((status) =>
      [2, 3, 4, 9].map((index) => ({ status, revival: revivals[index]! })),
    ),
  )('admits $revival.name on a $status task', async ({ status, revival }) => {
    const t = setup('workflow', revival, undefined, {
      rootClaimedAt: new Date(),
      rootClaimKind: 'verify',
    });
    t.fake.patch(schema.tasks, TASK, { status });
    const res = await revival.request();
    expect(res.status, await res.text()).toBe(200);
  });
});

it.each(['plan_build', 'plan_sequence'])(
  'Skip names a %s blocker without Retry wording',
  async (type) => {
    const revival = revivals[4]!;
    setup('plan_sequence', revival, { type, status: 'running' });
    const response = await revival.request();
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: string };
    expect(body).toMatchObject({
      taskId: OTHER,
      error: expect.stringContaining(type === 'plan_build' ? 'plan build' : 'ordering pass'),
    });
    expect(body.error).not.toContain('retrying');
  },
);
