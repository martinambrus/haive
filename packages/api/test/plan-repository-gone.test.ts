import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const USER = vi.hoisted(() => '00000000-0000-4000-8000-0000000000a1');
const h = vi.hoisted(() => ({ db: undefined as unknown }));
// The fence's own transaction is covered by admitted-checkout-mutation.test.ts; here it would
// be taken for the route's transaction by these tests' spies on `db.transaction`.
vi.mock('../src/lib/admitted-checkout-mutation.js', async () => {
  const { withCheckoutMutation } = await import('@haive/shared/checkout-access');
  const { assertNewWorkAllowed } = await import('../src/middleware/maintenance.js');
  return {
    admitUnderFence: async (): Promise<void> => undefined,
    withAdmittedCheckoutMutation: async (
      ...args: Parameters<typeof withCheckoutMutation>
    ): Promise<unknown> => {
      await assertNewWorkAllowed();
      return withCheckoutMutation(...args);
    },
  };
});
vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/queues.js', () => ({ getTaskQueue: vi.fn() }));
vi.mock('../src/lib/plan-mirror.js', () => ({
  enqueuePlanMirrorRefresh: vi.fn(),
  pullPlanMirror: vi.fn(),
  savePlanMirror: vi.fn(),
}));
vi.mock('../src/lib/spawn-plan-task.js', () => ({ spawnPlanTask: vi.fn() }));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', USER);
    await next();
  },
  requireAdmin: async (_c: unknown, next: () => unknown) => next(),
}));

import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { PlanPatchError } from '@haive/shared/plan';
import { configService } from '@haive/shared';
import { planRoutes } from '../src/routes/plan.js';
import {
  enqueuePlanMirrorRefresh,
  savePlanMirror,
  pullPlanMirror,
} from '../src/lib/plan-mirror.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const REPO = '00000000-0000-4000-8000-0000000000c1';
const FROM = '00000000-0000-4000-8000-0000000000d1';
const TO = '00000000-0000-4000-8000-0000000000d2';
const app = new Hono<AppEnv>();
app.route('/', planRoutes);
app.onError(errorHandler);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(configService, 'getFresh').mockResolvedValue('normal');
});

afterEach(() => vi.restoreAllMocks());

describe('a plan write for a repository that was deleted meanwhile', () => {
  it('is a 404, not a 400 or a 500', async () => {
    const fake = createFakeDb({
      repositories: schema.repositories,
      planNodes: schema.planNodes,
      planNodeEdges: schema.planNodeEdges,
      planMirrorState: schema.planMirrorState,
    });
    fake.insert(schema.repositories, { id: REPO, userId: USER, name: 'repo', status: 'ready' });
    h.db = fake.db;
    // The route proves the caller owns the repository, then reads the plan switch, then patches:
    // the delete lands between the first two, so the patch is the first thing to find it gone.
    vi.spyOn(configService, 'get').mockImplementation(async () => {
      await fake.db.delete(schema.repositories).where(eq(schema.repositories.id, REPO));
      return 'true';
    });

    const response = await app.request(`/${REPO}/plan/edges`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fromNodeId: FROM, toNodeId: TO, kind: 'depends_on' }),
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'plan_repository_gone' });
    expect(enqueuePlanMirrorRefresh).not.toHaveBeenCalled();
  });
});

describe('deleting a plan after its repository disappears', () => {
  it.each(['plan', 'node'] as const)(
    'retries a CAS conflict deleting a %s without a caller version',
    async (target) => {
      const fake = createFakeDb({
        repositories: schema.repositories,
        tasks: schema.tasks,
        planNodes: schema.planNodes,
        planNodeEdges: schema.planNodeEdges,
        planMirrorState: schema.planMirrorState,
      });
      fake.insert(schema.repositories, { id: REPO, userId: USER, name: 'repo', status: 'ready' });
      fake.insert(schema.planNodes, {
        id: FROM,
        repositoryId: REPO,
        parentId: null,
        title: 'Plan',
        path: `/${FROM}/`,
        version: 1,
      });
      h.db = fake.db;
      vi.spyOn(configService, 'get').mockResolvedValue('true');
      const patch = vi
        .fn()
        .mockRejectedValueOnce(new PlanPatchError('conflict', 'concurrent edit'))
        .mockResolvedValue({ deleted: [FROM] });
      // Only whole-plan deletion holds the task key across both patch savepoints.
      const transaction = fake.db.transaction.bind(fake.db);
      const outer = vi.spyOn(fake.db, 'transaction');
      if (target === 'plan') {
        outer.mockImplementation((run) =>
          transaction((tx) => {
            tx.transaction = patch;
            return run(tx);
          }),
        );
      } else {
        outer.mockImplementation(patch);
      }
      const response = await app.request(
        `/${REPO}/plan${target === 'node' ? `/nodes/${FROM}` : ''}`,
        {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ confirm: 'repo' }),
        },
      );
      expect(patch).toHaveBeenCalledTimes(2);
      if (target === 'plan') expect(outer).toHaveBeenCalledOnce();
      expect(response.status).toBe(200);
    },
  );
  it('maps the applier refusal to 404 and does not enqueue a refresh', async () => {
    const fake = createFakeDb({
      repositories: schema.repositories,
      tasks: schema.tasks,
      planNodes: schema.planNodes,
      planNodeEdges: schema.planNodeEdges,
      planMirrorState: schema.planMirrorState,
    });
    fake.insert(schema.repositories, { id: REPO, userId: USER, name: 'repo', status: 'ready' });
    fake.insert(schema.planNodes, {
      id: FROM,
      repositoryId: REPO,
      parentId: null,
      title: 'Plan',
      path: `/${FROM}/`,
      version: 1,
    });
    h.db = fake.db;
    const transaction = fake.db.transaction.bind(fake.db);
    // Ownership and the root have been read; the real applier first discovers the deletion.
    const patch = vi.spyOn(fake.db, 'transaction').mockImplementationOnce(async (run) => {
      await fake.db.delete(schema.repositories).where(eq(schema.repositories.id, REPO));
      return transaction(run);
    });
    const response = await app.request(`/${REPO}/plan`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: 'repo' }),
    });
    expect(patch).toHaveBeenCalledOnce();
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'plan_repository_gone' });
    expect(enqueuePlanMirrorRefresh).not.toHaveBeenCalled();
  });
});

