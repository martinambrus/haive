import { randomUUID } from 'node:crypto';
import { CALIBRATION_OBSERVATION_LIMIT } from './judge/control-kinds.js';
import postgres from 'postgres';
import { z } from 'zod';
import {
  EXPERIMENT_SLOT_LIMIT,
  hashSchema,
  idSchema,
  experimentPolicySchema,
  type ExperimentInput,
} from './contracts.js';
import type { ExperimentRow } from './store.js';
import { assertSafeData, canonicalJson } from './pack-codec.js';
import { BenchmarkStoreError, rethrowAdmissionError } from './store-errors.js';
import { makeJudgeReplySchema } from './judge/contracts.js';
import {
  judgeResultSchema,
  reserveJudgeObservationSchema,
  type JudgeRequestManifest,
  type JudgeResult,
} from './judge/storage-contracts.js';

export type JudgeObservationRow = {
  id: string;
  experimentId: string;
  slotId: string;
  kind: 'calibration' | 'candidate';
  targetRunId: string | null;
  unitId: string;
  packId: string;
  inputHash: string;
  keyHash: string;
  cohortHash: string;
  controlId: string | null;
  repeatIndex: 0 | 1;
  factOrder: 'seeded' | 'reversed';
  judgePolicyHash: string;
  calibrationIdentity: string;
  request: JudgeRequestManifest;
  outcome: JudgeResult['outcome'] | null;
  result: JudgeResult | null;
  createdAt: string;
  dispatchedAt: string | null;
  endedAt: string | null;
};
export type AdmissionLedgerRow = {
  id: string;
  experimentId: string;
  family: 'contestant' | 'judge';
  runId: string | null;
  observationId: string | null;
  // PostgreSQL numeric values remain exact decimal strings, including token totals.
  reservedTokens: string | null;
  reservedUsd: string | null;
  chargedTokens: string | null;
  chargedUsd: string | null;
  outcome: string | null;
  createdAt: string;
};
export const CALIBRATION_READ_LIMITS = Object.freeze({
  maxRows: CALIBRATION_OBSERVATION_LIMIT,
  maxBytes: 8 * 1024 * 1024,
  statementMs: 10_000,
});
export type CalibrationReadOptions = { [K in keyof typeof CALIBRATION_READ_LIMITS]?: number } & {
  /** Trusted test observer after sizing established the snapshot, never a CLI option. */
  onSnapshot?: (tx: postgres.TransactionSql) => Promise<void>;
};
export type CalibrationSetRead =
  | { ok: true; experiment: ExperimentRow; rows: JudgeObservationRow[] }
  | {
      ok: false;
      code:
        | 'request_invalid'
        | 'source_missing'
        | 'source_policy_invalid'
        | 'calibration_limit'
        | 'calibration_timeout'
        | 'control_set_missing'
        | 'control_set_incomplete'
        | 'control_set_duplicate'
        | 'control_set_mismatch'
        | 'observation_undispatched'
        | 'observation_unfinalized'
        | 'observation_unclean';
    };
const calibrationReadSchema = z.strictObject({
  experimentId: z.uuid(),
  unitId: idSchema,
  calibrationIdentity: hashSchema,
});
function mapped<T>(rows: Record<string, unknown>[]): T[] {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([key, value]) => [
        key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase()),
        value instanceof Date ? value.toISOString() : value,
      ]),
    ),
  ) as T[];
}
/** Server-only persistence. The caller must enforce module active/ready, approval,
 * execution qualification and artifact publication. This class grants none of them. */
