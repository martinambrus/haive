import type { Pack } from '@haive/module-benchmarks/contracts';
import { GRADER_VERSION } from '@haive/module-benchmarks/graders';
import type { JudgePromptRefusalReason } from '@haive/module-benchmarks/judge';
import { canonicalJson, sha256 } from '@haive/module-benchmarks/pack-codec';
import {
  CalibrationReuseRefusal,
  loadCalibrationSource,
  judgeExecutionProjection,
  type CalibrationReader,
} from './calibration-source.js';
import { ArtifactStore, type ArtifactRefusalCode } from './artifacts.js';
import type { BenchPlan } from './bench-plan.js';
import { judgedReplayAction } from './grade.js';
import {
  JudgeRefusalTally,
  runJudgeObservation,
  type JudgeAdmissionDeps,
  type JudgeObservationResult,
  type JudgeRefusalCode,
} from './judge-admission.js';
import {
  checkQualification,
  planJudgeCalibration,
  runCalibrationUnit,
  type CalibrationPlanCode,
} from './judge-calibration.js';
import {
  buildCandidateJudgeRequest,
  createCandidateBindingPort,
  type BindingRefusalCode,
} from './judge-request.js';
import { CANDIDATE_SEED_RECIPE } from './judging-policy.js';
import { readReplayHead } from './replay-head.js';
import { ReplayRefusal, type ReplayRefusalCode } from './replay.js';
import type { RunRuntime, RunRuntimeRefusal } from './run-runtime.js';
import type { JudgeCleanupCode } from './judge-exec.js';

type ChainCode =
  | CalibrationReuseRefusal['code']
  | JudgeRefusalCode
  | CalibrationPlanCode
  | BindingRefusalCode
  | ReplayRefusalCode
  | RunRuntimeRefusal['code']
  | 'labels_unbounded'
  | 'recovery_required';

export class JudgeChainRefusal extends Error {
  constructor(
    readonly code: ChainCode,
    readonly runtimeClosed = false,
    readonly detail?: RunRuntimeRefusal['detail'] | JudgePromptRefusalReason | ArtifactRefusalCode,
    readonly cleanupCode?: JudgeCleanupCode,
  ) {
    super(code);
    this.name = 'JudgeChainRefusal';
  }
}

function requireClean(
  result: JudgeObservationResult,
  failure: 'observations_invalid' | 'unqualified' = 'observations_invalid',
): void {
  if (result.status === 'refused')
    throw new JudgeChainRefusal(
      result.code,
      result.code === 'runtime_mismatch' || result.code === 'child_refused',
      // For this code the detail is a prompt reason or the prompt artifact's refusal code.
      result.code === 'prompt_refused'
        ? (result.detail as JudgePromptRefusalReason | ArtifactRefusalCode | undefined)
        : undefined,
      result.cleanupCode,
    );
  if (result.status === 'in_flight' || result.status === 'lost_claim')
    throw new JudgeChainRefusal('recovery_required');
  if (!result.result || result.result.outcome !== 'completed' || result.result.exclusions.length)
    throw new JudgeChainRefusal(failure);
}

