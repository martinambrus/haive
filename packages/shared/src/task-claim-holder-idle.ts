import { and, eq, inArray, sql } from 'drizzle-orm';
import { schema, type Database, type DbTx } from '@haive/database';
import { CONFIG_KEYS, configService } from './config/config.service.js';

export interface ClaimHolderWait {
  status: string;
  pausedAt: Date | null;
  deadAt: Date | null;
  budgetParkedAt?: Date | null;
  step: {
    status: string;
    waitingStartedAt: Date | null;
    claimWaitId: string | null;
    providerWaitProviderId: string | null;
    integrationWait: { causes: readonly unknown[] } | null;
  } | null;
}

/** Only an unanswered form on the current step is a person wait. Death/failure
 * does not release a claim; it simply supplies no human-wait signal. */
export function holderWaitingOnPerson(
  holder: ClaimHolderWait,
  nowMs: number,
  thresholdMinutes: number,
): boolean {
  const step = holder.step;
  return (
    !holder.pausedAt &&
    !holder.budgetParkedAt &&
    !holder.deadAt &&
    ['waiting_user', 'waiting_pr'].includes(holder.status) &&
    step?.status === 'waiting_form' &&
    // A claim's stamp times the park, not a guidance form opened inside it.
    !step.claimWaitId &&
    step.waitingStartedAt !== null &&
    !step.providerWaitProviderId &&
    !step.integrationWait?.causes.length &&
    nowMs - step.waitingStartedAt.getTime() >= thresholdMinutes * 60_000
  );
}

export async function holderIdleThresholdMinutes(): Promise<number> {
  const raw = await configService.get(CONFIG_KEYS.CROSS_TASK_HOLDER_IDLE_MINUTES);
  const value = raw === null || raw.trim() === '' ? NaN : Number(raw);
  return Number.isSafeInteger(value) && value >= 1 ? value : 60;
}

/** Private server-side read. IDs stay inside the projection, never in the response
 * for another owner's holder. The clock comes from the same SQL statement. */
export async function readHolderPersonWaits(
  db: Database | DbTx,
  holderIds: string[],
  thresholdMinutes: number,
): Promise<Map<string, boolean>> {
  if (!holderIds.length) return new Map();
  const rows = await db
    .select({
      id: schema.tasks.id,
      status: schema.tasks.status,
      pausedAt: schema.tasks.pausedAt,
      budgetParkedAt: schema.tasks.budgetParkedAt,
      deadAt: schema.tasks.deadAt,
      step: {
        status: schema.taskSteps.status,
        waitingStartedAt: schema.taskSteps.waitingStartedAt,
        claimWaitId: schema.taskSteps.claimWaitId,
        providerWaitProviderId: schema.taskSteps.providerWaitProviderId,
        integrationWait: schema.taskSteps.integrationWait,
      },
      nowMs: sql<number>`extract(epoch from clock_timestamp()) * 1000`,
    })
    .from(schema.tasks)
    .leftJoin(
      schema.taskSteps,
      and(
        eq(schema.taskSteps.taskId, schema.tasks.id),
        eq(schema.taskSteps.stepId, schema.tasks.currentStepId),
        eq(schema.taskSteps.round, schema.tasks.currentRound),
      ),
    )
    .where(inArray(schema.tasks.id, holderIds));
  return new Map(
    rows.map((row) => [row.id, holderWaitingOnPerson(row, Number(row.nowMs), thresholdMinutes)]),
  );
}
