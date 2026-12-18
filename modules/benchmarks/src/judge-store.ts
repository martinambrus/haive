import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { z } from 'zod';
import { EXPERIMENT_SLOT_LIMIT, idSchema, type ExperimentInput } from './contracts.js';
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
