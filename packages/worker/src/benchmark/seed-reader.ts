import { getTableColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { schema, type Database } from '@haive/database';
import { canonicalJson } from '@haive/module-benchmarks/pack-codec';
import {
  readTriageTask,
  readImplementationTask,
  readImplementationRepository,
} from '../step-engine/steps/workflow/_task-reads.js';
import { loadRoleTaskPin } from '../step-engine/role-task-pin.js';
import {
  invocationRepoSubpath,
  invocationUsesWorktreeGitBoundary,
} from '../repo/worktree-git-boundary.js';
import { sqlProjection, projectedColumn } from './sql-projection.js';
import { frozenReadSetSchema, type FrozenReadSet } from './manifest-inputs.js';
import { CAPTURE_UNIT_IDS, type CaptureUnitId, type LoadedAuthoring } from './authored-inputs.js';

type TaskSeed = Pick<
  typeof schema.tasks.$inferSelect,
  | 'id'
  | 'title'
  | 'description'
  | 'metadata'
  | 'repositoryId'
  | 'derivedRunPlan'
  | 'executionPath'
  | 'broadAudit'
  | 'dataEdgePlan'
  | 'runListSnapshot'
  | 'type'
  | 'executionContract'
>;
type RepositorySeed = Pick<
  typeof schema.repositories.$inferSelect,
  'id' | 'checksInImplementation'
>;
export interface UnitSeeds {
  unitId: CaptureUnitId;
  identity: FrozenReadSet['task'];
  task: TaskSeed;
  repository: RepositorySeed;
  mount: { repoSubpath: string; worktreeGitBoundary: boolean };
}
/** This explicit legacy/null-pin cohort uses the production role reader's historical binding.
 * No current task-type catalog, run-list or fabricated derived binding is consulted. */
export function deriveUnitSeeds(a: LoadedAuthoring, id: CaptureUnitId): UnitSeeds {
  const task = a.tasks[a.units[id].task];
  const taskId = a.logicalIds[`task:${id}`]!;
  const repositoryId = a.logicalIds.repository!;
  const userId = a.logicalIds.user!;
  const target = {
    storagePath: null,
    localPath: null,
    userId,
    repositoryId,
    worktreeBranch: id.startsWith('implement-') || id === 'peer-review-c' ? `bench-${id}` : null,
  };
  return {
    unitId: id,
    identity: { taskId, taskStepId: a.logicalIds[`step:${id}`]!, userId, round: 0 },
    task: {
      id: taskId,
      title: task.title,
      description: task.description,
      metadata: { category: task.category, fromPlanChat: false },
      repositoryId,
      dataEdgePlan: null,
      derivedRunPlan: null,
      executionPath: null,
      runListSnapshot: null,
      executionContract: null,
      type: id === 'plan-expand-c' ? 'plan_build' : 'workflow',
      broadAudit: false,
    },
    repository: { id: repositoryId, checksInImplementation: false },
    mount: {
      repoSubpath: invocationRepoSubpath(target)!,
      worktreeGitBoundary: invocationUsesWorktreeGitBoundary(target),
    },
  };
}
type Read = FrozenReadSet['database'][number];
type ReadName = 'triage-task' | 'task-repository' | 'implementation-checks' | 'role-task-pin';
const signature = (sql: string, params: unknown[], method: string) =>
  canonicalJson([sql, params, method]);

/** Convert named typed seed columns into pg-proxy wire order. Only direct production columns
 * are supported; a new expression, join or missing seed column must get a reviewed handler. */
function wireRow(
  query: string,
  row: object,
  table: typeof schema.tasks | typeof schema.repositories,
): unknown[] {
  const byName = new Map(
    Object.entries(getTableColumns(table)).map(([key, column]) => [column.name, key]),
  );
  return sqlProjection(query).map((expression) => {
    const column = projectedColumn(expression);
    const key = column && byName.get(column);
    if (!key || !Object.hasOwn(row, key)) throw new Error('Unsupported or missing seed projection');
    return (row as Record<string, unknown>)[key];
  });
}

/** A finite exact-query reader compiled from real production helpers. Author input cannot
 * register queries, wire arrays or fallback responses. Unknown queries/writes poison the reader,
 * including errors swallowed by optional production logic. Callers use a new reader per phase. */
export async function createSeedReader(seed: UnitSeeds) {
  frozenReadSetSchema.shape.task.parse(seed.identity);
  seed = structuredClone(seed);
  if (
    !CAPTURE_UNIT_IDS.includes(seed.unitId) ||
    seed.repository.checksInImplementation !== false ||
    seed.task.dataEdgePlan !== null ||
    seed.task.derivedRunPlan !== null ||
    seed.task.executionPath !== null ||
    seed.task.runListSnapshot !== null ||
    seed.task.executionContract !== null ||
    seed.task.type !== (seed.unitId === 'plan-expand-c' ? 'plan_build' : 'workflow') ||
    seed.task.id !== seed.identity.taskId ||
    seed.task.repositoryId !== seed.repository.id ||
    seed.identity.round !== 0
  )
    throw new Error('Unsupported seed cohort or identity');
  const allowed = new Map<string, { name: ReadName; read: Read }>();
  const used = new Map<string, Read>();
  const names = new Set<ReadName>();
  let poisoned = false;
  let compiling: {
    name: ReadName;
    row: object;
    table: typeof schema.tasks | typeof schema.repositories;
    calls: number;
  } | null = null;
  const db = drizzle(
    async (sql, params, method) => {
      try {
        if (!/^select\b/i.test(sql.trim())) throw new Error('Seed reader refuses writes');
        const key = signature(sql, params, method);
        if (compiling) {
          if (++compiling.calls !== 1 || method !== 'all')
            throw new Error('Unsupported production query branch');
          const rows = [wireRow(sql, compiling.row, compiling.table)];
          // All data is JSON wire data. No Date, undefined, SQL expressions or executable values.
          const read = JSON.parse(canonicalJson({ sql, params, method, rows })) as Read;
          if (allowed.has(key)) throw new Error('Duplicate production seed query');
          allowed.set(key, { name: compiling.name, read });
          return { rows: structuredClone(read.rows) };
        }
        const found = allowed.get(key);
        if (!found) throw new Error('Unknown production seed query');
        used.set(key, found.read);
        names.add(found.name);
        return { rows: structuredClone(found.read.rows) };
      } catch (error) {
        poisoned = true;
        throw error;
      }
    },
    { schema },
  ) as unknown as Database;
  Object.defineProperty(db, 'transaction', {
    value: async () => {
      poisoned = true;
      throw new Error('Seed reader refuses transactions');
    },
  });
  const register = async (
    name: ReadName,
    row: object,
    table: typeof schema.tasks | typeof schema.repositories,
    query: () => PromiseLike<unknown>,
  ) => {
    compiling = { name, row, table, calls: 0 };
    try {
      await query();
      if (compiling.calls !== 1) throw new Error('Missing production seed query');
    } finally {
      compiling = null;
    }
  };
  await register('triage-task', seed.task, schema.tasks, () =>
    readTriageTask(db, seed.identity.taskId),
  );
  await register('task-repository', seed.task, schema.tasks, () =>
    readImplementationTask(db, seed.identity.taskId),
  );
  await register('implementation-checks', seed.repository, schema.repositories, () =>
    readImplementationRepository(db, seed.repository.id),
  );
  await register('role-task-pin', seed.task, schema.tasks, () =>
    loadRoleTaskPin(db, seed.identity.taskId),
  );
  const assertHealthy = () => {
    if (poisoned) throw new Error('Capture seed reader poisoned by a refused read/write');
  };
  return {
    db,
    reads(): Read[] {
      assertHealthy();
      return structuredClone([...used.values()]);
    },
    assertComplete(expected?: readonly ReadName[]) {
      assertHealthy();
      if (!expected) return;
      if (expected.some((name) => !names.has(name)))
        throw new Error('Missing required production projections');
      if ([...names].some((name) => !expected.includes(name)))
        throw new Error('Extra production projections');
    },
  };
}
