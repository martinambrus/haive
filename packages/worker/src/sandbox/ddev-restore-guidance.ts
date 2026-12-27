import { isRenameBackup } from '@haive/shared/database-restore';
const DDEV_RESTORE_OPTIONS =
  'Use Rebuild DDEV in the task action menu to restore the saved database and discard later changes, or import a database.';

export function restoreRetry(taskId: string, snapshot: string | null) {
  return 'Retry restores only into an empty database. ' + recoveryAlternatives(taskId, snapshot);
}

export function restoreOptions(taskId: string, snapshot: string | null | undefined) {
  return (
    'Choose Restore on the task to retry into an empty database. ' +
    recoveryAlternatives(taskId, snapshot)
  );
}

function recoveryAlternatives(taskId: string, snapshot: string | null | undefined) {
  return isRenameBackup(taskId, snapshot ?? null)
    ? 'If tables exist, back up later changes and confirm Rebuild DDEV to replace them. Or confirm Discard rename restore to accept the current database, even if it is empty or incomplete.'
    : DDEV_RESTORE_OPTIONS;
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
