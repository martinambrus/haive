import { logger, STOP_SETTLE_EVENTS } from '@haive/shared';
import { describe, expect, it, vi } from 'vitest';
import type { Database } from '@haive/database';

const summaries = vi.fn(async (_db: Database, _deps: unknown, _opts: unknown) => 0);
vi.mock('../src/queues/step-summary-redrive.js', () => ({ redriveStepSummaries: summaries }));

const reconcile = vi.fn<(db: Database) => Promise<void>>(async () => undefined);
const reconcileRepos = vi.fn<(db: Database) => Promise<void>>(async () => undefined);
const expire = vi.fn<(db: Database) => Promise<void>>(async () => undefined);
vi.mock('../src/step-engine/steps/workflow/_fix-test-store.js', () => ({
  expireFixTestImages: expire,
}));

vi.mock('../src/data-migrations.js', () => ({
  reconcileStrandedSyncingBundles: reconcile,
  reconcileStrandedCloningRepos: reconcileRepos,
}));

const sweepBundles = vi.fn<(db: Database) => Promise<void>>(async () => undefined);
vi.mock('../src/repo/bundle-orphan-sweep.js', () => ({
  BundleOrphanSweeper: class {
    sweep = sweepBundles;
  },
}));

const { StalledTaskSweeper, defaultStopDeps } = await import('../src/queues/stalled-redrive.js');

function queryChain(rows: unknown[]): unknown {
  const result: unknown = new Proxy(() => result, {
    get: (_target, key) =>
      key === 'then'
        ? (ok: (value: unknown[]) => unknown) => Promise.resolve(rows).then(ok)
        : result,
    apply: () => result,
  });
  return result;
}

function emptyDb(): Database {
  return queryChain([]) as Database;
}

describe('StalledTaskSweeper', () => {
  it('re-drives summaries on the existing sweep cadence and includes them in its count', async () => {
    const db = emptyDb();
    summaries.mockResolvedValueOnce(1);
    expect(await new StalledTaskSweeper({ db, staleMs: 42 }).sweep()).toEqual({ redriven: 1 });
    expect(summaries).toHaveBeenLastCalledWith(db, undefined, { staleMs: 42 });
  });
  it('expires evidence before unrelated work can fail and isolates expiry failures', async () => {
    expire.mockClear();
    const broken = new Proxy(emptyDb(), {
      get: (_target, key) =>
        key === 'select'
          ? () => {
              throw new Error('unrelated sweep failed');
            }
          : Reflect.get(_target, key),
    });
    await expect(new StalledTaskSweeper({ db: broken }).sweep()).resolves.toEqual({
      redriven: 0,
    });
    expect(expire).toHaveBeenCalledExactlyOnceWith(broken);
    expire.mockRejectedValueOnce(new Error('expiry failed'));
    await expect(new StalledTaskSweeper({ db: emptyDb() }).sweep()).resolves.toEqual({
      redriven: 0,
    });
  });
  it('reconciles the bundles stranded at syncing on every sweep', async () => {
    const db = emptyDb();

    await new StalledTaskSweeper({ db }).sweep();

    expect(reconcile).toHaveBeenLastCalledWith(db);
    expect(reconcileRepos).toHaveBeenLastCalledWith(db);
  });
});

it('re-drives a lost Stop from sweep', async () => {
  const failedAt = new Date(0);
  const queued = vi.spyOn(defaultStopDeps, 'queuedStoppedTaskIds').mockResolvedValue(new Set());
  const enqueue = vi.spyOn(defaultStopDeps, 'enqueueStopSettle').mockResolvedValue(undefined);
  const insert = vi.fn();
  const db = new Proxy(emptyDb(), {
    get: (target, key) => {
      if (key === 'select')
        return (fields: object = {}) =>
          queryChain('failedAt' in fields ? [{ taskId: 'stopped', userId: 'u1', failedAt }] : []);
      if (key === 'insert')
        return () => ({
          values: (value: unknown) => {
            insert(value);
            return { returning: async () => [{ id: 'stamp' }] };
          },
        });
      return Reflect.get(target, key);
    },
  });
  try {
    expect(await new StalledTaskSweeper({ db, staleMs: 1 }).sweep()).toEqual({ redriven: 1 });
    expect(enqueue).toHaveBeenCalledWith('stopped', 'u1', failedAt.toISOString());
    expect(insert).toHaveBeenCalledWith({
      taskId: 'stopped',
      eventType: STOP_SETTLE_EVENTS.REDRIVEN,
      payload: { failedAt: failedAt.toISOString() },
    });
  } finally {
    queued.mockRestore();
    enqueue.mockRestore();
  }
});

const PASSES = [
  'redriveStepSummaries',
  'redriveStalledTasks',
  'redriveCancelledTasks',
  'redriveStoppedTasks',
  'redriveRepoCleanups',
  'reconcileStrandedCloningRepos',
  'reconcileStrandedSyncingBundles',
  'bundleOrphans.sweep',
];

function passOfSelect(fields: object | undefined): string | undefined {
  if (!fields) return 'redriveRepoCleanups';
  if ('rowStatus' in fields) return 'redriveStalledTasks';
  if ('attempts' in fields && 'userId' in fields) return 'redriveCancelledTasks';
  if ('failedAt' in fields) return 'redriveStoppedTasks';
  return undefined;
}

it.each(PASSES)('keeps sweeping when %s fails', async (failing) => {
  const boom = new Error(`${failing} failed`);
  const attempted = new Set<string>();
  const attempt = (pass: string) => {
    attempted.add(pass);
    if (pass === failing) throw boom;
  };
  summaries.mockImplementationOnce(async () => {
    attempt('redriveStepSummaries');
    return 1;
  });
  reconcileRepos.mockImplementationOnce(async () => attempt('reconcileStrandedCloningRepos'));
  reconcile.mockImplementationOnce(async () => attempt('reconcileStrandedSyncingBundles'));
  sweepBundles.mockImplementationOnce(async () => attempt('bundleOrphans.sweep'));
  const db = new Proxy(emptyDb(), {
    get: (target, key) => {
      if (key === 'select')
        return (fields?: object) => {
          const pass = passOfSelect(fields);
          if (pass) attempt(pass);
          return queryChain(
            pass === 'redriveStoppedTasks'
              ? [{ taskId: 'stopped', userId: 'u1', failedAt: new Date(0) }]
              : [],
          );
        };
      if (key === 'insert')
        return () => ({ values: () => ({ returning: async () => [{ id: 'stamp' }] }) });
      return Reflect.get(target, key);
    },
  });
  const queued = vi.spyOn(defaultStopDeps, 'queuedStoppedTaskIds').mockResolvedValue(new Set());
  const enqueue = vi.spyOn(defaultStopDeps, 'enqueueStopSettle').mockResolvedValue(undefined);
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  try {
    const counted = ['redriveStepSummaries', 'redriveStoppedTasks'].includes(failing) ? 1 : 2;
    await expect(new StalledTaskSweeper({ db, staleMs: 1 }).sweep()).resolves.toEqual({
      redriven: counted,
    });
    expect([...attempted]).toEqual(PASSES);
    // The background claim release pass warns through the same logger.
    const passWarnings = warn.mock.calls.filter(([fields]) => 'pass' in (fields as object));
    expect(passWarnings).toEqual([
      [expect.objectContaining({ err: boom, pass: failing }), expect.any(String)],
    ]);
  } finally {
    queued.mockRestore();
    enqueue.mockRestore();
    warn.mockRestore();
  }
});
