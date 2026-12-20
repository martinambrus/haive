import { and, eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { claimResumeSchema, type SprintClaimAdmission } from '@haive/shared/task-claims';

export interface ClaimDropEvidence {
  parkId: string;
  baseCommit: string;
  releases: { outcome: string; landedCommit: string | null; landedBase: string | null }[];
}

/** Host receipts, bound to the current plan generation. The display projection
 * contains neither foreign task ids nor holder tenure timestamps. */
export async function readSuppliedClaimDrops(
  db: Database,
  taskId: string,
  plannerStepId: string,
): Promise<Map<string, ClaimDropEvidence>> {
  const proofs = new Map<string, ClaimDropEvidence>();
  const source = await db.query.taskSteps.findFirst({
    where: and(eq(schema.taskSteps.id, plannerStepId), eq(schema.taskSteps.taskId, taskId)),
  });
  const admission = (source?.output as { claimAdmission?: SprintClaimAdmission } | null)
    ?.claimAdmission;
  if (
    !source ||
    source.status !== 'done' ||
    admission?.state !== 'verified' ||
    admission.sourceGeneration !== source.rerunGeneration
  )
    return proofs;
  const parks = await db
    .select()
    .from(schema.taskClaimParks)
    .where(
      and(
        eq(schema.taskClaimParks.waiterTaskId, taskId),
        eq(schema.taskClaimParks.state, 'released'),
        eq(schema.taskClaimParks.planningGeneration, admission.planningGeneration),
      ),
    );
  for (const park of parks) {
    const parsed = claimResumeSchema.safeParse(park.resumeState);
    if (!parsed.success) continue;
    const journal = parsed.data;
    if (
      !journal.applied ||
      journal.source.plannerStepId !== plannerStepId ||
      journal.source.plannerGeneration !== source.rerunGeneration ||
      journal.merge.status !== 'merged' ||
      !journal.baseCommit
    )
      continue;
    for (const decision of journal.revisit.decision!.decisions) {
      if (decision.action !== 'drop' || decision.disposition !== 'supplied_by_holder') continue;
      proofs.set(decision.unitKey, {
        parkId: park.id,
        baseCommit: journal.baseCommit,
        releases: journal.releaseSet.map(({ outcome, landedCommit, landedBase }) => ({
          outcome,
          landedCommit,
          landedBase,
        })),
      });
    }
  }
  return proofs;
}
