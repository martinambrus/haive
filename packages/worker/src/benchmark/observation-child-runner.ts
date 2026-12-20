import {
  launchObservationChild,
  planObservationDeadlines,
  prepareChildEnv,
} from './isolated-runtime.js';
import { resolveChildEntry } from './child-entry.js';
import { verifyChildRuntime } from './cohort.js';
import { COHORT_RECIPE, COHORT_RECIPE_HASH } from './cohort-inventory.js';
import { measureInstallation } from './installation-measurement.js';
import { scopeLayout } from './child-protocol.js';
import type { ObservationPortOptions } from './observation-port.js';
import type { spawnAndCollect } from '../sandbox/docker-runner.js';

/** Runs one frame in the isolated observation child, whose env and launch line never carry the lease. */
export function createChildRunner(opts: {
  liveInstallId: string;
  expectedRuntime?: import('./cohort-enforcement.js').CohortAdmission;
  collect?: typeof spawnAndCollect;
  resolveEntry?: typeof resolveChildEntry;
  killGraceMs?: number;
}): NonNullable<ObservationPortOptions['runChild']> {
  const resolveEntry = opts.resolveEntry ?? resolveChildEntry;
  return async (frame, ctx) => {
    const { stores } = ctx;
    if (!stores) throw new Error('child_stores_missing');
    const { identity } = ctx;
    // The run window starts when the child is ready; startup and cleanup are budgets of their own.
    const runMs = Math.max(1, Math.floor(ctx.deadlineMs));
    const readyMs = Math.max(1, Math.floor(ctx.readyMs));
    const cleanupMs = Math.max(1, Math.floor(ctx.cleanupMs));
    const env = await prepareChildEnv({
      installId: identity.installId,
      liveInstallId: opts.liveInstallId,
      home: ctx.home,
      databaseUrl: stores.databaseUrl,
      redisUrl: stores.redisUrl,
      repoStorageRoot: scopeLayout(ctx.home).repos,
      endpoints: stores.endpoints,
    });
    const expected = opts.expectedRuntime ?? {
      process: { node: process.versions.node, platform: process.platform, arch: process.arch },
      inventory: await measureInstallation(),
    };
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
      deadlines: planObservationDeadlines({
        totalMs: readyMs + runMs + cleanupMs,
        readyMs,
        cleanupMs,
      }),
      runWindowMs: runMs,
      signal: ctx.signal,
      ...(opts.collect ? { collect: opts.collect } : {}),
      ...(opts.killGraceMs !== undefined ? { killGraceMs: opts.killGraceMs } : {}),
    });
    try {
      const ready = await child.ready;
      verifyChildRuntime(expected.process, ready, {
        ...expected.inventory,
        recipeVersion: COHORT_RECIPE.version,
        recipeHash: COHORT_RECIPE_HASH,
      });
      return (await child.send(frame)).frame;
    } finally {
      await child.stop();
    }
  };
}
