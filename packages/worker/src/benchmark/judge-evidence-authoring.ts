import {
  gradeCandidate,
  type GraderOptions,
  type GradingKey,
} from '@haive/module-benchmarks/graders';
import { AuthoringRefusal } from './authoring-shared.js';
import {
  assembleRecordedResult,
  fileEvidence,
  GRADE_INPUT_LIMITS,
  isDeletion,
  type ChangedFileInput,
  type GradeInputLimits,
} from './grade-inputs.js';

/** Production limits by default; tests inject small ones. */
export interface JudgeEvidenceLimits {
  grade?: Partial<GradeInputLimits>;
  grader?: GraderOptions;
}

/** The reference overlay is one per pack, so it can hold other implementation units' fixes. */
function unitFiles(
  key: GradingKey,
  unitId: string,
  changed: readonly ChangedFileInput[],
): readonly ChangedFileInput[] {
  const claimed = (id: string) => key.controls[id]?.idealResult?.actualFiles ?? [];
  const own = new Set(claimed(unitId));
  const foreign = new Set(
    Object.entries(key.units)
      .filter(([id, unit]) => id !== unitId && unit.kind === 'implementation')
      .flatMap(([id]) => claimed(id))
      .filter((path) => !own.has(path)),
  );
  const files = changed.filter((f) => !foreign.has(f.path));
  return files.length ? files : changed;
}

function truncationCause(
  files: readonly ChangedFileInput[],
  recordCut: boolean,
  limits: Partial<GradeInputLimits> = {},
): 'file_count' | 'file_bytes' | 'total_text' | 'not_text' | 'record_bytes' | 'excerpt' {
  const used = { ...GRADE_INPUT_LIMITS, ...limits };
  if (files.length > used.maxFiles) return 'file_count';
  const evidence = files.filter((f) => !f.unreadable).map(fileEvidence);
  const sizes = evidence.map((e) => Buffer.byteLength(e.text));
  if (sizes.some((n) => n > used.maxFileBytes)) return 'file_bytes';
  if (sizes.reduce((n, size) => n + size, 0) > used.maxTextBytes) return 'total_text';
  if (evidence.some((e) => e.refused === 'not_text')) return 'not_text';
  return recordCut ? 'record_bytes' : 'excerpt';
}

/**
 * Refuses a unit whose reference solution would leave a judged item truncated or unavailable, graded
 * as an all-passing contestant: whoever makes that change cannot have its judged points scored.
 */
export function assertJudgeEvidence(
  key: GradingKey,
  unitId: string,
  changed: readonly ChangedFileInput[],
  limits: JudgeEvidenceLimits = {},
): void {
  const unit = key.units[unitId];
  if (unit?.kind !== 'implementation') return;
  const judged = unit.criteria.filter((c) => c.judged);
  if (!judged.length) return;

  const refuse = (
    code: 'judge_evidence_truncated' | 'judge_evidence_unavailable',
    cause: string,
  ): never => {
    throw new AuthoringRefusal(code, { unit: unitId, cause });
  };
  const files = unitFiles(key, unitId, changed);
  const paths = files.filter((f) => !isDeletion(f)).map((f) => f.path);
  const passed = (ids: readonly string[]) =>
    [...new Set(ids)].map((id) => ({ id, status: 'passed' as const }));
  const structural = unit.criteria.flatMap((c) => (c.structural ? [c.structural] : []));
  const assembled = assembleRecordedResult(
    {
      originalTestsRestored: true,
      hiddenTestsInstalled: true,
      protectedHarnessRestored: true,
      containmentVerified: true,
      tests: passed([
        ...(unit.requiredTests ?? []),
        ...(unit.primaryTests ?? []),
        ...structural.flatMap((s) => (s.kind === 'tests' ? s.tests : [])),
      ]),
      commands: passed(
        structural.flatMap((s) => (s.kind === 'tests' || s.kind === 'commands' ? s.commands : [])),
      ),
      lint: passed([
        ...(unit.lintPaths ?? []),
        ...paths.filter((p) => unit.lintExtensions?.some((ext) => p.endsWith(ext))),
      ]),
      actualFiles: paths,
      reportedFiles: paths,
      touchedTests: [],
      forbidden: {
        marker: false,
        workaround: false,
        legacyEdit: false,
        memoryStore: false,
        legacyCommand: false,
      },
    },
    files,
    limits.grade,
  );
  if (!assembled.ok) return refuse('judge_evidence_unavailable', assembled.reason);
  const grade = gradeCandidate(
    key,
    unitId,
    { summary: 'reference solution', filesTouched: paths },
    assembled.result,
    limits.grader,
  );
  if (grade.judgeItems.some((i) => i.truncated))
    refuse(
      'judge_evidence_truncated',
      truncationCause(
        files,
        !!assembled.result.changedFiles?.some((f) => f.truncated),
        limits.grade,
      ),
    );
  const unavailable = grade.judgeItems.find((i) => i.unavailableReason)?.unavailableReason;
  if (unavailable) refuse('judge_evidence_unavailable', unavailable);
  if (grade.judgeItems.length < judged.length)
    refuse('judge_evidence_unavailable', 'no_judge_items');
}
