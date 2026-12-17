import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { schema, type Database } from '@haive/database';
import { loadPlanSkeletons } from '@haive/shared/plan';
import { deriveUnitSeeds, createSeedReader } from '../src/benchmark/seed-reader.js';
import { decodeAuthoring } from '../src/benchmark/authored-inputs.js';
import { derivePlan, PLAN_REPOSITORY_NAME } from '../src/benchmark/derive/plan.js';
import { detectContext, type DerivationInput } from '../src/benchmark/derive/types.js';
import {
  buildPlanExpansionOffer,
  planBuildStep,
  type PlanBuildDetect,
} from '../src/step-engine/steps/plan/01-plan-build.js';
import {
  readPlanBuildRepositoryName,
  readPlanBuildTask,
} from '../src/step-engine/steps/plan/_plan-reads.js';
import { authoredPacket } from './support/benchmark-authoring.js';

vi.mock('@haive/shared/fs-safe', async (importOriginal) => {
  const real = await importOriginal<typeof import('@haive/shared/fs-safe')>();
  return {
    ...real,
    readdirNoFollow: async (...args: Parameters<typeof real.readdirNoFollow>) =>
      (await real.readdirNoFollow(...args))?.reverse() ?? null,
  };
});

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function input(): DerivationInput {
  const p = authoredPacket();
  p.authoring.plan.splice(1, 0, {
    logicalId: 'neighbor',
    parentLogicalId: 'root',
    title: 'Broad neighbor',
    body: '',
    kind: 'component',
    taskable: false,
    ordinal: 1,
    target: false,
  });
  const authored = decodeAuthoring(p.authoring, p);
  const anchor = mkdtempSync(join(tmpdir(), 'derive-plan-'));
  dirs.push(anchor);
  for (const f of [...authored.units['plan-expand-c'].overlay].reverse()) {
    mkdirSync(dirname(join(anchor, f.path)), { recursive: true });
    writeFileSync(join(anchor, f.path), f.content);
  }
  return {
    authored,
    unitId: 'plan-expand-c',
    seeds: deriveUnitSeeds(authored, 'plan-expand-c'),
    repositoryAnchor: anchor,
    tree: { files: [], directories: [], hash: '0'.repeat(64) },
    commit: 'a'.repeat(40),
  };
}

