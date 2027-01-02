import {
  assertCheckoutMutationOwner,
  CheckoutUnavailableError,
} from '@haive/shared/checkout-access';
import type { RootClaimHandle, DbTx } from '@haive/database';
import { DerivedRunPlanError, pinnedTaskStepIds } from '@haive/shared/modularity';
import { MERGE_LANDED_EVENT, readLandedMerge } from '@haive/shared/merge-left-open';
import { checkoutWorktreeRefusal } from '@haive/shared/repo-rebuild';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Hono, type MiddlewareHandler } from 'hono';
import {
  eq,
  and,
  asc,
  desc,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import {
  schema,
  isRootClaimLive,
  lockRepositoryTasksKey,
  readLiveRootClaim,
  rootClaimRefusal,
  type RootClaimKind,
} from '@haive/database';
import {
  errno,
  isPathContainmentError,
  decodeUtf8Strict,
  isNotUtf8Error,
  NotUtf8Error,
  RESOURCE_LIMITS,
  lstatNoFollow,
  ParkedFileError,
  openFileNoFollow,
  readFileNoFollow,
  readdirNoFollow,
  relUnder,
  removeFileIfNoFollow,
  removeNoFollow,
  renameNoFollow,
  writeFileNoFollow,
  type ReadResult,
} from '@haive/shared/fs-safe';
import {
  acquireAdmittedRootClaim,
  withAdmittedCheckoutMutation,
} from '../lib/admitted-checkout-mutation.js';
import { containmentHttpError } from '../lib/fs-http.js';
import { writeBodyToHeld } from '../lib/held-write.js';
import { withUploadChunkLock } from '../lib/upload-chunk-lock.js';
import {
  cancelUploadSession,
  isSessionOver,
  isWholeFile,
  withCompleteClaim,
} from '../lib/upload-complete-claim.js';
import { ROOT_WRITING_STEP_IDS } from '../lib/task-type-definition.js';
import {
  ensureUploadsDir,
  uploadFileRel,
  uploadFileRelOrThrow,
  uploadFinalRel,
  uploadsRel,
  uploadsStorageRoot,
} from '../lib/uploads.js';
import { MAX_FILE_CONTENT_BYTES } from './tasks/_helpers.js';
import {
  CHECKOUT_HOLDING_TASK_STATUSES,
  createRepoRequestSchema,
  initRepoUploadRequestSchema,
  linkRepoRemoteRequestSchema,
  REPO_JOB_NAMES,
  REPOSITORY_ERROR_CODES,
  type RepositoryErrorCode,
  updateRepoExclusionsRequestSchema,
  CLI_PROVIDER_LIST,
  HAIVE_DATA_DIR,
  HAIVE_REGION_MARKERS,
  LEGACY_RTK_MD_PATHS,
  LEGACY_RTK_MD_SHA256,
  normalizeContent,
  RTK_SETTINGS_PATHS,
  sha256Hex,
  SKILL_WRITES_EVENT,
  unmanagedAgentsDir,
  type ArchiveFormat,
} from '@haive/shared';
import {
  PORTABLE_SETTING_NAMES,
  TOOLING_UNIT_NAME,
  PROJECT_STATE_DIR,
  PROJECT_STATE_FORMAT,
  PROJECT_STATE_LIMITS,
  parseProjectState,
  type ProjectStateLimits,
  bundleFileName,
  claimFileName,
  isCanonicalRepoPath,
  isRecordName,
  namesGitData,
  parsePlanConflictUnit,
  portableBundleSource,
  readRenderContextColumn,
  settingFileName,
} from '@haive/shared/project-state';
import { buildScopeTree } from '@haive/shared/scope-tree';
import {
  credentialFitsGitRemote,
  hasAmbiguousGitUserinfo,
  parseScpLikeGitUrl,
  redactEditableGitUrl,
  redactGitUrl,
} from '@haive/shared/schemas';
import {
  KB_DIR,
  LEARNINGS_DIR,
  stripManagedKnowledgeGlobs,
  trimGlobSlashes,
  tagManagedKnowledgeNodes,
} from '@haive/shared/knowledge-paths';
import { mergeResetRemovals } from '@haive/shared/onboarding-reset-removals';
import { markProjectStateDirty } from '@haive/shared/project-state-outbox';
import { logger, type RepoRagCleanupPayload, type RepoResourceCleanupPayload } from '@haive/shared';
import { getDb, withFreshDatabase } from '../db.js';
import { collectResetRemovals } from '../lib/onboarding-reset-removals.js';
import { relinkGit, gitFailureText, verifyRelinkCheckout } from '../lib/relink-git.js';
import {
  markRemoteIntent,
  clearRemoteIntent,
  reconcileRemote,
  isRemoteConnectionError,
  beginRelinkWriter,
  lockRemoteRelink,
} from '../lib/remote-reconcile.js';
import { insertAuditEvent, logAuditEvent, type AuditEvent } from '../lib/audit.js';
import { summarizeScopeChange } from '@haive/shared/audit';
import { getRepoQueue, type RepoJobPayload } from '../queues.js';
import {
  boundedAdd,
  QueueAddTimeoutError,
  QueueOutcomeUnknownError,
} from '../lib/queue-bounded.js';
import { requireAuth } from '../middleware/auth.js';
import { enqueueCheckoutSync, observeCheckoutBranchForReset } from '../lib/plan-mirror.js';
import {
  admitNewWork,
  assertNewWorkAllowed,
  requireNewWorkAllowed,
} from '../middleware/maintenance.js';
import { HttpError, type AppEnv } from '../context.js';
import type { Context } from 'hono';
import {
  cancelOpenTasksForRepo,
  collectInternalRagProjectNamesForRepo,
  enqueueCancelJob,
  enqueueRepoRagCleanupJob,
  enqueueRepoResourceCleanupJob,
} from '../lib/cancel-task.js';
import { boundedLockWait } from '../lib/repository-busy.js';
import { validateLocalPath, pathExists, isGitRepository } from '../lib/filesystem.js';
import {
  checkRepositoryOnboardingMarkers,
  LIVE_TASK_STATUSES,
  loadOnboardingTaskFacts,
  NO_ONBOARDING_TASKS,
  resolveOnboardingVerdict,
  loadNewestLiveArtifactAt,
  loadNewestLiveImportAt,
  importedSinceReset,
  hasArtifactsSinceReset,
} from '../lib/onboarding-state.js';
import { createRepoArchiveStream } from '../lib/repo-archive.js';
import { inventoryDirsFromCatalog } from '@haive/shared/stats-server';

function maxUploadBytes(): number {
  const raw = process.env.MAX_UPLOAD_BYTES;
  if (!raw) return 2 * 1024 * 1024 * 1024; // 2 GiB default
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 2 * 1024 * 1024 * 1024;
  return parsed;
}

function detectArchiveFormat(filename: string): ArchiveFormat | null {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.zip')) return 'zip';
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tar.gz';
  if (lower.endsWith('.tar')) return 'tar';
  return null;
}

function deriveRepoName(opts: {
  name?: string;
  remoteUrl?: string;
  localPath?: string;
  filename?: string;
}): string {
  if (opts.name?.trim()) return opts.name.trim();
  if (opts.remoteUrl && !hasAmbiguousGitUserinfo(opts.remoteUrl)) {
    // An scp-style address (`git@github.com:owner/repo.git`) is not a URL and
    // makes `new URL` throw, so it is parsed on its own terms first. Without
    // this the whole branch falls through and the repository is named from
    // nothing.
    const scp = parseScpLikeGitUrl(opts.remoteUrl);
    const last = scp
      ? scp.path.split('/').filter(Boolean).pop()
      : (() => {
          try {
            return new URL(opts.remoteUrl!).pathname.split('/').filter(Boolean).pop();
          } catch {
            return undefined;
          }
        })();
    if (last) return last.replace(/\.git$/, '');
  }
  if (opts.localPath) {
    const base = path.basename(opts.localPath);
    if (base) return base;
  }
  if (opts.filename) {
    return opts.filename.replace(/\.(zip|tar|tar\.gz|tgz)$/i, '') || 'unnamed-repo';
  }
  return 'unnamed-repo';
}

// Top-level entries (first path segment, deduped + sorted) of a repo's file
// tree. Precomputed here for the list endpoint so its response carries only
// these — not the full, unbounded fileTree — and the web doesn't rescan the
// whole tree on every poll. Mirrors the exclusions validator's segmenting.
function deriveTopLevelPaths(fileTree: string[] | null): string[] {
  if (!fileTree) return [];
  const set = new Set<string>();
  for (const file of fileTree) {
    const head = file.split('/')[0];
    if (head) set.add(head);
  }
  return Array.from(set).sort();
}

/** A repeat of a create makes a second repository, so the default "safe to retry" would mislead. */
const REPO_OUTCOME_UNKNOWN_MESSAGE =
  "The repository's job may still start. Reload the repositories list before trying again: adding it again creates a second repository.";

/** Enqueue a repository job, and mark the row `error` if the ENQUEUE itself fails.
 *
 *  The row is committed at `cloning` or with refreshPending before these calls run, so a throwing `queue.add` —
 *  Redis down or failing over — otherwise leaves a repository whose job never existed, with
 *  nothing to move it off `cloning`. The worker's boot reconciler cannot cover that case in
 *  bounded time: it deliberately ignores rows younger than its cutoff, because a young row is
 *  indistinguishable from one whose enqueue is still in flight. So it is closed here, where the
 *  failure actually happens. All enqueue failures compare the admission
 *  job id too, since a lost acknowledgement can outlive that job and a newer admission.
 *
 *  A deadline on the add leaves its outcome unknown: the job can still land, so the row stays as
 *  admitted for that job, or for the stranded-preparation sweep, and the request answers 503.
 *
 *  Rethrows, because the caller's request really did fail and must say so. The status write is
 *  best-effort: if the database is unreachable too there is nothing to be done, and masking the
 *  original error with a second one helps nobody. */
export async function addRepoJobOrMarkError(
  db: ReturnType<typeof getDb>,
  repositoryId: string,
  add: () => Promise<unknown>,
  errorCode: RepositoryErrorCode | null,
  refreshJobId: string,
): Promise<void> {
  try {
    await boundedAdd(add);
  } catch (err) {
    if (err instanceof QueueAddTimeoutError) {
      logger.warn({ err, repositoryId }, 'repository job enqueue outcome unknown');
      throw new QueueOutcomeUnknownError(REPO_OUTCOME_UNKNOWN_MESSAGE);
    }
    await db
      .update(schema.repositories)
      .set({
        status: 'error',
        refreshPending: false,
        refreshJobId: null,
        errorCode,
        statusMessage:
          'Could not queue the job that prepares this repository. Retry if available; otherwise delete the repository and add it again.',
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.repositories.id, repositoryId),
          eq(schema.repositories.refreshJobId, refreshJobId),
          eq(schema.repositories.refreshPending, true),
        ),
      )
      .catch(() => undefined);
    throw err;
  }
}

const NO_REFRESH_SOURCE =
  'This repository has no remote. Delete this repository and create it again from a repository URL or local folder.';

const UPLOAD_UNAVAILABLE =
  'The uploaded archive is no longer available. Delete this repository and upload it again.';

// This is recorded availability only. The worker opens the archive safely at extraction time;
// the API must never probe a stored upload path to guess whether it is still on disk.
function retryableUpload(
  row: Pick<typeof schema.repoUploads.$inferSelect, 'status' | 'archivePath' | 'archiveFormat'>,
  userId: string,
): boolean {
  return (
    row.status === 'complete' &&
    uploadFileRel(userId, row.archivePath) !== null &&
    (row.archiveFormat === 'zip' || row.archiveFormat === 'tar' || row.archiveFormat === 'tar.gz')
  );
}

export const repoRoutes = new Hono<AppEnv>();

repoRoutes.use('*', requireAuth);

// GETs stay read-only: page mounts send this hint through the app's origin-checked POST path.
repoRoutes.post('/:id/sync-checkout', async (c) => {
  const repositoryId = c.req.param('id');
  const userId = c.get('userId');
  const repo = await getDb().query.repositories.findFirst({
    where: and(eq(schema.repositories.id, repositoryId), eq(schema.repositories.userId, userId)),
    columns: { id: true },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');
  await enqueueCheckoutSync(repositoryId, userId);
  return c.json({ accepted: true }, 202);
});

repoRoutes.get('/', async (c) => {
  const userId = c.get('userId');
  const db = getDb();
  const rows = await db.query.repositories.findMany({
    where: eq(schema.repositories.userId, userId),
    orderBy: [desc(schema.repositories.createdAt)],
    // Large, and this list is polled every 5s. The tooling mirror holds the RAG connection string
    // (a password), the Ollama URL and the MCP servers' env values; no client reads either mirror.
    columns: {
      renderContext: false,
      agentRulesOverride: false,
      onboardingTooling: false,
      onboardingEnvironment: false,
      onboardingResetRemovals: false,
      // An internal repair token; nothing a client sends or reads.
      remoteRelinkIntent: false,
      projectToolingConsent: false,
    },
  });

  const erroredUploads = rows.filter(
    (repo) => repo.status === 'error' && repo.source === 'upload' && !repo.remoteUrl,
  );
  const uploads =
    erroredUploads.length === 0
      ? []
      : await db.query.repoUploads.findMany({
          where: and(
            eq(schema.repoUploads.userId, userId),
            inArray(
              schema.repoUploads.id,
              erroredUploads.map((repo) => repo.id),
            ),
          ),
          columns: { id: true, status: true, archivePath: true, archiveFormat: true },
        });
  const retrySources = new Set(
    uploads.filter((row) => retryableUpload(row, userId)).map((row) => row.id),
  );

  // Per-repo task counts for the list badges. "Open" = non-terminal, matching
  // cancelOpenTasksForRepo. "Active" = open tasks not blocked on the user
  // (everything except waiting_user). Grouped once by (repo, status) and
  // folded in JS so the list stays a single round-trip plus this aggregate.
  const taskCounts = await db
    .select({
      repositoryId: schema.tasks.repositoryId,
      status: schema.tasks.status,
      n: sql<number>`count(*)::int`,
    })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.userId, userId),
        notInArray(schema.tasks.status, ['completed', 'failed', 'cancelled']),
        // Plan chats are excluded from the task listing, so counting them here
        // would badge a repository with work the list then refuses to show.
        ne(schema.tasks.type, 'plan_chat'),
      ),
    )
    .groupBy(schema.tasks.repositoryId, schema.tasks.status);

  // Onboarding-run facts for every row in one query: the markers on disk cannot tell a
  // finished run from a cancelled or a still-running one (see resolveOnboardingVerdict).
  const onboardingFacts = await loadOnboardingTaskFacts(
    db,
    userId,
    rows.map((r) => r.id),
    rows.filter((r) => r.source === 'blank').map((r) => r.id),
  );
  // Which repositories still hold live artifact rows, so a reset repo whose re-run failed at a
  // late step offers the manual button here too. Without it the list and the detail page would
  // disagree about whether the button exists.
  const newestArtifactAt = await loadNewestLiveArtifactAt(
    db,
    userId,
    rows.map((r) => r.id),
  );
  const newestImportAt = await loadNewestLiveImportAt(
    db,
    userId,
    rows.map((r) => r.id),
  );

  const countsByRepo = new Map<string, { open: number; active: number }>();
  for (const row of taskCounts) {
    if (!row.repositoryId) continue;
    const entry = countsByRepo.get(row.repositoryId) ?? { open: 0, active: 0 };
    entry.open += row.n;
    if (row.status !== 'waiting_user') entry.active += row.n;
    countsByRepo.set(row.repositoryId, entry);
  }

  const markersByRepo = await checkRepositoryOnboardingMarkers(
    db,
    userId,
    rows.flatMap((repo) => {
      const root = repo.storagePath ?? repo.localPath;
      return repo.status === 'ready' && root ? [{ id: repo.id, root }] : [];
    }),
    { verdictOnly: true },
  );

  const repositories = await Promise.all(
    rows.map(async (repo) => {
      const counts = countsByRepo.get(repo.id) ?? { open: 0, active: 0 };
      // Strip the full fileTree (large, and this list is polled every 5s) and ship
      // only the top-level paths the list UI actually renders.
      const { fileTree, ...rest } = repo;
      // Onboarded flag drives the "not onboarded yet" badge + Onboard CTA on the
      // repos page. Only meaningful for ready repos (cloning/error have no tree);
      // the check is a few parallel stats per repo.
      const root = repo.storagePath ?? repo.localPath;
      const markers = markersByRepo.get(repo.id) ?? null;
      const verdict = markers
        ? resolveOnboardingVerdict({
            source: repo.source,
            missing: markers.missing,
            onboardedAt: repo.onboardedAt,
            onboardingResetAt: repo.onboardingResetAt,
            hasArtifactsSinceReset: hasArtifactsSinceReset(
              newestArtifactAt.get(repo.id),
              repo.onboardingResetAt,
            ),
            importedSinceReset: importedSinceReset(
              newestImportAt.get(repo.id),
              repo.onboardingResetAt,
            ),
            facts: onboardingFacts.get(repo.id) ?? NO_ONBOARDING_TASKS,
          })
        : null;
      const onboarded = verdict?.onboarded ?? false;
      // An empty project: scaffolded, but with nothing to build a knowledge base
      // from. Offering to onboard it would offer an action that cannot
      // accomplish anything, and forcing the first task to be an onboarding run
      // (which is what `onboarded: false` does) blocks the user outright.
      const nothingToOnboard =
        markers !== null && !onboarded && root ? !(await hasOnboardableSource(root)) : false;
      // Capability describes a durable source, not transient root/task/queue fences: the
      // Retry action remains available while those clear, with the route explaining a refusal.
      const retryUnavailableReason =
        repo.status !== 'error' || repo.remoteUrl || repo.source === 'local_path'
          ? null
          : repo.source === 'upload'
            ? retrySources.has(repo.id)
              ? null
              : UPLOAD_UNAVAILABLE
            : NO_REFRESH_SOURCE;
      return {
        ...rest,
        remoteUrl: repo.remoteUrl ? redactEditableGitUrl(repo.remoteUrl) : null,
        canRetry: repo.status === 'error' && retryUnavailableReason === null,
        retryUnavailableReason,
        topLevelPaths: deriveTopLevelPaths(fileTree),
        openTaskCount: counts.open,
        activeTaskCount: counts.active,
        onboarded,
        nothingToOnboard,
        // Set while an onboarding run is in flight, so the card can link to it instead of
        // offering to start a second one.
        onboardingTaskId: verdict?.inProgressTaskId ?? null,
      };
    }),
  );

  return c.json({ repositories });
});

