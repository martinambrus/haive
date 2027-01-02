import { sql } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { CliProviderName } from '../types/index.js';

/** Model names and display labels cannot identify a deleted CLI. These sources and rawLabels
 * are written only by their respective execution protocols; other rows stay unknown. */
export function tokenProviderSql() {
  return sql<CliProviderName | null>`coalesce(${schema.cliProviders.name}::text,
    case
      when ${schema.cliInvocations.modelIdentity}->'rawLabels' is not null then 'antigravity'
      when ${schema.cliInvocations.modelIdentity}->>'source' = 'antigravity-log' then 'antigravity'
      when ${schema.cliInvocations.modelIdentity}->>'source' = 'gemini-stats' then 'gemini'
      when ${schema.cliInvocations.modelIdentity}->>'source' = 'codex-app-server' then 'codex'
      else null end)`;
}
