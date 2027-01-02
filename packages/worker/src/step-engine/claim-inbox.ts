import { STALE_CLAIM_PROMPT } from '../queues/cli-exec/failure-class.js';
import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { boundedLockWait, canonicalUuid, schema, type Database, type DbTx } from '@haive/database';
import { logger, safeErrorDetails } from '@haive/shared/logger';
import {
  ANNOUNCEMENT_LIMITS,
  announcementGate,
  CLAIM_WRITE_LIMITS,
  projectTaskClaimEvent,
  renderClaimNotice,
  selectClaimNotices,
  promptTransition,
  type ClaimNotice,
  type PromptClosure,
} from '@haive/shared/task-claims';
import { claimOverlap, TASK_CLAIM_TERMINAL_STATUSES } from '@haive/shared/task-claim-paths';

const d = schema.taskClaimEventDeliveries,
  e = schema.taskClaimEvents,
  c = schema.taskClaims,
  t = schema.tasks,
  source = alias(t, 'claim_source'),
  r = schema.taskClaimReleases,
  i = schema.cliInvocations;
export const CLAIM_INBOX_BATCH = 100;
export type InboxNotice = ClaimNotice & { repositoryId: string; claimedAt: string };
type Run = typeof i.$inferSelect;
export class ClaimReservationMiss extends Error {
  constructor(readonly lost: string[]) {
    super('Claim prompt selection changed');
  }
}

// Read both owners, tenure and subjects in a single snapshot. Never lock while formatting.
async function inboxRows(db: Database, limit: number, taskId?: string, invocationId?: string) {
  return db
    .select({
      delivery: d,
      event: e,
      sender: { id: source.id, userId: source.userId, repositoryId: source.repositoryId },
      receiver: {
        id: t.id,
        userId: t.userId,
        repositoryId: t.repositoryId,
        status: t.status,
        type: t.type,
        epoch: t.orchestrationEpoch,
        deadAt: t.deadAt,
      },
      claim: {
        repositoryId: c.repositoryId,
        claimedAt: c.claimedAt,
        expected: c.expectedFiles,
        actual: c.actualFiles,
        ids: c.componentIds,
      },
      released: r.holderTaskId,
      hotspots: schema.repositories.claimHotspots,
      run: {
        id: i.id,
        startedAt: i.startedAt,
        endedAt: i.endedAt,
        supersededAt: i.supersededAt,
        consumedAt: i.consumedAt,
        context: i.claimContext,
      },
    })
    .from(d)
    .innerJoin(e, eq(e.id, d.eventId))
    .innerJoin(t, eq(t.id, d.receiverTaskId))
    .innerJoin(source, eq(source.id, e.sourceTaskId))
    .leftJoin(schema.repositories, eq(schema.repositories.id, t.repositoryId))
    .leftJoin(c, eq(c.taskId, t.id))
    .leftJoin(r, and(eq(r.repositoryId, c.repositoryId), eq(r.claimedAt, c.claimedAt)))
    .leftJoin(i, and(eq(i.id, d.promptInvocationId), eq(i.taskId, t.id)))
    .where(
      and(
        eq(e.kind, 'announce'),
        inArray(d.state, ['pending', 'prompt_pending', 'prompt_reserved']),
        taskId ? eq(d.receiverTaskId, taskId) : undefined,
        invocationId
          ? and(eq(d.promptInvocationId, invocationId), eq(d.state, 'prompt_reserved'))
          : undefined,
      ),
    )
    .orderBy(...(taskId ? [] : [sql`${d.deadlineAt} asc nulls first`]), asc(d.orderKey))
    .limit(limit);
}
type InboxRow = Awaited<ReturnType<typeof inboxRows>>[number];

