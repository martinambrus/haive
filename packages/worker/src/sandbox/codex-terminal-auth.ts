import { pendingCodexAuthEffects } from './codex-auth-effect.js';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { schema, tryCliAuthLock, type Database } from '@haive/database';
import {
  cliAuthScope,
  readCodexTerminalClaim,
  type CliAuthProvider,
} from '@haive/shared/cli-auth-state';

export type TerminalState =
  'draining' | 'preparing' | 'active' | 'stopping' | 'publishing' | 'released' | 'blocked';
export type SettlementProof = 'published' | 'never_exposed' | 'discarded_after_writer_removal';
const next: Record<TerminalState, readonly TerminalState[]> = {
  draining: ['preparing', 'blocked'],
  preparing: ['active', 'stopping', 'blocked'],
  active: ['stopping', 'blocked'],
  stopping: ['publishing', 'blocked'],
  publishing: ['blocked'],
  blocked: ['stopping'],
  released: [],
};

/** Proofs are supplied only by the future coordinator after verifying writer absence/publication.
 * blocked -> released explicitly leaves room for the admin discard-and-relogin action (165). */
export function terminalTransitionAllowed(
  from: string,
  to: string,
  proof?: SettlementProof,
): boolean {
  if (!Object.hasOwn(next, from)) return false;
  if (to === 'released')
    return (
      (from === 'publishing' && proof === 'published') ||
      (from === 'draining' && proof === 'never_exposed') ||
      (from === 'blocked' && proof === 'discarded_after_writer_removal')
    );
  return next[from as TerminalState].includes(to as TerminalState);
}

type Claim = typeof schema.codexTerminalAuth.$inferSelect;
type NewClaim = Omit<
  typeof schema.codexTerminalAuth.$inferInsert,
  | 'id'
  | 'generation'
  | 'state'
  | 'reasonCode'
  | 'createdAt'
  | 'updatedAt'
  | 'releasedAt'
  | 'containerId'
>;

/** Dormant primitive: no production call site creates an intent in this PR. */
export async function createCodexTerminalClaim(
  db: Database,
  provider: CliAuthProvider,
  input: NewClaim,
): Promise<Claim | null> {
  const scope = cliAuthScope(provider);
  if (
    provider.name !== 'codex' ||
    provider.authMode !== 'subscription' ||
    input.scope !== scope ||
    input.sourceVolume !== scope ||
    input.providerId !== provider.id ||
    input.userId !== provider.userId
  )
    throw new Error('Invalid Codex terminal owner');
  const release = await tryCliAuthLock(db, scope);
  if (!release) return null;
  try {
    if (pendingCodexAuthEffects(scope).length) return null;
    const claim = await db.transaction(async (tx) => {
      const current = await tx.query.cliProviders.findFirst({
        where: eq(schema.cliProviders.id, provider.id),
      });
      if (
        !current ||
        cliAuthScope(current) !== scope ||
        current.authGeneration !== input.loginGeneration
      )
        return null;
      if (await readCodexTerminalClaim(tx, scope)) return null;
      if (
        await tx.query.cliProviders.findFirst({
          where: eq(schema.cliProviders.authSignOutScope, scope),
        })
      )
        return null;
      await release.assertHeld();
      const [row] = await tx
        .insert(schema.codexTerminalAuth)
        .values({ ...input, state: 'draining' })
        .returning();
      return row!;
    });
    // Probes register without this lock. Publish the intent before checking again,
    // so either their claim read refuses them or this snapshot refuses the intent.
    if (claim && pendingCodexAuthEffects(scope).length) {
      // No lock check here: the update is fenced on id, generation and state, so it can only settle this
      // never-exposed row, and a lost lock must not leave it `draining` with no owner.
      await db.transaction(async (tx) => {
        await tx
          .update(schema.codexTerminalAuth)
          .set({
            state: 'released',
            reasonCode: 'never_exposed',
            updatedAt: new Date(),
            releasedAt: new Date(),
          })
          .where(
            and(
              eq(schema.codexTerminalAuth.id, claim.id),
              eq(schema.codexTerminalAuth.generation, claim.generation),
              eq(schema.codexTerminalAuth.scope, scope),
              eq(schema.codexTerminalAuth.state, 'draining'),
            ),
          );
      });
      return null;
    }
    return claim;
  } finally {
    await release();
  }
}

/** Compare-and-set fences every recovery callback, including stale state in the same generation. */
export async function transitionCodexTerminalClaim(
  db: Database,
  owner: Pick<Claim, 'id' | 'generation' | 'scope'>,
  from: TerminalState,
  to: TerminalState,
  proof?: SettlementProof,
  reasonCode:
    | 'recovery_required'
    | 'writer_removal_failed'
    | 'publication_failed'
    | 'source_changed' = 'recovery_required',
): Promise<{ status: 'transitioned'; claim: Claim } | { status: 'invalid' | 'busy' | 'stale' }> {
  if (!terminalTransitionAllowed(from, to, proof)) return { status: 'invalid' };
  const release = await tryCliAuthLock(db, owner.scope);
  if (!release) return { status: 'busy' };
  try {
    return await db.transaction(async (tx) => {
      await release.assertHeld();
      const rows = await tx
        .update(schema.codexTerminalAuth)
        .set({
          state: to,
          ...(from === 'blocked' && to !== 'released' ? { generation: randomUUID() } : {}),
          reasonCode: to === 'blocked' ? reasonCode : null,
          updatedAt: new Date(),
          ...(to === 'released' ? { releasedAt: new Date(), reasonCode: proof } : {}),
        })
        .where(
          and(
            eq(schema.codexTerminalAuth.id, owner.id),
            eq(schema.codexTerminalAuth.generation, owner.generation),
            eq(schema.codexTerminalAuth.scope, owner.scope),
            eq(schema.codexTerminalAuth.state, from),
          ),
        )
        .returning();
      return rows[0]
        ? { status: 'transitioned' as const, claim: rows[0] }
        : { status: 'stale' as const };
    });
  } finally {
    await release();
  }
}
