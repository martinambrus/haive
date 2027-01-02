import { eq, sql } from 'drizzle-orm';
import { schema, type Database, type DbTx } from '@haive/database';
import { sumNormalizedTokens } from '../stats/tokens.js';
import { addBudgetUsd } from '../task-budget.js';
import { realCostRowSql, notionalCostRowSql, pricedCostRowSql } from './cost.js';
import { tokenProviderSql } from './token-provider.js';
import { outputUnknownRowSql } from './output-tokens.js';

/** One read of EVERY invocation owned by the task, including superseded attempts,
 * retries, summaries, sub-agents, mining and refuters, with or without step links.
 * Deliberately differs from statistics' attribution/supersession reporting predicate;
 * that reporting predicate remains unchanged. Stored cost decisions are never repriced. */
export async function loadTaskBudgetUsage(db: Database | DbTx, taskId: string) {
  const inv = schema.cliInvocations;
  const tu = inv.tokenUsage;
  const rows = await db
    .select({
      provider: tokenProviderSql(),
      inputTokens: sql<number>`coalesce(sum((${tu}->>'inputTokens')::numeric), 0)::double precision`,
      outputTokens: sql<number | null>`sum((${tu}->>'outputTokens')::numeric)::double precision`,
      cacheReadTokens: sql<number>`coalesce(sum((${tu}->>'cacheReadTokens')::numeric), 0)::double precision`,
      cacheCreationTokens: sql<number>`coalesce(sum((${tu}->>'cacheCreationTokens')::numeric), 0)::double precision`,
      storedTotal: sql<number>`coalesce(sum((${tu}->>'totalTokens')::numeric), 0)::double precision`,
      realCostUsd: sql<string>`coalesce(sum(case when ${tu} is not null then ${realCostRowSql()} else 0 end), 0)::text`,
      notionalCostUsd: sql<string>`coalesce(sum(case when ${tu} is not null then ${notionalCostRowSql()} else 0 end), 0)::text`,
      usageMissing: sql<number>`count(*) filter (where ${inv.startedAt} is not null and ${inv.endedAt} is not null and ${tu} is null)::int`,
      unpriced: sql<number>`count(*) filter (where ${inv.endedAt} is not null and ${tu} is not null and not ${pricedCostRowSql()})::int`,
      inFlightCount: sql<number>`count(*) filter (where ${inv.startedAt} is not null and ${inv.endedAt} is null)::int`,
      outputUnknownCount: sql<number>`count(*) filter (where ${inv.endedAt} is not null and ${outputUnknownRowSql(tu)})::int`,
      usageCount: sql<number>`count(*) filter (where ${tu} is not null)::int`,
    })
    .from(inv)
    .leftJoin(schema.cliProviders, eq(schema.cliProviders.id, inv.cliProviderId))
    .where(eq(inv.taskId, taskId))
    .groupBy(tokenProviderSql());

  const known = rows.filter((row) => row.provider !== null);
  // Without a provider link or a protocol identity, retain the recorded total
  // as partial evidence rather than guess an input convention.
  const unknown = rows.filter((row) => row.provider === null);
  const sum = (key: 'usageMissing' | 'unpriced' | 'inFlightCount' | 'outputUnknownCount') =>
    rows.reduce((total, row) => total + row[key], 0);
  const realCostUsd = addBudgetUsd(...rows.map((row) => row.realCostUsd));
  const notionalCostUsd = addBudgetUsd(...rows.map((row) => row.notionalCostUsd));
  const usageMissing = sum('usageMissing');
  const unpriced = sum('unpriced');
  const inFlightCount = sum('inFlightCount');
  const outputUnknownCount = sum('outputUnknownCount');
  const unknownProviderCount = unknown.reduce((total, row) => total + row.usageCount, 0);
  return {
    totalTokens:
      sumNormalizedTokens(known).totalTokens +
      unknown.reduce((total, row) => total + row.storedTotal, 0),
    realCostUsd,
    notionalCostUsd,
    costUsd: addBudgetUsd(realCostUsd, notionalCostUsd),
    usageMissing,
    unpriced,
    inFlightCount,
    outputUnknownCount,
    unknownProviderCount,
    partial: usageMissing + unpriced + outputUnknownCount + unknownProviderCount > 0,
  };
}
