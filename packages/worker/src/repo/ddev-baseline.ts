import { schema, type Database } from '@haive/database';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import type { DdevBaseline, DdevEnvApply } from '../step-engine/steps/workflow/01c-ddev-env.js';

type RunningBaseline = DdevBaseline & { effectiveDatabase?: string };

/** A captured scalar as YAML reads it: one pair of quotes, or a trailing " # comment", removed. */
export function yamlScalar(raw: string): string {
  const text = raw.replace(/[ \t]#.*$/, '').trim();
  return /^(["'])(.*)\1$/.exec(text)?.[2] ?? text;
}

// The form predates the live probe; restore advice uses the recorded source instead.
export function baselineDatabase(baseline: DdevBaseline | null): string | null {
  if (!baseline?.dbVersion) return null;
  const type = baseline.dbType ? yamlScalar(baseline.dbType) : 'mariadb';
  const series = /^(\d+\.\d+)(?:\.\d+)?$/.exec(yamlScalar(baseline.dbVersion))?.[1];
  return series && (type === 'mysql' || type === 'mariadb') ? `${type}:${series}` : null;
}

const APPLIED_BASELINE_ROUNDS = 100;

/**
 * The `.ddev/` state a PREVIOUS reconcile applied, or null when none has run yet.
 *
 * Deliberately not loadPreviousStepOutput: that returns the HIGHEST-round row, which during
 * this step's own run is this row with a null output — so the prior round's answer would
 * never be seen and the stamp would do nothing. Filtering on a written output also makes a
 * retry correct for free, since resetRowsForRerun nulls the column. A no-op round has no stamp: skip it.
 */
export async function loadAppliedBaseline(
  db: Database,
  taskId: string,
): Promise<RunningBaseline | null> {
  const rows = await db
    .select({ output: schema.taskSteps.output })
    .from(schema.taskSteps)
    .where(
      and(
        eq(schema.taskSteps.taskId, taskId),
        eq(schema.taskSteps.stepId, '07c-ddev-reconcile'),
        isNotNull(schema.taskSteps.output),
      ),
    )
    .orderBy(desc(schema.taskSteps.round))
    .limit(APPLIED_BASELINE_ROUNDS);
  for (const row of rows) {
    const stamp = (row.output as { appliedBaseline?: RunningBaseline } | null)?.appliedBaseline;
    if (stamp == null) continue;
    // A malformed stamp must not expose an older series as the one that ran.
    if (typeof stamp !== 'object' || Array.isArray(stamp))
      throw new TypeError('Invalid applied DDEV baseline');
    return stamp;
  }
  return null;
}

/** A retry clears the current 01c output. An older round cannot establish what ran. */
async function loadBootBaseline(db: Database, taskId: string): Promise<DdevEnvApply | null> {
  const [row] = await db
    .select({ output: schema.taskSteps.output })
    .from(schema.taskSteps)
    .where(and(eq(schema.taskSteps.taskId, taskId), eq(schema.taskSteps.stepId, '01c-ddev-env')))
    .orderBy(desc(schema.taskSteps.round))
    .limit(1);
  return (row?.output as DdevEnvApply | null) ?? null;
}

/** Only rows without an effective series need the authored baseline fallback. */
export async function loadRunningDatabase(db: Database, taskId: string): Promise<string | null> {
  const applied = await loadAppliedBaseline(db, taskId);
  const boot = applied ? null : await loadBootBaseline(db, taskId);
  const running = applied ?? boot;
  if (running && 'effectiveDatabase' in running) {
    const value = running.effectiveDatabase;
    return typeof value === 'string' && /^(?:(?:mysql|mariadb):\d+\.\d+|postgres:\d+)$/.test(value)
      ? value
      : null;
  }
  return baselineDatabase(applied ?? boot?.baseline ?? null);
}
