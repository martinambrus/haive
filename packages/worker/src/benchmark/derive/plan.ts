import { schema } from '@haive/database';
import { loadPlanSkeletons, planNodePath, type PlanNodeSkeleton } from '@haive/shared/plan';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import { planBuildStep } from '../../step-engine/steps/plan/01-plan-build.js';
import {
  readPlanBuildRepositoryName,
  readPlanBuildTask,
  readPlanInputsRow,
} from '../../step-engine/steps/plan/_plan-reads.js';
import { assertBenchmarkUnit } from '../capabilities.js';
import type { LoadedAuthoring } from '../authored-inputs.js';
import type { FrozenReadSet } from '../manifest-inputs.js';
import { createSeedReader } from '../seed-reader.js';
import { detectContext, type UnitDerivation } from './types.js';

/** The authored seed has no repository name; the expansion prompt names the repository with this. */
export const PLAN_REPOSITORY_NAME = 'benchmark-repository';

const json = (value: unknown) =>
  JSON.parse(canonicalJson(JSON.parse(JSON.stringify(value)))) as never;

function seedNodes(a: LoadedAuthoring) {
  const at = new Date(a.clock);
  const byLogical = new Map(a.plan.map((n) => [n.logicalId, n]));
  const paths = new Map<string, string>();
  const pathOf = (logicalId: string): string => {
    const known = paths.get(logicalId);
    if (known) return known;
    const n = byLogical.get(logicalId)!;
    const path = planNodePath(
      n.parentLogicalId && pathOf(n.parentLogicalId),
      a.logicalIds[logicalId]!,
    );
    paths.set(logicalId, path);
    return path;
  };
  return a.plan
    .map((n): PlanNodeSkeleton => ({
      id: a.logicalIds[n.logicalId]!,
      parentId: n.parentLogicalId && a.logicalIds[n.parentLogicalId]!,
      path: pathOf(n.logicalId),
      ordinal: n.ordinal,
      title: n.title,
      kind: n.kind === 'task' ? 'component' : n.kind,
      status: 'todo',
      taskable: n.taskable,
      version: 1,
      createdBy: 'user',
      sourceTaskId: null,
      lastReviewedAt: null,
      createdAt: at,
      updatedAt: at,
    }))
    .sort((x, y) => x.ordinal - y.ordinal || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
}

export const derivePlan: UnitDerivation = async (input) => {
  const { authored, seeds } = input;
  const { task, repository } = seeds;
  const target = authored.plan.find((n) => n.target)!;
  const reader = await createSeedReader(seeds);
  const rows = seedNodes(authored);
  let skeleton: PlanNodeSkeleton[] = [];
  await reader.register('plan-task', { table: schema.tasks, rows: [task] }, () =>
    readPlanBuildTask(reader.db, task.id),
  );
  await reader.register(
    'plan-repository',
    { table: schema.repositories, rows: [{ name: PLAN_REPOSITORY_NAME }] },
    () => readPlanBuildRepositoryName(reader.db, repository.id),
  );
  await reader.register('plan-skeleton', { table: schema.planNodes, rows }, async () => {
    skeleton = await loadPlanSkeletons(reader.db, repository.id);
  });
  await reader.register('plan-inputs-row', { table: schema.taskSteps, rows: [] }, () =>
    readPlanInputsRow(reader.db, task.id),
  );
  const detected = await planBuildStep.detect!(
    detectContext(seeds, input.repositoryAnchor, reader.db),
  );
  reader.assertComplete(['plan-task', 'plan-repository', 'plan-skeleton', 'plan-inputs-row']);
  const detect = json(
    Object.fromEntries(
      Object.entries(detected)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, k === 'kbFiles' ? [...(v as string[])].sort() : v]),
    ),
  ) as Record<string, unknown>;
  const targetId = authored.logicalIds[target.logicalId]!;
  const identity = {
    shape: 'mining',
    agentId: `plan-expand-${targetId}-p1`,
    seat: 'expand',
  } as const;
  assertBenchmarkUnit({ stepId: '01-plan-build', ...identity }, detect);
  const nodes = json(skeleton) as FrozenReadSet['plan']['nodes'];
  return {
    identity,
    detect,
    form: { ...authored.units[input.unitId].form },
    upstream: json({
      task: {
        description: task.description,
        metadata: task.metadata,
        repositoryId: task.repositoryId,
      },
      repository: { name: PLAN_REPOSITORY_NAME },
      planSkeleton: nodes,
      planInputs: null,
    }),
    plan: { nodes, targetId, expectedVersion: skeleton.find((n) => n.id === targetId)!.version },
    hostPathBindings: [],
    preparationReads: [],
  };
};
