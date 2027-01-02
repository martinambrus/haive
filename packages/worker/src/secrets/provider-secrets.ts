import { providerCredentialNames } from '../cli-adapters/credential-env.js';
import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import {
  envelopeDecrypt,
  hasMuseCodeDestinationOverride,
  type CliProviderName,
  isEndpointEnvName,
  loginDestinations,
  providerKeyDestinations,
  secretsService,
  sendsSecretElsewhere,
} from '@haive/shared';
import { CLAUDE_USAGE_OAUTH_SECRET } from '@haive/shared/claude-oauth';

// Read by name by the worker only, never part of a container environment.
// resolveProviderSecrets skips these; readProviderSecret reads them.
export const WORKER_ONLY_SECRET_NAMES: ReadonlySet<string> = new Set([CLAUDE_USAGE_OAUTH_SECRET]);

// A subscription login a row may keep after it was switched to an API key. The row's mode decides
// which credential the CLI gets (owner decision 2026-12-24), so an api_key row never passes it on.
const LOGIN_TOKEN = 'CLAUDE_CODE_OAUTH_TOKEN';
export const LOGIN_TOKEN_SECRET_NAMES: ReadonlySet<string> = new Set([LOGIN_TOKEN]);

/** A worker-only name is a key of the encrypted store; a typed plain-env entry of the same
 *  name must not become a container env var. Returns a new object; the input is not mutated. */
export function omitWorkerOnlyEnv(
  envVars: Record<string, string> | null | undefined,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(envVars ?? {}).filter(([name]) => !WORKER_ONLY_SECRET_NAMES.has(name)),
  );
}

/** META_API_KEY belongs only to a native API-key row; native rows never receive another CLI's
 *  authentication variables. Other arbitrary service secrets retain their existing behaviour. */
export function providerCredentialEnv(
  provider: { name?: CliProviderName; authMode?: string },
  env: Record<string, string>,
): Record<string, string> {
  const foreign = providerCredentialNames();
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => {
      if (name === 'META_API_KEY')
        return provider.name === 'muse-code' && provider.authMode === 'api_key';
      return provider.name !== 'muse-code' || !foreign.has(name);
    }),
  );
}

/** A row's plain env for a container: no worker-only name and no login token. A row may hold one
 *  there until the committed secret move removes it, and a CLI gets it only from
 *  resolveProviderSecrets, which keeps it from a row that may not send it. */
export function providerPlainEnv(provider: {
  envVars?: Record<string, string> | null;
  name?: CliProviderName;
  authMode?: string;
}): Record<string, string> {
  return providerCredentialEnv(
    provider,
    Object.fromEntries(
      Object.entries(omitWorkerOnlyEnv(provider.envVars)).filter(
        ([name]) => !LOGIN_TOKEN_SECRET_NAMES.has(name),
      ),
    ),
  );
}

/** The resolver for every env builder, and the only source of a row's login token. */
export async function resolveProviderSecrets(
  db: Database,
  providerId: string,
): Promise<Record<string, string>> {
  const provider = await db.query.cliProviders.findFirst({
    where: eq(schema.cliProviders.id, providerId),
  });
  if (provider && hasMuseCodeDestinationOverride(provider))
    throw new Error('Muse Code endpoint/config overrides are not verified');
  const resolved = providerCredentialEnv(
    provider ?? {},
    await storedSecrets(db, providerId, provider?.authMode, provider?.name),
  );
  // A row an older release saved holds its login in plain env until the committed secret move.
  const plain = provider?.envVars?.[LOGIN_TOKEN];
  if (provider && provider.name !== 'muse-code' && provider.authMode !== 'api_key' && plain?.trim())
    resolved[LOGIN_TOKEN] ??= plain;
  if (provider?.name !== 'claude-code' || !(LOGIN_TOKEN in resolved)) return resolved;
  if (!(await isStrayLogin(db, provider, resolved))) return resolved;
  delete resolved[LOGIN_TOKEN];
  const authMessage = 'The stored Claude login was entered for another address. Log in again.';
  await db
    .update(schema.cliProviders)
    .set({ authStatus: 'auth_expired', authMessage })
    .where(eq(schema.cliProviders.id, providerId));
  return resolved;
}

/** Releases before T943 copied a shared login to every row of its set. A row connecting elsewhere
 *  keeps one only if each row the audit says it came from connects there too, and has saved no
 *  endpoint change since its own token was written. */
