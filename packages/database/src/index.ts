import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema/index.js';

export type Database = ReturnType<typeof createDatabase>;

export function createDatabase(connectionString: string) {
  const client = postgres(connectionString, { max: 10 });
  return drizzle(client, { schema });
}

export * as schema from './schema/index.js';
export {
  withDatabaseSnapshotLock,
  initializeTaskDatabaseState,
  DatabaseSnapshotUnavailableError,
  snapshotPromotionAllowed,
} from './database-snapshots.js';
export { ONE_LIVE_UPGRADE_INDEX } from './schema/tasks.js';
export { UPGRADE_JOURNAL_DDL } from './upgrade-journal.js';
export type { StepIterationEntry, MergeResolveState } from './schema/index.js';
export type { StepGuidanceScope, StepGuidanceCause, StepGuidanceStatus } from './schema/index.js';
export { waitForDatabaseReady, type WaitForDatabaseOptions } from './wait-for-ready.js';
export { hasDagBatchJournal, resetDagCurrentLevelForRetry } from './dag-reset.js';
export { ZERO_MERGE_RETRIES, mergeStateForReset } from './merge-retry-reset.js';
export { CLOSED_GAP_INTO_IDLE_MS } from './closed-gap.js';
export { OPEN_WAIT_INTO_IDLE_MS } from './open-wait.js';
export { CLEAR_STEP_USAGE_STAMP } from './step-usage-stamp.js';
export {
  hasPgCode,
  isDuplicateDatabase,
  isLockNotAvailable,
  isRefusedStatement,
  isUniqueViolation,
  isUniqueViolationOf,
  isUndefinedTable,
} from './pg-errors.js';
export {
  TASK_ATTACHMENTS_LOCK_TIMEOUT_MS,
  withTaskAttachmentsLock,
  type DbTx,
} from './task-attachments-lock.js';
export {
  ROOT_CLAIM_RENEW_MS,
  ROOT_CLAIM_STALE_MS,
  acquireRootClaim,
  rootClaimHandleOwns,
  rootClaimHandleConfirmedAt,
  claimRepositoryRoot,
  renewRootClaim,
  isRootClaimLive,
  readLiveRootClaim,
  releaseRepositoryRoot,
  rootClaimRefusal,
  type RootClaim,
  type RootClaimHandle,
  type RootClaimKind,
} from './repo-root-claim.js';
export {
  LIVE_TASK_STATUSES,
  REPOSITORY_TASKS_LOCK_TIMEOUT_MS,
  checkRevive,
  findOpenPlanSequence,
  isPlanOrderingTask,
  liveTaskIdOfType,
  lockRepositoryRow,
  lockRepositoryTasksKey,
  type LockedRepository,
  type ReviveCheck,
  type ReviveRefusal,
  type ReviveTask,
} from './repository-task-lock.js';
export { lockStepRows } from './step-row-lock.js';

export {
  tryCliAuthLock,
  assertCliAuthLockOwner,
  CliAuthLockLostError,
  type CliAuthLock,
} from './cli-auth-lock.js';

export {
  boundedLockWait,
  LATE_LOCK_WAIT_MS,
  TASK_START_LOCK_TIMEOUT_MS,
  NEW_WORK_FENCE_LOCK_TIMEOUT_MS,
} from './repository-task-lock.js';

export { withSettledTransaction } from './settled-transaction.js';
export { canonicalUuid } from './canonical-uuid.js';
export { remoteRelinkKey } from './remote-relink-lock.js';