export function currentNotice(row: InboxRow): InboxNotice | PromptClosure {
  const { receiver, claim, sender, event, delivery } = row;
  if (TASK_CLAIM_TERMINAL_STATUSES.some((status) => receiver.status === status))
    return 'receiver_ended';
  if (
    !claim ||
    row.released ||
    receiver.type !== 'workflow' ||
    claim.claimedAt !== delivery.receiverClaimedAt ||
    claim.repositoryId !== event.repositoryId ||
    receiver.repositoryId !== event.repositoryId
  )
    return 'tenure_changed';
  const view = projectTaskClaimEvent(event, delivery, sender, receiver);
  if (!view || sender.id === receiver.id) return 'no_match';
  const paths = claimOverlap(view.paths, [...claim.expected, ...claim.actual], row.hotspots ?? []);
  // An equal title alone does not establish a component match. The publication stored parallel id/name arrays.
  const data = event.data as { componentIds?: string[]; components?: string[] };
  const ids = new Set(claim.ids.map(canonicalUuid));
  // A delivery stores names only. When two announced ids share a title, the name cannot say which
  // one matched, so it qualifies only while the receiver still claims every id that carries it.
  const carriers = new Map<string | undefined, string[]>();
  data.componentIds?.forEach((id, index) => {
    const name = data.components?.[index];
    carriers.set(name, [...(carriers.get(name) ?? []), id]);
  });
  const names = new Set(
    [...carriers].flatMap(([name, carrying]) =>
      carrying.every((id) => ids.has(id)) ? [name] : [],
    ),
  );
  const components = view.components.filter((name) => names.has(name));
  if (!paths.length && !components.length) return 'no_match';
  const input = {
    kind: view.kind,
    paths,
    components,
    summary: view.summary,
    sameOwnerAtSend: delivery.sameOwnerAtSend,
  };
  // Legacy publications budgeted the fence alone. Drop prose, then whole names, never a partial fence.
  let text = renderClaimNotice(input);
  while (Buffer.byteLength(text) > ANNOUNCEMENT_LIMITS.noticeBytes) {
    if (input.summary) input.summary = undefined;
    else if (components.length) components.pop();
    else paths.pop();
    if (!paths.length && !components.length) return 'no_match';
    text = renderClaimNotice(input);
  }
  return { eventId: event.id, repositoryId: event.repositoryId, claimedAt: claim.claimedAt, text };
}

function address(delivery: InboxRow['delivery']) {
  return and(
    eq(d.eventId, delivery.eventId),
    eq(d.receiverTaskId, delivery.receiverTaskId),
    eq(d.state, delivery.state),
    delivery.promptInvocationId
      ? eq(d.promptInvocationId, delivery.promptInvocationId)
      : isNull(d.promptInvocationId),
  );
}

export async function reconcileInbox(
  db: Database,
  enabled: boolean,
  taskId?: string,
  limit = CLAIM_INBOX_BATCH,
  selection: 'single' | 'batch' = 'single',
) {
  const rows = await inboxRows(db, limit, taskId);
  const notices: InboxNotice[] = [];
  for (const row of rows) {
    const { delivery, run } = row;
    const notice = enabled ? currentNotice(row) : 'disabled';
    const live = !!run && !run.endedAt && !run.supersededAt && !run.consumedAt;
    // A confirmed switch-off invalidates even a delayed job. If pickup raced this
    // read, let its final gate decide and keep any evidence it has already earned.
    const queuedDisable = !enabled && live && !run.startedAt;
    const change = promptTransition({
      state: delivery.state,
      live: live && !queuedDisable,
      launched: !!run?.startedAt && (run.context as Partial<Receipt> | null)?.launching === true,
      replayed: !!delivery.replayedAt,
      closure: typeof notice === 'string' ? notice : undefined,
    });
    if (change || !taskId) {
      // Rotate the scan even for parked tasks and live reservations. A stale scan cannot release a new owner.
      const updated = await db
        .update(d)
        .set({
          ...change,
          // PR 5 must keep steering leases separate from this use of deadline_at as the recovery scan cursor.
          deadlineAt: sql`clock_timestamp()`,
          ...(change?.reason === 'no_evidence' ? { replayedAt: sql`clock_timestamp()` } : {}),
          ...(change && change.state !== 'prompt_pending'
            ? { settledAt: sql`clock_timestamp()` }
            : {}),
        })
        .where(
          and(
            address(delivery),
            queuedDisable
              ? sql`exists (
          select 1 from cli_invocations ci where ci.id = ${run.id} and ci.started_at is null
        )`
              : undefined,
          ),
        )
        .returning({ id: d.eventId });
      if (!updated.length) continue;
    }
    if (
      taskId &&
      typeof notice !== 'string' &&
      (change?.state ?? delivery.state) === 'prompt_pending'
    )
      notices.push(notice);
  }
  return selection === 'batch' ? notices : selectClaimNotices(notices);
}

