import { cliAuthScope, cliAuthSetWhere, type CliAuthProvider } from '@haive/shared/cli-auth-state';
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { schema, tryCliAuthLock, type Database } from '@haive/database';
import {
  isEmptyEnvelope,
  isEndpointEnvName,
  lockLoginSet,
  providerKeyDestinations,
  secretsService,
  sendsSecretElsewhere,
  upsertProviderSecret,
} from '@haive/shared';
import { insertAuditEvent, logAuditEvent, type AuditEvent } from './audit.js';

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];
type SetMember = { id: string; envVars?: Record<string, string> | null };

const claudeDestinations = (env: Record<string, string> | null | undefined) =>
  providerKeyDestinations('claude-code', env);

/** Rows that keep an endpoint variable as a secret, stored before that was refused: where they send
 * cannot be read from their env, so no token is copied to or from them. */
async function rowsWithEndpointSecrets(
  tx: Pick<Database, 'query'>,
  ids: string[],
): Promise<Set<string>> {
  const stored = await tx.query.cliProviderSecrets.findMany({
    where: inArray(schema.cliProviderSecrets.providerId, ids),
    columns: { providerId: true, secretName: true },
  });
  return new Set(stored.filter((s) => isEndpointEnvName(s.secretName)).map((s) => s.providerId));
}

function receivesToken(member: SetMember, enteredFor: string[], unknown: Set<string>): boolean {
  return (
    !unknown.has(member.id) && !sendsSecretElsewhere(enteredFor, claudeDestinations(member.envVars))
  );
}

/** The Secrets editor knows this row has no token. Check only its own login set, without
 * decrypting a token or returning another row's metadata. */
export async function loginTokenExcluded(
  db: Database,
  row: CliAuthProvider & SetMember,
): Promise<boolean> {
  if (
    row.name !== 'claude-code' ||
    row.authMode !== 'subscription' ||
    row.isolateAuth ||
    row.envVars?.CLAUDE_CODE_OAUTH_TOKEN?.trim()
  )
    return false;
  if (!sendsSecretElsewhere(claudeDestinations({}), claudeDestinations(row.envVars))) return false;

  const members = await db.query.cliProviders.findMany({
    where: cliAuthSetWhere(row),
    columns: { id: true, envVars: true },
  });
  const others = members.filter((m) => m.id !== row.id);
  if (!others.length) return false;
  const tokens = await db.query.cliProviderSecrets.findMany({
    where: and(
      inArray(
        schema.cliProviderSecrets.providerId,
        others.map((m) => m.id),
      ),
      eq(schema.cliProviderSecrets.secretName, 'CLAUDE_CODE_OAUTH_TOKEN'),
    ),
    columns: { providerId: true, encryptedValue: true },
  });
  const holders = new Set(
    tokens.filter((t) => !isEmptyEnvelope(t.encryptedValue)).map((t) => t.providerId),
  );
  // The worker still reads a subscription token left in plain env by an older release.
  for (const member of others) {
    if (member.envVars?.CLAUDE_CODE_OAUTH_TOKEN?.trim()) holders.add(member.id);
  }
  if (!holders.size) return false;
  const unknown = await rowsWithEndpointSecrets(db, [row.id, ...holders]);
  return others.some(
    (m) =>
      holders.has(m.id) &&
      (unknown.has(m.id) || !receivesToken(row, claudeDestinations(m.envVars), unknown)),
  );
}

/** The rows of a set that a token entered on `viaId` is written to: that row, and each other one
 * that sends nowhere the token was not entered for, which is where `viaId` sends (`viaEnv`) and
 * `alsoFor`. */
