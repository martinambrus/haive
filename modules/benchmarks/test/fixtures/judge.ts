import { combineVerdicts, GRADER_VERSION, type CandidateGrade } from '../../src/graders/index.js';
/** Synthetic control verdicts, never observations of a real judge. */
export const controlJudge = {
  model: 'control-oracle',
  family: 'synthetic',
  promptSha256: '0'.repeat(64),
  rubricVersion: GRADER_VERSION,
};
export const oracleVerdicts = (grade: CandidateGrade, missing: string[] = []) =>
  grade.judgeItems.map((i) => ({
    criterionId: i.criterionId,
    verdict:
      i.penalty || missing.includes(i.criterionId)
        ? ('not_established' as const)
        : ('established' as const),
    judge: controlJudge,
  }));
export const withOracle = (grade: CandidateGrade, missing: string[] = []) =>
  combineVerdicts(grade, oracleVerdicts(grade, missing));
