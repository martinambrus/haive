import {
  canKeepLive,
  discardOnly,
  isRenameBackup,
  type PendingDatabaseRestore,
} from '@haive/shared/database-restore';

export function keepLiveWarning(pending: PendingDatabaseRestore) {
  return pending.started
    ? 'The restore may not have finished, so the current tables may be incomplete. '
    : 'The current tables may be incomplete. ';
}

export function restoreRetry(taskId: string, restore: PendingDatabaseRestore | string) {
  return recoveryActions(taskId, restore, 'Retry restores only into an empty database. ');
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
    recoveryActions(taskId, pending, 'Choose Restore on the task to retry into an empty database. ')
  );
}

function recoveryActions(
  taskId: string,
  restore: PendingDatabaseRestore | string | undefined,
  retry: string,
) {
  const snapshot =
    typeof restore === 'string' ? restore : restore?.probeOnly ? null : restore?.snapshot;
  if (isRenameBackup(taskId, snapshot ?? null)) {
    // The volume identifies the original database. The replacement may already have tables.
    const volume = typeof restore === 'object' && restore.detachedVolume;
    return (
      (volume
        ? `The pre-rename database is on Docker volume ${volume}. If the database is disabled, enable it first. `
        : '') +
      retry +
      'If tables exist, back up later changes and confirm Rebuild DDEV to replace them. ' +
      (volume
        ? `Rebuild DDEV restores from the saved pre-rename dump and removes volume ${volume} if this runner still mounts it. `
        : '') +
      'Or confirm Discard rename restore to accept the current database, even if it is empty or incomplete.'
    );
  }
  const rebuild =
    'Rebuild DDEV in the task action menu to restore the saved database and discard later changes, or import a database.';
  if (!restore || typeof restore === 'string' || !canKeepLive(taskId, restore))
    return retry + 'Use ' + rebuild;
  return (
    // A started restore may have stopped before its first table, so an empty database can retry.
    (restore.started ? 'If the database is empty, retry the restore. ' : retry) +
    keepLiveWarning(restore) +
    'If the runner has tables, choose Keep the live database to accept them as they are. Or use ' +
    rebuild
  );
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