repoRoutes.get('/:id/database-snapshot', async (c) => {
  const db = getDb();
  const repositoryId = c.req.param('id');
  const repo = await db.query.repositories.findFirst({
    where: and(
      eq(schema.repositories.id, repositoryId),
      eq(schema.repositories.userId, c.get('userId')),
    ),
    columns: { id: true },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');
  const head = await db.query.repositoryDatabaseStates.findFirst({
    where: eq(schema.repositoryDatabaseStates.repositoryId, repositoryId),
  });
  const snapshot = head?.snapshotId
    ? await db.query.databaseSnapshots.findFirst({
        where: and(
          eq(schema.databaseSnapshots.id, head.snapshotId),
          eq(schema.databaseSnapshots.status, 'ready'),
        ),
      })
    : null;
  return c.json({
    snapshot: snapshot
      ? {
          id: snapshot.id,
          sourceTaskId: snapshot.sourceTaskId,
          sourceTaskTitle: snapshot.sourceTaskTitle,
          createdAt: snapshot.createdAt,
          engine: snapshot.engine,
          engineVersion: snapshot.engineVersion,
          codeCommit: snapshot.codeCommit,
          sizeBytes: snapshot.sizeBytes,
        }
      : null,
  });
});

repoRoutes.post('/', requireNewWorkAllowed, async (c) => {
  const userId = c.get('userId');
  const body = createRepoRequestSchema.parse(await c.req.json());
  const db = getDb();

  if (body.credentialsId) {
    const cred = await db.query.repoCredentials.findFirst({
      where: and(
        eq(schema.repoCredentials.id, body.credentialsId),
        eq(schema.repoCredentials.userId, userId),
      ),
      columns: { id: true, host: true },
    });
    if (!cred) throw new HttpError(404, 'Credentials not found');
    if (!credentialFitsGitRemote(cred, body.remoteUrl))
      throw new HttpError(400, 'The Git credential does not fit the remote');
  }

  let localPath: string | null = null;
  if (body.source === 'local_path') {
    if (!body.localPath) throw new HttpError(400, 'localPath required');
    localPath = validateLocalPath(body.localPath);
    if (!(await pathExists(localPath))) throw new HttpError(404, 'Path does not exist');
    if (!(await isGitRepository(localPath))) {
      throw new HttpError(400, 'Path is not a git repository');
    }
  }

  const repoName = deriveRepoName({
    name: body.name,
    remoteUrl: body.remoteUrl,
    localPath: body.localPath,
  });

  const refreshJobId = randomUUID();
  const inserted = await db.transaction(async (tx) => {
    await admitNewWork(tx);
    return tx
      .insert(schema.repositories)
      .values({
        userId,
        name: repoName,
        source: body.source,
        localPath,
        remoteUrl: body.remoteUrl ?? null,
        branch: body.branch ?? 'main',
        status: 'cloning',
        refreshPending: true,
        refreshJobId,
        credentialsSecretId: body.credentialsId ?? null,
        writable: body.source === 'local_path' ? (body.writable ?? false) : false,
      })
      .returning();
  });

  const repo = inserted[0]!;
  const queue = getRepoQueue();
  const payload: RepoJobPayload = {
    repositoryId: repo.id,
    userId,
    source: body.source,
    ...(localPath ? { localPath } : {}),
    ...(body.remoteUrl ? { remoteUrl: body.remoteUrl } : {}),
    ...(body.branch ? { branch: body.branch } : {}),
    ...(body.credentialsId ? { credentialsId: body.credentialsId } : {}),
  };
  const jobName =
    body.source === 'blank'
      ? REPO_JOB_NAMES.INIT
      : body.source === 'local_path'
        ? body.writable
          ? REPO_JOB_NAMES.COPY
          : REPO_JOB_NAMES.SCAN
        : REPO_JOB_NAMES.CLONE;
  await addRepoJobOrMarkError(
    db,
    repo.id,
    () =>
      queue.add(jobName, payload, {
        jobId: refreshJobId,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 100,
      }),
    null,
    refreshJobId,
  );

  const {
    agentRulesOverride: _rules,
    onboardingTooling: _tooling,
    onboardingEnvironment: _environment,
    onboardingResetRemovals: _removals,
    projectToolingConsent: _consent,
    ...rest
  } = repo;
  return c.json(
    {
      repository: {
        ...rest,
        remoteUrl: rest.remoteUrl ? redactEditableGitUrl(rest.remoteUrl) : null,
      },
    },
    201,
  );
});

function sessionFromRow(row: typeof schema.repoUploads.$inferSelect) {
  return {
    id: row.id,
    filename: row.filename,
    archiveFormat: row.archiveFormat as ArchiveFormat,
    totalSize: Number(row.totalSize),
    bytesReceived: Number(row.bytesReceived),
    chunkSize: row.chunkSize,
    status: row.status as
      'uploading' | 'completing' | 'complete' | 'cancelled' | 'reaping' | 'reap_failed',
  };
}

async function loadUploadSession(userId: string, uploadId: string) {
  const db = getDb();
  const row = await db.query.repoUploads.findFirst({
    where: and(eq(schema.repoUploads.id, uploadId), eq(schema.repoUploads.userId, userId)),
  });
  if (!row) throw new HttpError(404, 'upload session not found');
  return row;
}

repoRoutes.post('/upload/init', async (c) => {
  const userId = c.get('userId');
  const db = getDb();
  const body = initRepoUploadRequestSchema.parse(await c.req.json());

  if (body.totalSize > maxUploadBytes()) {
    throw new HttpError(413, `archive exceeds ${maxUploadBytes()} bytes limit`);
  }
  const format = detectArchiveFormat(body.filename);
  if (!format) {
    throw new HttpError(400, 'unsupported archive format (allowed: .zip, .tar, .tar.gz, .tgz)');
  }

  const storageRoot = await ensureUploadsDir(userId);

  const sessionId = randomUUID();
  const ext = format === 'tar.gz' ? 'tar.gz' : format;
  const archiveRel = `${uploadsRel(userId)}/${sessionId}.${ext}.partial`;
  const archivePath = path.join(storageRoot, archiveRel);

  const inserted = await db
    .insert(schema.repoUploads)
    .values({
      id: sessionId,
      userId,
      name: body.name?.trim() || null,
      branch: body.branch?.trim() || 'main',
      filename: body.filename,
      archiveFormat: format,
      totalSize: body.totalSize,
      bytesReceived: 0,
      chunkSize: body.chunkSize,
      archivePath,
      status: 'uploading',
    })
    .returning();
  // `open(path, 'w')` truncated whatever stood at the name, a link included. The name embeds a
  // fresh session id, so exclusive creation is the same outcome for every legitimate call.
  const fh = await openFileNoFollow(storageRoot, archiveRel, 'create-exclusive', {
    fileMode: 0o644,
  });
  await fh.close();

  return c.json({ session: sessionFromRow(inserted[0]!) }, 201);
});

repoRoutes.get('/upload/:id', async (c) => {
  const userId = c.get('userId');
  const uploadId = c.req.param('id');
  const row = await loadUploadSession(userId, uploadId);
  return c.json({ session: sessionFromRow(row) });
});

repoRoutes.put('/upload/:id/chunk', async (c) => {
  const userId = c.get('userId');
  const uploadId = c.req.param('id');
  const db = getDb();

  const row = await loadUploadSession(userId, uploadId);
  if (row.status !== 'uploading') {
    throw new HttpError(409, `session is ${row.status}`);
  }

  const rangeHeader = c.req.header('content-range');
  if (!rangeHeader) {
    throw new HttpError(400, 'Content-Range header is required');
  }
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(rangeHeader);
  if (!match) {
    throw new HttpError(400, 'invalid Content-Range header');
  }
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (total !== Number(row.totalSize)) {
    throw new HttpError(400, 'Content-Range total mismatches session totalSize');
  }
  if (start !== Number(row.bytesReceived)) {
    throw new HttpError(409, `expected start=${row.bytesReceived}, got ${start}`);
  }
  const expectedLen = end - start + 1;
  if (expectedLen <= 0) {
    throw new HttpError(400, 'invalid chunk range');
  }
  if (end + 1 > Number(row.totalSize)) {
    throw new HttpError(400, 'chunk end exceeds totalSize');
  }

  const updated = await withUploadChunkLock(db, 'repo', row.id, async (tx) => {
    const claim = await tx
      .update(schema.repoUploads)
      .set({ updatedAt: new Date() })
      .where(
        and(
          eq(schema.repoUploads.id, row.id),
          eq(schema.repoUploads.bytesReceived, start),
          eq(schema.repoUploads.status, 'uploading'),
        ),
      )
      .returning({ id: schema.repoUploads.id });
    if (claim.length === 0) {
      throw new HttpError(409, 'chunk races another writer');
    }

    const rawBody = c.req.raw.body;
    if (!rawBody) throw new HttpError(400, 'request body is empty');
    const storageRoot = uploadsStorageRoot();
    const archiveRel = uploadFileRelOrThrow(userId, row.archivePath, 'Upload session archive');
    // Written at the session's OWN offset instead of with `flags: 'a'`: the offset is the fact the
    // row already tracks and the claim above just verified, where appending trusted the file's
    // current length. Rolled back through this same descriptor, never through the name.
    const fh = await openFileNoFollow(storageRoot, archiveRel, 'read-write', {
      strict: true,
    }).catch((err: unknown) =>
      containmentHttpError(err, 'Upload archive is outside the uploads directory'),
    );
    if (!fh) throw new HttpError(409, 'Upload archive is missing on disk');
    try {
      const written = await writeBodyToHeld(
        rawBody,
        fh,
        expectedLen,
        () => new HttpError(400, `chunk body length exceeds expected ${expectedLen}`),
        start,
      );
      if (written !== expectedLen) {
        throw new HttpError(400, `chunk body length ${written} != expected ${expectedLen}`);
      }
      await fh.close();
    } catch (err) {
      await fh.truncate(Number(row.bytesReceived)).catch(() => {});
      await fh.close().catch(() => {});
      if (err instanceof HttpError) throw err;
      logger.error({ err, userId, uploadId: row.id }, 'Repository upload chunk write failed');
      throw new HttpError(500, 'chunk write failed');
    }

    const advanced = await tx
      .update(schema.repoUploads)
      .set({ bytesReceived: end + 1, updatedAt: new Date() })
      .where(and(eq(schema.repoUploads.id, row.id), eq(schema.repoUploads.status, 'uploading')))
      .returning();
    if (advanced.length === 0) {
      throw new HttpError(409, 'session is no longer uploading');
    }
    return advanced;
  });

  return c.json({ session: sessionFromRow(updated[0]!) });
});

repoRoutes.post('/upload/:id/complete', requireNewWorkAllowed, async (c) => {
  const userId = c.get('userId');
  const uploadId = c.req.param('id');
  const db = getDb();

  const row = await loadUploadSession(userId, uploadId);
  if (row.status === 'complete') {
    throw new HttpError(409, 'session already completed');
  }
  if (isSessionOver(row.status)) {
    throw new HttpError(409, 'session cancelled');
  }
  if (Number(row.bytesReceived) !== Number(row.totalSize)) {
    throw new HttpError(409, `incomplete: ${row.bytesReceived}/${row.totalSize} bytes`);
  }

  const storageRoot = uploadsStorageRoot();
  const archiveRel = uploadFileRelOrThrow(userId, row.archivePath, 'Upload session archive');
  const finalRel = uploadFinalRel(archiveRel);
  if (finalRel === null) {
    throw new HttpError(500, 'archive path missing .partial suffix');
  }
  const finalPath = path.join(storageRoot, finalRel);

  const repoName = deriveRepoName({
    name: row.name ?? undefined,
    filename: row.filename,
  });
  const branch = row.branch && row.branch.length > 0 ? row.branch : 'main';

  // The claim is a write, so a drain that began after the early check refuses before it.
  await assertNewWorkAllowed();
  const refreshJobId = randomUUID();
  const repo = await withCompleteClaim(db, schema.repoUploads, row.id, async (claim) => {
    const size = Number(row.totalSize);
    const staged = await isWholeFile(storageRoot, archiveRel, size);
    if (!staged && !(await isWholeFile(storageRoot, finalRel, size))) {
      throw new HttpError(409, 'archive size mismatch on disk');
    }

    return db.transaction(async (tx) => {
      await admitNewWork(tx);
      if (staged) await renameNoFollow(storageRoot, archiveRel, finalRel);
      const [created] = await tx
        .insert(schema.repositories)
        .values({
          id: row.id,
          userId,
          name: repoName,
          source: 'upload',
          localPath: null,
          remoteUrl: null,
          branch,
          status: 'cloning',
          refreshPending: true,
          refreshJobId,
          credentialsSecretId: null,
        })
        .returning();
      await claim.write(tx, { status: 'complete', archivePath: finalPath, updatedAt: new Date() });
      return created!;
    });
  });

  const queue = getRepoQueue();
  const payload: RepoJobPayload = {
    repositoryId: repo.id,
    userId,
    source: 'upload',
    branch,
    archivePath: finalPath,
    archiveFormat: row.archiveFormat as ArchiveFormat,
  };
  // One attempt only: a bad archive will fail the same way on retry, and the
  // worker deletes the archive on success, so retrying would run against a
  // missing file and mask the real error.
  await addRepoJobOrMarkError(
    db,
    repo.id,
    () =>
      queue.add(REPO_JOB_NAMES.EXTRACT, payload, {
        jobId: refreshJobId,
        attempts: 1,
        removeOnComplete: 100,
        removeOnFail: 100,
      }),
    null,
    refreshJobId,
  );

  const {
    agentRulesOverride: _rules,
    onboardingTooling: _tooling,
    onboardingEnvironment: _environment,
    onboardingResetRemovals: _removals,
    projectToolingConsent: _consent,
    ...rest
  } = repo;
  return c.json({ repository: rest, session: { id: row.id, status: 'complete' } }, 201);
});

repoRoutes.delete('/upload/:id', async (c) => {
  const userId = c.get('userId');
  const uploadId = c.req.param('id');
  const db = getDb();

  const row = await loadUploadSession(userId, uploadId);
  if (row.status !== 'uploading') {
    throw new HttpError(409, `session is ${row.status}`);
  }
  // Cancelling must succeed whatever the row's path looks like, so a refused shape only skips the
  // unlink: the session is still cancelled, and a leftover partial is the upload reaper's to remove
  // rather than a reason to refuse the cancel.
  const archiveRel = uploadFileRel(userId, row.archivePath);
  // An uploading session owns no completed file, so a final one here is a failed complete's.
  const finalRel = archiveRel === null ? null : uploadFinalRel(archiveRel);
  await cancelUploadSession(db, schema.repoUploads, row.id, uploadsStorageRoot(), [
    archiveRel,
    finalRel,
  ]);

  return c.json({ ok: true });
});

repoRoutes.get('/:id', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();
  const repo = await db.query.repositories.findFirst({
    where: and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)),
    // Large, or secret; the list leaves them out too.
    columns: {
      fileTree: false,
      renderContext: false,
      agentRulesOverride: false,
      onboardingTooling: false,
      onboardingEnvironment: false,
      onboardingResetRemovals: false,
      // An internal repair token; nothing a client sends or reads.
      remoteRelinkIntent: false,
      projectToolingConsent: false,
    },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');
  return c.json({
    repository: {
      ...repo,
      remoteUrl: repo.remoteUrl ? redactEditableGitUrl(repo.remoteUrl) : null,
    },
  });
});

// Live deep+hidden directory tree for the repos-page scope editor. Walked on
// demand off the shared haive_repos volume (NOT the flat, non-hidden fileTree
// column, which cannot represent nested/hidden dirs). Returns the nested tree
// plus the current deny list so the editor can pre-tick excluded subtrees.
repoRoutes.get('/:id/scope-tree', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();
  const repo = await db.query.repositories.findFirst({
    where: and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)),
    columns: {
      id: true,
      status: true,
      storagePath: true,
      localPath: true,
      scopeExcludeGlobs: true,
    },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');
  const root = repo.storagePath ?? repo.localPath;
  if (!root) throw new HttpError(409, 'Repository has no on-disk path yet');
  const tree = tagManagedKnowledgeNodes(await buildScopeTree(root));
  return c.json({ tree, scopeExcludeGlobs: repo.scopeExcludeGlobs ?? [] });
});

/** One text file from the repository, for the plan canvas's code-link preview.
 *  Repo-scoped rather than task-scoped (`/tasks/:id/files`): a plan code link
 *  names a path in the repository and exists whether or not any task is open on
 *  it. Read-only, capped, and refuses anything outside the repo root. */
repoRoutes.get('/:id/file', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const requested = c.req.query('path');
  if (!requested) throw new HttpError(400, 'Missing path query parameter');

  const db = getDb();
  const repo = await db.query.repositories.findFirst({
    where: and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)),
    columns: { id: true, storagePath: true, localPath: true },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');
  const root = repo.storagePath ?? repo.localPath;
  if (!root) throw new HttpError(409, 'Repository has no on-disk path yet');

  // `relUnder` resolves THEN contains — `path.resolve` collapses `..`, so containment is judged
  // on where the read would land — and hands the walk a rel whose components it never follows.
  let rel: string;
  try {
    rel = relUnder(root, path.resolve(root, requested));
  } catch {
    throw new HttpError(403, 'Path is outside the repository');
  }

  const read = await readFileNoFollow(root, rel, {
    maxBytes: MAX_FILE_CONTENT_BYTES,
    strict: true,
  }).catch((err: unknown) => containmentHttpError(err, 'Path is outside the repository'));
  if (read === null) throw new HttpError(404, 'File not found');

  // A NUL in the first block is the usual "this is not text" tell; returning
  // it as a string would render as mojibake in the preview.
  if (read.data.includes(0)) {
    return c.json({ path: rel, size: read.size, binary: true, truncated: false, content: null });
  }
  return c.json({
    path: rel,
    size: read.size,
    binary: false,
    truncated: read.truncated,
    content: read.data.toString('utf8'),
  });
});

repoRoutes.patch('/:id/exclusions', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const body = updateRepoExclusionsRequestSchema.parse(await c.req.json());
  const db = getDb();

  const repo = await db.query.repositories.findFirst({
    where: and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)),
    columns: { id: true },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');

  // Normalize (strip surrounding slashes) + drop empties. Nested globs are
  // allowed and NOT validated against the tree: the deny list tolerates a glob
  // that matches nothing (isDeniedPath simply won't fire), matching how the
  // onboarding scope-picker (06_7) persists its frontier.
  //
  // The managed knowledge dirs are then dropped unconditionally: they must stay
  // readable/indexable however the editor (or a hand-rolled request) ticks the
  // tree. This is the server-side backstop for the same strip the picker steps
  // and the repos page apply.
  const scopeExcludeGlobs = stripManagedKnowledgeGlobs(
    Array.from(new Set(body.scopeExcludeGlobs.map(trimGlobSlashes).filter((p) => p.length > 0))),
  ).sort();

  let event: AuditEvent | undefined;
  const updated = await db.transaction(async (tx) => {
    // Serialize settings writers without conflicting with relink's KEY SHARE hold.
    const [stored] = await boundedLockWait(tx, () =>
      tx
        .select()
        .from(schema.repositories)
        .where(eq(schema.repositories.id, id))
        .for('no key update'),
    );
    if (!stored) throw new HttpError(404, 'Repository not found');
    const { addedCount, removedCount } = summarizeScopeChange(
      stored.scopeExcludeGlobs,
      scopeExcludeGlobs,
    );
    const rows = await tx
      .update(schema.repositories)
      .set({ scopeExcludeGlobs, updatedAt: new Date() })
      .where(eq(schema.repositories.id, id))
      .returning();
    await markProjectStateDirty(tx, id);
    if (addedCount || removedCount) {
      event = {
        actorUserId: userId,
        action: 'repository.scope.update',
        targetType: 'repository',
        targetId: id,
        metadata: {
          source: 'api',
          actorKind: 'authenticated_user',
          fields: ['scopeExcludeGlobs'],
          addedCount,
          removedCount,
        },
      };
      await insertAuditEvent(tx, event);
    }
    return rows;
  });
  if (event) logAuditEvent(event);
  const {
    fileTree: _drop,
    renderContext: _context,
    agentRulesOverride: _rules,
    onboardingTooling: _tooling,
    onboardingEnvironment: _environment,
    onboardingResetRemovals: _removals,
    projectToolingConsent: _consent,
    remoteRelinkIntent: _intent,
    ...rest
  } = updated[0]!;
  return c.json({
    repository: {
      ...rest,
      remoteUrl: rest.remoteUrl ? redactEditableGitUrl(rest.remoteUrl) : null,
    },
  });
});

/**
 * Top-level entries Haive itself puts in a repository, so a tree holding only
 * these has no source to mine.
 *
 * The per-CLI parts are DERIVED from `CLI_PROVIDER_LIST` rather than listed:
 * the blank-repo scaffold emits one agents directory per enabled provider, and
 * a hardcoded list silently stops matching the day a CLI is added — the repo
 * would then look like it had source and go back to demanding onboarding.
 * MEASURED on a seeded repo: `.agents`, `.codex` and `.grok` all appeared
 * beside `.claude`, and an earlier hardcoded set knew only the last two.
 *
 * Built on first use, not at module load: it reads ONBOARDING_RULES_FILES,
 * which is declared further down this file, and a module-level const reading it
 * eagerly would hit the temporal dead zone on import.
 */
let scaffoldEntries: Set<string> | null = null;
function getScaffoldEntries(): Set<string> {
  scaffoldEntries ??= new Set<string>([
    '.git',
    HAIVE_DATA_DIR,
    'README.md',
    '.ripgreprc',
    ...ONBOARDING_RULES_FILES,
    // Just the first segment: `.claude/agents` exists in the root as `.claude`,
    // which is what a readdir actually returns.
    ...CLI_PROVIDER_LIST.flatMap((m) =>
      m.projectAgentsDir ? [m.projectAgentsDir.split('/')[0]!] : [],
    ),
  ]);
  return scaffoldEntries;
}

/**
 * Whether the repository holds anything an onboarding run could learn from.
 *
 * Read from DISK rather than `repositories.file_tree`: that column is written
 * once by persistDetection at clone/init time, so a blank repo that later grows
 * would still describe an empty project and the offer would never come back.
 *
 * A root that cannot be read counts as HAVING source. The offer standing when it
 * should not is a wasted click; withdrawing it when the user does have code to
 * onboard would hide the feature outright.
 */
export async function hasOnboardableSource(root: string): Promise<boolean> {
  // Lenient rather than strict, because `null` covers an absent root, an unreadable one and a
  // refused one alike — and all three mean the same thing here, per the note above.
  const entries = await readdirNoFollow(root, '');
  if (entries === null) return true;
  const scaffold = getScaffoldEntries();
  return entries.some((e) => !scaffold.has(e.name));
}

/** Every directory onboarding fills with agents or skills, plus Haive's own knowledge dirs.
 *
 *  DERIVED from the provider catalog for the reason `getScaffoldEntries` gives: a hardcoded list
 *  silently stops matching the day a CLI is added. This one HAD — it was `['.claude', KB_DIR,
 *  LEARNINGS_DIR]` from when `.claude` was the only CLI directory, so a reset left the previous
 *  run's agents and skills on disk for every other CLI and the next run wrote on top of them.
 *
 *  Exact directories, never their first segment: `.codex` and `.gemini` also hold files Haive
 *  never wrote. `inventoryDirsFromCatalog` already excludes the `-legacy` quarantine siblings,
 *  which is what keeps the user's own agent definitions (07 MOVES them there) out of a reset.
 *
 *  The catalog is the CANDIDATE set, never the removal set. 07 writes agents to the ENABLED
 *  providers' dirs only (`agentTargetsByDir`, built from `providerRows.filter(p => p.enabled)`)
 *  and `resolveSkillTargetDirs` does the same for skills, so on a repo where only claude is
 *  enabled a `.codex/agents` or `.grok/skills` holds the user's own definitions and nothing of
 *  ours — and this action is irreversible. `haiveDirs` is what the caller could PROVE, and a
 *  candidate outside it is reported rather than removed. */
function onboardingResetDirs(haiveDirs: ReadonlySet<string>): {
  remove: string[];
  candidates: string[];
} {
  const remove = new Set<string>([KB_DIR, LEARNINGS_DIR]);
  const candidates: string[] = [];
  for (const entry of inventoryDirsFromCatalog()) {
    if (haiveDirs.has(entry.dir)) remove.add(entry.dir);
    else candidates.push(entry.dir);
  }
  return { remove: [...remove], candidates };
}

/** 07's apply output carries `wroteFiles` for the paths it actually wrote, skipped ones
 *  excluded. 09_5's carries `written[].mirroredDirs` plus each skill's id. */
