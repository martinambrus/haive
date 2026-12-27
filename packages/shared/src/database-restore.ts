import { TERMINAL_TASK_STATUSES } from './task-fence.js';
import type { RuntimeEnsureResult } from './constants/index.js';
import { and, desc, eq, sql } from 'drizzle-orm';
import { schema, type Database, type DbTx } from '@haive/database';

/** A task event for every restore a DDEV database is owed, and for every one it got. The latest says
 *  whether the task's database holds what the task had. */
export const RESTORE_EVENT = 'ddev.database.restore';

// Decisions are history only. A refusal must never supersede a restore receipt.
export const RESTORE_RESOLUTION_EVENT = 'ddev.database.restore_resolution';
export const STOPPED_RUNNER_RESTORE_MESSAGE =
  'The runner is stopped. To start it, reload the task page and open an access panel (choose “Show URLs” or “Show connection” if it is collapsed), or choose “Try again” if the panel shows an error. You can also choose “Retry” on a failed step that starts DDEV. Then retry recovery if still needed.';

type RefusalReason = NonNullable<RuntimeEnsureResult['restoreRefusal']>['reason'];
const refusalMessages: Record<RefusalReason, string> = {
  busy: 'DDEV was busy or unavailable. Check the runner and retry when it is idle.',
  runner_stopped: STOPPED_RUNNER_RESTORE_MESSAGE,
  'probe-unknown': 'Haive could not verify the runner or database. Check DDEV and retry.',
  'foreign-runner': 'Haive could not verify that the runner belongs to this task and workspace.',
  'workspace-mismatch': 'The runner belongs to another workspace. Check the task configuration.',
  'no-ddev': 'No DDEV workspace was found. Repair the project configuration first.',
  'checkout-unavailable': 'The repository checkout was unavailable. Retry when it is ready.',
  stale_restore: 'The task or its database restore changed. Review the current choices.',
  rebuild_required:
    'A safe restore was unavailable. Back up later changes before using Rebuild DDEV.',
  database_omitted: 'The project omits its database. Enable it before retrying recovery.',
  database_empty: 'There were no live tables to keep. Choose Restore instead.',
  snapshot_failed:
    'Could not save and verify the live database. The restore is still owed. Check DDEV and retry.',
  restore_failed: 'Database recovery failed. Check the DDEV logs and retry recovery.',
};

export async function latestRestoreRefusal(db: Database, taskId: string, obligationId: string) {
  const latest = await db.query.taskEvents.findFirst({
    where: and(
      eq(schema.taskEvents.taskId, taskId),
      eq(schema.taskEvents.eventType, RESTORE_RESOLUTION_EVENT),
      sql`${schema.taskEvents.payload} ->> 'obligationId' = ${obligationId}`,
    ),
    orderBy: [desc(schema.taskEvents.createdAt), desc(schema.taskEvents.id)],
    columns: { payload: true },
  });
  const reason = latest?.payload?.reason;
  if (typeof reason !== 'string' || !Object.hasOwn(refusalMessages, reason)) return;
  return { reason, message: refusalMessages[reason as RefusalReason] };
}

export function isRenameBackup(taskId: string, snapshot: string | null): boolean {
  return snapshot?.startsWith(`haive-pre-rename-${taskId}-`) === true;
}

/** The snapshot the task's DDEV database is still owed, null when it could not be named, undefined
 *  when none is. */
export async function owedDatabaseRestore(
  db: Database | DbTx,
  taskId: string,
): Promise<string | null | undefined> {
  const pending = await pendingDatabaseRestore(db, taskId);
  // A guessed legacy name must never become a required snapshot on cold boot.
  return pending?.probeOnly ? null : pending?.snapshot;
}

export interface PendingDatabaseRestore {
  eventId: string;
  obligationId: string;
  snapshot: string | null;
  started: boolean;
  probeOnly: boolean;
  detachedVolume?: string;
  renameTables?: number | null;
}

