import type { Database } from '@haive/database';
import { logger, safeErrorDetails } from '@haive/shared/logger';
import { announcementGate } from '@haive/shared/task-claims';
import { CLAIM_INBOX_BATCH, reconcileInbox } from '../step-engine/claim-inbox.js';

export const CLAIM_RECOVERY_INTERVAL_MS = 60_000;

/** Repair the publisher and invocation crash windows without advancing any task. */
export function startClaimInboxRecovery(
  db: Database,
  { intervalMs = CLAIM_RECOVERY_INTERVAL_MS, batch = CLAIM_INBOX_BATCH } = {},
) {
  let active = false;
  async function tick() {
    if (active) return;
    active = true;
    try {
      const enabled = await announcementGate();
      if (enabled !== null) await reconcileInbox(db, enabled, undefined, batch);
    } catch (error) {
      logger.warn(safeErrorDetails(error), 'Claim prompt recovery deferred');
    } finally {
      active = false;
    }
  }
  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
