import { randomUUID } from 'node:crypto';
import { setTaskSettlementTimeout } from '@haive/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import { schema, type Database, type DbTx } from '@haive/database';
import {
  RESTORE_EVENT,
  canKeepLive,
  decodeRestore,
  discardOnly,
  isRenameBackup,
  latestRestoreEvent,
  restoreTarget,
  type RestoreChoice,
} from '@haive/shared/database-restore';
import { assertPassOwnsStep, currentStepPass } from '../step-engine/step-ownership.js';
export { owedDatabaseRestore, pendingDatabaseRestore } from '@haive/shared/database-restore';

export class RestoreChanged extends Error {
  readonly code = 'stale_restore';
  constructor() {
    super('The task or its database restore changed. Refresh the task before choosing again.');
  }
}

// A command can publish several receipts (including a retry after apt repair).
// Advance only on commit. An identical snapshot in a newer event is a different decision.
export interface RestoreCursor {
  eventId: string | null;
  choice?: RestoreChoice;
  cleared?: boolean;
}

type Observation =
  | { state: 'absent' | 'unverified' }
  | { state: 'running'; runnerId: string; tables: number | null; omitted: boolean };
type Receipt = {
  snapshot: string | null;
  restored: boolean;
  started?: boolean;
  obligationId?: string;
  detachedVolume?: string;
  renameTables?: number | null;
  probe?: 'started' | 'miss';
  outcome?: 'discard_rename' | 'keep_live';
  durabilityKey?: string;
  uploadId?: string;
  observed?: Observation;
};

// Every restore writer takes the task row last, including the independent runtime
// and CLI paths. No connection is held while a runner is inspected or restored.
async function lockedRestore(
  tx: DbTx,
  taskId: string,
  choice?: RestoreChoice,
  mode: 'authorize' | 'report' = 'authorize',
) {
  const pass = mode === 'authorize' && currentStepPass(taskId);
  if (pass) await assertPassOwnsStep(tx, pass);
  const step = choice?.stepRowId
    ? (
        await tx
          .select({
            id: schema.taskSteps.id,
            stepId: schema.taskSteps.stepId,
            taskId: schema.taskSteps.taskId,
            round: schema.taskSteps.round,
            status: schema.taskSteps.status,
            waitingStartedAt: schema.taskSteps.waitingStartedAt,
            rerunGeneration: schema.taskSteps.rerunGeneration,
          })
          .from(schema.taskSteps)
          .where(eq(schema.taskSteps.id, choice.stepRowId))
          .for('no key update')
      )[0]
    : undefined;
  const [task] = await tx
    .select({
      id: schema.tasks.id,
      userId: schema.tasks.userId,
      status: schema.tasks.status,
      currentRound: schema.tasks.currentRound,
      currentStepId: schema.tasks.currentStepId,
      orchestrationEpoch: schema.tasks.orchestrationEpoch,
      deadAt: schema.tasks.deadAt,
      completedAt: schema.tasks.completedAt,
    })
    .from(schema.tasks)
    .where(eq(schema.tasks.id, taskId))
    .for('no key update');
  if (!task) throw new RestoreChanged();
  if (choice) {
    const target = restoreTarget(task, step);
    if (
      !target ||
      (step && step.taskId !== taskId) ||
      (discardOnly(task.status) && choice.action !== 'discard_rename') ||
      Object.entries(target).some(([k, v]) => choice[k as keyof RestoreChoice] !== v)
    )
      throw new RestoreChanged();
  }
  return latestRestoreEvent(tx, taskId);
}

export function readRestoreChoice(db: Database, choice: RestoreChoice) {
  return db.transaction((tx) => checkedChoice(tx, choice));
}

async function checkedChoice(tx: DbTx, choice: RestoreChoice) {
  const latest = await lockedRestore(tx, choice.taskId, choice);
  if (
    latest?.payload?.priorEventId === choice.eventId &&
    latest.payload.userId === choice.userId &&
    (latest.payload.outcome === choice.action ||
      (choice.action === 'restore' && latest.payload.outcome === 'cleared'))
  )
    return { duplicate: true as const, cleared: latest.payload.outcome === 'cleared' };
  const pending = decodeRestore(latest);
  if (
    !pending ||
    pending.eventId !== choice.eventId ||
    (choice.action === 'keep_live' && !canKeepLive(choice.taskId, pending)) ||
    (choice.action === 'discard_rename' && !isRenameBackup(choice.taskId, pending.snapshot))
  )
    throw new RestoreChanged();
  return { duplicate: false as const, pending };
}

