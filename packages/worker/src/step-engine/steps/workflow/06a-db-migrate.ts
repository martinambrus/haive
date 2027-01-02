import { ToolOutputError } from '../../../tool-output-error.js';
import { pendingDatabaseRestore } from '../../../repo/database-restore.js';
import { restoreRetry } from '../../../sandbox/ddev-restore-guidance.js';
import { appendStepWarning } from '../../step-ownership.js';
import { beginApplyEffect, finishApplyEffect } from '../../apply-receipt.js';
import { retryableDatabaseCode } from '../../../task-retry.js';
import { safeErrorDetails } from '@haive/shared/logger';
import { eq } from 'drizzle-orm';
import { schema } from '@haive/database';
import { lstatNoFollow, readTextNoFollow } from '@haive/shared/fs-safe';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import type { FormSchema } from '@haive/shared';
import type { StepContext, StepDefinition } from '../../step-definition.js';
import { hasDdevConfig, resolveDdevWorkspace } from './_task-meta.js';
import {
  ddevExec,
  ddevSnapshot,
  ddevMigratedSnapshotName,
  ddevMigrationSnapshotPresent,
  explicitlyOmitsDatabase,
} from '../../../sandbox/ddev-runner.js';
import { rethrowDdevStepError } from './_ddev-cancellation.js';
import { ensureDdevWithProgress, withDdevProgress } from './_app-runtime.js';

// Runs the framework's DB migrations inside the task's DDEV environment, after
// gate-1 (spec approved) and before implementation. Critical when an old DB was
// imported under new code: the schema must be brought up to the code's
// expectations before agents read/write it. Deterministic (no LLM); blocks the
// pipeline on failure. Gated on the DDEV env (`.ddev/config.yaml`) — projects
// without DDEV skip it. allowSkip is set so the user may Skip this one step.

type Framework =
  'drupal' | 'laravel' | 'symfony' | 'django' | 'rails' | 'wordpress' | 'prisma' | 'unknown';

interface MigrateDetect {
  framework: Framework;
  /** Command to run via `ddev exec` (empty when unknown). */
  migrationCommand: string;
  repoSubpath: string | null;
}

interface MigrateApply {
  ran: boolean;
  skipped: boolean;
  passed: boolean;
  command: string | null;
  output: string;
}

/** Files that identify a framework, checked before any composer.json.
 *
 *  A marker is a TRACKED file the framework itself ships, never a local config the
 *  project gitignores — the workspace here is a git worktree, which materialises
 *  tracked files only. That rules out the two obvious-looking markers: `wp-config.php`
 *  (holds DB credentials and salts, universally gitignored) and Drupal's
 *  `sites/default/settings.php`.
 *
 *  Composer is checked only AFTER these, because a composer.json is neither necessary
 *  nor sufficient. MEASURED: Drupal 7.90 (`includes/bootstrap.inc` says so) ships no
 *  composer.json at all, so a `drupal/core` regex reports `unknown` for every D7 site
 *  — which left `migrationCommand` empty and silently skipped `drush updatedb` on
 *  every one of them, and with it the D7 bootstrap pre-flight below that exists to
 *  catch exactly the unusable database that skip then hides.
 *
 *  D7 and D8+ both resolve to `drupal`: the command and the pre-flight are identical,
 *  so a second class would buy nothing. `includes/bootstrap.inc` is D7-ONLY — D8+ puts
 *  it at `core/includes/bootstrap.inc` — so it is listed first and cannot claim a
 *  modern site. */
const FRAMEWORK_MARKERS: ReadonlyArray<readonly [Framework, readonly string[]]> = [
  ['drupal', ['includes/bootstrap.inc', 'core/lib/Drupal.php']],
  ['wordpress', ['wp-includes/version.php']],
  ['laravel', ['artisan']],
  ['symfony', ['bin/console']],
  ['django', ['manage.py']],
  ['rails', ['bin/rails', 'config/application.rb']],
  ['prisma', ['prisma/schema.prisma']],
];