export async function peekClaimInbox(
  db: Database,
  taskId: string,
  selection: 'single' | 'batch' = 'single',
) {
  try {
    const enabled = await announcementGate({ taskId });
    if (enabled !== true) return [];
    return await reconcileInbox(db, enabled, taskId, CLAIM_INBOX_BATCH, selection);
  } catch (error) {
    logger.warn({ taskId, ...safeErrorDetails(error) }, 'Claim prompt selection deferred');
    return [];
  }
}

function digest(entries: InboxNotice[]) {
  return createHash('sha256')
    .update(JSON.stringify(entries.map((n) => [n.eventId, n.text])))
    .digest('hex');
}
export function promptReceipt(
  entries: InboxNotice[],
  userId: string,
  epoch: number,
  stepGeneration: number,
) {
  const first = entries[0]!;
  return {
    version: 1 as const,
    seat: 'workflow',
    canSend: false,
    canReceive: true,
    inboundExposed: true,
    channel: 'prompt',
    repositoryId: first.repositoryId,
    claimedAt: first.claimedAt,
    userId,
    epoch,
    stepGeneration,
    eventIds: entries.map((n) => n.eventId),
    digest: digest(entries),
    launching: false,
  };
}
type Receipt = ReturnType<typeof promptReceipt>;

export async function reserveClaimNotices(
  tx: DbTx,
  run: Pick<Run, 'id' | 'taskId'>,
  entries: InboxNotice[],
) {
  const ids = entries.map((n) => n.eventId);
  try {
    const bound = await boundedLockWait(
      tx,
      () =>
        tx
          .update(d)
          .set({
            state: 'prompt_reserved',
            reason: null,
            promptInvocationId: run.id,
            promptReservedAt: sql`clock_timestamp()`,
            deadlineAt: null,
          })
          .where(
            and(
              eq(d.receiverTaskId, run.taskId),
              eq(d.receiverClaimedAt, entries[0]!.claimedAt),
              eq(d.state, 'prompt_pending'),
              inArray(d.eventId, ids),
            ),
          )
          .returning({ id: d.eventId }),
      CLAIM_WRITE_LIMITS.lateLockMs,
    );
    if (bound.length !== ids.length)
      throw new ClaimReservationMiss(ids.filter((id) => !bound.some((row) => row.id === id)));
  } catch (error) {
    if (error instanceof ClaimReservationMiss) throw error;
    logger.warn(
      { invocationId: run.id, ...safeErrorDetails(error) },
      'Claim prompt reservation unavailable',
    );
    throw new ClaimReservationMiss(ids);
  }
}

export async function returnUnstartedNotices(db: Database, taskId: string, invocationId: string) {
  try {
    await db
      .update(d)
      .set({ state: 'prompt_pending', reason: 'superseded' })
      .where(
        and(
          eq(d.receiverTaskId, taskId),
          eq(d.promptInvocationId, invocationId),
          eq(d.state, 'prompt_reserved'),
          sql`exists (select 1 from cli_invocations ci where ci.id = ${invocationId} and ci.started_at is null and ci.superseded_at is not null)`,
        ),
      );
  } catch (error) {
    logger.warn({ invocationId, ...safeErrorDetails(error) }, 'Claim prompt release deferred');
  }
}

export class StaleClaimPrompt extends Error {}
type Evidence = import('../queues/cli-exec/invocation-contracts.js').PromptEvidence;
export const CLAIM_EVIDENCE_WAIT_MS = 2000;

