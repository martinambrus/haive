import { getTableColumns, type AnyColumn } from 'drizzle-orm';
import type { AnyPgTable } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { schema, type Database } from '@haive/database';
import { ONBOARDING_TOOLING_SCHEMA_VERSION } from '@haive/shared';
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
import { CAPTURE_RAG_MODE, ragModeFromToolingMirror } from '../sandbox/rag-mode.js';
import { sqlProjection, projectedColumn, hostWorkspaceColumns } from './sql-projection.js';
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
  'id' | 'checksInImplementation' | 'onboardingTooling'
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
    repository: {
      id: repositoryId,
      checksInImplementation: false,
      onboardingTooling: {
        schemaVersion: ONBOARDING_TOOLING_SCHEMA_VERSION,
        tooling: { ragMode: CAPTURE_RAG_MODE },
      },
    },
    mount: {
      repoSubpath: invocationRepoSubpath(target)!,
      worktreeGitBoundary: invocationUsesWorktreeGitBoundary(target),
    },
  };
}
type Read = FrozenReadSet['database'][number];
const signature = (sql: string, params: unknown[], method: string) =>
  canonicalJson([sql, params, method]);

/** A Date becomes the text the driver returns: drizzle appends the zone to a timestamp
 * column without one, so only a zoned column keeps the trailing Z. */
function wireValue(value: unknown, column: AnyColumn): unknown {
  if (!(value instanceof Date)) return value;
  const iso = value.toISOString();
  return (column as { withTimezone?: boolean }).withTimezone === false ? iso.slice(0, -1) : iso;
}

/** Convert named typed seed columns into pg-proxy wire order. Only direct production columns
 * are supported; an expression, join or missing seed column refuses. A column outside
 * `consumed` may be absent from the row (wired null) once the registrar has declared which
 * columns the production consumers read. */
function wireRow(
  query: string,
  row: object,
  table: AnyPgTable,
  consumed?: readonly string[],
): unknown[] {
  const columns = getTableColumns(table);
  const byName = new Map(Object.entries(columns).map(([key, column]) => [column.name, key]));
  if (consumed?.some((key) => !Object.hasOwn(row, key)))
    throw new Error('Seed row is missing a consumed column');
  return sqlProjection(query).map((expression) => {
    const column = projectedColumn(expression);
    const key = column && byName.get(column);
    if (!key) throw new Error('Unsupported or missing seed projection');
    if (!Object.hasOwn(row, key)) {
      if (consumed && !consumed.includes(key)) return null;
      throw new Error('Unsupported or missing seed projection');
    }
    return wireValue((row as Record<string, unknown>)[key], columns[key]!);
  });
}

interface SeedAnswer {
  table: AnyPgTable;
  rows: readonly object[];
  consumed?: readonly string[];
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
  const seededRagMode = ragModeFromToolingMirror(seed.repository.onboardingTooling);
  if (seededRagMode !== 'internal' && seededRagMode !== 'none')
    throw new Error('Unsupported seeded repository ragMode');
  const allowed = new Map<string, { name: string; read: Read }>();
  const registered = new Map<string, string>();
  const used = new Map<string, Read>();
  const names = new Set<string>();
  let poisoned = false;
  let compiling: {
    name: string;
    answer: SeedAnswer;
    calls: number;
    error?: unknown;
  } | null = null;
  const db = drizzle(
    async (sql, params, method) => {
      try {
        if (!/^select\b/i.test(sql.trim())) throw new Error('Seed reader refuses writes');
        const key = signature(sql, params, method);
        if (compiling) {
          if (++compiling.calls !== 1 || method !== 'all')
            throw new Error('Unsupported production query branch');
          const { table, rows: seedRows, consumed } = compiling.answer;
          sqlProjection(sql);
          hostWorkspaceColumns(sql);
          const rows = seedRows.map((row) => wireRow(sql, row, table, consumed));
          // All data is JSON wire data. No Date, undefined, SQL expressions or executable values.
          const read = JSON.parse(canonicalJson({ sql, params, method, rows })) as Read;
          if (allowed.has(key)) throw new Error('Duplicate production seed query');
          allowed.set(key, { name: compiling.name, read });
          registered.set(compiling.name, key);
          return { rows: structuredClone(read.rows) };
        }
        const found = allowed.get(key);
        if (!found) throw new Error('Unknown production seed query');
        used.set(key, found.read);
        names.add(found.name);
        return { rows: structuredClone(found.read.rows) };
      } catch (error) {
        poisoned = true;
        if (compiling) compiling.error ??= error;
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
  const register = async (name: string, answer: SeedAnswer, query: () => PromiseLike<unknown>) => {
    if (registered.has(name) || compiling) throw new Error('Duplicate production seed read name');
    compiling = { name, answer, calls: 0 };
    const current = compiling;
    try {
      await query();
    } catch (error) {
      throw current.error ?? error;
    } finally {
      compiling = null;
    }
    if (current.error) throw current.error;
    if (current.calls !== 1) throw new Error('Missing production seed query');
  };
  await register('triage-task', { table: schema.tasks, rows: [seed.task] }, () =>
    readTriageTask(db, seed.identity.taskId),
  );
  await register('task-repository', { table: schema.tasks, rows: [seed.task] }, () =>
    readImplementationTask(db, seed.identity.taskId),
  );
  await register(
    'implementation-checks',
    { table: schema.repositories, rows: [seed.repository] },
    () => readImplementationRepository(db, seed.repository.id),
  );
  await register('role-task-pin', { table: schema.tasks, rows: [seed.task] }, () =>
    loadRoleTaskPin(db, seed.identity.taskId),
  );
  const assertHealthy = () => {
    if (poisoned) throw new Error('Capture seed reader poisoned by a refused read/write');
  };
  return {
    db,
    register,
    registeredReads(readNames: readonly string[]): Read[] {
      assertHealthy();
      const reads = readNames.map((name) => {
        const key = registered.get(name);
        if (!key) throw new Error('Unknown registered seed read');
        return { key, read: allowed.get(key)!.read };
      });
      return structuredClone(
        reads.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0)).map((r) => r.read),
      );
    },
    reads(): Read[] {
      assertHealthy();
      return structuredClone([...used.values()]);
    },
    assertComplete(expected?: readonly string[]) {
      assertHealthy();
      if (!expected) return;
      if (expected.some((name) => !names.has(name)))
        throw new Error('Missing required production projections');
      if ([...names].some((name) => !expected.includes(name)))
        throw new Error('Extra production projections');
    },
  };
}

export type SeedReader = Awaited<ReturnType<typeof createSeedReader>>;
