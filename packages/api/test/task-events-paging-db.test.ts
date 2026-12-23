import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const url = process.env.TASK_EVENTS_PAGING_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/task_events_paging_test'))
  throw new Error('Use a dedicated task_events_paging_test database for event paging tests');

const USER = vi.hoisted(() => '00000000-0000-4000-8000-0000000000e1');
const h = vi.hoisted(() => ({ db: undefined as unknown }));

vi.mock('../src/db.js', () => ({ getDb: () => h.db }));
vi.mock('../src/queues.js', () => ({ getTaskQueue: () => ({ add: async () => undefined }) }));
vi.mock('../src/middleware/auth.js', () => ({
  requireAuth: async (c: { set: (key: string, value: string) => void }, next: () => unknown) => {
    c.set('userId', USER);
    await next();
  },
  requireAdmin: async (_c: unknown, next: () => unknown) => next(),
}));

import { eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { createDatabase, schema, type Database } from '@haive/database';
import { HIDDEN_ACTIVITY_EVENT_TYPES } from '@haive/shared/constants';
import { taskRoutes } from '../src/routes/tasks/index.js';
import { errorHandler } from '../src/middleware/error-handler.js';
import type { AppEnv } from '../src/context.js';

const TASK = '00000000-0000-4000-8000-0000000000e2';
const OTHER_USER = '00000000-0000-4000-8000-0000000000e3';
const OTHER_TASK = '00000000-0000-4000-8000-0000000000e4';
const USERS = [USER, OTHER_USER];

const app = new Hono<AppEnv>();
app.route('/tasks', taskRoutes);
app.onError(errorHandler);

interface Row {
  id: string;
  eventType: string;
  createdAt: string;
  orderKey: string;
}

describe.skipIf(!url)('GET /tasks/:id/events paging, on Postgres', () => {
  let db: Database;

  const get = async (params: Record<string, string> = {}) => {
    const res = await app.request(`/tasks/${TASK}/events?${new URLSearchParams(params)}`);
    expect(res.status).toBe(200);
    return (await res.json()) as { events: Row[]; hasMore?: boolean };
  };
  /** `time` is the fraction-bearing tail of one fixed day, stored with full precision. */
  const add = async (time: string, eventType = 'task.started') => {
    const id = randomUUID();
    await db.insert(schema.taskEvents).values({
      id,
      taskId: TASK,
      eventType,
      createdAt: sql`${`2026-10-14T${time}`}::timestamp`,
    });
    return id;
  };
  const ids = (rows: Row[]) => rows.map((row) => row.id);
  /** The order the database itself gives (created_at, id). */
  const ordered = async () =>
    (
      await db
        .select({ id: schema.taskEvents.id })
        .from(schema.taskEvents)
        .where(eq(schema.taskEvents.taskId, TASK))
        .orderBy(schema.taskEvents.createdAt, schema.taskEvents.id)
    ).map((row) => row.id);

  afterAll(async () => {
    await db.delete(schema.tasks).where(inArray(schema.tasks.userId, USERS));
    await db.delete(schema.users).where(inArray(schema.users.id, USERS));
    await db.$client.end({ timeout: 5 });
  });

  beforeEach(async () => {
    db ??= createDatabase(url as string);
    h.db = db;
    await db.delete(schema.tasks).where(inArray(schema.tasks.userId, USERS));
    await db.delete(schema.users).where(inArray(schema.users.id, USERS));
    await db
      .insert(schema.users)
      .values(
        USERS.map((id) => ({ id, emailEncrypted: 'x', emailBlindIndex: id, passwordHash: 'x' })),
      );
    await db.insert(schema.tasks).values(
      [
        { id: TASK, userId: USER },
        { id: OTHER_TASK, userId: OTHER_USER },
      ].map((task) => ({ ...task, type: 'workflow', title: task.id })),
    );
  });

  it('leaves hidden types out by default and returns them when asked for', async () => {
    const shown = await add('10:00:00.000001');
    for (const type of HIDDEN_ACTIVITY_EVENT_TYPES) await add('10:00:01.000000', type);
    const page = await get({ limit: '1' });
    expect(ids(page.events)).toEqual([shown]);
    expect(page.hasMore).toBe(false);
    const typed = await get({ type: HIDDEN_ACTIVITY_EVENT_TYPES.join(','), limit: '1' });
    expect(typed.events).toHaveLength(HIDDEN_ACTIVITY_EVENT_TYPES.length);
    expect(typed).not.toHaveProperty('hasMore');
  });

  it('bounds an unfiltered read to the newest 100, an empty type included', async () => {
    for (let n = 0; n <= 100; n += 1) await add(`10:00:00.${String(n).padStart(6, '0')}`);
    const newest = (await ordered()).slice(1);
    for (const params of [{}, { type: '' }] as Record<string, string>[]) {
      const page = await get(params);
      expect(ids(page.events)).toEqual(newest);
      expect(page.hasMore).toBe(true);
    }
  });

  it('pages backwards over equal and microsecond-apart timestamps', async () => {
    for (const time of ['.000001', '.000002', '.000002', '.000002', '.000003', '.000003']) {
      await add(`10:00:00${time}`);
    }
    const seen: string[] = [];
    let page = await get({ limit: '2' });
    seen.unshift(...ids(page.events));
    while (page.hasMore) {
      const oldest = page.events[0]!;
      page = await get({ limit: '2', beforeAt: oldest.orderKey, beforeId: oldest.id });
      seen.unshift(...ids(page.events));
    }
    expect(seen).toEqual(await ordered());
  });

  it('returns a late row on refresh and nothing already held', async () => {
    const held = [await add('10:00:30.000000'), await add('10:01:00.000000')];
    const params = { afterAt: '2026-10-14T10:00:00.000', have: held.join(',') };
    expect((await get(params)).events).toEqual([]);
    const late = await add('10:00:10.000000');
    expect(ids((await get(params)).events)).toEqual([late]);
  });

  it('drains a burst larger than the page from a tuple floor', async () => {
    await add('10:00:00.000000');
    const first = (await get()).events[0]!;
    for (let n = 0; n < 5; n += 1) await add('10:00:01.000000');
    const have = [first.id];
    let more = true;
    while (more) {
      const page = await get({
        limit: '2',
        afterAt: first.orderKey,
        afterId: first.id,
        have: have.join(','),
      });
      expect(ids(page.events).filter((id) => have.includes(id))).toEqual([]);
      have.push(...ids(page.events));
      more = page.hasMore!;
    }
    expect([...have].sort()).toEqual((await ordered()).sort());
  });

  it('keeps paging after the cursor row is deleted', async () => {
    const oldest = await add('10:00:00.000000');
    await add('10:00:01.000000');
    const cursor = (await get({ limit: '1' })).events[0]!;
    await db.delete(schema.taskEvents).where(eq(schema.taskEvents.id, cursor.id));
    const page = await get({ beforeAt: cursor.orderKey, beforeId: cursor.id });
    expect(ids(page.events)).toEqual([oldest]);
  });

  it('answers 404 for another user and 400 for invalid params', async () => {
    const at = '2026-10-14T10:00:00.000';
    const id = randomUUID();
    for (const query of ['', `beforeAt=${at}&beforeId=${id}`, `afterAt=${at}&have=${id}`]) {
      expect((await app.request(`/tasks/${OTHER_TASK}/events?${query}`)).status).toBe(404);
    }
    for (const query of [
      'limit=0',
      'limit=201',
      'limit=1.5',
      `beforeAt=${at}&beforeId=nope`,
      `beforeAt=nope&beforeId=${id}`,
      `afterAt=${at}&have=nope`,
      'afterAt=2026-10-14T10:00:00.0000001',
      'afterAt=0000-01-01T10:00:00.000',
      `beforeAt=${at}`,
      `beforeId=${id}`,
      `afterId=${id}`,
      `have=${id}`,
      `afterAt=${at}&beforeAt=${at}&beforeId=${id}`,
      'afterAt=2026-02-30T10:00:00.000',
      `afterAt=${at}Z`,
      `afterAt=${at}&afterId=nope`,
      `afterAt=${at}&have=${Array(151).fill(id).join(',')}`,
    ]) {
      expect((await app.request(`/tasks/${TASK}/events?${query}`)).status, query).toBe(400);
    }
  });
});