const AGENT_TARGETS_STEP_ID = '07-generate-files';
const SKILL_MIRROR_STEP_ID = '09_5-skill-generation';
/** `09_5b-skill-repair` CLEARS and rebuilds a failing skill's tree in the repo root, so 09_5's
 *  record of that skill is STALE — the rebuild may produce different sub-skill slugs, and the
 *  rewritten files would be quarantined as foreign. Its own shape is `repaired` (skill IDS)
 *  with the target dirs in its DETECT payload, and it records no slugs, so it retires the stale
 *  claims and re-claims the skill without naming what is inside `sub-skills`.
 *
 *  `11d-skill-sync` is deliberately NOT here. It mirrors skills during a WORKFLOW run, but it
 *  writes into that task's WORKTREE (`resolveWorktree`), so its record does not describe the
 *  repository root unless the work was merged — and `12-worktree-cleanup` permits `keep` and
 *  `remove_only`, so even a completed task does not prove it was. Claiming from it could delete
 *  an untouched ROOT copy of a skill it only ever changed in a worktree. The cost of leaving it
 *  out is that a skill a workflow generated is quarantined rather than removed: clutter, in the
 *  direction that loses nothing. */
const SKILL_REPAIR_STEP_ID = '09_5b-skill-repair';
const FINAL_REVIEW_STEP_ID = '11-final-review';
const FINAL_REVIEW_PATH = '.claude/onboarding-review.md';
/** `11d-skill-sync` mirrors skills during a WORKFLOW run, into that task's WORKTREE — so its
 *  record describes the repository root ONLY once the work was merged. `12-worktree-cleanup`
 *  records that verdict as `merged`, set on the `merge_remove` path and only when the merge
 *  actually ran, so the two are read together: 11d rows count for a task whose cleanup step
 *  says merged, and are ignored otherwise. Without it, an 11d removal leaves 09_5's claim
 *  standing and a file the user later recreates at that path is deleted as onboarding output. */
const WORKFLOW_SKILL_STEP_ID = '11d-skill-sync';
const WORKTREE_CLEANUP_STEP_ID = '12-worktree-cleanup';
const WORKTREE_PAIR_STEP_IDS = [WORKFLOW_SKILL_STEP_ID, WORKTREE_CLEANUP_STEP_ID];

/** Task types other than `onboarding` that write Haive-managed files into the repository ROOT,
 *  and so must not be running while a reset walks it. `onboarding_upgrade` rewrites template
 *  artifacts in place; a `workflow` merges its worktree at `12-worktree-cleanup`, which lands
 *  11d's skills in the root — a merge that completes mid-sweep leaves that workflow without the
 *  artifacts it just merged. `loadOnboardingTaskFacts` sees neither: it is filtered to
 *  `onboarding` because it also answers the ONBOARDED verdict. */
const OTHER_ROOT_WRITER_TASK_TYPES: readonly string[] = ['onboarding_upgrade', 'workflow'];
const PROVENANCE_STEP_IDS = [
  AGENT_TARGETS_STEP_ID,
  SKILL_MIRROR_STEP_ID,
  SKILL_REPAIR_STEP_ID,
  FINAL_REVIEW_STEP_ID,
  ...WORKTREE_PAIR_STEP_IDS,
];

export interface ProvenanceStepRow {
  taskId: string;
  stepId: string;
  detectOutput: unknown;
  output: unknown;
  endedAt: Date | null;
  /** The merge phase's durable record, read instead of the cleanup step's apply output. */
  mergeResolveState: unknown;
  /** Task journal, surviving reset or cancellation of the cleanup step. */
  landedMerge?: unknown;
}

/**
 * Task ids whose worktree changes reached the repository ROOT, and did so AFTER the reset.
 *
 * Two merge paths, and only one of them is in the cleanup step's own output. `merge_remove`
 * merges locally and records `merged`, the merge time being when that step ended. `create_pr`
 * leaves `merged: false` for good — the merge happens on the forge, and the PR poller records
 * it on the TASK as `pr_state`/`pr_merged_at`. Reading only the step's flag therefore ignored
 * every PR-based workflow.
 *
 * The epoch applies to the MERGE time rather than to the 11d row's own clock: 11d can finish in
 * a worktree BEFORE a reset and merge AFTER it, in which case its files reach the root once the
 * reset is over and its record is the only thing that names them. Merged before the reset means
 * the reset already deleted them and the claims are stale.
 */
export function resolveMergedTasks(
  rows: ReadonlyArray<{
    taskId: string;
    stepId: string;
    mergeResolveState: unknown;
    endedAt: Date | null;
    landedMerge?: unknown;
  }>,
  epoch: Date | null,
  checkoutBranch: string | null = null,
): Map<string, Date> {
  const merged = new Map<string, Date>();
  for (const row of rows) {
    // The task journal proves the commit even when cancel preceded reachDone, or a reset
    // discarded the cleanup state. Its original landing time must still obey the epoch.
    const landed = readLandedMerge(row.landedMerge);
    if (landed) {
      // A merge into another branch did not touch this checkout. Unknown observations retain
      // the legacy behavior; the API reads the worker's branch and never runs Git itself.
      if (checkoutBranch !== null && landed.landedOn !== checkoutBranch) continue;
      const at = new Date(landed.landedAt);
      if (epoch === null || at > epoch) merged.set(row.taskId, at);
      continue;
    }
    if (row.stepId !== WORKTREE_CLEANUP_STEP_ID) continue;
    // The LOCAL merge, and only that. A PR merge never reaches this checkout: the poller records
    // the forge verdict and `13-pr-wait` removes the worktree — nothing pulls. Claiming those
    // paths would delete a local skill the PR changed but the checkout never received.
    //
    // Read from `merge_resolve_state`, NOT the cleanup step's apply output: that step throws
    // when `removeWorktreeDir` fails AFTER the merge is committed, leaving the step `failed`
    // while the merge is real. The merge phase wrote this before any of that could go wrong.
    const state = row.mergeResolveState as {
      merged?: unknown;
      mergedAt?: unknown;
      baseBranch?: unknown;
    } | null;
    if (state?.merged !== true) continue;
    // Old states may record their target as baseBranch. Missing/empty targets remain counted
    // as before, as do detached, unreadable and never-observed checkouts.
    if (
      checkoutBranch !== null &&
      typeof state.baseBranch === 'string' &&
      state.baseBranch.length > 0 &&
      state.baseBranch !== checkoutBranch
    )
      continue;
    // The time the merge COMMIT landed, stamped in that state. The step's own `ended_at` is a
    // different thing: a cleanup that failed after merging can be RETRIED, and the rerun leaves
    // this state intact while stamping a fresh completion — which would date an old merge after
    // the reset and replay claims for files the reset had already deleted. States written
    // before the field existed fall back to the step clock.
    const stamped =
      typeof state.mergedAt === 'string' && !Number.isNaN(Date.parse(state.mergedAt))
        ? new Date(state.mergedAt)
        : null;
    // A state persisted before `mergedAt` existed cannot be dated at all: the row's own clock
    // moves when the step is RETRIED, which would place an old merge after the reset and replay
    // claims for files the reset deleted. With an epoch in play such a state is read
    // conservatively as pre-reset, which quarantines rather than removes; with no epoch there is
    // no cutoff to be wrong about, so the step clock is good enough for ordering.
    if (stamped === null && epoch !== null) continue;
    const mergedAt = stamped ?? row.endedAt;
    if (mergedAt === null) continue;
    // Merged BEFORE the reset means the reset already deleted those files; the claims are stale.
    if (epoch !== null && mergedAt <= epoch) continue;
    merged.set(row.taskId, mergedAt);
  }
  return merged;
}

/**
 * Live tasks OTHER than `onboarding` that write Haive-managed files into the repository root.
 *
 * An unreadable plan cannot prove the task will leave the root alone: keep it as a
 * named blocker. Database and programming failures still propagate.
 * Exported for the reset unit controls and `onboarding-reset-provenance-smoke`.
 */
export async function loadLiveRootWriters(
  db: ReturnType<typeof getDb>,
  userId: string,
  repositoryId: string,
): Promise<Array<{ id: string; code?: DerivedRunPlanError['code'] }>> {
  const live = await db
    .select({
      id: schema.tasks.id,
      type: schema.tasks.type,
      runListSnapshot: schema.tasks.runListSnapshot,
      derivedRunPlan: schema.tasks.derivedRunPlan,
      executionPath: schema.tasks.executionPath,
    })
    .from(schema.tasks)
    .where(
      and(
        eq(schema.tasks.userId, userId),
        eq(schema.tasks.repositoryId, repositoryId),
        inArray(schema.tasks.status, LIVE_TASK_STATUSES),
      ),
    );
  for (const task of live) {
    try {
      const stepIds = pinnedTaskStepIds(task);
      if (
        OTHER_ROOT_WRITER_TASK_TYPES.includes(task.type) ||
        ROOT_WRITING_STEP_IDS.some((id) => stepIds?.includes(id) === true)
      )
        return [{ id: task.id }];
    } catch (error) {
      if (!(error instanceof DerivedRunPlanError)) throw error;
      return [{ id: task.id, code: error.code }];
    }
  }
  return [];
}

/**
 * The step rows whose records may be read as provenance for this repository.
 *
 * Two predicates, and both are load-bearing. `status = 'done'` is the proof that APPLY ran: 07
 * persists its detect payload before the form is even shown, so a run cancelled or failed while
 * parked there names directories nothing was written to. `epoch` is
 * `repositories.onboarding_reset_at`: a reset supersedes artifact rows but CANNOT touch
 * `task_steps`, so a pre-reset run's `wroteFiles` still names paths it wrote and the reset then
 * DELETED — and if the user recreates one of those names by hand and a later run SKIPS it under
 * `overwrite=false`, that stale record claims their new file. Reading only the NEWEST run does
 * not fix it: with no re-onboarding since, the newest run IS the pre-reset one. A null epoch is
 * every repo never reset, which reads every run exactly as it always did.
 *
 * Exported for `onboarding-reset-provenance-smoke`, which is the only thing that can exercise
 * the predicates — they are SQL, and the unit tests run against no database.
 */
export async function loadProvenanceSteps(
  db: ReturnType<typeof getDb>,
  repositoryId: string,
  epoch: Date | null,
): Promise<ProvenanceStepRow[]> {
  return (
    db
      .select({
        taskId: schema.taskSteps.taskId,
        stepId: schema.taskSteps.stepId,
        detectOutput: schema.taskSteps.detectOutput,
        output: schema.taskSteps.output,
        endedAt: schema.taskSteps.endedAt,
        mergeResolveState: schema.taskSteps.mergeResolveState,
        // Read alongside every provenance row, including 11d: cleanup may have been reset
        // to pending, and is then deliberately absent from this query's candidate rows.
        landedMerge: sql<unknown>`(select e.payload from ${schema.taskEvents} e
          where e.task_id = ${schema.tasks.id} and e.event_type = ${MERGE_LANDED_EVENT}
          order by e.created_at desc limit 1)`,
      })
      .from(schema.taskSteps)
      .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskSteps.taskId))
      .where(
        and(
          eq(schema.tasks.repositoryId, repositoryId),
          inArray(schema.taskSteps.stepId, PROVENANCE_STEP_IDS),
          // `done` is the proof that APPLY ran — except for the cleanup step, which throws
          // when `removeWorktreeDir` fails after the merge is committed. Its verdict lives in
          // `merge_resolve_state`, so a `failed` row still carries a real merge.
          or(
            and(
              eq(schema.taskSteps.stepId, WORKTREE_CLEANUP_STEP_ID),
              inArray(schema.taskSteps.status, ['done', 'failed']),
            ),
            and(
              ne(schema.taskSteps.stepId, WORKTREE_CLEANUP_STEP_ID),
              eq(schema.taskSteps.status, 'done'),
            ),
          ) ?? sql`true`,
          // The STEP's own clock, never the task's creation time. A failed run — or a single
          // step — can be retried after a reset, and the task keeps its original `created_at`,
          // so keying on that excluded the rewritten 07/09_5 output for good while its files sat
          // on disk. `ended_at` is when this step actually wrote. A `done` step missing it is
          // excluded, which quarantines its files rather than removing them: the safe direction.
          //
          // The WORKTREE pair is exempt: 11d writes into a worktree and its changes reach the
          // root when the MERGE lands, which can be after the step ended and after the reset.
          // `resolveMergedTasks` applies the epoch to that merge time instead.
          ...(epoch === null
            ? []
            : [
                or(
                  inArray(schema.taskSteps.stepId, WORKTREE_PAIR_STEP_IDS),
                  gt(schema.taskSteps.endedAt, epoch),
                ) ?? sql`true`,
              ]),
        ),
      )
      // OLDEST first, because a later run can RETIRE an earlier claim: `11d-skill-sync` deletes
      // a skill whose id 09_5 once wrote, and replaying that in the wrong order leaves the dead
      // claim standing — which would delete a skill of the same name the user wrote afterwards.
      // Ordered by the same execution clock the epoch filters on, so a retried step replays in
      // the position it actually ran rather than where its task began.
      .orderBy(asc(schema.taskSteps.endedAt), asc(schema.taskSteps.createdAt))
  );
}

/**
 * What each 09_5 and 09_5b run wrote, from the record it adds beside its output: a Retry nulls
 * that output, and 12-post-onboarding commits what it named anyway. Shaped as step rows, stamped
 * when written, so they replay among the steps in the order the writes ran. The epoch applies to
 * them as it does to the steps.
 *
 * Exported for `onboarding-reset-provenance-smoke`, which exercises the SQL.
 */
export async function loadSkillWriteRows(
  db: ReturnType<typeof getDb>,
  repositoryId: string,
  epoch: Date | null,
): Promise<ProvenanceStepRow[]> {
  const records = await db
    .select({
      taskId: schema.taskEvents.taskId,
      payload: schema.taskEvents.payload,
      createdAt: schema.taskEvents.createdAt,
    })
    .from(schema.taskEvents)
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.taskEvents.taskId))
    .where(
      and(
        eq(schema.tasks.repositoryId, repositoryId),
        eq(schema.taskEvents.eventType, SKILL_WRITES_EVENT),
        ...(epoch === null ? [] : [gt(schema.taskEvents.createdAt, epoch)]),
      ),
    )
    .orderBy(asc(schema.taskEvents.createdAt));
  return records.map((record) => ({
    taskId: record.taskId,
    stepId: SKILL_WRITES_EVENT,
    detectOutput: null,
    output: record.payload,
    endedAt: record.createdAt,
    mergeResolveState: null,
  }));
}

/**
 * Which catalog agents/skills directories Haive is KNOWN to have written to in this repository.
 *
 * From the RUNS, never from the currently enabled providers: enablement is mutable global state
 * that says nothing about what this repo's onboarding did, so a CLI enabled afterwards would
 * make its directory eligible for a removal no run here ever wrote to, while one disabled since
 * would strand the skills it did write. The live artifact rows are the third source and the only
 * per-file one; they also cover a repo whose step payloads predate these fields.
 *
 * Every claim is checked against the catalog, so a payload naming something else contributes
 * nothing — these are stored JSON written by an older Haive, not a typed contract.
 */
/** When a step's writes took effect in the repository ROOT: for a worktree step the MERGE
 *  time, for everything else when the step itself ended. Undated rows sort first. */
function effectiveTime(
  step: { taskId?: string; stepId: string; endedAt?: Date | null },
  mergedTasks: ReadonlyMap<string, Date>,
): number {
  if (step.stepId === WORKFLOW_SKILL_STEP_ID || step.stepId === WORKTREE_CLEANUP_STEP_ID) {
    const at = step.taskId ? mergedTasks.get(step.taskId) : undefined;
    return at ? at.getTime() : 0;
  }
  return step.endedAt ? step.endedAt.getTime() : 0;
}

/** A persisted `Record<string, string>` of hashes, read defensively. Step output is stored
 *  verbatim as jsonb and replayed, so anything here may be absent, null, or a shape an older
 *  build never wrote — and a claim with no hash is the pre-hash behaviour, never an error. */
function hashTable(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, hash] of Object.entries(value as Record<string, unknown>)) {
    if (typeof hash === 'string' && hash.length > 0) out[key] = hash;
  }
  return out;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** A skill id or sub-skill slug a record may name as one path segment. */
function isSkillSegment(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== '' &&
    value !== '.' &&
    value !== '..' &&
    !/[\\/\0]/.test(value) &&
    !namesGitData(value)
  );
}

/** The same, one level deeper: skill id -> slug -> hash. */
function nestedHashTable(value: unknown): Record<string, Record<string, string>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, Record<string, string>> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[key] = hashTable(inner);
  }
  return out;
}

