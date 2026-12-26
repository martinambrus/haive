import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  lte,
  ne,
  not,
  notInArray,
  or,
  sql,
  type Column,
} from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { schema, type Database } from '../src/index.js';
import { withTaskAttachmentsLock } from '../src/task-attachments-lock.js';
import { createFakeDb, type FakeDbHandle } from '../src/testing/fake-db.js';

/**
 * The fake's own contract. The api's attachment routes and the worker's plan-inputs step are tested
 * against it, so a fake that matched every row, kept a rolled-back write or let two sections in at
 * once would pass those tests while proving nothing about the code under them.
 */

const USER = '00000000-0000-4000-8000-0000000000a1';
const TASK = '00000000-0000-4000-8000-000000000001';
const TASK2 = '00000000-0000-4000-8000-000000000002';
const t = schema.taskAttachments;

function setup() {
  const fake = createFakeDb({ tasks: schema.tasks, taskAttachments: t });
  for (const id of [TASK, TASK2]) {
    fake.insert(schema.tasks, { id, userId: USER, type: 'workflow', title: 'task' });
  }
  const row = (filename: string, over: Record<string, unknown> = {}) => ({
    taskId: TASK,
    userId: USER,
    filename,
    storedPath: `/repo/.haive/task-uploads/${TASK}/${filename}`,
    sizeBytes: 1,
    ...over,
  });
  const names = (): unknown[] => fake.rows(t).map((r) => r.filename);
  return { fake, db: fake.db as unknown as Database, row, names };
}

