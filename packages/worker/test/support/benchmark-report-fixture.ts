import { randomUUID } from 'node:crypto';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import type { ExperimentRow, GradeRow, RunRow } from '@haive/module-benchmarks/store';
import type { ReportSnapshot, ReportSpec } from '@haive/module-benchmarks/report';
import { buildPlan } from '../../src/benchmark/bench-plan.js';
import { makeInput, makePack } from './benchmark-bench-support.js';
import { contestantResult } from './benchmark-judge-fixture.js';

export const reportTime = '2026-12-20T00:00:00.000Z';
export function reportFixture() {
  const pack = makePack();
  const snapshot: ReportSnapshot = {
    experiments: [],
    runs: [],
    grades: [],
    observations: [],
    ledger: [],
  };
  const plans: NonNullable<ReportSpec['retainedPlans']> = [];
  function arm(scores: number[], effort = 'low', k: 2 | 4 = scores.length === 4 ? 4 : 2) {
    const built = buildPlan(pack.manifest, makeInput(pack, { k, effort }));
    const exp: ExperimentRow = {
      ...built.experimentInput,
      id: randomUUID(),
      cohortHash: built.plan.cohortHash,
      policy: built.experimentInput.policy as ExperimentRow['policy'],
      status: 'open',
      createdAt: reportTime,
      endedAt: null,
    };
    snapshot.experiments.push(exp);
    const evidence = { experimentId: exp.id, plan: JSON.parse(canonicalJson(built.plan)) };
    plans.push(evidence);
    scores.forEach((score, i) => {
      const slot = exp.policy.slots[i]!;
      const run: RunRow = {
        id: randomUUID(),
        experimentId: exp.id,
        slotId: slot.id,
        phase: slot.phase,
        runIndex: i,
        packId: exp.packId,
        inputHash: exp.inputHash,
        keyHash: exp.keyHash,
        cohortHash: exp.cohortHash,
        snapshot: exp.policy.cells[0]!.snapshot,
        dispatchedAt: reportTime,
        outcome: 'succeeded',
        result: {
          ...contestantResult,
          exclusions: [],
          outcome: 'succeeded',
          servedModel: built.plan.cells[0]!.snapshot.requestedModel,
          durationMs: 100 + i,
          usage: {
            complete: true,
            normalized: {
              totalTokens: 10 + i,
              outputTokens: 2,
              freshInputTokens: 8 + i,
              cacheReadTokens: 0,
              cacheCreationTokens: 0,
            },
          },
          cost: { billableUsd: null, notionalUsd: 0.1 + i * 0.01 },
        },
        createdAt: reportTime,
        endedAt: reportTime,
      };
      snapshot.runs.push(run);
      snapshot.grades.push({
        runId: run.id,
        graderVersion: built.plan.graderVersion,
        keyHash: exp.keyHash,
        replayIdentity: sha256(run.id),
        status: 'graded',
        score,
        breakdown: {
          schemaVersion: 1,
          graderVersion: built.plan.graderVersion,
          status: 'graded',
          score,
          checks: [{ id: 'check-1', measured: true, passed: score === 100 }],
          trapRecall: score / 100,
          precision: { value: null, provisional: true },
          unmatchedClaims: [],
          coverage: {
            gradingStatus: 'graded',
            unresolved: [],
            criteria: [],
            judgeItems: [],
            verdicts: [],
          },
          touchedTests: [],
        },
        applyBuild: null,
        graderBuild: 'synthetic-grader',
        supersededGraderVersion: null,
        supersededKeyHash: null,
        supersededReplayIdentity: null,
        artifactRef: null,
        createdAt: reportTime,
      });
    });
    return { exp, evidence, built };
  }
  const a = arm([60, 80]);
  const b = arm([70, 90], 'high');
  const pilot = arm([40, 50, 60, 70], 'medium');
  const spec: ReportSpec & { retainedPlans: typeof plans } = {
    schemaVersion: 1,
    axis: 'effort',
    arms: [a.exp.id, b.exp.id],
    pilotExperimentId: pilot.exp.id,
    graderVersion: a.exp.policy.graderVersion,
    floor: 'pilot_range',
    confidence: 0.95,
    retainedPlans: plans,
  };
  return { snapshot, spec, a, b, pilot, arm, pack };
}
export function replaceReportPlan(
  f: ReturnType<typeof reportFixture>,
  experimentId: string,
  change: (plan: any) => void,
) {
  const exp = f.snapshot.experiments.find((e) => e.id === experimentId)!;
  const evidence = f.spec.retainedPlans.find((e) => e.experimentId === experimentId)!;
  change(evidence.plan);
  const p = evidence.plan as any;
  p.cohortHash = sha256(canonicalJson(p.cohort));
  exp.cohort = p.cohort;
  exp.cohortHash = p.cohortHash;
  exp.packId = p.pack.packId;
  exp.inputHash = p.pack.inputHash;
  exp.keyHash = p.pack.keyHash;
  exp.policy.cells = p.cells;
  exp.policy.admission!.planHash = sha256(canonicalJson(p));
  f.snapshot.runs
    .filter((r) => r.experimentId === experimentId)
    .forEach((r) => {
      r.cohortHash = exp.cohortHash;
      r.snapshot = exp.policy.cells[0]!.snapshot;
      r.packId = exp.packId;
      r.inputHash = exp.inputHash;
      r.keyHash = exp.keyHash;
    });
}
export function supersede(grade: GradeRow, score: number): GradeRow {
  return {
    ...grade,
    score,
    breakdown: { ...grade.breakdown, score },
    replayIdentity: sha256('replacement' + grade.runId),
    supersededGraderVersion: grade.graderVersion,
    supersededKeyHash: grade.keyHash,
    supersededReplayIdentity: grade.replayIdentity,
  };
}
