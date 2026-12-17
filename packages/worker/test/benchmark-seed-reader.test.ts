import { describe, expect, it, vi } from 'vitest';
import { eq, getTableColumns, sql } from 'drizzle-orm';
import { schema } from '@haive/database';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { logger } from '@haive/shared';
import { createSeedReader, deriveUnitSeeds } from '../src/benchmark/seed-reader.js';
import { decodeAuthoring, CAPTURE_UNIT_IDS } from '../src/benchmark/authored-inputs.js';
import { frozenDatabase } from '../src/benchmark/manifest-inputs.js';
import { triageStep } from '../src/step-engine/steps/workflow/00-triage.js';
import {
  readImplementationTask,
  readTriageTask,
} from '../src/step-engine/steps/workflow/_task-reads.js';
import { implementationChecks } from '../src/step-engine/steps/workflow/_impl-checks.js';
import { loadRoleTaskPin } from '../src/step-engine/role-task-pin.js';
import { loadPreviousStepOutput } from '../src/step-engine/steps/onboarding/_helpers.js';
import { loadPlanSkeletons } from '@haive/shared/plan';
import { authoredPacket } from './support/benchmark-authoring.js';
import type { StepContext } from '../src/step-engine/step-definition.js';

function seeds(unit: (typeof CAPTURE_UNIT_IDS)[number] = 'implement-a') {
  const p = authoredPacket();
  return deriveUnitSeeds(decodeAuthoring(p.authoring, p), unit);
}
async function context(seed = seeds()) {
  const reader = await createSeedReader(seed);
  const ctx = {
    ...seed.identity,
    db: reader.db,
    repoPath: '/scratch',
    workspacePath: '/scratch',
    sandboxWorkdir: '/haive/workdir',
    signal: new AbortController().signal,
    throwIfCancelled() {},
    emitProgress: vi.fn(),
    logger,
  } as unknown as StepContext;
  return { reader, ctx, seed };
}
describe('production-query typed seed recorder', () => {
  it('derives triage with the real detector and records detection separately from preparation', async () => {
    const { reader, ctx, seed } = await context(seeds('triage-a'));
    expect(await triageStep.detect!(ctx)).toMatchObject({
      title: seed.task.title,
      description: seed.task.description,
      fromPlanChat: false,
      pinnedPath: null,
    });
    const detectLog = reader.reads();
    expect(detectLog).toHaveLength(1);
    reader.assertComplete(['triage-task']);
    expect((await createSeedReader(seed)).reads()).toEqual([]);
    const replay = frozenDatabase(detectLog);
    expect(await readTriageTask(replay.db, seed.identity.taskId)).toMatchObject({
      title: seed.task.title,
    });
    replay.assertComplete();
  });
  it('records exact by-name wire projections through real production helpers', async () => {
    const { reader, ctx, seed } = await context();
    expect(await implementationChecks(ctx, false)).toEqual({
      included: false,
      slots: 0,
      lines: [],
    });
    reader.assertComplete(['task-repository', 'implementation-checks']);
    const reads = reader.reads();
    expect(reads.map((r) => r.rows)).toEqual([[[seed.repository.id]], [[false]]]);
    const replay = frozenDatabase(reads);
    expect(await implementationChecks({ ...ctx, db: replay.db }, false)).toEqual({
      included: false,
      slots: 0,
      lines: [],
    });
    replay.assertComplete();
    expect(await loadRoleTaskPin(reader.db, seed.identity.taskId)).toMatchObject({
      dataEdgePlan: null,
      derivedRunPlan: null,
      type: 'workflow',
    });
  });
  it('refuses unknown SELECT, wrong identity, writes and transactions, even after errors are caught', async () => {
    const attempts = [
      async (r: Awaited<ReturnType<typeof createSeedReader>>) => r.db.select().from(schema.tasks),
      async (r: Awaited<ReturnType<typeof createSeedReader>>) =>
        readTriageTask(r.db, 'ffffffff-ffff-4fff-8fff-ffffffffffff'),
      async (r: Awaited<ReturnType<typeof createSeedReader>>) =>
        r.db
          .update(schema.tasks)
          .set({ title: 'write' })
          .where(eq(schema.tasks.id, seeds().identity.taskId)),
      async (r: Awaited<ReturnType<typeof createSeedReader>>) =>
        r.db.transaction(async () => undefined),
    ];
    for (const attempt of attempts) {
      const reader = await createSeedReader(seeds());
      await attempt(reader).catch(() => undefined);
      expect(() => reader.assertComplete()).toThrow('poisoned');
      expect(() => reader.reads()).toThrow('poisoned');
    }
  });
  it('poisons a caught read failure in a production best-effort helper', async () => {
    const seed = seeds();
    const { reader, ctx } = await context(seed);
    ctx.taskId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    expect(await implementationChecks(ctx, false)).toMatchObject({ included: false });
    expect(() => reader.assertComplete()).toThrow('poisoned');
  });
  it('rejects missing required and extra expected projections, and refuses unused replay reads', async () => {
    const { reader, ctx } = await context();
    expect(() => reader.assertComplete(['task-repository'])).toThrow('Missing');
    await implementationChecks(ctx, false);
    expect(() => reader.assertComplete(['task-repository'])).toThrow('Extra');
    const frozen = frozenDatabase(reader.reads());
    expect(() => frozen.assertComplete()).toThrow('Unused');
  });
  it('derives both boundary values from the production mount predicate per unit (carry 53)', () => {
    for (const id of CAPTURE_UNIT_IDS) {
      const seed = seeds(id);
      expect(seed.mount.worktreeGitBoundary).toBe(
        id.startsWith('implement-') || id === 'peer-review-c',
      );
      expect(seed.mount.repoSubpath).toContain(`${seed.identity.userId}/${seed.repository.id}`);
      expect(seed.mount.repoSubpath.includes('.haive/worktrees/')).toBe(
        seed.mount.worktreeGitBoundary,
      );
    }
  });
  it('rejects unsupported pins/checks-on rather than using a generic SQL emulator', async () => {
    await expect(
      createSeedReader({
        ...seeds(),
        repository: { ...seeds().repository, checksInImplementation: true },
      } as never),
    ).rejects.toThrow('Unsupported');
    await expect(
      createSeedReader({ ...seeds(), task: { ...seeds().task, dataEdgePlan: {} } } as never),
    ).rejects.toThrow('Unsupported');
  });
});

