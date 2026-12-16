import type { Pack } from '../contracts.js';
import { checkPackCaptureReadiness } from '../pack-admission.js';
import { canonicalJson, parseStrictJson } from '../pack-codec.js';
import {
  hardestTwo,
  combineVerdicts,
  GRADER_VERSION,
  type CandidateGrade,
  readGradingKey,
  unitOf,
  sourceFields,
  type GraderOptions,
  type GradingKey,
} from './common.js';
import { gradeTriage } from './triage.js';
import { gradePlan } from './plan.js';
import { gradeReview } from './review.js';
import { gradeImplementation } from './implementation.js';
export * from './common.js';
export * from './triage.js';
export * from './plan.js';
export * from './review.js';
export * from './implementation.js';

export function gradeCandidate(
  key: GradingKey,
  unitId: string,
  output: unknown,
  recorded?: unknown,
  options: GraderOptions = {},
) {
  switch (unitOf(key, unitId).kind) {
    case 'triage':
      return gradeTriage(key, unitId, output, options);
    case 'plan':
      return gradePlan(key, unitId, output, options);
    case 'review':
      return gradeReview(key, unitId, output, options);
    case 'implementation':
      return gradeImplementation(key, unitId, output, recorded, options);
  }
}
/** Proves semantic grader controls, independent of capture/runtime readiness.
 * These synthetic verifier inputs establish grading, not execution authenticity. */
const sameIds = (actual: string[] | undefined, declared: string[]) =>
  !!actual && actual.length === declared.length && declared.every((id) => actual.includes(id));
