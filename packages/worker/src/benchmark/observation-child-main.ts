import {
  CHILD_READY_KIND,
  CHILD_RESULT_KIND,
  CHILD_REFUSED_KIND,
  CHILD_REFUSED_EXIT_CODE,
  scopeLayout,
  type ChildLaunchConfig,
} from './child-protocol.js';
import { processRunIo, runChildRunPhase, silenceChildLogs } from './observation-child-run.js';
import {
  StoreVerificationError,
  openSqlRunner,
  verifyPrivateDatabase,
  type SqlRunner,
} from './private-database.js';
import { connectRedis, verifyPrivateRedis } from './private-redis.js';
import { ResourceRefusal } from './resource-guards.js';

/**
 * Runs after the entry's preflight. Verifies the two private stores it was handed, says it is
 * ready, and holds until its input closes. Initialises no worker singleton and starts no queue.
 */

const REFUSED_FAILED = 'child_failed';

const frame = (value: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify(value)}\n`);
};

export async function runObservationChild(
  config: ChildLaunchConfig,
  env: Record<string, string | undefined>,
): Promise<number> {
  let sql: SqlRunner | undefined;
  try {
    sql = await openSqlRunner(env.DATABASE_URL ?? '');
    await verifyPrivateDatabase(sql, config.db);
    await verifyPrivateRedis(connectRedis, env.REDIS_URL ?? '', config.redis, 'child');
  } catch (e) {
    await sql?.end().catch(() => undefined);
    const code =
      e instanceof StoreVerificationError || e instanceof ResourceRefusal ? e.code : REFUSED_FAILED;
    frame({ kind: CHILD_REFUSED_KIND, code });
    return CHILD_REFUSED_EXIT_CODE;
  }

  // The entry has already isolated env and stores. Measure this process's resolved
  // installation, not a controller receipt, before advertising readiness.
  await silenceChildLogs();
  const { measureInstallation, verifyInstallation } = await import('./installation-measurement.js');
  const { COHORT_RECIPE, COHORT_RECIPE_HASH, CohortMeasurementRefusal } =
    await import('./cohort-inventory.js');
  let inventory: Awaited<ReturnType<typeof measureInstallation>>;
  try {
    inventory = await measureInstallation();
  } catch (error) {
    await sql.end().catch(() => undefined);
    frame({
      kind: CHILD_REFUSED_KIND,
      code:
        error instanceof CohortMeasurementRefusal ? error.code : 'cohort_measurement_unavailable',
    });
    return CHILD_REFUSED_EXIT_CODE;
  }
  frame({
    kind: CHILD_READY_KIND,
    inventory: {
      ...inventory,
      recipeVersion: COHORT_RECIPE.version,
      recipeHash: COHORT_RECIPE_HASH,
    },
    installId: env.HAIVE_INSTALL_ID,
    observation: config.observation,
    pid: process.pid,
    node: { version: process.version, platform: process.platform, arch: process.arch },
    envKeys: Object.keys(env).sort(),
  });

  await runChildRunPhase({
    ...processRunIo(),
    execute: async (runFrame, signal) => {
      try {
        await verifyInstallation(inventory);
      } catch (error) {
        return {
          kind: CHILD_RESULT_KIND,
          status: 'refused',
          code:
            error instanceof CohortMeasurementRefusal
              ? error.code
              : 'cohort_measurement_unavailable',
          created: [],
          cleaned: [],
        };
      }
      await silenceChildLogs();
      const { runBenchmarkInvocation } = await import('./observation-executor.js');
      return runBenchmarkInvocation(runFrame, {
        installId: env.HAIVE_INSTALL_ID ?? '',
        liveInstallId: config.liveInstallId,
        scopeDir: scopeLayout(env.HOME ?? '').dir,
        env,
        signal,
      });
    },
  });
  await sql.end().catch(() => undefined);
  return 0;
}
