import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { schema, type Database } from '@haive/database';
import { createFakeDb } from '@haive/database/testing';
import { makeUsageSnapshotPersister } from '../src/queues/cli-exec/running-usage.js';

vi.mock('../src/queues/cli-exec/_shared.js', () => ({ log: { warn: vi.fn() } }));

describe('live usage finalization fence', () => {
  it('a delayed live write cannot replace finalized usage', async () => {
    const f = createFakeDb({ cliInvocations: schema.cliInvocations });
    const id = '00000000-0000-4000-8000-000000000001';
    const live = { inputTokens: 10, outputTokens: null, totalTokens: 10 };
    const final = { inputTokens: 20, outputTokens: 5, totalTokens: 25 };
    f.insert(schema.cliInvocations, { id, endedAt: null, tokenUsage: null });
    let release!: () => void;
    let completed!: () => void;
    const barrier = new Promise<void>((r) => {
      release = r;
    });
    const done = new Promise<void>((r) => {
      completed = r;
    });
    const db = {
      update: (table: typeof schema.cliInvocations) => ({
        set: (patch: Record<string, unknown>) => ({
          where: async (where: unknown) => {
            await barrier;
            await f.db.update(table).set(patch).where(where);
            completed();
          },
        }),
      }),
    } as unknown as Database;
    makeUsageSnapshotPersister(db, id)!(live);
    // The real completion handler stamps endedAt and final tokenUsage in one UPDATE.
    await f.db
      .update(schema.cliInvocations)
      .set({ endedAt: new Date(), tokenUsage: final })
      .where(eq(schema.cliInvocations.id, id));
    release();
    await done;
    expect(f.rows(schema.cliInvocations)[0]!.tokenUsage).toEqual(final);
  });
  it('persists an unended invocation and ignores a missing id', async () => {
    const f = createFakeDb({ cliInvocations: schema.cliInvocations });
    const id = '00000000-0000-4000-8000-000000000002';
    f.insert(schema.cliInvocations, { id, endedAt: null });
    const usage = { inputTokens: 10, outputTokens: null, totalTokens: 10 };
    let completed!: () => void;
    const done = new Promise<void>((r) => {
      completed = r;
    });
    const db = {
      update: (table: typeof schema.cliInvocations) => ({
        set: (patch: Record<string, unknown>) => ({
          where: async (where: unknown) => {
            await f.db.update(table).set(patch).where(where);
            completed();
          },
        }),
      }),
    } as unknown as Database;
    makeUsageSnapshotPersister(db, id)!(usage);
    await done;
    expect(f.rows(schema.cliInvocations)[0]!.tokenUsage).toEqual(usage);
    expect(makeUsageSnapshotPersister(f.db as unknown as Database, null)).toBeUndefined();
  });
});
