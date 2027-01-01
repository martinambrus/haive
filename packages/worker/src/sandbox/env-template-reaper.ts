import { toolFailureDetails } from '../tool-output-error.js';
import { eq, inArray, isNotNull } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { logger } from '@haive/shared';
import { pinsEnvTemplateAtBoot } from '../step-engine/steps/env-replicate/_shared.js';
import { defaultDockerRunner, type DockerRunner } from './docker-runner.js';

// Leave the 'ready' Dockerfile hash cache intact, even for unlinked rows.
const REAPABLE_STATUSES = ['pending', 'building', 'failed'] as const;

export interface EnvTemplateCandidate {
  id: string;
  imageRef: string | null;
}

/** Select non-ready templates with no task that pins them at boot. */
export function selectOrphanEnvTemplates(
  candidates: EnvTemplateCandidate[],
  liveTemplateIds: ReadonlySet<string>,
): EnvTemplateCandidate[] {
  return candidates.filter((c) => !liveTemplateIds.has(c.id));
}

/** At boot, reap non-ready templates that are unlinked or linked only by
 *  completed or cancelled tasks. Failed tasks keep their templates for Retry.
 *  Remove each image best-effort (by tag, else by id) unless a ready template
 *  uses it, then delete the row. Return the number of rows reaped. */
export async function reapOrphanEnvTemplates(
  db: Database,
  runner: DockerRunner = defaultDockerRunner,
): Promise<number> {
  const candidates = await db
    .select({
      id: schema.envTemplates.id,
      imageTag: schema.envTemplates.imageTag,
      builtImageId: schema.envTemplates.builtImageId,
    })
    .from(schema.envTemplates)
    .where(inArray(schema.envTemplates.status, [...REAPABLE_STATUSES]));
  if (candidates.length === 0) return 0;

  // Retry resumes at the failed step, which can still need a template that never built.
  const refs = await db
    .select({ envTemplateId: schema.tasks.envTemplateId, status: schema.tasks.status })
    .from(schema.tasks)
    .where(isNotNull(schema.tasks.envTemplateId));
  const liveTemplateIds = new Set<string>();
  for (const ref of refs) {
    if (ref.envTemplateId && pinsEnvTemplateAtBoot(ref.status))
      liveTemplateIds.add(ref.envTemplateId);
  }

  // Image refs a 'ready' template still uses — never remove these even if an
  // orphan row happens to point at the same image.
  const readyRows = await db
    .select({
      imageTag: schema.envTemplates.imageTag,
      builtImageId: schema.envTemplates.builtImageId,
    })
    .from(schema.envTemplates)
    .where(eq(schema.envTemplates.status, 'ready'));
  const protectedRefs = new Set<string>();
  for (const r of readyRows) {
    if (r.imageTag) protectedRefs.add(r.imageTag);
    if (r.builtImageId) protectedRefs.add(r.builtImageId);
  }

  const orphans = selectOrphanEnvTemplates(
    candidates.map((c) => ({ id: c.id, imageRef: c.imageTag ?? c.builtImageId })),
    liveTemplateIds,
  );
  if (orphans.length === 0) return 0;

  let reaped = 0;
  for (const o of orphans) {
    try {
      if (o.imageRef && !protectedRefs.has(o.imageRef)) {
        const rm = await runner.remove(o.imageRef);
        if (!rm.ok) {
          logger.warn(
            { envTemplateId: o.id, imageRef: o.imageRef, ...toolFailureDetails(rm) },
            'orphan env image removal failed (left in place)',
          );
        }
      }
      await db.delete(schema.envTemplates).where(eq(schema.envTemplates.id, o.id));
      reaped += 1;
    } catch (err) {
      logger.warn({ err, envTemplateId: o.id }, 'orphan env template reap failed');
    }
  }
  if (reaped > 0) {
    logger.info({ reaped, candidates: candidates.length }, 'orphan env templates reaped');
  }
  return reaped;
}