export function createBenchJudgedChain(input: {
  runtime: RunRuntime;
  plan: BenchPlan;
  planHash: string;
  pack: Pack;
  artifacts: ArtifactStore;
  calibrationArtifactRoot?: string;
  signal: AbortSignal;
  now: () => Date;
  monotonic: () => number;
  replay: (runId: string) => Promise<unknown>;
}): (runId: string) => Promise<void> {
  const { runtime, plan, planHash, pack, artifacts, signal } = input;
  const document = plan.runtime;
  const bindings = createCandidateBindingPort(runtime.store, document?.judgingPolicy.familyMap);
  const calibration = new Map<string, { family: string; result: Promise<void> }>();
  const usedScratch = new Set<string>();
  /** Re-reads, qualifies and authenticates the pinned source; a source that no longer holds throws. */
  const requireSource = async (
    ...[experiment, eligibility]: Parameters<
      NonNullable<JudgeAdmissionDeps['validateCalibrationSource']>
    >
  ): Promise<void> => {
    const source = experiment.policy.calibrationSource;
    if (!source || canonicalJson(source) !== canonicalJson(plan.calibrationSource))
      throw new CalibrationReuseRefusal('source_choice_mismatch');
    if (!input.calibrationArtifactRoot)
      throw new CalibrationReuseRefusal('calibration_artifacts_required');
    const reader = runtime.judges as typeof runtime.judges & Partial<CalibrationReader>;
    if (!reader.readCalibrationSet)
      throw new CalibrationReuseRefusal('calibration_store_unavailable');
    const policy = document!.judgingPolicy;
    const target = {
      pack,
      unitId: source.scope.unitId,
      profile: document!.judge.profile,
      eligibility,
      map: policy.familyMap,
      judgeOptions: policy.judgeOptions,
      graderOptions: policy.graderOptions,
      corpusOptions: { ...policy.corpus, judge: policy.judgeOptions },
    };
    const planned = planJudgeCalibration(target);
    if (!planned.ok) throw new CalibrationReuseRefusal('qualification_input_invalid');
    const artifacts = await ArtifactStore.openReadOnly(input.calibrationArtifactRoot);
    try {
      await loadCalibrationSource(
        { readCalibrationSet: reader.readCalibrationSet.bind(reader) },
        {
          source,
          artifacts,
          target: {
            ...target,
            config: planned.plan.config,
            judgePolicyHash: plan.cohort.judge.policyHash!,
            bindingHash: plan.cohort.judge.bindingHash!,
            execution: judgeExecutionProjection(document!),
          },
        },
      );
    } finally {
      await artifacts.close();
    }
  };
  let admission: Promise<JudgeAdmissionDeps> | undefined;
  const depsFor = (experimentId: string) =>
    (admission ??= (async () => {
      let port;
      try {
        port = await runtime.judgePort(experimentId);
      } catch (error) {
        const { RunRuntimeRefusal } = await import('./run-runtime.js');
        if (error instanceof RunRuntimeRefusal)
          throw new JudgeChainRefusal(error.code, true, error.detail);
        throw error;
      }
      return {
        runs: runtime.store,
        judges: runtime.judges,
        bindings,
        port,
        artifacts,
        familyMap: document!.judgingPolicy.familyMap,
        usedScratch,
        now: input.now,
        monotonic: input.monotonic,
        validateCalibrationSource: async (...args) => {
          try {
            await requireSource(...args);
            return null;
          } catch (error) {
            if (error instanceof CalibrationReuseRefusal) return error.code;
            throw error;
          }
        },
      };
    })());
  return async (runId) => {
    if (!document) return;
    const { head } = await readReplayHead(runtime.store, runId, GRADER_VERSION);
    if (!head) return;
    const grade = await runtime.store.getGrade(
      runId,
      head.graderVersion,
      head.keyHash,
      head.replayIdentity,
    );
    if (grade?.status !== 'not_run' || grade.breakdown.coverage?.gradingStatus !== 'needs_judge')
      return;
    const run = await runtime.store.getRun(runId);
    if (!run || run.outcome !== 'succeeded' || !run.result || run.result.exclusions.length) return;
    const experiment = await runtime.store.getExperiment(run.experimentId);
    const contestantSlot = experiment?.policy.slots.find((s) => s.id === run.slotId);
    const slots = experiment?.policy.admission?.judgeSlots ?? [];
    const candidates = slots.filter((s) => s.kind === 'candidate' && s.targetSlotId === run.slotId);
    if (candidates.length === 0) return;
    if (!contestantSlot) throw new JudgeChainRefusal('observations_invalid');
    // Recovery wins over replay's generic invalid-pair refusal for an unfinished paid call.
    for (const slot of slots.filter((s) => s.kind === 'calibration' || candidates.includes(s))) {
      const row = await runtime.judges.getObservationBySlot(run.experimentId, slot.id);
      if (row && row.outcome === null && row.dispatchedAt !== null)
        throw new JudgeChainRefusal('recovery_required');
    }
    try {
      await input.replay(runId);
      return;
    } catch (error) {
      if (
        !(error instanceof ReplayRefusal) ||
        !error.judged ||
        judgedReplayAction(error.judged) !== 'approved_unsent_slots_only'
      )
        throw error;
    }
    const bound = await bindings.bind({ experimentId: run.experimentId, targetRunId: runId });
    if (!bound.ok) throw new JudgeChainRefusal(bound.code);
    const { binding } = bound;
    const eligibility = {
      contestant: {
        servedModel: binding.contestant.servedModel,
        cli: binding.cli,
        observedModels: [binding.contestant.servedModel],
      },
      packAuthorFamily: binding.packAuthorFamily,
    };
    const policy = document.judgingPolicy;
    const target = {
      pack,
      unitId: run.snapshot.unitId,
      profile: document.judge.profile,
      eligibility,
      map: policy.familyMap,
      judgeOptions: policy.judgeOptions,
      graderOptions: policy.graderOptions,
      corpusOptions: { ...policy.corpus, judge: policy.judgeOptions },
    };
    const planned = planJudgeCalibration(target);
    if (!planned.ok)
      throw new JudgeChainRefusal(
        planned.code,
        false,
        planned.code === 'prompt_refused'
          ? (planned.detail as JudgePromptRefusalReason)
          : undefined,
      );
    const context = planned.plan.basis.unit.context;
    if (
      sha256(canonicalJson({ context, seedRecipe: CANDIDATE_SEED_RECIPE })) !==
      plan.cohort.judge.bindingHash
    )
      throw new JudgeChainRefusal('context_mismatch');
    if (candidates.length !== 2 || new Set(candidates.map((s) => s.repeatIndex)).size !== 2)
      throw new JudgeChainRefusal('observations_invalid');
    if (candidates.some((s) => s.calibrationIdentity !== planned.plan.key))
      throw new JudgeChainRefusal('calibration_mismatch');
    const request = await buildCandidateJudgeRequest(bindings, {
      experimentId: run.experimentId,
      targetRunId: runId,
      context,
      seed: sha256(canonicalJson({ recipe: CANDIDATE_SEED_RECIPE, slotId: run.slotId })),
      runLabels: [run.id, run.slotId, ...policy.labels.additional],
      cellId: contestantSlot.cellId,
      tally: new JudgeRefusalTally(),
      map: policy.familyMap,
      options: policy.judgeOptions,
    });
    if (!request.ok)
      throw new JudgeChainRefusal(
        request.code,
        false,
        request.code === 'prompt_refused' ? request.reason : undefined,
      );
    const family = planned.plan.basis.identityEvidence.contestant.family;
    let memo = calibration.get(planned.plan.key);
    if (memo && memo.family !== family) {
      try {
        await memo.result;
      } catch (error) {
        // A family refusal is this contestant's alone; a reused source answers it as ineligible.
        const familyOnly =
          (error instanceof JudgeChainRefusal && error.code === 'family_excluded') ||
          (error instanceof CalibrationReuseRefusal && error.code === 'family_ineligible');
        if (!familyOnly) throw error;
        memo = undefined;
      }
    }
    let qualified = memo?.result;
    if (!qualified) {
      qualified = (async () => {
        const deps = await depsFor(run.experimentId);
        if (experiment?.policy.calibrationSource) {
          await requireSource(experiment, eligibility);
          return;
        }
        const report = await runCalibrationUnit(deps, {
          experimentId: run.experimentId,
          approvedPlanHash: planHash,
          plan: planned.plan,
          eligibility,
          signal,
        });
        if (report.refused) throw new JudgeChainRefusal('calibration_mismatch');
        for (const attempt of report.attempts) requireClean(attempt.result, 'unqualified');
        const qualification = await checkQualification(runtime.judges, {
          experimentId: run.experimentId,
          target,
          expectedKey: planned.plan.key,
        });
        if (!qualification.qualified) throw new JudgeChainRefusal('unqualified');
      })();
      calibration.set(planned.plan.key, { family, result: qualified });
    }
    await qualified;
    const deps = await depsFor(run.experimentId);
    for (const slot of [...candidates].sort((a, b) => a.repeatIndex - b.repeatIndex)) {
      requireClean(
        await runJudgeObservation(deps, {
          experimentId: run.experimentId,
          slotId: slot.id,
          approvedPlanHash: planHash,
          profile: document.judge.profile,
          built: request.built,
          items: request.items,
          rubricVersion: GRADER_VERSION,
          eligibility: request.eligibility,
          targetRunId: runId,
          signal,
        }),
      );
    }
    await input.replay(runId);
  };
}
