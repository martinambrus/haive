import { and, eq, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import type { CliCommandSpec } from '../cli-adapters/types.js';

export const STEP_SUMMARY_TIMEOUT_MS = 60_000;
export const SUMMARY_DISPATCH_EVENT = 'cli.step_summary_dispatch';

type SummaryDispatchMetadata = Pick<
  CliCommandSpec,
  'maskAgentDefinitions' | 'agentRules' | 'houseRules' | 'sandboxToolchain' | 'judgeInstructions'
>;

/** Only dispatch metadata: never persist argv, credentials or another copy of the prompt. */
export function summaryDispatchMetadata(spec: SummaryDispatchMetadata): SummaryDispatchMetadata {
  return {
    maskAgentDefinitions: spec.maskAgentDefinitions,
    judgeInstructions: spec.judgeInstructions,
    agentRules: spec.agentRules,
    houseRules: spec.houseRules,
    sandboxToolchain: spec.sandboxToolchain,
  };
}

/** A death between reservation and enqueue must leave enough evidence to rebuild the spec.
 * Keep the metadata and reservation atomic; an event failure rolls the reservation back too. */
export async function reserveStepSummary(
  db: Database,
  values: typeof schema.cliInvocations.$inferInsert,
  spec: CliCommandSpec,
): Promise<{ id: string } | undefined> {
  return db.transaction(async (tx) => {
    const [row] = await tx.insert(schema.cliInvocations).values(values).returning({
      id: schema.cliInvocations.id,
    });
    if (row)
      await tx.insert(schema.taskEvents).values({
        taskId: values.taskId,
        taskStepId: null,
        eventType: SUMMARY_DISPATCH_EVENT,
        payload: { version: 1, invocationId: row.id, spec: summaryDispatchMetadata(spec) },
      });
    return row;
  });
}

/** These fields are not reconstructible from the effective prompt: in particular an image
 * identity and a mask decision must not be guessed from today's settings or repository files.
 * Pre-snapshot rows can only retain whatever stamps they already recorded. */
export async function readSummaryDispatchMetadata(
  db: Database,
  row: typeof schema.cliInvocations.$inferSelect,
): Promise<SummaryDispatchMetadata> {
  const event = await db.query.taskEvents.findFirst({
    where: and(
      eq(schema.taskEvents.taskId, row.taskId),
      eq(schema.taskEvents.eventType, SUMMARY_DISPATCH_EVENT),
      sql`${schema.taskEvents.payload}->>'invocationId' = ${row.id}`,
    ),
  });
  const payload = event?.payload as
    { version?: number; spec?: SummaryDispatchMetadata } | undefined;
  if (payload?.version === 1 && payload.spec) return summaryDispatchMetadata(payload.spec);
  return {
    ...(row.agentRules ? { agentRules: row.agentRules } : {}),
    ...(row.houseRules ? { houseRules: row.houseRules } : {}),
  };
}
