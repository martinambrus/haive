import {
  CHILD_READY_KIND,
  CHILD_REFUSED_KIND,
  CHILD_REFUSED_EXIT_CODE,
  type ChildLaunchConfig,
} from './child-protocol.js';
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

  frame({
    kind: CHILD_READY_KIND,
    installId: env.HAIVE_INSTALL_ID,
    observation: config.observation,
    pid: process.pid,
    node: { version: process.version, platform: process.platform, arch: process.arch },
    envKeys: Object.keys(env).sort(),
  });

  await new Promise<void>((resolve) => {
    process.once('SIGTERM', resolve);
    process.stdin.once('end', resolve);
    process.stdin.once('close', resolve);
    process.stdin.once('error', resolve);
    process.stdin.resume();
  });
  await sql.end().catch(() => undefined);
  return 0;
}
