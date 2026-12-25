import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { asc, eq, sql } from 'drizzle-orm';
import { createDatabase, schema } from '@haive/database';
import { DATA_MIGRATIONS } from '../src/data-migrations.js';

vi.mock('../src/sandbox/docker-runner.js', async (original) => ({
  ...(await original<typeof import('../src/sandbox/docker-runner.js')>()),
  defaultDockerRunner: { inspect: async () => ({ exists: false }) },
}));

const url = process.env.SANDBOX_IMAGE_STATE_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/sandbox_image_state_test'))
  throw new Error('Use a dedicated test database');

describe.skipIf(!url)('boot reconcile of sandbox image state locks rows in id order', () => {
  let db: ReturnType<typeof createDatabase>;
  let userId: string;
  const low = `00000000-${randomUUID().slice(9)}`;
  const high = `ffffffff-${randomUUID().slice(9)}`;

  beforeAll(async () => {
    const setup = createDatabase(url!);
    // An index scan would visit the rows in id order whatever the statement asks for.
    const name = new URL(url!).pathname.slice(1);
    for (const setting of ['enable_indexscan', 'enable_bitmapscan'])
      await setup.execute(sql.raw(`ALTER DATABASE ${name} SET ${setting} = off`));
    await setup.$client.end({ timeout: 5 });
    db = createDatabase(url!);
    const [user] = await db
      .insert(schema.users)
      .values({
        emailEncrypted: 'synthetic',
        emailBlindIndex: randomBytes(16).toString('hex'),
        passwordHash: 'x',
      })
      .returning();
    userId = user!.id;
    // Higher id first, so scan order is the reverse of id order.
    for (const id of [high, low])
      await db.insert(schema.cliProviders).values({
        id,
        userId,
        name: 'claude-code',
        label: id,
        sandboxImageBuildStatus: 'building',
      });
  });
  afterAll(async () => {
    await db.delete(schema.users).where(eq(schema.users.id, userId));
    await db.$client.end({ timeout: 5 });
  });

  it('does not deadlock with a writer that locks the same rows in id order', async () => {
    const reconcile = DATA_MIGRATIONS.find((m) => m.id === 'clearPrunedSandboxImageState')!;
    const writer = await db.$client.reserve();
    let running: Promise<unknown> | undefined;
    try {
      await writer`begin`;
      await writer`select id from cli_providers where id = ${low} for update`;
      running = Promise.resolve(reconcile.run(db));
      const deadline = Date.now() + 10_000;
      for (;;) {
        const [waiting] = await db.$client`
          select count(*)::int as n from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`;
        if (waiting!.n > 0) break;
        if (Date.now() > deadline) throw new Error('the reconcile never blocked');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await writer`select id from cli_providers where id = ${high} for update`;
      await writer`commit`;
    } catch (err) {
      await writer`rollback`;
      throw err;
    } finally {
      writer.release();
      await running;
    }
    const rows = await db
      .select({ id: schema.cliProviders.id, status: schema.cliProviders.sandboxImageBuildStatus })
      .from(schema.cliProviders)
      .where(eq(schema.cliProviders.userId, userId))
      .orderBy(asc(schema.cliProviders.id));
    expect(rows).toEqual([
      { id: low, status: 'idle' },
      { id: high, status: 'idle' },
    ]);
  }, 30_000);
});
