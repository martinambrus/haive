import { ToolOutputError } from '../../../tool-output-error.js';
import {
  discardOnly,
  isRenameBackup,
  pendingDatabaseRestore,
  RESTORE_EVENT,
} from '@haive/shared/database-restore';
import { and, desc, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import type { FormSchema } from '@haive/shared';
import { safeErrorDetails } from '@haive/shared/logger';
import { schema, type DbTx } from '@haive/database';
import { databaseSnapshotRel } from '@haive/shared/database-snapshot-files';
import { readTextNoFollow, removeNoFollow } from '@haive/shared/fs-safe';
import { splitUploadPath, workspaceAnchor } from '../../../repo/worktree-paths.js';
import {
  ReopenStepFormError,
  StepSupersededError,
  TaskCancelledError,
  type StepContext,
  type StepDefinition,
} from '../../step-definition.js';
import { appendStepWarning } from '../../step-ownership.js';
import { resolveDdevWorkspace } from './_task-meta.js';
import { ddevEnvStep } from './01c-ddev-env.js';
import { parseDdevConfig } from '../_ddev-config.js';
import {
  ddevCountTables,
  ddevConfigOmitsDatabase,
  ddevExec,
  ddevImportDb,
  ddevSnapshot,
  ddevImportSnapshotName,
  ddevMigratedSnapshotName,
  ddevRecoveryFilePresent,
  sniffDumpFormat,
  type DumpImportFormat,
} from '../../../sandbox/ddev-runner.js';
import { rethrowDdevStepError } from './_ddev-cancellation.js';
import { ensureDdevWithProgress, withDdevProgress } from './_app-runtime.js';
import {
  verifyDatabaseSnapshotFile,
  initializeTaskDatabaseState,
  withSnapshotStep,
  offerDatabaseRestore,
  sweepDatabaseSnapshots,
} from '../../../repo/database-snapshots.js';
import { durabilityKey, settleDatabaseRestore } from '../../../repo/database-restore.js';

import { importDdevDatabaseSnapshot } from '../../../sandbox/ddev-database-import.js';

const REPO_STORAGE_ROOT = process.env.REPO_STORAGE_ROOT ?? '/var/lib/haive/repos';
function ddevConfigRef(workspace: string) {
  const { anchor, prefix } = workspaceAnchor(workspace);
  return { anchor, rel: `${prefix}.ddev/config.yaml` };
}

const restoreDatabaseStepId = '01c1-restore-database';

// A shared dump can outlive a successful import. Unlike step output, this
// receipt survives an upstream Retry and identifies the verified upload.
const uploadSnapshotEvent = 'ddev.database.upload_snapshot';

async function verifiedUploadTasks(db: StepContext['db'] | DbTx, uploadId: string, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const receipts = await db.query.taskEvents.findMany({
    where: and(
      inArray(schema.taskEvents.taskId, ids),
      eq(schema.taskEvents.eventType, uploadSnapshotEvent),
    ),
    columns: { taskId: true, payload: true },
  });
  const verified = new Set<string>();
  const byTask = new Map<string, Map<string, string>>();
  for (const { taskId, payload } of receipts) {
    if (
      payload?.uploadId !== uploadId ||
      typeof payload.workspace !== 'string' ||
      typeof payload.importEventId !== 'string' ||
      typeof payload.snapshotFile !== 'string' ||
      !payload.snapshotFile
    )
      continue;
    const imports = byTask.get(taskId) ?? new Map<string, string>();
    imports.set(payload.importEventId, payload.workspace);
    byTask.set(taskId, imports);
  }
  for (const [taskId, imports] of byTask) {
    const ws = await resolveDdevWorkspace(db, taskId);
    if (!ws) continue;
    // A migration or Keep can supersede the original import in the same workspace.
    const key = await durabilityKey(db, taskId);
    if (!(await ddevRecoveryFilePresent(key, ws.repoSubpath).catch(() => false))) continue;
    // Re-import can replace a missing file at the same name before verification.
    // Only the latest import of this upload can vouch for the replacement.
    const latest = await db.query.taskEvents.findFirst({
      where: and(
        eq(schema.taskEvents.taskId, taskId),
        eq(schema.taskEvents.eventType, RESTORE_EVENT),
        sql`${schema.taskEvents.payload} ->> 'uploadId' = ${uploadId}`,
      ),
      orderBy: [desc(schema.taskEvents.createdAt), desc(schema.taskEvents.id)],
      columns: { id: true },
    });
    if (latest && imports.get(latest.id) === ws.repoSubpath) verified.add(taskId);
  }
  return verified;
}

// Another task can consume the upload between shouldRun, detect and a cached apply.
async function readUpload(ctx: StepContext, id: string, importedAt?: Date | null) {
  const upload = await ctx.db.query.dbUploads.findFirst({
    where: eq(schema.dbUploads.id, id),
    columns: { id: true, dumpPath: true, status: true },
  });
  if (upload?.status === 'complete' || upload?.status === 'consumed') {
    if (importedAt === undefined) {
      const state = await ctx.db.query.taskDatabaseStates.findFirst({
        where: eq(schema.taskDatabaseStates.taskId, ctx.taskId),
        columns: { importedAt: true },
      });
      importedAt = state?.importedAt;
    }
    // Two imports can finish together. Each holder can still retry its own
    // snapshot while the shared upload remains reserved against new imports.
    if (upload.status === 'complete') {
      const verified = await verifiedUploadTasks(ctx.db, id, [ctx.taskId]);
      if (verified.has(ctx.taskId)) return undefined;
      if (!importedAt && (await siblingImported(ctx, id, true)))
        throw new Error(
          'This uploaded dump is reserved for recovery by another task. Upload a separate copy for this task.',
        );
      return upload;
    }
    // Refuse only on positive evidence that ANOTHER task imported it. Imports before T593 did
    // not stamp `importedAt`, so a task that consumed its own upload back then has none, and
    // refusing on its absence alone would turn that task's Retry into this refusal. The sibling
    // query excludes this task, so its own step output never counts as a sibling's.
    if (!importedAt && (await siblingImported(ctx, id)))
      throw new Error(
        'The uploaded database dump was already used by another task and is no longer stored. Upload it again and start a new task with it.',
      );
  }
  return upload;
}

// A consumed upload cannot be imported again. A new worktree can lack even
// the recovery file that made consumption safe in the earlier worktree.
async function consumedUploadWarning(ctx: StepContext) {
  const ws = await resolveDdevWorkspace(ctx.db, ctx.taskId, ctx.repoPath);
  if (!ws) return null;
  const key = await durabilityKey(ctx.db, ctx.taskId);
  // A failed listing proves nothing either way, so the note must not claim the database is empty.
  const present = await ddevRecoveryFilePresent(key, ws.repoSubpath).catch((err: unknown) => {
    ctx.logger.warn(
      { taskId: ctx.taskId, cause: safeErrorDetails(err) },
      'Could not list DDEV recovery snapshots',
    );
    return undefined;
  });
  if (present) return null;
  // A migration or access switch leaves a newer recovery point than the import, and cold
  // recovery restores the newest of the three series.
  const series = [ddevImportSnapshotName(key), ddevMigratedSnapshotName(key), `haive-access-${key}`]
    .map((name) => `\`.ddev/db_snapshots/${name}-*\``)
    .join(', ');
  const recover = `To recover the database, restore the newest of the earlier worktree’s snapshots (${series}) if one is still available.`;
  return present === undefined
    ? `The uploaded dump was already used, and the recovery snapshots in this workspace could not be checked, so the database may start empty. ${recover}`
    : `The uploaded dump was already used. No recovery snapshot was found in this workspace, so the database starts empty. ${recover}`;
}

// An unfinished task can still need its first import. The last publisher
// checks all links under the upload row lock before removing the file.
async function uploadSiblings(
  ctx: StepContext,
  uploadId: string,
  recoveryOnly: boolean,
  db: StepContext['db'] | DbTx,
) {
  const siblings = await db.query.tasks.findMany({
    where: and(eq(schema.tasks.dbUploadId, uploadId), ne(schema.tasks.id, ctx.taskId)),
    columns: { id: true, status: true },
  });
  if (!recoveryOnly) return siblings.map((task) => task.id);
  const unfinished = siblings.filter((task) => !discardOnly(task.status)).map((task) => task.id);
  const verified = await verifiedUploadTasks(db, uploadId, unfinished);
  return unfinished.filter((id) => !verified.has(id));
}

async function siblingImported(
  ctx: StepContext,
  uploadId: string,
  recoveryOnly = false,
): Promise<boolean> {
  const db = ctx.db;
  const ids = await uploadSiblings(ctx, uploadId, recoveryOnly, db);
  if (!ids.length) return false;
  const imported = await db.query.taskDatabaseStates.findFirst({
    where: and(
      inArray(schema.taskDatabaseStates.taskId, ids),
      isNotNull(schema.taskDatabaseStates.importedAt),
    ),
    columns: { taskId: true },
  });
  if (imported) return true;
  // Imports before T593 left no `importedAt`, and a deleted repository cascades the state row
  // away while the task keeps its link. The sibling's restore step row still says it imported.
  const steps = await db.query.taskSteps.findMany({
    where: and(
      inArray(schema.taskSteps.taskId, ids),
      eq(schema.taskSteps.stepId, restoreDatabaseStepId),
    ),
    columns: { output: true },
  });
  return steps.some((step) => (step.output as { imported?: unknown } | null)?.imported === true);
}

interface RestoreDetect {
  repoSubpath: string | null;
  workspace: string | null;
  dbUploadId: string | null;
  dumpWorkerPath: string | null;
  dumpRunnerPath: string | null;
  databaseSnapshotId: string | null;
  snapshotEngine: string | null;
  snapshotRevision?: number;
  checkpoint?: {
    id: string;
    sourceTaskId: string | null;
    sourceTaskTitle: string;
    createdAt: Date | string;
    engine: string;
    engineVersion: string | null;
  };
}

export function databaseRestoreForm(d: RestoreDetect): FormSchema | null {
  if (d.dbUploadId || !d.databaseSnapshotId || !d.checkpoint) return null;
  const c = d.checkpoint;
  const checkpointName = `${new Date(c.createdAt).toISOString()} · ${c.engine}${c.engineVersion ? ` ${c.engineVersion}` : ''}`;
  return {
    title: 'Restore project database',
    description:
      'Choose whether to restore the saved checkpoint below. Restoring replaces this task’s current DDEV database.',
    autoSubmit: false,
    fields: [
      {
        id: 'checkpoint',
        type: 'note',
        label: 'Database checkpoint',
        body: `**Database checkpoint:** \`${checkpointName}\``,
      },
      {
        id: 'sourceTask',
        type: 'note',
        label: 'Checkpoint saved by',
        body: `**Saved by task:**\n\n${c.sourceTaskTitle}${c.sourceTaskId ? `\n\n[Open source task](/tasks/${c.sourceTaskId})` : ''}`,
      },
      {
        id: 'action',
        type: 'select',
        label: 'Database checkpoint',
        required: true,
        default: `restore:${c.id}`,
        options: [
          { value: 'skip', label: 'Continue without restoring a checkpoint' },
          {
            value: `restore:${c.id}`,
            label: `Restore this saved database checkpoint (${checkpointName})`,
          },
        ],
      },
    ],
    submitLabel: 'Continue',
  };
}
export const restoreDatabaseStep: StepDefinition<RestoreDetect, { imported: boolean }> = {
  needsRuntime: 'ddev',
  metadata: {
    id: restoreDatabaseStepId,
    workflowType: 'workflow',
    index: 1.65,
    title: 'Restore project database',
    description: 'Restore the selected saved database or uploaded dump after DDEV startup.',
    requiresCli: false,
    alwaysWaitForUser: true,
  },
  async shouldRun(ctx) {
    const task = await ctx.db.query.tasks.findFirst({ where: eq(schema.tasks.id, ctx.taskId) });
    if (!task) return false;
    const state = await ctx.db.query.taskDatabaseStates.findFirst({
      where: eq(schema.taskDatabaseStates.taskId, ctx.taskId),
    });
    const pendingSource = Boolean(state?.sourceSnapshotId && !state.importedAt);
    // Share startup eligibility: an upload alone must not start DDEV in a
    // non-DDEV workflow. An explicitly selected saved database must not be ignored.
    if (!(await ddevEnvStep.shouldRun!(ctx))) {
      if (pendingSource)
        throw new Error(
          'The selected saved database requires a DDEV workspace. Choose DDEV in the declared dependencies before continuing.',
        );
      return false;
    }
    if (task.dbUploadId) {
      const upload = await readUpload(ctx, task.dbUploadId, state?.importedAt ?? null);
      if (
        (upload?.status === 'cancelled' ||
          upload?.status === 'reaping' ||
          upload?.status === 'reap_failed') &&
        !state?.importedAt
      )
        throw new Error(
          'The uploaded database dump was removed after the task ended. Upload it again and start a new task with it.',
        );
      // Only an owned step can append a warning. Admission can ask this twice.
      if (upload?.status === 'consumed') return (await consumedUploadWarning(ctx)) !== null;
      return upload?.status === 'complete';
    }
    if (pendingSource) return true;
    if (state?.importedAt || !task.repositoryId) return false;
    const head = await ctx.db.query.repositoryDatabaseStates.findFirst({
      where: eq(schema.repositoryDatabaseStates.repositoryId, task.repositoryId),
    });
    if (!head?.snapshotId) return false;
    const snapshot = await ctx.db.query.databaseSnapshots.findFirst({
      where: eq(schema.databaseSnapshots.id, head.snapshotId),
    });
    return (
      snapshot?.status === 'ready' &&
      snapshot.repositoryId === task.repositoryId &&
      snapshot.userId === task.userId
    );
  },
  async detect(ctx) {
    const ws = await resolveDdevWorkspace(ctx.db, ctx.taskId, ctx.repoPath);
    const repoSubpath = ws?.repoSubpath ?? null;
    const task = await ctx.db.query.tasks.findFirst({
      where: eq(schema.tasks.id, ctx.taskId),
      columns: { id: true, dbUploadId: true, repositoryId: true, userId: true },
    });

    let dbUploadId: string | null = null;
    let dumpWorkerPath: string | null = null;
    let dumpRunnerPath: string | null = null;
    let databaseSnapshotId: string | null = null;
    let snapshotEngine: string | null = null;
    if (task?.dbUploadId) {
      const dump = await readUpload(ctx, task.dbUploadId);
      if (dump?.status === 'consumed') dbUploadId = dump.id;
      if (dump?.dumpPath && dump.status === 'complete') {
        dbUploadId = dump.id;
        dumpWorkerPath = dump.dumpPath;
        // The dump lives in the haive_repos volume (_uploads/...); inside the
        // runner that volume is mounted at /repos, so translate the worker path.
        const upload = splitUploadPath(REPO_STORAGE_ROOT, dump.dumpPath);
        if (upload) dumpRunnerPath = `/repos/${upload.rel}`;
      }
    }

    let checkpoint: RestoreDetect['checkpoint'];
    let snapshotRevision: number | undefined;
    if (task?.repositoryId) {
      await initializeTaskDatabaseState(ctx.db, task);
      if (!task.dbUploadId) {
        const epoch = (await ctx.db.query.tasks.findFirst({
          where: eq(schema.tasks.id, ctx.taskId),
        }))!.orchestrationEpoch;
        const offered = await offerDatabaseRestore(ctx, epoch);
        if (offered) {
          checkpoint = offered.snapshot;
          snapshotRevision = offered.revision;
          databaseSnapshotId = offered.snapshot.id;
          snapshotEngine = offered.snapshot.engine;
          dumpWorkerPath = `${REPO_STORAGE_ROOT}/${databaseSnapshotRel(offered.snapshot)}`;
          // The runner has already started; its mounts cannot change. Import streams
          // this held file through stdin into that running runner.
          dumpRunnerPath = null;
        }
      }
    }

    return {
      repoSubpath,
      workspace: ws?.workspace ?? null,
      dbUploadId,
      dumpWorkerPath,
      dumpRunnerPath,
      databaseSnapshotId,
      snapshotEngine,
      checkpoint,
      snapshotRevision,
    };
  },
  form: (_ctx, d) => databaseRestoreForm(d),
  async apply(ctx, args) {
    const d = args.detected;
    const importEpoch =
      d.databaseSnapshotId || d.dbUploadId
        ? (await ctx.db.query.tasks.findFirst({ where: eq(schema.tasks.id, ctx.taskId) }))
            ?.orchestrationEpoch
        : undefined;
    if (d.databaseSnapshotId && !d.dbUploadId) {
      const state = await ctx.db.query.taskDatabaseStates.findFirst({
        where: eq(schema.taskDatabaseStates.taskId, ctx.taskId),
      });
      if (state?.importedAt) return { imported: false };
      if (importEpoch === undefined) throw new Error('The task is unavailable');
      if (args.formValues.action === 'skip') {
        await withSnapshotStep(ctx, importEpoch, async (tx) => {
          await tx
            .update(schema.taskDatabaseStates)
            .set({ sourceSnapshotId: null })
            .where(eq(schema.taskDatabaseStates.taskId, ctx.taskId));
        });
        await sweepDatabaseSnapshots(ctx.db);
        return { imported: false };
      }
      if (
        args.formValues.action !== `restore:${d.databaseSnapshotId}` ||
        state?.sourceSnapshotId !== d.databaseSnapshotId
      ) {
        throw new ReopenStepFormError('Choose whether to restore the offered database checkpoint', {
          notice: true,
        });
      }
    }
    if (!d.repoSubpath) throw new Error('No DDEV workspace is available for the selected database');
    const upload = d.dbUploadId ? await readUpload(ctx, d.dbUploadId) : null;
    if (upload?.status === 'consumed') {
      const warning = await consumedUploadWarning(ctx);
      if (warning) await appendStepWarning(ctx.db, ctx.taskStepId, warning);
      return { imported: false };
    }
    const handle = await ensureDdevWithProgress(ctx, d.repoSubpath, {
      handlesPendingRestore: true,
    });
    let imported = false;
    const dumpRunnerPath = d.dumpRunnerPath;
    const pendingUpload = upload?.status === 'complete';
    const savedState = d.databaseSnapshotId
      ? await ctx.db.query.taskDatabaseStates.findFirst({
          where: eq(schema.taskDatabaseStates.taskId, ctx.taskId),
        })
      : null;
    if ((dumpRunnerPath && pendingUpload) || (d.databaseSnapshotId && !savedState?.importedAt)) {
      let snapshotForImport: typeof schema.databaseSnapshots.$inferSelect | null = null;
      if (d.databaseSnapshotId) {
        const snapshot = await ctx.db.query.databaseSnapshots.findFirst({
          where: eq(schema.databaseSnapshots.id, d.databaseSnapshotId),
        });
        if (
          !snapshot ||
          snapshot.status !== 'ready' ||
          savedState?.sourceSnapshotId !== snapshot.id
        )
          throw new Error('The selected saved database is unavailable');
        await ctx.emitProgress('Verifying the saved database…');
        await verifyDatabaseSnapshotFile(snapshot, ctx.signal);
        snapshotForImport = snapshot;
      }
      // A pg_dump archive can't go through `ddev import-db` alone; it is restored
      // with pg_restore inside the db container first. Classified by magic bytes,
      // not by the filename, which carries no reliable extension (`.backup`,
      // `.dump`, `.pgsql`, …).
      // The dump sits in `_uploads/<userId>/`, which is NOT an anchor: that directory is in the
      // `haive_repos` volume the runner mounts from (its own dump file, read-only, since
      // `resolveDumpMounts`). The storage root anchors it and both segments below are walked; a row
      // whose path is not that shape answers null and the sniff is skipped, exactly as an
      // unreadable dump already was.
      const dump = d.dumpWorkerPath ? splitUploadPath(REPO_STORAGE_ROOT, d.dumpWorkerPath) : null;
      const format: DumpImportFormat = dump
        ? await sniffDumpFormat(dump.anchor, dump.rel)
        : { pgRestore: false, gzipped: false };
      // Read once: the engine decides both whether a pg archive can be restored at
      // all and which client the post-import table count speaks.
      const cfgText = d.workspace
        ? await (async () => {
            const { anchor, rel } = ddevConfigRef(d.workspace!);
            return readTextNoFollow(anchor, rel);
          })()
        : null;
      let dbType = cfgText === null ? null : parseDdevConfig(cfgText).dbType;
      if (d.snapshotEngine) {
        const effective = await ddevExec(handle, 'utility configyaml --full-yaml', {
          timeoutMs: 30_000,
        });
        if (effective.exitCode !== 0 || ddevConfigOmitsDatabase(effective.output) !== false)
          throw new Error('The saved database requires a configured DDEV database container');
        dbType = parseDdevConfig(
          effective.output.slice(
            effective.output.indexOf('# Complete processed project configuration:'),
          ),
        ).dbType;
        if (d.snapshotEngine !== (dbType ?? 'mariadb'))
          throw new Error(
            `The saved database uses ${d.snapshotEngine}, but this DDEV project uses ${dbType ?? 'mariadb'}. Select a compatible database or start without a saved database.`,
          );
      }
      if (format.pgRestore) {
        // pg_restore only exists in a postgres db container. An absent `database:`
        // block means DDEV's mariadb default, so a null dbType is still "not
        // postgres"; only an unreadable config leaves the engine unknown, and then
        // the restore itself reports the mismatch.
        if (cfgText !== null && dbType !== 'postgres') {
          throw new Error(
            'The uploaded dump is a PostgreSQL archive (pg_dump -Fc/-Ft), but this ' +
              "project's DDEV database is not postgres. Upload a plain .sql dump, or switch the " +
              'project to a postgres database.',
          );
        }
        await ctx.emitProgress(
          format.gzipped
            ? 'Dump is a gzipped PostgreSQL archive — inflating it and restoring it with pg_restore'
            : 'Dump is a PostgreSQL archive — restoring it with pg_restore',
        );
      }
      const pending = await pendingDatabaseRestore(ctx.db, ctx.taskId);
      if (isRenameBackup(ctx.taskId, pending?.snapshot ?? null))
        throw new Error(
          'Resolve the pre-rename database restore before importing a different dump.',
        );
      const imp = await withDdevProgress(ctx, 'Importing database dump…', (onLine) =>
        d.databaseSnapshotId
          ? importDdevDatabaseSnapshot(handle, snapshotForImport!, ctx.signal, onLine)
          : ddevImportDb(handle, dumpRunnerPath!, { format, timeoutMs: 1_800_000, onLine }),
      );
      if (imp.exitCode !== 0) {
        throw new ToolOutputError(`ddev import-db failed: ${imp.output.slice(-1500)}`);
      }
      // Exit 0 is not proof a database arrived — see ddevCountTables. Only a
      // CONFIDENT zero blocks; null means the probe could not be read, which is not
      // evidence the database is empty and must not fail a project that is fine.
      const tables = await ddevCountTables(handle, dbType, { scope: 'primary' });
      if (tables === 0) {
        throw new ToolOutputError(
          'The database dump imported without error but the database is EMPTY (0 tables). ' +
            'The dump is most likely for a different engine than this project, or truncated. ' +
            `This project's DDEV database is ${dbType ?? 'mysql/mariadb (DDEV default)'} — ` +
            'upload a dump taken from that engine and retry. Import output: ' +
            imp.output.slice(-800),
        );
      }
      if (tables === null) {
        ctx.logger.warn(
          { taskId: ctx.taskId, dbType },
          'post-import table count could not be read — import left unverified',
        );
      }
      imported = true;
      // A database still owed a restore holds the chosen dump now.
      const importEventId = await settleDatabaseRestore(
        ctx.db,
        ctx.taskId,
        { eventId: pending?.eventId ?? null },
        'report',
        d.dbUploadId,
      );
      // Durability snapshot of the freshly-imported DB. It lives on the repo
      // volume (.ddev/db_snapshots), so it survives the worker-boot reaper /
      // daemon / host restart that destroys the runner's nested DB —
      // ensureDdevStarted restores it on a cold boot. Non-fatal: the import
      // already succeeded, and a prior attempt's snapshot may already exist.
      const snap = await withDdevProgress(ctx, 'Snapshotting the imported database…', (onLine) =>
        ddevSnapshot(handle, ddevImportSnapshotName(ctx.taskId), { onLine, signal: ctx.signal }),
      )
        .catch(rethrowDdevStepError)
        .catch((error: unknown) => {
          if (error instanceof TaskCancelledError || error instanceof StepSupersededError)
            throw error;
          ctx.logger.warn(
            { taskId: ctx.taskId, cause: safeErrorDetails(error) },
            'ddev import snapshot failed (continuing)',
          );
          return null;
        });
      const published = snap?.exitCode === 0 && !!snap.snapshotFile;
      const durable = published && tables !== null && tables > 0;
      if (snap && !published) {
        ctx.logger.warn(
          { taskId: ctx.taskId, exitCode: snap.exitCode },
          snap.exitCode === 0
            ? 'ddev import snapshot not verified (continuing)'
            : 'ddev import snapshot non-zero (continuing)',
        );
      }
      // Record consumption and this task's import together. A Retry must never see
      // its own upload as consumed by a sibling, even if cleanup fails.
      if (importEpoch === undefined) throw new Error('The task is unavailable');
      const uploadState = await withSnapshotStep(ctx, importEpoch, async (tx) => {
        let available = false;
        let reserved = false;
        if (d.dbUploadId) {
          // A sibling may have imported while DDEV ran. Serialise publication
          // of importedAt with consumption across tasks, even across repositories.
          const [current] = await tx
            .select({ status: schema.dbUploads.status })
            .from(schema.dbUploads)
            .where(eq(schema.dbUploads.id, d.dbUploadId))
            .for('update');
          available = current?.status === 'complete';
          if (available && durable) {
            reserved = (await uploadSiblings(ctx, d.dbUploadId, true, tx)).length > 0;
            if (reserved)
              await tx.insert(schema.taskEvents).values({
                taskId: ctx.taskId,
                taskStepId: ctx.taskStepId,
                eventType: uploadSnapshotEvent,
                payload: {
                  uploadId: d.dbUploadId,
                  importEventId,
                  workspace: d.repoSubpath,
                  snapshotFile: snap.snapshotFile,
                },
              });
          }
        }
        await tx
          .update(schema.taskDatabaseStates)
          .set({
            importedAt: new Date(),
            ...(d.snapshotRevision !== undefined ? { baseRevision: d.snapshotRevision } : {}),
          })
          .where(eq(schema.taskDatabaseStates.taskId, ctx.taskId));
        // Leave the dump available to each importer until its own publication succeeds.
        if (!d.dbUploadId || !available || reserved) return 'unavailable';
        if (!durable) return 'kept';
        const [claimed] = await tx
          .update(schema.dbUploads)
          .set({ status: 'consumed', updatedAt: new Date() })
          .where(
            and(eq(schema.dbUploads.id, d.dbUploadId), eq(schema.dbUploads.status, 'complete')),
          )
          .returning({ id: schema.dbUploads.id });
        return claimed ? 'consumed' : 'unavailable';
      });
      if (!durable) {
        const reason =
          tables === null
            ? 'The post-import table count could not be read, so the import is unverified.'
            : 'The import succeeded.';
        const snapshotWarning = snap?.restoreOwed
          ? ' A database restore is still owed. The existing recovery snapshot was kept.'
          : !published
            ? ' The recovery snapshot could not be verified.'
            : '';
        const retry =
          uploadState === 'kept'
            ? ' The uploaded dump was kept. Retry this step to import it again and save the recovery point.'
            : '';
        await appendStepWarning(ctx.db, ctx.taskStepId, reason + snapshotWarning + retry).catch(
          (error: unknown) => {
            if (error instanceof StepSupersededError) throw error;
            ctx.logger.warn(
              { taskId: ctx.taskId, cause: safeErrorDetails(error) },
              'Could not record the import snapshot warning',
            );
          },
        );
      }
      if (uploadState === 'consumed' && dump)
        await removeNoFollow(dump.anchor, dump.rel).catch((err: unknown) => {
          ctx.logger.warn(
            { cause: safeErrorDetails(err), taskId: ctx.taskId, dbUploadId: d.dbUploadId },
            'imported database dump was not removed',
          );
        });
    }

    return { imported };
  },
};
