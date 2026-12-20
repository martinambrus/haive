import type { GradeSummary } from '@haive/module-benchmarks/store';
import { ReplayRefusal, type ReplayDeps } from './replay.js';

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
  const superseded = new Set(
    grades
      .filter((g) => g.supersededGraderVersion !== null)
      .map((g) =>
        headIdentity({
          graderVersion: g.supersededGraderVersion!,
          keyHash: g.supersededKeyHash!,
          replayIdentity: g.supersededReplayIdentity!,
        }),
      ),
  );
  const current = grades.filter(
    (g) => g.graderVersion === graderVersion && !superseded.has(headIdentity(g)),
  );
  if (
    current.length > 1 ||
    (current.length === 0 && grades.some((g) => g.graderVersion === graderVersion))
  )
    throw new ReplayRefusal('grade_head_ambiguous');
  const first = current[0];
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