export function collectWrittenCliContent(
  steps: ReadonlyArray<{
    taskId?: string;
    stepId: string;
    detectOutput?: unknown;
    output: unknown;
    endedAt?: Date | null;
  }>,
  artifacts: ReadonlyArray<{ diskPath: string }>,
  /** From `resolveMergedTasks`: task id -> when its worktree reached the root, for the tasks
   *  that reached it after the reset. */
  mergedTasks: ReadonlyMap<string, Date> = new Map(),
): { dirs: Set<string>; entries: Map<string, string | null> } {
  const catalog = inventoryDirsFromCatalog();
  const byDir = new Map(catalog.map((entry) => [entry.dir, entry]));
  const dirs = new Set<string>();
  /** Claimed entry -> the `normalizeContent`-hash of what Haive wrote there, or null for a claim
   *  with no hash behind it (a directory, a generator that records none, an output written before
   *  hashes existed). ONE structure rather than a parallel map, because these claims are RETIRED
   *  in four places below and a second record of the same fact would desync the first time one of
   *  those deletes was touched. */
  const entries = new Map<string, string | null>();
  const claimDir = (value: unknown): string | null => {
    if (typeof value !== 'string' || !byDir.has(value)) return null;
    dirs.add(value);
    return value;
  };
  /** Claim the entry of `dir` that contains `rel`, so a path deeper than one level (a skill's
   *  `<dir>/<id>/SKILL.md`) claims the directory it lives in rather than nothing. */
  const claimPath = (value: unknown, hash: string | null = null): void => {
    if (typeof value !== 'string') return;
    // 07 recorded no hash for a legacy RTK.md; the body it wrote then stands in for one.
    const claimed = hash ?? (LEGACY_RTK_MD_PATHS.includes(value) ? LEGACY_RTK_MD_SHA256 : null);
    for (const spec of catalog) {
      if (!value.startsWith(`${spec.dir}/`)) continue;
      dirs.add(spec.dir);
      const head = value.slice(spec.dir.length + 1).split('/')[0];
      if (!head) continue;
      const entry = `${spec.dir}/${head}`;
      // The hash belongs to `value`, so it travels only when the claimed entry IS that path. A
      // path deeper than one level claims the DIRECTORY that contains it, and a directory has no
      // content to hash — recording the file's digest against it would make the whole directory
      // read as edited the moment anything inside it changed.
      entries.set(entry, entry === value ? hash : null);
    }
    // `.claude` is Haive's own directory but not a catalog one, and its SWEEP removes only what
    // is claimed here — `workflow-config.json`, the slash commands, the Drupal LSP files. What
    // is left is the user's and stays put.
    //
    // The WHOLE path, never its head segment: `.claude/plugins/drupal-php-lsp/<file>` collapsed
    // to `.claude/plugins` claims a directory that also holds plugins the user installed, and
    // the sweep then removes all of them. The sweep walks instead, on `hasDeeperClaims`.
    if (value.startsWith(`${ONBOARDING_SWEEP_DIR}/`) || LEGACY_RTK_MD_PATHS.includes(value)) {
      entries.set(value, claimed);
    }
  };

  // A worktree write takes effect when the MERGE lands, not when the step ended. Replaying an
  // 11d removal at its own clock put it BEFORE a newer onboarding run that had since reinstated
  // the claim, so the removal retired nothing and a file recreated after the merge was deleted.
  const ordered = [...steps].sort(
    (a, b) => effectiveTime(a, mergedTasks) - effectiveTime(b, mergedTasks),
  );

  for (const step of ordered) {
    if (step.stepId === AGENT_TARGETS_STEP_ID) {
      // What 07 actually WROTE, never its target list and never the manifest's agent ids. With
      // the default `overwrite=false`, `writeIfAllowed` SKIPS a pre-existing file — so a user's
      // own `code-reviewer.toml` is one a successful apply deliberately left alone, and claiming
      // it by id would exempt it from the quarantine and delete it with the directory. This also
      // covers the fallback write to `.claude/agents` when no provider has an agents dir (amp
      // alone, where `agentTargets` is empty) and the LLM-discovered custom agents, which have
      // no manifest id at all.
      const out = step.output as { wroteFiles?: unknown; wroteFileHashes?: unknown } | null;
      const wrote = out?.wroteFiles;
      // `wroteFileHashes` is OPTIONAL and is deliberately NARROWER than `wroteFiles`: the root
      // rules files are appended to rather than rendered, so 07 records no hash for them, and an
      // output written before the field existed records none at all. Either way the claim falls
      // back to the path alone, which is exactly what this did before hashes existed.
      const hashes = (out?.wroteFileHashes ?? null) as Record<string, unknown> | null;
      if (Array.isArray(wrote)) {
        for (const rel of wrote) {
          const hash = typeof rel === 'string' ? hashes?.[rel] : undefined;
          claimPath(rel, typeof hash === 'string' ? hash : null);
        }
      }
      // What a run of 07 before a Retry wrote, and the last one only skipped.
      const earlier = (step.output as { earlierWrites?: unknown } | null)?.earlierWrites;
      for (const [rel, hash] of Object.entries(hashTable(earlier))) claimPath(rel, hash);
    } else if (step.stepId === FINAL_REVIEW_STEP_ID) {
      // Each completed review replaces the file. Older outputs carry only an absolute path,
      // which cannot prove the current bytes or preserve an earlier run's claim.
      const hash = (step.output as { reviewHash?: unknown } | null)?.reviewHash;
      if (typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) {
        claimPath(FINAL_REVIEW_PATH, hash);
      } else {
        entries.delete(FINAL_REVIEW_PATH);
      }
    } else if (step.stepId === WORKFLOW_SKILL_STEP_ID) {
      // Only for a task whose worktree was MERGED — until then these writes live in the
      // worktree and the repository root still holds what onboarding put there.
      if (!step.taskId) continue;
      const mergedAt = mergedTasks.get(step.taskId);
      if (!mergedAt) continue;
      // And only when that merge came AFTER this sync wrote. `resetRowsForRerun` keeps step
      // 12's old `mergeResolveState`, so a RETRIED 11d — whose worktree was discarded — would
      // otherwise inherit the previous run's merge and claim paths that were never merged,
      // deleting the untouched root copy of a skill it wrote over. A sync with no clock of its
      // own cannot be paired, and is not read.
      if (!step.endedAt || mergedAt < step.endedAt) continue;
      const syncDirs = (step.detectOutput as { skillTargetDirs?: unknown } | null)?.skillTargetDirs;
      if (!Array.isArray(syncDirs)) continue;
      const sync = step.output as {
        generated?: unknown;
        removed?: unknown;
        indexRemovedDirs?: unknown;
        keptReadmeDirs?: unknown;
      } | null;
      const kept = stringList(sync?.keptReadmeDirs);
      const generated = Array.isArray(sync?.generated) ? sync.generated : [];
      const removed = Array.isArray(sync?.removed) ? sync.removed : [];
      const indexRemovedDirs = (
        Array.isArray(sync?.indexRemovedDirs) ? sync.indexRemovedDirs : []
      ).filter((d): d is string => typeof d === 'string');
      // Detect can filter every operation out — all bundle-owned, or naming skills that are
      // gone — and the run then merges having written nothing. Scoping its target dirs anyway
      // would move the user's own skills into `-legacy`, as the empty repair pass did.
      if (generated.length === 0 && removed.length === 0 && indexRemovedDirs.length === 0) continue;
      for (const value of syncDirs) {
        if (typeof value !== 'string' || !byDir.has(value)) continue;
        const dir = value;
        // A skill it REMOVED is one 09_5 may have written, and leaving that claim standing
        // would delete a file the user later recreates at the same path. Retiring a claim is
        // not a write, so it does not put the directory in scope on its own.
        for (const skillId of removed) {
          if (typeof skillId !== 'string') continue;
          const gone = `${dir}/${skillId}`;
          for (const claimed of [...entries.keys()]) {
            if (claimed === gone || claimed.startsWith(`${gone}/`)) entries.delete(claimed);
          }
        }
        // A removal that emptied the directory DELETED its index, so the earlier claim on
        // that path goes with it — left standing, an index the user writes there is deleted.
        if (indexRemovedDirs.includes(dir) || kept.includes(dir)) {
          entries.delete(`${dir}/README.md`);
        }
        if (generated.length === 0) continue;
        dirs.add(dir);
        for (const skillId of generated) {
          if (typeof skillId !== 'string') continue;
          const skillDir = `${dir}/${skillId}`;
          // It rewrites the tree, so 09_5's slugs for that skill are stale.
          for (const claimed of [...entries.keys()]) {
            if (claimed.startsWith(`${skillDir}/`)) entries.delete(claimed);
          }
          entries.set(skillDir, null);
          entries.set(`${skillDir}/SKILL.md`, null);
          // No slugs are recorded, so `sub-skills` stays unclaimed and is moved aside.
        }
        if (!kept.includes(dir)) entries.set(`${dir}/README.md`, null);
      }
    } else if (step.stepId === SKILL_REPAIR_STEP_ID) {
      // 09_5b has its OWN shape — `repaired`, skill IDS, with the target dirs in its DETECT
      // payload — and it CLEARS the skill's tree before rewriting it, so 09_5's record for that
      // skill is stale in EVERY respect (slugs and hashes alike) and has to be RETIRED. That is
      // why the rows are replayed oldest first.
      const repairDirs = (step.detectOutput as { skillTargetDirs?: unknown } | null)
        ?.skillTargetDirs;
      if (!Array.isArray(repairDirs)) continue;
      const out = step.output as {
        repaired?: unknown;
        repairedSubSkillSlugs?: unknown;
        repairedHashes?: unknown;
        repairedSubSkillHashes?: unknown;
        repairedReadmeHashes?: unknown;
        keptReadmeDirs?: unknown;
      } | null;
      const kept = stringList(out?.keptReadmeDirs);
      const repaired = out?.repaired;
      // A repair pass that landed NOTHING wrote nothing — every skill it attempted is in
      // `stillFailing`. Scoping its target dirs anyway put directories Haive never touched in
      // reach of the reset, which would move the user's own skills into `-legacy`.
      if (!Array.isArray(repaired) || repaired.length === 0) continue;
      const repairedSlugs = (out?.repairedSubSkillSlugs ?? null) as Record<string, unknown> | null;
      const repairedHashes = hashTable(out?.repairedHashes);
      const repairedSubHashes = nestedHashTable(out?.repairedSubSkillHashes);
      const repairedReadmeHashes = hashTable(out?.repairedReadmeHashes);
      for (const value of repairDirs) {
        const dir = claimDir(value);
        if (dir === null) continue;
        for (const skillId of repaired) {
          if (typeof skillId !== 'string') continue;
          const skillDir = `${dir}/${skillId}`;
          for (const claimed of [...entries.keys()]) {
            if (claimed === skillDir || claimed.startsWith(`${skillDir}/`)) entries.delete(claimed);
          }
          // The DIRECTORY has no content, so it is claimed without a hash, always.
          entries.set(skillDir, null);
          entries.set(`${skillDir}/SKILL.md`, repairedHashes[skillId] ?? null);
          // Same rule as 09_5: `sub-skills` is claimed ONLY when the SLUGS in it were named — the
          // hashes never gate it. A directory claimed with nothing named inside reads as wholly
          // ours and a file the user put there is deleted rather than moved aside, so an output
          // that records slugs but no hashes must keep the claim it has always had.
          const slugs = repairedSlugs?.[skillId];
          if (Array.isArray(slugs) && slugs.length > 0) {
            entries.set(`${skillDir}/sub-skills`, null);
            const subHashes = repairedSubHashes[skillId] ?? {};
            for (const slug of slugs) {
              if (typeof slug !== 'string') continue;
              entries.set(`${skillDir}/sub-skills/${slug}.md`, subHashes[slug] ?? null);
            }
          }
        }
        // It rebuilds the index from the on-disk set whenever it repaired anything.
        // A kept index is the person's: a claim with no hash would delete it.
        if (kept.includes(dir)) entries.delete(`${dir}/README.md`);
        else entries.set(`${dir}/README.md`, repairedReadmeHashes[dir] ?? null);
      }
    } else if (step.stepId === SKILL_WRITES_EVENT) {
      // One record per skill and destination written. One without hashes predates them and claims
      // nothing: a claim by path alone would remove a file the person has edited since.
      const record = step.output as {
        dirs?: unknown;
        id?: unknown;
        slugs?: unknown;
        skillHash?: unknown;
        subSkillHashes?: unknown;
        repaired?: unknown;
      } | null;
      const id = record?.id;
      const skillHash = record?.skillHash;
      if (!isSkillSegment(id) || typeof skillHash !== 'string' || !Array.isArray(record?.dirs)) {
        continue;
      }
      const subHashes = hashTable(record.subSkillHashes);
      const slugs = (Array.isArray(record.slugs) ? record.slugs : [])
        .filter(isSkillSegment)
        .filter((slug) => Object.hasOwn(subHashes, slug));
      for (const value of record.dirs) {
        const dir = claimDir(value);
        if (dir === null) continue;
        const skillDir = `${dir}/${id}`;
        // A repair cleared the tree before writing it, as its step row says.
        if (record.repaired === true) {
          for (const claimed of [...entries.keys()]) {
            if (claimed === skillDir || claimed.startsWith(`${skillDir}/`)) entries.delete(claimed);
          }
        }
        entries.set(skillDir, null);
        entries.set(`${skillDir}/SKILL.md`, skillHash);
        if (slugs.length === 0) continue;
        entries.set(`${skillDir}/sub-skills`, null);
        for (const slug of slugs) {
          entries.set(`${skillDir}/sub-skills/${slug}.md`, subHashes[slug]!);
        }
      }
    } else if (step.stepId === SKILL_MIRROR_STEP_ID) {
      const gen = step.output as {
        written?: unknown;
        skillHashes?: unknown;
        skillSubSkillHashes?: unknown;
        skillReadmeHashes?: unknown;
        keptReadmeDirs?: unknown;
      } | null;
      const kept = stringList(gen?.keptReadmeDirs);
      const written = gen?.written;
      if (!Array.isArray(written)) continue;
      // Keyed by skill id and target dir rather than carried on each `written[]` element:
      // that array round-trips through a `jsonb` column, which normalises object key order, so a
      // hash nested there could not be kept last where the summariser's slice cuts.
      const skillHashes = hashTable(gen?.skillHashes);
      const subSkillHashes = nestedHashTable(gen?.skillSubSkillHashes);
      const readmeHashes = hashTable(gen?.skillReadmeHashes);
      for (const skill of written) {
        const row = skill as {
          id?: unknown;
          mirroredDirs?: unknown;
          subSkillSlugs?: unknown;
        } | null;
        if (!Array.isArray(row?.mirroredDirs)) continue;
        for (const value of row.mirroredDirs) {
          const dir = claimDir(value);
          if (dir === null) continue;
          // A generated skill is a DIRECTORY, so the entry is the id — and what 09_5 puts INSIDE
          // it is claimed file by file, which is what stops the sweep treating the whole
          // directory as ours: a `NOTES.md` a person left beside `SKILL.md` is theirs, and a
          // claimed directory with deeper claims is walked rather than removed whole. The
          // sub-skill SLUGS are named for the same reason one level further down; an output
          // written before they were recorded claims the directory alone, so its contents are
          // moved aside rather than deleted.
          if (typeof row.id === 'string') {
            const skillDir = `${dir}/${row.id}`;
            // The DIRECTORY has no content, so it is claimed without a hash, always.
            entries.set(skillDir, null);
            // One hash serves every mirror: 09_5 renders SKILL.md above its target-dir loop and
            // the renderer takes no directory, so each mirror holds identical bytes.
            entries.set(`${skillDir}/SKILL.md`, skillHashes[row.id] ?? null);
            // `sub-skills` is claimed ONLY when the slugs inside it were recorded, and the hashes
            // never gate it. A directory claimed with nothing named inside reads as wholly ours —
            // `hasDeeperClaims` is false — so a file the user put there would be deleted rather
            // than moved aside. An output written before the slugs existed therefore has it
            // quarantined whole, and one recording slugs but no hashes keeps exactly the claim it
            // has always had.
            if (Array.isArray(row.subSkillSlugs) && row.subSkillSlugs.length > 0) {
              entries.set(`${skillDir}/sub-skills`, null);
              const subHashes = subSkillHashes[row.id] ?? {};
              for (const slug of row.subSkillSlugs) {
                if (typeof slug === 'string')
                  entries.set(`${skillDir}/sub-skills/${slug}.md`, subHashes[slug] ?? null);
              }
            }
          }
          // The index beside them is rebuilt from the cumulative set on every pass and is Haive's
          // too — unclaimed, it would be quarantined out of the directory it describes. Its hash
          // is per DIR, because the render interpolates the directory it is written into.
          if (kept.includes(dir)) entries.delete(`${dir}/README.md`);
          else entries.set(`${dir}/README.md`, readmeHashes[dir] ?? null);
        }
      }
    }
  }

  // The live rows put a directory IN SCOPE — an upgrade writes through them, and they are all a
  // repo whose step payloads predate these fields has — but they never claim an entry on their
  // own. `recordOnboardingArtifacts` inserts one row per manifest RENDERING without consulting
  // `wroteFiles`, so a pre-existing user file that apply SKIPPED has a row too, whose
  // `writtenHash` names bytes Haive wrote, or a render that file never held. That is why the
  // entry-level claim for a row is the hash check in `resetOnboardingArtifacts`, not this.
  for (const row of artifacts) {
    for (const spec of catalog) {
      if (row.diskPath.startsWith(`${spec.dir}/`)) dirs.add(spec.dir);
    }
  }
  return { dirs, entries };
}

/** `.haive/` is the git-excluded dir; only this one file in it is onboarding's. */
const INSTALL_MANIFEST_PATH = '.haive/install.json';
const ONBOARDING_RESET_FILES = [
  '.ripgreprc',
  INSTALL_MANIFEST_PATH,
  `${PROJECT_STATE_DIR}/format.json`,
  `${PROJECT_STATE_DIR}/project/render.json`,
  `${PROJECT_STATE_DIR}/project/environment.json`,
];

/** What the record files above leave behind, and removed only once empty: a file somebody put
 *  beside the record keeps the directory it is in. */
const ONBOARDING_RESET_EMPTY_DIRS = [
  `${PROJECT_STATE_DIR}/project`,
  `${PROJECT_STATE_DIR}/artifacts`,
  `${PROJECT_STATE_DIR}/bundles`,
  `${PROJECT_STATE_DIR}/settings`,
  `${PROJECT_STATE_DIR}/cli`,
  PROJECT_STATE_DIR,
];

/** The one directory swept entry by entry rather than removed whole: `.claude` holds Haive's
 *  workflow config, commands and review files beside things Haive must not take back. */
const ONBOARDING_SWEEP_DIR = '.claude';

/** rtk's two settings files. Haive writes them, but `writeIfAllowed` SKIPS a file that already
 *  exists (`07-generate-files.ts:789`), so the one on disk may be the user's own — a stored
 *  `written_hash` is the only evidence either way, so provenance decides per file. */
const ONBOARDING_SETTINGS_FILES = RTK_SETTINGS_PATHS;

/** Kept by a sweep although it sits in a directory Haive otherwise owns: `mcp_settings.json` is
 *  created once and never rewritten (`isUserOwnedAfterWrite`). The sweep preserves every
 *  `*-legacy` entry because the quarantine directories hold agents and skills moved aside. */
function keptSweepReason(name: string): string | null {
  if (name === 'mcp_settings.json') return 'user-owned after its first write';
  // Neither label says where the entries came from: 07 moves aside agents it does not manage, when
  // the user asks for that, and a reset moves aside whatever it cannot claim, whenever it appeared.
  if (name === 'agents-legacy') return 'quarantined agents';
  if (name === 'skills-legacy') return 'quarantined skills';
  if (name.endsWith('-legacy')) return 'kept because the name ends in -legacy';
  return null;
}

const ONBOARDING_RULES_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];

/** Remove Haive's own marker regions from one rules file, reporting what that did to it.
 *
 *  `null` means there is nothing here, which replaces the caller's `pathExists` probe: that probe
 *  FOLLOWED a link, so a rules file pointing out of the tree had its TARGET rewritten by the
 *  reset, and it read a dangling link as absent. Strict, so a link THROWS and the caller records
 *  it per item — an in-tree target is still handled on its own iteration of the same loop. */
export async function stripHaiveContent(
  root: string,
  rel: string,
): Promise<{ changed: boolean; deleted: boolean } | null> {
  const read = await readFileNoFollow(root, rel, { strict: true });
  if (read === null) return null;
  const strict = decodeUtf8Strict(read.data);
  const content = strict ?? read.data.toString('utf8');
  let next = content;
  for (const [start, end] of HAIVE_REGION_MARKERS) {
    while (true) {
      const s = next.indexOf(start);
      if (s < 0) break;
      const e = next.indexOf(end, s);
      if (e < 0) break;
      next = next.slice(0, s) + next.slice(e + end.length);
    }
  }
  next = next.replace(/^@AGENTS\.md\s*$/gm, '');
  const cleaned = next.replace(/\n{3,}/g, '\n\n').trim();
  if (cleaned === content.trim()) return { changed: false, deleted: false };
  // Written back, a byte that is not UTF-8 would become U+FFFD.
  if (strict === null) throw new NotUtf8Error(rel);
  if (cleaned.length === 0) {
    await removeNoFollow(root, rel);
    return { changed: true, deleted: true };
  }
  await writeFileNoFollow(root, rel, cleaned + '\n');
  return { changed: true, deleted: false };
}

export interface OnboardingResetOutcome {
  removed: string[];
  cleaned: string[];
  /** What the reset left alone, and why. Kept files and refused links share this channel. */
  skipped: Array<{ path: string; reason: string }>;
  /** Moved to the `<dir>-legacy` sibling instead of being deleted with the directory. */
  quarantined: Array<{ from: string; to: string; reason?: 'edited' }>;
}

/**
 * How a per-item failure inside the walk is dispositioned.
 *
 * `null` means it is NOT the walk's to absorb — a `TypeError` is a bug and must reach the caller.
 * Everything else becomes a `skipped` entry, because a refusal is a per-item outcome and an IO
 * failure is one for exactly the same reason: one bad entry must not discard the twenty beside it.
 * Letting an IO error out aborts the route BEFORE the caller supersedes the artifact rows and
 * stamps the epoch, which leaves files deleted, rows live and no epoch.
 *
 * Containment is tested FIRST and that order is load-bearing: `PathContainmentError.code` is the
 * string `EPATHCONTAINMENT`, so `errno` answers for it too and a reversed order would report every
 * refused link as an IO failure — which would then trip the empty-walk floor below.
 *
 * Pure and exported so the branch is unit-testable. The alternative is a fixture that chmods a
 * directory, and that silently proves nothing wherever the tests run as root.
 */
export function classifyResetFailure(err: unknown): { reason: string; io: boolean } | null {
  if (isPathContainmentError(err)) return { reason: err.reason, io: false };
  if (isNotUtf8Error(err)) return { reason: 'not valid UTF-8', io: false };
  const code = errno(err);
  if (code === undefined) return null;
  // A file that could not be moved back had been found and moved, so it is no sign the walk
  // could not read the tree, and it never trips the empty-walk floor.
  if (err instanceof ParkedFileError) {
    return { reason: `${code}; the file is now at ${err.parkedAt}`, io: false };
  }
  return { reason: code, io: true };
}

/** A `Database` or the transaction handle its callback receives. The reset's two closing writes
 *  run inside one transaction, so the helper between them has to accept either. Mirrors the alias
 *  in `lib/cancel-task.ts` and `routes/tasks/steps.ts`; a tx handle is NOT assignable from
 *  `Database`, so the union is required rather than cosmetic. */
type ResetDbOrTx =
  ReturnType<typeof getDb> | Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0];

/**
 * Which artifact rows a reset must leave live, given the paths it left alone.
 *
 * `skipped` names what the reset did not take, and some of those are DIRECTORIES: a `.claude`
 * sweep that could not read `plugins/` reports the parent, while the rows underneath it are at
 * `.claude/plugins/drupal-php-lsp/<file>`. Matching `disk_path` exactly therefore retires rows for
 * files that are still on disk, which is the bug this pair of functions exists to prevent — one
 * level down.
 *
 * Expanded in JS against the rows the caller already loaded rather than with a SQL `LIKE`: a
 * prefix pattern would have to escape `_` and `%`, and `KB_DIR` really is
 * `.haive-data/knowledge_base`. Comparing whole segments cannot over-match.
 */
export function resolveKeptArtifactPaths(
  livePaths: string[],
  skippedPaths: string[],
  /** Every path this walk VACATED — unlinked, or moved aside by the quarantine. A recursive
   *  delete that removed some children and then failed reports only its PARENT as skipped, so the
   *  prefix rule below would otherwise keep rows for files that are already gone — and nothing
   *  downstream reads disk to notice: `GET /repos/:id/upgrade-status` answers from the ROWS, so a
   *  stale live row reports a reset file as installed and offers to manage it. Vacating is the
   *  stronger fact, so it wins over the parent's skip. A rename counts because the row names the
   *  ORIGINAL path, which is empty afterwards either way. */
  vacatedPaths: ReadonlySet<string> = new Set(),
): string[] {
  if (skippedPaths.length === 0) return [];
  // A vacated DIRECTORY takes its descendants with it: the quarantine moves an unclaimed
  // directory wholesale and records only its own path, so an exact match would preserve the rows
  // for every file inside it — each naming a path that is now empty. Prefix-matched on whole
  // segments, the same rule the keep test below uses, so the two cannot disagree about what
  // "inside" means. It cannot over-exclude: a directory only enters the set once it is gone, and
  // a partial recursive delete never records the parent because its own rmdir failed.
  const isVacated = (candidate: string): boolean => {
    for (const vacated of vacatedPaths) {
      if (candidate === vacated || candidate.startsWith(`${vacated}/`)) return true;
    }
    return false;
  };
  const kept = new Set<string>();
  for (const path of livePaths) {
    if (isVacated(path)) continue;
    for (const skip of skippedPaths) {
      if (path === skip || path.startsWith(`${skip}/`)) {
        kept.add(path);
        break;
      }
    }
  }
  return [...kept];
}

/**
 * Drop from `kept` the paths that are CONFIDENTLY absent from disk.
 *
 * `resolveKeptArtifactPaths` answers from what this walk did, so it cannot see a file that was
 * already missing before the reset ran — a generated file the user deleted by hand, whose row is
 * still live. Preserving that row under a skipped ancestor leaves `upgrade-status`, which answers
 * from the rows, reporting an absent file as installed.
 *
 * `strict: true` is load-bearing rather than tidy. Under it `lstatNoFollow` returns null ONLY for
 * an absent errno and THROWS for anything else, so an IO failure — likely here, since the reason
 * this path runs at all is that the walk hit one — cannot masquerade as absence and retire the
 * row of a file that is merely unreadable. Only a confident absence drops a row; every other
 * answer keeps it, which is the direction that loses nothing.
 */
export async function dropAbsentKeptPaths(root: string, kept: string[]): Promise<string[]> {
  const present: string[] = [];
  for (const rel of kept) {
    const found = await lstatNoFollow(root, rel, { strict: true }).catch(() => 'unknown' as const);
    if (found === null) continue;
    present.push(rel);
  }
  return present;
}

