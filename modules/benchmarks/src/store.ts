import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { z } from 'zod';
import {
  artifactRefSchema,
  hashSchema,
  PG_INT4_MAX,
  idSchema,
  experimentInputSchema,
  createExperimentPolicySchema,
  EXPERIMENT_SLOT_LIMIT,
  gradeInputSchema,
  runResultSchema,
  type Page,
  type PageQuery,
  type Pack,
  type PackManifest,
  type Grade,
  type RunResult,
} from './contracts.js';
import { assertSafeData, canonicalJson, validatePack, sha256 } from './pack-codec.js';

import { BenchmarkStoreError, rethrowAdmissionError } from './store-errors.js';
import { readReportSnapshot, type ReportReadOptions } from './report-store.js';
export { BenchmarkStoreError, type BenchmarkStoreErrorCode } from './store-errors.js';
export { JudgeStore, type JudgeObservationRow, type AdmissionLedgerRow } from './judge-store.js';

export type PackRow = {
  packId: string;
  inputHash: string;
  keyHash: string;
  manifest: PackManifest;
  provenance: string;
  origin: 'local';
  artifactRef: string;
  createdAt: string;
};
export type ExperimentRow = {
  id: string;
  packId: string;
  inputHash: string;
  keyHash: string;
  cohort: Record<string, unknown>;
  cohortHash: string;
  policy: z.infer<typeof experimentInputSchema>['policy'];
  status: 'open' | 'completed' | 'cancelled';
  createdAt: string;
  endedAt: string | null;
};
export type RunRow = {
  id: string;
  experimentId: string;
  slotId: string;
  phase: string;
  runIndex: number;
  packId: string;
  inputHash: string;
  keyHash: string;
  cohortHash: string;
  snapshot: ExperimentRow['policy']['cells'][number]['snapshot'];
  dispatchedAt: string | null;
  outcome: RunResult['outcome'] | null;
  result: RunResult | null;
  createdAt: string;
  endedAt: string | null;
};
export type GradeRow = {
  runId: string;
  graderVersion: string;
  keyHash: string;
  replayIdentity: string;
  status: Grade['status'];
  score: number | null;
  breakdown: Grade;
  applyBuild: string | null;
  graderBuild: string;
  supersededGraderVersion: string | null;
  supersededKeyHash: string | null;
  supersededReplayIdentity: string | null;
  artifactRef: string | null;
  createdAt: string;
};
export type PackSummary = Omit<PackRow, 'manifest'>;
export type RunSummary = Omit<RunRow, 'snapshot' | 'result'>;
export type GradeSummary = Omit<GradeRow, 'breakdown'>;
const uuid = (id: string) => z.uuid().parse(id);
const json = (value: unknown, arrayEntries: Readonly<Record<string, number>> = {}) => {
  assertSafeData(value, arrayEntries);
  return canonicalJson(value, {}, arrayEntries);
};

// Cursors contain only the last unique key, bound to an endpoint/filter. No SQL or paths.
export function parsePageQuery(
  value: unknown,
  scope: string,
): PageQuery & { after: string[] | null } {
  const q = z
    .strictObject({
      limit: z.number().int().min(1).max(100),
      cursor: z.string().min(1).max(2048).optional(),
    })
    .parse(value);
  if (!q.cursor) return { ...q, after: null };
  const decoded = Buffer.from(q.cursor, 'base64url');
  if (decoded.toString('base64url') !== q.cursor) throw new Error('Invalid cursor');
  const cursor = z
    .strictObject({
      v: z.literal(1),
      scope: z.literal(scope),
      keys: z.array(z.string().max(256)).min(1).max(4),
    })
    .parse(JSON.parse(decoded.toString('utf8')));
  if (scope === 'packs' || scope.startsWith('grades:')) {
    if (cursor.keys.length !== 3) throw new Error('Invalid cursor keys');
    idSchema.parse(cursor.keys[0]);
    hashSchema.parse(cursor.keys[1]);
    hashSchema.parse(cursor.keys[2]);
  } else if (scope.startsWith('runs:')) {
    if (cursor.keys.length !== 2 || !/^(?:0|[1-9][0-9]*)$/.test(cursor.keys[0]!))
      throw new Error('Invalid cursor keys');
    z.number().int().min(0).max(PG_INT4_MAX).parse(Number(cursor.keys[0]));
    idSchema.parse(cursor.keys[1]);
  } else throw new Error('Invalid cursor scope');
  return { ...q, after: cursor.keys };
}
function page<T>(rows: T[], query: PageQuery, scope: string, key: (row: T) => string[]): Page<T> {
  const items = rows.slice(0, query.limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      rows.length > query.limit && last
        ? Buffer.from(canonicalJson({ v: 1, scope, keys: key(last) })).toString('base64url')
        : null,
  };
}
function mapped<T>(rows: Record<string, unknown>[]): T[] {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, val]) => [
        key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
        val instanceof Date ? val.toISOString() : val,
      ]),
    ),
  ) as T[];
}
const packColumns = 'pack_id, input_hash, key_hash, provenance, origin, artifact_ref, created_at';
const gradeColumns =
  'run_id, grader_version, key_hash, replay_identity, status, score, apply_build, grader_build, superseded_grader_version, superseded_key_hash, superseded_replay_identity, artifact_ref, created_at';

