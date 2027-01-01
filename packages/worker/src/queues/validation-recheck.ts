import { and, desc, eq, lte, or, sql } from 'drizzle-orm';
import { logger } from '@haive/shared';
import { isCustomStepId } from '@haive/shared/modularity';
import { TaskCancelledError } from '@haive/shared/step';
import { schema, type Database } from '@haive/database';
import type { StepDefinition } from '../step-engine/step-definition.js';
import {
  affectedValidationFiles,
  readValidationSnapshot,
  type ValidationSnapshot,
} from '../step-engine/steps/workflow/_validation-snapshot.js';
import type { ResolvedTaskContext } from './run-list.js';
import { DEFAULT_MAX_FIX_ROUNDS } from '../step-engine/steps/workflow/_fix-loop.js';

const VALIDATE = '07b-phase-4-validate';
const RECONCILE = '07c-ddev-reconcile';
export const VALIDATION_RECHECK_EVENT = 'validation.recheck_requested';

export class ValidationSnapshotError extends Error {
  constructor(message?: string) {
    super(
      message ??
        'Cannot snapshot final changes after two read attempts. Retry this step; if it repeats, check Git access and workspace readability.',
    );
    this.name = 'ValidationSnapshotError';
  }
}

export interface ValidationSuccessor {
  next: StepDefinition | undefined;
  round: number;
  recheck?: { sourceStepId: string; resumeStepId: string | null; affectedFiles: string[] };
  evaluateFixLoop?: true;
}

/** A successful late fixer is not a defect: use fresh rows for 07c/07b, then resume AFTER it.
 * The return address is committed with the task pointer, so crash recovery and Retry need no
 * in-memory cursor. The ordinary fix loop still handles real findings and owns its own budget.
 * Revalidation conservatively reviews the whole final task change, including the affected paths. */