async function tokenRecipients(
  tx: Transaction,
  members: SetMember[],
  viaId: string,
  viaEnv: Record<string, string> | null | undefined,
  alsoFor: string[] = [],
): Promise<SetMember[]> {
  const unknown = await rowsWithEndpointSecrets(
    tx,
    members.map((m) => m.id),
  );
  const enteredFor = [...alsoFor, ...(unknown.has(viaId) ? [] : claudeDestinations(viaEnv))];
  return members.filter((m) => m.id === viaId || receivesToken(m, enteredFor, unknown));
}

/** Keep the captured credential, legacy-env cleanup and security trail together. */
export async function saveCliLoginSecret(
  db: Database,
  userId: string,
  providerId: string,
  token: string,
  assertActive: () => void | Promise<void> = () => {},
  authLockHeld = false,
): Promise<void> {
  if (!token.trim()) throw new Error('CLAUDE_CODE_OAUTH_TOKEN needs a non-blank value');
  if (!authLockHeld) {
    const provider = await db.query.cliProviders.findFirst({
      where: and(eq(schema.cliProviders.id, providerId), eq(schema.cliProviders.userId, userId)),
    });
    if (!provider) throw new Error('Provider not found');
    const release = await tryCliAuthLock(db, cliAuthScope(provider));
    if (!release) throw new Error('CLI authentication is busy');
    try {
      return await saveCliLoginSecret(
        db,
        userId,
        providerId,
        token,
        async () => {
          await release.assertHeld();
          await assertActive();
        },
        true,
      );
    } finally {
      await release();
    }
  }
  const masterKek = await secretsService.getMasterKek();
  const events: AuditEvent[] = [];
  await assertActive();
  await db.transaction(async (tx) => {
    const [clicked] = await tx
      .select({
        id: schema.cliProviders.id,
        userId: schema.cliProviders.userId,
        name: schema.cliProviders.name,
        authMode: schema.cliProviders.authMode,
        isolateAuth: schema.cliProviders.isolateAuth,
      })
      .from(schema.cliProviders)
      .where(and(eq(schema.cliProviders.id, providerId), eq(schema.cliProviders.userId, userId)));
    await assertActive();
    if (!clicked) throw new Error('Provider not found');
    // Provider rows before secrets, matching the environment editor's write order. The lock
    // also keeps the legacy cleanup from replacing environment edits made after its read.
    const members = await lockLoginSet(tx, clicked);
    await assertActive();
    const via = members.find((m) => m.id === providerId);
    if (!via) throw new Error('Provider not found');
    // Anthropic mints this token, so a row that sends there may hold it too.
    const receivers = await tokenRecipients(
      tx,
      members,
      providerId,
      via.envVars,
      claudeDestinations({}),
    );
    for (const member of receivers) {
      const event: AuditEvent = {
        actorUserId: userId,
        action: 'cli_provider.secret.set',
        targetType: 'cli_provider',
        targetId: member.id,
        metadata: {
          source: 'login',
          secretName: 'CLAUDE_CODE_OAUTH_TOKEN',
          viaProviderId: providerId,
          setSize: members.length,
        },
      };
      await insertAuditEvent(tx, event);
      events.push(event);
      await assertActive();
      await upsertProviderSecret(tx, {
        providerId: member.id,
        name: 'CLAUDE_CODE_OAUTH_TOKEN',
        value: token,
        masterKek,
        onExisting: 'overwrite',
      });
      await assertActive();
      if (member.envVars && 'CLAUDE_CODE_OAUTH_TOKEN' in member.envVars) {
        const { CLAUDE_CODE_OAUTH_TOKEN: _drop, ...rest } = member.envVars;
        await tx
          .update(schema.cliProviders)
          .set({ envVars: rest })
          .where(eq(schema.cliProviders.id, member.id));
      }
    }
    // One new generation for the whole set supersedes a sign-out queued through any row.
    await tx
      .update(schema.cliProviders)
      .set({ authGeneration: randomUUID() })
      .where(
        inArray(
          schema.cliProviders.id,
          members.map((m) => m.id),
        ),
      );
    await tx
      .update(schema.cliProviders)
      .set({
        authStatus: 'ok',
        authMessage: 'authenticated',
        // Always advance the check stamp, even when it already sits ahead of the clock.
        authLastCheckedAt: sql`greatest(clock_timestamp()::timestamp, ${schema.cliProviders.authLastCheckedAt} + interval '1 microsecond')`,
        updatedAt: new Date(),
      })
      .where(
        inArray(
          schema.cliProviders.id,
          receivers.map((m) => m.id),
        ),
      );
    // A close while a write was awaiting rolls back every row's token, health and audit together.
    await assertActive();
  });
  for (const event of events) logAuditEvent(event);
}