async function detectFramework(workspace: string): Promise<Framework> {
  // The workspace is a WORKTREE, which sits under `.haive/` — the tree the sandbox mounts
  // read-write — so it can never be the anchor itself. Both probes in this function are converted
  // together, and `shouldRun`'s config probe joined them once the shared walk existed — so this
  // file now holds no `stat`-based probe at all.
  const { anchor, prefix } = workspaceAnchor(workspace);
  for (const [framework, markers] of FRAMEWORK_MARKERS) {
    for (const marker of markers) {
      // A marker reached through a link no longer counts as present — and these markers are
      // deliberately TRACKED files, which a worktree materialises and a link is not.
      if ((await lstatNoFollow(anchor, `${prefix}${marker}`)) !== null) return framework;
    }
  }
  // One lenient read replaces the probe AND the read: `null` covers absent, unreadable and refused
  // alike, which is exactly what the `pathExists` + `catch` pair already folded together.
  const raw = await readTextNoFollow(anchor, `${prefix}composer.json`);
  if (raw !== null) {
    if (/drupal\/core/.test(raw)) return 'drupal';
    if (/laravel\/framework/.test(raw)) return 'laravel';
    if (/symfony\//.test(raw)) return 'symfony';
  }
  return 'unknown';
}

function commandFor(framework: Framework): string {
  switch (framework) {
    case 'drupal':
      return 'drush updatedb -y';
    case 'laravel':
      return 'php artisan migrate --force';
    case 'symfony':
      return 'php bin/console doctrine:migrations:migrate --no-interaction';
    case 'django':
      return 'python manage.py migrate --noinput';
    case 'rails':
      return 'bin/rails db:migrate';
    case 'wordpress':
      return 'wp core update-db';
    case 'prisma':
      return 'npx prisma migrate deploy';
    case 'unknown':
      return '';
  }
}

const RECEIPT_WRITE_ATTEMPTS = 3;
const RECEIPT_WRITE_BACKOFF_MS = 100;

// A lost commit reply is safe to retry because each transaction checks ownership
// and the same receipt ID. Repeating the migration itself could apply it twice.
export async function finishMigrationReceipt(
  ctx: StepContext,
  receipt: Parameters<typeof finishApplyEffect>[1],
  result: Record<string, unknown>,
  { attempts = RECEIPT_WRITE_ATTEMPTS, backoffMs = RECEIPT_WRITE_BACKOFF_MS } = {},
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await finishApplyEffect(ctx, receipt, result);
    } catch (error) {
      if (attempt >= attempts || !retryableDatabaseCode(safeErrorDetails(error).code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
  }
}

export const dbMigrateStep: StepDefinition<MigrateDetect, MigrateApply> = {
  needsRuntime: 'ddev',
  metadata: {
    id: '06a-db-migrate',
    workflowType: 'workflow',
    index: 6.1,
    title: 'Database migrations',
    description:
      'Runs the framework DB migrations inside the DDEV environment before implementation.',
    requiresCli: false,
    allowSkip: true,
    // Under auto-continue, run the detected migration on its defaults (runMigration
    // ticked + detected command, or skip when no framework/command) instead of
    // parking; manual mode still gates. Failure blocks with retry/skip recovery.
    autoSubmitDefaults: true,
  },

  async shouldRun(ctx: StepContext): Promise<boolean> {
    const ws = await resolveDdevWorkspace(ctx.db, ctx.taskId, ctx.repoPath);
    return hasDdevConfig(ws);
  },

  async detect(ctx: StepContext): Promise<MigrateDetect> {
    // Detect the framework + target the runner against the worktree (migration
    // files + the 01c-booted runner both live there), not the repo root.
    const ws = await resolveDdevWorkspace(ctx.db, ctx.taskId, ctx.repoPath);
    const framework = ws ? await detectFramework(ws.workspace) : 'unknown';
    return {
      framework,
      migrationCommand: commandFor(framework),
      repoSubpath: ws?.repoSubpath ?? null,
    };
  },

  form(_ctx, detected): FormSchema {
    return {
      title: 'Database migrations',
      description: [
        `Framework: ${detected.framework}`,
        detected.migrationCommand
          ? `Detected command: ${detected.migrationCommand}`
          : 'No migration command detected for this framework — edit below or uncheck to skip.',
        'Runs inside the DDEV environment (ddev exec), required before implementation when an old DB was imported under new code.',
      ].join('\n'),
      fields: [
        {
          type: 'checkbox',
          id: 'runMigration',
          label: 'Run database migrations',
          default: detected.migrationCommand !== '',
        },
        {
          type: 'text',
          id: 'migrationCommand',
          label: 'Migration command (run via ddev exec)',
          default: detected.migrationCommand,
        },
      ],
      submitLabel: 'Run migrations',
    };
  },

  async apply(ctx, args): Promise<MigrateApply> {
    const d = args.detected;
    const values = args.formValues as { runMigration?: boolean; migrationCommand?: string };
    const command = (values.migrationCommand ?? d.migrationCommand).trim();

    if (values.runMigration === false || !command) {
      return {
        ran: false,
        skipped: true,
        passed: true,
        command: command || null,
        output: 'migrations skipped',
      };
    }
    if (!d.repoSubpath) {
      throw new Error('06a-db-migrate: task has no repository');
    }

    // The exact framework defaults consult their own migration/version ledgers:
    // Drupal, Laravel, Doctrine, Django, Rails, WordPress core and Prisma deploy.
    // An edited command (even on a known framework) has no such guarantee.
    const custom = d.framework === 'unknown' || command !== commandFor(d.framework);
    // The runner can be gone since 01c. A handle rebuilt from the task id would exec into nothing.
    const handle = await ensureDdevWithProgress(ctx, d.repoSubpath, {
      handlesPendingRestore: true,
    });
    const pending = await pendingDatabaseRestore(ctx.db, ctx.taskId);
    // As in 07c and CLI admission: a project that omits its database has nothing to restore into.
    if (pending && !(await explicitlyOmitsDatabase(handle))) {
      const owed = pending.probeOnly ? null : pending.snapshot;
      throw new Error(
        'A database restore is still owed. ' +
          `Check .ddev/db_snapshots/ for ${owed ? `snapshot "${owed}"` : 'the recovery snapshot'}. ` +
          restoreRetry(ctx.taskId, pending),
      );
    }
    const previous = custom
      ? await ctx.db.query.taskSteps.findFirst({
          where: eq(schema.taskSteps.id, ctx.taskStepId),
          columns: { applyReceipt: true },
        })
      : null;

    // Pre-flight (Drupal): `drush updatedb` requires a bootstrappable, installed
    // site with a wired DB connection. On a site that was never installed — no
    // sites/default/settings.php, DDEV project `type: php` (so no auto-generated
    // settings.ddev.php), empty database — drush cannot bootstrap and updatedb
    // dies with an OPAQUE "Bootstrap failed. Run your command with -vvv"
    // (the real "database connection is not defined: default" is only under -vvv).
    // That hard-blocks the whole pipeline with no actionable reason, yet there is
    // nothing to migrate on such a site. So probe the DB connection first and skip
    // gracefully (with a clear note) instead of failing. `drush status
    // --field=db-status` reports "Connected" ONLY when the connection is live
    // (empty when the site can't bootstrap) — a stable, documented drush field
    // that exits 0 either way. Only a successful probe can tell us to skip.
    // A replay must validate its receipt below. An older restored database may
    // fail this probe, which must not turn an unconfirmed execution into a skip.
    if (d.framework === 'drupal' && !previous?.applyReceipt) {
      const probe = await ddevExec(handle, 'exec drush status --field=db-status', {
        timeoutMs: 60_000,
      });
      if (probe.exitCode !== 0) {
        ctx.logger.warn(
          { taskId: ctx.taskId, exitCode: probe.exitCode },
          'Drupal database connection probe failed',
        );
        throw new Error(
          `Could not check the Drupal database connection in DDEV (probe exit ${probe.exitCode}). ` +
            'Retry the step. If Drush is missing or keeps failing, choose Skip to continue without migrating.',
        );
      }
      if (!/connected/i.test(probe.output)) {
        ctx.logger.warn(
          { taskId: ctx.taskId, exitCode: probe.exitCode },
          '06a-db-migrate: Drupal has no live DB connection — skipping migration (site not installed / DB not wired)',
        );
        return {
          ran: false,
          skipped: true,
          passed: true,
          command,
          output:
            'Drupal has no live database connection (site not installed, or settings.php + DDEV DB not wired) — ' +
            'drush updatedb would fail to bootstrap, so the migration was skipped. If this site should have a ' +
            'migratable database, set the DDEV project type to "drupal" and import the database, then retry.',
        };
      }
    }

    const effect = custom
      ? await beginApplyEffect(
          ctx,
          'custom-migration',
          JSON.stringify({ command, repoSubpath: d.repoSubpath }),
        )
      : null;
    let replayed: { exitCode: number; output: string } | undefined;
    if (effect && !effect.fresh) {
      const result = effect.receipt.result;
      // Keep a completed receipt across a failed probe. Only positive
      // evidence of loss can authorize another run on explicit Retry.
      let verified = false;
      if (result?.exitCode === 0 && result.durabilitySnapshotCompleted === true) {
        const file = result.snapshotFile;
        const present =
          file === undefined || typeof file === 'string'
            ? await ddevMigrationSnapshotPresent(handle, file, ctx.signal).catch(
                rethrowDdevStepError,
              )
            : false;
        if (present === null)
          throw new Error(
            'Could not check the previous migration snapshot. Retry checks the file again without running the migration.',
          );
        verified = present;
        if (!present)
          await finishMigrationReceipt(ctx, effect.receipt, { exitCode: 0, output: result.output });
      }
      if (!result || (result.exitCode === 0 && !verified)) {
        throw new Error(
          'The previous custom migration may have run, but its outcome is unknown. Inspect the database before choosing Retry to run it again, or Skip to continue.',
        );
      }
      if (result.exitCode !== 0)
        throw new ToolOutputError(`migration failed (${command}): ${String(result.output)}`);
      replayed = { exitCode: 0, output: String(result.output) };
    }

    const res =
      replayed ??
      (await withDdevProgress(ctx, `Running migrations: ${command}`, (onLine) =>
        ddevExec(handle, `exec ${command}`, { timeoutMs: 1_800_000, onLine }),
      ));
    // Record the command's outcome before the optional runtime snapshot or done write.
    // A death before this write leaves an unknown outcome and never replays silently.
    if (effect?.fresh)
      await finishMigrationReceipt(ctx, effect.receipt, {
        exitCode: res.exitCode,
        output: res.output.slice(-2000),
      });
    if (res.exitCode !== 0) {
      // Block the pipeline — the recovery options (retry / retry-with-AI / skip)
      // are surfaced on the failed step.
      throw new ToolOutputError(`migration failed (${command}): ${res.output.slice(-1500)}`);
    }

    // Durability snapshot of the migrated DB so a cold boot (worker/host restart)
    // restores the MIGRATED state, not the pre-migration import. Lives on the repo
    // volume; ensureDdevStarted prefers it over the import snapshot. Non-fatal.
    const snap = await withDdevProgress(ctx, 'Snapshotting the migrated database…', (onLine) =>
      ddevSnapshot(handle, ddevMigratedSnapshotName(ctx.taskId), { onLine, signal: ctx.signal }),
    ).catch(rethrowDdevStepError);
    if (snap.restoreOwed) {
      await appendStepWarning(
        ctx.db,
        ctx.taskStepId,
        'The migration succeeded, but a database restore is still owed. The existing recovery snapshot was kept.',
      );
    } else if (snap.exitCode !== 0) {
      ctx.logger.warn(
        { taskId: ctx.taskId, exitCode: snap.exitCode },
        'ddev post-migrate snapshot non-zero (continuing)',
      );
    } else if (!snap.snapshotFile) {
      ctx.logger.warn(
        { taskId: ctx.taskId, exitCode: snap.exitCode },
        'ddev post-migrate snapshot not verified (continuing)',
      );
    } else if (effect) {
      // Only a completed durability snapshot proves cold recovery can retain this
      // command's changes. A success receipt alone can outlive the live database.
      await finishMigrationReceipt(ctx, effect.receipt, {
        exitCode: res.exitCode,
        output: res.output.slice(-2000),
        durabilitySnapshotCompleted: true,
        snapshotFile: snap.snapshotFile,
      });
    }

    ctx.logger.info({ taskId: ctx.taskId, command }, 'db migrations applied');
    return {
      ran: true,
      skipped: false,
      passed: true,
      command,
      output: res.output.slice(-2000),
    };
  },
};