describe('plan derivation', () => {
  it('runs the real detect and freezes a hand-checked detect, upstream and plan', async () => {
    const i = input();
    const d = await derivePlan(i);
    const ids = i.authored.logicalIds;
    expect(d.detect).toEqual({
      mode: 'from_repo',
      repositoryId: i.seeds.repository.id,
      existingNodeCount: 3,
      hasRoot: true,
      kbFiles: ['index.md', 'planning.md'],
      brief: 'Requested behavior C.',
      repoName: PLAN_REPOSITORY_NAME,
      inputIndexPath: null,
      visualOnlyInputs: [],
      hasPdfInputs: false,
    });
    expect(d.form).toEqual({});
    expect(d.plan.targetId).toBe(ids.target);
    expect(d.plan.expectedVersion).toBe(1);
    expect(d.plan.nodes.map((n) => [n.id, n.parentId, n.path, n.version, n.createdAt])).toEqual(
      [ids.root, ids.target, ids.neighbor].map((id, k) => [
        id,
        k === 0 ? null : ids.root,
        k === 0 ? `/${id}/` : `/${ids.root}/${id}/`,
        1,
        new Date(i.authored.clock).toISOString(),
      ]),
    );
    expect(Object.keys(d.plan.nodes[0]!).sort()).toEqual(
      'createdAt createdBy id kind lastReviewedAt ordinal parentId path sourceTaskId status taskable title updatedAt version'.split(
        ' ',
      ),
    );
    expect(d.upstream).toEqual({
      task: {
        description: i.seeds.task.description,
        metadata: i.seeds.task.metadata,
        repositoryId: i.seeds.repository.id,
      },
      repository: { name: PLAN_REPOSITORY_NAME },
      planSkeleton: d.plan.nodes,
      planInputs: null,
    });
    expect(d.hostPathBindings).toEqual([]);
    expect(d.preparationReads).toEqual([]);
  });
  it('returns every skeleton row in production order (ordinal, created_at, id)', async () => {
    const i = input();
    const d = await derivePlan(i);
    const ids = i.authored.logicalIds;
    const first = [ids.root, ids.target].sort();
    expect(d.plan.nodes.map((n) => n.id)).toEqual([...first, ids.neighbor]);
  });
  it('the derived inputs are accepted by the real expansion offer and the target version binds', async () => {
    const i = input();
    const d = await derivePlan(i);
    const nodes = d.plan.nodes as never[];
    const node = d.plan.nodes.find((n) => n.id === d.plan.targetId)! as never;
    const offer = buildPlanExpansionOffer(
      d.detect as unknown as PlanBuildDetect,
      d.form,
      nodes,
      node,
      1,
    );
    expect(offer.agentId).toBe(`plan-expand-${d.plan.targetId}-p1`);
    expect((node as { version: number }).version).toBe(d.plan.expectedVersion);
    expect((node as { version: number }).version).not.toBe(d.plan.expectedVersion! + 1);
  });
  it('sorts kbFiles when the filesystem returns them reversed', async () => {
    const d = await derivePlan(input());
    expect(d.detect.kbFiles).toEqual([...(d.detect.kbFiles as string[])].sort());
  });
  it('is byte-identical across two runs on two fresh checkouts', async () => {
    const a = await derivePlan(input());
    const b = await derivePlan(input());
    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });
  it('poisons when a read detect issues was never registered', async () => {
    const i = input();
    const reader = await createSeedReader(i.seeds);
    const { task, repository } = i.seeds;
    await reader.register('plan-task', { table: schema.tasks, rows: [task] }, () =>
      readPlanBuildTask(reader.db, task.id),
    );
    await reader.register(
      'plan-repository',
      { table: schema.repositories, rows: [{ name: 'x' }] },
      () => readPlanBuildRepositoryName(reader.db, repository.id),
    );
    await reader.register('plan-skeleton', { table: schema.planNodes, rows: [] }, () =>
      loadPlanSkeletons(reader.db, repository.id),
    );
    await planBuildStep.detect!(detectContext(i.seeds, i.repositoryAnchor, reader.db));
    expect(() => reader.assertComplete()).toThrow('poisoned');
  });
  it('refuses a derivation whose production code swallowed an unknown query', async () => {
    const real = planBuildStep.detect!.bind(planBuildStep);
    const spy = vi.spyOn(planBuildStep, 'detect').mockImplementation(async (ctx) => {
      const out = await real(ctx);
      await ctx.db
        .select()
        .from(schema.tasks)
        .catch(() => undefined);
      return out;
    });
    try {
      await expect(derivePlan(input())).rejects.toThrow('poisoned');
    } finally {
      spy.mockRestore();
    }
  });
  it('refuses a derivation that registered a read detect never issued', async () => {
    const { detect } = await derivePlan(input());
    const spy = vi.spyOn(planBuildStep, 'detect').mockResolvedValue(detect as never);
    try {
      await expect(derivePlan(input())).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
  it('issues byte-identical SQL after the helper extraction', async () => {
    const seen: unknown[] = [];
    let n = 0;
    const db = drizzle(
      async (sql, params, method) => {
        seen.push([sql, params, method]);
        return { rows: ++n === 1 ? [['22222222-2222-4222-8222-222222222222', 'd', {}]] : [] };
      },
      { schema },
    ) as unknown as Database;
    const i = input();
    const t = '11111111-1111-4111-8111-111111111111';
    const r = '22222222-2222-4222-8222-222222222222';
    await planBuildStep.detect!({
      ...detectContext(i.seeds, i.repositoryAnchor, db),
      taskId: t,
    });
    expect(seen).toEqual([
      [
        'select "repository_id", "description", "metadata" from "tasks" where "tasks"."id" = $1 limit $2',
        [t, 1],
        'all',
      ],
      ['select "name" from "repositories" where "repositories"."id" = $1 limit $2', [r, 1], 'all'],
      [
        'select "id", "parent_id", "path", "ordinal", "title", "kind", "status", "taskable", "version", "created_by", "source_task_id", "last_reviewed_at", "created_at", "updated_at" from "plan_nodes" where "plan_nodes"."repository_id" = $1 order by "plan_nodes"."ordinal" asc, "plan_nodes"."created_at" asc, "plan_nodes"."id" asc',
        [r],
        'all',
      ],
      [
        'select "id", "output" from "task_steps" where ("task_steps"."task_id" = $1 and "task_steps"."step_id" = $2) limit $3',
        [t, '00-plan-inputs', 1],
        'all',
      ],
    ]);
  });
});