const runColumns =
  'id, experiment_id, slot_id, phase, run_index, pack_id, input_hash, key_hash, cohort_hash, outcome, dispatched_at, created_at, ended_at';

// Built once for the production cap; a store with an injected cap builds its own.
const defaultExperimentSchema = experimentInputSchema.extend({
  policy: createExperimentPolicySchema(),
});

/** Server-only writer contract. Callers must check module active/ready before starting work.
 * Artifacts must already have been published under the supplied opaque reference. */
export class BenchmarkStore {
  private readonly maxSlots: number;
  private readonly experimentSchema: typeof experimentInputSchema;
  constructor(
    private readonly sql: postgres.Sql,
    options: { maxSlots?: number } = {},
  ) {
    this.maxSlots = options.maxSlots ?? EXPERIMENT_SLOT_LIMIT;
    this.experimentSchema =
      this.maxSlots === EXPERIMENT_SLOT_LIMIT
        ? defaultExperimentSchema
        : experimentInputSchema.extend({ policy: createExperimentPolicySchema(this.maxSlots) });
  }
  /** Reporting is bounded and repeatable-read/read-only, including judge rows and decimal ledger exposure. */
  readReportSnapshot(experimentIds: readonly string[], options?: ReportReadOptions) {
    return readReportSnapshot(this.sql, experimentIds, options);
  }
  async insertPack(pack: Pack, artifactRef: string): Promise<void> {
    const valid = validatePack(pack);
    const m = valid.manifest;
    artifactRefSchema.parse(artifactRef);
    await this
      .sql`INSERT INTO benchmark_packs (pack_id, input_hash, key_hash, schema_version, manifest, provenance, artifact_ref)
      VALUES (${m.packId}, ${m.inputHash}, ${m.keyHash}, ${m.schemaVersion}, ${this.sql.json(JSON.parse(json(m)))}::jsonb, ${m.provenance}, ${artifactRef})`;
  }
  async createExperiment(value: unknown): Promise<ExperimentRow> {
    const input = this.experimentSchema.parse(value);
    assertSafeData(value, {
      '/policy/slots': this.maxSlots,
      '/policy/admission/judgeSlots': this.maxSlots,
    });
    const cohort = json(input.cohort);
    const rows = await this
      .sql`INSERT INTO benchmark_experiments (id, pack_id, input_hash, key_hash, cohort, cohort_hash, policy)
      VALUES (${randomUUID()}, ${input.packId}, ${input.inputHash}, ${input.keyHash}, ${this.sql.json(JSON.parse(cohort))}::jsonb, ${sha256(cohort)}, ${this.sql.json(JSON.parse(json(input.policy, { '/slots': this.maxSlots, '/admission/judgeSlots': this.maxSlots })))}::jsonb) RETURNING *`.catch(
      (error: unknown) => {
        // Only the 0003 source guard raises on this insert; other errors pass unchanged.
        if (error instanceof postgres.PostgresError && error.code === 'PB006')
          throw new BenchmarkStoreError('calibration_source_invalid');
        throw error;
      },
    );
    return mapped<ExperimentRow>(rows)[0]!;
  }
  async reserveRun(experimentId: string, slotId: string): Promise<RunRow> {
    uuid(experimentId);
    z.string().min(1).max(128).parse(slotId);
    return this.sql
      .begin(async (tx) => {
        const exp = mapped<ExperimentRow>(
          await tx`SELECT * FROM benchmark_experiments WHERE id = ${experimentId} FOR UPDATE`,
        )[0];
        if (!exp) throw new BenchmarkStoreError('experiment_missing');
        if (exp.status !== 'open') throw new BenchmarkStoreError('experiment_not_open');
        const slot = exp.policy.slots.find((s) => s.id === slotId);
        const cell = exp.policy.cells.find((c) => c.id === slot?.cellId);
        if (!slot || !cell) throw new BenchmarkStoreError('slot_undeclared');
        const rows =
          await tx`INSERT INTO benchmark_runs (id, experiment_id, slot_id, phase, run_index, pack_id, input_hash, key_hash, cohort_hash, snapshot)
        VALUES (${randomUUID()}, ${exp.id}, ${slot.id}, ${slot.phase}, ${slot.runIndex}, ${exp.packId}, ${exp.inputHash}, ${exp.keyHash}, ${exp.cohortHash}, ${this.sql.json(JSON.parse(json(cell.snapshot)))}::jsonb) RETURNING *`;
        return mapped<RunRow>(rows)[0]!;
      })
      .catch((error: unknown) => {
        if (
          error instanceof postgres.PostgresError &&
          error.code === '23505' &&
          error.constraint_name === 'benchmark_runs_experiment_id_slot_id_key'
        )
          throw new BenchmarkStoreError('slot_taken');
        rethrowAdmissionError(error);
      }) as Promise<RunRow>;
  }
  /** Only the caller that wins this claim may send the paid call. */
  async markRunDispatched(id: string): Promise<RunRow> {
    uuid(id);
    // Hold the experiment open through the update, serializing with cancellation.
    const rows = await this.sql`UPDATE benchmark_runs SET dispatched_at = clock_timestamp()
      WHERE id = ${id} AND dispatched_at IS NULL AND outcome IS NULL
        AND result IS NULL AND ended_at IS NULL
        AND EXISTS (SELECT 1 FROM benchmark_experiments
          WHERE id = benchmark_runs.experiment_id AND status = 'open' FOR SHARE)
      RETURNING *`;
    if (rows.length) return mapped<RunRow>(rows)[0]!;
    const [existing] = await this.sql`SELECT r.outcome, r.dispatched_at, e.status
      FROM benchmark_runs r JOIN benchmark_experiments e ON e.id = r.experiment_id
      WHERE r.id = ${id}`;
    if (!existing) throw new BenchmarkStoreError('run_missing');
    if (existing.outcome !== null) throw new BenchmarkStoreError('run_already_finalized');
    if (existing.status !== 'open') throw new BenchmarkStoreError('experiment_not_open');
    throw new BenchmarkStoreError('run_already_dispatched');
  }
  async getRunBySlot(experimentId: string, slotId: string): Promise<RunRow | null> {
    uuid(experimentId);
    idSchema.parse(slotId);
    return (
      mapped<RunRow>(
        await this
          .sql`SELECT * FROM benchmark_runs WHERE experiment_id = ${experimentId} AND slot_id = ${slotId}`,
      )[0] ?? null
    );
  }
  async listUnfinalizedRuns(experimentId: string): Promise<RunRow[]> {
    uuid(experimentId);
    return mapped<RunRow>(
      await this
        .sql`SELECT * FROM benchmark_runs WHERE experiment_id = ${experimentId} AND outcome IS NULL ORDER BY run_index, slot_id`,
    );
  }
  async finalizeRun(id: string, value: unknown): Promise<RunRow> {
    uuid(id);
    assertSafeData(value);
    const result = runResultSchema.parse(value);
    const rows = await this.sql
      .begin(async (tx) => {
        // Admission/close/dispatch all lock the experiment before any source tuple.
        // An UPDATE trigger alone is too late: PostgreSQL already holds the run lock.
        await tx`SELECT e.id FROM benchmark_experiments e
        JOIN benchmark_runs r ON r.experiment_id = e.id
        WHERE r.id = ${id} AND e.policy ? 'admission' FOR UPDATE OF e`;
        return tx`UPDATE benchmark_runs SET outcome = ${result.outcome}, result = ${this.sql.json(JSON.parse(json(result)))}::jsonb, ended_at = ${result.endedAt}
        WHERE id = ${id} AND outcome IS NULL RETURNING *`;
      })
      .catch(rethrowAdmissionError);
    if (!rows.length) {
      const existing = await this.getRun(id);
      throw new BenchmarkStoreError(existing ? 'run_already_finalized' : 'run_missing');
    }
    return mapped<RunRow>(rows)[0]!;
  }
  async appendGrade(
    value: unknown,
    guard?: {
      expectedHead: Pick<GradeSummary, 'graderVersion' | 'keyHash' | 'replayIdentity'> | null;
    },
  ): Promise<void> {
    assertSafeData(value);
    const g = gradeInputSchema.parse(value);
    await this.sql
      .begin(async (tx) => {
        const run = mapped<RunRow>(
          await tx`SELECT * FROM benchmark_runs WHERE id = ${g.runId} FOR NO KEY UPDATE`,
        )[0];
        if (!run) throw new BenchmarkStoreError('run_missing');
        if (run.outcome === null) throw new BenchmarkStoreError('grade_on_unfinalized_run');
        if (guard) {
          const heads = mapped<Pick<GradeSummary, 'graderVersion' | 'keyHash' | 'replayIdentity'>>(
            await tx`SELECT h.grader_version, h.key_hash, h.replay_identity FROM benchmark_grades h
            WHERE h.run_id = ${g.runId} AND h.grader_version = ${g.graderVersion}
            AND NOT EXISTS (SELECT 1 FROM benchmark_grades s WHERE s.run_id = h.run_id
              AND s.superseded_grader_version = h.grader_version
              AND s.superseded_key_hash = h.key_hash
              AND s.superseded_replay_identity = h.replay_identity)`,
          );
          const expected = guard.expectedHead;
          if (
            expected === null
              ? heads.length !== 0
              : heads.length !== 1 ||
                heads[0]!.graderVersion !== expected.graderVersion ||
                heads[0]!.keyHash !== expected.keyHash ||
                heads[0]!.replayIdentity !== expected.replayIdentity
          )
            throw new BenchmarkStoreError('grade_head_changed');
        }
        await tx`INSERT INTO benchmark_grades (run_id, grader_version, key_hash, replay_identity, pack_id, input_hash, status, score, breakdown, apply_build, grader_build, superseded_grader_version, superseded_key_hash, superseded_replay_identity, artifact_ref)
        VALUES (${g.runId}, ${g.graderVersion}, ${g.keyHash}, ${g.replayIdentity}, ${run.packId}, ${run.inputHash}, ${g.grade.status}, ${g.grade.score}, ${this.sql.json(JSON.parse(json(g.grade)))}::jsonb, ${g.applyBuild}, ${g.graderBuild}, ${g.supersedes?.graderVersion ?? null}, ${g.supersedes?.keyHash ?? null}, ${g.supersedes?.replayIdentity ?? null}, ${g.artifactRef})`;
      })
      .catch((error: unknown) => {
        if (
          error instanceof postgres.PostgresError &&
          error.code === '23505' &&
          error.constraint_name === 'benchmark_grades_pkey'
        )
          throw new BenchmarkStoreError('grade_exists');
        throw error;
      });
  }
  async finishExperiment(id: string, status: 'completed' | 'cancelled'): Promise<void> {
    uuid(id);
    z.enum(['completed', 'cancelled']).parse(status);
    await this.sql.begin(async (tx) => {
      const exp = mapped<ExperimentRow>(
        await tx`SELECT * FROM benchmark_experiments WHERE id = ${id} FOR UPDATE`,
      )[0];
      if (!exp) throw new BenchmarkStoreError('experiment_missing');
      if (exp.status !== 'open') throw new BenchmarkStoreError('experiment_not_open');
      if (status === 'completed') {
        const [count] =
          await tx`SELECT count(*)::int AS n FROM benchmark_runs WHERE experiment_id = ${id} AND outcome IS NOT NULL`;
        const [judges] =
          await tx`SELECT count(*)::int AS n FROM benchmark_judge_observations WHERE experiment_id = ${id} AND outcome IS NOT NULL`;
        if (
          count?.n !== exp.policy.slots.length ||
          judges?.n !== (exp.policy.admission?.judgeSlots.length ?? 0)
        )
          throw new BenchmarkStoreError('experiment_unfinished_slots');
      }
      await tx`UPDATE benchmark_experiments SET status = ${status}, ended_at = clock_timestamp() WHERE id = ${id}`;
    });
  }
  async getPack(packId: string, inputHash: string, keyHash: string): Promise<PackRow | null> {
    idSchema.parse(packId);
    hashSchema.parse(inputHash);
    hashSchema.parse(keyHash);
    return (
      mapped<PackRow>(
        await this
          .sql`SELECT * FROM benchmark_packs WHERE pack_id = ${packId} AND input_hash = ${inputHash} AND key_hash = ${keyHash}`,
      )[0] ?? null
    );
  }
  async getGrade(
    runId: string,
    graderVersion: string,
    keyHash: string,
    replayIdentity: string,
  ): Promise<GradeRow | null> {
    uuid(runId);
    idSchema.parse(graderVersion);
    hashSchema.parse(keyHash);
    hashSchema.parse(replayIdentity);
    return (
      mapped<GradeRow>(
        await this
          .sql`SELECT * FROM benchmark_grades WHERE run_id = ${runId} AND grader_version = ${graderVersion} AND key_hash = ${keyHash} AND replay_identity = ${replayIdentity}`,
      )[0] ?? null
    );
  }
  async getExperiment(id: string): Promise<ExperimentRow | null> {
    uuid(id);
    return (
      mapped<ExperimentRow>(
        await this.sql`SELECT * FROM benchmark_experiments WHERE id = ${id}`,
      )[0] ?? null
    );
  }
  async getRun(id: string): Promise<RunRow | null> {
    uuid(id);
    return mapped<RunRow>(await this.sql`SELECT * FROM benchmark_runs WHERE id = ${id}`)[0] ?? null;
  }
  async listPacks(query: PageQuery): Promise<Page<PackSummary>> {
    const q = parsePageQuery(query, 'packs');
    const keys = q.after;
    if (keys && (keys.length !== 3 || keys.some((k) => !/^[a-zA-Z0-9_.:@-]+$/.test(k))))
      throw new Error('Invalid cursor keys');
    const rows = keys
      ? await this
          .sql`SELECT ${this.sql.unsafe(packColumns)} FROM benchmark_packs WHERE (pack_id,input_hash,key_hash) > (${keys[0]!},${keys[1]!},${keys[2]!}) ORDER BY pack_id,input_hash,key_hash LIMIT ${q.limit + 1}`
      : await this
          .sql`SELECT ${this.sql.unsafe(packColumns)} FROM benchmark_packs ORDER BY pack_id,input_hash,key_hash LIMIT ${q.limit + 1}`;
    return page(mapped<PackSummary>(rows), q, 'packs', (r) => [r.packId, r.inputHash, r.keyHash]);
  }
  async listRuns(experimentId: string, query: PageQuery): Promise<Page<RunSummary>> {
    uuid(experimentId);
    const scope = `runs:${experimentId}`;
    const q = parsePageQuery(query, scope);
    const keys = q.after;
    const rows = keys
      ? await this
          .sql`SELECT ${this.sql.unsafe(runColumns)} FROM benchmark_runs WHERE experiment_id = ${experimentId} AND (run_index,slot_id) > (${Number(keys[0])},${keys[1]!}) ORDER BY run_index,slot_id LIMIT ${q.limit + 1}`
      : await this
          .sql`SELECT ${this.sql.unsafe(runColumns)} FROM benchmark_runs WHERE experiment_id = ${experimentId} ORDER BY run_index,slot_id LIMIT ${q.limit + 1}`;
    return page(mapped<RunSummary>(rows), q, scope, (r) => [String(r.runIndex), r.slotId]);
  }

  async listGrades(runId: string, query: PageQuery): Promise<Page<GradeSummary>> {
    uuid(runId);
    const scope = `grades:${runId}`;
    const q = parsePageQuery(query, scope);
    const keys = q.after;
    if (keys && keys.length !== 3) throw new Error('Invalid cursor keys');
    const rows = keys
      ? await this
          .sql`SELECT ${this.sql.unsafe(gradeColumns)} FROM benchmark_grades WHERE run_id = ${runId} AND (grader_version,key_hash,replay_identity) > (${keys[0]!},${keys[1]!},${keys[2]!}) ORDER BY grader_version,key_hash,replay_identity LIMIT ${q.limit + 1}`
      : await this
          .sql`SELECT ${this.sql.unsafe(gradeColumns)} FROM benchmark_grades WHERE run_id = ${runId} ORDER BY grader_version,key_hash,replay_identity LIMIT ${q.limit + 1}`;
    return page(mapped<GradeSummary>(rows), q, scope, (r) => [
      r.graderVersion,
      r.keyHash,
      r.replayIdentity,
    ]);
  }
}
