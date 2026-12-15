import { logger } from '@haive/shared';
import type { Database } from '@haive/database';
import { StepSupersededError } from '../../step-ownership.js';
import { finishFixTestCapture } from './_fix-test-store.js';

/** Added observation sites cannot make the pass depend on evidence availability.
 * Ownership refusals still stop stale work; P6 sites keep their required settlement. */
export async function finishObservedTestCapture(db: Database, invocationId: string): Promise<void> {
  try {
    await finishFixTestCapture(db, invocationId);
  } catch (err) {
    if (err instanceof StepSupersededError) throw err;
    logger.warn({ err, invocationId }, 'test capture settlement unavailable; pass continues');
  }
}