export async function validationSuccessor(
  db: Database,
  ctx: ResolvedTaskContext,
  stepId: string,
  round: number,
  steps: readonly StepDefinition[],
  output: unknown,
  resumeAt?: string,
): Promise<ValidationSuccessor> {
  const ids = steps.map((s) => s.metadata.id);
  const index = ids.indexOf(stepId);
  const validateIndex = ids.indexOf(VALIDATE);
  const commitIndex = ids.indexOf('10-gate-3-commit');
  const ordinary = { next: steps[index + 1], round };
  if (validateIndex < 0 || index < validateIndex || (commitIndex >= 0 && index >= commitIndex)) {
    return ordinary;
  }
  let resumeStepId = resumeAt ?? ordinary.next?.metadata.id ?? null;
  let before: ValidationSnapshot | null | undefined;
  if (stepId === VALIDATE) {
    const event =
      round === 0
        ? undefined
        : await db.query.taskEvents.findFirst({
            where: and(
              eq(schema.taskEvents.taskId, ctx.taskId),
              eq(schema.taskEvents.eventType, VALIDATION_RECHECK_EVENT),
              sql`${schema.taskEvents.payload}->>'round' = ${String(round)}`,
            ),
            orderBy: [desc(schema.taskEvents.createdAt)],
          });
    if (event) resumeStepId = (event.payload as { resumeStepId: string | null }).resumeStepId;
    const validation = output as {
      runtimeChanged?: true;
      validationSnapshot?: ValidationSnapshot | null;
    } | null;
    const resumed = (): ValidationSuccessor => {
      if (!event) return ordinary;
      if (resumeStepId === null) return { next: undefined, round };
      const next = steps.find((s) => s.metadata.id === resumeStepId);
      if (!next) throw new Error(`Validation return step ${resumeStepId} is not in the run list`);
      return { next, round };
    };
    if (!validation?.runtimeChanged) return resumed();
    if (ids.indexOf(RECONCILE) < 0 || ids.indexOf(RECONCILE) >= validateIndex) {
      // A pinned custom/old-order list may have no earlier runtime reconcile step.
      // Keep its ordinary verdict routing, even when the snapshot is unreadable.
      return { ...resumed(), evaluateFixLoop: true };
    }
    const task = await db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { maxFixRounds: true },
    });
    const counts = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.taskEvents)
      // Events written before sourceStepId existed still identify their source row.
      .leftJoin(schema.taskSteps, eq(schema.taskSteps.id, schema.taskEvents.taskStepId))
      .where(
        and(
          eq(schema.taskEvents.taskId, ctx.taskId),
          eq(schema.taskEvents.eventType, VALIDATION_RECHECK_EVENT),
          or(
            sql`${schema.taskEvents.payload}->>'sourceStepId' = ${VALIDATE}`,
            eq(schema.taskSteps.stepId, VALIDATE),
          ),
        ),
      );
    if ((counts[0]?.n ?? 0) >= (task?.maxFixRounds ?? DEFAULT_MAX_FIX_ROUNDS)) {
      return { ...resumed(), evaluateFixLoop: true };
    }
    before = validation.validationSnapshot;
  } else {
    // Prompt capabilities select a provider. Even an empty list leaves its shell able to
    // edit the worktree. Other steps opt in explicitly. Comparing against the 07b
    // snapshot can also reveal edits by intervening steps that did not opt in.
    if (steps[index]?.editsCodeOrTests !== true && !isCustomStepId(stepId)) return ordinary;
    const validated = await db.query.taskSteps.findFirst({
      where: and(
        eq(schema.taskSteps.taskId, ctx.taskId),
        eq(schema.taskSteps.stepId, VALIDATE),
        eq(schema.taskSteps.status, 'done'),
        lte(schema.taskSteps.round, round),
      ),
      orderBy: [desc(schema.taskSteps.round)],
    });
    // A type may intentionally omit or skip validation. Do not introduce it off-list.
    if (!validated) return ordinary;
    before = (validated.output as { validationSnapshot?: ValidationSnapshot | null } | null)
      ?.validationSnapshot;
  }
  const after = await readQueueValidationSnapshot(db, ctx);
  if (after === null) throw new ValidationSnapshotError();
  const affectedFiles = affectedValidationFiles(before, after);
  if (stepId !== VALIDATE && before && affectedFiles.length === 0) return ordinary;
  return {
    next:
      ids.indexOf(RECONCILE) >= 0 && ids.indexOf(RECONCILE) < validateIndex
        ? steps[ids.indexOf(RECONCILE)]
        : steps[validateIndex],
    round: round + 1,
    recheck: { sourceStepId: stepId, resumeStepId, affectedFiles },
  };
}

/** The step's cancellation poll ends before its queue handoff. Give this bounded read its own
 * task/epoch poll, including the insight continuation path, and always release the timer. */
async function readQueueValidationSnapshot(db: Database, ctx: ResolvedTaskContext) {
  const controller = new AbortController();
  let reading = false;
  const timer = setInterval(() => {
    if (reading || controller.signal.aborted) return;
    reading = true;
    void db.query.tasks
      .findFirst({
        where: eq(schema.tasks.id, ctx.taskId),
        columns: { status: true, orchestrationEpoch: true },
      })
      .then((task) => {
        if (
          task?.status === 'cancelled' ||
          task?.status === 'failed' ||
          (task && task.orchestrationEpoch > ctx.orchestrationEpoch)
        )
          controller.abort();
      })
      .catch((err: unknown) => {
        logger.warn({ err, taskId: ctx.taskId }, 'validation snapshot cancel poll failed');
      })
      .finally(() => {
        reading = false;
      });
  }, 2_000);
  const throwIfCancelled = () => {
    if (controller.signal.aborted) throw new TaskCancelledError();
  };
  try {
    const snapshot = await readValidationSnapshot({ db, taskId: ctx.taskId, throwIfCancelled });
    throwIfCancelled();
    return snapshot;
  } finally {
    clearInterval(timer);
  }
}
