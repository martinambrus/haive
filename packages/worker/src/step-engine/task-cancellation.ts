import { eq } from 'drizzle-orm';
import { schema, type Database } from '@haive/database';
import { logger } from '@haive/shared';
import { TaskCancelledError } from '@haive/shared/step';

const CANCEL_POLL_INTERVAL_MS = 2_000;

/** The step and any database recovery before its CLI starts must observe the same Stop,
 * Cancel and Retry transitions, even while a long runner command owns the turn. */
export function pollTaskCancellation(
  db: Database,
  taskId: string,
  epoch: number | null | undefined,
  deadline?: AbortSignal,
) {
  const controller = new AbortController();
  const signal = deadline ? AbortSignal.any([controller.signal, deadline]) : controller.signal;
  let superseded = false;
  const throwIfCancelled = (): void => {
    if (signal.aborted) {
      throw new TaskCancelledError();
    }
  };
  const pollTimer = setInterval(() => {
    void (async () => {
      try {
        const statusRow = await db.query.tasks.findFirst({
          where: eq(schema.tasks.id, taskId),
          columns: { status: true, orchestrationEpoch: true },
        });
        // Abort the in-flight step when the task is stopped out-of-band. A user
        // Cancel sets the task `cancelled`; a user Stop (cancel-active-cli) sets
        // it `failed`. Both must reach a running deterministic apply loop — which
        // only polls this flag, not its own step row — or Stop can't halt a long
        // run like RAG-populate (it would keep embedding after the click).
        if (statusRow?.status === 'cancelled' || statusRow?.status === 'failed') {
          controller.abort();
        } else if (epoch != null && statusRow != null && statusRow.orchestrationEpoch > epoch) {
          // A Retry moved the task past this pass, and the Retry's own pass waits for this one.
          superseded = true;
          controller.abort();
        }
      } catch (err) {
        logger.warn({ err, taskId }, 'cancel poll failed');
      }
    })();
  }, CANCEL_POLL_INTERVAL_MS);

  return {
    signal,
    throwIfCancelled,
    get superseded() {
      return superseded;
    },
    dispose() {
      clearInterval(pollTimer);
      controller.abort();
    },
  };
}
