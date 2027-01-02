import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDatabase, schema, type Database } from '@haive/database';
import { configService } from '@haive/shared';
import type { StepContext } from '@haive/shared/step';
import { guidanceInjectedId, type GuidanceDispatch } from '../src/step-engine/guidance-events.js';
import {
  type PendingGuidance,
  augmentDagCoderPromptWithLearnedGuidance,
  augmentPromptWithLearnedGuidance,
} from '../src/step-engine/guidance-context.js';
import { promptDefectFingerprint } from '../src/step-engine/steps/workflow/_prompt-defect.js';
import { promptGuidanceStep } from '../src/step-engine/steps/workflow/11e-prompt-guidance.js';

const url = process.env.GUIDANCE_HELD_RECORD_TEST_URL;
if (url && !new URL(url).pathname.startsWith('/guidance_held_record_test'))
  throw new Error('Use a dedicated guidance_held_record_test database for guidance record tests');

const TARGET = '07-phase-2-implement';
const REPORTER = '07b-phase-4-validate';
const HOUR = 3_600_000;
const OLD = new Date('2020-01-01T00:00:00.000Z');
// Synthetic, letters only: the fingerprint strips digits, so numbered texts would collide.
const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'];
const textOf = (word: string) => `Synthetic lesson about ${word}`;
const PROMPT = 'Implement the change described in the spec.';
const OUTCOME_RE = {
  re_raised: /re-raised after it was in this task['’]s prompt/,
  observed: /seen again, but it was not in this task['’]s prompt before the report/,
};

// Keep production deadlines for concurrency (a waiter's advisory-lock wait counts toward both);
// the controls lower one each to exercise fail-open.
const injectionLimits = vi.hoisted(() => ({ lockTimeoutMs: 2_000, statementTimeoutMs: 5_000 }));
vi.mock('../src/step-engine/guidance-events.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/step-engine/guidance-events.js')>();
  return {
    ...actual,
    recordGuidanceInjection: (
      db: Database,
      args: Parameters<typeof actual.recordGuidanceInjection>[1],
    ) => actual.recordGuidanceInjection(db, args, injectionLimits),
    recordGuidanceInjectionMiss: (
      db: Database,
      args: Parameters<typeof actual.recordGuidanceInjectionMiss>[1],
    ) => actual.recordGuidanceInjectionMiss(db, args, injectionLimits),
  };
});

it('keeps the original injection id without a CLI', () => {
  const dispatch = { taskStepId: 'row', round: 1, rerunGeneration: 2 };
  expect(guidanceInjectedId('task', dispatch, ['alpha'], null)).toBe(
    '2a3525dd-6b37-85fe-af02-585557964790',
  );
});

