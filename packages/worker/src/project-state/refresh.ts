import { checkoutMissing, type NamedCheckout } from '../repo/checkout-head.js';
import { and, asc, eq, isNotNull, lt, or, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { logger } from '@haive/shared';
import { safeErrorMessage } from '@haive/shared/logger';
import { readRenderContextColumn } from '@haive/shared/project-state';
import { GitOperationUnreadableError, gitOperationInProgress } from '../repo/git-operation.js';
import { syncProjectStateFromCheckout } from './sync.js';
import {
  ProjectStateCheckoutHeldError,
  ProjectStateCheckoutUnavailableError,
  ProjectStateMovedError,
  ProjectStateRecoveryHeldError,
  recoverProjectStateWrite,
  writeProjectStateColumn,
} from './write.js';
import { withProjectStateTurn } from './turn.js';

const SWEEP_BATCH = 25;

const NOT_WRITTEN = {
  unavailable:
    'the repository checkout is preparing or in use by another operation; nothing was written. The record is written again once it is ready.',
  deferred: 'an onboarding, an upgrade or a reset holds the checkout',
  superseded: 'the repository changed while its record was being read',
  missing:
    "the repository's checkout directory is missing; nothing was written. The record is written again once it is back.",
} as const;

async function setOutboxError(
  db: Database,
  repositoryId: string,
  message: string,
  onlyIfDirty = false,
): Promise<void> {
  await db
    .update(schema.projectStateOutbox)
    .set({ lastError: message.slice(0, 500), updatedAt: new Date() })
    .where(
      and(
        eq(schema.projectStateOutbox.repositoryId, repositoryId),
        onlyIfDirty
          ? lt(schema.projectStateOutbox.writtenRevision, schema.projectStateOutbox.revision)
          : undefined,
        sql`${schema.projectStateOutbox.lastError} IS DISTINCT FROM ${message.slice(0, 500)}`,
      ),
    );
}

/** A row the sweep could not write goes to the back of the queue, so rows that stay stuck cannot
 *  starve the rest of the batch. */
async function touchOutbox(db: Database, repositoryId: string): Promise<void> {
  await db
    .update(schema.projectStateOutbox)
    .set({ updatedAt: new Date() })
    .where(eq(schema.projectStateOutbox.repositoryId, repositoryId));
}

/** Marks every repository holding a render context dirty, so the first sweep after a boot brings the
 *  record up to date with whatever a release now writes. A row still dirty is left as it is. */
export async function markProjectStatesDirtyAtBoot(db: Database): Promise<void> {
  await db.execute(sql`
    INSERT INTO project_state_outbox (repository_id, revision, written_revision, updated_at)
    SELECT id, 1, 0, now() FROM repositories WHERE render_context IS NOT NULL
    ON CONFLICT (repository_id) DO UPDATE
      SET revision = project_state_outbox.revision + 1, last_error = NULL, updated_at = now()
      WHERE project_state_outbox.written_revision >= project_state_outbox.revision
  `);
}

export type ProjectStateRefreshOutcome =
  | { outcome: 'written' | 'missing' | 'absent' | 'superseded' }
  | {
      outcome: 'held';
      reason: 'git_operation' | 'recovery' | 'checkout' | 'sync';
      code?: 'write_pending' | 'git_operation';
      detail?: string;
    }
  | { outcome: 'blocked'; code: 'unowned_malformed_rtk'; file: string }
  | { outcome: 'refused'; reason: 'record' | 'context' };

/** Compatibility for callers which accept a stable writer blockage as a completed refresh. */
export async function refreshProjectState(
  db: Database,
  repositoryId: string,
  expectedCheckout?: NamedCheckout,
): Promise<boolean> {
  const { outcome } = await refreshProjectStateOutcome(db, repositoryId, expectedCheckout);
  return outcome === 'written' || outcome === 'blocked';
}

/** Runs in the repository's turn, since its recovery would undo a push's live journal. */
export function refreshProjectStateOutcome(
  db: Database,
  repositoryId: string,
  expectedCheckout?: NamedCheckout,
  /** A private recovery replacement, before it is published under the rebuild's task fence. */
  replacementPath?: string,
): Promise<ProjectStateRefreshOutcome> {
  const run = () => refreshInTurn(db, repositoryId, expectedCheckout, replacementPath);
  // The rebuild writes its replacement inside the publication transaction, where no turn may wait.
  return replacementPath === undefined ? withProjectStateTurn(repositoryId, run) : run();
}

async function refreshInTurn(
  db: Database,
  repositoryId: string,
  expectedCheckout: NamedCheckout | undefined,
  replacementPath: string | undefined,
): Promise<ProjectStateRefreshOutcome> {
  const [repo] = await db
    .select({
      storagePath: schema.repositories.storagePath,
      localPath: schema.repositories.localPath,
    })
    .from(schema.repositories)
    .where(eq(schema.repositories.id, repositoryId))
    .limit(1);
  const repoPath = replacementPath ?? repo?.storagePath ?? repo?.localPath ?? null;
  if (!repoPath) return { outcome: 'absent' };
  // The row stays dirty: that is the signal to write the record once the checkout is back.
  if (await checkoutMissing(repoPath)) {
    await setOutboxError(db, repositoryId, NOT_WRITTEN.missing, true);
    return { outcome: 'missing' };
  }
  try {
    if (await gitOperationInProgress(repoPath)) return { outcome: 'held', reason: 'git_operation' };
    await recoverProjectStateWrite(db, repositoryId, repoPath, expectedCheckout);
  } catch (err) {
    if (replacementPath !== undefined && err instanceof GitOperationUnreadableError) throw err;
    if (
      err instanceof ProjectStateRecoveryHeldError ||
      err instanceof GitOperationUnreadableError
    ) {
      await setOutboxError(db, repositoryId, err.message);
      return { outcome: 'held', reason: 'recovery' };
    }
    if (err instanceof ProjectStateCheckoutHeldError) {
      // Operational metadata only: a refused writer must not change revisions, intent or state.
      await setOutboxError(
        db,
        repositoryId,
        err instanceof ProjectStateCheckoutUnavailableError
          ? NOT_WRITTEN.unavailable
          : NOT_WRITTEN.deferred,
        true,
      );
      return { outcome: 'held', reason: 'checkout' };
    }
    if (err instanceof ProjectStateMovedError) return { outcome: 'superseded' };
    throw err;
  }
  const synced = await syncProjectStateFromCheckout(db, {
    repositoryId,
    repoPath,
    refuseDuringGitOperation: true,
    expectedCheckout,
  });
  if (synced.outcome === 'held' && synced.code === 'checkout_unavailable') {
    await setOutboxError(db, repositoryId, NOT_WRITTEN.unavailable, true);
    return { outcome: 'held', reason: 'checkout' };
  }
  if (synced.outcome === 'held')
    return {
      outcome: 'held',
      reason: 'sync',
      ...(synced.code && synced.code !== 'checkout_unavailable' ? { code: synced.code } : {}),
      ...(synced.reason ? { detail: synced.reason.slice(0, 500) } : {}),
    };
  if (synced.outcome === 'refused') {
    await setOutboxError(db, repositoryId, synced.reason ?? 'the checkout record was refused');
    return { outcome: 'refused', reason: 'record' };
  }
  if (synced.outcome === 'deferred' || synced.outcome === 'superseded') {
    await setOutboxError(db, repositoryId, NOT_WRITTEN[synced.outcome]);
    return synced.outcome === 'superseded'
      ? { outcome: 'superseded' }
      : { outcome: 'held', reason: 'checkout' };
  }

  const [after] = await db
    .select({
      renderContext: schema.repositories.renderContext,
      onboardingResetAt: schema.repositories.onboardingResetAt,
    })
    .from(schema.repositories)
    .where(eq(schema.repositories.id, repositoryId))
    .limit(1);
  const read = readRenderContextColumn(after?.renderContext ?? null);
  if (read.kind === 'absent') return { outcome: 'absent' };
  if (read.kind === 'refused') {
    await setOutboxError(
      db,
      repositoryId,
      `the render context is not valid: ${read.problems.join('; ')}`,
    );
    return { outcome: 'refused', reason: 'context' };
  }
  try {
    const written = await writeProjectStateColumn(db, {
      repositoryId,
      repoPath,
      column: read.column,
      expectedColumns: [after!.renderContext],
      expectedResetAt: after!.onboardingResetAt,
      keepColumnOnFailure: true,
      refuseDuringGitOperation: true,
      expectedCheckout,
      refuseWhileHeld: true,
      discardWriteIntentOnFailure: replacementPath !== undefined,
    });
    if (written?.blocked) return { outcome: 'blocked', ...written.blocked };
  } catch (err) {
    if (err instanceof ProjectStateCheckoutHeldError) {
      // Operational metadata only: a refused writer must not change revisions, intent or state.
      await setOutboxError(
        db,
        repositoryId,
        err instanceof ProjectStateCheckoutUnavailableError
          ? NOT_WRITTEN.unavailable
          : NOT_WRITTEN.deferred,
        true,
      );
      return { outcome: 'held', reason: 'checkout' };
    }
    if (err instanceof ProjectStateMovedError) return { outcome: 'superseded' };
    throw err;
  }
  // Refresh owns only the record. A deferred upgrade has already released its checkout by the
  // time this runs, so retirement waits for the next 02 or 12 and its normal guards and staging.
  return { outcome: 'written' };
}

export type ProjectStateSweepOutcome =
  ProjectStateRefreshOutcome | { outcome: 'error'; detail: string };

/** Rewrites the record of each repository whose outbox row is dirty. Writes only; the commit is
 *  whoever commits the repository. A refused, deferred or superseded sync writes nothing and keeps
 *  the row dirty with its reason, and a record that moved under the write waits for the next tick. */
export async function sweepDirtyProjectStates(
  db: Database,
  /** Optional diagnostics sink: captures this attempt without retrying a writer to inspect it. */
  outcomes?: Map<string, ProjectStateSweepOutcome>,
): Promise<number> {
  const dirty = await db
    .select({ repositoryId: schema.projectStateOutbox.repositoryId })
    .from(schema.projectStateOutbox)
    .innerJoin(
      schema.repositories,
      eq(schema.repositories.id, schema.projectStateOutbox.repositoryId),
    )
    .where(
      and(
        or(
          lt(schema.projectStateOutbox.writtenRevision, schema.projectStateOutbox.revision),
          isNotNull(schema.projectStateOutbox.rulesReconcileIntent),
        ),
        or(
          isNotNull(schema.repositories.renderContext),
          isNotNull(schema.projectStateOutbox.writeIntent),
          isNotNull(schema.projectStateOutbox.rulesReconcileIntent),
        ),
      ),
    )
    .orderBy(asc(schema.projectStateOutbox.updatedAt))
    .limit(SWEEP_BATCH);
  let written = 0;
  for (const { repositoryId } of dirty) {
    try {
      const result = await refreshProjectStateOutcome(db, repositoryId);
      outcomes?.set(repositoryId, result);
      if (result.outcome === 'written' || result.outcome === 'blocked') written++;
      else await touchOutbox(db, repositoryId);
    } catch (err) {
      outcomes?.set(repositoryId, {
        outcome: 'error',
        detail: safeErrorMessage(err).slice(0, 500),
      });
      logger.warn({ err, repositoryId }, 'dirty project state refresh failed');
      await setOutboxError(db, repositoryId, safeErrorMessage(err)).catch(() => undefined);
      await touchOutbox(db, repositoryId).catch(() => undefined);
    }
  }
  return written;
}