// Each Keep starts a fresh set of task-local snapshot names. Only the decision
// publishes that set, so a failed or superseded Keep cannot change cold recovery.
// Subsequent restore attempts do not supersede the latest committed Keep.
export async function durabilityKey(db: Pick<Database, 'query'>, taskId: string): Promise<string> {
  const kept = await db.query.taskEvents.findFirst({
    where: and(
      eq(schema.taskEvents.taskId, taskId),
      eq(schema.taskEvents.eventType, RESTORE_EVENT),
      sql`${schema.taskEvents.payload}->>'outcome' = 'keep_live'`,
    ),
    orderBy: [desc(schema.taskEvents.createdAt), desc(schema.taskEvents.id)],
    columns: { payload: true },
  });
  if (!kept) return taskId;
  return checkedDurabilityKey(taskId, kept.payload?.durabilityKey);
}

function checkedDurabilityKey(taskId: string, key: unknown) {
  const prefix = taskId + '-live-';
  if (
    typeof key !== 'string' ||
    !key.startsWith(prefix) ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(key.slice(prefix.length))
  )
    throw new Error('Invalid live database snapshot identity');
  return key;
}

export function keepLiveDatabase(
  db: Database,
  choice: RestoreChoice,
  runnerId: string,
  tables: number,
  key: string,
) {
  if (choice.action !== 'keep_live' || !Number.isSafeInteger(tables) || tables <= 0)
    throw new RestoreChanged();
  return db.transaction(async (tx) => {
    const decision = await checkedChoice(tx, choice);
    if (decision.duplicate) return;
    await append(
      tx,
      choice.taskId,
      {
        snapshot: decision.pending.snapshot,
        restored: false,
        outcome: 'keep_live',
        observed: { state: 'running', runnerId, tables, omitted: false },
        durabilityKey: checkedDurabilityKey(choice.taskId, key),
      },
      { eventId: choice.eventId, choice },
    );
  });
}

async function append(tx: DbTx, taskId: string, payload: Receipt, cursor?: RestoreCursor) {
  const id = randomUUID();
  const choice = cursor?.choice;
  // now() is the start of the transaction, possibly before a lock holder
  // committed. Give the new receipt a strictly later PostgreSQL timestamp.
  const createdAt = sql`greatest(clock_timestamp()::timestamp,
    (select max(created_at) + interval '1 microsecond' from task_events where task_id=${taskId} and event_type=${RESTORE_EVENT}))`;
  await tx.insert(schema.taskEvents).values({
    id,
    taskId,
    eventType: RESTORE_EVENT,
    createdAt,
    payload: {
      ...payload,
      ...(choice
        ? {
            userId: choice.userId,
            priorEventId: choice.eventId,
            ...(payload.restored ? { outcome: cursor?.cleared ? 'cleared' : 'restore' } : {}),
          }
        : {}),
    },
  });
  return id;
}

async function record(
  db: Database,
  taskId: string,
  payload: Receipt,
  cursor?: RestoreCursor,
  mode: 'authorize' | 'report' = 'authorize',
) {
  // Stop may supersede the pass while Docker is running. Only a newer obligation
  // can invalidate its result. Never leave a known failure looking like a lost success.
  const id = await db.transaction(async (tx) => {
    const latest = await lockedRestore(
      tx,
      taskId,
      mode === 'authorize' ? cursor?.choice : undefined,
      mode,
    );
    const pending = decodeRestore(latest);
    if (cursor && (pending?.eventId ?? null) !== cursor.eventId) throw new RestoreChanged();
    if (
      pending &&
      isRenameBackup(taskId, pending.snapshot) &&
      !payload.restored &&
      pending.snapshot !== payload.snapshot
    )
      throw new RestoreChanged();
    if (pending && cursor && !payload.restored) payload.obligationId = pending.obligationId;
    if (pending?.detachedVolume) payload.detachedVolume = pending.detachedVolume;
    return append(tx, taskId, payload, cursor);
  });
  if (cursor) cursor.eventId = payload.probe === 'miss' || payload.restored ? null : id;
  return id;
}