describe('deleting the whole plan while the system drains', () => {
  it.each(['draining', 'maintenance'])(
    'answers 503 while %s, with no claim, no plan write and no mirror removal',
    async (state) => {
      const fake = createFakeDb({
        repositories: schema.repositories,
        tasks: schema.tasks,
        planNodes: schema.planNodes,
        planNodeEdges: schema.planNodeEdges,
        planMirrorState: schema.planMirrorState,
      });
      fake.insert(schema.repositories, { id: REPO, userId: USER, name: 'repo', status: 'ready' });
      fake.insert(schema.planNodes, {
        id: FROM,
        repositoryId: REPO,
        parentId: null,
        title: 'Plan',
        path: `/${FROM}/`,
        version: 1,
      });
      h.db = fake.db;
      vi.spyOn(configService, 'getFresh').mockResolvedValue(state);
      const patch = vi.spyOn(fake.db, 'transaction').mockResolvedValue({ deleted: [FROM] });
      let writes = 0;
      fake.hooks.beforeUpdate = (table) => {
        if (table === schema.repositories) writes += 1;
      };
      fake.hooks.beforeDelete = () => {
        writes += 1;
      };
      const response = await app.request(`/${REPO}/plan`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: 'repo' }),
      });
      expect(response.status).toBe(503);
      expect(writes).toBe(0);
      expect(patch).not.toHaveBeenCalled();
      expect(enqueuePlanMirrorRefresh).not.toHaveBeenCalled();
    },
  );
});

describe('snapshot action failure text', () => {
  it.each(['save', 'pull'] as const)(
    '%s hides server paths and preserves refusal wording',
    async (action) => {
      const fake = createFakeDb({ repositories: schema.repositories, tasks: schema.tasks });
      fake.insert(schema.repositories, { id: REPO, userId: USER, name: 'repo', status: 'ready' });
      h.db = fake.db;
      vi.spyOn(configService, 'get').mockResolvedValue('true');
      const operation = vi.mocked(action === 'save' ? savePlanMirror : pullPlanMirror);
      for (const [raw, expected] of [
        [
          'git branch failed in /srv/private/repo: fatal: bad config',
          'git branch failed in [path]: fatal: bad config',
        ],
        [
          'a merge or rebase is open; finish it before saving the plan',
          'a merge or rebase is open; finish it before saving the plan',
        ],
        [
          "git push failed: unable to access 'https://github.com/o/r.git/': 403",
          "git push failed: unable to access 'https://github.com/o/r.git/': 403",
        ],
      ]) {
        operation.mockRejectedValueOnce(new Error(raw));
        const response = await app.request(`/${REPO}/plan/snapshot/${action}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          error: expected,
          code: `plan_snapshot_${action}_failed`,
        });
      }
    },
  );
});

describe('a busy plan writer', () => {
  it('returns an explicit retryable 409 without refreshing or authenticating again', async () => {
    const fake = createFakeDb({ repositories: schema.repositories, planNodes: schema.planNodes });
    fake.insert(schema.repositories, { id: REPO, userId: USER, name: 'repo', status: 'ready' });
    h.db = fake.db;
    vi.spyOn(configService, 'get').mockResolvedValue('true');
    vi.spyOn(fake.db, 'transaction').mockRejectedValueOnce(
      new PlanPatchError('busy', 'The plan is busy. Try again.'),
    );
    const response = await app.request(`/${REPO}/plan/edges`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fromNodeId: FROM, toNodeId: TO, kind: 'depends_on' }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'plan_busy',
      error: 'The plan is busy. Try again.',
    });
    expect(enqueuePlanMirrorRefresh).not.toHaveBeenCalled();
  });
});
