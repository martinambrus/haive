import type { GradeSummary } from './store.js';

export type GradeHead = Pick<GradeSummary, 'graderVersion' | 'keyHash' | 'replayIdentity'>;
export const gradeHeadIdentity = (head: GradeHead | null): string | null =>
  head === null ? null : `${head.graderVersion}\0${head.keyHash}\0${head.replayIdentity}`;

export class GradeHeadAmbiguous extends Error {
  readonly code = 'grade_head_ambiguous';
  constructor() {
    super('grade_head_ambiguous');
  }
}

/** Shared replay/report rule: supersession crosses grader versions and keys.
 * Callers supply one run's complete, bounded lineage, never a page of heads. */
export function resolveGradeHead<T extends GradeSummary>(
  grades: readonly T[],
  version: string,
): T | null {
  const superseded = new Set(
    grades
      .filter((g) => g.supersededGraderVersion !== null)
      .map((g) =>
        gradeHeadIdentity({
          graderVersion: g.supersededGraderVersion!,
          keyHash: g.supersededKeyHash!,
          replayIdentity: g.supersededReplayIdentity!,
        }),
      ),
  );
  const current = grades.filter(
    (g) => g.graderVersion === version && !superseded.has(gradeHeadIdentity(g)),
  );
  if (
    current.length > 1 ||
    (current.length === 0 && grades.some((g) => g.graderVersion === version))
  )
    throw new GradeHeadAmbiguous();
  return current[0] ?? null;
}
