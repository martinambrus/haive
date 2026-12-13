import { describe, expect, it, vi } from 'vitest';

const USER = vi.hoisted(() => '00000000-0000-4000-8000-0000000000a1');
const h = vi.hoisted(() => ({ db: undefined as unknown }));

vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', USER);
    await next();
  },
}));
vi.mock('@haive/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@haive/shared')>()),
  userSecretsService: { get: async () => null, listForUser: async () => [] },
}));

import { Hono } from 'hono';
import { schema } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { toolingUpgradeRoutes } from '../src/routes/tooling-upgrades.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const REPO = '00000000-0000-4000-8000-0000000000c1';

const app = new Hono<AppEnv>();
app.route('/', toolingUpgradeRoutes);
app.onError(errorHandler);

describe('the held-record counters of GET tooling-config stepGuidance', () => {
  it('returns injectedTasks and reRaisedAfterInjection as stored on the item', async () => {
    const fake = createFakeDb({
      repositories: schema.repositories,
      auditEvents: schema.auditEvents,
      onboardingArtifacts: schema.onboardingArtifacts,
      projectStateOutbox: schema.projectStateOutbox,
      envTemplates: schema.envTemplates,
      toolPackageVersions: schema.toolPackageVersions,
      stepGuidance: schema.stepGuidance,
    });
    fake.insert(schema.repositories, { id: REPO, userId: USER, name: 'r', source: 'local_path' });
    fake.insert(schema.stepGuidance, {
      stepId: '07-phase-2-implement',
      scope: 'global',
      repositoryId: null,
      cause: 'prompt_ambiguity',
      guidance: 'synthetic lesson',
      status: 'active',
      fingerprint: '07-phase-2-implement:0000000000000000',
      // The fake does not evaluate SQL defaultNow(); the route already serializes this date.
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      injectedTasks: 4,
      reRaisedAfterInjection: 2,
    } as never);
    h.db = fake.db;
    const res = await app.request(`/${REPO}/tooling-config`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { stepGuidance: Record<string, unknown>[] };
    expect(body.stepGuidance).toHaveLength(1);
    expect(body.stepGuidance[0]).toMatchObject({ injectedTasks: 4, reRaisedAfterInjection: 2 });
  });
});
