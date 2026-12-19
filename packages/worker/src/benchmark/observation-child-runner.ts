import {
  launchObservationChild,
  planObservationDeadlines,
  prepareChildEnv,
} from './isolated-runtime.js';
import { resolveChildEntry } from './child-entry.js';
import { scopeLayout } from './child-protocol.js';
import type { ObservationPortOptions } from './observation-port.js';
import type { spawnAndCollect } from '../sandbox/docker-runner.js';

/** Ready budget and the teardown reserve of the child's total deadline. */
export const CHILD_READY_MS = 60_000;
export const CHILD_CLEANUP_MS = 30_000;

/**
 * The deadline plan needs 0 < readyMs < totalMs - cleanupMs < totalMs. Cleanup is at most a quarter
 * of the total and ready at most half of what remains, so any total of 3 ms or more plans.
 */
function clampedPlan(totalMs: number, readyMs: number, cleanupMs: number) {
  const total = Math.floor(totalMs);
  const cleanup = Math.max(1, Math.min(cleanupMs, Math.floor(total / 4)));
  const ready = Math.max(1, Math.min(readyMs, Math.floor((total - cleanup) / 2)));
  return planObservationDeadlines({ totalMs: total, readyMs: ready, cleanupMs: cleanup });
}

/** Runs one frame in the isolated observation child, whose env and launch line never carry the lease. */
export function createChildRunner(opts: {
  liveInstallId: string;
  collect?: typeof spawnAndCollect;
  resolveEntry?: typeof resolveChildEntry;
  readyMs?: number;
  cleanupMs?: number;
  killGraceMs?: number;
}): NonNullable<ObservationPortOptions['runChild']> {
  const resolveEntry = opts.resolveEntry ?? resolveChildEntry;
  return async (frame, ctx) => {
    const { stores } = ctx;
    if (!stores) throw new Error('child_stores_missing');
    const { identity } = ctx;
    const env = await prepareChildEnv({
      installId: identity.installId,
      liveInstallId: opts.liveInstallId,
      home: ctx.home,
      databaseUrl: stores.databaseUrl,
      redisUrl: stores.redisUrl,
      repoStorageRoot: scopeLayout(ctx.home).repos,
      endpoints: stores.endpoints,
    });
    const child = launchObservationChild({
      installId: identity.installId,
      liveInstallId: opts.liveInstallId,
      ...resolveEntry(),
      env,
      endpoints: stores.endpoints,
      launchConfig: {
        observation: identity.observation,
        liveInstallId: opts.liveInstallId,
        ...stores.launch,
      },
      deadlines: clampedPlan(
        ctx.deadlineMs,
        opts.readyMs ?? CHILD_READY_MS,
        opts.cleanupMs ?? CHILD_CLEANUP_MS,
      ),
      signal: ctx.signal,
      ...(opts.collect ? { collect: opts.collect } : {}),
      ...(opts.killGraceMs !== undefined ? { killGraceMs: opts.killGraceMs } : {}),
    });
    try {
      await child.ready;
      return (await child.send(frame)).frame;
    } finally {
      await child.stop();
    }
  };
}
