import type { Pack } from '../contracts.js';
import { checkPackCaptureReadiness } from '../pack-admission.js';
import { canonicalJson, parseStrictJson } from '../pack-codec.js';
import {
  hardestTwo,
  readGradingKey,
  unitOf,
  type GraderOptions,
  type GradingKey,
} from './common.js';
import { gradeTriage } from './triage.js';
import { gradePlan } from './plan.js';
import { gradeReview } from './review.js';
import { gradeImplementation } from './implementation.js';
export * from './common.js';
export * from './answer-key.js';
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
export function checkPackGraderReadiness(pack: Pack, options: GraderOptions = {}) {
  const key = readGradingKey(pack);
  const ideals = parseStrictJson(pack.objects.get(pack.manifest.key.ideals.sha256)!) as Record<
    string,
    unknown
  >;
  const units = Object.entries(key.units).map(([unitId, unit]) => {
    const control = key.controls[unitId]!;
    const omitted = hardestTwo(unit);
    const ideal = gradeCandidate(key, unitId, ideals[unitId], control.idealResult, options).score;
    const empty = gradeCandidate(
      key,
      unitId,
      control.coverage.empty.answer,
      control.coverage.empty.result,
      options,
    ).score;
    const hard = gradeCandidate(key, unitId, control.hardestOutput, control.hardestResult, options);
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
      canonicalJson(Object.fromEntries(unit.criteria.map((c) => [c.id, c.weight])));
    return {
      unitId,
      ideal,
      empty,
      hardestTwo: hard.score,
      omitted,
      ready:
        idealAnswerMatches &&
        weightsMatch &&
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
  const capture = checkPackCaptureReadiness(pack);
  return {
    graderReady,
    runnable: graderReady && capture.runnable,
    captureIssues: capture.issues,
    units,
  };
}