// The runner must still prove a positive table count before settlement.
export function canKeepLive(taskId: string, pending: PendingDatabaseRestore): boolean {
  return !pending.probeOnly && !isRenameBackup(taskId, pending.snapshot);
}

export function latestRestoreEvent(db: Database | DbTx, taskId: string) {
  return db.query.taskEvents.findFirst({
    where: and(
      eq(schema.taskEvents.taskId, taskId),
      eq(schema.taskEvents.eventType, RESTORE_EVENT),
    ),
    orderBy: [desc(schema.taskEvents.createdAt), desc(schema.taskEvents.id)],
    columns: { id: true, payload: true },
  });
}

export async function pendingDatabaseRestore(db: Database | DbTx, taskId: string) {
  return decodeRestore(await latestRestoreEvent(db, taskId));
}

export function decodeRestore(
  latest: Awaited<ReturnType<typeof latestRestoreEvent>>,
): PendingDatabaseRestore | undefined {
  const payload = latest?.payload;
  if (
    !payload ||
    payload.restored ||
    payload.outcome === 'discard_rename' ||
    payload.outcome === 'keep_live' ||
    payload.probe === 'miss'
  )
    return undefined;
  const snapshot = typeof payload.snapshot === 'string' ? payload.snapshot : null;
  return {
    eventId: latest.id,
    obligationId: typeof payload.obligationId === 'string' ? payload.obligationId : latest.id,
    snapshot,
    started: snapshot !== null && payload.started === true,
    probeOnly: payload.probe === 'started',
    detachedVolume:
      typeof payload.detachedVolume === 'string' && payload.detachedVolume
        ? payload.detachedVolume
        : undefined,
    // Legacy receipts have no baseline. An explicitly unreadable baseline keeps the dump.
    renameTables:
      payload.renameTables === undefined || typeof payload.renameTables === 'number'
        ? payload.renameTables
        : null,
  };
}

export function discardOnly(status: (typeof schema.tasks.$inferSelect)['status']) {
  return TERMINAL_TASK_STATUSES.some((ended) => status === ended);
}

// A failed step or an unanswered park admits a restore. An ended task can relinquish
// a rename even if its current step has already been cleared.
export function restoreTarget(
  task: Pick<
    typeof schema.tasks.$inferSelect,
    | 'id'
    | 'userId'
    | 'status'
    | 'currentStepId'
    | 'currentRound'
    | 'deadAt'
    | 'completedAt'
    | 'orchestrationEpoch'
  >,
  step:
    | Pick<
        typeof schema.taskSteps.$inferSelect,
        'id' | 'stepId' | 'round' | 'status' | 'waitingStartedAt' | 'rerunGeneration'
      >
    | undefined,
) {
  if (task.deadAt) return null;
  if (step && (step.stepId !== task.currentStepId || step.round !== task.currentRound)) return null;
  if (
    !discardOnly(task.status) &&
    !(task.status === 'failed' && step?.status === 'failed') &&
    !(
      (task.status === 'waiting_user' || task.status === 'waiting_pr') &&
      step?.status === 'waiting_form' &&
      step.waitingStartedAt
    )
  )
    return null;
  return {
    taskId: task.id,
    userId: task.userId,
    taskStatus: task.status,
    stepStatus: step?.status ?? null,
    epoch: task.orchestrationEpoch,
    stepRowId: step?.id ?? null,
    stepId: task.currentStepId,
    round: task.currentRound,
    generation: step?.rerunGeneration ?? null,
    waitingStartedAt: step?.waitingStartedAt?.toISOString() ?? null,
    completedAt: task.completedAt?.toISOString() ?? null,
  };
}

export type RestoreChoice = NonNullable<ReturnType<typeof restoreTarget>> & {
  action: 'restore' | 'discard_rename' | 'keep_live';
  eventId: string;
  /** Stable across attempts. Absent on jobs queued before resolution events. */
  obligationId?: string;
};
