import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';

const h = vi.hoisted(() => ({ reconcile: vi.fn(), redrive: vi.fn(async () => 0) }));
vi.mock('@haive/shared/task-claims', async (original) => ({
  ...(await original<object>()),
  reconcileTaskClaimReleasesBestEffort: h.reconcile,
}));
vi.mock('../src/queues/step-summary-redrive.js', () => ({ redriveStepSummaries: h.redrive }));
vi.mock('../src/step-engine/steps/workflow/_fix-test-store.js', () => ({
  expireFixTestImages: async () => {},
}));
vi.mock('../src/data-migrations.js', () => ({
  reconcileStrandedCloningRepos: async () => {},
  reconcileStrandedSyncingBundles: async () => {},
}));
vi.mock('../src/repo/bundle-orphan-sweep.js', () => ({
  BundleOrphanSweeper: class {
    async sweep() {}
  },
}));
vi.mock('../src/queues/task-queue.js', () => ({
  getTaskQueue: () => ({ getJobs: async () => [] }),
  readQueuedInvocationIds: async () => new Set(),
  enqueueCancel: vi.fn(),
  enqueueRedrive: vi.fn(),
  enqueueRepoCleanup: vi.fn(),
  enqueueStart: vi.fn(),
  enqueueStopSettle: vi.fn(),
  finishFailedStep: vi.fn(),
  recoverParkedStep: vi.fn(),
  retrying: vi.fn(),
  stepAdvanceHeld: vi.fn(),
  REDRIVE_RETRY_DELAYS_MS: [],
}));
import { StalledTaskSweeper } from '../src/queues/stalled-redrive.js';

// Empty candidate sets: all real redrive readers run, with no external queue or database.
function emptyDb(): Database {
  const chain: unknown = new Proxy(
    {},
    {
      get: (_target, key) =>
        key === 'then' ? Promise.resolve([]).then.bind(Promise.resolve([])) : () => chain,
    },
  );
  return { select: () => chain } as Database;
}
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it('a slow release pass neither delays redrives nor overlaps the next sweep', async () => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<void>();
  h.reconcile.mockReturnValue(pending.promise);
  const sweeper = new StalledTaskSweeper({ db: emptyDb(), intervalMs: 100 });
  sweeper.start();
  try {
    await vi.advanceTimersByTimeAsync(100);
    expect(h.reconcile).toHaveBeenCalledOnce();
    expect(h.redrive).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    expect(h.redrive).toHaveBeenCalledTimes(2);
    expect(h.reconcile).toHaveBeenCalledOnce();
    pending.resolve();
    await vi.advanceTimersByTimeAsync(100);
    expect(h.redrive).toHaveBeenCalledTimes(3);
    expect(h.reconcile).toHaveBeenCalledTimes(2);
  } finally {
    pending.resolve();
    sweeper.stop();
  }
});

it('boot requests detached reconciliation after step recovery and redrive', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const main = source.slice(source.indexOf('async function main'));
  const recovery = main.indexOf('await reconcileOrphanedSteps(getDb())');
  const redrive = main.indexOf('await redriveStalledTasks(getDb()');
  const release = main.indexOf('void reconcileTaskClaimReleasesBestEffort(getDb())');
  expect(recovery).toBeGreaterThan(-1);
  expect(redrive).toBeGreaterThan(recovery);
  expect(release).toBeGreaterThan(redrive);
  expect(main.indexOf('const repoWorker = startRepoWorker')).toBeGreaterThan(release);
});