/**
 * Retire the artifact rows a reset invalidated, and only those.
 *
 * `keptPaths` is what the reset LEFT ALONE — kept files, refused links, and anything an IO error
 * stopped it reaching. Their rows stay live, and that is the point: a partial reset used to
 * supersede everything, which dropped the `written_hash` that was the only evidence Haive wrote
 * the surviving file. With the epoch also excluding the old step provenance, no later reset could
 * claim it — the file stayed on disk for good, and `writeIfAllowed` skips an existing file, so a
 * re-onboarding never refreshed it either. A live row beside a file that is still there is simply
 * true.
 *
 * Safe against the `(repository_id, disk_path) WHERE superseded_at IS NULL` unique index because
 * `12-post-onboarding` supersedes the paths it is about to insert before inserting them, the same
 * defensive shape `02-upgrade-apply` uses.
 *
 * Exported for the live-DB smoke: this is a WHERE clause, and the unit suite runs against no
 * database, so dropping the `notInArray` fails nothing there.
 */
export async function supersedeResetArtifacts(
  db: ResetDbOrTx,
  repositoryId: string,
  keptPaths: string[],
  /** The ids of the live rows as they were BEFORE the walk. Scoping to them is what stops the
   *  reset retiring rows it never looked at: task creation does not honour the root claim, so a
   *  new onboarding run can reach `12-post-onboarding` while a long walk is still going and write
   *  rows that postdate `onboarding_reset_at`. Those belong to the NEW epoch — retiring them
   *  would leave a freshly onboarded tree with no provenance at all. Omitted keeps the previous
   *  repository-wide behaviour, which the smoke relies on. */
  liveIds?: string[],
): Promise<void> {
  // Nothing was live when we looked, so there is nothing of OURS to retire.
  if (liveIds !== undefined && liveIds.length === 0) return;
  await db
    .update(schema.onboardingArtifacts)
    .set({ supersededAt: new Date() })
    .where(
      and(
        eq(schema.onboardingArtifacts.repositoryId, repositoryId),
        isNull(schema.onboardingArtifacts.supersededAt),
        ...(liveIds !== undefined ? [inArray(schema.onboardingArtifacts.id, liveIds)] : []),
        // Spelled out rather than leaning on what `notInArray` does with an empty list. MEASURED,
        // drizzle renders that harmlessly today and the blanket retire still happens — a mutant
        // removing this branch kills no test — but "retire everything" is the behaviour this line
        // is responsible for, and it should not rest on a library edge case nothing asserts.
        ...(keptPaths.length > 0
          ? [notInArray(schema.onboardingArtifacts.diskPath, keptPaths)]
          : []),
      ),
    );
}

/**
 * May a swept directory be removed WHOLE?
 *
 * `left` counts what could not be moved to the `-legacy` sibling, so zero normally means nothing
 * of the user's is in there. It means that only if the sweep RAN, though: an IO failure leaves
 * the count at its initial zero, and removing on it deletes the files the quarantine exists to
 * move out of the way — the one outcome this whole branch is built to avoid.
 *
 * A REFUSAL is not the same and must still remove. It means the directory is a LINK, which
 * `readdirNoFollow` rejects before the sweep starts; the removal then takes the link itself
 * rather than walking through it, which is the intended handling of a linked directory.
 *
 * Pure and exported because the difference between those two is a single operator that no
 * fixture can reach: a containment refusal is handled INSIDE the sweep, and a genuine `EIO`
 * cannot be provoked from a temp directory. A test that tried would prove only its own setup.
 */
export function mayRemoveSweptDirWhole(sweep: 'ok' | 'refused' | 'io', left: number): boolean {
  return sweep !== 'io' && left === 0;
}

/**
 * How many entries a nested sweep must be treated as having LEFT BEHIND.
 *
 * A count of zero means "nothing of the user's is in there" only when the sweep ran to the end.
 * Anything absorbed — an unreadable directory, an entry that turned into a link between the
 * listing and the walk — leaves the count at whatever it had reached, and the caller adds it to
 * its own total to decide whether the PARENT may be removed whole. So an unfinished sweep must
 * report a survivor, or `.claude` is deleted with the user's plugins inside it.
 *
 * Both non-`ok` outcomes count here, unlike `mayRemoveSweptDirWhole`, and the difference is which
 * directory is at stake: there the refused path IS the removal target and removing the link is
 * the right answer, while here it is a CHILD whose parent would be taken with it.
 */
export function sweepSurvivors(outcome: 'ok' | 'refused' | 'io', left: number): number {
  return outcome === 'ok' ? left : left + 1;
}

/**
 * Did this walk do nothing at all, having failed to read the tree?
 *
 * The caller supersedes every artifact row and stamps `onboarding_reset_at` on what the walk
 * returns, and doing that over an INTACT tree is unrecoverable: the epoch excludes every prior
 * step row from `loadProvenanceSteps` for good, so the next reset can claim nothing, removes
 * nothing and keeps everything — with the repository still reading `onboarded`, because
 * `resolveOnboardingVerdict` also ORs `hasCompleted`. Today's torn state self-heals by comparison;
 * a live row whose file is gone simply fails `artifactMatchesDisk`.
 *
 * Keyed on an IO failure HAVING OCCURRED, never on "nothing was removed": a second reset over an
 * already-clean tree also removes nothing, and must stay the no-op it has always been.
 */
export function resetTouchedNothing(
  outcome: Pick<OnboardingResetOutcome, 'removed' | 'cleaned' | 'quarantined'>,
  ioFailures: number,
  /** Recursive removals that ended in an IO failure. A recursive delete unlinks descendants as
   *  it walks, so one that threw part-way has ALREADY modified the tree while appending nothing
   *  to `removed` — the push happens only after `removeNoFollow` returns. Reading the completed
   *  arrays as proof the tree is intact is then wrong in the one direction that cannot be
   *  recovered: the route would abort without superseding, leaving live rows naming deleted
   *  files and `onboarded_at` set over a half-removed tree. */
  partialRemovals: number,
): boolean {
  return (
    ioFailures > 0 &&
    partialRemovals === 0 &&
    outcome.removed.length === 0 &&
    outcome.cleaned.length === 0 &&
    outcome.quarantined.length === 0
  );
}

/** Why a path was, or was not, established as Haive's.
 *
 *  `edited` and `unrecorded` are both "not ours" and lead to the same disposition — the file
 *  survives. They differ only in what the reset TELLS the person, which is the point: a generated
 *  file someone has changed and a file Haive never wrote are different facts, and a reset that
 *  reports them identically can never be tuned, because nobody can tell a genuine edit from a
 *  commit hook that reformatted what Haive wrote. */
type ClaimVerdict = 'ours' | 'edited' | 'unrecorded';

/** The `skipped` reason for a claim that did not hold. The settings pass has distinguished these
 *  two since it shipped (`ONBOARDING_SETTINGS_FILES`); the sweeps reported only the second, for
 *  both. */
const claimRefusalReason = (verdict: Exclude<ClaimVerdict, 'ours'>): string =>
  verdict === 'edited' ? 'edited since Haive wrote it' : 'no record that Haive wrote it';

/** What the caller could establish about what Haive wrote here. Every field is evidence, not
 *  policy: the reset removes what it covers and keeps what it does not. */
export interface OnboardingResetProvenance {
  /** `written_hash` of every LIVE `onboarding_artifacts` row, by disk path. */
  writtenHashes: ReadonlyMap<string, string>;
  /** Catalog agents/skills directories Haive wrote to for this repository. */
  haiveDirs: ReadonlySet<string>;
  /** `<dir>/<name>` entries inside those directories that Haive wrote, each mapped to the
   *  `normalizeContent`-hash of the bytes it wrote there, or null where no hash was recorded — a
   *  directory, a generator that records none, or an output written before hashes existed.
   *  Anything else in one is the user's — the quarantine default is OFF
   *  (`07-generate-files.ts:762`), so their own definitions legitimately sit beside ours.
   *
   *  A null is a claim with no evidence behind it and is honoured as one, which is what keeps
   *  every pre-existing step output behaving exactly as it did. A hash is the evidence that a
   *  file still holds what Haive put there — see `claimSatisfied`. */
  haiveEntries: ReadonlyMap<string, string | null>;
  /** The sources of the bundle descriptors the record holds: the sync base's and the local bundles'. */
  bundleSources?: readonly string[];
  /** The names of the settings files the sync base holds, beside the ones this release writes. */
  settingNames?: readonly string[];
  /** CLI member files named by the valid current explicit context or the recorded sync base. */
  cliNames?: readonly string[];
  /** The disk paths of the repository's SUPERSEDED ledger rows that name git data. An earlier
   *  release recorded a row there and wrote a claim file for it; `supersedeGitDataArtifacts` retires
   *  such a row at boot, so no live row names that file and `writtenHashes` no longer lists it.
   *  Only the claim file is taken back. These paths never reach `writtenHashes`, which decides what
   *  a FILE claim is. */
  supersededGitDataPaths?: readonly string[];
  /** The paths of the sync base's claims that name git data. An earlier release (a teammate's)
   *  wrote the claim file; the sync read it in as no claim and never made a ledger row, so no row,
   *  live or retired, names it. Only the claim file is taken back. These paths never reach
   *  `writtenHashes`, which decides what a FILE claim is. */
  baseGitDataPaths?: readonly string[];
}

/**
 * Take back what onboarding wrote to a repository, and nothing else.
 *
 * `writtenHashes` is the only evidence that a file Haive CAN write is one it DID write, and it
 * decides the settings files (see `ONBOARDING_SETTINGS_FILES`). `haiveDirs` decides which
 * per-CLI directories are in scope at all, and `haiveEntries` which of their contents are ours;
 * an entry in neither is MOVED to the `-legacy` sibling rather than deleted with the directory.
 * Everything else is decided by location.
 *
 * Exported beside `stripHaiveContent` so the filesystem half is testable without a request: the
 * route adds only the row reads and the DB writes around it.
 */
