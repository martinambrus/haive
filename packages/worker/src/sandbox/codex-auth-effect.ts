import { assertCliAuthLockOwner, tryCliAuthLock, type Database } from '@haive/database';
import {
  cliAuthScope,
  codexTerminalScopeAllows,
  type CliAuthProvider,
} from '@haive/shared/cli-auth-state';
import { CodexLoginBusyError } from './codex-credentials.js';

export class CodexAuthEffectUnconfirmedError extends Error {
  readonly code = 'CODEX_AUTH_EFFECT_UNCONFIRMED';
}

const effects = new Map<string, Set<Promise<unknown>>>();
const unconfirmed = new WeakSet<Promise<unknown>>();

/** Snapshot only: callers may bound their wait, but cannot retire another operation.
 * After worker death resource inventory, rather than this process-local set, is authoritative. */
export function pendingCodexAuthEffects(scope: string): readonly Promise<unknown>[] {
  return [...(effects.get(scope) ?? [])];
}

/** Recovery-only acknowledgement AFTER inventory confirms writer absence. Retire only the
 * settled operations in the inspected snapshot; neither a live nor a newly admitted effect
 * can be cancelled by this acknowledgement. No production recovery producer exists yet. */
export function confirmCodexAuthEffectCleanup(
  scope: string,
  snapshot: readonly Promise<unknown>[],
): void {
  const pending = effects.get(scope);
  if (!pending) return;
  for (const operation of snapshot) {
    if (unconfirmed.has(operation)) pending.delete(operation);
  }
  if (!pending.size) effects.delete(scope);
}

/** Track the underlying operation, never a caller's timeout/cancellation race. */
export async function trackCodexAuthEffect<T>(
  provider: CliAuthProvider,
  effect: () => Promise<T>,
  complete: (result: T) => boolean = () => true,
): Promise<T> {
  if (provider.name !== 'codex' || provider.authMode !== 'subscription') return effect();
  const scope = cliAuthScope(provider);
  const pending = effects.get(scope) ?? new Set<Promise<unknown>>();
  effects.set(scope, pending);
  // Register before invoking user code, including its synchronous prefix.
  const operation = Promise.resolve().then(effect);
  pending.add(operation);
  let confirmed = true;
  try {
    const result = await operation;
    confirmed = complete(result);
    return result;
  } catch (err) {
    confirmed = !(err instanceof CodexAuthEffectUnconfirmedError);
    throw err;
  } finally {
    if (confirmed) {
      pending.delete(operation);
      if (!pending.size) effects.delete(scope);
    } else {
      unconfirmed.add(operation);
    }
  }
}

/** Acquire before any flock. Login jobs may verify the API's still-held backend instead.
 * The callback must finish its credential effect before returning. */
export async function withCodexAuthEffect<T>(
  db: Database,
  provider: CliAuthProvider,
  effect: () => Promise<T>,
  ownerPid?: number,
): Promise<T> {
  if (provider.name !== 'codex' || provider.authMode !== 'subscription') return effect();
  const scope = cliAuthScope(provider);
  return trackCodexAuthEffect(provider, async () => {
    const release = ownerPid === undefined ? await tryCliAuthLock(db, scope) : undefined;
    if (release === null) throw new CodexLoginBusyError();
    try {
      if (!(await codexTerminalScopeAllows(db, scope))) throw new CodexLoginBusyError();
      if (ownerPid !== undefined) await assertCliAuthLockOwner(db, scope, ownerPid);
      await release?.assertHeld();
      return await effect();
    } finally {
      await release?.();
    }
  });
}