export class JudgeStore {
  constructor(private readonly sql: postgres.Sql) {}
  /** Bounded location read only: qualification and pinned digest verification belong to
   * validateCalibrationSource. A missing row never becomes a smaller successful group. */
  async readCalibrationSet(
    value: unknown,
    options: CalibrationReadOptions = {},
  ): Promise<CalibrationSetRead> {
    const limits = { ...CALIBRATION_READ_LIMITS, ...options };
    for (const key of ['maxRows', 'maxBytes', 'statementMs'] as const)
      if (
        !Number.isSafeInteger(limits[key]) ||
        limits[key] < 1 ||
        limits[key] > CALIBRATION_READ_LIMITS[key]
      )
        throw new RangeError('Invalid calibration read limit');
    const parsed = calibrationReadSchema.safeParse(value);
    if (!parsed.success) return { ok: false, code: 'request_invalid' };
    const { experimentId, unitId, calibrationIdentity } = parsed.data;
    try {
      return (await this.sql.begin(
        'isolation level repeatable read read only',
        async (tx): Promise<CalibrationSetRead> => {
          await tx`SELECT set_config('statement_timeout', ${String(limits.statementMs)}, true)`;
          const tables = ['benchmark_experiments', 'benchmark_judge_observations'] as const;
          const filter = (table: (typeof tables)[number]) =>
            table === 'benchmark_experiments'
              ? tx`id = ${experimentId}`
              : tx`experiment_id = ${experimentId} AND kind = 'calibration' AND unit_id = ${unitId} AND calibration_identity = ${calibrationIdentity}`;
          let count = 0,
            bytes = 0;
          for (const table of tables) {
            const [size] =
              await tx`SELECT count(*)::int AS rows, coalesce(sum(octet_length(to_jsonb(b)::text)), 0)::text AS bytes
            FROM (SELECT * FROM ${tx(table)} WHERE ${filter(table)} LIMIT ${limits.maxRows + 1}) b`;
            // Row ceiling counts observations; the single source row is byte-bounded too.
            if (table === 'benchmark_judge_observations') count += size!.rows;
            bytes += Number(size!.bytes);
            if (count > limits.maxRows || bytes > limits.maxBytes)
              return { ok: false, code: 'calibration_limit' };
          }
          await options.onSnapshot?.(tx);
          const experiment = mapped<ExperimentRow>(
            await tx`SELECT * FROM benchmark_experiments WHERE id = ${experimentId}`,
          )[0];
          if (!experiment) return { ok: false, code: 'source_missing' };
          const policy = experimentPolicySchema.safeParse(experiment.policy);
          if (!policy.success) return { ok: false, code: 'source_policy_invalid' };
          const declared =
            policy.data.admission?.judgeSlots.filter(
              (s) =>
                s.kind === 'calibration' &&
                s.unitId === unitId &&
                s.calibrationIdentity === calibrationIdentity,
            ) ?? [];
          const rows = mapped<JudgeObservationRow>(
            await tx`SELECT * FROM benchmark_judge_observations
          WHERE ${filter('benchmark_judge_observations')}
          ORDER BY control_id COLLATE "C", fact_order COLLATE "C", id LIMIT ${limits.maxRows + 1}`,
          );
          if (!declared.length && !rows.length) return { ok: false, code: 'control_set_missing' };
          if (rows.length < declared.length) return { ok: false, code: 'control_set_incomplete' };
          if (rows.length !== declared.length) return { ok: false, code: 'control_set_mismatch' };
          if (new Set(rows.map((r) => `${r.controlId}/${r.factOrder}`)).size !== rows.length)
            return { ok: false, code: 'control_set_duplicate' };
          for (const row of rows) {
            const slot = declared.find((s) => s.id === row.slotId);
            if (
              !slot ||
              slot.controlId !== row.controlId ||
              slot.order !== row.factOrder ||
              slot.repeatIndex !== 0 ||
              row.repeatIndex !== 0 ||
              slot.judgePolicyHash !== row.judgePolicyHash ||
              row.targetRunId !== null ||
              row.packId !== experiment.packId ||
              row.inputHash !== experiment.inputHash ||
              row.keyHash !== experiment.keyHash ||
              row.cohortHash !== experiment.cohortHash
            )
              return { ok: false, code: 'control_set_mismatch' };
            if (row.dispatchedAt === null) return { ok: false, code: 'observation_undispatched' };
            if (row.outcome === null || row.result === null || row.endedAt === null)
              return { ok: false, code: 'observation_unfinalized' };
            if (
              !judgeResultSchema.safeParse(row.result).success ||
              row.outcome !== 'completed' ||
              row.result.outcome !== 'completed' ||
              row.result.exclusions.length
            )
              return { ok: false, code: 'observation_unclean' };
          }
          return { ok: true, experiment, rows };
        },
      )) as CalibrationSetRead;
    } catch (error) {
      if (error instanceof postgres.PostgresError && error.code === '57014')
        return { ok: false, code: 'calibration_timeout' };
      throw error;
    }
  }
  async reserveObservation(value: unknown): Promise<JudgeObservationRow> {
    assertSafeData(value);
    const input = reserveJudgeObservationSchema.parse(value);
    return this.sql
      .begin(async (tx) => {
        const [e] =
          await tx`SELECT * FROM benchmark_experiments WHERE id = ${input.experimentId} FOR UPDATE`;
        if (!e) throw new BenchmarkStoreError('experiment_missing');
        if (e.status !== 'open') throw new BenchmarkStoreError('experiment_not_open');
        const policy = e.policy as ExperimentInput['policy'];
        const slot = policy.admission?.judgeSlots.find((s) => s.id === input.slotId);
        if (!slot) throw new BenchmarkStoreError('judge_slot_undeclared');
        // Both repeats of one position hold the same request bytes. The experiment row lock
        // serializes reservations, so this read sees every sibling already reserved.
        const siblingIds = (policy.admission?.judgeSlots ?? [])
          .filter(
            (s) =>
              s.id !== slot.id &&
              s.kind === slot.kind &&
              s.order === slot.order &&
              s.targetSlotId === slot.targetSlotId &&
              s.unitId === slot.unitId &&
              s.controlId === slot.controlId &&
              s.repeatIndex !== slot.repeatIndex,
          )
          .map((s) => s.id);
        if (siblingIds.length > 0) {
          const [differing] = await tx`SELECT 1 AS found FROM benchmark_judge_observations
            WHERE experiment_id = ${e.id} AND slot_id IN ${tx(siblingIds)}
            AND request <> ${tx.json(input.request)}::jsonb LIMIT 1`;
          if (differing) throw new BenchmarkStoreError('judge_sibling_mismatch');
        }
        const rows = await tx`INSERT INTO benchmark_judge_observations
        (id,experiment_id,slot_id,kind,target_run_id,unit_id,pack_id,input_hash,key_hash,cohort_hash,control_id,repeat_index,fact_order,judge_policy_hash,calibration_identity,request)
        VALUES (${randomUUID()},${e.id},${slot.id},${slot.kind},${input.targetRunId},${slot.unitId},${e.pack_id},${e.input_hash},${e.key_hash},${e.cohort_hash},${slot.controlId},${slot.repeatIndex},${slot.order},${slot.judgePolicyHash},${slot.calibrationIdentity},${this.sql.json(input.request)}) RETURNING *`;
        return mapped<JudgeObservationRow>(rows)[0]!;
      })
      .catch((error: unknown) => {
        if (
          error instanceof postgres.PostgresError &&
          error.code === '23505' &&
          error.constraint_name === 'benchmark_judge_observations_experiment_id_slot_id_key'
        )
          throw new BenchmarkStoreError('judge_slot_taken');
        return rethrowAdmissionError(error);
      }) as Promise<JudgeObservationRow>;
  }
  private async withObservation<T>(
    id: string,
    run: (tx: postgres.TransactionSql, row: JudgeObservationRow, status: string) => Promise<T>,
  ): Promise<T> {
    z.uuid().parse(id);
    // Experiment first, then observation, for the same lock order as admission/close.
    return this.sql.begin(async (tx) => {
      const [e] =
        await tx`SELECT e.id,e.status FROM benchmark_experiments e JOIN benchmark_judge_observations o ON o.experiment_id = e.id WHERE o.id = ${id} FOR UPDATE OF e`;
      if (!e) throw new BenchmarkStoreError('judge_missing');
      const row = mapped<JudgeObservationRow>(
        await tx`SELECT * FROM benchmark_judge_observations WHERE id = ${id} FOR UPDATE`,
      )[0]!;
      return run(tx, row, e.status as string);
    }) as Promise<T>;
  }
  /** Only the winning CAS caller may send. A possibly sent call is never re-dispatched. */
  async markObservationDispatched(id: string): Promise<JudgeObservationRow> {
    return this.withObservation(id, async (tx, row, status) => {
      if (row.outcome !== null) throw new BenchmarkStoreError('judge_already_finalized');
      if (status !== 'open') throw new BenchmarkStoreError('experiment_not_open');
      if (row.dispatchedAt !== null) throw new BenchmarkStoreError('judge_already_dispatched');
      const rows =
        await tx`UPDATE benchmark_judge_observations SET dispatched_at = clock_timestamp()
        WHERE id = ${id} AND dispatched_at IS NULL AND outcome IS NULL RETURNING *`;
      if (!rows.length) throw new BenchmarkStoreError('judge_already_dispatched');
      return mapped<JudgeObservationRow>(rows)[0]!;
    });
  }
  /** Identical redelivery returns the immutable record; different evidence is refused. */
  async finalizeObservation(id: string, value: unknown): Promise<JudgeObservationRow> {
    z.uuid().parse(id);
    assertSafeData(value);
    const result = judgeResultSchema.parse(value);
    return this.withObservation(id, async (tx, row) => {
      if (row.outcome !== null) {
        if (canonicalJson(row.result) === canonicalJson(result)) return row;
        throw new BenchmarkStoreError('judge_already_finalized');
      }
      if (row.dispatchedAt === null && result.outcome !== 'cancelled')
        throw new BenchmarkStoreError('judge_not_dispatched');
      if (result.votes !== null)
        makeJudgeReplySchema(row.request.permutation.map((p) => p.requestId)).parse({
          verdicts: result.votes,
        });
      const i = result.identity;
      const d = row.request.dispatch;
      if (
        i &&
        (i.promptSha256 !== row.request.finalPromptSha256 ||
          i.rubricVersion !== row.request.rubricVersion ||
          i.repeatIndex !== row.repeatIndex ||
          i.cli !== d.cli ||
          i.adapter !== d.adapter ||
          i.familyMapVersion !== d.familyMapVersion ||
          i.familyMapSha256 !== d.familyMapSha256)
      )
        throw new BenchmarkStoreError('judge_binding_mismatch');
      const rows =
        await tx`UPDATE benchmark_judge_observations SET outcome = ${result.outcome}, result = ${this.sql.json(result)}, ended_at = ${result.endedAt}
        WHERE id = ${id} AND outcome IS NULL RETURNING *`;
      return mapped<JudgeObservationRow>(rows)[0]!;
    }).catch(rethrowAdmissionError);
  }
  async getObservation(id: string): Promise<JudgeObservationRow | null> {
    z.uuid().parse(id);
    return (
      mapped<JudgeObservationRow>(
        await this.sql`SELECT * FROM benchmark_judge_observations WHERE id = ${id}`,
      )[0] ?? null
    );
  }
  async getObservationBySlot(
    experimentId: string,
    slotId: string,
  ): Promise<JudgeObservationRow | null> {
    z.uuid().parse(experimentId);
    idSchema.parse(slotId);
    return (
      mapped<JudgeObservationRow>(
        await this
          .sql`SELECT * FROM benchmark_judge_observations WHERE experiment_id = ${experimentId} AND slot_id = ${slotId}`,
      )[0] ?? null
    );
  }
  async listUnfinalizedObservations(experimentId: string): Promise<JudgeObservationRow[]> {
    z.uuid().parse(experimentId);
    return mapped<JudgeObservationRow>(
      await this
        .sql`SELECT * FROM benchmark_judge_observations WHERE experiment_id = ${experimentId} AND outcome IS NULL ORDER BY slot_id LIMIT ${EXPERIMENT_SLOT_LIMIT}`,
    );
  }
  async getAdmissionLedger(experimentId: string): Promise<AdmissionLedgerRow[]> {
    z.uuid().parse(experimentId);
    return mapped<AdmissionLedgerRow>(
      await this
        .sql`SELECT * FROM benchmark_admission_ledger WHERE experiment_id = ${experimentId} ORDER BY created_at,id LIMIT ${EXPERIMENT_SLOT_LIMIT * 2}`,
    );
  }
}
