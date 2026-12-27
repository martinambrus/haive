import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { createDatabase, schema } from '@haive/database';
import {
  commitToolingDecision,
  TOOLING_CONTRACTS,
  ToolingDecisionConflict,
} from '@haive/shared/project-tooling';
const url = process.env.PROJECT_TOOLING_CONSENT_TEST_URL;
if (url && !new URL(url).pathname.endsWith('/project_tooling_consent_test'))
  throw new Error('Isolated consent test database required');
const families = ['claude', 'gemini', 'grok'] as const;
describe.skipIf(!url).each(families)('PostgreSQL tooling consent (%s)', (family) => {
  let db: ReturnType<typeof createDatabase>;
  let ownerId: string;
  let repositoryId: string;
  beforeAll(async () => {
    db = createDatabase(url!);
  });
  beforeEach(async () => {
    ownerId = randomUUID();
    repositoryId = randomUUID();
    await db.insert(schema.users).values({
      id: ownerId,
      emailEncrypted: randomBytes(16).toString('hex'),
      emailBlindIndex: randomBytes(32).toString('hex'),
      passwordHash: randomBytes(32).toString('hex'),
      name: 'test',
    });
    await db.insert(schema.repositories).values({
      id: repositoryId,
      userId: ownerId,
      name: 'test',
      source: 'local_path',
      status: 'ready',
    });
  });
  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
  });
  const decision = (expectedGeneration: string | null = null) => ({
    action: 'approve' as const,
    ownerId,
    repositoryId,
    family,
    cwdRel: '.',
    loaderContract: TOOLING_CONTRACTS[family],
    expectedGeneration,
    fingerprint: randomBytes(32).toString('hex'),
  });
  const stored = () =>
    db.query.repositories.findFirst({ where: eq(schema.repositories.id, repositoryId) });
  it('only one concurrent preview generation wins; a revoke replaces generation and fences replay', async () => {
    const pair = await Promise.allSettled([
      commitToolingDecision(db, decision()),
      commitToolingDecision(db, decision()),
    ]);
    expect(pair.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(pair.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const record = (await stored())!.projectToolingConsent as any;
    await commitToolingDecision(db, { ...decision(record.generation), action: 'revoke' });
    const revoked = (await stored())!.projectToolingConsent as any;
    expect(revoked.grants).toEqual([]);
    expect(revoked.generation).not.toBe(record.generation);
    await expect(commitToolingDecision(db, decision(record.generation))).rejects.toBeInstanceOf(
      ToolingDecisionConflict,
    );
    const events = await db
      .select()
      .from(schema.auditEvents)
      .where(eq(schema.auditEvents.targetId, repositoryId));
    expect(events).toHaveLength(2);
    expect(events.every((e) => (e.metadata as { family?: string } | null)?.family === family)).toBe(
      true,
    );
    expect(events.map((e) => e.action).sort()).toEqual([
      'repository.tooling.approve',
      'repository.tooling.revoke',
    ]);
  });
  it('fences approvals across families sharing a repository generation', async () => {
    const other = family === 'grok' ? 'gemini' : 'grok';
    const race = await Promise.allSettled([
      commitToolingDecision(db, decision()),
      commitToolingDecision(db, {
        ...decision(),
        family: other,
        loaderContract: TOOLING_CONTRACTS[other],
      }),
    ]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(race.find((r) => r.status === 'rejected')?.reason).toBeInstanceOf(
      ToolingDecisionConflict,
    );
    expect((await stored())!.projectToolingConsent).toMatchObject({
      grants: [expect.objectContaining({ family: expect.any(String) })],
    });
  });
  it('an approve racing revoke at the same generation cannot replay either losing decision', async () => {
    const seed = await commitToolingDecision(db, decision());
    const race = await Promise.allSettled([
      commitToolingDecision(db, decision(seed.generation)),
      commitToolingDecision(db, { ...decision(seed.generation), action: 'revoke' }),
    ]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(race.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(((await stored())!.projectToolingConsent as any).generation).not.toBe(seed.generation);
    await expect(commitToolingDecision(db, decision(seed.generation))).rejects.toBeInstanceOf(
      ToolingDecisionConflict,
    );
    expect(
      await db
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.targetId, repositoryId)),
    ).toHaveLength(2);
  });
  it('required audit failure rolls back the consent and leaves no audit row', async () => {
    await db.execute(
      sql`CREATE OR REPLACE FUNCTION refuse_tooling_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action LIKE 'repository.tooling.%' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF; RETURN NEW; END $$`,
    );
    await db.execute(
      sql`CREATE TRIGGER refuse_tooling_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION refuse_tooling_audit()`,
    );
    try {
      await expect(commitToolingDecision(db, decision())).rejects.toThrow();
      expect((await stored())!.projectToolingConsent).toBeNull();
    } finally {
      await db.execute(sql`DROP TRIGGER refuse_tooling_audit ON audit_events`);
      await db.execute(sql`DROP FUNCTION refuse_tooling_audit()`);
    }
    expect(
      await db
        .select()
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.targetId, repositoryId),
            eq(schema.auditEvents.action, 'repository.tooling.approve'),
          ),
        ),
    ).toHaveLength(0);
  });
  it('concurrent unrelated settings survive, and even an empty revoke gets a fresh generation', async () => {
    await Promise.all([
      commitToolingDecision(db, { ...decision(), action: 'revoke' }),
      db
        .update(schema.repositories)
        .set({ rtkEnabled: true })
        .where(eq(schema.repositories.id, repositoryId)),
    ]);
    const row = (await stored())!;
    expect(row.rtkEnabled).toBe(true);
    const generation = (row.projectToolingConsent as any).generation;
    await commitToolingDecision(db, { ...decision(generation), action: 'revoke' });
    expect(((await stored())!.projectToolingConsent as any).generation).not.toBe(generation);
  });
});
