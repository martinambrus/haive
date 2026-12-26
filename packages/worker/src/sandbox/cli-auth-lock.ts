import { setTimeout as sleep } from 'node:timers/promises';
import { tryCliAuthLock, type CliAuthLock, type Database } from '@haive/database';

/** Wait outside a transaction; zero waits still try once for opportunistic callers. */
export async function waitForCliAuthLock(
  db: Database,
  scope: string,
  lockWaitMs: number,
  signal?: AbortSignal,
): Promise<CliAuthLock | null> {
  const deadline = Date.now() + lockWaitMs;
  do {
    signal?.throwIfAborted();
    const lock = await tryCliAuthLock(db, scope);
    if (lock || Date.now() >= deadline) return lock;
    const pause = Math.min(500, deadline - Date.now());
    if (signal) await sleep(pause, undefined, { signal });
    else await new Promise((resolve) => setTimeout(resolve, pause));
  } while (true);
}