// Record the volume before removing the container. If Docker fails or the worker
// dies in between, the guard still protects the runner mounting that exact volume.
export function recordDetachedVolume(
  db: Database,
  taskId: string,
  eventId: string,
  volume: string,
) {
  return db.transaction(async (tx) => {
    const pending = decodeRestore(await lockedRestore(tx, taskId));
    if (
      !pending ||
      pending.eventId !== eventId ||
      !isRenameBackup(taskId, pending.snapshot) ||
      (pending.detachedVolume && pending.detachedVolume !== volume)
    )
      throw new RestoreChanged();
    if (!pending.detachedVolume)
      await append(tx, taskId, {
        snapshot: pending.snapshot,
        renameTables: pending.renameTables,
        obligationId: pending.obligationId,
        restored: false,
        detachedVolume: volume,
      });
  });
}

export function discardRenameRestore(db: Database, choice: RestoreChoice, observed: Observation) {
  return db.transaction(async (tx) => {
    const latest = await lockedRestore(tx, choice.taskId, choice);
    if (choice.action !== 'discard_rename') throw new RestoreChanged();
    if (
      latest?.payload?.outcome === 'discard_rename' &&
      latest.payload.priorEventId === choice.eventId &&
      latest.payload.userId === choice.userId
    )
      return;
    const pending = decodeRestore(latest);
    if (
      !pending ||
      pending.eventId !== choice.eventId ||
      !isRenameBackup(choice.taskId, pending.snapshot)
    )
      throw new RestoreChanged();
    const receiptId = await append(
      tx,
      choice.taskId,
      {
        snapshot: pending.snapshot,
        restored: false,
        outcome: 'discard_rename',
        observed,
        detachedVolume: pending.detachedVolume,
      },
      { eventId: choice.eventId, choice },
    );
    if (!discardOnly(choice.taskStatus)) return;
    const refused = await tx.query.taskEvents.findFirst({
      where: and(
        eq(schema.taskEvents.taskId, choice.taskId),
        eq(schema.taskEvents.eventType, 'worktree.removal_refused'),
        sql`(${schema.taskEvents.payload}->>'restoreEventId' = ${choice.eventId} or ${schema.taskEvents.payload}->>'obligationId' = ${pending.obligationId})`,
      ),
      columns: { id: true },
    });
    if (refused) {
      // Fail the decision if cleanup cannot be queued. The consumer waits
      // for this task lock and requires this exact committed receipt.
      await setTaskSettlementTimeout(tx);
      const { enqueueRestoreCleanup } = await import('../queues/task-queue.js');
      await enqueueRestoreCleanup({ taskId: choice.taskId, userId: choice.userId, receiptId });
    }
  });
}

export function oweDatabaseRestore(
  db: Database,
  taskId: string,
  snapshot: string | null,
  renameTables?: number | null,
  cursor?: RestoreCursor,
) {
  return record(db, taskId, { snapshot, restored: false, renameTables }, cursor);
}

export function startDatabaseRestore(
  db: Database,
  taskId: string,
  snapshot: string,
  probeOnly: boolean,
  renameTables: number | null | undefined,
  cursor: RestoreCursor,
) {
  return record(
    db,
    taskId,
    {
      snapshot,
      restored: false,
      started: true,
      renameTables,
      ...(probeOnly ? { probe: 'started' as const } : {}),
    },
    cursor,
  );
}

export function recordDatabaseRestoreFailure(
  db: Database,
  taskId: string,
  snapshot: string,
  renameTables: number | null | undefined,
  cursor: RestoreCursor,
) {
  return record(db, taskId, { snapshot, restored: false, renameTables }, cursor, 'report');
}

export function recordDatabaseProbeMiss(
  db: Database,
  taskId: string,
  snapshot: string,
  cursor: RestoreCursor,
) {
  return record(db, taskId, { snapshot, restored: false, probe: 'miss' }, cursor, 'report');
}

// Decisions need a live pass. Only
// a completed snapshot command or import can report after Stop.
export function settleDatabaseRestore(
  db: Database,
  taskId: string,
  cursor: RestoreCursor,
  mode: 'authorize' | 'report' = 'authorize',
  uploadId?: string | null,
) {
  return record(
    db,
    taskId,
    { snapshot: null, restored: true, ...(uploadId ? { uploadId } : {}) },
    cursor,
    mode,
  );
}
