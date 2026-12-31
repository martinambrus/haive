import { ToolOutputError, withToolOutput } from '../../../tool-output-error.js';
import { isRenameBackup } from '@haive/shared/database-restore';
import { and, desc, eq, inArray, like, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { schema } from '@haive/database';
import { safeErrorDetails, safeErrorMessage } from '@haive/shared/logger';
import { createHash, randomUUID } from 'node:crypto';
import { lstatNoFollow, readTextNoFollow } from '@haive/shared/fs-safe';
import { owedDatabaseRestore, pendingDatabaseRestore } from '../../../repo/database-restore.js';
import { baselineDatabase, loadAppliedBaseline, yamlScalar } from '../../../repo/ddev-baseline.js';
import { workspaceAnchor } from '../../../repo/worktree-paths.js';
import type { FormSchema } from '@haive/shared';
import {
  AdvisedStepError,
  TaskCancelledError,
  type StepContext,
  type StepDefinition,
} from '../../step-definition.js';
import { appendStepWarning, StepSupersededError } from '../../step-ownership.js';
import { loadPreviousStepOutput } from '../onboarding/_helpers.js';
import { resolveDdevWorkspace, type DdevWorkspace } from './_task-meta.js';
import { ddevConfigUnreadable, parseDdevConfig, type DdevConfigFields } from '../_ddev-config.js';
import { hashDdevInputs } from '../_ddev-inputs-hash.js';
import type { DdevBaseline, DdevEnvApply } from './01c-ddev-env.js';
import {
  type DdevRunnerHandle,
  buildDdevVersionProbe,
  liveDatabase,
  runnerExec,
  DdevSnapshotRestoreError,
  ddevEffectiveDatabase,
  ddevRestart,
  ddevCountTables,
  ddevSnapshot,
  ddevMigratedSnapshotName,
  ddevSnapshotWritten,
  unreadableBackupMessage,
  withDdevBackupOverride,
  ddevMigrateDatabase,
  ddevExec,
  describedProjectName,
  ddevRegisteredProjectName,
  ddevSafeRename,
  clearDdevOverrides,
  explicitlyOmitsDatabase,
  ddevFailureMessage,
} from '../../../sandbox/ddev-runner.js';
import { rethrowDdevStepError } from './_ddev-cancellation.js';
import { ensureDdevWithProgress, withDdevProgress } from './_app-runtime.js';
import { omittedRestoreOptions, restoreRetry } from '../../../sandbox/ddev-restore-guidance.js';
import { isDdevAgentFixableFailure } from '../../../sandbox/ddev-build-guard.js';

// Reconciles the per-task DDEV runtime with the post-implementation `.ddev/` inputs.
// 01c-ddev-env booted DDEV ONCE early on the pre-change config; if the implementation
// edited any authored DDEV input (php_version, the database type/version, a `php/*.ini`,
// `web-build/Dockerfile`, an extra `docker-compose.*.yaml`/`config.*.yaml`, webserver
// config, …), the still-running env is stale and `ensureDdevStarted` (idempotent) would
// never re-apply it — so the verify (08) and browser (08a) steps would exercise the wrong
// runtime. Drift is detected by hashing the whole authored `.ddev/` tree (git-tracked +
// untracked, minus DDEV's own gitignored generated files), NOT just config.yaml. This
// step, before validation (07b) and verify (08), brings the runner in line:
//   - any authored `.ddev/` input change -> `ddev restart` (data preserved).
//   - MySQL/MariaDB version change -> snapshot + `ddev utility
//     migrate-database <type>:<version>` (the uploaded dump may already be gone),
//     then a recovery snapshot of the verified database and a restart.
// Gated on 01c having booted + recorded a baseline, so add-ddev tasks (01c skipped,
// 08/08a fresh-boot the new config) and legacy tasks (no baseline) are left alone.

async function snapshotVerifiedMigration(
  ctx: StepContext,
  handle: DdevRunnerHandle,
  live: NonNullable<ReturnType<typeof liveDatabase>>,
) {
  // The pre-migration override and its boot turn have ended. Take a new turn
  // before restart so even a failed restart leaves a target-series recovery point.
  ctx.throwIfCancelled();
  let restoreOwed = false;
  try {
    const saved = await withDdevProgress(ctx, 'Snapshotting the migrated database…', (onLine) =>
      ddevSnapshot(handle, ddevMigratedSnapshotName(ctx.taskId), {
        onLine,
        signal: ctx.signal,
        live,
      }),
    ).catch(rethrowDdevStepError);
    restoreOwed = saved.restoreOwed === true;
    if (saved.exitCode === 0 && saved.snapshotFile) return;
    ctx.logger.warn(
      { taskId: ctx.taskId, exitCode: saved.exitCode },
      'DDEV migration snapshot not verified',
    );
  } catch (error) {
    if (error instanceof TaskCancelledError || error instanceof StepSupersededError) throw error;
    ctx.logger.warn(
      { taskId: ctx.taskId, cause: safeErrorDetails(error) },
      'DDEV migration snapshot failed',
    );
  }
  ctx.throwIfCancelled();
  await appendStepWarning(
    ctx.db,
    ctx.taskStepId,
    restoreOwed
      ? 'The migration succeeded, but a database restore is still owed. The existing recovery snapshot was kept.'
      : 'The migration succeeded, but its recovery snapshot could not be verified. If DDEV refuses an older snapshot after runner loss, the restore stays owed and the data is kept.',
  ).catch((error: unknown) => {
    if (error instanceof StepSupersededError) throw error;
    ctx.logger.warn(
      { taskId: ctx.taskId, cause: safeErrorDetails(error) },
      'Could not record the migration snapshot warning',
    );
  });
}

async function refuseUnrestoredRename(ctx: StepContext): Promise<false> {
  const snapshot = await owedDatabaseRestore(ctx.db, ctx.taskId);
  if (isRenameBackup(ctx.taskId, snapshot ?? null))
    throw new Error(
      RESTORE_PREFIX +
        `Snapshot ${snapshot} is still owed. Retry with the database enabled or confirm Discard rename restore before continuing.`,
    );
  return false;
}

// The fix-loop predicate receives only the message. Keep this marker ahead of
// project names, restore output and logs, any of which may look like a hook failure.
const RESTORE_PREFIX = 'Database restore incomplete. ';

async function checkRestoreBeforeReconcile(
  ctx: StepContext,
  handle: DdevRunnerHandle,
  // A failed or busy read leaves the name unknown. After ensure, null means no conflict remains.
  registeredName?: string | null,
): Promise<void> {
  // Retry can find the new name already registered even when ensure could
  // not restore its database. A restart would hide that failure.
  const pending = await pendingDatabaseRestore(ctx.db, ctx.taskId);
  const owed = pending?.probeOnly ? null : pending?.snapshot;
  const rename = isRenameBackup(ctx.taskId, owed ?? null);
  if (pending && rename && registeredName === undefined)
    throw new Error(
      'A database restore is still owed. ' +
        `Check .ddev/db_snapshots/ for snapshot "${owed}". ` +
        (pending.detachedVolume
          ? `The pre-rename database is on Docker volume ${pending.detachedVolume}. `
          : '') +
        'DDEV registration is unknown. Retry the step before considering Rebuild DDEV.',
    );
  const omitted = pending && (await explicitlyOmitsDatabase(handle));
  if (pending && (rename || !omitted))
    throw new Error(
      'A database restore is still owed. ' +
        (registeredName
          ? `${registeredName} is still registered in DDEV, so the rename did not happen and that project keeps its database. `
          : '') +
        `Check .ddev/db_snapshots/ for ${owed ? `snapshot "${owed}"` : 'the recovery snapshot'}. ` +
        (omitted
          ? omittedRestoreOptions(ctx.taskId, owed, pending.detachedVolume)
          : restoreRetry(ctx.taskId, pending)),
    );
}

type DriftKind = 'none' | 'restart' | 'db-migrate' | 'unsupported';

interface ReconcileDetect {
  repoSubpath: string | null;
  workspace: string | null;
  baseline: DdevBaseline | null;
  target: DdevConfigFields | null;
  driftKind: DriftKind;
  /** `<type>:<version>` for the migrate path, else null. */
  migrateTarget: string | null;
  unsupportedReason: string | null;
}

interface ReconcileApply {
  action: 'none' | 'restart' | 'migrate';
  reconciled: boolean;
  snapshotName: string | null;
  from: string | null;
  to: string | null;
  output: string;
  /** The `.ddev/` state this reconcile actually APPLIED, and the baseline every later round
   *  diffs against. Optional because step outputs are persisted and replayed: a payload
   *  written before this field existed carries none and falls back to 01c's boot baseline,
   *  which is exactly the previous behaviour. */
  appliedBaseline?: DdevBaseline & { effectiveDatabase?: string };
}

/** The project's `.ddev/config.yaml`, split for the anchored walk.
 *
 *  The workspace is a WORKTREE, which sits under `.haive/` — the tree the sandbox mounts
 *  read-write — so it can never be the anchor itself. Same split `01c-ddev-env` makes. */
function ddevConfigRef(workspace: string): { anchor: string; rel: string } {
  const { anchor, prefix } = workspaceAnchor(workspace);
  return { anchor, rel: `${prefix}.ddev/config.yaml` };
}

/** A database type and version as YAML reads them, or null when either is missing. */
function yamlDatabase(
  type: string | null,
  version: string | null,
): { type: string; version: string } | null {
  return type && version ? { type: yamlScalar(type), version: yamlScalar(version) } : null;
}

/** The database field migrate-database cannot take: its target reaches the runner's shell. */
function refusedMigrateField(dbType: string, dbVersion: string): string | null {
  if (dbType !== 'mysql' && dbType !== 'mariadb') {
    return 'database.type must be mysql or mariadb';
  }
  if (!/^\d+(\.\d+)*$/.test(dbVersion)) {
    return 'database.version must be digits and dots, such as 10.11';
  }
  return null;
}

/** Classify config drift between the booted baseline and the on-disk target.
 *  DB changes take precedence. Cross-engine migration cannot take a backup. `ddev
 *  migrate-database` is MySQL/MariaDB only; a null baseline db type means the
 *  project used DDEV's default (mariadb family), still migratable. Any other authored
 *  `.ddev/` input edit (php ini, web-build Dockerfile, webserver config, docroot, …)
 *  shows up as a content-hash difference (the hash covers the whole `.ddev/` tree). */
export function classifyDrift(
  baseline: DdevBaseline,
  target: DdevConfigFields,
  targetHash: string,
  unreadable: string | null = null,
): { kind: DriftKind; migrateTarget: string | null; unsupportedReason: string | null } {
  // An unchanged .ddev/ tree has no drift, whatever an older parser stored for the baseline.
  if (targetHash === baseline.configHash) {
    return { kind: 'none', migrateTarget: null, unsupportedReason: null };
  }
  if (unreadable) {
    return {
      kind: 'unsupported',
      migrateTarget: null,
      unsupportedReason:
        `.ddev/config.yaml uses YAML Haive does not read (${unreadable}); ` +
        `revert that part or apply the change by hand.`,
    };
  }
  const targetBlock = yamlDatabase(target.dbType, target.dbVersion);
  const baseType = baseline.dbType ? yamlScalar(baseline.dbType) : null;
  const baseVersion = baseline.dbVersion ? yamlScalar(baseline.dbVersion) : null;
  const targetDb = targetBlock ? `${targetBlock.type}:${targetBlock.version}` : null;
  const baseDb =
    baseType || baseVersion ? `${baseType ?? '(default)'}:${baseVersion ?? '(default)'}` : null;

  // DDEV defaults to MariaDB. Even a type-only edit can point the new
  // configuration at a different engine from the one on the volume.
  const nextType = target.dbType ? yamlScalar(target.dbType) : 'mariadb';
  const previousType = baseType ?? 'mariadb';
  if (
    (previousType === 'mysql' && nextType === 'mariadb') ||
    (previousType === 'mariadb' && nextType === 'mysql')
  ) {
    return {
      kind: 'unsupported',
      migrateTarget: null,
      unsupportedReason:
        `DDEV cannot snapshot the running ${previousType} database with the new ${nextType} configuration. ` +
        'Revert the database change or migrate manually. ' +
        'Skip leaves .ddev/config.yaml naming a database the volume does not hold.',
    };
  }

  // A half-recorded baseline compares only the field it recorded; none recorded is always a change.
  const dbChanged =
    targetBlock !== null &&
    ((!baseType && !baseVersion) ||
      (baseType !== null && baseType !== targetBlock.type) ||
      (baseVersion !== null && baseVersion !== targetBlock.version));

  if (targetBlock && dbChanged) {
    if (targetBlock.type === 'postgres' || baseType === 'postgres') {
      return {
        kind: 'unsupported',
        migrateTarget: null,
        unsupportedReason:
          `Automatic database change ${baseDb ?? '(default)'} -> ${targetDb} is not supported ` +
          `(ddev migrate-database handles MySQL/MariaDB only, not PostgreSQL). ` +
          `Reconfigure the database manually, or revert the .ddev/config.yaml database block.`,
      };
    }
    const refused = refusedMigrateField(targetBlock.type, targetBlock.version);
    if (refused) {
      return {
        kind: 'unsupported',
        migrateTarget: null,
        unsupportedReason:
          `Automatic database change is not supported: .ddev/config.yaml ${refused}. ` +
          `Reconfigure the database manually, or revert the .ddev/config.yaml database block.`,
      };
    }
    return { kind: 'db-migrate', migrateTarget: targetDb, unsupportedReason: null };
  }

  return { kind: 'restart', migrateTarget: null, unsupportedReason: null };
}

function versionMatches(live: string, configured: string): boolean {
  return live === configured || live.startsWith(configured + '.');
}

const MIGRATION_EVENT = 'ddev.database.migration';
// Recorded when a person picks a CLI for a step; nothing runs.
const CLI_CHOICE_EVENTS = [
  'step.cli_provider_preference_changed',
  'step.cli_role_provider_changed',
];
const BACKUP_EVENT = 'ddev.database.backup';
const BACKUP_CHECK_FAILED = 'Could not check the DDEV database backup. Retry the step.';
const MIGRATION_SKIP = 'After checking the database, choose Skip to accept the database as it is.';

function restoreAdvice(source: string | null, snapshot: string, latest?: string): string {
  const backups =
    latest && latest !== snapshot
      ? `Snapshot ${snapshot} holds the database from before the first attempt at this migration. ` +
        `Snapshot ${latest} includes writes since then. Restoring the original backup discards those writes. ` +
        'To restore the original backup, use its original database version. '
      : 'To restore the backup, use its original database version. ';
  const database = source ?? '<type>:<series>';
  const label = source
    ? ''
    : 'Read the original type and series from the snapshot filename (`<name>-<type>_<series>.<ext>`). ';
  return (
    backups +
    label +
    // Measured on DDEV 1.25.3: `ddev config --database` refuses a type the volume does not hold,
    // so a converted server must be migrated back first.
    `If the server was converted, first run \`ddev utility migrate-database ${database}\`. ` +
    `Then run \`ddev config --database=${database}\` and \`ddev snapshot restore ${snapshot}\`.`
  );
}

function routesToFixLoop(message: string): boolean {
  return !message.startsWith(RESTORE_PREFIX) && isDdevAgentFixableFailure(message);
}

function migrationRefusal(reason: string): Error {
  return new Error(reason + ' ' + MIGRATION_SKIP);
}

/** The baseline to stamp on a reconcile that succeeded: what is on disk now, which is what
 *  the restarted runtime is running. */
export function appliedBaselineOf(
  target: DdevConfigFields | null,
  targetHash: string | null,
): DdevBaseline | undefined {
  if (!target || targetHash === null) return undefined;
  return {
    phpVersion: target.phpVersion,
    dbType: target.dbType,
    dbVersion: target.dbVersion,
    configHash: targetHash,
  };
}

/** Shared loader for detect (form rendering) and apply (authoritative — detect
 *  output is cached and not re-run on retry, so apply re-reads from scratch). */
async function loadReconcileState(
  ctx: StepContext,
  prechecked?: DdevWorkspace,
): Promise<{
  repoSubpath: string | null;
  workspace: string | null;
  baseline: DdevBaseline | null;
  target: DdevConfigFields | null;
  targetHash: string | null;
  drift: { kind: DriftKind; migrateTarget: string | null; unsupportedReason: string | null };
}> {
  const ws = prechecked ?? (await resolveDdevWorkspace(ctx.db, ctx.taskId, ctx.repoPath));
  const row = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01c-ddev-env');
  const booted = ((row?.output ?? null) as DdevEnvApply | null)?.baseline ?? null;
  // What an earlier reconcile ACTUALLY applied outranks 01c's boot baseline. Diffing against
  // the boot forever means that once the implementation touches `.ddev/`, every later fix
  // round restarts DDEV again — MEASURED on task 681f0f99: rounds 1, 2 and 3 all recorded
  // `action: restart` with php unchanged (8.3 -> 8.3). A restart RECREATES the containers, so
  // that also discarded everything the previous round had installed in them.
  const baseline = (await loadAppliedBaseline(ctx.db, ctx.taskId)) ?? booted;
  const workspace = ws?.workspace ?? null;

  let target: DdevConfigFields | null = null;
  let targetHash: string | null = null;
  let unreadable: string | null = null;
  if (workspace) {
    if (!prechecked)
      await clearDdevOverrides(ctx.taskId, workspace, ctx.signal).catch(rethrowDdevStepError);
    const cfg = ddevConfigRef(workspace);
    const text = await readTextNoFollow(cfg.anchor, cfg.rel);
    if (text !== null) {
      target = parseDdevConfig(text);
      unreadable = ddevConfigUnreadable(text);
      // Hash the whole authored `.ddev/` tree (php ini, web-build Dockerfile, extra
      // compose/config, …), not just config.yaml — so an input edit outside config.yaml
      // still drives a restart. Fall back to config.yaml only on a non-git workspace.
      try {
        targetHash =
          (await hashDdevInputs(workspace)) ?? createHash('sha256').update(text).digest('hex');
      } catch (err) {
        ctx.logger.warn(
          // The workspace is a host repository path, which logs do not carry.
          { cause: safeErrorDetails(err), taskId: ctx.taskId },
          '07c-ddev-reconcile: the .ddev/ inputs could not be hashed; DDEV is left as booted',
        );
      }
    }
  }

  const drift =
    baseline && target && targetHash !== null
      ? classifyDrift(baseline, target, targetHash, unreadable)
      : { kind: 'none' as DriftKind, migrateTarget: null, unsupportedReason: null };

  return {
    repoSubpath: ws?.repoSubpath ?? null,
    workspace,
    baseline,
    target,
    targetHash,
    drift,
  };
}

export const ddevReconcileStep: StepDefinition<ReconcileDetect, ReconcileApply> = {
  needsRuntime: 'ddev',
  metadata: {
    id: '07c-ddev-reconcile',
    workflowType: 'workflow',
    index: 7.7,
    title: 'DDEV reconcile',
    description:
      'Applies post-implementation .ddev/config.yaml changes (php restart; MySQL/MariaDB version migration) to the running DDEV env before validation, verify and browser testing.',
    requiresCli: false,
    allowSkip: true,
  },

  // Reconciliation is a runtime operation, not an implementation review, so a boot,
  // restart, migration, or rename failure uses the normal failed-step path: the workflow
  // stops and exposes Retry / Retry with AI. Host-level errors such as an incompatible
  // `ddev_version_constraint` or a reaped runner cannot be fixed by looping the
  // implementation step, and looping them would burn a round to reach the same failure.
  //
  // An agent-authored `.ddev/` input is the exception, and the reason this predicate exists.
  // Four shapes qualify, none reachable by a retry because the offending file is still
  // there on the next attempt:
  //   - a `.ddev/` YAML file DDEV cannot parse, which fails `ddev start` before a container
  //     exists (task fcf03ead wrote a post-start hook as a bare scalar containing `: ` and
  //     hard-failed an 11-hour task that still had two of its five fix rounds left);
  //   - an image-BUILD failure, whose only mutable inputs are the project's own
  //     `web-build`/`db-build` Dockerfiles and the `*image_extra_packages` lists (task
  //     4fad0c4f died on `RUN docker-php-ext-install mysql`, a command the DDEV web image has
  //     never had);
  //   - a webserver/PHP config the CONTAINER rejected, which is visible only because
  //     `ddevFailureMessage` captures the web/db logs into the error (task a0d1bbf9 died on
  //     `nginx: [emerg] duplicate location`, and hard-failed at round 9 because the error
  //     named no cause at all);
  //   - a `hooks:` task that failed the boot. DDEV generates no hooks, so one that exits
  //     non-zero under `fail_on_hook_fail` is agent-authored by construction — and it is the
  //     one shape no pre-flight guard can read ahead, since a hook runs a script from
  //     wherever the agent put it, in whichever service it names (task 4ce9b4e1's post-start
  //     hook on the `db` service, from `.ddev/scripts/`, hard-failed at round 2 of 5).
  // These are code defects found late, which is exactly what the fix loop is for: hand the log
  // back to the implementer, capped by max_fix_rounds.
  fixLoopOnError: routesToFixLoop,

  async shouldRun(ctx: StepContext): Promise<boolean> {
    const row = await loadPreviousStepOutput(ctx.db, ctx.taskId, '01c-ddev-env');
    const apply01c = (row?.output ?? null) as DdevEnvApply | null;
    // Only when 01c actually booted DDEV and recorded a baseline (excludes
    // add-ddev where 01c skipped, and legacy tasks with no baseline).
    if (!apply01c?.started || !apply01c.baseline) return refuseUnrestoredRename(ctx);
    const ws = await resolveDdevWorkspace(ctx.db, ctx.taskId, ctx.repoPath);
    if (!ws) return refuseUnrestoredRename(ctx);
    // `pathExists` was `stat`-based: it followed a link and read a dangling one as absent. A linked
    // config now reads as ABSENT, so this step skips rather than reconciling against a file outside
    // the tree — the same verdict `01c-ddev-env` reaches for the same file.
    // Pre-admission shouldRun has no Stop signal. Leave a busy turn to detect or apply.
    await clearDdevOverrides(ctx.taskId, ws.workspace, ctx.signal, 'if-idle').catch(
      rethrowDdevStepError,
    );
    const cfg = ddevConfigRef(ws.workspace);
    if ((await lstatNoFollow(cfg.anchor, cfg.rel))?.kind !== 'file')
      return refuseUnrestoredRename(ctx);
    // No drift needs no runner, so decide it here, before runtime admission; apply keeps its own check.
    return (await loadReconcileState(ctx, ws)).drift.kind !== 'none' || refuseUnrestoredRename(ctx);
  },

  async detect(ctx: StepContext): Promise<ReconcileDetect> {
    const s = await loadReconcileState(ctx);
    return {
      repoSubpath: s.repoSubpath,
      workspace: s.workspace,
      baseline: s.baseline,
      target: s.target,
      driftKind: s.drift.kind,
      migrateTarget: s.drift.migrateTarget,
      unsupportedReason: s.drift.unsupportedReason,
    };
  },

  // Confirmation only for the destructive DB migrate (mirrors 06a-db-migrate's
  // checkbox; pauses even in auto-continue mode since it has a field). The php
  // restart + no-op paths have nothing to decide → an autoSubmit info form so they
  // flow through even in manual mode (instead of a bare "Continue" pause). The
  // unsupported case renders no form and apply throws with the reason.
  form(_ctx, detected): FormSchema | null {
    if (detected.driftKind === 'db-migrate') {
      return {
        title: 'DDEV database migration',
        description: [
          `The implementation changed the database to ${detected.migrateTarget}.`,
          `This runs "ddev utility migrate-database ${detected.migrateTarget}" on the imported database`,
          'after backing it up as `haive-pre-migrate-<task>-<timestamp>`. Retry on the same runner can reuse that snapshot.',
          restoreAdvice(baselineDatabase(detected.baseline), '<snapshot-name>'),
          'Uncheck to leave the database unchanged — DDEV stays as booted and the new database config is not applied.',
        ].join('\n'),
        fields: [
          {
            type: 'checkbox',
            id: 'confirmDbMigration',
            label: `Migrate database to ${detected.migrateTarget}`,
            default: true,
          },
        ],
        submitLabel: 'Reconcile DDEV environment',
      };
    }
    // Unsupported DB change → no form; apply throws with the reason.
    if (detected.driftKind === 'unsupported') return null;
    // restart / none: nothing for the user to decide (a non-destructive `ddev
    // restart`, or a no-op). Auto-submit so it flows through even in manual mode.
    return {
      title: 'DDEV reconcile',
      description:
        detected.driftKind === 'restart'
          ? 'Applying the post-implementation .ddev/config.yaml change to the running DDEV environment (restart — data preserved).'
          : 'No DDEV config changes since boot — nothing to reconcile.',
      fields: [],
      submitLabel: 'Continue',
      autoSubmit: true,
    };
  },

  async apply(ctx, args): Promise<ReconcileApply> {
    // Re-derive from scratch — detect output is cached across retries.
    const { repoSubpath, baseline, target, targetHash, drift } = await loadReconcileState(ctx);
    // Stamped on every reconcile that actually applied something, so the next round diffs
    // against what is running rather than against the pre-change boot.
    const appliedBaseline: ReconcileApply['appliedBaseline'] = appliedBaselineOf(
      target,
      targetHash,
    );

    const noop = (output: string): ReconcileApply => ({
      action: 'none',
      reconciled: false,
      snapshotName: null,
      from: null,
      to: null,
      output,
    });

    if (!repoSubpath || !baseline || !target) {
      await refuseUnrestoredRename(ctx);
      return noop('no DDEV baseline/workspace — nothing to reconcile');
    }
    if (drift.kind === 'none') {
      await refuseUnrestoredRename(ctx);
      return noop(
        targetHash === null
          ? 'the .ddev/ inputs could not be hashed — DDEV left as booted'
          : 'DDEV config unchanged since boot',
      );
    }
    if (drift.kind === 'unsupported') {
      throw migrationRefusal(drift.unsupportedReason ?? 'unsupported DDEV database change');
    }

    // A reaped runner takes the ordinary cold boot and restore. On a surviving
    // runner, even a warm start would collide with the old registration. Resolve
    // that conflict inside ensure, before access changes or wiring can restart it.
    let rename: ReconcileApply | undefined;
    const handle = await ensureDdevWithProgress(ctx, repoSubpath, {
      handlesPendingRestore: true,
      beforeProjectStart: async (existing, onLine, onPhase) => {
        ctx.throwIfCancelled();
        let registeredName;
        try {
          registeredName = await ddevRegisteredProjectName(existing, ctx.logger, ctx.signal);
        } catch (err) {
          ctx.throwIfCancelled();
          await checkRestoreBeforeReconcile(ctx, existing);
          throw err;
        }
        if (registeredName === undefined) {
          await checkRestoreBeforeReconcile(ctx, existing);
          throw new Error('Could not confirm the DDEV lifecycle lock was free. Retry the step.');
        }
        if (!registeredName) return false;
        // A config.*.yaml override can preserve the registration or change it on its own.
        const described = await ddevExec(existing, 'describe -j', { timeoutMs: 30_000 });
        const effectiveName = described.exitCode === 0 && describedProjectName(described.output);
        if (!effectiveName) {
          ctx.logger.warn(
            { taskId: ctx.taskId, exitCode: described.exitCode },
            'Could not read the effective DDEV project name',
          );
          // Warm start can repair a version constraint that prevented describe from running.
          return false;
        }
        if (registeredName === effectiveName) return false;
        await checkRestoreBeforeReconcile(ctx, existing, registeredName);
        // Starting the new project at a different version would bypass the
        // migration's live version check and its separate backup.
        if (drift.kind === 'db-migrate')
          throw new Error(
            `Apply the DDEV project rename (${registeredName} → ${effectiveName}) and database migration ` +
              `(${baseline.dbType ? yamlScalar(baseline.dbType) : 'mariadb'}:${baseline.dbVersion ? yamlScalar(baseline.dbVersion) : '(default)'} → ${drift.migrateTarget}) separately. ` +
              'In the DDEV config for this task workspace, revert either the project name or the database version and Retry.',
          );
        ctx.throwIfCancelled();
        // Never overwrite the recovery point left by an earlier rename.
        const snapshotName = `haive-pre-rename-${ctx.taskId}-${randomUUID()}`;
        onPhase(`Renaming DDEV project ${registeredName} → ${effectiveName}…`);
        const renamed = await ddevSafeRename(existing, registeredName, snapshotName, {
          taskId: ctx.taskId,
          onLine,
        });
        if (renamed.exitCode !== 0) {
          const message = await ddevFailureMessage(
            existing,
            `ddev rename ${registeredName} → ${effectiveName} failed`,
            renamed.output,
          );
          if (renamed.restoreFailed) throw new DdevSnapshotRestoreError(message, renamed.exitCode);
          throw new ToolOutputError(message);
        }
        rename = {
          action: 'restart',
          reconciled: true,
          snapshotName: renamed.databaseOmitted ? null : snapshotName,
          from: registeredName,
          to: effectiveName,
          ...(appliedBaseline ? { appliedBaseline } : {}),
          output: renamed.databaseOmitted
            ? `Renamed DDEV project ${registeredName} → ${effectiveName} (database omitted).`
            : `Renamed DDEV project ${registeredName} → ${effectiveName} (snapshot + restart, data preserved).`,
        };
        return true;
      },
    }).catch((err: unknown) => {
      if (err instanceof DdevSnapshotRestoreError)
        throw new DdevSnapshotRestoreError(RESTORE_PREFIX + safeErrorMessage(err), err.code);
      throw err;
    });
    await checkRestoreBeforeReconcile(ctx, handle, null);
    // The rename callback and the two restart paths share this stamp. Never
    // describe before startup has applied the new configuration.
    const stampDatabase = async () => {
      if (!appliedBaseline) return;
      const effective = await ddevEffectiveDatabase(handle, ctx.signal).catch(rethrowDdevStepError);
      if (effective) appliedBaseline.effectiveDatabase = effective;
    };
    if (rename) {
      await stampDatabase();
      return rename;
    }

    // --- DB migration path (MySQL/MariaDB version change) ---
    if (drift.kind === 'db-migrate' && drift.migrateTarget) {
      const confirmed = (args.formValues as { confirmDbMigration?: boolean }).confirmDbMigration;
      const fromDb = `${baseline.dbType}:${baseline.dbVersion}`;

      if (confirmed === false) {
        // Declining a db engine/version change leaves config (new) and data (old)
        // mismatched — a `ddev restart` would then fail to boot. So leave DDEV
        // exactly as 01c booted it (don't restart) and surface that the change was
        // not applied; the user can skip the step or revert the .ddev db block.
        ctx.logger.info('DB migration declined by user — leaving DDEV unchanged');
        return {
          action: 'none',
          reconciled: false,
          snapshotName: null,
          from: fromDb,
          to: drift.migrateTarget,
          output:
            'DB migration declined; DDEV left at its booted state — verify/browser testing will ' +
            'run against the pre-change database (the .ddev database change was not applied).',
        };
      }

      const prefix = `haive-pre-migrate-${ctx.taskId}-`;
      const validBackup = (name: string) =>
        name.startsWith(prefix) && /^\d{13}$/.test(name.slice(prefix.length));
      const backupMarker = `/tmp/haive-db-backup-${ctx.taskId}`;
      // The target server starts before import. Its version alone cannot prove completion.
      const probe = buildDdevVersionProbe(handle.projectDir);
      const seen = await runnerExec(handle, probe.shell, { timeoutMs: probe.hostTimeoutMs });
      const expected = `expected ${baseline.dbType ? yamlScalar(baseline.dbType) : 'mariadb'}:${baseline.dbVersion ? yamlScalar(baseline.dbVersion) : '(default)'} or ${drift.migrateTarget}`;
      if (seen.exitCode === 75)
        throw migrationRefusal(
          `An earlier DDEV operation is still running. Live database unknown, ${expected}. Retry after it finishes.`,
        );
      const live = seen.exitCode === 0 ? liveDatabase(seen.output) : null;
      if (!live) {
        ctx.logger.warn(
          {
            taskId: ctx.taskId,
            exitCode: seen.exitCode,
          },
          'Could not read the live DDEV database version',
        );
        throw migrationRefusal(
          `Live database engine and version unknown (probe exit ${seen.exitCode}), ${expected}. Retry the step.`,
        );
      }
      const [engine, version = ''] = drift.migrateTarget.split(':');
      const migrated = live.type === engine && versionMatches(live.version, version);
      if (
        !migrated &&
        (live.type !== engine ||
          (baseline.dbVersion && !versionMatches(live.version, yamlScalar(baseline.dbVersion))))
      ) {
        throw migrationRefusal(
          `Live database ${live.type}:${live.version}, ${expected}. Check the database before retrying.`,
        );
      }
      // Retry resets a row in place. Only a retry of this same failure can
      // reuse its snapshot. Another step may have written to the live database,
      // and closing this row lets work continue even without a step.done event.
      const { taskEvents } = schema;
      const lastBoundary = await ctx.db.query.taskEvents.findFirst({
        where: and(
          eq(taskEvents.taskId, ctx.taskId),
          or(
            and(
              like(taskEvents.eventType, 'step.%'),
              // A CLI choice runs nothing and writes no database.
              notInArray(taskEvents.eventType, CLI_CHOICE_EVENTS),
              or(
                ne(taskEvents.taskStepId, ctx.taskStepId),
                sql`${taskEvents.payload}->>'stepId' <> ${ddevReconcileStep.metadata.id}`,
                inArray(taskEvents.eventType, [
                  'step.skip',
                  'step.skipped',
                  'step.done',
                  'step.abort',
                  'step.revise',
                  // An agent runs between Retry with AI and the next apply, and can reach the app.
                  'step.retry_ai',
                ]),
              ),
            ),
            // Fix-loop decisions identify the source row only by taskStepId.
            and(
              eq(taskEvents.taskStepId, ctx.taskStepId),
              inArray(taskEvents.eventType, [
                'fix_loop.accepted',
                'fix_loop.aborted',
                'fix_loop.continued',
                'fix_loop.started',
              ]),
            ),
          ),
        ),
        orderBy: [desc(taskEvents.createdAt), desc(taskEvents.id)],
        columns: { id: true, createdAt: true },
      });
      // Advice keeps naming a readable backup from before the first attempt until the person
      // accepts the database as it is. restoreAdvice says that backup lacks later writes.
      const lastAcceptance = await ctx.db.query.taskEvents.findFirst({
        where: and(
          eq(taskEvents.taskId, ctx.taskId),
          or(
            and(
              inArray(taskEvents.eventType, ['step.skip', 'step.skipped', 'step.done']),
              or(
                eq(taskEvents.taskStepId, ctx.taskStepId),
                sql`${taskEvents.payload}->>'stepId' = ${ddevReconcileStep.metadata.id}`,
              ),
            ),
            // An Accept on an earlier round's row names the step in its payload.
            and(
              eq(taskEvents.eventType, 'fix_loop.accepted'),
              or(
                eq(taskEvents.taskStepId, ctx.taskStepId),
                sql`${taskEvents.payload}->>'stepId' = ${ddevReconcileStep.metadata.id}`,
              ),
            ),
          ),
        ),
        orderBy: [desc(taskEvents.createdAt), desc(taskEvents.id)],
        columns: { id: true, createdAt: true },
      });
      type BackupReceipt = Pick<typeof taskEvents.$inferSelect, 'payload' | 'createdAt'>;
      const adviceCurrent = (event: BackupReceipt | undefined) =>
        !!event && (!lastAcceptance || event.createdAt > lastAcceptance.createdAt);
      const isCurrent = (event: BackupReceipt | undefined) => {
        const skipId = event?.payload?.skipId;
        // A legacy receipt has no binding. Only a strictly later event can
        // establish that it belongs to the new rollback history.
        if (lastBoundary && skipId === undefined)
          return !!event && event.createdAt > lastBoundary.createdAt;
        return skipId === lastBoundary?.id;
      };
      const rollbackProblem = async (name: string) => {
        ctx.throwIfCancelled();
        // Once the target is running its label no longer describes the backup.
        const check = migrated
          ? await ddevSnapshotWritten(handle, name)
          : await ddevSnapshotWritten(handle, name, live);
        if (check.written) return null;
        if (check.refusal) return { message: check.refusal };
        if (check.unreadable)
          return { message: `${unreadableBackupMessage(name)} Retry after fixing access.` };
        if (check.written === false)
          return { missing: true, message: `The matching backup ${name} is missing.` };
        ctx.logger.warn(
          { taskId: ctx.taskId, checkExitCode: check.exitCode },
          'Could not check the DDEV rollback backup',
        );
        return {
          message: `Could not check rollback backup ${name}. Retry when the DDEV runner can list the backups.`,
        };
      };
      const unverified = async (
        event: BackupReceipt | undefined,
        snapshot: unknown,
        latestSnapshot?: unknown,
      ) => {
        if (!adviceCurrent(event))
          return migrationRefusal(
            'The database matches the target, but the import was not verified. No backup from the current attempt could be confirmed. Check the live database before continuing.',
          );
        const source = event?.payload?.source;
        // Older backups can carry the target label even when the baseline was different.
        const original =
          typeof source === 'string' && /^(mysql|mariadb):\d+\.\d+$/.test(source) ? source : null;
        const lead = `Live database ${live.type}:${live.version} matches the target ${drift.migrateTarget}, but the import was not verified. `;
        if (typeof snapshot !== 'string' || !validBackup(snapshot))
          return migrationRefusal(
            lead +
              'No rollback backup could be identified. Check the live database before continuing.',
          );
        const latest =
          typeof latestSnapshot === 'string' &&
          latestSnapshot !== snapshot &&
          validBackup(latestSnapshot)
            ? latestSnapshot
            : undefined;
        const problem = await rollbackProblem(snapshot);
        if (problem) {
          // Name the backup that is still on disk, and say what it can hold.
          const later = latest && !(await rollbackProblem(latest));
          return migrationRefusal(
            lead +
              problem.message +
              (later
                ? ` Backup ${latest} is still available. It was taken after the first attempt, so it can hold a partly imported database.`
                : ''),
          );
        }
        const latestProblem = latest && (await rollbackProblem(latest));
        return migrationRefusal(
          lead +
            `Check the database against backup ${snapshot} before continuing. ` +
            (latestProblem
              ? `${latestProblem.message} Restoring the original backup discards any later writes. `
              : '') +
            restoreAdvice(original, snapshot, latestProblem ? undefined : latest),
        );
      };
      // A replacement runner loses /tmp even when it restores a partial import.
      const latestMigration = (match: SQL, includeBackup = false) =>
        ctx.db.query.taskEvents.findFirst({
          where: and(
            eq(taskEvents.taskId, ctx.taskId),
            includeBackup
              ? inArray(taskEvents.eventType, [MIGRATION_EVENT, BACKUP_EVENT])
              : eq(taskEvents.eventType, MIGRATION_EVENT),
            match,
          ),
          orderBy: [desc(taskEvents.createdAt)],
          columns: { taskStepId: true, payload: true, createdAt: true },
        });
      const forTarget = sql`${taskEvents.payload}->>'target' = ${drift.migrateTarget}`;
      const latest = migrated ? await latestMigration(forTarget) : undefined;
      const receipt = latest?.payload;
      if (latest && receipt?.verified !== true)
        throw await unverified(
          latest,
          receipt?.originalSnapshot ?? receipt?.snapshot,
          receipt?.snapshot,
        );
      // A retry can find a partially migrated database. Keep the original backup even
      // then, and accept only a name we could have written for this task as restore advice.
      const saved = await runnerExec(
        handle,
        `if test -e ${backupMarker}; then test -s ${backupMarker} && cat ${backupMarker}; fi`,
        { timeoutMs: 15_000 },
      );
      let snapshotName = saved.output === '' ? null : saved.output.trim();
      if (saved.exitCode !== 0 || (snapshotName !== null && !validBackup(snapshotName))) {
        ctx.logger.warn(
          {
            taskId: ctx.taskId,
            exitCode: saved.exitCode,
          },
          'Could not read the DDEV backup marker',
        );
        throw migrationRefusal(
          'Could not read the database backup marker in DDEV. Retry the step.',
        );
      }
      const forSnapshot = (name: string) => sql`${taskEvents.payload}->>'snapshot' = ${name}`;
      if (migrated && snapshotName && receipt?.snapshot !== snapshotName) {
        // The marker can precede the first migration receipt. A verified receipt
        // for a different file cannot establish when this backup was taken.
        const marked = lastAcceptance
          ? await latestMigration(forSnapshot(snapshotName), true)
          : undefined;
        // Older workers published the marker before counting tables. If the
        // count failed, the validated filename is the only date for advice.
        const markerTime = Number(snapshotName.slice(prefix.length));
        throw await unverified(
          marked ?? { createdAt: new Date(markerTime), payload: null },
          snapshotName,
        );
      }
      // A verified replay has only the receipt to identify the original backup.
      let originalSnapshot =
        typeof receipt?.originalSnapshot === 'string' && validBackup(receipt.originalSnapshot)
          ? receipt.originalSnapshot
          : null;
      // A missing original stays on record, so a later Retry probes it again and never
      // promotes a backup taken after the first attempt in its place.
      let missingOriginal: string | null = null;
      // Keep the snapshot itself and never clear another attempt's marker.
      const clearMarker = async (name: string, outcome: string) => {
        const cleared = await runnerExec(
          handle,
          `if test -e ${backupMarker}; then test "$(cat ${backupMarker})" = ${name} && unlink ${backupMarker}; fi`,
          { timeoutMs: 15_000 },
        );
        if (cleared.exitCode !== 0)
          throw migrationRefusal(
            `${outcome} but its backup marker could not be cleared. The marker named backup ${name}. ` +
              (originalSnapshot && originalSnapshot !== name
                ? `The migration record names ${originalSnapshot} as the original backup. `
                : '') +
              'Retry the step.',
          );
      };
      if (!migrated) {
        ctx.throwIfCancelled();
        const label = snapshotName
          ? await ddevSnapshotWritten(handle, snapshotName, live)
          : undefined;
        if (label?.written === null && (label.refusal || !label.unreadable)) {
          ctx.logger.warn(
            { taskId: ctx.taskId, checkExitCode: label.exitCode },
            'Could not check the DDEV database backup label',
          );
          throw migrationRefusal(label.refusal ?? BACKUP_CHECK_FAILED);
        }
        // A skipped round can leave a marker if cleanup failed or the worker stopped
        // before recording the attempt. Later writes need a new backup in either case.
        // An unreadable match still identifies the attempt. Its history decides
        // whether we need this file for reuse or rollback.
        const matched = label?.written || label?.unreadable;
        const prior =
          snapshotName && matched ? await latestMigration(forSnapshot(snapshotName)) : undefined;
        // Once the target is running, a retry can no longer probe the original series.
        const source = `${live.type}:${live.version.replace(/\.\d+$/, '')}`;
        // A failed or interrupted migration may have changed the data. The marker
        // can disappear or point to a newer backup before its attempt is recorded.
        // A fresh backup protects later writes, but rollback still needs the first file.
        const previousEvent = prior ?? (await latestMigration(forTarget));
        const previous = previousEvent?.payload;
        const attempt = prior?.payload?.attempt;
        const canReuse = attempt === 'failed' || attempt === undefined;
        const original =
          previous?.originalSnapshot ??
          (previous?.verified === false && previous.attempt !== 'refused'
            ? previous.snapshot
            : null);
        originalSnapshot =
          adviceCurrent(previousEvent) &&
          previous?.verified === false &&
          typeof original === 'string' &&
          validBackup(original) &&
          (original === snapshotName ? matched : previous.source === source)
            ? original
            : null;
        // Older workers could label a backup with the target series. DDEV refuses
        // that file after rollback, so keep it and take a separately named backup.
        // Before events named their step, a matching marker alone sufficed.
        // A missing event still means the worker may have stopped before dispatch.
        const legacy = prior && prior.taskStepId == null && attempt === undefined;
        const reusable =
          prior?.payload?.verified !== true &&
          isCurrent(prior) &&
          (legacy || (prior?.taskStepId === ctx.taskStepId && canReuse));
        if (snapshotName && label?.unreadable && (reusable || originalSnapshot === snapshotName))
          throw migrationRefusal(
            `${unreadableBackupMessage(snapshotName)} Nothing was migrated. Retry after fixing access.`,
          );
        if (originalSnapshot && originalSnapshot !== snapshotName) {
          const problem = await rollbackProblem(originalSnapshot);
          if (problem) {
            if (!problem.missing) throw migrationRefusal(problem.message);
            await appendStepWarning(
              ctx.db,
              ctx.taskStepId,
              `${problem.message} It is no longer available for rollback.`,
            );
            missingOriginal = originalSnapshot;
            originalSnapshot = null;
          }
        }
        if (!snapshotName || !reusable) {
          const stale = snapshotName;
          let now = Date.now();
          while ([stale, original, previous?.snapshot].includes(`${prefix}${now}`)) now++;
          const name = `${prefix}${now}`;
          const refusal = await withDdevBackupOverride(
            handle,
            live,
            name,
            async () => {
              ctx.throwIfCancelled();
              const snap = await withDdevProgress(
                ctx,
                'Snapshotting the database before migration…',
                (onLine) => ddevSnapshot(handle, name, { onLine }),
              );
              if (snap.exitCode !== 0) {
                ctx.logger.warn(
                  {
                    taskId: ctx.taskId,
                    exitCode: snap.exitCode,
                  },
                  'DDEV snapshot failed before migration',
                );
                throw migrationRefusal(
                  `Could not back up the DDEV database (exit ${snap.exitCode}). Retry the step.`,
                );
              }
              // A snapshot can exit 0 having written nothing: DDEV does when the config already
              // names another database type (see ddevSnapshotWritten). No file, no migration.
              const stored = await ddevSnapshotWritten(handle, name);
              if (stored.written !== true) {
                ctx.logger.warn(
                  {
                    taskId: ctx.taskId,
                    checkExitCode: stored.exitCode,
                  },
                  'Could not verify the DDEV backup before migration',
                );
                if (stored.refusal) throw migrationRefusal(stored.refusal);
                if (stored.written === null)
                  throw migrationRefusal(
                    stored.unreadable
                      ? `${unreadableBackupMessage(name)} Nothing was migrated. Retry takes a fresh backup.`
                      : BACKUP_CHECK_FAILED,
                  );
                throw migrationRefusal(
                  '`ddev snapshot` exited 0 but wrote no backup, so nothing was migrated. Retry the step.',
                );
              }
              // Bind the file before publishing its marker. A failed table count
              // can leave the marker without a migration receipt. The backup alone
              // proves neither dispatch nor eligibility for reuse.
              if (lastBoundary) {
                await ctx.db.insert(schema.taskEvents).values({
                  taskId: ctx.taskId,
                  taskStepId: ctx.taskStepId,
                  eventType: BACKUP_EVENT,
                  payload: { snapshot: name, source, skipId: lastBoundary.id },
                });
              }
              // Publish a complete name without replacing a backup another attempt recorded first.
              const publish = stale
                ? `test "$(cat ${backupMarker})" = ${stale} && mv -T "$tmp" ${backupMarker}`
                : `ln -T "$tmp" ${backupMarker}`;
              const written = await runnerExec(
                handle,
                `tmp=$(mktemp ${backupMarker}.XXXXXX) && trap 'rm -f -- "$tmp"' EXIT && ` +
                  `echo ${name} > "$tmp" && ${publish}`,
                { timeoutMs: 15_000 },
              );
              if (written.exitCode !== 0) {
                ctx.logger.warn(
                  {
                    taskId: ctx.taskId,
                    exitCode: written.exitCode,
                  },
                  'Could not write the DDEV backup marker',
                );
                throw migrationRefusal(
                  'Could not write the database backup marker in DDEV. Retry the step.',
                );
              }
            },
            ctx.signal,
          ).catch(rethrowDdevStepError);
          if (refusal) throw migrationRefusal(refusal);
          snapshotName = name;
        }
        ctx.throwIfCancelled();
        const before = await ddevCountTables(handle, live.type);
        if (before === null)
          throw migrationRefusal(
            `Cannot count tables on ${live.type}:${live.version} before migrating to ${drift.migrateTarget}. Backup ${snapshotName} was kept.` +
              (originalSnapshot && originalSnapshot !== snapshotName
                ? ` Snapshot ${originalSnapshot} holds the database from before the first attempt at this migration.`
                : ''),
          );
        const rollback = originalSnapshot ?? snapshotName;
        const restore = restoreAdvice(source, rollback, snapshotName);
        // Invalidate an earlier success if another attempt reuses this runner's backup.
        // A worker can die before it learns that the lock refused dispatch. Only a
        // known migration failure permits reuse of a new unverified receipt.
        const record = (attempt: 'pending' | 'refused' | 'failed' | 'verified') =>
          ctx.db.insert(schema.taskEvents).values({
            taskId: ctx.taskId,
            taskStepId: ctx.taskStepId,
            eventType: MIGRATION_EVENT,
            payload: {
              snapshot: snapshotName,
              ...(lastBoundary && { skipId: lastBoundary.id }),
              ...((originalSnapshot ?? missingOriginal)
                ? { originalSnapshot: originalSnapshot ?? missingOriginal }
                : {}),
              source,
              target: drift.migrateTarget,
              verified: attempt === 'verified',
              ...(attempt === 'verified' ? {} : { attempt }),
            },
          });
        await record('pending');
        ctx.throwIfCancelled();
        const mig = await withDdevProgress(
          ctx,
          `Migrating database to ${drift.migrateTarget}…`,
          (onLine) => ddevMigrateDatabase(handle, drift.migrateTarget!, { onLine }),
        );
        if (mig.exitCode === 75) {
          // The lock refused dispatch. The source remains writable before the next attempt.
          await record('refused');
          await clearMarker(snapshotName, 'The migration could not start');
          throw migrationRefusal(
            'An earlier DDEV operation is still running. Retry after it finishes.',
          );
        }
        if (mig.exitCode !== 0) {
          await record('failed');
          const lead =
            `ddev migrate-database ${drift.migrateTarget} failed ` +
            `(DB backed up as snapshot "${snapshotName}")`;
          const diagnosis = await ddevFailureMessage(handle, lead, mig.output);
          const message = [diagnosis, restore, MIGRATION_SKIP].join('\n');
          // The fix-loop route stores this row as done, where no failure banner shows; the
          // warning keeps the restore advice in front of the user. A failed step shows it in
          // its banner already. The failure stays the step's outcome if the note cannot be written.
          if (routesToFixLoop(message)) {
            await appendStepWarning(
              ctx.db,
              ctx.taskStepId,
              `ddev migrate-database ${drift.migrateTarget} failed. ${restore}`,
            ).catch((err: unknown) => {
              if (err instanceof StepSupersededError) throw err;
              ctx.logger.warn(
                { err: safeErrorMessage(err), taskId: ctx.taskId },
                '07c-ddev-reconcile: the restore advice could not be written as a step warning',
              );
            });
          }
          throw withToolOutput(
            new AdvisedStepError(
              message,
              diagnosis,
              'Keep the database block in `.ddev/config.yaml` as implemented and fix the cause of the failed migration.',
            ),
          );
        }
        const result = await runnerExec(handle, probe.shell, { timeoutMs: probe.hostTimeoutMs });
        const after = result.exitCode === 0 ? liveDatabase(result.output) : null;
        const tables = await ddevCountTables(handle, live.type);
        if (
          !after ||
          after.type !== engine ||
          !versionMatches(after.version, version) ||
          tables === null ||
          tables < before
        ) {
          await record('failed');
          throw migrationRefusal(
            `Could not verify the import. Live database ${after ? after.type + ':' + after.version : 'unknown'} has ${tables ?? 'unknown'} tables, ` +
              `expected ${drift.migrateTarget} with at least ${before} tables. Check backup ${rollback} before continuing. ${restore}`,
          );
        }
        await record('verified');
        await snapshotVerifiedMigration(ctx, handle, after);
      } else {
        ctx.logger.info({ live }, 'DDEV database already runs the requested version');
        // Retry may have lost the worker just after the verification receipt.
        if (receipt?.verified === true) await snapshotVerifiedMigration(ctx, handle, live);
      }

      // A retry can find the verified receipt after a crash before unlink.
      if (snapshotName) await clearMarker(snapshotName, 'The migration was verified');

      ctx.throwIfCancelled();
      const r = await withDdevProgress(
        ctx,
        'Restarting DDEV to apply the migrated database + config…',
        (onLine) => ddevRestart(handle, { onLine }),
        { initialLine: 'stopping containers…' },
      );
      if (r.exitCode !== 0)
        throw withToolOutput(
          migrationRefusal(
            await ddevFailureMessage(handle, 'ddev restart after migrate failed', r.output),
          ),
        );
      await stampDatabase();
      return {
        action: 'migrate',
        reconciled: true,
        snapshotName,
        from: fromDb,
        to: drift.migrateTarget,
        ...(appliedBaseline ? { appliedBaseline } : {}),
        output: `Migrated database ${fromDb} -> ${drift.migrateTarget} and restarted DDEV.`,
      };
    }

    // --- Restart path (php / webserver / docroot / other config change) ---
    ctx.throwIfCancelled();
    const r = await withDdevProgress(
      ctx,
      'Restarting DDEV to apply the new configuration…',
      (onLine) => ddevRestart(handle, { onLine }),
      { initialLine: 'stopping containers…' },
    );
    if (r.exitCode !== 0)
      throw new ToolOutputError(await ddevFailureMessage(handle, 'ddev restart failed', r.output));
    await stampDatabase();
    return {
      action: 'restart',
      reconciled: true,
      snapshotName: null,
      from: baseline.phpVersion,
      to: target.phpVersion,
      ...(appliedBaseline ? { appliedBaseline } : {}),
      output: `Restarted DDEV to apply post-implementation .ddev config changes (php ${baseline.phpVersion ?? '?'} -> ${target.phpVersion ?? '?'}).`,
    };
  },
};
