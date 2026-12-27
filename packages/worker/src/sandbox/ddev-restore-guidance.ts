import {
  canKeepLive,
  discardOnly,
  isRenameBackup,
  type PendingDatabaseRestore,
} from '@haive/shared/database-restore';

export function restoreRetry(taskId: string, restore: PendingDatabaseRestore | string) {
  return 'Retry restores only into an empty database. ' + recoveryAlternatives(taskId, restore);
}

export function restoreOptions(
  taskId: string,
  pending: PendingDatabaseRestore | undefined,
  status: Parameters<typeof discardOnly>[0],
) {
  const snapshot = pending?.probeOnly ? null : pending?.snapshot;
  if (discardOnly(status))
    return isRenameBackup(taskId, snapshot ?? null)
      ? 'Only Discard rename restore is available for this ended task.'
      : 'This ended task has no recovery action.';
  const condition =
    status === 'failed' || status === 'waiting_user' || status === 'waiting_pr'
      ? ''
      : 'Once the step fails or waits for input, use Resolve database restore. ';
  return (
    condition +
    'Choose Restore on the task to retry into an empty database. ' +
    recoveryAlternatives(taskId, pending)
  );
}

function recoveryAlternatives(
  taskId: string,
  restore: PendingDatabaseRestore | string | undefined,
) {
  const snapshot =
    typeof restore === 'string' ? restore : restore?.probeOnly ? null : restore?.snapshot;
  if (isRenameBackup(taskId, snapshot ?? null))
    return 'If tables exist, back up later changes and confirm Rebuild DDEV to replace them. Or confirm Discard rename restore to accept the current database, even if it is empty or incomplete.';
  const rebuild =
    'Rebuild DDEV in the task action menu to restore the saved database and discard later changes, or import a database.';
  return restore && typeof restore !== 'string' && canKeepLive(taskId, restore)
    ? 'If the runner has tables, choose Keep the live database to accept them as they are, even if incomplete. Or use ' +
        rebuild
    : 'Use ' + rebuild;
}

export function omittedRestoreOptions(
  taskId: string,
  snapshot: string | null | undefined,
  volume?: string,
) {
  const retained = volume ? `The pre-rename database is on Docker volume ${volume}. ` : '';
  return (
    retained +
    'Enable the database before retrying recovery.' +
    (isRenameBackup(taskId, snapshot ?? null)
      ? ' Or confirm Discard rename restore to give up the pre-rename data.'
      : '')
  );
}