async function isStrayLogin(
  db: Database,
  row: typeof schema.cliProviders.$inferSelect,
  secrets: Record<string, string>,
  // The write that copied the token from `row`, once the walk has left the row asked about.
  copy?: { id: string; createdAt: Date },
  // Audit events already followed: every join adds a link, so the path has no natural limit.
  seen = new Set<string>(),
): Promise<boolean> {
  const reaches = (r: typeof row, s: Record<string, string>) =>
    providerKeyDestinations('claude-code', { ...providerPlainEnv(r), ...s });
  const reached = reaches(row, secrets);
  if (!sendsSecretElsewhere(loginDestinations('claude-code', []), reached)) return false;
  const a = schema.auditEvents;
  const written = await db.query.auditEvents.findFirst({
    where: and(
      eq(a.targetId, row.id),
      inArray(a.action, ['cli_provider.secret.set', 'cli_provider.clone']),
      sql`(${a.metadata}->>'secretName' = ${LOGIN_TOKEN} or ${a.metadata}->'secretNames' ? ${LOGIN_TOKEN})`,
      copy && lt(a.createdAt, new Date(copy.createdAt.getTime() + 1)),
    ),
    orderBy: desc(a.createdAt),
  });
  // A row copied from is compared by its settings now, and the audit keeps no older address.
  if (copy && (await movedSince(db, row.id, (written ?? copy).id))) return true;
  const meta = written?.metadata as Record<string, string | undefined> | undefined;
  const from = meta?.viaProviderId ?? meta?.sourceProviderId;
  if (!written || !from || from === row.id || seen.has(written.id)) return false;
  const source = await db.query.cliProviders.findFirst({ where: eq(schema.cliProviders.id, from) });
  if (!source) return true;
  const held = await storedSecrets(db, from, source.authMode);
  const entered = loginDestinations('claude-code', reaches(source, held));
  if (sendsSecretElsewhere(entered, reached)) return true;
  // Then the source's own copy, as it stood when this one was made from it.
  return isStrayLogin(db, source, held, written, seen.add(written.id));
}

/** Whether the row saved a change to an endpoint variable after the audit event. */
async function movedSince(db: Database, providerId: string, eventId: string): Promise<boolean> {
  const a = schema.auditEvents;
  const later = await db.query.auditEvents.findMany({
    where: and(
      eq(a.targetId, providerId),
      inArray(a.action, [
        'cli_provider.update',
        'cli_provider.secret.set',
        'cli_provider.secret.delete',
      ]),
      // Compared in SQL: a Date drops the microseconds that order the events of one save.
      sql`${a.createdAt} > (select created_at from audit_events where id = ${eventId})`,
    ),
    columns: { metadata: true },
  });
  return later.some(({ metadata }) => {
    const m = (metadata ?? {}) as {
      envNames?: string[];
      secretNames?: string[];
      secretName?: string;
    };
    const names = [...(m.envNames ?? []), ...(m.secretNames ?? []), m.secretName ?? ''];
    return names.some((name) => isEndpointEnvName(name, 'claude-code'));
  });
}

async function storedSecrets(
  db: Database,
  providerId: string,
  authMode: string | undefined,
  providerName?: CliProviderName,
): Promise<Record<string, string>> {
  const rows = await db.query.cliProviderSecrets.findMany({
    where: eq(schema.cliProviderSecrets.providerId, providerId),
  });
  if (rows.length === 0) return {};
  // The API refuses an endpoint-named secret, but one saved before that rule would be merged over
  // the native row's env unseen: refuse by name, before anything is decrypted.
  if (
    providerName === 'muse-code' &&
    rows.some((row) => isEndpointEnvName(row.secretName, providerName))
  )
    throw new Error('Muse Code endpoint/config overrides are not verified');
  const apiKeyMode = authMode === 'api_key';
  const masterKek = await secretsService.getMasterKek();
  const resolved: Record<string, string> = {};
  for (const row of rows) {
    if (WORKER_ONLY_SECRET_NAMES.has(row.secretName)) continue;
    if (apiKeyMode && LOGIN_TOKEN_SECRET_NAMES.has(row.secretName)) continue;
    const value = envelopeDecrypt(
      { encryptedValue: row.encryptedValue, encryptedDek: row.encryptedDek },
      masterKek,
    );
    // An empty or blank stored value means not set; injecting it would shadow a same-named adapter
    // default or plain env value.
    if (value.trim() === '') continue;
    resolved[row.secretName] = value;
  }
  return resolved;
}

/** By-name reader for code inside the worker. Includes worker-only names; the result must
 *  never be merged into an env. */
export async function readProviderSecret(
  db: Database,
  providerId: string,
  secretName: string,
): Promise<string | null> {
  const row = await db.query.cliProviderSecrets.findFirst({
    where: and(
      eq(schema.cliProviderSecrets.providerId, providerId),
      eq(schema.cliProviderSecrets.secretName, secretName),
    ),
  });
  if (!row) return null;
  const masterKek = await secretsService.getMasterKek();
  return envelopeDecrypt(
    { encryptedValue: row.encryptedValue, encryptedDek: row.encryptedDek },
    masterKek,
  );
}
