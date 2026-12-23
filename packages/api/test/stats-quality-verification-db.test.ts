import { randomBytes, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, schema, type Database } from '@haive/database';
import type { AppEnv } from '@haive/shared/module-host';
import createStatsRoutes from '@haive/module-statistics/routes';
import { errorHandler } from '../src/middleware/error-handler.js';

const url = process.env.STATS_VERIFICATION_TEST_URL;
if (url && new URL(url).pathname !== '/stats_verification_test')
  throw new Error('Use a dedicated stats_verification_test database');

const FROM = new Date('2026-11-01T00:00:00Z');
const TO = new Date('2026-11-15T00:00:00Z');
const AT = new Date('2026-11-05T10:00:00Z');

const CHECKS = [
  'tests',
  'lint',
  'typecheck',
  'test_management',
  'validation',
  'browser',
  'review',
  'qa',
  'smoke',
] as const;
type Result = 'passed' | 'failed' | 'not_run' | 'accepted_risk' | 'stale' | 'none';
type Counts = Record<Result, number>;

const stamp = (results: Result[]) => ({
  version: 1 as const,
  round: 0,
  build: null,
  checks: Object.fromEntries(CHECKS.map((check, i) => [check, results[i]!])) as Record<
    (typeof CHECKS)[number],
    Result
  >,
});

// One column per check, in CHECKS order.
const A = stamp([
  'passed',
  'failed',
  'not_run',
  'accepted_risk',
  'stale',
  'none',
  'passed',
  'passed',
  'none',
]);
const B = stamp([
  'passed',
  'passed',
  'failed',
  'not_run',
  'accepted_risk',
  'stale',
  'none',
  'passed',
  'passed',
]);
const C = stamp([
  'failed',
  'passed',
  'passed',
  'passed',
  'passed',
  'passed',
  'stale',
  'accepted_risk',
  'not_run',
]);
const ALL_PASSED = stamp(CHECKS.map(() => 'passed' as const));
const ALL_FAILED = stamp(CHECKS.map(() => 'failed' as const));

// [passed, failed, not_run, accepted_risk, stale, none] of A + B + C, hand-computed.
const ABC: Record<(typeof CHECKS)[number], number[]> = {
  tests: [2, 1, 0, 0, 0, 0],
  lint: [2, 1, 0, 0, 0, 0],
  typecheck: [1, 1, 1, 0, 0, 0],
  test_management: [1, 0, 1, 1, 0, 0],
  validation: [1, 0, 0, 1, 1, 0],
  browser: [1, 0, 0, 0, 1, 1],
  review: [1, 0, 0, 0, 1, 1],
  qa: [2, 0, 0, 1, 0, 0],
  smoke: [1, 0, 1, 0, 0, 1],
};

const rows = (by: Record<(typeof CHECKS)[number], number[]>) =>
  CHECKS.map((check) => {
    const [passed, failed, not_run, accepted_risk, stale, none] = by[check] as number[];
    return { check, counts: { passed, failed, not_run, accepted_risk, stale, none } as Counts };
  });

interface Body {
  verification: {
    stamped: number;
    unstamped: number;
    checks: Array<{ check: string; counts: Counts }>;
  };
}

