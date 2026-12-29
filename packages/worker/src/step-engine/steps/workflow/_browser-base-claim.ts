import { randomBytes } from 'node:crypto';
import { schema } from '@haive/database';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { StepContext } from '../../step-definition.js';
import { assertPassOwnsStep, StepSupersededError } from '../../step-ownership.js';

type Pass = Parameters<typeof assertPassOwnsStep>[1] & Pick<StepContext, 'db'>;
type Tx = Parameters<typeof assertPassOwnsStep>[0];
const events = schema.taskEvents;
const finished = 'browser.base_replay_finished';
const claimed = 'browser.base_replay_claimed';

async function latestStart(tx: Tx, taskId: string) {
  const start = await tx.query.taskEvents.findFirst({
    where: and(eq(events.taskId, taskId), eq(events.eventType, 'task.running')),
    columns: { id: true },
    orderBy: [desc(events.createdAt), desc(events.id)],
  });
  return start?.id;
}

export type Reproduction = {
  kind: 'reproduced';
  baseSha: string;
  httpStatus: number;
  treeDigest: string | null;
};
export type ReplayClaim = { attempt: string; startEventId: string; previous?: Reproduction };
export type ReplayResult =
  { kind: 'inconclusive'; reason: string } | { kind: 'healthy' } | Reproduction;

/** The step lock serializes deliveries. A START survives both recovery's epoch
 * change and Retry's generation change. Never resume an interrupted boot. */
export function claimReplay(
  ctx: Pass,
  iteration: number,
  evidence?: string,
  reservation?: { attempt: string; signal: AbortSignal },
): Promise<ReplayClaim | null> {
  return checkReplay(ctx, iteration, evidence, async (tx, startEventId) => {
    // A deadline can expire while the transaction waits for the step lock.
    reservation?.signal.throwIfAborted();
    const claim = { startEventId, attempt: reservation?.attempt ?? randomBytes(4).toString('hex') };
    await tx.insert(events).values({
      taskId: ctx.taskId,
      taskStepId: ctx.taskStepId,
      eventType: claimed,
      payload: {
        ...claim,
        evidence,
        iteration,
        round: ctx.round,
        generation: ctx.rerunGeneration,
      },
    });
    reservation?.signal.throwIfAborted();
    return claim;
  });
}

// Check ownership and prior attempts before sampling the live task. Only the
// locked recheck in claimReplay can authorize a new base runner.
export function inspectReplay(ctx: Pass, iteration: number, evidence: string) {
  return checkReplay(ctx, iteration, evidence, () => 'available' as const);
}

function checkReplay<T>(
  ctx: Pass,
  iteration: number,
  evidence: string | undefined,
  available: (tx: Tx, startEventId: string) => T | Promise<T>,
): Promise<ReplayClaim | null | T> {
  return ctx.db.transaction(async (tx) => {
    await assertPassOwnsStep(tx, ctx);
    const startEventId = await latestStart(tx, ctx.taskId);
    if (!startEventId) return null;
    const prior = await tx.query.taskEvents.findFirst({
      columns: { taskStepId: true, payload: true },
      where: and(
        eq(events.taskId, ctx.taskId),
        eq(events.eventType, claimed),
        sql`${events.payload}->>'startEventId' = ${startEventId}`,
      ),
    });
    if (prior) {
      // A redelivery can use a finished match only after the caller verifies
      // the fork point and the entire change again. Never boot on a cache miss.
      const payload = prior.payload;
      if (
        !evidence ||
        prior.taskStepId !== ctx.taskStepId ||
        payload?.generation !== ctx.rerunGeneration ||
        payload?.iteration !== iteration ||
        payload?.round !== ctx.round ||
        payload?.evidence !== evidence ||
        typeof payload.attempt !== 'string'
      )
        return null;
      const attempt = payload.attempt;
      const completed = await tx.query.taskEvents.findFirst({
        columns: { payload: true },
        where: and(
          eq(events.taskId, ctx.taskId),
          eq(events.taskStepId, ctx.taskStepId),
          eq(events.eventType, finished),
          sql`${events.payload}->>'startEventId' = ${startEventId}`,
          sql`${events.payload}->>'attempt' = ${attempt}`,
        ),
      });
      const match = completed?.payload;
      if (
        match?.kind !== 'reproduced' ||
        typeof match.treeDigest !== 'string' ||
        typeof match.baseSha !== 'string' ||
        typeof match.httpStatus !== 'number'
      )
        return null;
      return {
        attempt,
        startEventId,
        previous: {
          kind: 'reproduced',
          treeDigest: match.treeDigest,
          baseSha: match.baseSha,
          httpStatus: match.httpStatus,
        },
      };
    }
    return available(tx, startEventId);
  });
}

export function finishReplay(ctx: Pass, claim: ReplayClaim, result: ReplayResult) {
  return ctx.db.transaction(async (tx) => {
    await assertPassOwnsStep(tx, ctx);
    if ((await latestStart(tx, ctx.taskId)) !== claim.startEventId)
      throw new StepSupersededError(ctx.taskStepId);
    await tx.insert(events).values({
      taskId: ctx.taskId,
      taskStepId: ctx.taskStepId,
      eventType: finished,
      payload: { ...claim, ...result },
    });
  });
}

// Only a boot has an attempt ID. An exit without one cannot replace a finished
// match when another delivery looks up that attempt.
export function recordReplayExit(
  ctx: Pass,
  result: { kind: 'inconclusive' | 'skipped'; reason: string },
) {
  return ctx.db.transaction(async (tx) => {
    await assertPassOwnsStep(tx, ctx);
    const startEventId = await latestStart(tx, ctx.taskId);
    if (!startEventId) return false;
    // The same unsupported runtime can persist across several fix rounds.
    if (result.kind === 'skipped') {
      const prior = await tx.query.taskEvents.findFirst({
        columns: { id: true },
        where: and(
          eq(events.taskId, ctx.taskId),
          eq(events.eventType, finished),
          sql`${events.payload}->>'startEventId' = ${startEventId}`,
          sql`${events.payload}->>'kind' = ${result.kind}`,
        ),
      });
      if (prior) return false;
    }
    await tx.insert(events).values({
      taskId: ctx.taskId,
      taskStepId: ctx.taskStepId,
      eventType: finished,
      payload: { startEventId, kind: result.kind, reason: result.reason },
    });
    return true;
  });
}
