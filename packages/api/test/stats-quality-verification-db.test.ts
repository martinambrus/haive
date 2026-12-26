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

const day = (d: number) => new Date(Date.UTC(2026, 10, d, 10));
const observed = (...signals: string[]) => ({
  version: 1,
  stepId: '09-gate-2-verify-approval',
  round: 0,
  signals: signals.map((signal) => ({ signal, paths: ['secret/path.ts'] })),
});

interface Body {
  gateObserved: unknown;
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
  const g1 = randomUUID();
  const g2 = randomUUID();
  const g3 = randomUUID();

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

    // Tasks with observe events only: no gate 3 row, so none enters the verification figures.
    await db.insert(schema.tasks).values(
      (
        [
          [g1, u1, r1, 'observed one'],
          [g2, u1, r2, 'observed two'],
          [g3, u2, r1, 'observed three'],
        ] as const
      ).map(([id, userId, repositoryId, title]) => ({
        id,
        userId,
        repositoryId,
        type: 'workflow' as const,
        title,
      })),
    );
    const event = (
      taskId: string,
      createdAt: Date,
      payload: Record<string, unknown>,
      eventType = 'verification.gate_observed',
    ) => ({ taskId, createdAt, payload, eventType });
    await db
      .insert(schema.taskEvents)
      .values([
        event(g1, day(6), observed('checkTamper', 'staleCheck')),
        event(g1, day(7), observed('staleCheck')),
        event(g1, day(10), observed('staleCheck')),
        event(g2, FROM, observed('checkTamper')),
        event(g2, TO, observed('staleCheck')),
        event(g2, new Date(FROM.getTime() - 1000), observed('staleCheck')),
        event(g2, day(8), { ...observed('staleCheck'), version: 2 }),
        event(g2, day(8), observed('staleCheck'), 'verification.check_tamper'),
        event(g3, day(9), observed('staleCheck')),
      ]);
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

  async function gateObserved(
    params?: Record<string, string>,
    who?: { userId?: string; role?: 'user' | 'admin' },
  ) {
    const res = await get(params, who);
    expect(res.status, res.text).toBe(200);
    return (JSON.parse(res.text) as Body).gateObserved;
  }

  const summary = (
    decisions: number,
    tamper: [number, number],
    stale: [number, number],
    latest: unknown[],
  ) => ({
    decisions,
    skipped: 1,
    signals: [
      { signal: 'checkTamper', decisions: tamper[0], tasks: tamper[1] },
      { signal: 'staleCheck', decisions: stale[0], tasks: stale[1] },
    ],
    latest,
  });
  const entry = (taskId: string, title: string, createdAt: Date, ...signals: string[]) => ({
    taskId,
    title,
    createdAt: createdAt.toISOString(),
    signals,
  });
  const own = () => [
    entry(g1, 'observed one', day(10), 'staleCheck'),
    entry(g1, 'observed one', day(7), 'staleCheck'),
    entry(g1, 'observed one', day(6), 'checkTamper', 'staleCheck'),
    entry(g2, 'observed two', FROM, 'checkTamper'),
  ];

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

  it('counts workflow findings and excludes deep-scan findings from every quality aggregate', async () => {
    await db.insert(schema.reviewFindings).values([
      {
        taskId: g2,
        stepId: 'scan-record',
        reviewerId: 'deep-scan:security',
        severity: 'high',
        issue: 'scan finding',
        fingerprint: 'a'.repeat(64),
        blocking: true,
        recurrenceCount: 3,
        disposition: 'dismissed_refuted',
        raw: { dimension: 'security' },
        createdAt: AT,
      },
      {
        taskId: g1,
        stepId: '08c-code-review',
        reviewerId: 'peer-reviewer',
        severity: 'low',
        issue: 'workflow finding',
        fingerprint: 'b'.repeat(64),
        raw: { dimension: 'readability' },
        createdAt: AT,
      },
    ]);
    const res = await get();
    expect(res.status, res.text).toBe(200);
    expect(JSON.parse(res.text)).toMatchObject({
      totals: { findings: 1, blocking: 0, recurring: 0, tasksWithFindings: 1 },
      bySeverity: [{ key: 'low', count: 1 }],
      byDisposition: [{ key: 'open', count: 1 }],
      byReviewer: [{ reviewerId: 'peer-reviewer', count: 1, blocking: 0 }],
      byDimension: [{ key: 'readability', count: 1 }],
    });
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

  it('counts the observed signals of the window, newest first', async () => {
    expect(await gateObserved()).toEqual(summary(4, [2, 2], [3, 1], own()));
  });

  it('adds other users observed signals only for an admin with allUsers', async () => {
    const [newest, ...rest] = own();
    expect(await gateObserved({ allUsers: 'true' }, { userId: adminId, role: 'admin' })).toEqual(
      summary(
        5,
        [2, 2],
        [4, 2],
        [newest, entry(g3, 'observed three', day(9), 'staleCheck'), ...rest],
      ),
    );
  });

  it('narrows the observed signals to a repository', async () => {
    expect(await gateObserved({ repositoryId: r2 })).toEqual(
      summary(1, [1, 1], [0, 0], [own()[3]]),
    );
  });

  it('ignores a provider filter for observed signals', async () => {
    expect(await gateObserved({ cliProviderId: randomUUID() })).toEqual(
      summary(4, [2, 2], [3, 1], own()),
    );
  });
});