describe.skipIf(!url)('GET /m/statistics/quality verification on migrated PostgreSQL', () => {
  let db: Database;
  let end: () => Promise<void>;
  const u1 = randomUUID();
  const u2 = randomUUID();
  const adminId = randomUUID();
  const r1 = randomUUID();
  const r2 = randomUUID();

  interface Gate {
    stepId?: string;
    status?: 'done' | 'failed';
    committed?: boolean;
    endedAt?: Date;
  }

  async function seed() {
    const user = (id: string, tag: string) => ({
      id,
      emailEncrypted: tag,
      emailBlindIndex: `${tag}-${randomBytes(6).toString('hex')}`,
      passwordHash: 'not-real',
      role: 'user' as const,
      status: 'active' as const,
      tokenVersion: 0,
    });
    await db
      .insert(schema.users)
      .values([user(u1, 'stats-verification-u1'), user(u2, 'stats-verification-u2')]);
    await db.insert(schema.repositories).values(
      [r1, r2].map((id) => ({
        id,
        userId: u1,
        name: `stats-verification-${id}`,
        source: 'blank' as const,
      })),
    );

    const task = async (userId: string, repositoryId: string, value: unknown, gates: Gate[]) => {
      const id = randomUUID();
      await db.insert(schema.tasks).values({
        id,
        userId,
        repositoryId,
        type: 'workflow',
        title: 'stats-verification',
        verificationStamp: value as never,
      });
      await db.insert(schema.taskSteps).values(
        gates.map((gate, round) => ({
          taskId: id,
          stepId: gate.stepId ?? '10-gate-3-commit',
          stepIndex: 1,
          round,
          title: 'gate 3',
          status: gate.status ?? ('done' as const),
          output: { committed: gate.committed ?? true },
          endedAt: gate.endedAt ?? AT,
        })),
      );
    };

    await task(u1, r1, A, [{}]);
    await task(u1, r1, B, [{}]);
    // Two committed gate 3 rows: the task counts once.
    await task(u1, r2, C, [{}, {}]);
    // Unstamped: no stamp (ended exactly at `from`), malformed, version 2.
    await task(u1, r2, null, [{ endedAt: FROM }]);
    await task(u1, r1, { version: 1, round: 0, build: null }, [{}]);
    await task(u1, r1, { ...ALL_PASSED, version: 2 }, [{}]);
    // Not in the population.
    await task(u1, r1, ALL_PASSED, [{ endedAt: TO }]);
    await task(u1, r1, ALL_PASSED, [{ endedAt: new Date(FROM.getTime() - 1000) }]);
    await task(u1, r1, ALL_PASSED, [{ committed: false }]);
    await task(u1, r1, ALL_PASSED, [{ status: 'failed' }]);
    await task(u1, r1, ALL_PASSED, [{ stepId: '09-other' }]);
    await task(u2, r1, ALL_FAILED, [{}]);
  }

  function appFor(userId: string, role: 'user' | 'admin') {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('userId', userId);
      c.set('userRole', role);
      await next();
    });
    app.onError(errorHandler);
    app.route('/m/statistics', createStatsRoutes({ db }));
    return app;
  }

  async function get(
    params: Record<string, string> = {},
    who: { userId?: string; role?: 'user' | 'admin' } = {},
  ) {
    const query = new URLSearchParams({
      from: FROM.toISOString(),
      to: TO.toISOString(),
      tz: 'UTC',
      ...params,
    });
    const res = await appFor(who.userId ?? u1, who.role ?? 'user').request(
      `/m/statistics/quality?${query.toString()}`,
    );
    const text = await res.text();
    return { status: res.status, text };
  }

  async function verification(
    params?: Record<string, string>,
    who?: { userId?: string; role?: 'user' | 'admin' },
  ) {
    const res = await get(params, who);
    expect(res.status, res.text).toBe(200);
    return (JSON.parse(res.text) as Body).verification;
  }

  beforeAll(async () => {
    db = createDatabase(url!);
    end = () =>
      (db as unknown as { $client: { end(o: object): Promise<void> } }).$client.end({ timeout: 5 });
    await seed();
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await db.delete(schema.users).where(eq(schema.users.id, u1));
    await db.delete(schema.users).where(eq(schema.users.id, u2));
    await end();
  });

  it('counts each committed task of the window once, per check', async () => {
    expect(await verification()).toEqual({ stamped: 3, unstamped: 3, checks: rows(ABC) });
  });

  it('adds other users only for an admin with allUsers', async () => {
    const withU2 = Object.fromEntries(
      CHECKS.map((check) => [check, ABC[check].map((n, i) => n + (i === 1 ? 1 : 0))]),
    ) as typeof ABC;
    expect(await verification({ allUsers: 'true' }, { userId: adminId, role: 'admin' })).toEqual({
      stamped: 4,
      unstamped: 3,
      checks: rows(withU2),
    });
    expect((await get({ allUsers: 'true' })).status).toBe(403);
  });

  it('narrows to a repository', async () => {
    const narrowed = await verification({ repositoryId: r2 });
    expect(narrowed).toMatchObject({ stamped: 1, unstamped: 1 });
    expect(narrowed.checks[0]!.counts).toMatchObject({ passed: 0, failed: 1 });
  });
});
