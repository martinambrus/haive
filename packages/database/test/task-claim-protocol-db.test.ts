import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { createDatabase, schema, type Database } from '../src/index.js';

const url = process.env.TASK_CLAIM_PROTOCOL_TEST_URL;
// postgres.js lets a query parameter override the database, so a query string is refused too.
if (
  url &&
  (!new URL(url).pathname.startsWith('/task_claim_protocol_test') || new URL(url).search !== '')
)
  throw new Error('Use a dedicated task_claim_protocol_test database');

// The GATED runner applies the migration corpus before running this file.
describe.skipIf(!url)('durable task claim protocol (real PostgreSQL)', () => {
  let db: Database;
  const owner = randomUUID();
  const repositoryId = randomUUID();
  const tenure = '2026-12-20 10:11:12.123456';
  const laterTenure = '2026-12-20 10:11:12.123457';
  let waiter: string;
  let holder: string;
  let otherHolder: string;
  let step: string;
  let generation: string;

  beforeAll(async () => {
    db = createDatabase(url!);
    await db.insert(schema.users).values({
      id: owner,
      emailEncrypted: 'protocol fixture',
      emailBlindIndex: owner,
      passwordHash: 'fixture',
    });
    await db.insert(schema.repositories).values({
      id: repositoryId,
      userId: owner,
      name: 'claim protocol fixture',
      source: 'blank',
    });
  });

  beforeEach(async () => {
    await db.delete(schema.tasks).where(eq(schema.tasks.repositoryId, repositoryId));
    await db
      .delete(schema.taskClaimReleases)
      .where(eq(schema.taskClaimReleases.repositoryId, repositoryId));
    waiter = randomUUID();
    holder = randomUUID();
    otherHolder = randomUUID();
    step = randomUUID();
    generation = randomUUID();
    await db.insert(schema.tasks).values(
      [waiter, holder, otherHolder].map((id) => ({
        id,
        userId: owner,
        repositoryId,
        type: 'workflow' as const,
        title: 'claim protocol fixture',
        status: 'running' as const,
      })),
    );
    await db.insert(schema.taskSteps).values({
      id: step,
      taskId: waiter,
      stepId: '06c-dag-execute',
      stepIndex: 1,
      title: 'claim protocol fixture',
    });
  });

  afterAll(async () => {
    if (!db) return;
    try {
      await db.delete(schema.tasks).where(eq(schema.tasks.repositoryId, repositoryId));
      await db
        .delete(schema.taskClaimReleases)
        .where(eq(schema.taskClaimReleases.repositoryId, repositoryId));
      await db.delete(schema.repositories).where(eq(schema.repositories.id, repositoryId));
      await db.delete(schema.users).where(eq(schema.users.id, owner));
    } finally {
      await db.$client.end({ timeout: 5 });
    }
  });

  function dependency(overrides: Partial<typeof schema.taskClaimDependencies.$inferInsert> = {}) {
    return db
      .insert(schema.taskClaimDependencies)
      .values({
        waiterTaskId: waiter,
        planningGeneration: generation,
        unitKind: 'single',
        unitKey: 'spec',
        repositoryId,
        holderClaimedAt: tenure,
        holderTaskId: holder,
        ...overrides,
      })
      .returning();
  }

  function park(overrides: Partial<typeof schema.taskClaimParks.$inferInsert> = {}) {
    return db
      .insert(schema.taskClaimParks)
      .values({
        waiterTaskId: waiter,
        taskStepId: step,
        planningGeneration: generation,
        waitStartedAt: tenure,
        ...overrides,
      })
      .returning();
  }

  function release() {
    return db
      .insert(schema.taskClaimReleases)
      .values({
        repositoryId,
        claimedAt: tenure,
        holderTaskId: holder,
        outcome: 'landed',
        landedCommit: 'fixture-commit',
        landedBase: 'main',
      })
      .onConflictDoNothing()
      .returning();
  }

  const dependencies = () =>
    db
      .select()
      .from(schema.taskClaimDependencies)
      .where(eq(schema.taskClaimDependencies.waiterTaskId, waiter));
  const parks = () =>
    db.select().from(schema.taskClaimParks).where(eq(schema.taskClaimParks.waiterTaskId, waiter));

  it('rejects a duplicate dependency primary key', async () => {
    await dependency();
    await expect(dependency()).rejects.toMatchObject({
      cause: { code: '23505', constraint_name: 'task_claim_dependencies_pk' },
    });
    expect(await dependencies()).toHaveLength(1);
  });

  it('inserts a release only once per holder tenure', async () => {
    const first = await release();
    expect(first).toHaveLength(1);
    expect(await release()).toEqual([]);
    expect(
      await db
        .select()
        .from(schema.taskClaimReleases)
        .where(eq(schema.taskClaimReleases.repositoryId, repositoryId)),
    ).toEqual(first);
  });

  it('allows several holders for the same waiter unit', async () => {
    await dependency();
    await dependency({ holderTaskId: otherHolder, holderClaimedAt: laterTenure });
    expect((await dependencies()).map((row) => row.holderTaskId).sort()).toEqual(
      [holder, otherHolder].sort(),
    );
  });

  it('keeps dependencies from different planning generations', async () => {
    const nextGeneration = randomUUID();
    await dependency();
    await dependency({ planningGeneration: nextGeneration });
    expect((await dependencies()).map((row) => row.planningGeneration).sort()).toEqual(
      [generation, nextGeneration].sort(),
    );
  });

  it('keeps waiter dependencies and release evidence when a holder task is deleted', async () => {
    const expectedDependencies = await dependency();
    const expectedReleases = await release();
    await db.delete(schema.tasks).where(eq(schema.tasks.id, holder));
    expect(await dependencies()).toEqual(expectedDependencies);
    expect(
      await db
        .select()
        .from(schema.taskClaimReleases)
        .where(eq(schema.taskClaimReleases.repositoryId, repositoryId)),
    ).toEqual(expectedReleases);
  });

  it('cascades a deleted waiter to its dependencies and parks', async () => {
    await dependency();
    await park();
    await db.delete(schema.tasks).where(eq(schema.tasks.id, waiter));
    expect(await dependencies()).toEqual([]);
    expect(await parks()).toEqual([]);
  });

  it('cascades a deleted step to its park while keeping the dependency', async () => {
    const expected = await dependency();
    await park();
    await db.delete(schema.taskSteps).where(eq(schema.taskSteps.id, step));
    expect(await parks()).toEqual([]);
    expect(await dependencies()).toEqual(expected);
  });

  it('sets the deleted Proceed actor to null while preserving its timestamp', async () => {
    const actor = randomUUID();
    await db.insert(schema.users).values({
      id: actor,
      emailEncrypted: 'Proceed actor fixture',
      emailBlindIndex: actor,
      passwordHash: 'fixture',
    });
    try {
      await park({ state: 'proceeded', proceededBy: actor, proceededAt: tenure });
      await db.delete(schema.users).where(eq(schema.users.id, actor));
      expect(await parks()).toMatchObject([{ proceededBy: null, proceededAt: tenure }]);
    } finally {
      await db.delete(schema.users).where(eq(schema.users.id, actor));
    }
  });

  it.each(['waiting', 'resuming'] as const)(
    'allows only one live park per step while the first is %s',
    async (state) => {
      const [first] = await park({ state });
      for (const nextState of ['waiting', 'resuming'] as const) {
        await expect(
          park({
            state: nextState,
            planningGeneration: randomUUID(),
            waitStartedAt: laterTenure,
          }),
        ).rejects.toMatchObject({
          cause: { code: '23505', constraint_name: 'task_claim_parks_step_live_idx' },
        });
      }
      await db
        .update(schema.taskClaimParks)
        .set({ state: 'released' })
        .where(eq(schema.taskClaimParks.id, first!.id));
      expect(await park({ waitStartedAt: laterTenure })).toHaveLength(1);
      expect(await parks()).toHaveLength(2);
    },
  );

  it('sets the resolving park reference to null when that park is deleted', async () => {
    await dependency();
    const [resolvedBy] = await park({ state: 'proceeded' });
    await db.execute(sql`
      UPDATE task_claim_dependencies
      SET state = 'proceeded', resolved_at = ${tenure}::timestamp,
          resolved_by_park_id = ${resolvedBy!.id}::uuid
      WHERE waiter_task_id = ${waiter}::uuid
    `);
    expect(await dependencies()).toMatchObject([{ resolvedByParkId: resolvedBy!.id }]);
    await db.delete(schema.taskClaimParks).where(eq(schema.taskClaimParks.id, resolvedBy!.id));
    expect(await dependencies()).toMatchObject([
      { state: 'proceeded', resolvedAt: tenure, resolvedByParkId: null },
    ]);
  });

  it('round-trips microsecond tenures through claims, dependencies, releases and park stamps', async () => {
    await db.insert(schema.taskClaims).values([
      { taskId: holder, repositoryId, claimedAt: tenure },
      { taskId: otherHolder, repositoryId, claimedAt: laterTenure },
    ]);
    const [claim] = await db
      .select()
      .from(schema.taskClaims)
      .where(eq(schema.taskClaims.taskId, holder));
    expect(claim!.claimedAt).toBe(tenure);
    await dependency({ holderClaimedAt: claim!.claimedAt });
    await dependency({ holderTaskId: otherHolder, holderClaimedAt: laterTenure });
    expect((await dependencies()).map((row) => row.holderClaimedAt).sort()).toEqual([
      tenure,
      laterTenure,
    ]);
    expect(await release()).toMatchObject([{ claimedAt: tenure }]);
    expect(await park()).toMatchObject([{ waitStartedAt: tenure }]);
    const joined = await db.execute(sql`
      SELECT d.holder_claimed_at::text AS tenure
      FROM task_claim_dependencies d JOIN task_claim_releases r
        ON r.repository_id = d.repository_id AND r.claimed_at = d.holder_claimed_at
      WHERE d.waiter_task_id = ${waiter}::uuid
    `);
    expect([...joined]).toEqual([{ tenure }]);
  });

  const events = schema.taskClaimEvents;
  const deliveries = schema.taskClaimEventDeliveries;
  function publish(overrides: Partial<typeof events.$inferInsert> = {}) {
    return db
      .insert(events)
      .values({
        publicationKey: generation,
        kind: 'announce',
        announceKind: 'rename',
        repositoryId,
        sourceTaskId: waiter,
        sourceUserId: owner,
        sourceClaimedAt: tenure,
        sourceStepId: step,
        summary: 'Renaming the order field',
        ...overrides,
      })
      .returning();
  }

  function address(eventId: string, receiverTaskId = holder) {
    return db
      .insert(deliveries)
      .values({
        eventId,
        receiverTaskId,
        receiverClaimedAt: laterTenure,
        sameOwnerAtSend: true,
        state: 'pending',
      })
      .returning();
  }

  it('deduplicates publication after summary expiry and addresses once per receiver', async () => {
    const [event] = await publish();
    expect(event).toMatchObject({ sourceClaimedAt: tenure, version: 1 });
    await db
      .update(events)
      .set({ summary: null, summaryScrubbedAt: laterTenure })
      .where(eq(events.id, event!.id));
    await expect(publish()).rejects.toMatchObject({
      cause: { code: '23505', constraint_name: 'task_claim_events_publication_key' },
    });
    const [first] = await address(event!.id);
    expect(first!.matchesIncomplete).toBe(false);
    await db
      .update(deliveries)
      .set({ matchesIncomplete: true })
      .where(eq(deliveries.eventId, event!.id));
    expect(first!.receiverClaimedAt).toBe(laterTenure);
    await expect(address(event!.id)).rejects.toMatchObject({
      cause: { code: '23505', constraint_name: 'task_claim_event_deliveries_pk' },
    });
    expect((await address(event!.id, otherHolder))[0]!.matchesIncomplete).toBe(false);
    expect(
      (await db.select().from(deliveries).where(eq(deliveries.receiverTaskId, holder))).find(
        (row) => row.eventId === event!.id,
      )?.matchesIncomplete,
    ).toBe(true);
    const [next] = await publish({ publicationKey: randomUUID() });
    const [second] = await address(next!.id);
    expect(second!.orderKey).toBeGreaterThan(first!.orderKey);
  });

  it('keeps historical references across step deletion and cascades only the deleted task’s rows', async () => {
    const [event] = await publish();
    await address(event!.id);
    const remaining = await address(event!.id, otherHolder);
    const history = () => db.select().from(events).where(eq(events.id, event!.id));
    const addresses = () => db.select().from(deliveries).where(eq(deliveries.eventId, event!.id));
    await db.delete(schema.taskSteps).where(eq(schema.taskSteps.id, step));
    await db.delete(schema.tasks).where(eq(schema.tasks.id, holder));
    expect(await history()).toEqual([event]);
    expect(await addresses()).toEqual(remaining);
    await db.delete(schema.tasks).where(eq(schema.tasks.id, waiter));
    expect(await history()).toEqual([]);
    expect(await addresses()).toEqual([]);
  });

  it('rejects unknown kinds, invalid announcement fields and unbounded text', async () => {
    const [event] = await publish({ kind: 'made', announceKind: null, summary: null });
    const change = (assignment: ReturnType<typeof sql>) =>
      db.execute(sql`update task_claim_events set ${assignment} where id = ${event!.id}`);
    await expect(change(sql`kind = 'other'`)).rejects.toMatchObject({
      cause: { code: '23514', constraint_name: 'task_claim_events_kind' },
    });
    for (const assignment of [
      sql`kind = 'announce'`,
      sql`announce_kind = 'rename'`,
      sql`kind = 'announce', announce_kind = 'chat'`,
    ]) {
      await expect(change(assignment)).rejects.toMatchObject({
        cause: { code: '23514', constraint_name: 'task_claim_events_announce_kind' },
      });
    }
    // Each é occupies two bytes, so the object exceeds the byte limit but fits a character limit.
    for (const assignment of [
      sql`data = '[]'::jsonb`,
      sql`data = jsonb_build_object('text', repeat('é', 131072))`,
    ]) {
      await expect(change(assignment)).rejects.toMatchObject({
        cause: { code: '23514', constraint_name: 'task_claim_events_data' },
      });
    }
    for (const overrides of [
      { kind: 'made' as const, announceKind: null },
      { summaryScrubbedAt: laterTenure },
      { summary: 'é'.repeat(257) },
    ]) {
      await expect(publish({ publicationKey: randomUUID(), ...overrides })).rejects.toMatchObject({
        cause: { code: '23514', constraint_name: 'task_claim_events_summary' },
      });
    }
    await address(event!.id);
    for (const field of ['state', 'reason']) {
      await expect(
        db.execute(
          sql`update task_claim_event_deliveries set ${sql.identifier(field)} = 'other' where event_id = ${event!.id}`,
        ),
      ).rejects.toMatchObject({
        cause: { code: '23514', constraint_name: 'task_claim_event_deliveries_' + field },
      });
    }
  });

  it('rejects non-array and oversized delivery matches in either column', async () => {
    const [event] = await publish();
    await address(event!.id);
    for (const assignment of [
      sql`matched_paths = '{}'::jsonb`,
      sql`component_names = '{}'::jsonb`,
      sql`matched_paths = jsonb_build_array(repeat('é', 131072))`,
      sql`component_names = jsonb_build_array(repeat('é', 32768))`,
    ]) {
      await expect(
        db.execute(
          sql`update task_claim_event_deliveries set ${assignment} where event_id = ${event!.id}`,
        ),
      ).rejects.toMatchObject({
        cause: { code: '23514', constraint_name: 'task_claim_event_deliveries_matches' },
      });
    }
  });

  it('leaves an unstamped invocation without a claim grant', async () => {
    const [row] = await db
      .insert(schema.cliInvocations)
      .values({ taskId: waiter, mode: 'cli', prompt: 'fixture' })
      .returning();
    expect(row!.claimContext).toBeNull();
  });
});