export const isSetLoginSecret = (providerName: string, secretName: string): boolean =>
  providerName === 'claude-code' && secretName === 'CLAUDE_CODE_OAUTH_TOKEN';

/** Copies the token to the other rows of `members` that send only where the row it was typed on does,
 * which the caller locked with `lockLoginSet` before writing anything for the request; the caller
 * writes the clicked row's own secret after that lock. `viaEnv` is that row's env as this request
 * saves it, where it differs from what `members` read. */
export async function writeLoginTokenToSet(
  tx: Transaction,
  opts: {
    userId: string;
    viaId: string;
    members: SetMember[];
    viaEnv?: Record<string, string> | null;
    source: 'manual' | 'environment';
    value: string;
    masterKek: string;
    assertHeld: () => Promise<void>;
  },
): Promise<AuditEvent[]> {
  const { userId, viaId, members, source, value, masterKek, assertHeld } = opts;
  if (!value.trim()) throw new Error('CLAUDE_CODE_OAUTH_TOKEN needs a non-blank value');
  const via = members.find((m) => m.id === viaId);
  if (!via) throw new Error('Provider not found');
  const viaEnv = opts.viaEnv === undefined ? via.envVars : opts.viaEnv;
  const events: AuditEvent[] = [];
  for (const member of await tokenRecipients(tx, members, viaId, viaEnv)) {
    if (member.id === viaId) continue;
    const event: AuditEvent = {
      actorUserId: userId,
      action: 'cli_provider.secret.set',
      targetType: 'cli_provider',
      targetId: member.id,
      metadata: {
        source,
        secretName: 'CLAUDE_CODE_OAUTH_TOKEN',
        viaProviderId: viaId,
        setSize: members.length,
      },
    };
    await insertAuditEvent(tx, event);
    events.push(event);
    await assertHeld();
    await upsertProviderSecret(tx, {
      providerId: member.id,
      name: 'CLAUDE_CODE_OAUTH_TOKEN',
      value,
      masterKek,
      onExisting: 'overwrite',
    });
  }
  // One new generation for the whole set supersedes a sign-out queued through any row.
  await tx
    .update(schema.cliProviders)
    .set({ authGeneration: randomUUID() })
    .where(
      inArray(
        schema.cliProviders.id,
        members.map((m) => m.id),
      ),
    );
  await assertHeld();
  return events;
}

/** Removes the token from every row of the set; never touches generation or status. */
export async function deleteLoginTokenFromSet(
  tx: Transaction,
  via: CliAuthProvider,
): Promise<{ deletedIds: string[]; setSize: number }> {
  const members = await lockLoginSet(tx, via);
  const ids = members.map((m) => m.id);
  const deleted = await tx
    .delete(schema.cliProviderSecrets)
    .where(
      and(
        inArray(schema.cliProviderSecrets.providerId, ids),
        eq(schema.cliProviderSecrets.secretName, 'CLAUDE_CODE_OAUTH_TOKEN'),
      ),
    )
    .returning({ providerId: schema.cliProviderSecrets.providerId });
  return { deletedIds: deleted.map((d) => d.providerId), setSize: members.length };
}