export function checkPackGraderReadiness(pack: Pack, options: GraderOptions = {}) {
  const capture = checkPackCaptureReadiness(pack);
  let key: GradingKey;
  try {
    key = readGradingKey(pack);
  } catch {
    return {
      graderReady: false,
      runnable: false,
      captureIssues: capture.issues,
      keyIssues: [
        'Invalid grading key: every criterion needs structural evidence or a nonempty judged fact',
      ],
      units: [],
    };
  }
  // Synthetic oracle assertions test the rubric contract. These are never model
  // observations and must not be stored as contestant judge verdicts.
  const oracle = (grade: CandidateGrade, omitted: string[] = []) =>
    combineVerdicts(
      grade,
      grade.judgeItems.map((i) => ({
        criterionId: i.criterionId,
        verdict:
          i.penalty || omitted.includes(i.criterionId)
            ? ('not_established' as const)
            : ('established' as const),
        judge: {
          model: 'readiness-oracle',
          family: 'synthetic-control',
          promptSha256: '0'.repeat(64),
          rubricVersion: GRADER_VERSION,
        },
      })),
    );
  const ideals = parseStrictJson(pack.objects.get(pack.manifest.key.ideals.sha256)!) as Record<
    string,
    unknown
  >;
  const units = Object.entries(key.units).map(([unitId, unit]) => {
    const control = key.controls[unitId]!;
    const omitted = hardestTwo(unit);
    const idealGrade = gradeCandidate(key, unitId, ideals[unitId], control.idealResult, options);
    const idealFinal = oracle(idealGrade);
    const ideal = idealFinal.score;
    // Witnesses may cite the recorded result's trusted file text under the implementation
    // grader's own labels.
    const source = new Map(
      [
        ...sourceFields(ideals[unitId]),
        ...sourceFields(control.idealResult?.changedFiles ?? [], '$trusted.changedFiles'),
      ].map((f) => [f.field, f.text]),
    );
    const evidence = control.coverage.judgeEvidence;
    // Witnesses are authored corpus evidence, never automatic semantic verdicts.
    // Verify full original fields as well as each fact's targeted fragment.
    const idealEvidenceValid = unit.criteria
      .filter((c) => c.judged)
      .every((c) => {
        const item = idealGrade.judgeItems.find((i) => i.criterionId === c.id);
        return (
          item &&
          !item.truncated &&
          item.excerpt.trim().length > 0 &&
          evidence[c.id]?.length &&
          evidence[c.id]!.every((w) => {
            const original = source.get(w.field);
            const span = item.fields.find((f) => f.field === w.field);
            return (
              original?.includes(w.text) &&
              span &&
              span.sourceEndByte === Buffer.byteLength(original) &&
              Buffer.from(item.excerpt)
                .subarray(span.excerptStartByte, span.excerptEndByte)
                .toString() === original
            );
          })
        );
      });
    const emptyGrade = gradeCandidate(
      key,
      unitId,
      control.coverage.empty.answer,
      control.coverage.empty.result,
      options,
    );
    const empty = emptyGrade.score;
    // The declared coverage vectors are checked against the actual grades, as the
    // hardest control's is below.
    const coverageMatches =
      sameIds(
        idealFinal.coverage?.matched as string[] | undefined,
        control.coverage.ideal.expectedCovered,
      ) &&
      sameIds(
        emptyGrade.coverage?.matched as string[] | undefined,
        control.coverage.empty.expectedCovered,
      );
    const hardGrade = gradeCandidate(
      key,
      unitId,
      control.hardestOutput,
      control.hardestResult,
      options,
    );
    const hard = oracle(
      hardGrade,
      unit.criteria
        .filter((c) => !c.penalty && !control.coverage.hardTrapMiss.expectedCovered.includes(c.id))
        .map((c) => c.id),
    );
    const hardEvidenceValid = unit.criteria
      .filter((c) => c.judged && !c.penalty)
      .every((c) => {
        const item = hardGrade.judgeItems.find((i) => i.criterionId === c.id);
        if (omitted.includes(c.id)) {
          // A failed structural gate already proves an omission. Otherwise all
          // authored fact witnesses must actually be absent from the real excerpt.
          return (
            !item ||
            (!item.truncated && evidence[c.id]?.every((w) => !item.excerpt.includes(w.text)))
          );
        }
        if (!control.coverage.hardTrapMiss.expectedCovered.includes(c.id)) return true;
        return (
          item && !item.truncated && evidence[c.id]?.every((w) => item.excerpt.includes(w.text))
        );
      });
    const matched = hard.coverage?.matched as string[] | undefined;
    // A non-fix control can also lose dependent secondary criteria. Check the
    // entire authored vector, while proving both derived hardest criteria absent.
    const correctOmissions =
      omitted.every((id) => control.omitted.includes(id) && !matched?.includes(id)) &&
      control.coverage.hardTrapMiss.expectedCovered.every((id) => matched?.includes(id)) &&
      matched?.every((id) => control.coverage.hardTrapMiss.expectedCovered.includes(id)) &&
      control.omitted.every((id) => omitted.includes(id));
    const idealAnswerMatches =
      canonicalJson(control.coverage.ideal.answer) === canonicalJson(ideals[unitId]);
    const weightsMatch =
      canonicalJson(control.coverage.weights) ===
      canonicalJson(
        Object.fromEntries(unit.criteria.filter((c) => !c.penalty).map((c) => [c.id, c.weight])),
      );
    return {
      unitId,
      ideal,
      empty,
      hardestTwo: hard.score,
      omitted,
      idealEvidenceValid: !!idealEvidenceValid,
      hardEvidenceValid: !!hardEvidenceValid,
      ready:
        !!idealEvidenceValid &&
        !!hardEvidenceValid &&
        idealAnswerMatches &&
        weightsMatch &&
        coverageMatches &&
        ideal === control.coverage.ideal.expectedScore &&
        empty === control.coverage.empty.expectedScore &&
        hard.score === control.coverage.hardTrapMiss.expectedScore &&
        ideal === 100 &&
        empty === 0 &&
        hard.score !== null &&
        hard.score > 0 &&
        hard.score < 100 &&
        correctOmissions,
    };
  });
  const graderReady = units.every((u) => u.ready);
  return {
    graderReady,
    runnable: graderReady && capture.runnable,
    captureIssues: capture.issues,
    units,
  };
}