describe('the fake database', () => {
  it.each(['where', 'targetWhere', 'futureOption'])(
    'refuses the unsupported update conflict option %s before writing',
    async (option) => {
      const fake = createFakeDb({ taskAttachments: t });
      await expect(async () =>
        fake.db
          .insert(t)
          .values({ filename: 'new' })
          .onConflictDoUpdate({
            target: t.id,
            set: { filename: 'changed' },
            [option]: sql`true`,
          }),
      ).rejects.toThrow(`unsupported conflict option ${option}`);
      expect(fake.rows(t)).toEqual([]);
    },
  );

  it('refuses an unsupported do-nothing conflict option before writing', async () => {
    const fake = createFakeDb({ taskAttachments: t });
    await expect(async () =>
      fake.db.insert(t).values({ filename: 'new' }).onConflictDoNothing({
        target: t.id,
        // @ts-expect-error A future Drizzle option must not be silently dropped at runtime.
        futureOption: true,
      }),
    ).rejects.toThrow('unsupported conflict option futureOption');
    expect(fake.rows(t)).toEqual([]);
  });

  it('evaluates inclusive upper bounds for dates, numbers and NULL', () => {
    const fake = createFakeDb({ taskAttachments: t });
    const date = new Date('2026-11-11T12:00:00Z');
    const dateMatch = fake.compileWhere(t, lte(t.createdAt, date));
    expect(
      [null, new Date(date.getTime() - 1), date, new Date(date.getTime() + 1)].map((createdAt) =>
        dateMatch({ createdAt }),
      ),
    ).toEqual([false, true, true, false]);
    const numberMatch = fake.compileWhere(t, lte(t.sizeBytes, 1));
    expect([null, 0, 1, 2].map((sizeBytes) => numberMatch({ sizeBytes }))).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });

  it('applies setWhere only to conflicting rows and returns nothing for a refused update', async () => {
    const table = schema.refreshRuns;
    const fake = createFakeDb({ refreshRuns: table });
    const newer = new Date('2026-11-11T13:00:00Z');
    const older = new Date('2026-11-11T12:00:00Z');
    const ids = {
      newer: TASK,
      older: TASK2,
      equal: USER,
      latest: '00000000-0000-4000-8000-000000000003',
    };
    const upsert = (startedAt: Date, run: keyof typeof ids) =>
      fake.db
        .insert(table)
        .values({ kind: 'versions', startedAt, runId: ids[run] })
        .onConflictDoUpdate({
          target: table.kind,
          set: { startedAt, runId: ids[run] },
          setWhere: lte(table.startedAt, startedAt),
        })
        .returning();
    expect(await upsert(newer, 'newer')).toMatchObject([{ runId: ids.newer }]);
    expect(await upsert(older, 'older')).toEqual([]);
    expect(fake.rows(table)).toMatchObject([{ runId: ids.newer, startedAt: newer }]);
    expect(await upsert(newer, 'equal')).toMatchObject([{ runId: ids.equal }]);
    expect(await upsert(new Date(newer.getTime() + 1), 'latest')).toMatchObject([
      { runId: ids.latest },
    ]);
  });

  it('filters merge events by the string dir in their JSON payload', async () => {
    const events = schema.taskEvents;
    const fake = createFakeDb({ taskEvents: events });
    const root = "/repos/o'neil";
    for (const payload of [null, {}, { dir: null }, { dir: 123 }, { dir: '/other' }]) {
      fake.insert(events, { taskId: TASK, eventType: 'merge.left_open', payload });
    }
    const matching = fake.insert(events, {
      taskId: TASK,
      eventType: 'merge.left_open',
      payload: { dir: root },
    });
    fake.insert(events, { taskId: TASK, eventType: 'unrelated', payload: { dir: root } });

    expect(
      await fake.db.query.taskEvents.findMany({
        where: and(
          inArray(events.eventType, ['merge.left_open', 'merge.left_open_settled']),
          sql`${events.payload} ->> 'dir' = ${root}`,
        ),
      }),
    ).toEqual([matching]);
    await expect(
      fake.db.query.taskEvents.findMany({ where: sql`${events.eventType} ->> 'dir' = ${root}` }),
    ).rejects.toThrow('unsupported condition');
  });

  const runs = schema.cliInvocations;
  const steps = schema.taskSteps;
  const noLiveRun = (outer: Column = steps.id) =>
    not(sql`EXISTS (SELECT 1 FROM ${runs}
    WHERE ${runs.taskStepId} = ${outer}
      AND ${runs.endedAt} IS NULL
      AND ${runs.supersededAt} IS NULL)`);

  it('evaluates a negated correlated EXISTS over current rows, including NULL correlations', () => {
    const fake = createFakeDb({ taskSteps: steps, cliInvocations: runs });
    const takes = fake.compileWhere(steps, noLiveRun());
    expect(takes({ id: TASK })).toBe(true);
    fake.insert(runs, { taskStepId: TASK2 });
    fake.insert(runs, { taskStepId: null });
    expect(takes({ id: TASK })).toBe(true);
    expect(takes({ id: null })).toBe(true);
    expect(takes({})).toBe(true);
    expect(takes({ id: TASK2 })).toBe(false);
    const live = fake.insert(runs, { taskStepId: TASK, startedAt: null });
    expect(takes({ id: TASK })).toBe(false);
    fake.patch(runs, live.id as string, { startedAt: new Date() });
    expect(takes({ id: TASK })).toBe(false);
    fake.patch(runs, live.id as string, { endedAt: new Date() });
    expect(takes({ id: TASK })).toBe(true);
    fake.patch(runs, live.id as string, { endedAt: null, supersededAt: new Date() });
    expect(takes({ id: TASK })).toBe(true);
    fake.insert(runs, { taskStepId: TASK });
    expect(takes({ id: TASK })).toBe(false);
  });

  it.each([
    { label: 'upper-case parameter', rowId: USER, value: USER.toUpperCase() },
    { label: 'upper-case row', rowId: USER.toUpperCase(), value: USER },
  ])('compares UUID values without case: $label', ({ rowId, value }) => {
    const fake = createFakeDb({ taskSteps: steps });
    const takes = (condition: unknown) => fake.compileWhere(steps, condition)({ id: rowId });
    expect(takes(eq(steps.id, value))).toBe(true);
    expect(takes(ne(steps.id, value))).toBe(false);
    expect(takes(inArray(steps.id, [value]))).toBe(true);
    expect(takes(notInArray(steps.id, [value]))).toBe(false);
    expect(takes(eq(steps.id, TASK2))).toBe(false);
    expect(fake.compileWhere(steps, eq(steps.title, 'TITLE'))({ title: 'title' })).toBe(false);
  });

  it('orders UUID values without case, as PostgreSQL does', () => {
    const fake = createFakeDb({ taskSteps: steps });
    const takes = (condition: unknown) =>
      fake.compileWhere(steps, condition)({ id: 'F0000000-0000-4000-8000-000000000000' });
    expect(takes(gt(steps.id, 'a0000000-0000-4000-8000-000000000000'))).toBe(true);
    expect(takes(lt(steps.id, 'a0000000-0000-4000-8000-000000000000'))).toBe(false);
  });

  it.each([
    { label: 'upper-case inner', innerId: USER.toUpperCase(), outerId: USER },
    { label: 'upper-case outer', innerId: USER, outerId: USER.toUpperCase() },
  ])('correlates UUID values without case: $label', ({ innerId, outerId }) => {
    const fake = createFakeDb({ taskSteps: steps, cliInvocations: runs });
    fake.insert(runs, { taskStepId: innerId });
    const takes = fake.compileWhere(steps, noLiveRun());
    expect(takes({ id: outerId })).toBe(false);
    expect(takes({ id: TASK2 })).toBe(true);
  });

  it('composes the negated EXISTS with ordinary predicates', () => {
    const fake = createFakeDb({ taskSteps: steps, cliInvocations: runs });
    fake.insert(runs, { taskStepId: TASK });
    const takes = fake.compileWhere(steps, and(eq(steps.status, 'running'), noLiveRun()));
    expect(takes({ id: TASK, status: 'running' })).toBe(false);
    expect(takes({ id: TASK2, status: 'running' })).toBe(true);
    expect(takes({ id: TASK2, status: 'done' })).toBe(false);
  });

  it('refuses other negations, EXISTS shapes, and columns outside their scope', () => {
    const fake = createFakeDb({ taskSteps: steps, cliInvocations: runs });
    const unsupported = [
      not(sql`EXISTS (SELECT 2 FROM ${runs}
        WHERE ${runs.taskStepId} = ${steps.id}
          AND ${runs.endedAt} IS NULL
          AND ${runs.supersededAt} IS NULL)`),
      not(sql`EXISTS (SELECT 1 FROM ${runs}
        HAVING ${runs.taskStepId} = ${steps.id}
          AND ${runs.endedAt} IS NULL
          AND ${runs.supersededAt} IS NULL)`),
      not(sql`EXISTS (SELECT 1 FROM ${runs}
        WHERE ${runs.taskStepId} <> ${steps.id}
          AND ${runs.endedAt} IS NULL
          AND ${runs.supersededAt} IS NULL)`),
      not(sql`EXISTS (SELECT 1 FROM ${runs}
        WHERE ${runs.taskStepId} = ${steps.id}
          AND ${runs.endedAt} IS NOT NULL
          AND ${runs.supersededAt} IS NULL)`),
      not(sql`EXISTS (SELECT 1 FROM ${runs}
        WHERE ${runs.taskStepId} = ${steps.id}
          AND ${runs.endedAt} IS NULL
          AND ${runs.supersededAt} IS NOT NULL)`),
      not(eq(steps.status, 'running')),
      sql`EXISTS (SELECT 1 FROM ${runs})`,
      not(sql`EXISTS (SELECT 1 FROM ${runs})`),
      noLiveRun(schema.tasks.id),
      not(sql`EXISTS (SELECT 1 FROM ${runs}
        WHERE ${runs.startedAt} = ${steps.startedAt}
          AND ${runs.endedAt} IS NULL
          AND ${runs.supersededAt} IS NULL)`),
      not(sql`EXISTS (SELECT 1 FROM ${runs}
        WHERE ${steps.taskId} = ${steps.id}
          AND ${runs.endedAt} IS NULL
          AND ${runs.supersededAt} IS NULL)`),
      not(sql`EXISTS (SELECT 1 FROM ${runs}
        WHERE ${runs.taskStepId} = ${steps.id}
          AND ${steps.endedAt} IS NULL
          AND ${runs.supersededAt} IS NULL)`),
      not(sql`EXISTS (SELECT 1 FROM ${runs}
        WHERE ${runs.taskStepId} = ${steps.id}
          AND ${runs.endedAt} IS NULL
          AND ${steps.endedAt} IS NULL)`),
      not(sql`EXISTS (SELECT 1 FROM ${runs}
        WHERE ${runs.taskStepId} = ${steps.id}
          OR ${runs.endedAt} IS NULL
          AND ${runs.supersededAt} IS NULL)`),
    ];
    for (const cond of unsupported) {
      expect(() => fake.compileWhere(steps, cond)).toThrow(/unsupported condition/);
    }
    const missing = createFakeDb({ taskSteps: steps });
    expect(() => missing.compileWhere(steps, noLiveRun())).toThrow(/unsupported condition/);
  });

  it('stamps clock_timestamp() from the logical clock and stores any other SQL value as given', async () => {
    const e = schema.taskEvents;
    const fake = createFakeDb({ tasks: schema.tasks, taskEvents: e });
    fake.insert(schema.tasks, { id: TASK, userId: USER, type: 'workflow', title: 'task' });
    const event = (eventType: string, createdAt?: unknown) => ({
      taskId: TASK,
      eventType,
      payload: {},
      ...(createdAt === undefined ? {} : { createdAt }),
    });
    fake.insert(e, event('before'));
    fake.insert(e, event('stamped', sql`clock_timestamp()`));
    fake.insert(e, event('after'));
    const other = sql`now()`;
    fake.insert(e, event('other', other));

    const rows = fake.rows(e);
    const stamped = rows.find((r) => r.eventType === 'stamped')!.createdAt as Date;
    expect(stamped).toBeInstanceOf(Date);
    const at = (name: string) =>
      (rows.find((r) => r.eventType === name)!.createdAt as Date).getTime();
    expect(at('before')).toBeLessThan(stamped.getTime());
    expect(stamped.getTime()).toBeLessThan(at('after'));
    expect(rows.find((r) => r.eventType === 'other')!.createdAt).toBe(other);
    const ordered = await fake.db
      .select({ eventType: e.eventType })
      .from(e)
      .where(ne(e.eventType, 'other'))
      .orderBy(asc(e.createdAt), asc(e.id));
    expect(ordered.map((r) => r.eventType)).toEqual(['before', 'stamped', 'after']);
  });

  it('applies pagination after filtering and ordering, regardless of builder order', async () => {
    const { fake, row } = setup();
    for (const name of ['c.md', 'a.md', 'b.md']) fake.insert(t, row(name));
    fake.insert(t, row('other.md', { taskId: TASK2 }));
    const query = () =>
      fake.db
        .select({ filename: t.filename })
        .from(t)
        .where(eq(t.taskId, TASK))
        .orderBy(asc(t.filename));
    expect(await query().limit(1).offset(1)).toEqual([{ filename: 'b.md' }]);
    expect(await query().offset(2).limit(1)).toEqual([{ filename: 'c.md' }]);
    expect(await query().limit(1).offset(3)).toEqual([]);
  });
  it('evaluates only the conditions it was built for', () => {
    const { fake, row } = setup();
    const a = fake.insert(t, row('a.md'));
    const b = fake.insert(t, row('b.md', { taskId: TASK2, expandedFromId: a.id }));
    const match = (cond: unknown): unknown[] =>
      fake
        .rows(t)
        .filter(fake.compileWhere(t, cond))
        .map((r) => r.filename);

    expect(match(and(eq(t.taskId, TASK), eq(t.userId, USER)))).toEqual(['a.md']);
    expect(match(inArray(t.id, [a.id as string, b.id as string]))).toEqual(['a.md', 'b.md']);
    expect(match(and(eq(t.id, b.id as string)))).toEqual(['b.md']);
    expect(match(isNull(t.expandedFromId))).toEqual(['a.md']);
    expect(match(and(eq(t.taskId, TASK2), isNotNull(t.expandedFromId)))).toEqual(['b.md']);
    expect(match(or(eq(t.taskId, TASK), eq(t.taskId, TASK2)))).toEqual(['a.md', 'b.md']);
    expect(
      match(and(or(eq(t.taskId, TASK2), isNull(t.expandedFromId)), isNotNull(t.expandedFromId))),
    ).toEqual(['b.md']);

    for (const cond of [like(t.filename, 'a%'), eq(schema.tasks.id, TASK), inArray(t.id, [])]) {
      expect(() => fake.compileWhere(t, cond)).toThrow(/unsupported condition/);
    }
    expect(() => fake.compileWhere(t, eq(t.id, 'nope'))).toThrow(
      /invalid input syntax for type uuid/,
    );
  });

  it('never matches a NULL with a comparison or an exclusion, as Postgres does not', () => {
    const { fake, row } = setup();
    const a = fake.insert(t, row('a.md', { sizeBytes: 1 }));
    fake.insert(t, row('b.md', { sizeBytes: 5, description: 'kept', expandedFromId: a.id }));
    const match = (cond: unknown): unknown[] =>
      fake
        .rows(t)
        .filter(fake.compileWhere(t, cond))
        .map((r) => r.filename);

    expect(match(gt(t.sizeBytes, 1))).toEqual(['b.md']);
    expect(match(gt(t.sizeBytes, 0))).toEqual(['a.md', 'b.md']);
    expect(match(lt(t.sizeBytes, 5))).toEqual(['a.md']);
    expect(match(lt(t.description, 'z'))).toEqual(['b.md']);
    expect(match(ne(t.filename, 'a.md'))).toEqual(['b.md']);
    expect(match(ne(t.description, 'other'))).toEqual(['b.md']);
    expect(match(notInArray(t.filename, ['b.md', 'c.md']))).toEqual(['a.md']);
    expect(match(notInArray(t.expandedFromId, [TASK]))).toEqual(['b.md']);
    expect(() => fake.compileWhere(t, notInArray(t.filename, []))).toThrow(/unsupported condition/);

    // JavaScript reads `null > -1` as true.
    const capped = fake
      .rows(schema.tasks)
      .filter(fake.compileWhere(schema.tasks, gt(schema.tasks.memoryLimitMb, -1)));
    expect(capped).toEqual([]);
  });

  it('increments a column in an update and projects what it returns', async () => {
    const { fake, row } = setup();
    const a = fake.insert(t, row('a.md', { sizeBytes: 3 }));
    fake.insert(t, row('b.md', { sizeBytes: 7 }));

    const at = fake.now().getTime();
    const back = await fake.db
      .update(t)
      .set({ sizeBytes: sql`${t.sizeBytes} + 1`, description: 'bumped' })
      .where(eq(t.id, a.id as string))
      .returning({
        size: t.sizeBytes,
        foldedAt: sql<number>`floor(extract(epoch from now()) * 1000)`.mapWith(Number),
      });

    expect(back).toEqual([{ size: 4, foldedAt: at }]);
    await expect(fake.db.select({ unsupported: sql`now()` }).from(t)).rejects.toThrow(
      /not a column/,
    );
    await expect(fake.db.select({ foreign: schema.tasks.id }).from(t)).rejects.toThrow(
      /not a column/,
    );
    expect(fake.rows(t).map((r) => [r.sizeBytes, r.description])).toEqual([
      [4, 'bumped'],
      [7, null],
    ]);
    // Another table's column is not this row's to read.
    const other = sql`${schema.tasks.orchestrationEpoch} + 1`;
    await fake.db
      .update(t)
      .set({ sizeBytes: other })
      .where(eq(t.id, a.id as string));
    expect(fake.rows(t)[0]!.sizeBytes).toBe(other);
  });

  it('compares numeric JSON members through text extraction without matching null or missing keys', async () => {
    const fake = createFakeDb({ taskEvents: schema.taskEvents });
    for (const payload of [{ removed: 1 }, { removed: 0 }, { removed: null }, {}])
      fake.insert(schema.taskEvents, {
        taskId: TASK,
        eventType: 'auth_volumes.destroyed',
        payload,
      });
    const rows = await fake.db
      .select()
      .from(schema.taskEvents)
      .where(sql`${schema.taskEvents.payload} ->> 'removed' = ${'1'}`);
    expect(rows.map((row) => row.payload)).toEqual([{ removed: 1 }]);
  });

  it('compares a json column by value, as Postgres compares jsonb, and never to NULL', () => {
    // A compare-and-set on a stored document hands back an object read earlier, which is equal to
    // the stored one without being it.
    const { fake } = setup();
    const doc = { a: 1, list: [1, 2], nested: { b: 'x' } };
    fake.insert(schema.tasks, {
      id: '00000000-0000-4000-8000-000000000003',
      userId: USER,
      type: 'workflow',
      title: 'with metadata',
      metadata: doc,
    });
    const matches = (value: Record<string, unknown>): number =>
      fake
        .rows(schema.tasks)
        .filter(fake.compileWhere(schema.tasks, eq(schema.tasks.metadata, value))).length;

    expect(matches(structuredClone(doc))).toBe(1);
    expect(matches({ nested: { b: 'x' }, list: [1, 2], a: 1 })).toBe(1);
    expect(matches({ ...doc, list: [2, 1] })).toBe(0);
    expect(matches({ ...doc, nested: { b: 'y' } })).toBe(0);
    // The column's type rules a NULL argument out; a value read back from a NULL column is one.
    expect(matches(null as unknown as Record<string, unknown>)).toBe(0);
  });

  it('omits only the named nested jsonb member without changing the row', () => {
    const { fake } = setup();
    const col = schema.tasks.metadata;
    const matches = fake.compileWhere(
      schema.tasks,
      sql`${col} #- '{nested,stamp}' = ${sql.param({ stamp: 1, nested: { value: 2 } }, col)}`,
    );
    const metadata = { stamp: 1, nested: { value: 2, stamp: 3 } };
    expect(matches({ metadata })).toBe(true);
    expect(metadata.nested.stamp).toBe(3);
    expect(matches({ metadata: { ...metadata, stamp: 4 } })).toBe(false);
    expect(matches({ metadata: { stamp: 1, nested: { value: 3 } } })).toBe(false);
    expect(matches({ metadata: null })).toBe(false);
  });

  it('tells whether a jsonb key holds a string, as jsonb_typeof does, and never of a NULL document', () => {
    const fake = createFakeDb({ tasks: schema.tasks, taskSteps: schema.taskSteps });
    fake.insert(schema.tasks, { id: TASK, userId: USER, type: 'workflow', title: 'task' });
    const steps = schema.taskSteps;
    const documents: [string, unknown][] = [
      ['string', { k: 'x' }],
      ['empty string', { k: '' }],
      ['number', { k: 3 }],
      ['null member', { k: null }],
      ['missing key', { other: 'x' }],
      ['array', ['k']],
      ['NULL document', null],
    ];
    for (const [stepId, formValues] of documents) {
      fake.insert(steps, { taskId: TASK, stepId, formValues });
    }
    const holdsString = sql`jsonb_typeof(${steps.formValues} -> ${'k'}::text) = 'string'`;

    const matched = fake
      .rows(steps)
      .filter(fake.compileWhere(steps, holdsString))
      .map((r) => r.stepId);

    expect(matched).toEqual(['string', 'empty string']);
    const foreign = sql`jsonb_typeof(${schema.tasks.metadata} -> ${'k'}::text) = 'string'`;
    for (const cond of [sql`${steps.formValues} ->> ${'k'} is not null`, foreign]) {
      expect(() => fake.compileWhere(steps, cond)).toThrow(/unsupported condition/);
    }
  });

  it('projects a nullable column presence check without returning its body', async () => {
    const { db } = setup();
    await db.update(schema.tasks).set({ derivedRunPlan: null }).where(eq(schema.tasks.id, TASK));
    await db
      .update(schema.tasks)
      .set({ derivedRunPlan: { pinned: true } })
      .where(eq(schema.tasks.id, TASK2));
    expect(
      await db
        .select({
          hasPlan: sql<boolean>`${schema.tasks.derivedRunPlan} IS NOT NULL`,
        })
        .from(schema.tasks),
    ).toEqual([{ hasPlan: false }, { hasPlan: true }]);
  });

  it('projects a select onto the columns it names', async () => {
    const { fake, row } = setup();
    fake.insert(t, row('b.md'));
    fake.insert(t, row('a.md'));
    fake.insert(t, row('c.md', { taskId: TASK2 }));
    const rows = await fake.db
      .select({ name: t.filename })
      .from(t)
      .where(eq(t.taskId, TASK))
      .orderBy(asc(t.createdAt))
      .limit(1);
    expect(rows).toEqual([{ name: 'b.md' }]);
  });

  it('reads a columns option as Drizzle does: any true selects only those, all false the rest', async () => {
    const { fake, row } = setup();
    fake.insert(t, row('a.md', { description: 'about a' }));
    const read = (columns: Record<string, boolean | undefined>) =>
      fake.db.query.taskAttachments.findMany({ columns });
    const every = Object.keys(getTableColumns(t));

    expect(await read({ filename: true })).toEqual([{ filename: 'a.md' }]);
    expect(await read({ filename: true, description: false })).toEqual([{ filename: 'a.md' }]);
    expect(await read({ filename: true, description: undefined })).toEqual([{ filename: 'a.md' }]);

    const [rest] = await read({ storedPath: false, description: false });
    expect(Object.keys(rest!)).toEqual(
      every.filter((k) => !['storedPath', 'description'].includes(k)),
    );
    expect(rest).toMatchObject({ filename: 'a.md', taskId: TASK });
  });

  it('orders by an array of orders, the first the primary', async () => {
    const { fake, row } = setup();
    fake.insert(t, row('small.md', { sizeBytes: 1 }));
    fake.insert(t, row('b.md', { sizeBytes: 5 }));
    fake.insert(t, row('a.md', { sizeBytes: 5 }));
    const names = async (orderBy: unknown[]) =>
      (await fake.db.query.taskAttachments.findMany({ orderBy })).map((r) => r.filename);

    expect(await names([desc(t.sizeBytes)])).toEqual(['b.md', 'a.md', 'small.md']);
    expect(await names([asc(t.sizeBytes), desc(t.createdAt)])).toEqual([
      'small.md',
      'a.md',
      'b.md',
    ]);
    expect(await names([desc(t.createdAt), asc(t.sizeBytes)])).toEqual([
      'a.md',
      'b.md',
      'small.md',
    ]);
  });

  it('orders a select by every argument of orderBy, the first the primary', async () => {
    const { fake, row } = setup();
    fake.insert(t, row('small.md', { sizeBytes: 1 }));
    fake.insert(t, row('b.md', { sizeBytes: 5 }));
    fake.insert(t, row('a.md', { sizeBytes: 5 }));
    const names = async (...orders: unknown[]) => {
      const rows = await fake.db
        .select()
        .from(t)
        .orderBy(...orders);
      return rows.map((r) => r.filename);
    };

    expect(await names(desc(t.sizeBytes), desc(t.createdAt))).toEqual(['a.md', 'b.md', 'small.md']);
    expect(await names(desc(t.sizeBytes), asc(t.createdAt))).toEqual(['b.md', 'a.md', 'small.md']);
  });

  it('orders text the way the deployed en_US.utf8 collation does', async () => {
    const { fake, row } = setup();
    // The order Postgres 18 returns for these names under en_US.utf8.
    const ascending = [
      '10.md',
      '9.md',
      'a b.md',
      'a-b.md',
      'ab.md',
      'a.md',
      'b.md',
      'B.md',
      'e.md',
      'é.md',
      'file.md',
      'File.md',
      '～.md',
      '😀.md',
      '_x.md',
      'x.md',
    ];
    for (const name of [...ascending].reverse()) fake.insert(t, row(name));
    const names = async (order: unknown) =>
      (await fake.db.select().from(t).orderBy(order)).map((r) => r.filename);

    expect(await names(asc(t.filename))).toEqual(ascending);
    expect(await names(desc(t.filename))).toEqual([...ascending].reverse());
  });

  it('breaks a tie on a text second key', async () => {
    const { fake, row } = setup();
    fake.insert(t, row('b.md', { sizeBytes: 5 }));
    fake.insert(t, row('c.md', { sizeBytes: 5 }));
    fake.insert(t, row('a.md', { sizeBytes: 5 }));
    fake.insert(t, row('z.md', { sizeBytes: 1 }));
    const names = async (...orders: unknown[]) => {
      const rows = await fake.db
        .select()
        .from(t)
        .orderBy(...orders);
      return rows.map((r) => r.filename);
    };

    expect(await names(asc(t.sizeBytes), asc(t.filename))).toEqual([
      'z.md',
      'a.md',
      'b.md',
      'c.md',
    ]);
    expect(await names(desc(t.sizeBytes), desc(t.filename))).toEqual([
      'c.md',
      'b.md',
      'a.md',
      'z.md',
    ]);
    expect(await names(desc(t.sizeBytes), asc(t.filename))).toEqual([
      'a.md',
      'b.md',
      'c.md',
      'z.md',
    ]);
  });

  it('puts a NULL after every value ascending and before every value descending, as Postgres does', async () => {
    const { fake, row } = setup();
    fake.insert(t, row('null.md'));
    fake.insert(t, row('x.md', { description: 'x' }));
    fake.insert(t, row('undefined.md', { description: undefined }));
    fake.insert(t, row('a.md', { description: 'a' }));
    const names = async (order: unknown) =>
      (await fake.db.select().from(t).orderBy(order)).map((r) => r.filename);

    expect(await names(asc(t.description))).toEqual(['a.md', 'x.md', 'null.md', 'undefined.md']);
    expect(await names(desc(t.description))).toEqual(['null.md', 'undefined.md', 'x.md', 'a.md']);

    for (const [n, limit] of [
      [3, 512],
      [4, null],
      [5, 256],
    ] as const) {
      fake.insert(schema.tasks, {
        id: `00000000-0000-4000-8000-00000000000${n}`,
        userId: USER,
        type: 'workflow',
        title: 'limited',
        memoryLimitMb: limit,
      });
    }
    const limits = async (order: unknown) =>
      (
        await fake.db
          .select({ limit: schema.tasks.memoryLimitMb })
          .from(schema.tasks)
          .orderBy(order)
      ).map((r) => r.limit);

    expect(await limits(asc(schema.tasks.memoryLimitMb))).toEqual([256, 512, null, null, null]);
    expect(await limits(desc(schema.tasks.memoryLimitMb))).toEqual([null, null, null, 512, 256]);
  });

  it('orders numbers and bigints together by value', async () => {
    const { fake, row } = setup();
    fake.insert(t, row('ten.md', { sizeBytes: 10 }));
    fake.insert(t, row('nine.md', { sizeBytes: 9n }));
    fake.insert(t, row('two.md', { sizeBytes: 2 }));
    const names = async (order: unknown) =>
      (await fake.db.select().from(t).orderBy(order)).map((r) => r.filename);

    expect(await names(asc(t.sizeBytes))).toEqual(['two.md', 'nine.md', 'ten.md']);
    expect(await names(desc(t.sizeBytes))).toEqual(['ten.md', 'nine.md', 'two.md']);
  });

  it('orders booleans false before true, as Postgres does', async () => {
    const providers = schema.cliProviders;
    const fake = createFakeDb({ cliProviders: providers });
    fake.insert(providers, {
      id: '00000000-0000-4000-8000-0000000000b1',
      userId: USER,
      name: 'on',
      enabled: true,
    });
    fake.insert(providers, {
      id: '00000000-0000-4000-8000-0000000000b2',
      userId: USER,
      name: 'off',
      enabled: false,
    });
    const names = async (order: unknown) =>
      (await fake.db.select().from(providers).orderBy(order)).map((r) => r.name);

    expect(await names(asc(providers.enabled))).toEqual(['off', 'on']);
    expect(await names(desc(providers.enabled))).toEqual(['on', 'off']);
  });

  it('refuses a value it cannot order, whatever sits beside it', async () => {
    const { fake, row } = setup();
    fake.insert(t, row('a.md', { description: 'x' }));
    fake.insert(t, row('b.md', { description: 5 }));
    const mixed = fake.db.select().from(t).orderBy(asc(t.description));
    await expect(mixed).rejects.toThrow('fake db: unsupported orderBy value');

    fake.insert(schema.tasks, {
      id: '00000000-0000-4000-8000-000000000003',
      userId: USER,
      type: 'workflow',
      title: 'with metadata',
      metadata: { a: 1 },
    });
    const json = fake.db.select().from(schema.tasks).orderBy(asc(schema.tasks.metadata));
    await expect(json).rejects.toThrow('fake db: unsupported orderBy value');
  });

  it('takes back exactly what a failed transaction wrote', async () => {
    const { fake, row, names } = setup();
    const keep = fake.insert(t, row('keep.md'));
    await expect(
      fake.db.transaction(async (tx) => {
        await tx.insert(t).values(row('new.md'));
        await tx
          .update(t)
          .set({ description: 'changed' })
          .where(eq(t.id, keep.id as string));
        await tx.delete(t).where(eq(t.id, keep.id as string));
        // Another connection's write, which the rollback must not take with it.
        await fake.db.insert(t).values(row('other.md'));
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(names()).toEqual(['keep.md', 'other.md']);
    expect(fake.rows(t)[0]!.description).toBeNull();
  });

  it('undoes a failed savepoint alone, and one released into a failed transaction with it', async () => {
    const { fake, row, names } = setup();
    await fake.db.transaction(async (tx) => {
      await tx.insert(t).values(row('outer.md'));
      await expect(
        tx.transaction(async (sp) => {
          await sp.insert(t).values(row('inner.md'));
          throw new Error('savepoint');
        }),
      ).rejects.toThrow('savepoint');
      await tx.transaction(async (sp) => {
        await sp.insert(t).values(row('kept.md'));
      });
    });
    expect(names()).toEqual(['outer.md', 'kept.md']);

    await expect(
      fake.db.transaction(async (tx) => {
        await tx.transaction(async (sp) => {
          await sp.insert(t).values(row('released.md'));
        });
        throw new Error('outer');
      }),
    ).rejects.toThrow('outer');
    expect(names()).toEqual(['outer.md', 'kept.md']);
  });

  it('refuses a transaction used after it ended, and changes nothing', async () => {
    const { fake, row } = setup();
    let ended: FakeDbHandle | undefined;
    await fake.db.transaction(async (tx) => {
      ended = tx;
    });
    await expect(ended!.insert(t).values(row('late.md'))).rejects.toThrow(/after it ended/);
    expect(fake.rows(t)).toEqual([]);
  });

  it('updates the row a conflict target matches, inserts otherwise, and rolls both back', async () => {
    const { fake, row, names } = setup();
    const upsert = (handle: FakeDbHandle, filename: string, sizeBytes: number) =>
      handle
        .insert(t)
        .values(row(filename, { sizeBytes }))
        .onConflictDoUpdate({ target: [t.taskId, t.filename], set: { sizeBytes } });

    await upsert(fake.db, 'a.md', 1);
    await upsert(fake.db, 'a.md', 2);
    await upsert(fake.db, 'b.md', 3);
    expect(fake.rows(t).map((r) => [r.filename, r.sizeBytes])).toEqual([
      ['a.md', 2],
      ['b.md', 3],
    ]);

    await expect(
      fake.db.transaction(async (tx) => {
        await upsert(tx, 'a.md', 9);
        await upsert(tx, 'c.md', 9);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(names()).toEqual(['a.md', 'b.md']);
    expect(fake.rows(t)[0]!.sizeBytes).toBe(2);
  });
});

describe('ON CONFLICT DO NOTHING on the fake', () => {
  const c = schema.projectStateConflicts;
  const REPO = '00000000-0000-4000-8000-0000000000b1';

  it('accepts an omitted target for a table with only a primary-key constraint', async () => {
    const t = schema.taskTypeDefinitions;
    const fake = createFakeDb({ taskTypeDefinitions: t });
    const add = (slug: string) =>
      fake.db.insert(t).values({ slug }).onConflictDoNothing().returning();
    expect(await add('one')).toHaveLength(1);
    expect(await add('one')).toEqual([]);
    expect(await add('two')).toHaveLength(1);
    expect(fake.rows(t).map((r) => r.slug)).toEqual(['one', 'two']);
  });

  it('skips a value matching a row of the target among the rows its WHERE selects, and returns none', async () => {
    const fake = createFakeDb({ repositories: schema.repositories, projectStateConflicts: c });
    fake.insert(schema.repositories, { id: REPO, userId: USER, name: 'acme' });
    const ask = () =>
      fake.db
        .insert(c)
        .values({ repositoryId: REPO, unit: 'u' })
        .onConflictDoNothing({ target: [c.repositoryId, c.unit], where: isNull(c.resolvedAt) })
        .returning({ id: c.id });

    expect(await ask()).toHaveLength(1);
    expect(await ask()).toEqual([]);
    expect(fake.rows(c)).toHaveLength(1);

    await fake.db.update(c).set({ resolvedAt: new Date() }).where(eq(c.repositoryId, REPO));
    expect(await ask()).toHaveLength(1);
    expect(fake.rows(c)).toHaveLength(2);
  });
});

describe('the timeouts a section sets on the fake', () => {
  const setTimeouts = (db: Database) => [
    db.execute(sql.raw(`SET LOCAL lock_timeout = '30000ms'`)),
    db.execute(sql.raw(`SET LOCAL statement_timeout = '3000ms'`)),
  ];

  it('accepts a lock timeout and a statement timeout inside a transaction', async () => {
    const { db } = setup();
    await db.transaction(async (tx) => {
      await Promise.all(setTimeouts(tx as unknown as Database));
    });
  });

  it('refuses either outside one, since SET LOCAL means nothing there', async () => {
    const { db } = setup();
    for (const attempt of setTimeouts(db)) {
      await expect(attempt).rejects.toThrow('fake db: unsupported execute');
    }
  });
});

describe('the shared advisory lock on the fake', () => {
  const share = (db: Database) =>
    db.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended(${'fence'}, 0))`);

  it('is accepted inside a transaction and makes no section wait for another', async () => {
    const { db } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const firstIn = new Promise<void>((resolve) => (entered = resolve));

    const first = db.transaction(async (tx) => {
      await share(tx as unknown as Database);
      entered();
      await gate;
    });
    await firstIn;
    await db.transaction(async (tx) => {
      await share(tx as unknown as Database);
    });

    release();
    await first;
  });

  it('is refused outside a transaction, since a transaction lock means nothing there', async () => {
    const { db } = setup();
    await expect(share(db)).rejects.toThrow('fake db: unsupported execute');
  });
});

describe('the attachments lock on the fake', () => {
  it('lets one section in at a time per task, and never blocks another task', async () => {
    const { fake, db } = setup();
    const keys: string[] = [];
    fake.hooks.beforeLock = (key) => {
      keys.push(key);
    };
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered!: () => void;
    const firstIn = new Promise<void>((resolve) => (entered = resolve));

    const first = withTaskAttachmentsLock(db, TASK, async () => {
      order.push('first in');
      entered();
      await gate;
      order.push('first out');
    });
    await firstIn;
    const second = withTaskAttachmentsLock(db, TASK, async () => {
      order.push('second in');
    });
    await withTaskAttachmentsLock(db, TASK2, async () => {
      order.push('other task in');
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual(['first in', 'other task in']);

    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first in', 'other task in', 'first out', 'second in']);
    expect(keys).toEqual([
      `task-attachments:${TASK}`,
      `task-attachments:${TASK}`,
      `task-attachments:${TASK2}`,
    ]);
  });

  it('is taken again by a section that holds it, as a savepoint, and released after', async () => {
    const { db } = setup();
    const out = await withTaskAttachmentsLock(db, TASK, (tx) =>
      withTaskAttachmentsLock(tx, TASK, async () => 'nested'),
    );
    expect(out).toBe('nested');
    await expect(withTaskAttachmentsLock(db, TASK, async () => 'next')).resolves.toBe('next');
  });

  it('is released by a section that throws', async () => {
    const { db } = setup();
    await expect(
      withTaskAttachmentsLock(db, TASK, async () => {
        throw new Error('section');
      }),
    ).rejects.toThrow('section');
    await expect(withTaskAttachmentsLock(db, TASK, async () => 'next')).resolves.toBe('next');
  });
});

describe('clamped integer SQL updates', () => {
  it('reads the current row on each update, clamps at zero and leaves other rows alone', async () => {
    const fake = createFakeDb({ containers: schema.containers });
    const table = schema.containers;
    fake.insert(table, { id: TASK, attachedWsCount: 2 });
    fake.insert(table, { id: TASK2, attachedWsCount: 7 });
    const update = (delta: number) =>
      fake.db
        .update(table)
        .set({ attachedWsCount: sql`greatest(${table.attachedWsCount} + ${delta}, 0)` })
        .where(eq(table.id, TASK));
    await Promise.all([update(-1), update(-1), update(-1)]);
    expect(fake.rows(table).map((row) => row.attachedWsCount)).toEqual([0, 7]);
    await Promise.all([update(1), update(1)]);
    expect(fake.rows(table).map((row) => row.attachedWsCount)).toEqual([2, 7]);
  });
});

describe('the clamped park wait SET expressions', () => {
  const steps = schema.taskSteps;
  const park = sql`greatest(0, floor(extract(epoch from (now() - ${steps.waitingStartedAt})) * 1000))`;
  const preRun = sql`${steps.startedAt} IS NULL`;
  const folded = {
    idleMs: sql`${steps.idleMs} + case when ${preRun} then 0
      else least(2147483647 - ${steps.idleMs}, ${park})::int end`,
    carriedIdleMs: sql`${steps.carriedIdleMs} + case when ${preRun}
      then least(2147483647 - ${steps.carriedIdleMs}, ${park})::int else 0 end`,
  };
  it.each([
    { beforeRun: false, marker: -60_000, idle: 100, carried: 200, expected: [60_100, 200] },
    { beforeRun: true, marker: -60_000, idle: 100, carried: 200, expected: [100, 60_200] },
    { beforeRun: false, marker: null, idle: 100, carried: 200, expected: [100, 200] },
    { beforeRun: true, marker: 60_000, idle: 100, carried: 200, expected: [100, 200] },
    {
      beforeRun: false,
      marker: -60_000,
      idle: 2147483600,
      carried: 200,
      expected: [2147483647, 200],
    },
    {
      beforeRun: true,
      marker: -60_000,
      idle: 100,
      carried: 2147483600,
      expected: [100, 2147483647],
    },
    { beforeRun: false, marker: -60_000, idle: null, carried: null, expected: [null, null] },
  ])(
    'books the selected branch at its headroom: $beforeRun/$marker/$idle/$carried',
    async ({ beforeRun, marker, idle, carried, expected }) => {
      const fake = createFakeDb({ taskSteps: steps });
      const row = fake.insert(steps, { idleMs: idle, carriedIdleMs: carried });
      const at = fake.now().getTime();
      fake.patch(steps, row.id as string, {
        startedAt: beforeRun ? null : new Date(at - 120_000),
        waitingStartedAt: marker === null ? null : new Date(at + marker),
      });
      const [after] = await fake.db
        .update(steps)
        .set(folded)
        .where(eq(steps.id, row.id as string))
        .returning({
          idle: steps.idleMs,
          carried: steps.carriedIdleMs,
          at: sql<number>`floor(extract(epoch from now()) * 1000)`.mapWith(Number),
        });
      expect(after).toEqual({ idle: expected[0], carried: expected[1], at });
    },
  );

  it('leaves a park fold referencing another table opaque, as other unsupported SET SQL', async () => {
    const fake = createFakeDb({ taskSteps: steps });
    const row = fake.insert(steps, { idleMs: 10 });
    const foreign = sql`${schema.tasks.startedAt} IS NULL`;
    const expression = sql`${steps.idleMs} + case when ${foreign} then 0
      else least(2147483647 - ${steps.idleMs}, ${park})::int end`;
    await fake.db
      .update(steps)
      .set({ idleMs: expression })
      .where(eq(steps.id, row.id as string));
    expect(fake.rows(steps)[0]!.idleMs).toBe(expression);
  });
});

describe('row locks on the fake', () => {
  function locked(rowLocks: boolean | undefined) {
    const fake = createFakeDb(
      { tasks: schema.tasks },
      rowLocks === undefined ? undefined : { rowLocks },
    );
    for (const id of [TASK, TASK2]) {
      fake.insert(schema.tasks, { id, userId: USER, type: 'workflow', title: 'task' });
    }
    const db = fake.db as unknown as Database;
    const lock = (
      tx: Pick<Database, 'select'>,
      strength: 'update' | 'no key update' | 'share' | 'key share',
    ) =>
      tx
        .select({ title: schema.tasks.title })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, TASK))
        .for(strength);
    return { fake, db, lock };
  }

  it('is exclusive between two transactions, and the waiter sees the committed update', async () => {
    const { fake, db, lock } = locked(true);
    const waits: string[] = [];
    fake.hooks.onWait = (key) => waits.push(key);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const first = db.transaction(async (tx) => {
      await lock(tx, 'no key update');
      expect(fake.rowLocked(schema.tasks, TASK.toUpperCase())).toBe(true);
      held();
      await gate;
      await tx.update(schema.tasks).set({ title: 'changed' }).where(eq(schema.tasks.id, TASK));
    });
    await holding;
    expect(waits).toEqual([]);
    const second = db.transaction(async (tx) => lock(tx, 'update'));
    let resumed = false;
    const secondDone = second.then((rows) => ((resumed = true), rows));
    release();
    await first;
    expect(await secondDone).toEqual([{ title: 'changed' }]);
    expect(resumed).toBe(true);
    expect(waits).toEqual([`row:tasks:${TASK}`]);
    expect(fake.rowLocked(schema.tasks, TASK)).toBe(false);
  });

  it('is released by commit and by rollback, and never blocks another row', async () => {
    const { fake, db, lock } = locked(true);
    await db.transaction(async (tx) => {
      await lock(tx, 'update');
      await tx.select().from(schema.tasks).where(eq(schema.tasks.id, TASK2)).for('update');
      expect(fake.rowLocked(schema.tasks, TASK)).toBe(true);
      expect(fake.rowLocked(schema.tasks, TASK2)).toBe(true);
    });
    expect(fake.rowLocked(schema.tasks, TASK)).toBe(false);
    await expect(
      db.transaction(async (tx) => {
        await lock(tx, 'update');
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(fake.rowLocked(schema.tasks, TASK)).toBe(false);
  });

  it('is re-entrant inside one transaction chain and reports no wait', async () => {
    const { fake, db, lock } = locked(true);
    const waits: string[] = [];
    fake.hooks.onWait = (key) => waits.push(key);
    await db.transaction(async (tx) => {
      await lock(tx, 'update');
      await tx.transaction(async (inner) => lock(inner, 'no key update'));
    });
    expect(waits).toEqual([]);
  });

  it('takes nothing with rowLocks off, outside a transaction, or for a share lock', async () => {
    const off = locked(undefined);
    await off.db.transaction(async (tx) => {
      await off.lock(tx, 'update');
      expect(off.fake.rowLocked(schema.tasks, TASK)).toBe(false);
    });
    const on = locked(true);
    await on.lock(on.db, 'update');
    expect(on.fake.rowLocked(schema.tasks, TASK)).toBe(false);
    await on.db.transaction(async (tx) => {
      await on.lock(tx, 'share');
      await on.lock(tx, 'key share');
      expect(on.fake.rowLocked(schema.tasks, TASK)).toBe(false);
    });
  });
});