/** Gives a row that joined a set the login of the set: the token and credential state of the member
 * that holds the newest token among those that send it everywhere `joinerEnv` does. The caller locked
 * `members` (the joiner included) with `lockLoginSet` before writing anything for the request.
 * Nothing is written when no such member holds a token. `row` is the joiner as it stands after the
 * seed, and absent when nothing was seeded. */
export async function seedJoinerFromSet(
  tx: Transaction,
  opts: {
    userId: string;
    joinerId: string;
    joinerEnv?: Record<string, string> | null;
    members: SetMember[];
    assertHeld: () => Promise<void>;
  },
): Promise<{ events: AuditEvent[]; row?: typeof schema.cliProviders.$inferSelect }> {
  const { userId, joinerId, joinerEnv, members, assertHeld } = opts;
  const others = members.filter((m) => m.id !== joinerId).map((m) => m.id);
  if (others.length === 0) return { events: [] };
  const candidates = await tx
    .select({
      providerId: schema.cliProviderSecrets.providerId,
      encryptedValue: schema.cliProviderSecrets.encryptedValue,
      encryptedDek: schema.cliProviderSecrets.encryptedDek,
      fingerprint: schema.cliProviderSecrets.fingerprint,
      authStatus: schema.cliProviders.authStatus,
      authMessage: schema.cliProviders.authMessage,
      // Through text: a Date would cut the stamp to milliseconds.
      authCheckedAt: sql<string | null>`${schema.cliProviders.authLastCheckedAt}::text`,
      authGeneration: schema.cliProviders.authGeneration,
    })
    .from(schema.cliProviderSecrets)
    .innerJoin(
      schema.cliProviders,
      eq(schema.cliProviders.id, schema.cliProviderSecrets.providerId),
    )
    .where(
      and(
        inArray(schema.cliProviderSecrets.providerId, others),
        eq(schema.cliProviderSecrets.secretName, 'CLAUDE_CODE_OAUTH_TOKEN'),
      ),
    )
    .orderBy(desc(schema.cliProviderSecrets.updatedAt), asc(schema.cliProviderSecrets.providerId));
  const unknown = await rowsWithEndpointSecrets(
    tx,
    members.map((m) => m.id),
  );
  if (unknown.has(joinerId)) return { events: [] };
  const wanted = claudeDestinations(joinerEnv);
  const source = candidates.find(
    (candidate) =>
      !isEmptyEnvelope(candidate.encryptedValue) &&
      !unknown.has(candidate.providerId) &&
      !sendsSecretElsewhere(
        claudeDestinations(members.find((m) => m.id === candidate.providerId)?.envVars),
        wanted,
      ),
  );
  if (!source) return { events: [] };
  const event: AuditEvent = {
    actorUserId: userId,
    action: 'cli_provider.secret.set',
    targetType: 'cli_provider',
    targetId: joinerId,
    metadata: {
      source: 'join',
      secretName: 'CLAUDE_CODE_OAUTH_TOKEN',
      viaProviderId: source.providerId,
      setSize: members.length,
    },
  };
  await insertAuditEvent(tx, event);
  await assertHeld();
  const secret = {
    encryptedValue: source.encryptedValue,
    encryptedDek: source.encryptedDek,
    fingerprint: source.fingerprint,
  };
  await tx
    .insert(schema.cliProviderSecrets)
    .values({ providerId: joinerId, secretName: 'CLAUDE_CODE_OAUTH_TOKEN', ...secret })
    .onConflictDoUpdate({
      target: [schema.cliProviderSecrets.providerId, schema.cliProviderSecrets.secretName],
      set: { ...secret, updatedAt: new Date() },
    });
  const [row] = await tx
    .update(schema.cliProviders)
    .set({
      authStatus: source.authStatus,
      authMessage: source.authMessage,
      authLastCheckedAt: sql`${source.authCheckedAt}::timestamp`,
      authGeneration: source.authGeneration,
    })
    .where(eq(schema.cliProviders.id, joinerId))
    .returning();
  await assertHeld();
  return { events: [event], row };
}
