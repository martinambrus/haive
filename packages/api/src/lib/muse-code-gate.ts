import { canUseMuseCode, configService, logger } from '@haive/shared';
import { safeErrorDetails } from '@haive/shared/logger';

const log = logger.child({ module: 'muse-code-gate' });

/**
 * The Muse Code release gate as the api reads it. The shared predicate lets a settings read failure
 * propagate so the worker can retry it; a request here denies instead, so a page that merely lists
 * CLIs or shows a task never fails because the gate could not be read.
 */
export async function museCodeGateOpen(userId: string): Promise<boolean> {
  try {
    return await canUseMuseCode(userId, (key) => configService.getFresh(key));
  } catch (err) {
    log.warn({ cause: safeErrorDetails(err) }, 'Muse Code gate could not be read; denying');
    return false;
  }
}
