import { sql } from 'drizzle-orm';
import { schema } from '@haive/database';
import type { CliProviderName } from '../types/index.js';

/** Model names and display labels cannot identify a deleted CLI. These sources
 * are written only by their respective execution protocols; other rows stay unknown. */
export function tokenProviderSql() {
  return sql<CliProviderName | null>`coalesce(${schema.cliProviders.name}::text,
    case ${schema.cliInvocations.modelIdentity}->>'source'
      when 'antigravity-log' then 'antigravity'
      when 'gemini-stats' then 'gemini'
      when 'codex-app-server' then 'codex'
      else null end)`;
}