async function recordHandoff(
  db: Database,
  taskId: string,
  invocationId: string,
  evidence: Evidence,
) {
  // Commit both the observation and the addresses together. Neither the queue nor a
  // completed step can prove that a particular prompt crossed the input boundary.
  await db.transaction((tx) =>
    boundedLockWait(
      tx,
      async () => {
        await tx
          .update(i)
          .set({
            claimContext: sql`${i.claimContext} || jsonb_build_object('handoff', ${evidence}::text)`,
          })
          .where(and(eq(i.id, invocationId), eq(i.taskId, taskId)));
        await tx
          .update(d)
          .set({
            state: 'prompted',
            reason: null,
            promptedAt: sql`clock_timestamp()`,
            settledAt: sql`clock_timestamp()`,
          })
          .where(
            and(
              eq(d.receiverTaskId, taskId),
              eq(d.promptInvocationId, invocationId),
              eq(d.state, 'prompt_reserved'),
            ),
          );
      },
      CLAIM_WRITE_LIMITS.lateLockMs,
    ),
  );
}

export function claimDelivery(
  db: Database,
  run: Pick<Run, 'id' | 'taskId' | 'taskStepId' | 'claimContext'>,
  waitMs = CLAIM_EVIDENCE_WAIT_MS,
) {
  if (!run.claimContext?.inboundExposed) return;
  const receipt = run.claimContext as Receipt;
  const { id: invocationId, taskId, taskStepId } = run;
  let disabled = false;
  let pending: Promise<void> | undefined;
  let retryEvidence: Evidence | undefined;
  let retryRefusal = false;

  async function writeRefusal(retry: boolean) {
    // A refused turn, a failed container start or a run that never answered is definitive.
    // Never erase observed input.
    try {
      await db
        .update(i)
        .set({ claimContext: sql`${i.claimContext} || '{"launching":false}'::jsonb` })
        .where(and(eq(i.id, invocationId), eq(i.taskId, taskId)));
    } catch (error) {
      // Left unwritten, `launching` would spend the one ambiguous replay on a run that never
      // answered, so flush gives this write the same second attempt as the evidence write.
      if (!retry) retryRefusal = true;
      logger.warn(
        { invocationId, retry, ...safeErrorDetails(error) },
        'Claim prompt refusal write failed',
      );
    }
  }

  async function writeHandoff(evidence: Evidence, retry: boolean) {
    try {
      await recordHandoff(db, taskId, invocationId, evidence);
    } catch (error) {
      if (!retry) retryEvidence = evidence;
      logger.warn(
        { invocationId, retry, ...safeErrorDetails(error) },
        'Claim prompt evidence write failed',
      );
    }
  }

  async function valid() {
    try {
      const gate = await announcementGate({ taskId, cliInvocationId: invocationId });
      disabled = gate === false;
      if (!gate || !taskStepId || receipt.channel !== 'prompt' || receipt.launching) return false;
      const rows = await inboxRows(db, receipt.eventIds.length + 1, taskId, invocationId);
      const entries: InboxNotice[] = [];
      for (const row of rows) {
        const { receiver } = row;
        if (
          receiver.epoch !== receipt.epoch ||
          receiver.deadAt ||
          receiver.status !== 'running' ||
          receiver.userId !== receipt.userId ||
          !row.run ||
          row.run.endedAt ||
          row.run.supersededAt ||
          row.run.consumedAt
        )
          return false;
        const entry = currentNotice(row);
        if (
          typeof entry === 'string' ||
          entry.repositoryId !== receipt.repositoryId ||
          entry.claimedAt !== receipt.claimedAt ||
          entry.eventId !== receipt.eventIds[entries.length]
        )
          return false;
        entries.push(entry);
      }
      return (
        entries.length > 0 &&
        entries.length === receipt.eventIds.length &&
        digest(entries) === receipt.digest
      );
    } catch (error) {
      logger.warn(
        { invocationId, ...safeErrorDetails(error) },
        'Claim prompt validation unavailable',
      );
      return false;
    }
  }
  return {
    valid,
    async beforePromptStart() {
      if (!(await valid())) throw new StaleClaimPrompt();
      // started_at includes setup. This later marker distinguishes a crash in preparation
      // from one that might already have handed off input.
      const [armed] = await db
        .update(i)
        .set({ claimContext: sql`${i.claimContext} || '{"launching":true}'::jsonb` })
        .where(
          and(
            eq(i.id, invocationId),
            eq(i.taskId, taskId),
            isNull(i.endedAt),
            isNull(i.supersededAt),
            isNull(i.consumedAt),
            sql`exists (select 1 from task_steps s join tasks t on t.id=s.task_id
            where s.id=${i.taskStepId} and s.task_id=${i.taskId} and s.rerun_generation=${receipt.stepGeneration}
            and s.status in ('running','waiting_cli') and t.current_step_id=s.step_id and t.current_round=s.round
            and t.orchestration_epoch=${receipt.epoch} and t.dead_at is null and t.status='running')`,
          ),
        )
        .returning({ id: i.id })
        .catch((error) => {
          logger.warn(
            { invocationId, ...safeErrorDetails(error) },
            'Claim prompt launch check unavailable',
          );
          return [];
        });
      if (!armed) throw new StaleClaimPrompt();
    },
    promptHandoff(evidence: Evidence) {
      pending ??= writeHandoff(evidence, false);
    },
    promptNotSent() {
      pending ??= writeRefusal(false);
    },
    async flush() {
      if (!pending) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // The kernel reports the first observation only. Give a failed transaction
        // one more attempt within the same teardown deadline.
        const deadline = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitMs);
        });
        await Promise.race([pending, deadline]);
        if (retryEvidence) {
          pending = writeHandoff(retryEvidence, true);
          retryEvidence = undefined;
          await Promise.race([pending, deadline]);
        } else if (retryRefusal) {
          pending = writeRefusal(true);
          retryRefusal = false;
          await Promise.race([pending, deadline]);
        }
      } finally {
        clearTimeout(timer);
      }
    },
    async retire() {
      return db.transaction(async (tx) => {
        const endedAt = new Date();
        const [retired] = await tx
          .update(i)
          .set({
            supersededAt: endedAt,
            endedAt,
            exitCode: -1,
            // A redelivery after launch counts toward the same orphan cap as boot recovery.
            errorMessage: receipt.launching
              ? 'CLI invocation orphaned by a worker restart (worker exited mid-run)'
              : STALE_CLAIM_PROMPT,
          })
          .where(
            and(
              eq(i.id, invocationId),
              isNull(i.endedAt),
              isNull(i.supersededAt),
              isNull(i.consumedAt),
            ),
          )
          .returning({ id: i.id });
        if (!retired) return;
        if (!taskStepId) return { target: undefined };
        if (!receipt.launching) {
          await tx
            .update(d)
            .set(
              disabled
                ? { state: 'disabled', reason: 'disabled', settledAt: sql`clock_timestamp()` }
                : { state: 'prompt_pending', reason: 'superseded' },
            )
            .where(
              and(
                eq(d.receiverTaskId, taskId),
                eq(d.promptInvocationId, invocationId),
                eq(d.state, 'prompt_reserved'),
              ),
            );
        }
        const s = schema.taskSteps;
        const [target] = await tx
          .select({
            stepId: s.stepId,
            round: s.round,
            epoch: t.orchestrationEpoch,
            userId: t.userId,
          })
          .from(s)
          .innerJoin(t, eq(t.id, s.taskId))
          .where(
            and(
              eq(s.id, taskStepId),
              eq(t.id, taskId),
              eq(t.currentStepId, s.stepId),
              eq(t.currentRound, s.round),
              eq(t.status, 'running'),
              isNull(t.deadAt),
              inArray(s.status, ['running', 'waiting_cli']),
            ),
          );
        return { target };
      });
    },
  };
}
