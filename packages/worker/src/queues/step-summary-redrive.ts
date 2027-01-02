import {
  readSummaryDispatchMetadata,
  STEP_SUMMARY_TIMEOUT_MS,
} from '../step-engine/step-summary-dispatch.js';
import { and, desc, eq, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { logger, type CliExecJobPayload } from '@haive/shared';
import { reconcileTaskBudget } from '@haive/shared/stats-server';
import { cliAdapterRegistry } from '../cli-adapters/registry.js';
import { cleanupTaskScratchWorkspace } from '../repo/scratch-workspace.js';
import { listSandboxesForInvocation } from '../sandbox/sandbox-kill.js';
import {
  enqueueCliInvocation,
  invocationHeld,
  readQueuedInvocationIds,
} from './cli-invocation-jobs.js';

const log = logger.child({ module: 'step-summary-redrive' });
export const SUMMARY_REDRIVE_MAX = 3;
export const SUMMARY_REDRIVE_STALE_MS = 5 * 60_000;
export const SUMMARY_REDRIVEN_EVENT = 'cli.step_summary_redriven';

export interface SummaryRedriveDeps {
  queuedInvocationIds(): Promise<Set<string> | null>;
  enqueue(payload: CliExecJobPayload, jobId: string, db: Database): Promise<void>;
  /** Null when docker could not say. */
  invocationSandboxes(invocationId: string): Promise<string[] | null>;
}

export const defaultSummaryRedriveDeps: SummaryRedriveDeps = {
  // The shared live-job reader retains the MEASURED BullMQ state rationale beside its list.
  queuedInvocationIds: readQueuedInvocationIds,
  enqueue: (payload, jobId, db) => enqueueCliInvocation(db, payload, jobId),
  invocationSandboxes: (invocationId) => listSandboxesForInvocation(invocationId),
};

const inv = schema.cliInvocations;
function unstartedSummary() {
  return and(
    isNull(inv.taskStepId),
    isNotNull(inv.summaryForStepId),
    isNull(inv.startedAt),
    isNull(inv.endedAt),
    isNull(inv.supersededAt),
  );
}

/** A recap that started before `cutoff` and never ended. */
function startedSummary(cutoff: Date) {
  return and(
    isNull(inv.taskStepId),
    isNotNull(inv.summaryForStepId),
    lt(inv.startedAt, cutoff),
    isNull(inv.endedAt),
    isNull(inv.supersededAt),
  );
}

/** Recover unstarted recaps. The normal handler still owns execution and completion.
 * A started recap whose queue job and sandbox are both gone is ended, never re-dispatched;
 * a run this process's handler is still on is neither ended nor re-dispatched;
 * the returned count is of re-dispatches only.
 * Claim/count under the invocation lock, then enqueue outside the transaction. An uncertain
 * add keeps its counted attempt and cooldown: Redis may already have accepted that job id.
 * Neither boot nor a second sweep can spend another attempt during the cooldown. */
export async function redriveStepSummaries(
  db: Database,
  deps: SummaryRedriveDeps = defaultSummaryRedriveDeps,
  opts: { staleMs?: number; maxAttempts?: number; retryDelayMs?: number } = {},
): Promise<number> {
  const cutoff = new Date(Date.now() - (opts.staleMs ?? SUMMARY_REDRIVE_STALE_MS));
  const candidates = await db
    .select({ id: inv.id, taskId: inv.taskId })
    .from(inv)
    .where(and(unstartedSummary(), lt(inv.createdAt, cutoff)));
  const started = await db
    .select({ id: inv.id, taskId: inv.taskId })
    .from(inv)
    .where(startedSummary(cutoff));
  if (!candidates.length && !started.length) return 0;
  const queued = await deps.queuedInvocationIds();
  if (queued === null) return 0;
  const owed = (id: string) => queued.has(id) || invocationHeld(id);
  for (const row of started) {
    if (owed(row.id)) continue;
    try {
      const sandboxes = await deps.invocationSandboxes(row.id);
      if (sandboxes === null || sandboxes.length > 0) continue;
      const ended = await db
        .update(inv)
        .set({
          endedAt: new Date(),
          exitCode: -1,
          errorMessage: 'Step summary run lost its queue job after it started',
        })
        .where(and(eq(inv.id, row.id), startedSummary(cutoff)))
        .returning({ id: inv.id });
      if (!ended.length) continue;
      log.warn({ invocationId: row.id }, 'ended a started step summary that lost its queue job');
      await cleanupTaskScratchWorkspace(db, row.taskId);
    } catch (err) {
      log.warn({ err, invocationId: row.id }, 'ending a lost step summary failed');
    }
  }
  let redriven = 0;
  for (const candidate of candidates) {
    if (owed(candidate.id)) continue;
    try {
      // Same gate as pickup: recompute usage if the latch has not been written yet.
      // It runs before taking any invocation lock and fails closed on unreadable usage.
      if (await reconcileTaskBudget(db, candidate.taskId, candidate.id)) continue;
      const claim = await db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(inv)
          .where(and(eq(inv.id, candidate.id), unstartedSummary(), lt(inv.createdAt, cutoff)))
          .for('no key update');
        if (!row) return null;
        const task = await tx.query.tasks.findFirst({ where: eq(schema.tasks.id, row.taskId) });
        if (!task) return null;
        const terminal = ['completed', 'cancelled', 'failed'].includes(task.status);
        if (!terminal && task.budgetParkedAt) return null;
        const attempts = await tx
          .select()
          .from(schema.taskEvents)
          .where(
            and(
              eq(schema.taskEvents.taskId, row.taskId),
              eq(schema.taskEvents.eventType, SUMMARY_REDRIVEN_EVENT),
              sql`${schema.taskEvents.payload}->>'invocationId' = ${row.id}`,
            ),
          )
          .orderBy(desc(schema.taskEvents.createdAt));
        const last = attempts[0];
        if (
          last &&
          last.createdAt.getTime() >= Date.now() - (opts.retryDelayMs ?? SUMMARY_REDRIVE_STALE_MS)
        )
          return null;
        const step = await tx.query.taskSteps.findFirst({
          where: eq(schema.taskSteps.id, row.summaryForStepId!),
        });
        // A summary inserted during Retry can escape that Retry's supersede sweep.
        // Never retarget its prompt to a later completion of the same step row.
        const staleStep =
          !step ||
          step.taskId !== row.taskId ||
          step.status !== 'done' ||
          !step.endedAt ||
          step.endedAt.getTime() > row.createdAt.getTime();
        const refusedTask = task.status === 'failed' || (!terminal && task.deadAt);
        // The user's "recaps off" switch. Superseded as well as ended: not a failed recap to show.
        const turnedOff = task.summaryLlmEnabled === false;
        if (
          turnedOff ||
          attempts.length >= (opts.maxAttempts ?? SUMMARY_REDRIVE_MAX) ||
          staleStep ||
          refusedTask
        ) {
          await tx
            .update(inv)
            .set({
              endedAt: new Date(),
              ...(turnedOff ? { supersededAt: new Date() } : {}),
              exitCode: -1,
              errorMessage: turnedOff
                ? 'Step summaries were turned off for this task before recovery'
                : staleStep
                  ? 'Step summary target was replaced before recovery'
                  : refusedTask
                    ? 'Step summary task no longer permits execution'
                    : 'Step summary re-dispatch limit reached before the invocation could start',
            })
            .where(and(eq(inv.id, row.id), unstartedSummary()));
          return { ended: true as const, taskId: row.taskId };
        }
        // Count preparation failures too: a removed or permanently invalid provider must not
        // leave its unstarted row (and scratch mount) live forever.
        const attempt = attempts.length + 1;
        await tx.insert(schema.taskEvents).values({
          taskId: row.taskId,
          taskStepId: null,
          eventType: SUMMARY_REDRIVEN_EVENT,
          payload: { version: 1, invocationId: row.id, attempt },
        });
        return {
          ended: false as const,
          row,
          userId: task.userId,
          endedAt: step!.endedAt!,
          attempt,
        };
      });
      if (!claim) continue;
      if (claim.ended) {
        await cleanupTaskScratchWorkspace(db, claim.taskId);
        continue;
      }
      const { row } = claim;
      const provider = row.cliProviderId
        ? await db.query.cliProviders.findFirst({
            where: eq(schema.cliProviders.id, row.cliProviderId),
          })
        : undefined;
      if (!provider || !provider.enabled) throw new Error('Summary provider is unavailable');
      // Rebuild the command only, with the stored effective prompt and provider; do not run
      // dispatch again, inject guidance again, or choose another provider. Exec resolves CWD.
      const spec = cliAdapterRegistry.get(provider.name).buildCliInvocation(provider, row.prompt, {
        disableTools: true,
        requireToolsOff: true,
        effortLevel: row.effort?.level ?? undefined,
      });
      Object.assign(spec, await readSummaryDispatchMetadata(db, row));
      spec.assignedAgentIds = row.assignedAgentIds ?? [];
      await deps.enqueue(
        {
          invocationId: row.id,
          taskId: row.taskId,
          taskStepId: null,
          userId: claim.userId,
          cliProviderId: row.cliProviderId,
          kind: 'cli',
          toolProfile: 'none',
          spec,
          timeoutMs: STEP_SUMMARY_TIMEOUT_MS,
          purpose: 'step_summary',
          summaryForStepId: row.summaryForStepId!,
          summaryForStepEndedAt: claim.endedAt.toISOString(),
        },
        `step-summary-${row.id}-${claim.attempt}`,
        db,
      );
      redriven++;
      log.info(
        { invocationId: row.id, attempt: claim.attempt },
        're-dispatched an unstarted step summary',
      );
    } catch (err) {
      log.warn({ err, invocationId: candidate.id }, 'step summary re-dispatch failed');
    }
  }
  return redriven;
}