export async function resetOnboardingArtifacts(
  root: string,
  provenance: OnboardingResetProvenance,
  options: { claimSweepLimits?: ProjectStateLimits } = {},
  // `vacatedPaths` is deliberately NOT part of `OnboardingResetOutcome`: that interface is the
  // JSON the route returns, and this set exists to retire rows, not to be read by a person.
): Promise<OnboardingResetOutcome & { vacatedPaths: Set<string> }> {
  const { writtenHashes, haiveDirs, haiveEntries } = provenance;
  const claimSweepLimits = options.claimSweepLimits ?? PROJECT_STATE_LIMITS;
  const removed: string[] = [];
  const cleaned: string[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  const quarantined: Array<{ from: string; to: string; reason?: 'edited' }> = [];
  /** Skips caused by an IO failure rather than by policy. Only these make an empty walk a
   *  failure — a second reset over an already-clean tree also removes nothing and is a no-op. */
  let ioFailures = 0;
  /** Recursive removals that failed part-way, and have therefore already modified the tree
   *  without recording anything. See `resetTouchedNothing`. */
  let partialRemovals = 0;
  /** Every path this walk VACATED: unlinked by `remove()`, deleted directly by the settings
   *  pass, or moved aside by the quarantine. `removed` holds only the top-level targets that
   *  returned, so it cannot answer which descendants a failed recursive delete took with it. */
  const vacatedPaths = new Set<string>();

  // A refusal is a per-item outcome, not a floor: one linked directory must not discard the
  // removal of the twenty beside it, and the reset says what it left alone instead of reporting
  // a clean run over a path it never touched.
  /**
   * What the guard absorbed, for the callers whose next step depends on it.
   *
   * `refused` and `io` are NOT interchangeable here. A containment refusal usually means the
   * thing is a LINK, which is a complete answer about it — a linked directory is still removed,
   * as a link. An IO failure means the work did not finish, and anything inferred from how far
   * it got is wrong. Most callers ignore this: a refused removal is simply not removed, and is
   * already reported.
   */
  const guard = async (rel: string, run: () => Promise<void>): Promise<'ok' | 'refused' | 'io'> => {
    try {
      await run();
      return 'ok';
    } catch (err) {
      const verdict = classifyResetFailure(err);
      if (verdict === null) throw err;
      if (verdict.io) ioFailures += 1;
      skipped.push({ path: rel, reason: verdict.reason });
      return verdict.io ? 'io' : 'refused';
    }
  };
  // `repairPermissions` on every item, as the whole-`.claude` removal this replaced had: it fires
  // only on EACCES/EPERM and only adds +0700 to the parent it already holds open, and a sweep of
  // entries must not fail where a removal of the directory around them succeeded.
  /** Ignored by most callers: a refused item is simply not removed, and is already reported. */
  const remove = async (rel: string, recursive: boolean): Promise<'ok' | 'refused' | 'io'> => {
    // Set by the primitive on each entry it actually unlinks. "The call threw" and "the tree
    // changed" are INDEPENDENT: `walkDir`, the leaf `lstat` and `removeChild`'s own `open` all
    // raise before the first unlink, so counting every failed recursive call as partial progress
    // stamps the epoch over an intact tree — unrecoverable, and the mirror of the bug that made
    // this counter necessary in the first place.
    let unlinkedAny = false;
    const verdict = await guard(rel, async () => {
      // The return value replaces a `pathExists` probe, and is strictly better evidence: the probe
      // could pass and the entry be gone — or replaced by a link — before the delete ran.
      if (
        await removeNoFollow(root, rel, {
          recursive,
          repairPermissions: true,
          onRemoved: (removedRel) => {
            unlinkedAny = true;
            // Recorded per DESCENDANT, not just for the path asked about: a recursive delete that
            // failed part-way reports only its parent as skipped, and the rows for what it did
            // remove must still be retired.
            vacatedPaths.add(removedRel);
          },
        })
      ) {
        removed.push(rel);
      }
    });
    // A recursive delete unlinks as it walks, so one that failed AFTER unlinking something has
    // already changed the tree while `removed` stays empty — the push happens only on return.
    if (recursive && verdict === 'io' && unlinkedAny) partialRemovals += 1;
    return verdict;
  };

  /** Remove a file only while it still holds bytes one of `hashes` names, judged on the inode it
   *  takes: a save landing after the verdict was read is a new file, and is kept. Answers whether
   *  the file stayed, so the directory around it is not removed with it. */
  const removeIfStillHashed = async (rel: string, hashes: readonly string[]): Promise<boolean> => {
    let stayed = true;
    await guard(rel, async () => {
      const result = await removeFileIfNoFollow(
        root,
        rel,
        (data) => {
          const text = decodeUtf8Strict(data);
          return text !== null && hashes.includes(sha256Hex(normalizeContent(text)));
        },
        { maxBytes: MAX_FILE_CONTENT_BYTES, repairPermissions: true },
      );
      // A save that took the name back while the old file was judged is the person's file.
      // An unreadable name after the unlink is reported as skipped, but the tree already changed.
      const retaken =
        result === 'removed' &&
        (await lstatNoFollow(root, rel, { rethrow: RESOURCE_LIMITS }).catch((err: unknown) => {
          partialRemovals += 1;
          throw err;
        })) !== null;
      if (result === 'removed' && !retaken) {
        removed.push(rel);
        vacatedPaths.add(rel);
      } else if (result === 'kept' || retaken) {
        skipped.push({ path: rel, reason: claimRefusalReason('edited') });
      }
      stayed = result === 'kept' || retaken;
    });
    return stayed;
  };

  /** A file `claimSatisfied` found ours, removed against the hashes that could have made it so. A
   *  claim with no hash behind it is taken by its path, the window this cannot close. */
  const removeClaimedFile = async (rel: string): Promise<boolean> => {
    const recorded = haiveEntries.get(rel);
    const hashes = [writtenHashes.get(rel), typeof recorded === 'string' ? recorded : undefined];
    const known = hashes.filter((hash): hash is string => hash !== undefined);
    if (known.length === 0) return (await remove(rel, false)) !== 'ok';
    return removeIfStillHashed(rel, known);
  };

  const readClaimed = (rel: string) =>
    readFileNoFollow(root, rel, { maxBytes: MAX_FILE_CONTENT_BYTES, strict: true });
  /** A whole read's normalised hash. None for a read the cap cut: its opening can normalise to a
   *  render the whole file is not. */
  const wholeHash = (read: ReadResult | null): string | null => {
    const text = read === null || read.truncated ? null : decodeUtf8Strict(read.data);
    return text === null ? null : sha256Hex(normalizeContent(text));
  };

  // Settings first, so one the sweep must keep has its verdict before the sweep reaches it, and
  // one it may take is already gone from the listing.
  for (const rel of ONBOARDING_SETTINGS_FILES) {
    await guard(rel, async () => {
      const read = await readClaimed(rel);
      if (read === null) return;
      const written = writtenHashes.get(rel);
      if (written !== undefined && written === wholeHash(read)) {
        await removeIfStillHashed(rel, [written]);
        return;
      }
      skipped.push({
        path: rel,
        reason:
          written === undefined
            ? 'not recorded as written by Haive'
            : 'edited since Haive wrote it',
      });
    });
  }

  /** Whether this exact path is Haive's, by the strongest evidence available for it.
   *
   *  Two independent records can say what Haive wrote here — a live artifact row, and the hash
   *  the writing STEP recorded — and they are CO-EQUAL. Either one matching the bytes on disk
   *  settles it, because neither can match by accident: a row's hash is the rendering Haive
   *  produced, and a step hash exists only for a path that step actually wrote (`writeIfAllowed`
   *  SKIPS a pre-existing file and records nothing for it, which is what makes a step hash proof
   *  of authorship rather than of rendering — do not "fix" the skip path to record one).
   *
   *  They are NOT a precedence chain, and the case that forces it is real: 07 renders the agents
   *  index through `resolveAgents`, which substitutes `stubCustomAgent` for an accepted id it
   *  cannot resolve, while the manifest renders it through `resolveAgentsForIndex`, which DROPS
   *  that id. Different table, so the `agents-index` row can never match the README 07 actually
   *  wrote, and a row-wins rule quarantines that file out of a directory Haive indisputably owns.
   *
   *  What the row IS needed for is the upgrade: `02-upgrade-apply` rewrites a file and inserts a
   *  row carrying the NEW hash while 07's step hash still names pre-upgrade bytes. So a
   *  step-hash-wins rule would quarantine every upgraded repository's own files. Asking both is
   *  what serves each case.
   *
   *  A claim with no hash behind it at all is honoured on the path alone, exactly as it was
   *  before hashes existed — that is every pre-existing step output, and the reason this needed
   *  no backfill. */
  const claimSatisfied = async (rel: string): Promise<ClaimVerdict> => {
    const recorded = haiveEntries.get(rel);
    const stepHash = typeof recorded === 'string' ? recorded : null;
    const claimedByStep = haiveEntries.has(rel);
    if (await artifactMatchesDisk(rel)) return 'ours';
    if (stepHash !== null && (await stepHashMatches(rel, stepHash))) return 'ours';

    // `edited` is a claim about AUTHORSHIP and is only ever made where authorship is PROVEN.
    // A step hash is proof on its own — it exists only for a path that step wrote. A row is not:
    // `recordOnboardingArtifacts` inserts one per manifest RENDERING, so a file apply SKIPPED
    // carries a row too, whose `writtenHash` can be a render that file never held. A row that no
    // longer matches is therefore two different stories — "Haive wrote it and you changed it" and
    // "this was always yours" — and only the step record separates them.
    if (stepHash !== null) return 'edited';
    if (claimedByStep && writtenHashes.has(rel)) return 'edited';

    // Claimed, but by a record that never carried a hash — a directory, a generator that records
    // none, or an output written before they existed. A row with nothing to corroborate it does
    // not make the file ours, exactly as before.
    if (writtenHashes.has(rel)) return 'unrecorded';
    return claimedByStep ? 'ours' : 'unrecorded';
  };

  /** Whether the bytes on disk are still the ones the writing step recorded. Same normalisation
   *  as the row check, or the two records would disagree about identical files. */
  const stepHashMatches = async (rel: string, hash: string): Promise<boolean> =>
    wholeHash(await readClaimed(rel).catch(() => null)) === hash;

  /** Whether a live artifact row covers this entry AND the bytes on disk are still the ones it
   *  recorded. A row on its own is not evidence: `recordOnboardingArtifacts` inserts one per
   *  manifest RENDERING without consulting `wroteFiles`, so a pre-existing user file that apply
   *  SKIPPED carries a row too, whose `writtenHash` can be a render that file never held. The
   *  same test the settings files use, for the same reason. A row deeper than the entry (a bundle
   *  skill's `<dir>/<id>/SKILL.md`) verifies the directory that contains it. */
  const artifactMatchesDisk = async (entry: string): Promise<boolean> => {
    for (const [diskPath, hash] of writtenHashes) {
      if (diskPath !== entry && !diskPath.startsWith(`${entry}/`)) continue;
      if (wholeHash(await readClaimed(diskPath).catch(() => null)) === hash) return true;
    }
    return false;
  };

  /** Move out what this directory holds that Haive cannot claim, so the removal after it takes
   *  only ours. 07's own mechanism and its own destination (`unmanagedAgentsDir`), because the
   *  quarantine checkbox defaults OFF: a definition the user wrote by hand legitimately sits in
   *  an agents dir beside ours, and there is no way to tell it from an old leftover. `noReplace`
   *  so a name already quarantined by an earlier run is never clobbered — which of the two a
   *  person wants is not ours to decide. */
  /** Whether anything claimed lives BENEATH this path, which is what decides a claimed directory
   *  is walked rather than taken whole: `<skills>/<id>` is ours AND holds `SKILL.md` and
   *  `sub-skills`, so a `NOTES.md` a person left beside them must still be moved out. A claimed
   *  directory with no deeper claims (`sub-skills` itself) is Haive's wholesale.
   *
   *  BOTH claim sources are asked. A directory on an upgraded or legacy repo can be claimed by a
   *  row alone (`<skills>/<id>/SKILL.md` verifying by hash), and reading only the step-recorded
   *  entries said "nothing below" for exactly those — so the walk was skipped and the file beside
   *  the matched artifact was deleted rather than moved. */
  const hasDeeperClaims = (rel: string): boolean => {
    const prefix = `${rel}/`;
    for (const entry of haiveEntries.keys()) if (entry.startsWith(prefix)) return true;
    for (const diskPath of writtenHashes.keys()) if (diskPath.startsWith(prefix)) return true;
    return false;
  };

  const quarantineForeign = async (
    dir: string,
    /** Where a moved entry goes. Fixed at the top level, so a descendant keeps its shape under
     *  the one `-legacy` sibling rather than growing a second one inside the tree. */
    legacyDir: string = unmanagedAgentsDir(dir),
  ): Promise<{ left: number; ours: Array<{ rel: string; isDir: boolean }> }> => {
    const entries = await readdirNoFollow(root, dir, { strict: true });
    const ours: Array<{ rel: string; isDir: boolean }> = [];
    if (entries === null) return { left: 0, ours };
    let left = 0;
    for (const entry of entries) {
      const from = `${dir}/${entry.name}`;
      // A claim names a FILE unless something inside it is named too — that is the invariant
      // `hasDeeperClaims` rests on. So a DIRECTORY standing where a claimed file was is not the
      // file Haive wrote: someone replaced it, and it is moved aside rather than removed with
      // everything in it.
      // Only a REGULAR FILE satisfies a file claim. A directory was round 13; a SYMLINK is the
      // same story — a person replaced the generated file with a link of their own, and
      // removing it unlinks something Haive never wrote.
      const verdict = await claimSatisfied(from);
      const claimed =
        verdict === 'ours' && (entry.isFile() || (entry.isDirectory() && hasDeeperClaims(from)));
      if (claimed) {
        if (entry.isDirectory()) {
          const inner = await quarantineForeign(from, `${legacyDir}/${entry.name}`);
          left += inner.left;
          // The directory is ours only once nothing of theirs is left in it.
          if (inner.left === 0) ours.push({ rel: from, isDir: true });
          else ours.push(...inner.ours);
          continue;
        }
        ours.push({ rel: from, isDir: false });
        continue;
      }
      const to = `${legacyDir}/${entry.name}`;
      try {
        await renameNoFollow(root, from, to, { noReplace: true, createParents: true });
        // `reason` only where there is something to say: most quarantines are the expected case,
        // a definition the person wrote by hand, and labelling those says nothing. `edited` is
        // the one worth surfacing — Haive generated the file and it does not hold what Haive
        // wrote. Optional, so nothing that renders this list has to change to ignore it.
        quarantined.push(verdict === 'edited' ? { from, to, reason: 'edited' } : { from, to });
        // A move vacates `from` exactly as a delete does. Its row names the ORIGINAL path, so
        // keeping it alive on a parent skip would point a live row at an absent file — the same
        // defect as a deleted descendant, reached by the other way a path can empty.
        vacatedPaths.add(from);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST' && !isPathContainmentError(err)) {
          throw err;
        }
        // The name is taken, or the entry became a link between the listing and the move. Either
        // way it stays where it is, and the directory around it must then NOT be removed whole.
        left += 1;
        skipped.push({
          path: from,
          reason:
            (err as NodeJS.ErrnoException).code === 'EEXIST'
              ? 'already quarantined under that name'
              : (err as { reason: string }).reason,
        });
      }
    }
    return { left, ours };
  };

  /** Remove the claimed leaves under a `.claude` directory Haive wrote INTO but does not own,
   *  and drop the directory once nothing of the user's is left in it. Returns what stayed, so
   *  the caller knows whether `.claude` itself may still go. Nothing is moved here — see the
   *  sweep's note on why `.claude` leaves rather than quarantines. */
  const sweepClaimedChildren = async (dir: string): Promise<number> => {
    let left = 0;
    const outcome = await guard(dir, async () => {
      const children = await readdirNoFollow(root, dir, { strict: true });
      if (children === null) return;
      for (const child of children) {
        const rel = `${dir}/${child.name}`;
        // A directory with anything claimed BELOW it is walked whether or not it is itself
        // claimed: `artifactMatchesDisk` answers true for an ancestor of a matching row, so a
        // row at `<dir>/<ours>/<file>` makes the directory holding it look wholly ours.
        if (child.isDirectory() && hasDeeperClaims(rel)) {
          left += await sweepClaimedChildren(rel);
          continue;
        }
        const verdict = child.isFile() ? await claimSatisfied(rel) : 'unrecorded';
        if (verdict === 'ours') {
          if (await removeClaimedFile(rel)) left += 1;
          continue;
        }
        left += 1;
        skipped.push({ path: rel, reason: claimRefusalReason(verdict) });
      }
      if (left === 0 && (await removeNoFollow(root, dir, { repairPermissions: true }))) {
        removed.push(dir);
      }
    });
    // The caller adds this to its own count and removes `.claude` whole when the total is zero,
    // so a sweep that did not finish must report a survivor rather than its unfinished zero.
    return sweepSurvivors(outcome, left);
  };

  // The legacy RTK.md files outside `.claude`, which no directory pass reaches.
  for (const rel of LEGACY_RTK_MD_PATHS) {
    if (rel.startsWith(`${ONBOARDING_SWEEP_DIR}/`)) continue;
    await guard(rel, async () => {
      const info = await lstatNoFollow(root, rel, { strict: true });
      if (info === null) return;
      const verdict = info.kind === 'file' ? await claimSatisfied(rel) : 'unrecorded';
      if (verdict === 'ours') await removeClaimedFile(rel);
      else skipped.push({ path: rel, reason: claimRefusalReason(verdict) });
    });
  }

  const dirs = onboardingResetDirs(haiveDirs);
  for (const rel of dirs.remove) {
    // KB and learnings are Haive's whole and hold no user definitions, so only the per-CLI dirs
    // are swept first.
    if (!haiveDirs.has(rel)) {
      await remove(rel, true);
      continue;
    }
    let swept = { left: 0, ours: [] as Array<{ rel: string; isDir: boolean }> };
    const sweep = await guard(rel, async () => {
      swept = await quarantineForeign(rel);
    });
    // Something of the user's could not be moved out, so the directory cannot go whole: the
    // entries that ARE ours are removed instead and it stays, holding what was left behind.
    if (mayRemoveSweptDirWhole(sweep, swept.left)) await remove(rel, true);
    else {
      for (const entry of swept.ours) {
        if (entry.isDir) await remove(entry.rel, true);
        else await removeClaimedFile(entry.rel);
      }
    }
  }
  // A candidate Haive cannot be shown to have written is REPORTED, never removed: it is a
  // directory for a CLI this repo never had enabled, so everything in it is the user's.
  for (const rel of dirs.candidates) {
    await guard(rel, async () => {
      if ((await lstatNoFollow(root, rel, { strict: true })) === null) return;
      skipped.push({ path: rel, reason: 'no record that Haive wrote here' });
    });
  }

  // `.claude` is swept entry by entry rather than removed whole — see `keptSweepReason`. Strict,
  // so a linked `.claude` is reported rather than read as an empty directory.
  await guard(ONBOARDING_SWEEP_DIR, async () => {
    const entries = await readdirNoFollow(root, ONBOARDING_SWEEP_DIR, { strict: true });
    if (entries === null) return;
    let kept = 0;
    for (const entry of entries) {
      const rel = `${ONBOARDING_SWEEP_DIR}/${entry.name}`;
      const keep = keptSweepReason(entry.name);
      if (keep !== null) {
        kept += 1;
        skipped.push({ path: rel, reason: keep });
        continue;
      }
      // Still listed means the settings pass kept it, and reported why. The sweep must not
      // overrule that verdict.
      if (ONBOARDING_SETTINGS_FILES.includes(rel)) {
        kept += 1;
        continue;
      }
      // `.claude/agents` and `.claude/skills` are catalog directories: the loop above already
      // ruled on them, so one still here was declined or holds what could not be moved out.
      if (dirs.candidates.includes(rel) || dirs.remove.includes(rel)) {
        kept += 1;
        continue;
      }
      // Only what Haive is known to have written. `.claude` also holds things it never wrote —
      // a person's own `commands/`, `settings.local.json`, hooks — and the removal this replaced
      // took them, which the quarantine everywhere else exists to prevent. They are LEFT rather
      // than moved: `.claude` survives anyway (`mcp_settings.json` is kept), so there is nothing
      // to move them out of the way OF, and a `-legacy` sibling of it would be noise.
      // Haive wrote something BENEATH it — `.claude/plugins/drupal-php-lsp/<file>` under a
      // `plugins/` that also holds plugins the user installed. Removing the directory takes
      // theirs with ours, so it is walked and only the claimed leaves go. Asked BEFORE the
      // claim, because `artifactMatchesDisk` answers true for an ancestor of a matching row and
      // would otherwise make that `plugins/` look wholly ours.
      if (entry.isDirectory() && hasDeeperClaims(rel)) {
        if ((await sweepClaimedChildren(rel)) > 0) kept += 1;
        continue;
      }
      // A claim names a FILE unless something inside it is named too, so anything else standing
      // where a claimed file was — a directory, a symlink someone put there — is not the file
      // Haive wrote.
      // A non-file standing where a claimed file was keeps the ORIGINAL wording: the claim was
      // never consulted, so "edited" would be a verdict nothing reached.
      const verdict = entry.isFile() ? await claimSatisfied(rel) : 'unrecorded';
      if (verdict !== 'ours') {
        kept += 1;
        skipped.push({ path: rel, reason: claimRefusalReason(verdict) });
        continue;
      }
      if (await removeClaimedFile(rel)) kept += 1;
    }
    // Nothing of the user's in it: the directory goes too, as it always did.
    if (kept === 0) await remove(ONBOARDING_SWEEP_DIR, true);
  });

  // `rmdir` only: a directory holding anything at all (a `.codex/config.toml`, an `agents-legacy`)
  // is untouched.
  const removeIfEmpty = (rel: string) =>
    guard(rel, async () => {
      // Only emptiness matters. Never allocate an unbounded second listing after the claim sweep.
      const left = await readdirNoFollow(root, rel, { strict: true, maxEntries: 0 }).catch(
        (err: unknown) => {
          if (errno(err) === 'EDIRENTRYLIMIT') return null;
          throw err;
        },
      );
      if (left !== null && left.length === 0 && (await removeNoFollow(root, rel))) {
        removed.push(rel);
      }
    });

  // A CLI's own dot-dir is not Haive's and is never a removal target, but one the reset has just
  // emptied is left-over scaffolding rather than the user's.
  for (const parent of new Set(dirs.remove.map((rel) => rel.split('/')[0]!))) {
    if (!parent.startsWith('.') || parent === ONBOARDING_SWEEP_DIR) continue;
    await removeIfEmpty(parent);
  }

  // Keep .haive itself out of the empty-parent sweep. Other tasks share it.
  await remove('.haive/kb-kept', true);
  for (const rel of ONBOARDING_RESET_FILES) await remove(rel, false);
  // The claim file of a row retired at a git-data path too, and of a git-data claim only the sync
  // base names: no live row names them.
  for (const diskPath of new Set([
    ...writtenHashes.keys(),
    ...(provenance.supersededGitDataPaths ?? []),
    ...(provenance.baseGitDataPaths ?? []),
  ])) {
    if (isCanonicalRepoPath(diskPath))
      await remove(`${PROJECT_STATE_DIR}/${claimFileName(diskPath)}`, false);
  }
  // A user merge can bring an older release's git-data claim in after the last sync: no
  // ledger row or base names it yet. Judge each file with the codec, independently of the
  // rest of the record (whose format file the reset already removed). No target path in a
  // claim becomes a file-removal claim: only its own artifacts/<hash>.json can go.
  const claimsDir = `${PROJECT_STATE_DIR}/artifacts`;
  await guard(claimsDir, async () => {
    const entries = await readdirNoFollow(root, claimsDir, {
      strict: true,
      maxEntries: claimSweepLimits.maxEntries,
    }).catch((err: unknown) => {
      if (errno(err) !== 'EDIRENTRYLIMIT') throw err;
      const reason = `claim sweep exceeds the ${claimSweepLimits.maxEntries}-entry limit; unlisted claims kept`;
      logger.warn({ path: claimsDir, maxEntries: claimSweepLimits.maxEntries }, reason);
      skipped.push({ path: claimsDir, reason });
      return null;
    });
    let bytes = 0;
    for (const entry of entries ?? []) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const file = `artifacts/${entry.name}`;
      const rel = `${PROJECT_STATE_DIR}/${file}`;
      await guard(rel, async () => {
        const read = await readFileNoFollow(root, rel, {
          strict: true,
          maxBytes: Math.min(claimSweepLimits.maxFileBytes, claimSweepLimits.maxTotalBytes - bytes),
        });
        if (read === null) return;
        bytes += read.data.length;
        if (read.truncated) return;
        const text = decodeUtf8Strict(read.data);
        if (text === null) return;
        const parsed = parseProjectState(
          new Map([
            ['format.json', JSON.stringify({ schemaVersion: PROJECT_STATE_FORMAT })],
            [file, text],
          ]),
        );
        if (!parsed.ok || parsed.gitDataClaims.length !== 1) return;
        // Judge the actual removed inode too: a replacement no longer holding the recognized
        // bytes stays, including a link or non-file installed since the listing.
        const result = await removeFileIfNoFollow(root, rel, (data) => data.equals(read.data), {
          maxBytes: claimSweepLimits.maxFileBytes,
          repairPermissions: true,
        });
        if (result === 'removed') {
          removed.push(rel);
          vacatedPaths.add(rel);
        } else if (result === 'kept') {
          skipped.push({ path: rel, reason: 'claim file changed or was replaced during reset' });
        }
      });
      if (bytes >= claimSweepLimits.maxTotalBytes) {
        const reason = `claim sweep reached the ${claimSweepLimits.maxTotalBytes}-byte limit; remaining claims kept`;
        logger.warn({ path: claimsDir, maxTotalBytes: claimSweepLimits.maxTotalBytes }, reason);
        skipped.push({ path: claimsDir, reason });
        break;
      }
    }
  });
  for (const source of provenance.bundleSources ?? []) {
    await remove(`${PROJECT_STATE_DIR}/${bundleFileName(source)}`, false);
  }
  for (const name of new Set([
    ...PORTABLE_SETTING_NAMES,
    TOOLING_UNIT_NAME,
    ...(provenance.settingNames ?? []),
  ])) {
    await remove(`${PROJECT_STATE_DIR}/${settingFileName(name)}`, false);
  }
  for (const name of new Set(provenance.cliNames ?? [])) {
    if (typeof name === 'string' && isRecordName(name))
      await remove(`${PROJECT_STATE_DIR}/cli/${name}.json`, false);
  }
  for (const rel of ONBOARDING_RESET_EMPTY_DIRS) await removeIfEmpty(rel);

  for (const rel of ONBOARDING_RULES_FILES) {
    await guard(rel, async () => {
      const result = await stripHaiveContent(root, rel);
      if (result === null) return;
      if (result.deleted) removed.push(rel);
      else if (result.changed) cleaned.push(rel);
    });
  }

  if (resetTouchedNothing({ removed, cleaned, quarantined }, ioFailures, partialRemovals)) {
    throw new HttpError(
      500,
      `The repository could not be read, so nothing was reset: ${skipped
        .map((s) => `${s.path} (${s.reason})`)
        .join(', ')}`,
    );
  }

  return { removed, cleaned, skipped, quarantined, vacatedPaths };
}

/**
 * Bind a repository that has no origin to one.
 *
 * A repository created `blank` or by upload has a real `git init` checkout and
 * no remote, so nothing can leave it — including the committed plan snapshot,
 * which is the only way a plan reaches another Haive install. Without this the
 * only route was to delete the repository and re-add it from a URL, which
 * throws away its plan, its tasks and its knowledge base.
 *
 * Runs in the api rather than the worker. Relinking writes git configuration:
 * it moves no HEAD, touches no working tree and rewrites no history, which
 * is the line everything else respects — commit, push and the fast-forward pull
 * all remain worker jobs. The api already shells out (docker-cli, and the
 * read-only git probes behind the plan snapshot) against this same checkout.
 *
 * `source` is left alone on purpose. It records how the repository came to
 * exist, which is still true, and resolvers key on it.
 */
// Keep this route's capability out of the public router's Context contract.
const remoteCheckoutOwners = new WeakMap<object, RootClaimHandle>();
const remoteCheckoutAccess: MiddlewareHandler<AppEnv> = async (c, next) => {
  const db = getDb();
  const id = c.req.param('id')!;
  const userId = c.get('userId');
  const repo = await db.query.repositories.findFirst({
    where: and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)),
    columns: { id: true },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');
  await withAdmittedCheckoutMutation(
    db,
    id,
    userId,
    async (owner) => {
      remoteCheckoutOwners.set(c, owner);
      try {
        await next();
      } finally {
        remoteCheckoutOwners.delete(c);
      }
    },
    'repair',
  );
};