describe.skipIf(!url)('learned guidance held record, on Postgres', () => {
  const EMAIL_INDEX = 'guidance-held-record-test-user';
  let db: Database;
  let blockerDb: Database;
  let userId: string;
  let taskId: string;
  let codexId: string;
  let claudeId: string;

  beforeAll(async () => {
    db = createDatabase(url as string);
    blockerDb = createDatabase(url as string);
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, EMAIL_INDEX));
    const [user] = await db
      .insert(schema.users)
      .values({
        emailEncrypted: 'guidance-held-record-test@test.local',
        emailBlindIndex: EMAIL_INDEX,
        passwordHash: 'not-real',
        role: 'user',
        status: 'active',
        tokenVersion: 0,
      })
      .returning();
    userId = user!.id;
    const provider = async (name: 'codex' | 'claude-code') =>
      (
        await db
          .insert(schema.cliProviders)
          .values({ userId, name, label: `held-record ${name}` })
          .returning()
      )[0]!.id;
    codexId = await provider('codex');
    claudeId = await provider('claude-code');
  });

  beforeEach(async () => {
    injectionLimits.lockTimeoutMs = 2_000;
    injectionLimits.statementTimeoutMs = 5_000;
    vi.spyOn(configService, 'getBoolean').mockResolvedValue(true);
    await db.delete(schema.stepGuidance);
    await db.delete(schema.tasks).where(eq(schema.tasks.userId, userId));
    taskId = await newTask();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await db.delete(schema.stepGuidance);
    await db.delete(schema.tasks).where(eq(schema.tasks.userId, userId));
    await db.delete(schema.cliProviders).where(eq(schema.cliProviders.userId, userId));
    await db.delete(schema.users).where(eq(schema.users.emailBlindIndex, EMAIL_INDEX));
    await db.$client.end({ timeout: 5 });
    await blockerDb.$client.end({ timeout: 5 });
  });

  async function newTask(): Promise<string> {
    const [task] = await db
      .insert(schema.tasks)
      .values({ userId, type: 'workflow', title: 'guidance held record' })
      .returning();
    return task!.id;
  }

  let rowCount = 0;
  async function stepRow(task: string, stepId: string, round = 0): Promise<string> {
    const [row] = await db
      .insert(schema.taskSteps)
      .values({
        taskId: task,
        stepId,
        stepIndex: 100 + round + rowCount++,
        runSeq: 0,
        round,
        title: stepId,
        status: 'done',
      })
      .returning();
    return row!.id;
  }

  /** One active global item per word, ranked by `occurrences` (first word highest). */
  async function seedItems(
    words: string[],
    extra: Record<string, unknown> = {},
    text: (word: string) => string = textOf,
  ) {
    const ids: string[] = [];
    for (const [i, word] of words.entries()) {
      const [row] = await db
        .insert(schema.stepGuidance)
        .values({
          stepId: TARGET,
          scope: 'global',
          repositoryId: null,
          facets: {},
          cause: 'prompt_ambiguity',
          guidance: text(word),
          status: 'active',
          fingerprint: promptDefectFingerprint(TARGET, 'prompt_ambiguity', text(word)),
          occurrences: 20 - i,
          updatedAt: OLD,
          ...extra,
        })
        .returning();
      ids.push(row!.id);
    }
    return ids;
  }

  let reportRound = 0;
  /** A reporting invocation naming these words as PROMPT-DEFECT lines, created at `at`. */
  async function seedReport(words: string[], at: Date, task = taskId) {
    const stepId = await stepRow(task, REPORTER, ++reportRound);
    const raw = [
      'Verdict follows.',
      '## prompt-defect',
      ...words.map((w) => `- DEFECT: prompt_ambiguity | ${textOf(w)} | a.ts:1`),
    ].join('\n');
    await db.insert(schema.cliInvocations).values({
      taskId: task,
      taskStepId: stepId,
      mode: 'cli',
      prompt: 'synthetic',
      rawOutput: raw,
      createdAt: at,
    });
  }

  const inject = async (dispatch?: GuidanceDispatch, task = taskId, db_: Database = db) => {
    const guidance: PendingGuidance | undefined = dispatch && { ...dispatch };
    const prompt = await augmentPromptWithLearnedGuidance(db_, task, TARGET, PROMPT, guidance);
    await guidance?.record?.(null);
    return prompt;
  };

  const events = (type: string, task = taskId) =>
    db
      .select()
      .from(schema.taskEvents)
      .where(and(eq(schema.taskEvents.taskId, task), eq(schema.taskEvents.eventType, type)));
  const items = () => db.select().from(schema.stepGuidance);
  const byId = async (id: string) =>
    (await db.select().from(schema.stepGuidance).where(eq(schema.stepGuidance.id, id)))[0]!;

  let reviewRound = 1000;
  const quiet = () => ({ info() {}, warn() {}, error() {}, debug() {} });
  async function reviewStep(task = taskId, round = 0, rerunGeneration = 0) {
    const taskStepId = await stepRow(task, '11e-prompt-guidance', ++reviewRound);
    return {
      db,
      taskId: task,
      taskStepId,
      userId,
      round,
      rerunGeneration,
      logger: quiet(),
    } as unknown as StepContext;
  }
  const applyArgs = (detected: unknown, formValues: Record<string, unknown> = {}) =>
    ({ detected, formValues }) as never;
  async function runApply(ctx: StepContext, formValues: Record<string, unknown> = {}) {
    const detected = await promptGuidanceStep.detect(ctx);
    return promptGuidanceStep.apply(ctx, applyArgs(detected, formValues));
  }
  async function dispatchRow(round = 0, rerunGeneration = 0, task = taskId) {
    return { taskStepId: await stepRow(task, TARGET, round), round, rerunGeneration };
  }

  it('round trips the nullable attribution and preserves it on reapproval and recurrence', async () => {
    const motivation = { findingId: randomUUID() };
    const [original] = await seedItems(['alpha'], { motivation, status: 'archived' });
    const [legacy] = await seedItems(['bravo']);
    expect((await byId(legacy!)).motivation).toBeNull();
    await seedReport(['alpha'], new Date());
    const ctx = await reviewStep();
    expect((await runApply(ctx, { global: ['d-1'] })).kept).toBe(1);
    expect((await byId(original!)).motivation).toEqual(motivation);
    expect((await runApply(ctx)).observedNotInjected).toBe(1);
    expect(await byId(original!)).toMatchObject({ motivation, occurrences: 22 });
  });

  describe('injection', () => {
    it.each(['row', 'advisory'] as const)(
      'returns the unchanged augmented prompt while the %s lock is held, then records on replay',
      async (kind) => {
        // The guard fires before statement_timeout, so only lock_timeout can make this pass.
        injectionLimits.lockTimeoutMs = 100;
        injectionLimits.statementTimeoutMs = 2_000;
        const ids = await seedItems(['alpha', 'bravo']);
        const dispatch = await dispatchRow();
        const plain = await inject();
        const before = await items();
        const holder = await blockerDb.$client.reserve();
        let pending: Promise<string> | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await holder`begin`;
          if (kind === 'row') {
            // Hold the last row so the earlier counter update must roll back too.
            await holder`select id from step_guidance where id = ${[...ids].sort().at(-1)!}::uuid for update`;
          } else {
            await holder`select pg_advisory_xact_lock(hashtextextended(${`guidance.injected:${taskId}`}, 0))`;
          }
          pending = inject(dispatch);
          const deadline = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error('injection still waiting on held lock')),
              1000,
            );
          });
          expect(await Promise.race([pending, deadline])).toBe(plain);
          expect(plain).toContain(textOf('alpha'));
          expect(await events('guidance.injected')).toHaveLength(0);
          expect(await items()).toEqual(before);
        } finally {
          clearTimeout(timer);
          try {
            await holder`rollback`;
          } finally {
            holder.release();
            await pending;
          }
        }
        expect(await inject(dispatch)).toBe(plain);
        await inject(dispatch);
        expect(await events('guidance.injected')).toHaveLength(1);
        for (const id of ids) expect((await byId(id)).injectedTasks).toBe(1);
      },
    );

    it('rolls back a slow statement without changing the prompt, then records on replay', async () => {
      const [id] = await seedItems(['alpha']);
      const dispatch = await dispatchRow();
      const plain = await inject();
      const before = await byId(id!);
      injectionLimits.statementTimeoutMs = 300;
      await db.execute(sql`drop trigger if exists guidance_injection_slow on step_guidance`);
      await db.execute(sql`drop function if exists guidance_injection_slow()`);
      await db.execute(sql`
        create function guidance_injection_slow() returns trigger language plpgsql as $$
        begin perform pg_sleep(1); return new; end $$`);
      await db.execute(sql`
        create trigger guidance_injection_slow before update on step_guidance
        for each row execute function guidance_injection_slow()`);
      try {
        expect(await inject(dispatch)).toBe(plain);
        expect(await events('guidance.injected')).toHaveLength(0);
        expect(await byId(id!)).toEqual(before);
      } finally {
        await db.execute(sql`drop trigger guidance_injection_slow on step_guidance`);
        await db.execute(sql`drop function guidance_injection_slow()`);
      }
      expect(await inject(dispatch)).toBe(plain);
      await inject(dispatch);
      expect(await events('guidance.injected')).toHaveLength(1);
      expect((await byId(id!)).injectedTasks).toBe(1);
    });

    it('a: writes one event with the exact payload and bumps each shown item once', async () => {
      const ids = await seedItems(['alpha', 'bravo']);
      const dispatch = await dispatchRow();
      const plain = await inject();
      const recorded = await inject(dispatch);
      expect(recorded).toBe(plain);
      expect(recorded).toContain(textOf('alpha'));

      const rows = await events('guidance.injected');
      expect(rows).toHaveLength(1);
      expect(rows[0]!.taskStepId).toBe(dispatch.taskStepId);
      expect(rows[0]!.payload).toEqual({
        version: 1,
        stepId: TARGET,
        shown: ids,
        omitted: [],
        attempt: { round: 0, generation: 0, invocationId: null },
      });
      expect(JSON.stringify(rows[0]!.payload)).not.toContain('Synthetic');
      for (const id of ids) {
        const row = await byId(id);
        expect(row.injectedTasks).toBe(1);
        expect(row.updatedAt).toEqual(OLD);
      }
      expect((await byId(ids[0]!)).occurrences).toBe(20);
      expect((await byId(ids[1]!)).occurrences).toBe(19);
    });

    it('b: replaying a dispatch, alone or concurrently, records one event and one bump', async () => {
      const [id] = await seedItems(['alpha']);
      const dispatch = await dispatchRow();
      await inject(dispatch);
      await inject(dispatch);
      expect(await events('guidance.injected')).toHaveLength(1);
      expect((await byId(id!)).injectedTasks).toBe(1);

      const other = await newTask();
      const otherDispatch = await dispatchRow(0, 0, other);
      await Promise.all([inject(otherDispatch, other), inject(otherDispatch, other)]);
      expect(await events('guidance.injected', other)).toHaveLength(1);
      expect((await byId(id!)).injectedTasks).toBe(2);
    });

    it('c: a later dispatch of the same task adds an event but no bump; another task bumps again', async () => {
      const [id] = await seedItems(['alpha']);
      await inject(await dispatchRow(0));
      await inject(await dispatchRow(1));
      expect(await events('guidance.injected')).toHaveLength(2);
      expect((await byId(id!)).injectedTasks).toBe(1);

      const other = await newTask();
      await inject(await dispatchRow(0, 0, other), other);
      expect((await byId(id!)).injectedTasks).toBe(2);
    });

    it('c: two different dispatches of one task at once bump exactly once', async () => {
      const [id] = await seedItems(['alpha']);
      const first = await dispatchRow(0);
      const second = await dispatchRow(1);
      await Promise.all([inject(first), inject(second)]);
      expect(await events('guidance.injected')).toHaveLength(2);
      expect((await byId(id!)).injectedTasks).toBe(1);
    });

    it('m1: a later pass of one dispatch records an item the first pass did not show', async () => {
      const [alpha] = await seedItems(['alpha']);
      const dispatch = await dispatchRow();
      await inject(dispatch);
      const [bravo] = await seedItems(['bravo'], { occurrences: 19 });
      await inject(dispatch);
      const rows = await events('guidance.injected');
      expect(rows).toHaveLength(2);
      const named = rows.flatMap((r) => (r.payload as { shown: string[] }).shown);
      expect(named).toContain(bravo);
      expect((await byId(alpha!)).injectedTasks).toBe(1);
      expect((await byId(bravo!)).injectedTasks).toBe(1);
    });

    it('m3: a pass repeating a shown set inserts nothing, and the set order does not matter', async () => {
      const [alpha] = await seedItems(['alpha']);
      const dispatch = await dispatchRow();
      await inject(dispatch);
      const [bravo] = await seedItems(['bravo'], { occurrences: 19 });
      await inject(dispatch);
      await inject(dispatch);
      expect(await events('guidance.injected')).toHaveLength(2);
      expect((await byId(alpha!)).injectedTasks).toBe(1);
      expect((await byId(bravo!)).injectedTasks).toBe(1);

      const id = (shown: string[]) => guidanceInjectedId(taskId, dispatch, shown);
      expect(id([alpha!, bravo!])).toBe(id([bravo!, alpha!, bravo!]));
      expect(id([alpha!])).not.toBe(id([alpha!, bravo!]));
    });

    it('d: six eligible items show five, name the sixth as omitted, and bump only the five', async () => {
      const ids = await seedItems(WORDS);
      await inject(await dispatchRow());
      const [event] = await events('guidance.injected');
      expect(event!.payload).toMatchObject({ shown: ids.slice(0, 5), omitted: [ids[5]] });
      for (const id of ids.slice(0, 5)) expect((await byId(id)).injectedTasks).toBe(1);
      expect((await byId(ids[5]!)).injectedTasks).toBe(0);
    });

    it('d2: items the character cap drops are named as omitted as well', async () => {
      // About 415 characters a line, so the fourth line is the first past the 1500 cap.
      const long = (word: string) => `${textOf(word)} ${'padding '.repeat(48)}`;
      const ids = await seedItems(WORDS.slice(0, 5), {}, long);
      await inject(await dispatchRow());
      const [event] = await events('guidance.injected');
      expect(event!.payload).toMatchObject({ shown: ids.slice(0, 3), omitted: ids.slice(3) });
      for (const id of ids.slice(0, 3)) expect((await byId(id)).injectedTasks).toBe(1);
      for (const id of ids.slice(3)) expect((await byId(id)).injectedTasks).toBe(0);
    });

    it('n: an injection that shows nothing writes nothing', async () => {
      const dispatch = await dispatchRow();
      expect(await inject(dispatch)).toBe(PROMPT);
      expect(await events('guidance.injected')).toHaveLength(0);
    });

    it('rolls back injection events and all counters when a later counter update fails', async () => {
      const ids = await seedItems(['alpha', 'bravo']);
      const dispatch = await dispatchRow();
      const plain = await inject();
      const last = [...ids].sort().at(-1)!;
      await db.execute(sql`
        create function guidance_injection_failure() returns trigger language plpgsql as $$
        begin
          if new.id = TG_ARGV[0]::uuid then raise exception 'synthetic counter failure'; end if;
          return new;
        end $$`);
      await db.execute(sql`
        create trigger guidance_injection_failure before update on step_guidance
        for each row execute function guidance_injection_failure(${sql.raw("'" + last + "'")})`);
      try {
        expect(await inject(dispatch)).toBe(plain);
        expect(await events('guidance.injected')).toHaveLength(0);
        for (const id of ids) expect((await byId(id)).injectedTasks).toBe(0);
      } finally {
        await db.execute(sql`drop trigger guidance_injection_failure on step_guidance`);
        await db.execute(sql`drop function guidance_injection_failure()`);
      }
      await inject(dispatch);
      expect(await events('guidance.injected')).toHaveLength(1);
      for (const id of ids) expect((await byId(id)).injectedTasks).toBe(1);
    });

    async function withFailingCounter<T>(run: () => Promise<T>, last: string): Promise<T> {
      await db.execute(sql`
        create function guidance_injection_failure() returns trigger language plpgsql as $$
        begin
          if new.id = TG_ARGV[0]::uuid then raise exception 'synthetic counter failure'; end if;
          return new;
        end $$`);
      await db.execute(sql`
        create trigger guidance_injection_failure before update on step_guidance
        for each row execute function guidance_injection_failure(${sql.raw("'" + last + "'")})`);
      try {
        return await run();
      } finally {
        await db.execute(sql`drop trigger guidance_injection_failure on step_guidance`);
        await db.execute(sql`drop function guidance_injection_failure()`);
      }
    }

    it('n1: a failed recording leaves a durable miss, and 11e does not promote on it', async () => {
      const ids = await seedItems(['alpha', 'bravo']);
      const dispatch = await dispatchRow();
      const plain = await inject();
      const before = await Promise.all(ids.map((id) => byId(id)));
      const last = [...ids].sort().at(-1)!;
      await withFailingCounter(async () => {
        expect(await inject(dispatch)).toBe(plain);
      }, last);
      expect(await events('guidance.injected')).toHaveLength(0);
      const missed = await events('guidance.injection_missed');
      expect(missed).toHaveLength(1);
      expect(missed[0]!.taskStepId).toBe(dispatch.taskStepId);
      expect(missed[0]!.payload).toEqual({
        version: 1,
        stepId: TARGET,
        shown: [...ids].sort(),
        attempt: { round: 0, generation: 0, invocationId: null },
      });
      for (const [i, id] of ids.entries()) expect(await byId(id)).toEqual(before[i]);

      await seedReport(['alpha'], new Date(Date.now() + HOUR));
      const out = await runApply(await reviewStep());
      expect(out).toMatchObject({
        recurred: 1,
        injectionUnrecorded: 1,
        reRaisedAfterInjection: 0,
        observedNotInjected: 0,
      });
      const row = await byId(ids[0]!);
      expect(row.occurrences).toBe(20);
      expect(row.updatedAt).toEqual(OLD);
      expect(row.reRaisedAfterInjection).toBe(0);
      const recurred = await events('guidance.recurred');
      expect(recurred).toHaveLength(1);
      expect(recurred[0]!.payload).toMatchObject({ outcome: 'injection_unrecorded', cli: null });
    });

    it('n2: the miss is written although the advisory lock is still held', async () => {
      injectionLimits.lockTimeoutMs = 100;
      injectionLimits.statementTimeoutMs = 2_000;
      await seedItems(['alpha']);
      const dispatch = await dispatchRow();
      const plain = await inject();
      const holder = await blockerDb.$client.reserve();
      try {
        await holder`begin`;
        await holder`select pg_advisory_xact_lock(hashtextextended(${`guidance.injected:${taskId}`}, 0))`;
        expect(await inject(dispatch)).toBe(plain);
        expect(await events('guidance.injected')).toHaveLength(0);
        expect(await events('guidance.injection_missed')).toHaveLength(1);
      } finally {
        try {
          await holder`rollback`;
        } finally {
          holder.release();
        }
      }
    });

    it('n3: a miss never outranks a recorded injection of the same dispatch', async () => {
      const ids = await seedItems(['alpha']);
      const dispatch = await dispatchRow();
      const plain = await inject();
      await withFailingCounter(async () => {
        expect(await inject(dispatch)).toBe(plain);
      }, ids[0]!);
      expect(await events('guidance.injection_missed')).toHaveLength(1);
      await inject(dispatch);
      expect(await events('guidance.injected')).toHaveLength(1);
      await seedReport(['alpha'], new Date(Date.now() + HOUR));
      const out = await runApply(await reviewStep());
      expect(out).toMatchObject({ reRaisedAfterInjection: 1, injectionUnrecorded: 0 });
      expect((await events('guidance.recurred'))[0]!.payload).toMatchObject({
        outcome: 're_raised_after_injection',
      });
    });

    it('f: a fan-out agent and a DAG coder record under their own step rows and classify like a singleton', async () => {
      const [id] = await seedItems(['alpha']);
      const miningRow = await stepRow(taskId, '03-fan-out-step');
      const dagRow = await stepRow(taskId, '06c-dag-execute');
      const plain = await inject();
      expect(await inject({ taskStepId: miningRow, round: 0, rerunGeneration: 0 })).toBe(plain);
      await db.insert(schema.cliInvocations).values({
        taskId,
        taskStepId: miningRow,
        cliProviderId: claudeId,
        mode: 'agent_mining',
        prompt: 'agent',
      });
      const dag: PendingGuidance = { taskStepId: dagRow, round: 0, rerunGeneration: 0 };
      expect(await augmentDagCoderPromptWithLearnedGuidance(db, taskId, PROMPT, dag)).toBe(plain);
      await dag.record?.('codex');
      await db.insert(schema.cliInvocations).values({
        taskId,
        taskStepId: dagRow,
        cliProviderId: codexId,
        mode: 'dag_parallel',
        prompt: 'coder',
      });

      const rows = await events('guidance.injected');
      expect(rows.map((row) => row.taskStepId).sort()).toEqual([dagRow, miningRow].sort());
      // The DAG wrapper keys on the fix target, not on its own step's id.
      expect(rows.map((row) => (row.payload as { stepId: string }).stepId)).toEqual([
        TARGET,
        TARGET,
      ]);
      // Two dispatch kinds of one task are still one task.
      expect((await byId(id!)).injectedTasks).toBe(1);

      await seedReport(['alpha'], new Date(Date.now() + HOUR));
      const out = await runApply(await reviewStep());
      expect(out).toMatchObject({ reRaisedAfterInjection: 1, observedNotInjected: 0 });
      // The newest injection is the DAG coder's, so the CLI named is the coder's.
      expect((await events('guidance.recurred'))[0]!.payload).toMatchObject({
        outcome: 're_raised_after_injection',
        cli: 'codex',
      });
    });

    it('e: a recording that cannot run leaves the returned prompt untouched', async () => {
      await seedItems(['alpha']);
      const dispatch = await dispatchRow();
      const plain = await inject();
      const transaction = vi.fn(() => Promise.reject(new Error('synthetic transaction failure')));
      const broken = new Proxy(db, {
        get: (target, prop) =>
          prop === 'transaction' ? transaction : Reflect.get(target, prop, target),
      });
      const recorded = await inject(dispatch, taskId, broken);
      expect(transaction).toHaveBeenCalled();
      expect(recorded).toBe(plain);
      expect(recorded).toContain(textOf('alpha'));
      expect(await events('guidance.injected')).toHaveLength(0);
      // n4: the miss writer fails through the same proxy, is swallowed and writes nothing.
      expect(await events('guidance.injection_missed')).toHaveLength(0);
    });
  });

  describe('recurrence', () => {
    it('does not count guidance created by this task when 11e is retried', async () => {
      await seedReport(['alpha'], new Date());
      const ctx = await reviewStep();
      const first = await promptGuidanceStep.detect(ctx);
      await promptGuidanceStep.apply(ctx, applyArgs(first, { keep: [first.candidates[0]!.id] }));
      const [created] = await items();
      expect(created!.sourceTaskId).toBe(taskId);
      const retry = await reviewStep(taskId, 0, 1);
      expect.soft(await promptGuidanceStep.shouldRun(retry)).toBe(false);
      expect.soft((await promptGuidanceStep.detect(retry)).candidates).toEqual([]);
      // A parked active snapshot must be safe too, even if it bypasses fresh detection.
      const stale = {
        ...first,
        candidates: first.candidates.map((c) => ({ ...c, disposition: 'active' as const })),
      };
      await promptGuidanceStep.apply(retry, applyArgs(stale));
      expect(await events('guidance.recurred')).toHaveLength(0);
      expect(await byId(created!.id)).toEqual(created);
    });

    it('f: an item that was in the prompt and is reported again counts as re-raised only', async () => {
      const [id] = await seedItems(['alpha']);
      await inject(await dispatchRow());
      await seedReport(['alpha'], new Date(Date.now() + HOUR));
      const ctx = await reviewStep();

      const out = await runApply(ctx);
      expect(out).toMatchObject({ recurred: 1, reRaisedAfterInjection: 1, observedNotInjected: 0 });
      const row = await byId(id!);
      expect(row.reRaisedAfterInjection).toBe(1);
      expect(row.injectedTasks).toBe(1);
      expect(row.occurrences).toBe(20);
      expect(row.updatedAt).toEqual(OLD);
      const recurred = await events('guidance.recurred');
      expect(recurred).toHaveLength(1);
      expect(recurred[0]!.payload).toEqual({
        version: 1,
        stepId: TARGET,
        itemId: id,
        outcome: 're_raised_after_injection',
        cli: null,
        reportedBy: REPORTER,
        attempt: { round: 0, generation: 0 },
      });

      await runApply(ctx);
      const again = await reviewStep(taskId, 0, 1);
      await runApply(again);
      expect(await events('guidance.recurred')).toHaveLength(1);
      const after = await byId(id!);
      expect(after.reRaisedAfterInjection).toBe(1);
      expect(after.occurrences).toBe(20);
      expect(after.updatedAt).toEqual(OLD);
    });

    it('m2: an item first shown by a later pass of one dispatch counts as re-raised', async () => {
      await seedItems(['alpha']);
      const dispatch = await dispatchRow();
      await inject(dispatch);
      const [bravo] = await seedItems(['bravo'], { occurrences: 19 });
      await inject(dispatch);
      await seedReport(['bravo'], new Date(Date.now() + HOUR));

      const out = await runApply(await reviewStep());
      expect(out).toMatchObject({ reRaisedAfterInjection: 1, observedNotInjected: 0 });
      const row = await byId(bravo!);
      expect(row.reRaisedAfterInjection).toBe(1);
      expect(row.occurrences).toBe(19);
      expect(row.updatedAt).toEqual(OLD);
    });

    it('g: an item the cap left out of the prompt is only observed', async () => {
      const ids = await seedItems(WORDS);
      await inject(await dispatchRow());
      await seedReport(['foxtrot'], new Date(Date.now() + HOUR));

      const out = await runApply(await reviewStep());
      expect(out).toMatchObject({ recurred: 1, reRaisedAfterInjection: 0, observedNotInjected: 1 });
      const row = await byId(ids[5]!);
      expect(row.occurrences).toBe(15 + 1);
      expect(row.updatedAt.getTime()).toBeGreaterThan(OLD.getTime() + HOUR);
      expect(row.reRaisedAfterInjection).toBe(0);
      const [event] = await events('guidance.recurred');
      expect(event!.payload).toMatchObject({
        itemId: ids[5],
        outcome: 'observed_not_injected',
        cli: null,
      });
    });

    it.each([
      ['an injection that came after the report', true],
      ['an item that was never injected', false],
    ])('h: %s is only observed', async (_what, injectAfter) => {
      const [id] = await seedItems(['alpha']);
      await seedReport(['alpha'], new Date(Date.now() - HOUR));
      if (injectAfter) await inject(await dispatchRow());

      const out = await runApply(await reviewStep());
      expect(out).toMatchObject({ reRaisedAfterInjection: 0, observedNotInjected: 1 });
      const row = await byId(id!);
      expect(row.reRaisedAfterInjection).toBe(0);
      expect(row.occurrences).toBe(21);
      expect(row.updatedAt.getTime()).toBeGreaterThan(OLD.getTime() + HOUR);
      const [event] = await events('guidance.recurred');
      expect(event!.payload).toMatchObject({ outcome: 'observed_not_injected' });
    });

    it('h: the newest report decides, so a report before the injection and one after is re-raised', async () => {
      const [id] = await seedItems(['alpha']);
      await seedReport(['alpha'], new Date(Date.now() - HOUR));
      await inject(await dispatchRow());
      await seedReport(['alpha'], new Date(Date.now() + HOUR));

      const out = await runApply(await reviewStep());
      expect(out).toMatchObject({ reRaisedAfterInjection: 1, observedNotInjected: 0 });
      const row = await byId(id!);
      expect(row.reRaisedAfterInjection).toBe(1);
      expect(row.occurrences).toBe(20);
    });

    it('h: chooses the newest report even when timestamps differ only in microseconds', async () => {
      await seedItems(['alpha']);
      await inject(await dispatchRow());
      await db
        .update(schema.taskEvents)
        .set({ createdAt: sql`timestamp '2030-01-01 00:00:00.000500'` })
        .where(
          and(
            eq(schema.taskEvents.taskId, taskId),
            eq(schema.taskEvents.eventType, 'guidance.injected'),
          ),
        );
      const taskStepId = await stepRow(taskId, REPORTER);
      // The older report has the larger UUID, so a millisecond-only comparison chooses it.
      await db.insert(schema.cliInvocations).values([
        {
          id: 'ffffffff-ffff-4fff-afff-ffffffffffff',
          taskId,
          taskStepId,
          mode: 'cli',
          prompt: 'synthetic',
          endedAt: new Date('2030-01-01T00:00:01.000Z'),
          rawOutput: `## PROMPT-DEFECT\n- DEFECT: prompt_ambiguity | ${textOf('alpha')} | a.ts:1`,
          createdAt: sql`timestamp '2030-01-01 00:00:00.000400'`,
        },
        {
          id: '00000000-0000-4000-a000-000000000001',
          taskId,
          taskStepId,
          mode: 'cli',
          prompt: 'synthetic',
          endedAt: new Date('2030-01-01T00:00:01.000Z'),
          rawOutput: `## PROMPT-DEFECT\n- DEFECT: prompt_ambiguity | ${textOf('alpha')} | a.ts:1`,
          createdAt: sql`timestamp '2030-01-01 00:00:00.000600'`,
        },
      ]);
      expect(await runApply(await reviewStep())).toMatchObject({
        reRaisedAfterInjection: 1,
        observedNotInjected: 0,
      });
    });

    it('rolls back the recurrence event when its counter update fails, then retries safely', async () => {
      const [id] = await seedItems(['alpha']);
      await inject(await dispatchRow());
      await seedReport(['alpha'], new Date(Date.now() + HOUR));
      const ctx = await reviewStep();
      await db.execute(sql`
        create function guidance_counter_failure() returns trigger language plpgsql as $$
        begin raise exception 'synthetic counter failure'; end $$`);
      await db.execute(sql`
        create trigger guidance_counter_failure before update on step_guidance
        for each row execute function guidance_counter_failure()`);
      try {
        await expect(runApply(ctx)).rejects.toThrow();
        expect(await events('guidance.recurred')).toHaveLength(0);
        expect((await byId(id!)).reRaisedAfterInjection).toBe(0);
        expect((await byId(id!)).occurrences).toBe(20);
      } finally {
        await db.execute(sql`drop trigger guidance_counter_failure on step_guidance`);
        await db.execute(sql`drop function guidance_counter_failure()`);
      }
      expect(await runApply(ctx)).toMatchObject({ reRaisedAfterInjection: 1 });
      expect(await events('guidance.recurred')).toHaveLength(1);
      expect((await byId(id!)).reRaisedAfterInjection).toBe(1);
    });

    it('a retry counts the outcome already recorded, not one recomputed since', async () => {
      const [id] = await seedItems(['alpha']);
      await seedReport(['alpha'], new Date(Date.now() + HOUR));
      expect(await runApply(await reviewStep())).toMatchObject({
        recurred: 1,
        reRaisedAfterInjection: 0,
        observedNotInjected: 1,
      });
      // An injection recorded after the first apply would now classify the same report as re-raised.
      await inject(await dispatchRow());

      const retry = await runApply(await reviewStep(taskId, 0, 1));
      expect(retry).toMatchObject({
        recurred: 1,
        reRaisedAfterInjection: 0,
        observedNotInjected: 1,
      });
      const recurred = await events('guidance.recurred');
      expect(recurred).toHaveLength(1);
      expect(recurred[0]!.payload).toMatchObject({ outcome: 'observed_not_injected' });
      const row = await byId(id!);
      expect(row.reRaisedAfterInjection).toBe(0);
      expect(row.occurrences).toBe(21);
    });

    it.each([false, true])(
      'l: classifies visible rows independently, own repository row: %s',
      async (ownRepo) => {
        const [repository] = await db
          .insert(schema.repositories)
          .values({
            userId,
            name: `held-${randomUUID()}`,
            source: 'local_path',
            localPath: '/tmp',
            storagePath: '/tmp',
            status: 'ready',
          })
          .returning();
        const [task] = await db
          .insert(schema.tasks)
          .values({ userId, type: 'workflow', title: 'dual rows', repositoryId: repository!.id })
          .returning();
        const repoRow = (word: string, occurrences: number) =>
          db
            .insert(schema.stepGuidance)
            .values({
              stepId: TARGET,
              scope: 'repo',
              repositoryId: repository!.id,
              facets: {},
              cause: 'prompt_ambiguity',
              guidance: textOf(word),
              status: 'active',
              fingerprint: promptDefectFingerprint(TARGET, 'prompt_ambiguity', textOf(word)),
              occurrences,
              sourceTaskId: ownRepo ? task!.id : null,
              updatedAt: OLD,
            })
            .returning();
        // Five repository items fill the prompt, so the global twin of the first is left out.
        const [shared] = await repoRow('alpha', 50);
        for (const [i, word] of ['bravo', 'charlie', 'delta', 'echo'].entries())
          await repoRow(word, 40 - i);
        const [twin] = await seedItems(['alpha'], { occurrences: 5 });

        await inject(await dispatchRow(0, 0, task!.id), task!.id);
        await seedReport(['alpha'], new Date(Date.now() + HOUR), task!.id);

        const ctx = await reviewStep(task!.id);
        expect(await promptGuidanceStep.shouldRun(ctx)).toBe(true);
        const out = await runApply(ctx);
        expect(out).toMatchObject({
          recurred: 1,
          reRaisedAfterInjection: ownRepo ? 0 : 1,
          observedNotInjected: 1,
        });
        const held = await byId(shared!.id);
        expect(held.reRaisedAfterInjection).toBe(ownRepo ? 0 : 1);
        expect(held.occurrences).toBe(50);
        const left = await byId(twin!);
        expect(left.reRaisedAfterInjection).toBe(0);
        expect(left.occurrences).toBe(6);
        expect(await events('guidance.recurred', task!.id)).toHaveLength(ownRepo ? 1 : 2);
      },
    );

    it.each([
      { first: 'claude-code', second: 'codex', count: 2 },
      { first: 'codex', second: 'codex', count: 1 },
      { first: null, second: 'codex', count: 2 },
      { first: 'codex', second: null, count: 2 },
    ])(
      'same shown set on $first then $second counts once and names codex',
      async ({ first, second, count }) => {
        const [id] = await seedItems(['alpha']);
        const dispatch = await dispatchRow();
        for (const cli of [first, second]) {
          const pending: PendingGuidance = { ...dispatch };
          await augmentPromptWithLearnedGuidance(db, taskId, TARGET, PROMPT, pending);
          await pending.record?.(cli);
        }
        await seedReport(['alpha'], new Date(Date.now() + HOUR));
        const ctx = await reviewStep();
        await runApply(ctx);
        await runApply(ctx);

        expect(await events('guidance.recurred')).toMatchObject([
          { payload: { itemId: id, outcome: 're_raised_after_injection', cli: 'codex' } },
        ]);
        expect(await events('guidance.injected')).toHaveLength(count);
        expect(await byId(id!)).toMatchObject({
          injectedTasks: 1,
          reRaisedAfterInjection: 1,
          occurrences: 20,
          updatedAt: OLD,
        });
      },
    );

    it('names the guided DAG coder even when a reviewer is the first invocation', async () => {
      await seedItems(['alpha']);
      const taskStepId = await stepRow(taskId, '06c-dag-execute');
      const dag: PendingGuidance = { taskStepId, round: 0, rerunGeneration: 0 };
      const prompt = await augmentDagCoderPromptWithLearnedGuidance(db, taskId, PROMPT, dag);
      expect(prompt).toContain(textOf('alpha'));
      await dag.record?.('codex');
      const first = new Date(Date.now() + HOUR);
      await db.insert(schema.cliInvocations).values([
        {
          taskId,
          taskStepId,
          cliProviderId: claudeId,
          mode: 'dag_parallel',
          prompt: 'review',
          createdAt: first,
        },
        {
          taskId,
          taskStepId,
          cliProviderId: codexId,
          mode: 'dag_parallel',
          prompt,
          createdAt: new Date(first.getTime() + 1),
        },
      ]);
      await seedReport(['alpha'], new Date(Date.now() + 2 * HOUR));

      await runApply(await reviewStep());
      expect((await events('guidance.recurred'))[0]!.payload).toMatchObject({
        outcome: 're_raised_after_injection',
        cli: 'codex',
      });
      expect((await events('guidance.injected'))[0]!.payload).toMatchObject({ cli: 'codex' });
    });

    it('k: a legacy event without cli uses the first invocation from the event on', async () => {
      await seedItems(['alpha']);
      const dispatch = await dispatchRow();
      const invocation = (cliProviderId: string, at: Date) =>
        db.insert(schema.cliInvocations).values({
          taskId,
          taskStepId: dispatch.taskStepId,
          cliProviderId,
          mode: 'cli',
          prompt: 'synthetic',
          createdAt: at,
          endedAt: at,
        });
      await invocation(claudeId, new Date(Date.now() - HOUR));
      await inject(dispatch);
      expect((await events('guidance.injected'))[0]!.payload).not.toHaveProperty('cli');
      await invocation(codexId, new Date(Date.now() + HOUR / 2));
      await invocation(claudeId, new Date(Date.now() + (HOUR * 3) / 4));
      await seedReport(['alpha'], new Date(Date.now() + 2 * HOUR));

      await runApply(await reviewStep());
      const [event] = await events('guidance.recurred');
      expect(event!.payload).toMatchObject({ outcome: 're_raised_after_injection', cli: 'codex' });
    });

    it('k: is null when the injected step has no invocation from the event on', async () => {
      await seedItems(['alpha']);
      await inject(await dispatchRow());
      await seedReport(['alpha'], new Date(Date.now() + HOUR));

      await runApply(await reviewStep());
      const [event] = await events('guidance.recurred');
      expect(event!.payload).toMatchObject({ outcome: 're_raised_after_injection', cli: null });
    });
  });

  describe('11e step', () => {
    it('renders and submits a pre-deploy parked detect output without activeViews', async () => {
      const [id] = await seedItems(['alpha']);
      await seedReport(['alpha', 'bravo'], new Date());
      const ctx = await reviewStep();
      const { activeViews: _views, ...legacy } = await promptGuidanceStep.detect(ctx);
      const form = await promptGuidanceStep.form(ctx, legacy);
      expect(form.fields.map((f) => f.type)).toEqual(['multi-select', 'multi-select']);
      expect(form.description).toContain(textOf('alpha'));
      const fresh = legacy.candidates.find((c) => c.disposition === 'new')!;
      expect(form.fields[0]).toMatchObject({ options: [{ value: fresh.id }] });
      await expect(
        promptGuidanceStep.apply(ctx, applyArgs(legacy, { keep: [fresh.id] })),
      ).resolves.toMatchObject({ kept: 1, recurred: 1, observedNotInjected: 1 });
      expect((await byId(id!)).occurrences).toBe(21);
      expect(await items()).toHaveLength(2);
    });

    it('pre-existing: a reported stored item is an active candidate and an unstored one is new', async () => {
      await seedItems(['alpha']);
      await seedReport(['alpha', 'bravo'], new Date());
      const detected = await promptGuidanceStep.detect(await reviewStep());
      expect(detected.candidates.map((c) => c.disposition).sort()).toEqual(['active', 'new']);
    });

    it('i: active items alone still run, with an info-only form that applies without input', async () => {
      const [id] = await seedItems(['alpha']);
      await inject(await dispatchRow());
      await seedReport(['alpha'], new Date(Date.now() + HOUR));
      const ctx = await reviewStep();

      expect(await promptGuidanceStep.shouldRun!(ctx)).toBe(true);
      const detected = await promptGuidanceStep.detect(ctx);
      const form = await promptGuidanceStep.form!(ctx, detected);
      expect(form).toMatchObject({ fields: [], autoSubmit: true });
      expect(form.infoSections?.[0]?.body).toMatch(/applied in 1 task, re-raised in 1 of them/);
      await expect(promptGuidanceStep.apply(ctx, applyArgs(detected))).resolves.toMatchObject({
        recurred: 1,
      });
      expect((await byId(id!)).reRaisedAfterInjection).toBe(1);
    });

    it('i: a new candidate keeps the multi-select form and still lists the active item', async () => {
      await seedItems(['alpha']);
      await inject(await dispatchRow());
      await seedReport(['alpha', 'bravo'], new Date(Date.now() + HOUR));
      const ctx = await reviewStep();

      expect(await promptGuidanceStep.shouldRun!(ctx)).toBe(true);
      const form = await promptGuidanceStep.form!(ctx, await promptGuidanceStep.detect(ctx));
      expect(form.fields.map((f) => f.type)).toEqual(['multi-select', 'multi-select']);
      expect(form.autoSubmit).not.toBe(true);
      expect(JSON.stringify(form)).toMatch(/applied in 1 task, re-raised in 1 of them/);
    });

    it('i: display-only candidates alone do not run the step', async () => {
      const stepId = await stepRow(taskId, REPORTER);
      await db.insert(schema.cliInvocations).values({
        taskId,
        taskStepId: stepId,
        mode: 'cli',
        prompt: 'synthetic',
        rawOutput: `## PROMPT-DEFECT\n- DEFECT: task_description_defect | ${textOf('alpha')} | a.ts:1`,
        createdAt: new Date(),
      });
      expect(await promptGuidanceStep.shouldRun!(await reviewStep())).toBe(false);
    });

    it('j: projects the re-raise into the counts before apply and shows the same counts after', async () => {
      await seedItems(['alpha'], { injectedTasks: 2, reRaisedAfterInjection: 1 });
      await inject(await dispatchRow());
      await seedReport(['alpha'], new Date(Date.now() + HOUR));
      const ctx = await reviewStep();
      const counts = /applied in 3 tasks, re-raised in 2 of them/;

      const before = await promptGuidanceStep.detect(ctx);
      const formBefore = JSON.stringify(await promptGuidanceStep.form!(ctx, before));
      expect(formBefore).toMatch(counts);
      expect(formBefore).toMatch(OUTCOME_RE.re_raised);

      await promptGuidanceStep.apply(ctx, applyArgs(before));
      const after = await promptGuidanceStep.detect(ctx);
      const formAfter = JSON.stringify(await promptGuidanceStep.form!(ctx, after));
      expect(formAfter).toMatch(counts);
      expect(formAfter).toMatch(OUTCOME_RE.re_raised);
    });

    it('j: says "1 task" in the singular and words an unheld item as seen again', async () => {
      await seedItems(['alpha']);
      await inject(await dispatchRow());
      await seedReport(['alpha'], new Date(Date.now() + HOUR));
      const ctx = await reviewStep();
      const form = JSON.stringify(
        await promptGuidanceStep.form!(ctx, await promptGuidanceStep.detect(ctx)),
      );
      expect(form).toMatch(/applied in 1 task, re-raised in 1 of them/);
      expect(form).not.toMatch(/applied in 1 tasks/);

      const other = await newTask();
      await seedReport(['alpha'], new Date(Date.now() - HOUR), other);
      const otherCtx = await reviewStep(other);
      const otherForm = JSON.stringify(
        await promptGuidanceStep.form!(otherCtx, await promptGuidanceStep.detect(otherCtx)),
      );
      expect(otherForm).toMatch(OUTCOME_RE.observed);
    });
  });

  it('a new item starts with both counters at zero', async () => {
    await seedItems(['alpha']);
    const [row] = await items();
    expect(row!.injectedTasks).toBe(0);
    expect(row!.reRaisedAfterInjection).toBe(0);
  });
});
