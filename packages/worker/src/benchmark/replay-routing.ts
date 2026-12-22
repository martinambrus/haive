import { z } from 'zod';
import { calibrationSourceSchema, hashSchema } from '@haive/module-benchmarks/contracts';
import type { BenchmarkStore, JudgeObservationRow } from '@haive/module-benchmarks/store';
import type { JudgedRowsPort } from './grade.js';
import { loadJudgingPolicy, JudgingPolicyRefusal } from './judging-policy.js';
import type { ArtifactStore } from './artifacts.js';
import { readReplayHead } from './replay-head.js';
import {
  ReplayRefusal,
  replayJudgedRun,
  replayRun,
  type ReplayDeps,
  type ReplayRequest,
  type ReplayResult,
  type JudgedReplayResult,
} from './replay.js';

const idsSchema = z.tuple([z.uuid(), z.uuid()]);
const pinsSchema = z.object({
  policyHash: hashSchema,
  familyMapHash: hashSchema,
  bindingHash: hashSchema,
});

export type StoredReplayDeps = ReplayDeps & {
  store: ReplayDeps['store'] & Partial<Pick<BenchmarkStore, 'getExperiment'>>;
  artifacts: ReplayDeps['artifacts'] & Partial<Pick<ArtifactStore, 'getBlob'>>;
  judges?: Pick<JudgedRowsPort, 'getObservationBySlot'> &
    Partial<Pick<JudgedRowsPort, 'getObservation'>>;
};

export async function replayStoredRun(
  deps: StoredReplayDeps,
  req: ReplayRequest,
): Promise<ReplayResult | JudgedReplayResult> {
  const run = await deps.store.getRun(req.runId);
  if (!run) throw new ReplayRefusal('run_missing');
  if (run.outcome === null || run.result === null) throw new ReplayRefusal('run_not_finalized');
  const { head, grades } = await readReplayHead(deps.store, run.id, req.graderVersion);
  const replayDeps = { ...deps, headSnapshot: { head } };
  if (!deps.store.getExperiment) throw new ReplayRefusal('judge_store_unavailable');
  const experiment = await deps.store.getExperiment(run.experimentId);
  const declaredSource = experiment?.policy.calibrationSource;
  const parsedSource =
    declaredSource === undefined ? undefined : calibrationSourceSchema.safeParse(declaredSource);
  if (parsedSource && !parsedSource.success) throw new ReplayRefusal('calibration_unreadable');
  const calibrationSource = parsedSource?.success ? parsedSource.data : undefined;
  const slots = (experiment?.policy.admission?.judgeSlots ?? []).filter(
    (s) => s.kind === 'candidate' && s.targetSlotId === run.slotId,
  );
  const evidenceIds: [string, string][] = [];
  let hasEvidence = false;
  for (const summary of grades) {
    const grade = await deps.store.getGrade(
      run.id,
      summary.graderVersion,
      summary.keyHash,
      summary.replayIdentity,
    );
    const evidence = grade?.breakdown.coverage?.judged;
    if (evidence === undefined) continue;
    hasEvidence = true;
    const parsed = z.object({ observationIds: idsSchema }).safeParse(evidence);
    if (!parsed.success) throw new ReplayRefusal('observations_invalid');
    evidenceIds.push(parsed.data.observationIds);
  }
  if (slots.length === 0 && !hasEvidence) return replayRun(replayDeps, req);
  if (!deps.judges) throw new ReplayRefusal('judge_store_unavailable');
  const judges = deps.judges;
  let candidates: JudgeObservationRow[];
  if (slots.length > 0) {
    if (slots.length !== 2 || new Set(slots.map((s) => s.repeatIndex)).size !== 2)
      throw new ReplayRefusal('observations_invalid');
    const rows = await Promise.all(
      slots.map((s) => judges.getObservationBySlot(run.experimentId, s.id)),
    );
    for (const [index, row] of rows.entries()) {
      if (row === null) continue;
      const slot = slots[index]!;
      if (
        row.slotId !== slot.id ||
        row.repeatIndex !== slot.repeatIndex ||
        row.judgePolicyHash !== slot.judgePolicyHash ||
        row.calibrationIdentity !== slot.calibrationIdentity
      )
        throw new ReplayRefusal('observations_invalid');
    }
    candidates = rows.filter((r) => r !== null);
  } else {
    const pairs = new Map(evidenceIds.map((ids) => [JSON.stringify([...ids].sort()), ids]));
    if (pairs.size !== 1) throw new ReplayRefusal('observations_invalid');
    if (!judges.getObservation) throw new ReplayRefusal('judge_store_unavailable');
    const rows = await Promise.all([...pairs.values()][0]!.map((id) => judges.getObservation!(id)));
    if (rows.some((r) => r === null)) throw new ReplayRefusal('observation_missing');
    candidates = rows as JudgeObservationRow[];
  }
  const pins = pinsSchema.safeParse(experiment?.cohort.judge);
  if (!pins.success) throw new ReplayRefusal('judging_policy_missing');
  for (const row of candidates)
    if (
      row.kind !== 'candidate' ||
      row.targetRunId !== run.id ||
      row.experimentId !== run.experimentId ||
      row.unitId !== run.snapshot.unitId ||
      row.packId !== run.packId ||
      row.inputHash !== run.inputHash ||
      row.cohortHash !== run.cohortHash ||
      row.judgePolicyHash !== pins.data.policyHash
    )
      throw new ReplayRefusal('observations_invalid');
  if (slots.length > 0) {
    candidates = candidates.filter((row) => row.dispatchedAt !== null || row.outcome !== null);
    if (candidates.length > 0 && candidates.length < slots.length) {
      if (candidates.some((row) => row.outcome !== 'completed'))
        throw new ReplayRefusal('observations_invalid');
      throw new ReplayRefusal('observation_missing', {
        state: 'needs_judge',
        code: 'observation_missing',
      });
    }
  }
  if (!deps.artifacts.getBlob) throw new ReplayRefusal('judging_policy_missing');
  let policy;
  try {
    policy = await loadJudgingPolicy(
      { getBlob: deps.artifacts.getBlob.bind(deps.artifacts) },
      pins.data.policyHash,
    );
  } catch (error) {
    if (error instanceof JudgingPolicyRefusal) throw new ReplayRefusal(error.code);
    throw error;
  }
  if (policy.familyMap.sha256 !== pins.data.familyMapHash)
    throw new ReplayRefusal('judging_policy_invalid');
  const rows: JudgedRowsPort = {
    getObservation: async (id) => candidates.find((r) => r.id === id) ?? null,
    getObservationBySlot: (experimentId, slotId) =>
      judges.getObservationBySlot(experimentId, slotId),
  };
  return replayJudgedRun(
    {
      ...replayDeps,
      judged: {
        rows,
        policy,
        contextBindingHash: pins.data.bindingHash,
        requireCombined: true,
      },
    },
    {
      ...req,
      ...(candidates.length === 2
        ? {
            judge: {
              observationIds: [candidates[0]!.id, candidates[1]!.id] as const,
              ...(calibrationSource
                ? { calibrationExperimentId: calibrationSource.experimentId, calibrationSource }
                : {}),
            },
          }
        : {}),
    },
  );
}
