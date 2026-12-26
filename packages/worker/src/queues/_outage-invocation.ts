import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { fatalClassFromMessage } from './cli-exec/failure-class.js';

/** The newest ended, not superseded invocation of a step that failed on a provider outage; with
 *  `refusedProviderId`, only that provider's rate limits (what a rate-limit watch waits on). */
export async function latestOutageInvocation(
  db: Database,
  taskStepId: string,
  refusedProviderId?: string,
): Promise<{
  reason: 'rate_limit' | 'server_error';
  cliProviderId: string | null;
  errorMessage: string | null;
  endedAt: Date | null;
} | null> {
  const ended = await db
    .select({
      errorMessage: schema.cliInvocations.errorMessage,
      cliProviderId: schema.cliInvocations.cliProviderId,
      endedAt: schema.cliInvocations.endedAt,
    })
    .from(schema.cliInvocations)
    .where(
      and(
        eq(schema.cliInvocations.taskStepId, taskStepId),
        isNotNull(schema.cliInvocations.endedAt),
        isNull(schema.cliInvocations.supersededAt),
        isNotNull(schema.cliInvocations.errorMessage),
        refusedProviderId ? eq(schema.cliInvocations.cliProviderId, refusedProviderId) : undefined,
      ),
    )
    .orderBy(desc(schema.cliInvocations.endedAt))
    .limit(50);
  for (const run of ended) {
    const reason = fatalClassFromMessage(run.errorMessage);
    if (reason === 'rate_limit' || (reason === 'server_error' && !refusedProviderId)) {
      return { reason, ...run };
    }
  }
  return null;
}
