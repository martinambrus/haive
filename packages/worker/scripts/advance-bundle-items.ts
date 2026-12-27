/**
 * Companion to reset-bundle-to-commit.ts. Pulls a git bundle's local clone
 * forward to the latest upstream commit and re-parses bundle_items there,
 * leaving onboarding_artifacts and on-disk files at whatever prior baseline
 * was previously written. The hash divergence between the (now newer)
 * bundle_items and the (still older) artifact rows is what makes the
 * upgrade-status banner show "Upgrade available", driving the rest of the
 * dev/test flow without fabricating an upgrade task by hand.
 *
 * Usage (run inside the worker container):
 *   tsx scripts/advance-bundle-items.ts <bundleId> [<commitOrBranch>]
 *
 * Default target = origin/<bundle.gitBranch>.
 */
import { pathToFileURL } from 'node:url';
import { eq } from 'drizzle-orm';
import { createDatabase, schema, type Database } from '@haive/database';
import { logger } from '@haive/shared';
import { isBranchName } from '@haive/shared/git-args';
import { parseBundle, persistBundleItems } from '../src/bundle-parser/index.js';
import { gitRun } from '../src/repo/git-exec.js';
import { originTrackingArgs } from '../src/repo/git-fetch.js';
import { originGitRun } from '../src/repo/git-push.js';

export async function runGit(cwd: string, args: string[]): Promise<string> {
  const result = await gitRun(cwd, args);
  if (result.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed (exit ${result.code}): ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

export async function fetchBundleTarget(
  db: Database,
  bundle: Pick<typeof schema.customBundles.$inferSelect, 'storageRoot' | 'userId' | 'gitBranch'>,
  targetArg: string | null,
): Promise<string> {
  const target = targetArg ?? `origin/${bundle.gitBranch ?? 'main'}`;

  // A commit or revision expression still needs the ordinary configured fetch.
  const branch = /^(?:refs\/remotes\/)?origin\/(.+)$/.exec(target)?.[1];
  const args = branch && isBranchName(branch) ? originTrackingArgs(branch) : ['origin'];
  const fetched = await originGitRun(bundle.storageRoot, ['fetch', ...args], {
    db,
    userId: bundle.userId,
  });
  if (fetched.code !== 0) {
    throw new Error(`git fetch origin failed (exit ${fetched.noExit ?? fetched.code})`);
  }
  return target;
}

async function main() {
  const bundleId = process.argv[2];
  const targetArg = process.argv[3] ?? null;
  if (!bundleId) {
    throw new Error('usage: advance-bundle-items.ts <bundleId> [<commitOrBranch>]');
  }

  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error('DATABASE_URL not set');
  const db: Database = createDatabase(dbUrl);
  const log = logger.child({ script: 'advance-bundle-items', bundleId });

  const bundle = await db.query.customBundles.findFirst({
    where: eq(schema.customBundles.id, bundleId),
  });
  if (!bundle) throw new Error(`bundle ${bundleId} not found`);
  if (bundle.sourceType !== 'git') throw new Error('only git-sourced bundles supported');

  const target = await fetchBundleTarget(db, bundle, targetArg);
  log.info({ target }, 'reset to target');
  await runGit(bundle.storageRoot, ['reset', '--hard', target]);
  const localHead = await runGit(bundle.storageRoot, ['rev-parse', 'HEAD']);
  log.info({ localHead }, 'local clone advanced');

  log.info('re-parse + persist bundle_items at new HEAD');
  const parsed = await parseBundle(
    bundleId,
    db,
    log,
    process.env.BUNDLE_STORAGE_ROOT ?? '/var/lib/haive/bundles',
  );
  const counts = await persistBundleItems(db, bundleId, parsed);
  log.info({ counts, ambiguous: parsed.ambiguous.length }, 'persisted bundle items');

  log.info('update last_sync_commit');
  await db
    .update(schema.customBundles)
    .set({ lastSyncCommit: localHead, updatedAt: new Date() })
    .where(eq(schema.customBundles.id, bundleId));

  log.info('done');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    () => process.exit(0),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