const ORIGINAL_READS_GOLDEN = [
  {
    method: 'all',
    params: ['93d5c155-0cca-552e-a22e-452f225c611d', 1],
    rows: [
      [
        'Task A',
        'Requested behavior A.',
        { category: null, fromPlanChat: false },
        'b79ebe62-9a5b-5175-8b49-9837af254655',
        null,
        null,
        false,
      ],
    ],
    sql: 'select "title", "description", "metadata", "repository_id", "derived_run_plan", "execution_path", "broad_audit" from "tasks" "tasks" where "tasks"."id" = $1 limit $2',
  },
  {
    method: 'all',
    params: ['93d5c155-0cca-552e-a22e-452f225c611d', 1],
    rows: [['b79ebe62-9a5b-5175-8b49-9837af254655']],
    sql: 'select "repository_id" from "tasks" "tasks" where "tasks"."id" = $1 limit $2',
  },
  {
    method: 'all',
    params: ['b79ebe62-9a5b-5175-8b49-9837af254655', 1],
    rows: [[false]],
    sql: 'select "checks_in_implementation" from "repositories" "repositories" where "repositories"."id" = $1 limit $2',
  },
  {
    method: 'all',
    params: ['93d5c155-0cca-552e-a22e-452f225c611d', 1],
    rows: [[null, null, null, null, 'workflow', null]],
    sql: 'select "data_edge_plan", "derived_run_plan", "execution_path", "run_list_snapshot", "type", "execution_contract" from "tasks" "tasks" where "tasks"."id" = $1 limit $2',
  },
];
const OTHER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const planRow = (n: number, at: Date) => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  parentId: null,
  path: `p${n}`,
  ordinal: n,
  title: `Node ${n}`,
  kind: 'component',
  status: 'todo',
  taskable: false,
  version: 1,
  createdBy: 'user',
  sourceTaskId: null,
  lastReviewedAt: n === 1 ? at : null,
  createdAt: at,
  updatedAt: at,
});
describe('seed reader: registered production reads', () => {
  it('keeps the four original registrations byte-identical to the pre-generalization reads', async () => {
    const { reader, ctx, seed } = await context();
    await triageStep.detect!(ctx);
    await implementationChecks(ctx, false);
    await loadRoleTaskPin(reader.db, seed.identity.taskId);
    expect(canonicalJson(reader.reads())).toBe(canonicalJson(ORIGINAL_READS_GOLDEN));
  });
  it('answers an absent row and a full-row read with declared consumed columns', async () => {
    const taskId = seeds().identity.taskId;
    const absent = await createSeedReader(seeds());
    await absent.register('prev-absent', { table: schema.taskSteps, rows: [] }, () =>
      loadPreviousStepOutput(absent.db, taskId, '00-triage'),
    );
    expect(await loadPreviousStepOutput(absent.db, taskId, '00-triage')).toBeNull();
    absent.assertComplete(['prev-absent']);
    expect(absent.reads()[0]!.rows).toEqual([]);

    const present = await createSeedReader(seeds());
    const row = {
      id: OTHER_ID,
      stepId: '00-triage',
      status: 'done',
      round: 0,
      detectOutput: { a: 1 },
      output: { b: 2 },
      iterations: [],
      createdAt: new Date('2026-01-02T03:04:05.678Z'),
    };
    await present.register(
      'prev-present',
      {
        table: schema.taskSteps,
        rows: [row],
        consumed: ['id', 'stepId', 'status', 'round', 'detectOutput', 'output', 'iterations'],
      },
      () => loadPreviousStepOutput(present.db, taskId, '00-triage'),
    );
    expect(await loadPreviousStepOutput(present.db, taskId, '00-triage')).toEqual({
      id: OTHER_ID,
      stepId: '00-triage',
      status: 'done',
      round: 0,
      detect: { a: 1 },
      output: { b: 2 },
      iterations: [],
    });
    const wire = present.reads()[0]!.rows[0]!;
    expect(wire).toHaveLength(Object.keys(getTableColumns(schema.taskSteps)).length);
    expect(wire.filter((v) => v !== null)).toHaveLength(8);
    expect(wire).toContain('2026-01-02T03:04:05.678');
    present.assertComplete(['prev-present']);
  });
  it('returns several rows with Date columns through the real plan reader', async () => {
    const at = new Date('2026-03-04T05:06:07.890Z');
    const reader = await createSeedReader(seeds());
    const rows = [planRow(1, at), planRow(2, at)];
    await reader.register('plan-skeletons', { table: schema.planNodes, rows }, () =>
      loadPlanSkeletons(reader.db, OTHER_ID),
    );
    const got = await loadPlanSkeletons(reader.db, OTHER_ID);
    expect(got).toEqual(rows);
    expect(got[0]!.createdAt).toEqual(at);
    reader.assertComplete(['plan-skeletons']);
  });
  it('refuses an expression projection only when there is a row to map', async () => {
    const query = (reader: Awaited<ReturnType<typeof createSeedReader>>) => () =>
      reader.db.select({ n: sql<number>`count(*)` }).from(schema.tasks);
    const empty = await createSeedReader(seeds());
    await empty.register('count-empty', { table: schema.tasks, rows: [] }, query(empty));
    const full = await createSeedReader(seeds());
    await expect(
      full.register('count-full', { table: schema.tasks, rows: [{ id: 'x' }] }, query(full)),
    ).rejects.toThrow('Unsupported');
  });
  it('refuses a row missing a consumed key and a missing column without consumed', async () => {
    const taskId = seeds().identity.taskId;
    const a = await createSeedReader(seeds());
    await expect(
      a.register(
        'x',
        { table: schema.taskSteps, rows: [{ id: OTHER_ID }], consumed: ['id', 'output'] },
        () => loadPreviousStepOutput(a.db, taskId, '00-triage'),
      ),
    ).rejects.toThrow();
    const c = await createSeedReader(seeds());
    await expect(
      c.register(
        'x',
        {
          table: schema.tasks,
          rows: [{ repositoryId: OTHER_ID }],
          consumed: ['repositoryId', 'title'],
        },
        () => readImplementationTask(c.db, seeds().identity.taskId),
      ),
    ).rejects.toThrow('consumed');
    const b = await createSeedReader(seeds());
    await expect(
      b.register('x', { table: schema.taskSteps, rows: [{ id: OTHER_ID }] }, () =>
        loadPreviousStepOutput(b.db, taskId, '00-triage'),
      ),
    ).rejects.toThrow('missing');
  });
  it('refuses a duplicate name and a duplicate query, and still poisons on an unknown query', async () => {
    const reader = await createSeedReader(seeds());
    const taskId = seeds().identity.taskId;
    const run = () => loadPreviousStepOutput(reader.db, taskId, '00-triage');
    await reader.register('one', { table: schema.taskSteps, rows: [] }, run);
    await expect(
      reader.register('one', { table: schema.taskSteps, rows: [] }, () =>
        loadPreviousStepOutput(reader.db, taskId, '01-other'),
      ),
    ).rejects.toThrow('Duplicate');
    await expect(
      reader.register('two', { table: schema.taskSteps, rows: [] }, run),
    ).rejects.toThrow('Duplicate');
    const fresh = await createSeedReader(seeds());
    await fresh.register('one', { table: schema.taskSteps, rows: [] }, () =>
      loadPreviousStepOutput(fresh.db, taskId, '00-triage'),
    );
    await loadPreviousStepOutput(fresh.db, taskId, '99-unregistered').catch(() => undefined);
    expect(() => fresh.assertComplete()).toThrow('poisoned');
  });
  it('registeredReads returns exactly the named reads in signature order and refuses unknown names', async () => {
    const { reader } = await context();
    const taskId = seeds().identity.taskId;
    await reader.register('prev', { table: schema.taskSteps, rows: [] }, () =>
      loadPreviousStepOutput(reader.db, taskId, '00-triage'),
    );
    const got = reader.registeredReads(['triage-task', 'prev']);
    expect(got).toHaveLength(2);
    const keys = got.map((r) => canonicalJson([r.sql, r.params, r.method]));
    expect(keys).toEqual([...keys].sort());
    expect(reader.registeredReads(['prev'])[0]!.rows).toEqual([]);
    expect(() => reader.registeredReads(['nope'])).toThrow('Unknown');
    const reads = reader.registeredReads(['triage-task', 'prev']);
    expect(frozenDatabase(reads).assertComplete).toBeTypeOf('function');
  });
  it('refuses at registration a read whose projection cannot be replayed', async () => {
    const reader = await createSeedReader(seeds());
    await expect(
      reader.register('wild', { table: schema.tasks, rows: [] }, () =>
        reader.db.select({ all: sql`*` }).from(schema.tasks),
      ),
    ).rejects.toThrow('projection');
    const host = await createSeedReader(seeds());
    await expect(
      host.register('host', { table: schema.repositories, rows: [] }, () =>
        host.db
          .select({ p: sql`lower(${schema.repositories.localPath})` })
          .from(schema.repositories),
      ),
    ).rejects.toThrow('workspace');
  });
});
