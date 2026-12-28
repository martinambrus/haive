import { assertCliAuthLockOwner, tryCliAuthLock, type Database } from '@haive/database';
import {
  cliAuthScope,
  codexTerminalScopeAllows,
  type CliAuthProvider,
} from '@haive/shared/cli-auth-state';
import { CodexLoginBusyError } from './codex-credentials.js';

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
  const release = ownerPid === undefined ? await tryCliAuthLock(db, scope) : undefined;
  if (release === null) throw new CodexLoginBusyError();
  try {
    if (ownerPid !== undefined) await assertCliAuthLockOwner(db, scope, ownerPid);
    if (!(await codexTerminalScopeAllows(db, scope))) throw new CodexLoginBusyError();
    await release?.assertHeld();
    return await effect();
  } finally {
    await release?.();
  }
}
