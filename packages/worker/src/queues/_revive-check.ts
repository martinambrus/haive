import {
  ClaimRevivalRaced,
  withClaimRevival as withSharedClaimRevival,
} from '@haive/shared/task-claims';
import { taskRootMergeBusy } from '@haive/shared/root-merge-busy';
import { eq } from 'drizzle-orm';
import {
  schema,
  boundedLockWait,
  TASK_START_LOCK_TIMEOUT_MS,
  NEW_WORK_FENCE_LOCK_TIMEOUT_MS,
  isLockNotAvailable,
  type DbTx,
  type Database,
} from '@haive/database';
import {
  CONFIG_KEYS,
  configService,
  lockNewWorkFenceShared,
  logger,
  parseMaintenanceState,
  refusesNewWork,
  type MaintenanceState,
} from '@haive/shared';
import { reviveRefusal } from '@haive/shared/onboarding-admission';

export interface ReviveRefused {
  reason: string;
  otherTaskId?: string;
}

/** Thrown, with nothing written, when a transaction would reopen a failed task during a hold. */
export class NewWorkHeld extends Error {
  constructor(readonly state: MaintenanceState) {
    super(`new work is held while the system is ${state}`);
    this.name = 'NewWorkHeld';
  }
}

/** Thrown, with nothing written, when the state a reopen reads under the fence cannot be read. */
export class MaintenanceStateUnreadable extends Error {
  constructor(cause?: unknown) {
    super('the maintenance state could not be read, so a failed task is not reopened', { cause });
    this.name = 'MaintenanceStateUnreadable';
  }
}

/** Contention is a hold, never a diagnosis that fails the task. */
export class RevivalBusy extends Error {
  constructor(cause: unknown) {
    super('The repository is busy, try again', { cause });
    this.name = 'RevivalBusy';
  }
}

async function boundedRevivalWait<T>(
  tx: DbTx,
  take: () => Promise<T>,
  timeoutMs = TASK_START_LOCK_TIMEOUT_MS,
): Promise<T> {
  try {
    return await boundedLockWait(tx, take, timeoutMs);
  } catch (err) {
    if (isLockNotAvailable(err)) throw new RevivalBusy(err);
    throw err;
  }
}

/** What a read outside the fence saw: a stored state, or that the config store could not be read. */
export type ObservedMaintenanceState = MaintenanceState | 'unreadable';

/** An unreadable state is held, the restrictive answer; otherwise the state decides. */
export function holdsNewWork(state: ObservedMaintenanceState): boolean {
  return state === 'unreadable' || refusesNewWork(state);
}

/** The stored state, past the config cache since the api that sets it is another process. */
export async function readMaintenanceState(taskId: string): Promise<ObservedMaintenanceState> {
  try {
    return parseMaintenanceState(await configService.getFresh(CONFIG_KEYS.MAINTENANCE_STATE));
  } catch (err) {
    logger.warn({ err, taskId }, 'maintenance state unreadable; treated as held');
    return 'unreadable';
  }
}

/** The shared fence, then the stored state past the cache; throws MaintenanceStateUnreadable when it cannot be read. */
async function readStateUnderFence(tx: DbTx): Promise<MaintenanceState> {
  await boundedRevivalWait(tx, () => lockNewWorkFenceShared(tx), NEW_WORK_FENCE_LOCK_TIMEOUT_MS);
  return parseMaintenanceState(
    await configService.getFresh(CONFIG_KEYS.MAINTENANCE_STATE).catch((err: unknown) => {
      throw new MaintenanceStateUnreadable(err);
    }),
  );
}

/** Call first in the transaction that reopens a failed task; a state write waits for its commit. */
export async function admitReopen(
  tx: DbTx,
  taskId: string,
): Promise<{ held: boolean; state: MaintenanceState }> {
  const state = await readStateUnderFence(tx);
  const held = refusesNewWork(state);
  if (held) {
    const [task] = await tx
      .select({ status: schema.tasks.status })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, taskId))
      .limit(1);
    if (task?.status === 'failed') throw new NewWorkHeld(state);
  }
  return { held, state };
}

/** Call first in the transaction that revives a dead task: true, with nothing written yet, while new work is held or the state cannot be read. */
export async function newWorkHeldUnderFence(tx: DbTx): Promise<boolean> {
  try {
    return refusesNewWork(await readStateUnderFence(tx));
  } catch (err) {
    if (err instanceof MaintenanceStateUnreadable || err instanceof RevivalBusy) return true;
    throw err;
  }
}

/** The api's `refuseReviveBesideLive` for the worker: the creation's checks under the repository
 *  lock, then, for an upgrade or rollback, the reset admission on the locked row. Call it after
 *  admitReopen in the transaction that revives a failed task; null if the revival may go ahead. */
export async function refuseRevive(tx: DbTx, taskId: string): Promise<ReviveRefused | null> {
  const verdict = await boundedRevivalWait(tx, () => reviveRefusal(tx, taskId));
  if (!verdict) return (await taskRootMergeBusy(tx, taskId)) ? { reason: 'root-merge-busy' } : null;
  const why = 'refusal' in verdict ? verdict.refusal : verdict.admission;
  return 'taskId' in why ? { reason: why.reason, otherTaskId: why.taskId } : { reason: why.reason };
}

/** Claims preparation precedes every row lock; contention has the same retryable hold as
 * the existing repository admission, rather than failing the task from a recovery path. */
export async function withClaimRevival<T>(
  db: Database | DbTx,
  taskId: string,
  work: (tx: DbTx) => Promise<T>,
): Promise<T> {
  try {
    return await withSharedClaimRevival(db, taskId, work);
  } catch (error) {
    // A nested helper leaves the first race intact so its transaction owner can retry.
    if (isLockNotAvailable(error) || (error instanceof ClaimRevivalRaced && error.retryExhausted))
      throw new RevivalBusy(error);
    throw error;
  }
}
