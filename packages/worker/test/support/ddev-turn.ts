import { DdevBoots } from '../../src/sandbox/ddev-boot-cancellation.js';

// Abort while the step's turn is queued, before the boot's first microtask.
export function abortDdevTurn(stop: AbortController, signal?: AbortSignal): Promise<never> {
  const boots = new DdevBoots<void>();
  void boots.ensure('task', undefined, async () => {});
  const wait = boots.exclusive(
    'task',
    async () => {
      throw new Error('The cancelled turn ran');
    },
    signal,
  );
  stop.abort();
  return wait;
}