repoRoutes.post('/:id/remote', remoteCheckoutAccess, async (c) => {
  const checkoutOwner = remoteCheckoutOwners.get(c);
  if (!checkoutOwner) throw new CheckoutUnavailableError();
  const userId = c.get('userId');
  const id = c.req.param('id');
  const body = linkRepoRemoteRequestSchema.parse(await c.req.json());
  const db = getDb();

  const repo = await db.query.repositories.findFirst({
    where: and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)),
    columns: {
      id: true,
      storagePath: true,
      localPath: true,
      remoteUrl: true,
      credentialsSecretId: true,
    },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');
  const root = repo.storagePath ?? repo.localPath;
  if (!root) throw new HttpError(409, 'This repository has no resolvable path');

  const requireFittingCredential = async (
    executor: Pick<ReturnType<typeof getDb>, 'query'>,
    bindingId: string | null | undefined,
  ) => {
    if (!bindingId) return;
    const cred = await executor.query.repoCredentials.findFirst({
      where: and(
        eq(schema.repoCredentials.id, bindingId),
        eq(schema.repoCredentials.userId, userId),
      ),
      columns: { id: true, host: true },
    });
    if (!cred) throw new HttpError(404, 'Credentials not found');
    if (!credentialFitsGitRemote(cred, body.remoteUrl))
      throw new HttpError(
        400,
        body.credentialsId === undefined
          ? 'The saved Git credential does not fit the remote; choose a credential for the new host or clear it'
          : 'The Git credential does not fit the remote',
      );
  };
  await requireFittingCredential(
    db,
    body.credentialsId === undefined ? repo.credentialsSecretId : body.credentialsId,
  );

  const git = (args: string[]) => {
    assertCheckoutMutationOwner(checkoutOwner);
    return relinkGit(root, args);
  };
  await verifyRelinkCheckout(root);

  let intent: Awaited<ReturnType<typeof markRemoteIntent>>;
  try {
    intent = await markRemoteIntent(id, userId);
  } catch (err) {
    logger.warn({ err, repositoryId: id }, 'could not record remote update intent');
    if (err instanceof HttpError && (err.status === 409 || err.status === 404)) throw err;
    throw new HttpError(
      409,
      'Could not record the remote update intent; retry when the database is available',
    );
  }
  let intentWritten = true;
  let clearIntent = false;
  let gitStarted = false;
  let rowChanged = false;
  const settleOwnIntent = () => {
    if (intent.created) {
      // Clear after rollback, outside the transaction that holds the repository row.
      clearIntent = true;
      intentWritten = false;
    }
  };
  let restore: (() => Promise<void>) | undefined;
  let restoreFailure: Error | undefined;
  let event: AuditEvent | undefined;
  const restoreRemote = async (err: unknown, lockHeld = true): Promise<never> => {
    // A restore that failed is the answer even when the transaction then rejects with
    // another error, such as the lost connection that made the outer catch run.
    if (restoreFailure) throw restoreFailure;
    let restored = false;
    if (restore) {
      try {
        const undo = restore;
        restore = undefined;
        await undo();
        restored = true;
      } catch (restoreError) {
        const message = 'Remote update failed and the previous remote could not be restored';
        const failure = new AggregateError([restoreError], message, { cause: err });
        logger.error(
          { err: failure, repositoryId: id },
          'failed to restore origin after remote update failure',
        );
        restoreFailure = Object.assign(new HttpError(500, message), { cause: failure });
        throw restoreFailure;
      }
    }
    // Without a successful undo, a signalled first write may already have
    // changed Git. Leave the intent so reconciliation can settle that outcome.
    if (intentWritten && restored && lockHeld && !rowChanged) {
      settleOwnIntent();
    }
    throw err;
  };
  // The relink key serializes Git writers; KEY SHARE keeps deletion out without
  // pinning ordinary row writers. Upgrade only for the final compare-and-set.
  // Callback-visible failures restore Git before releasing the relink key.
  // A connection error has an unknown outcome: reconcile on a fresh connection.
  // The durable intent also survives process death between the Git write and COMMIT.
  // Other COMMIT failures may restore after the lock is released: a concurrent
  // relink can still race that Git fallback. Never clear its possibly newer intent.
  let callbackSettled: Promise<void> | undefined;
  // Held until this request's Git writes have settled and its own reconcile ran, so the sweep
  // cannot clear the intent while a write that outlived a dropped connection is still running.
  const endWriter = beginRelinkWriter(repo.id);
  try {
    const writeRemote = async (tx: DbTx) => {
      let settle!: () => void;
      callbackSettled = new Promise<void>((resolve) => {
        settle = resolve;
      });
      try {
        await lockRemoteRelink(tx, id);
        const [stored] = await boundedLockWait(tx, () =>
          tx
            .select()
            .from(schema.repositories)
            .where(and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)))
            .for('key share'),
        );
        if (!stored) throw new HttpError(404, 'Repository not found');
        // The sweep may have settled the autocommitted intent before we took this lock.
        if (stored.remoteRelinkIntent !== intent.token)
          throw new HttpError(409, 'Remote update intent was settled; retry the request');
        await requireFittingCredential(
          tx,
          body.credentialsId === undefined ? stored.credentialsSecretId : body.credentialsId,
        );
        const host = hasAmbiguousGitUserinfo(body.remoteUrl)
          ? '[withheld]'
          : (parseScpLikeGitUrl(body.remoteUrl)?.host ?? new URL(body.remoteUrl).hostname);
        const patch = {
          remoteUrl: body.remoteUrl,
          ...(body.credentialsId !== undefined ? { credentialsSecretId: body.credentialsId } : {}),
          ...(body.branch ? { branch: body.branch } : {}),
        };
        const fields = (Object.keys(patch) as (keyof typeof patch)[]).filter(
          (field) => patch[field] !== stored[field],
        );
        event = {
          actorUserId: userId,
          action: 'repository.remote.update',
          targetType: 'repository',
          targetId: id,
          metadata: {
            source: 'api',
            actorKind: 'authenticated_user',
            fields,
            host,
            credentialsChanged:
              body.credentialsId !== undefined && body.credentialsId !== stored.credentialsSecretId,
            branchChanged: Boolean(body.branch && body.branch !== stored.branch),
          },
        };
        await insertAuditEvent(tx, event);
        try {
          gitStarted = true;
          // Exit 3 identifies an existing remote. Replace all fetch URLs and clear push URLs
          // so both directions use the address being persisted to the repository row.
          const added = await git(['remote', 'add', 'origin', body.remoteUrl]);
          // A clean exit proves a mutation applied even when its output missed the deadline.
          if (added.exitedClean)
            restore = async () => {
              if (!(await git(['remote', 'remove', 'origin'])).exitedClean)
                throw new Error('remote restore failed');
            };
          if (!added.ok) {
            if (added.code !== 3) {
              // A known refusal with no armed undo leaves Git unchanged.
              if (!restore && added.code >= 0) {
                settleOwnIntent();
              }
              throw new HttpError(409, `Could not add the remote: ${gitFailureText(added)}`);
            }
            const previous: [string, string[]][] = [];
            for (const key of ['remote.origin.url', 'remote.origin.pushurl']) {
              const read = await git(['config', '--local', '--get-all', key]);
              if (!read.ok && read.code !== 1) {
                // This read changed nothing, including when no exit status arrived.
                settleOwnIntent();
                throw new HttpError(
                  409,
                  `Could not read the previous remote: ${gitFailureText(read)}`,
                );
              }
              previous.push([key, read.ok && read.stdout ? read.stdout.split('\n') : []]);
            }
            const restoreExisting = async () => {
              for (const [key, values] of previous) {
                const [first, ...rest] = values;
                if (first === undefined) {
                  const cleared = await git(['config', '--local', '--unset-all', key]);
                  if (!cleared.exitedClean && cleared.code !== 5)
                    throw new Error('remote restore failed');
                } else {
                  if (!(await git(['config', '--local', '--replace-all', key, first])).exitedClean)
                    throw new Error('remote restore failed');
                  for (const value of rest) {
                    if (!(await git(['config', '--local', '--add', key, value])).exitedClean)
                      throw new Error('remote restore failed');
                  }
                }
              }
            };
            const cleared = await git([
              'config',
              '--local',
              '--unset-all',
              'remote.origin.pushurl',
            ]);
            if (cleared.exitedClean || cleared.code === 5) restore = restoreExisting;
            if (!cleared.ok && cleared.code !== 5) {
              if (!restore && cleared.code >= 0) {
                settleOwnIntent();
              }
              throw new HttpError(
                409,
                `Could not clear the remote's push URLs: ${gitFailureText(cleared)}`,
              );
            }
            const updated = await git([
              'config',
              '--local',
              '--replace-all',
              'remote.origin.url',
              body.remoteUrl,
            ]);
            if (!updated.ok) {
              throw new HttpError(409, `Could not update the remote: ${gitFailureText(updated)}`);
            }
          }

          const [current] = await boundedLockWait(tx, () =>
            tx
              .select()
              .from(schema.repositories)
              .where(and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)))
              .for('no key update'),
          );
          // Compare only what this request will replace. Omitted credentials/branch
          // belong to concurrent writers; never write the old snapshot back.
          if (
            !current ||
            current.remoteRelinkIntent !== intent.token ||
            current.remoteUrl !== stored.remoteUrl ||
            current.storagePath !== stored.storagePath ||
            current.localPath !== stored.localPath ||
            (body.credentialsId !== undefined &&
              current.credentialsSecretId !== stored.credentialsSecretId) ||
            (body.branch && current.branch !== stored.branch)
          ) {
            // The old Git snapshot may no longer match the newly committed remote.
            // Retain repair intent even when restoring that snapshot succeeds.
            rowChanged = true;
            throw new HttpError(409, 'Repository remote settings changed; retry the request');
          }
          await requireFittingCredential(
            tx,
            body.credentialsId === undefined ? current.credentialsSecretId : body.credentialsId,
          );
          // The compared patch fields also prove the pre-Git audit's fields and
          // credentialsChanged/branchChanged still describe the final locked row.
          await tx
            .update(schema.repositories)
            .set({
              ...patch,
              updatedAt: new Date(),
            })
            .where(eq(schema.repositories.id, id));
        } catch (err) {
          if (isRemoteConnectionError(err)) throw err;
          await restoreRemote(err);
        }
      } finally {
        settle();
      }
    };
    await withFreshDatabase((fresh) => fresh.transaction(writeRemote));
  } catch (err) {
    // postgres.js can reject on connection close while the callback still awaits Git.
    // Let its last write and any in-callback restore finish before the fallback runs.
    await callbackSettled;
    if (!gitStarted) settleOwnIntent();
    if (clearIntent) await clearRemoteIntent(id, intent.token);
    if (isRemoteConnectionError(err)) {
      if (!intentWritten) throw err;
      try {
        await reconcileRemote(id, userId, { owner: checkoutOwner });
      } catch (reconcileError) {
        logger.error(
          { err: reconcileError, repositoryId: id },
          'remote state reconciliation deferred',
        );
        throw new HttpError(
          500,
          'Remote update outcome is uncertain; the repository state is being reconciled',
        );
      }
      logger.warn(
        { repositoryId: id },
        'remote update connection lost; reconciled to the database',
      );
      throw new HttpError(
        500,
        'Remote update lost its database connection; the remote was reconciled to the saved repository state',
      );
    }
    await restoreRemote(err, false);
  } finally {
    endWriter();
  }
  logAuditEvent(event!);

  return c.json({
    ok: true,
    remoteUrl: redactEditableGitUrl(body.remoteUrl),
    relinked: repo.remoteUrl !== null,
  });
});

/** The repo's on-disk root, or a 404/409 explaining why there isn't one.
 *  Exported because the plan routes remove the committed `.haive-data/` mirror
 *  on delete and must resolve the root exactly as every other file route does —
 *  a second copy of this would be a second place for the storage/local
 *  fallback to drift. */
export async function resolveRepoRoot(
  db: ReturnType<typeof getDb>,
  userId: string,
  id: string,
): Promise<string> {
  const repo = await db.query.repositories.findFirst({
    where: and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)),
    columns: { storagePath: true, localPath: true },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');
  const root = repo.storagePath ?? repo.localPath;
  if (!root) throw new HttpError(409, 'Repository has no resolvable path');
  return root;
}

repoRoutes.get('/:id/onboarding-status', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();
  const repo = await db.query.repositories.findFirst({
    where: and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)),
    columns: {
      id: true,
      source: true,
      storagePath: true,
      localPath: true,
      onboardedAt: true,
      onboardingResetAt: true,
    },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');
  const root = repo.storagePath ?? repo.localPath;
  if (!root) throw new HttpError(409, 'Repository has no resolvable path');

  const { present, missing } = (
    await checkRepositoryOnboardingMarkers(db, userId, [{ id, root }])
  ).get(id)!;
  const facts =
    (await loadOnboardingTaskFacts(db, userId, [id], repo.source === 'blank' ? [id] : [])).get(
      id,
    ) ?? NO_ONBOARDING_TASKS;
  const { onboarded, inProgressTaskId, canMarkOnboarded } = resolveOnboardingVerdict({
    source: repo.source,
    missing,
    onboardedAt: repo.onboardedAt,
    onboardingResetAt: repo.onboardingResetAt,
    hasArtifactsSinceReset: hasArtifactsSinceReset(
      (await loadNewestLiveArtifactAt(db, userId, [id])).get(id),
      repo.onboardingResetAt,
    ),
    importedSinceReset: importedSinceReset(
      (await loadNewestLiveImportAt(db, userId, [id])).get(id),
      repo.onboardingResetAt,
    ),
    facts,
  });
  return c.json({
    onboarded,
    present,
    missing,
    nothingToOnboard: onboarded ? false : !(await hasOnboardableSource(root)),
    onboardingTaskId: inProgressTaskId,
    canMarkOnboarded,
  });
});

/**
 * Record that this repository is onboarded, without a run having said so.
 *
 * The escape hatch for a run that did all the work and then failed at a late step — the KB,
 * the agents and the skills are all on disk, but no task ever reached `completed`, so the
 * verdict would otherwise stay "not onboarded" forever and the only route back would be the
 * destructive artifact reset.
 *
 * Refuses when a marker is missing (there is nothing to vouch for) or while a run is live
 * (the answer is minutes away, and marking it now would be a claim about work still in
 * flight). Idempotent: re-marking an already-marked repo just moves the date.
 */
repoRoutes.post('/:id/mark-onboarded', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();
  const root = await resolveRepoRoot(db, userId, id);

  // Held across the marker check AND the stamp. The markers are read off DISK, so a rebuild that
  // starts and finishes in between replaces the tree they were read from and releases its claim
  // without advancing `onboarding_reset_at` — leaving the predicate below satisfied by evidence
  // that no longer exists. Holding the root is what makes "the tree I looked at" and "the tree I
  // am vouching for" the same tree.
  const held = await acquireAdmittedRootClaim(db, id, 'verify', userId);
  if (held === null) {
    throw new HttpError(409, rootClaimRefusal((await readLiveRootClaim(db, id))?.kind ?? null));
  }
  try {
    return await markRepositoryOnboarded(c, db, userId, id, root);
  } finally {
    await held.release().catch(() => undefined);
  }
});

async function markRepositoryOnboarded(
  c: Context<AppEnv>,
  db: ReturnType<typeof getDb>,
  userId: string,
  id: string,
  root: string,
): Promise<Response> {
  const { missing } = (await checkRepositoryOnboardingMarkers(db, userId, [{ id, root }])).get(id)!;
  if (missing.length > 0) {
    throw new HttpError(
      409,
      `This repository is missing onboarding artifacts (${missing.join(', ')}), so it cannot be marked onboarded. Run onboarding instead.`,
    );
  }
  const facts = (await loadOnboardingTaskFacts(db, userId, [id])).get(id) ?? NO_ONBOARDING_TASKS;
  if (facts.liveTaskId) {
    throw new HttpError(409, 'An onboarding run is still in progress for this repository');
  }
  // This route exists for a run that did the work and then failed at a late step. A repository
  // whose reset has been answered by NEITHER a later completion NOR a later artifact row is the
  // opposite case, and stamping it here would hand back by hand exactly the state the reset took
  // away. The markers above cannot catch it: a reset that could not read the tree leaves them all
  // in place.
  const resetRow = await db.query.repositories.findFirst({
    where: and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)),
    columns: { onboardingResetAt: true },
  });
  const resetAt = resetRow?.onboardingResetAt ?? null;
  const completedSinceReset =
    facts.newestCompletedAt !== null && resetAt !== null && facts.newestCompletedAt > resetAt;
  // The same test `resolveOnboardingVerdict` uses for `canMarkOnboarded`, or the button and the
  // route disagree about whether this is allowed. A post-reset COMPLETION cannot be the
  // requirement: the run this route exists for failed at a late step and has no `completed_at`,
  // while one that completed was already stamped from `markTaskCompleted` and never gets here.
  // A live artifact row is what says a run reached step 12 since the reset.
  //
  // Only `hasArtifactsSinceReset` is literally shared. `completedSinceReset` above is this route's
  // OWN term and is NARROWER than the verdict's (`onboarding-state.ts`): with no epoch the
  // verdict's answers true and this one false. They agree regardless, because the refusal below is
  // already inside `resetAt !== null` — so do not read the two as one definition, and do not hoist
  // either into the other on the strength of this comment.
  const artifactsSinceReset = hasArtifactsSinceReset(
    (await loadNewestLiveArtifactAt(db, userId, [id])).get(id),
    resetAt,
  );
  if (resetAt !== null && !completedSinceReset && !artifactsSinceReset) {
    throw new HttpError(
      409,
      'This repository was reset and no onboarding run has written its artifacts since, so it cannot be marked onboarded. Run onboarding instead.',
    );
  }

  // The write carries the epoch it was validated against, so a reset landing between the check
  // above and this UPDATE cannot have its work undone by hand: it moves `onboarding_reset_at`,
  // the predicate stops matching, and nothing is stamped. Validating and then writing
  // unconditionally is the same read-then-act shape the root claim exists to remove — and the
  // markers cannot catch it either, since a reset is free to leave behind files it could not
  // claim.
  //
  // Deliberately NOT a "no live claim" term: this handler HOLDS one, so requiring the column to
  // be empty would refuse its own write every time. Exclusion against the other writers is what
  // the held claim already provides.
  const stamped = await db
    .update(schema.repositories)
    .set({ onboardedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(schema.repositories.id, id),
        eq(schema.repositories.userId, userId),
        sql`${schema.repositories.onboardingResetAt} IS NOT DISTINCT FROM ${resetAt}`,
      ),
    )
    .returning({ onboardedAt: schema.repositories.onboardedAt });
  const written = stamped[0]?.onboardedAt;
  if (!written) {
    throw new HttpError(
      409,
      'This repository changed while it was being marked onboarded. Check its status and try again.',
    );
  }
  return c.json({ ok: true, onboardedAt: written.toISOString() });
}

repoRoutes.get('/:id/archive', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();
  const repo = await db.query.repositories.findFirst({
    where: and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)),
    columns: { name: true, status: true, storagePath: true, localPath: true },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');
  if (repo.status !== 'ready') throw new HttpError(409, 'Repository is not ready to download');
  const root = repo.storagePath ?? repo.localPath;
  if (!root) throw new HttpError(409, 'Repository has no resolvable path');

  const { stream, filename } = await createRepoArchiveStream(root, repo.name);

  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Content-Type', 'application/zip');
  c.header('Content-Disposition', `attachment; filename="${filename}"`);
  c.header('Cache-Control', 'no-store');

  return c.body(Readable.toWeb(stream) as ReadableStream);
});

repoRoutes.delete('/:id/onboarding-artifacts', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();
  // Claim the repository BEFORE anything is read, and hold it until the handler exits. The
  // destructive writers — `refresh-tree` and the three repo-queue handlers that `rm -rf` the
  // root — refuse while it is held, which is the half the live-task guard below cannot cover:
  // none of them is a task. A claim rather than a lock because the repo worker and the task
  // worker share one connection pool, so a lock held across the walk deadlocks it.
  // Acquired as a LEASE: a reset of a large knowledge base can outlive any fixed expiry, and a
  // claim that expires under a still-running holder re-admits the very `rm -rf` it excludes.
  const claim = await acquireAdmittedRootClaim(db, id, 'reset', userId);
  if (claim === null) {
    // The CAS refuses for three different reasons and answering 409 to all of them would turn a
    // wrong id and someone else's repository into "already being reset". Ownership is resolved
    // here rather than before the claim so the claim stays the FIRST write: checking first would
    // reintroduce the read-then-act gap this replaced.
    const owned = await db.query.repositories.findFirst({
      where: and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)),
      columns: { id: true },
    });
    if (!owned) throw new HttpError(404, 'Repository not found');
    throw new HttpError(409, rootClaimRefusal((await readLiveRootClaim(db, id))?.kind ?? null));
  }
  try {
    return await runOnboardingArtifactReset(c, db, userId, id);
  } finally {
    // Every exit path, the failures included: a reset that threw has stopped touching the tree
    // just as surely as one that finished, and leaving the claim would block the retry.
    await claim.release().catch(() => undefined);
    if (claim.lost()) {
      // Reachable only if renewals failed for a full stale window while the database stayed
      // healthy enough for someone else's takeover. The walk cannot be preempted, so this is
      // recorded rather than acted on — the response has already described a reset that may have
      // been running beside another writer.
      logger.error(
        { repositoryId: id },
        'root claim was taken over while the onboarding reset was still walking the tree',
      );
    }
  }
});

