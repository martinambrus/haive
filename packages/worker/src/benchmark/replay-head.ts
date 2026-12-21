import type { GradeSummary } from '@haive/module-benchmarks/store';
import { ReplayRefusal, type ReplayDeps } from './replay.js';
import { resolveGradeHead, GradeHeadAmbiguous } from '@haive/module-benchmarks/report';

export type ReplayHead = Pick<GradeSummary, 'graderVersion' | 'keyHash' | 'replayIdentity'>;
export const headIdentity = (head: ReplayHead | null): string | null =>
  head === null ? null : `${head.graderVersion}\0${head.keyHash}\0${head.replayIdentity}`;

export async function readReplayHead(
  store: ReplayDeps['store'],
  runId: string,
  graderVersion: string,
): Promise<{ head: ReplayHead | null; grades: GradeSummary[] }> {
  const grades: GradeSummary[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.listGrades(runId, { limit: 100, cursor });
    grades.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  let first: GradeSummary | null;
  try {
    first = resolveGradeHead(grades, graderVersion);
  } catch (error) {
    if (error instanceof GradeHeadAmbiguous) throw new ReplayRefusal('grade_head_ambiguous');
    throw error;
  }
  return {
    head: first
      ? {
          graderVersion: first.graderVersion,
          keyHash: first.keyHash,
          replayIdentity: first.replayIdentity,
        }
      : null,
    grades,
  };
}

export async function assertReplayHead(
  store: ReplayDeps['store'],
  runId: string,
  version: string,
  expected: ReplayHead | null,
): Promise<void> {
  const { head } = await readReplayHead(store, runId, version);
  if (headIdentity(head) !== headIdentity(expected)) throw new ReplayRefusal('grade_head_changed');
}