async function runOnboardingArtifactReset(
  c: Context<AppEnv>,
  db: ReturnType<typeof getDb>,
  userId: string,
  id: string,
): Promise<Response> {
  // A live onboarding run writes into the very tree this is about to delete — and its 07/09_5
  // steps may complete AFTER the reset, so their records would name files the reset removed
  // while carrying a `created_at` older than the epoch, which excludes that run's provenance
  // for good. The timestamp cannot express that; the request has to be refused. Same live-task
  // rule the onboarded verdict uses, so the two cannot drift.
  const facts = (await loadOnboardingTaskFacts(db, userId, [id])).get(id) ?? NO_ONBOARDING_TASKS;
  // The OTHER task types that write into the repository root, which `loadOnboardingTaskFacts`
  // cannot see —
  // that helper is filtered to `type = 'onboarding'` because it also answers the ONBOARDED
  // verdict, where a running upgrade must not make a repo read un-onboarded. `02-upgrade-apply`
  // writes straight to the repo path and then supersedes and re-inserts the same
  // `onboarding_artifacts` rows, so racing it deletes files it just wrote or strips rows it is
  // still working from.
  const liveWriters = await loadLiveRootWriters(db, userId, id);
  const invalidWriter = liveWriters.find((task) => task.code !== undefined);
  if (invalidWriter) {
    throw new HttpError(
      409,
      `Task ${invalidWriter.id} has an invalid saved workflow plan. Finish or cancel it before resetting this repository.`,
      invalidWriter.code,
    );
  }
  if (facts.liveTaskId !== null || liveWriters.length > 0) {
    throw new HttpError(
      409,
      'An onboarding run is in progress on this repository. Wait for it to finish or cancel it before resetting.',
    );
  }

  // The epoch is taken BEFORE any reading or deleting, not when the row is finally written.
  // Nothing serializes an onboarding task against this endpoint — `POST /tasks` refuses only a
  // second LIVE onboarding — so a task created while this request is walking the tree would
  // carry a `created_at` older than an end-of-request stamp, and `loadProvenanceSteps` would
  // exclude that run for good. Its writes land after the reset, so it belongs on the new side.
  const resetStartedAt = new Date();
  // The root claim is a lease, not a pooled connection. No transaction spans this worker wait.
  const checkoutBranch = await observeCheckoutBranchForReset(id, userId);
  const repoRow = await db.query.repositories.findFirst({
    where: and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)),
    columns: { onboardingResetAt: true, renderContext: true, onboardingResetRemovals: true },
  });
  const root = await resolveRepoRoot(db, userId, id);

  // Read BEFORE the reset: these rows are what says whether a file Haive can write is one it
  // wrote, and they are superseded below.
  const live = await db
    .select({
      // The id is carried so the closing supersede can be scoped to exactly these rows — the
      // ones that existed BEFORE the walk. See `supersedeResetArtifacts`.
      id: schema.onboardingArtifacts.id,
      diskPath: schema.onboardingArtifacts.diskPath,
      writtenHash: schema.onboardingArtifacts.writtenHash,
    })
    .from(schema.onboardingArtifacts)
    .where(
      and(
        eq(schema.onboardingArtifacts.repositoryId, id),
        isNull(schema.onboardingArtifacts.supersededAt),
      ),
    );

  // Read BEFORE the reset too, and after `live`: a row `supersedeGitDataArtifacts` retires between the
  // two reads is in both. It is no longer live once retired, yet the claim file an earlier release
  // wrote for it is still in the checkout. Told apart by `namesGitData`, the rule that migration
  // retires by, not by a SQL pattern.
  const supersededGitDataPaths = (
    await db
      .select({ diskPath: schema.onboardingArtifacts.diskPath })
      .from(schema.onboardingArtifacts)
      .where(
        and(
          eq(schema.onboardingArtifacts.repositoryId, id),
          isNotNull(schema.onboardingArtifacts.supersededAt),
        ),
      )
  )
    .map((row) => row.diskPath)
    .filter(namesGitData);

  const epoch = repoRow?.onboardingResetAt ?? null;
  const onboardingSteps = [
    ...(await loadProvenanceSteps(db, id, epoch)),
    ...(await loadSkillWriteRows(db, id, epoch)),
  ];
  const written = collectWrittenCliContent(
    onboardingSteps,
    live,
    resolveMergedTasks(onboardingSteps, epoch, checkoutBranch),
  );

  // Read before the transaction below deletes the sync row.
  const [syncRow] = await db
    .select({ baseSnapshot: schema.projectStateSync.baseSnapshot })
    .from(schema.projectStateSync)
    .where(eq(schema.projectStateSync.repositoryId, id))
    .limit(1);
  const baseRecord = syncRow?.baseSnapshot as
    { bundles?: unknown; settings?: unknown; cli?: unknown; claims?: unknown } | null | undefined;
  const baseBundles = baseRecord?.bundles;
  const baseSettings = baseRecord?.settings;
  // Only a claim that names git data. The sync keeps one an earlier release wrote in the base,
  // apart from the record, and never makes a ledger row for it; a claim at any other path is real.
  const baseClaims = baseRecord?.claims;
  const baseGitDataPaths = (Array.isArray(baseClaims) ? baseClaims : [])
    .map((claim) => (claim as { path?: unknown } | null)?.path)
    .filter(
      (claimPath): claimPath is string => typeof claimPath === 'string' && namesGitData(claimPath),
    );
  const settingNames =
    baseSettings !== null && typeof baseSettings === 'object' && !Array.isArray(baseSettings)
      ? Object.keys(baseSettings).filter(isRecordName)
      : [];
  const currentContext = readRenderContextColumn(repoRow?.renderContext);
  // Ownership is a union: a membership removal may be pending while the base still names the
  // old unit files. A refused/legacy context and today's enabled providers prove no CLI units.
  const cliNames = new Set([
    ...(currentContext.kind === 'column' ? (currentContext.column.cliTargets ?? []) : []),
    ...(Array.isArray(baseRecord?.cli)
      ? baseRecord.cli.filter(
          (name): name is string => typeof name === 'string' && isRecordName(name),
        )
      : []),
  ]);
  const localBundles = await db
    .select({
      name: schema.customBundles.name,
      sourceType: schema.customBundles.sourceType,
      gitUrl: schema.customBundles.gitUrl,
      gitBranch: schema.customBundles.gitBranch,
    })
    .from(schema.customBundles)
    .where(eq(schema.customBundles.repositoryId, id));
  const bundleSources = new Set(localBundles.map((b) => portableBundleSource(b)));
  for (const bundle of Array.isArray(baseBundles) ? baseBundles : []) {
    const source = (bundle as { source?: unknown } | null)?.source;
    if (typeof source === 'string' && source !== '') bundleSources.add(source);
  }

  const { removed, cleaned, skipped, quarantined, vacatedPaths } = await resetOnboardingArtifacts(
    root,
    {
      writtenHashes: new Map(live.map((row) => [row.diskPath, row.writtenHash])),
      haiveDirs: written.dirs,
      haiveEntries: written.entries,
      bundleSources: [...bundleSources],
      settingNames,
      cliNames: [...cliNames],
      supersededGitDataPaths,
      baseGitDataPaths,
    },
  );

  // The reset does not commit, so the next onboarding or upgrade commit stages what it removed.
  // Rules files a strip emptied are in `removed` only. A quarantined file moved, so it is dropped.
  const freshRemovals = await collectResetRemovals(root, [...vacatedPaths, ...removed]);
  const resetRemovals = mergeResetRemovals(
    repoRow?.onboardingResetRemovals,
    freshRemovals,
    quarantined.map((q) => q.from),
  );
  if (resetRemovals.omitted > 0) {
    logger.warn(
      { repositoryId: id, omitted: resetRemovals.omitted },
      'onboarding reset removed more files than can be recorded; the rest are left for a person to commit',
    );
  }

  // Rows that name deleted files must not stay live: they feed the upgrade planner and the
  // rollback. `applicableTemplateIds` is left alone — the next apply overwrites it, and the epoch
  // stamped below makes the banner read "not onboarded" until an onboarding finishes again.
  //
  // A row for a path the reset LEFT ALONE stays live, and that is the point. A partial reset —
  // the KB removed, one settings file unreadable — used to supersede everything, which dropped
  // the `written_hash` that was the only evidence Haive wrote the surviving file. With the epoch
  // also excluding the old step provenance, no later reset could claim it: the file stayed on
  // disk for good, and `writeIfAllowed` skips an existing file, so a re-onboarding never
  // refreshed it either. A live row beside a file that is still there is simply true.
  //
  // `12-post-onboarding` supersedes the paths it is about to insert before inserting them, the
  // same defensive shape `02-upgrade-apply` uses, so these survivors cannot collide with the
  // (repository_id, disk_path) WHERE superseded_at IS NULL unique index on a re-onboarding.
  // ONE transaction for both, the same reason `12-post-onboarding` needs one: retiring the rows
  // and stamping the epoch are halves of a single claim about this repository. A supersede that
  // committed alone would leave the rows gone with NO epoch, and the next reset would then read
  // exactly the pre-reset provenance the epoch exists to exclude — able to claim a file the user
  // recreated by hand at a path an old run once wrote.
  // Computed BEFORE the transaction opens: `dropAbsentKeptPaths` stats one path per kept row,
  // and the api and worker share one `max: 10` pool, so holding a connection across filesystem
  // IO — on a tree that just raised IO errors, no less — is how a pool runs dry.
  const keptPaths = await dropAbsentKeptPaths(
    root,
    resolveKeptArtifactPaths(
      live.map((row) => row.diskPath),
      [...new Set(skipped.map((s) => s.path))],
      vacatedPaths,
    ),
  );

  await db.transaction(async (tx) => {
    await supersedeResetArtifacts(
      tx,
      id,
      keptPaths,
      live.map((row) => row.id),
    );
    // The completion stamp cannot outlive the files it vouches for: this is the "start over"
    // action, and a repo whose artifacts are gone is not onboarded however it got marked. The
    // render context and its sync record describe the record files taken back above.
    await tx
      .update(schema.repositories)
      .set({
        onboardedAt: null,
        renderContext: null,
        onboardingResetAt: resetStartedAt,
        onboardingResetRemovals: resetRemovals.entries.length ? resetRemovals.entries : null,
        updatedAt: new Date(),
      })
      .where(and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)));
    await tx.delete(schema.projectStateSync).where(eq(schema.projectStateSync.repositoryId, id));
    // A plan question is about the plan, which the reset leaves alone.
    const conflicts = await tx
      .select({ id: schema.projectStateConflicts.id, unit: schema.projectStateConflicts.unit })
      .from(schema.projectStateConflicts)
      .where(eq(schema.projectStateConflicts.repositoryId, id));
    const takenBack = conflicts
      .filter((row) => parsePlanConflictUnit(row.unit) === null)
      .map((row) => row.id);
    if (takenBack.length > 0) {
      await tx
        .delete(schema.projectStateConflicts)
        .where(inArray(schema.projectStateConflicts.id, takenBack));
    }
    // The reset leaves the plan files standing. Keep their owner/mode obligation,
    // while retiring the record write and rules work that the reset took back.
    await tx
      .update(schema.projectStateOutbox)
      .set({
        revision: 0,
        writtenRevision: 0,
        lastError: null,
        writeIntent: null,
        rulesReconcileIntent: null,
        updatedAt: new Date(),
      })
      .where(eq(schema.projectStateOutbox.repositoryId, id));
    await tx
      .delete(schema.projectStateOutbox)
      .where(
        and(
          eq(schema.projectStateOutbox.repositoryId, id),
          isNull(schema.projectStateOutbox.keptMetadata),
        ),
      );
  });
  return c.json({ ok: true, removed, cleaned, skipped, quarantined });
}

/** Queues a cleanup its `repo_cleanups` row already records. A queue that refuses leaves the row
 *  for the worker's sweep, so the delete that committed still answers 200. */
async function queueRepoCleanup<P extends { cleanupId?: string }>(
  db: ReturnType<typeof getDb>,
  payload: P,
  enqueue: (payload: P) => Promise<void>,
): Promise<void> {
  try {
    await enqueue(payload);
    await db
      .update(schema.repoCleanups)
      .set({ lastEnqueuedAt: new Date() })
      .where(eq(schema.repoCleanups.id, payload.cleanupId!));
  } catch (err) {
    logger.warn(
      { err, cleanupId: payload.cleanupId },
      'repo delete: cleanup not queued; the sweep will retry',
    );
  }
}

repoRoutes.delete('/:id', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();

  // Cancel any non-terminal tasks pinned to this repo BEFORE the delete so
  // their CANCEL job tears down sandboxes, terminal sessions, env images,
  // and auth volumes cleanly. The schema's `set null` cascade would
  // otherwise orphan running tasks: status untouched, repo gone, sandboxes
  // pointing at a workdir that no longer exists.
  const cancelled: Array<{ id: string }> = [];
  let repoFound = false;
  let internalRagProjectNames: string[] = [];
  let storagePath: string | null = null;
  let capturedTasks: { id: string; envTemplateId: string | null }[] = [];
  let envTemplateIds: string[] = [];
  let envImageTags: Record<string, string> = {};
  let ragCleanup: RepoRagCleanupPayload | null = null;
  let resourceCleanup: RepoResourceCleanupPayload | null = null;

  await db.transaction(async (tx) => {
    // Read before the key is taken, so a caller who does not own the repository never queues on it.
    const [owned] = await tx
      .select({ id: schema.repositories.id })
      .from(schema.repositories)
      .where(and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)));
    if (!owned) return;
    // The key a Retry of a failed task takes: a Retry that commits after this delete read its tasks
    // would leave one `running` with the repository_id the delete cleared, and nothing cancels it.
    await boundedLockWait(tx, () => lockRepositoryTasksKey(tx, id));
    // Locked, so a clone or a reset that has not claimed the root yet claims it only after this
    // commits, and finds no row: every writer of the root runs under that claim. The row's wait has
    // its own bound: a relink holds KEY SHARE through Git, conflicting with this FOR UPDATE,
    // and the task-creation key above is held meanwhile.
    const repoRows = await boundedLockWait(tx, () =>
      tx
        .select({
          id: schema.repositories.id,
          storagePath: schema.repositories.storagePath,
          onboardingTooling: schema.repositories.onboardingTooling,
          onboardingEnvironment: schema.repositories.onboardingEnvironment,
          rootClaimedAt: schema.repositories.rootClaimedAt,
          rootClaimKind: schema.repositories.rootClaimKind,
        })
        .from(schema.repositories)
        .where(and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)))
        .for('update'),
    );
    if (repoRows.length === 0) return;
    if (isRootClaimLive(repoRows[0]!.rootClaimedAt)) {
      throw new HttpError(
        409,
        rootClaimRefusal(repoRows[0]!.rootClaimKind as RootClaimKind | null),
      );
    }
    repoFound = true;
    storagePath = repoRows[0]!.storagePath;

    // Capture project names of this repo's internal-mode RAG tasks before
    // the delete cascades `tasks.repository_id` to NULL. After cascade the
    // worker can no longer trace tasks back to this repo, so the project
    // names must travel in the cleanup job payload. The mirror columns go with
    // them: a repo restored from a committed `.haive-data/` has no onboarding
    // task, so they are the only record of the project name it indexed under.
    internalRagProjectNames = await collectInternalRagProjectNamesForRepo(tx, id, userId, {
      onboardingTooling: repoRows[0]!.onboardingTooling,
      onboardingEnvironment: repoRows[0]!.onboardingEnvironment,
    });

    // Same reason: capture the repo's tasks (+ their env templates) before the
    // cascade, so the resource-cleanup worker can tear down runners/images it
    // could no longer trace once repository_id is NULL.
    capturedTasks = await tx
      .select({ id: schema.tasks.id, envTemplateId: schema.tasks.envTemplateId })
      .from(schema.tasks)
      .where(and(eq(schema.tasks.repositoryId, id), eq(schema.tasks.userId, userId)));
    // Also the repository's own templates that no task links: repository_id goes NULL on delete.
    const ownTemplates = await tx
      .select({ id: schema.envTemplates.id })
      .from(schema.envTemplates)
      .where(and(eq(schema.envTemplates.repositoryId, id), eq(schema.envTemplates.userId, userId)));
    envTemplateIds = Array.from(
      new Set([
        ...capturedTasks.map((t) => t.envTemplateId).filter((x): x is string => x !== null),
        ...ownTemplates.map((t) => t.id),
      ]),
    );
    if (envTemplateIds.length > 0) {
      const templates = await tx
        .select({ id: schema.envTemplates.id, imageTag: schema.envTemplates.imageTag })
        .from(schema.envTemplates)
        .where(inArray(schema.envTemplates.id, envTemplateIds));
      envImageTags = Object.fromEntries(
        templates.flatMap((t) => (t.imageTag ? [[t.id, t.imageTag] as const] : [])),
      );
    }

    const open = await cancelOpenTasksForRepo(tx, id, userId);
    cancelled.push(...open);

    await tx
      .delete(schema.repositories)
      .where(and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)));

    // Recorded with the delete: a crash before the jobs below are queued must not lose them.
    const ragPayload: RepoRagCleanupPayload = {
      repositoryId: id,
      userId,
      projectNames: internalRagProjectNames,
    };
    const resourcePayload: RepoResourceCleanupPayload = {
      userId,
      repositoryId: id,
      taskIds: capturedTasks.map((t) => t.id),
      envTemplateIds,
      envImageTags,
      storagePath,
    };
    const rows = await tx
      .insert(schema.repoCleanups)
      .values([
        ...(ragPayload.projectNames.length > 0
          ? [{ userId, repositoryId: id, kind: 'rag', payload: ragPayload }]
          : []),
        { userId, repositoryId: id, kind: 'resources', payload: resourcePayload },
      ])
      .returning({ id: schema.repoCleanups.id, kind: schema.repoCleanups.kind });
    const ragRowId = rows.find((r) => r.kind === 'rag')?.id;
    ragCleanup = ragRowId ? { ...ragPayload, cleanupId: ragRowId } : null;
    resourceCleanup = {
      ...resourcePayload,
      cleanupId: rows.find((r) => r.kind === 'resources')!.id,
    };
  });

  if (!repoFound) throw new HttpError(404, 'Repository not found');

  // Enqueue CANCEL jobs AFTER commit. Pre-commit enqueueing would race
  // with rollback (worker would tear down sandboxes for tasks still marked
  // running in the DB).
  await Promise.all(cancelled.map((t) => enqueueCancelJob(t.id, userId)));

  // The per-project RAG cleanup is queued AFTER commit so the worker's collision check sees the
  // post-delete state of the tasks table. External and ddev RAG modes were filtered out at
  // collection time, so this only touches internal-mode databases Haive owns. The resource
  // cleanup tears down the repo's leftover Docker resources and workspace files; the cancel jobs
  // above only cover open tasks, not terminal ones.
  if (ragCleanup) await queueRepoCleanup(db, ragCleanup, enqueueRepoRagCleanupJob);
  if (resourceCleanup) await queueRepoCleanup(db, resourceCleanup, enqueueRepoResourceCleanupJob);

  return c.json({
    ok: true,
    cancelledTasks: cancelled.length,
    ragProjectsToClean: internalRagProjectNames.length,
  });
});

async function refreshRepository(c: Context<AppEnv>, recovery = false) {
  const userId = c.get('userId');
  const id = c.req.param('id');
  if (!id) throw new HttpError(404, 'Repository not found');
  const db = getDb();
  const repo = await db.query.repositories.findFirst({
    where: and(eq(schema.repositories.id, id), eq(schema.repositories.userId, userId)),
    // What the job payload and the refusals below read: the rest of the row, the rules override
    // (up to 64 KiB) among it, is not this route's to fetch.
    columns: {
      id: true,
      status: true,
      refreshPending: true,
      errorCode: true,
      source: true,
      remoteUrl: true,
      localPath: true,
      branch: true,
      credentialsSecretId: true,
      writable: true,
    },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');
  if (repo.refreshPending)
    throw new HttpError(409, 'Repository preparation is already queued or running.');
  if (
    recovery &&
    (repo.status !== 'error' ||
      (repo.errorCode !== REPOSITORY_ERROR_CODES.CHECKOUT_REPAIR_NEEDED &&
        repo.errorCode !== REPOSITORY_ERROR_CODES.SOURCE_REPAIR_NEEDED))
  ) {
    throw new HttpError(409, 'This repository does not need checkout recovery.');
  }
  const repairErrorCode =
    repo.errorCode === REPOSITORY_ERROR_CODES.CHECKOUT_REPAIR_NEEDED
      ? REPOSITORY_ERROR_CODES.CHECKOUT_REPAIR_NEEDED
      : repo.errorCode === REPOSITORY_ERROR_CODES.SOURCE_REPAIR_NEEDED
        ? REPOSITORY_ERROR_CODES.SOURCE_REPAIR_NEEDED
        : null;
  const checkCheckoutOnly = !recovery && repairErrorCode !== null;
  if (recovery && repo.source === 'local_path' && (!repo.writable || !repo.localPath)) {
    throw new HttpError(
      409,
      'Repair the original folder in place, then refresh it. Haive cannot rebuild without a writable source folder.',
    );
  }
  if (recovery && repo.source !== 'local_path' && !repo.remoteUrl) {
    throw new HttpError(
      409,
      'Repair this checkout in place, then refresh it. There is no remote or writable source folder to rebuild from.',
    );
  }
  // The cheap half of each refusal: the job claims the root and checks the tasks again, since
  // either can change between this read and its pickup.
  const held = await readLiveRootClaim(db, id);
  if (held) throw new HttpError(409, rootClaimRefusal(held.kind));
  const retryUpload = repo.source === 'upload' && !repo.remoteUrl;
  let upload: typeof schema.repoUploads.$inferSelect | undefined;
  if (retryUpload) {
    if (repo.status !== 'error') {
      throw new HttpError(409, 'Repository preparation is already queued or running.');
    }
    upload = await db.query.repoUploads.findFirst({
      where: and(eq(schema.repoUploads.id, id), eq(schema.repoUploads.userId, userId)),
    });
    if (!upload || !retryableUpload(upload, userId)) throw new HttpError(409, UPLOAD_UNAVAILABLE);
  }
  if (!retryUpload && repo.source !== 'local_path' && !repo.remoteUrl) {
    throw new HttpError(409, NO_REFRESH_SOURCE);
  }
  if (recovery) {
    const refusal = await checkoutWorktreeRefusal(
      db,
      id,
      path.join(uploadsStorageRoot(), userId, id),
    );
    if (refusal) throw new HttpError(409, refusal);
  }

  const holding = await db.query.tasks.findMany({
    where: and(
      eq(schema.tasks.repositoryId, id),
      inArray(schema.tasks.status, [...CHECKOUT_HOLDING_TASK_STATUSES]),
      isNull(schema.tasks.deadAt),
    ),
    columns: { id: true },
  });
  if (holding.length > 0) {
    throw new HttpError(
      409,
      `${holding.length} ${holding.length === 1 ? 'task is' : 'tasks are'} using this repository. Refresh once ${holding.length === 1 ? 'it finishes' : 'they finish'}.`,
    );
  }

  const queue = getRepoQueue();
  if (retryUpload || recovery) {
    const live = await queue.getJobs([
      'waiting',
      'delayed',
      'prioritized',
      'active',
      'waiting-children',
    ]);
    if (live.some((job) => job?.data.repositoryId === id)) {
      throw new HttpError(409, 'Repository preparation is already queued or running.');
    }
  }
  const refreshJobId = randomUUID();
  await db.transaction(async (tx) => {
    await admitNewWork(tx);
    const changed = await tx
      .update(schema.repositories)
      .set({
        // A ready checkout remains available during an ordinary refresh or rescan.
        ...(repo.status === 'ready' && !recovery && !retryUpload
          ? {}
          : { status: 'cloning' as const }),
        refreshPending: true,
        refreshJobId,
        statusMessage: null,
        checkoutSessionReason: null,
        // Keep the repair signal until recovery settles: even before enqueue, another refresh
        // must remain check-only rather than rebuild without restoring this install's data.
        errorCode: checkCheckoutOnly || recovery ? repairErrorCode : null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.repositories.id, id),
          eq(schema.repositories.refreshPending, false),
          retryUpload || recovery ? eq(schema.repositories.status, 'error') : undefined,
          recovery
            ? inArray(schema.repositories.errorCode, [
                REPOSITORY_ERROR_CODES.CHECKOUT_REPAIR_NEEDED,
                REPOSITORY_ERROR_CODES.SOURCE_REPAIR_NEEDED,
              ])
            : undefined,
        ),
      )
      .returning({ id: schema.repositories.id });
    // Claim pending work in the admission transaction: simultaneous requests cannot queue
    // two preparations, and a ready checkout still holds the maintenance drain before enqueue.
    if (changed.length === 0) {
      throw new HttpError(409, 'Repository preparation is already queued or running.');
    }
  });

  const payload: RepoJobPayload = {
    repositoryId: repo.id,
    userId,
    source: repo.source,
    ...(recovery ? { recoverCheckout: true } : {}),
    ...(checkCheckoutOnly ? { checkCheckoutOnly: true } : {}),
    ...(upload
      ? { archivePath: upload.archivePath, archiveFormat: upload.archiveFormat as ArchiveFormat }
      : {}),
    ...(repo.localPath ? { localPath: repo.localPath } : {}),
    ...(repo.remoteUrl ? { remoteUrl: redactGitUrl(repo.remoteUrl, true) } : {}),
    ...(repo.branch ? { branch: repo.branch } : {}),
    ...(repo.credentialsSecretId ? { credentialsId: repo.credentialsSecretId } : {}),
  };
  const jobName = retryUpload
    ? REPO_JOB_NAMES.EXTRACT
    : repo.source === 'local_path' && !repo.writable
      ? REPO_JOB_NAMES.SCAN
      : REPO_JOB_NAMES.REFRESH;
  await addRepoJobOrMarkError(
    db,
    repo.id,
    () =>
      queue.add(
        jobName,
        payload,
        retryUpload || recovery
          ? {
              jobId: refreshJobId,
              attempts: 1,
              removeOnComplete: 100,
              removeOnFail: 100,
            }
          : {
              jobId: refreshJobId,
              attempts: 3,
              backoff: { type: 'exponential', delay: 5000 },
            },
      ),
    repairErrorCode,
    refreshJobId,
  );

  return c.json({ ok: true });
}

repoRoutes.post('/:id/refresh-tree', requireNewWorkAllowed, (c) => refreshRepository(c));
repoRoutes.post('/:id/recover-checkout', requireNewWorkAllowed, (c) => refreshRepository(c, true));
