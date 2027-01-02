import type { CommittedSnapshotRef } from '../committed-snapshot.js';
import type { EnvelopeEncrypted } from '../crypto/index.js';
import {
  CONTAINER_FAMILY,
  composeContainerName,
  containerName,
  volumeName,
  volumePrefix,
} from '../naming/index.js';
export * from './default-agent-rules.js';
export * from './gate-signals.js';
export * from './secret-env.js';
export * from './activity-events.js';

export const APP_NAME = 'Haive';

/** A missing provider link can also mean dispatch failed before a provider was chosen. */
export const NO_PROVIDER_LABEL = 'No provider (deleted or never dispatched)';

/** Stable transport contract shared by Redis outage writers and readers. */
export const REDIS_UNAVAILABLE_CODE = 'redis_unavailable';

/** Shared manual insight page bound, including copies returned by task polls. */
export const INSIGHTS_AT_GATE = 30;

/**
 * What an UNSTAMPED build reports: a source checkout, a locally built image, anything CI did not
 * stamp.
 *
 * Deliberately not a plausible release number. This value is what an upgrade compares against to
 * decide whether a jump is legal and whether the new containers actually came up at the target,
 * so a dev build claiming `0.1.0` is a WRONG ANSWER rather than a cosmetic placeholder — it would
 * let an upgrade believe it had landed a release it never built. `0.0.0-dev` sorts below every
 * real version and reads as what it is.
 */
export const DEV_VERSION = '0.0.0-dev';

/** Kept as the historical alias. Prefer `getHaiveVersion()`, which honours the build stamp. */
export const APP_VERSION = DEV_VERSION;

/**
 * The running Haive version.
 *
 * `HAIVE_VERSION` is stamped into the image at build time from the release tag (see the release
 * workflow); with nothing stamped this is a dev build and says so.
 * Callers should use this rather than reading `process.env` directly, so web, API and worker
 * cannot disagree about what is running.
 */
export function getHaiveVersion(): string {
  if (typeof process !== 'undefined' && process.env && process.env.HAIVE_VERSION) {
    return process.env.HAIVE_VERSION;
  }
  return DEV_VERSION;
}

/** True when nothing stamped a release version into this build.
 *
 *  Worth testing rather than string-matching at each call site: a dev build has no meaningful
 *  version to compare, so surfaces that render a version TRANSITION must not present it as one. */
export function isDevVersion(version: string = getHaiveVersion()): boolean {
  return version === DEV_VERSION;
}

/** Redis key where the worker publishes what it is running, at every boot.
 *
 *  The worker has no HTTP surface, so `GET /version` on the api cannot ask it directly — and an
 *  upgrade has to verify that BOTH services came up at the target, not just the one that answers
 *  HTTP. Deliberately carries no TTL and is not a heartbeat: it records the last boot, so a worker
 *  that failed to start leaves the PREVIOUS version and an old `startedAt`, which is exactly the
 *  evidence a health gate needs. A TTL would erase that and read as "no worker" either way. */
export const WORKER_RUNTIME_VERSION_KEY = 'haive:runtime:worker';

export interface WorkerRuntimeVersion {
  version: string;
  startedAt: string;
}

/** The bundled Ollama daemon (compose service `ollama`), as reached from inside the
 *  stack — by the worker over haive-network, by a cli-exec sandbox over haive-models,
 *  and by the api for embeddings. THE default for every "where is Ollama" decision:
 *  the CLI adapter's base URL, the onboarding 'internal' tooling mode, the global KB
 *  embedding endpoint and the model-download button all resolve here when nothing is
 *  configured, and they were four separate literals before this.
 *
 *  Never `localhost`: inside a sandbox that names the sandbox itself, which is how a
 *  provider once tested green and then failed every step with ECONNREFUSED. */
export const IN_STACK_OLLAMA_URL = 'http://ollama:11434';

/** The hostnames that ARE that daemon. Paired with IN_STACK_OLLAMA_URL — a caller
 *  asking "is this URL the bundled daemon?" must agree with the URL we hand out when
 *  nothing is set, which is why the two live together (asserted in ollama-hosts.test.ts).
 *
 *  Deliberately NOT the set in step-runner's `isLocalOllama`, which adds localhost and
 *  127.0.0.1. That one asks "is this a weak LOCAL model to keep away from scaffolding
 *  steps", where a user's own host still counts; this one asks "is this the daemon the
 *  worker can pull models into and reach over the models network", where localhost is
 *  emphatically not. Same-looking sets, opposite answers for the same input. */
export const IN_STACK_OLLAMA_HOSTS: ReadonlySet<string> = new Set([
  'ollama',
  composeContainerName('ollama'),
]);

/** What "external Ollama server" pre-fills with: an Ollama on the developer's own
 *  machine, reached from a container. A default for a field the user is expected to
 *  edit, not a fallback anything silently relies on. */
export const DEFAULT_EXTERNAL_OLLAMA_URL = 'http://host.docker.internal:11434';

/** Origins that are reachable although they resolve to a private address, so the egress guard
 *  never reads the allowlist for them. Each entry is an exact `URL.origin` (scheme, host and
 *  port), never the bare host: the same name on another port is not exempt. */
export const BUILT_IN_PRIVATE_ORIGINS: ReadonlySet<string> = new Set([
  new URL(DEFAULT_EXTERNAL_OLLAMA_URL).origin,
]);

export const QUEUE_NAMES = {
  TASK: 'haive-task',
  CLI_EXEC: 'haive-cli-exec',
  ENV_REPLICATE: 'haive-env-replicate',
  REPO: 'haive-repo',
  BUNDLE: 'haive-bundle',
  GLOBAL_KB_SYNC: 'haive-global-kb-sync',
  RUNTIME_ENSURE: 'haive-runtime-ensure',
  /** Its own queue: replacing a DDEV runner takes minutes and must not hold up a user's ensure. */
  RUNTIME_ACCESS: 'haive-runtime-access',
  IDE_ENSURE: 'haive-ide-ensure',
  DDEV_CONTROL: 'haive-ddev-control',
  USAGE_POLL: 'haive-usage-poll',
  PR_POLL: 'haive-pr-poll',
  PLAN_MIRROR: 'haive-plan-mirror',
  MODULE_CONTROL: 'haive-module-control',
  MODULE_SOURCE: 'haive-module-source',
} as const;

export const PLAN_MIRROR_JOB_NAMES = {
  REFRESH: 'refresh-plan-mirror',
  SAVE: 'save-plan-mirror',
  DISCARD_UNOWNED_MERGE: 'discard-unowned-plan-merge',
  SAVE_HAIVE_DATA: 'save-haive-data',
  SWEEP: 'sweep-plan-mirrors',
  SYNC_CHECKOUT: 'sync-checkout',
  /** Reset-time HEAD observation only; no project-state recovery or record/plan import. */
  OBSERVE_CHECKOUT_BRANCH: 'observe-checkout-branch',
  SWEEP_CHECKOUTS: 'sweep-checkouts',
  /** Explicitly fast-forwards the checkout from origin, then reconciles the committed plan
   *  mirror onto the local plan. Checkout observation never contacts origin. */
  PULL: 'pull-plan-mirror',
  /** Answers one project-state conflict. It shares this queue because it writes the checkout's
   *  record files, like the rest of the jobs here, and the worker owns every write to them. */
  RESOLVE_PROJECT_STATE: 'resolve-project-state',
} as const;

export interface PlanMirrorJobPayload {
  repositoryId?: string;
  userId?: string;
  /** DISCARD_UNOWNED_MERGE only. The worker rechecks the answer under the merge lock. */
  scratchId?: string;
  /** SAVE only. Refresh always writes files but never changes Git history. */
  push?: boolean;
  pushApproval?: string;
  commitMessage?: string;
}

export interface PlanMirrorJobResult {
  repositoryId: string;
  revision: number;
  writtenRevision: number;
  files: string[];
  committed: boolean;
  commitSha: string | null;
  pushed: boolean;
  upstreamError?: string;
  branch: string | null;
  /** PULL only. What the incoming snapshot did to the local plan. */
  pulled?: PlanPullOutcome;
  /** Set when the remote could not be integrated automatically. Reported as a
   *  RESULT rather than thrown, because a job error crosses `waitUntilFinished`
   *  as a bare message string and the paths would not survive it — and the paths
   *  are the whole point: they are what the resolution conversation is opened
   *  against. `pushed` is false whenever this is set. */
  conflict?: PlanMergeConflict;
}

/** A merge the mirror could not finish on its own. */
export interface PlanMergeConflict {
  /** Unmerged paths a person has to decide. `.haive-data/plan.{json,md}` never
   *  appear: they are merged three-way before this is built. */
  paths: string[];
  /** True when the two sides share no commit — a blank repository pushed at a
   *  forge-initialised one. Worth saying out loud, because every file present on
   *  both sides collides and the list can be long for a reason that is not a
   *  disagreement about content. */
  unrelated: boolean;
  /** Mirror files resolved automatically, so the report can say so rather than
   *  leaving the user wondering why plan.json is not listed. */
  autoResolved: string[];
}

/**
 * The result of reconciling a pulled plan snapshot onto the local plan.
 *
 * `keptLocal` is the one that matters and the reason this is reported rather
 * than counted: nodes that exist here and not in the incoming snapshot are KEPT.
 * They are either work someone added locally and has not pushed, or work the
 * other side deleted — and those two are indistinguishable from the snapshot
 * alone. Keeping is the reversible choice; deleting is not.
 */
export interface PlanPullOutcome {
  /** Commit the checkout was on before the fast-forward, so the git half of this
   *  can be undone with a single `git reset --hard`. */
  previousCommit: string | null;
  /** Whether the checkout actually moved. False means the files were already
   *  current and only the database was reconciled. */
  fastForwarded: boolean;
  nodesCreated: number;
  nodesUpdated: number;
  /** Local-only nodes left in place, by id — the repair list for a person who
   *  wants the other side's deletion applied here too. */
  keptLocal: string[];
  edgesAdded: number;
  codeLinksAdded: number;
  /** Local nodes the checkout's plan deleted and nothing kept, by id. */
  nodesDeleted?: string[];
  /** Fields both sides changed differently: the database kept its value and asks. */
  conflicts?: { nodeId: string; field: string }[];
  /** Decisions the merge made without asking: a parent, ordinal, edge or code-link change both
   *  sides made differently kept this side's, or a deletion lost to a modification. */
  reported?: {
    kind: string;
    subject: string;
    field?: string;
    deletedBy?: 'local' | 'incoming';
  }[];
  /** Set when nothing was reconciled and why: no snapshot in the repo, or one
   *  that is byte-identical to what this plan already says. */
  skipped: string | null;
}

export const REPO_JOB_NAMES = {
  CLONE: 'clone-repo',
  SCAN: 'scan-repo',
  EXTRACT: 'extract-repo',
  /** Copy a writable-local repo's working tree from the host bind (/host-fs)
   *  into the haive_repos volume so the workflow can write against a snapshot. */
  COPY: 'copy-repo',
  /** Greenfield `blank` source: create the storage dir, `git init`, land one
   *  commit. Produces a normal git repo so every repo-anchored feature
   *  (worktrees, attachments, the .haive-data mirror) works on a project that
   *  does not exist yet. */
  INIT: 'init-repo',
  /** Bring an existing checkout up to its source by fetch and fast-forward; a checkout that is
   *  not usable is moved aside and cloned or copied again. */
  REFRESH: 'refresh-repo',
} as const;

export const BUNDLE_JOB_NAMES = {
  INGEST_ZIP: 'ingest-bundle-zip',
  INGEST_GIT: 'ingest-bundle-git',
  RESYNC_GIT: 'resync-bundle-git',
  /** Daily fetch tick. Runs `git fetch` against every active git bundle and
   *  updates `last_sync_commit` so the upgrade-status banner can detect
   *  upstream drift without the user pulling manually. Read-only — pulls
   *  + re-parses only happen during an explicit upgrade task. */
  GIT_SYNC_TICK: 'bundle-git-sync-tick',
} as const;

export const GLOBAL_KB_JOB_NAMES = {
  SYNC_ENTRY: 'sync-global-kb-entry',
  PURGE_ARCHIVED: 'purge-archived-global-kb',
  RECONCILE_PENDING: 'reconcile-pending-global-kb',
} as const;

/** Payload for `GLOBAL_KB_JOB_NAMES.SYNC_ENTRY`. The worker reconciles the global
 *  vector store to the entry's current state: `upsert` re-embeds an active entry
 *  (or removes its chunks if it is no longer active), `delete` removes the
 *  entry's chunks (used when the source row itself is gone). */
export interface GlobalKbSyncJobPayload {
  entryId: string;
  namespace: string;
  reason: 'upsert' | 'delete';
}

export const RUNTIME_ENSURE_JOB_NAMES = {
  ENSURE: 'ensure-runtime',
  /** Explicit, user-confirmed removal followed by the ordinary runtime ensure. */
  REBUILD_DDEV: 'rebuild-ddev',
  RESOLVE_RESTORE: 'resolve-restore',
  /** Point the task's headed-browser desktop at the DDEV project's Mailpit UI. Its own
   *  job name rather than a field on ENSURE because BullMQ coalesces by jobId:
   *  a second add for the same kind of ensure returns the
   *  running job and DROPS the new payload, so a navigate target riding ENSURE would be
   *  silently ignored whenever an ensure was already in flight. */
  NAVIGATE_MAILPIT: 'navigate-mailpit',
} as const;

export const RUNTIME_ACCESS_JOB_NAMES = {
  /** Look for running runners publishing ports the browser access setting no longer allows. */
  SWEEP: 'sweep-runner-access',
  /** Replace one task's runner, once nothing uses it. */
  RECONCILE_TASK: 'reconcile-task-access',
} as const;

/** Payload of a `QUEUE_NAMES.RUNTIME_ACCESS` job; a sweep names no task. */
export interface RuntimeAccessPayload {
  taskId?: string;
}

/** Payload for runtime ensure, Mailpit navigation and explicit DDEV rebuild jobs.
 *  The api enqueues this (e.g. when
 *  the live Browser/VNC panel opens) and the worker ensures the task's app is
 *  serving — boots DDEV / relaunches a restart-killed app-runner dev server — then
 *  starts the headed-browser desktop when the VNC bridge requests it. The api can't do
 *  this itself: spawning task containers is worker-only. */
export interface RuntimeEnsurePayload {
  taskId: string;
  userId: string;
  /** RESOLVE_RESTORE only. Captured by the API from the owner's task and current step. */
  restore?: import('../database-restore.js').RestoreChoice;
  /** ENSURE only. Older jobs may have a VNC waiter, so omission still requests a desktop. */
  needsDesktop?: boolean;
}

/** A refusal before rebuild removal; carried as a completed job result for the API. */
export interface DdevRebuildRefusal {
  reason:
    | 'busy'
    | 'probe-unknown'
    | 'foreign-runner'
    | 'workspace-mismatch'
    | 'no-ddev'
    | 'checkout-unavailable';
  message: string;
  retryable: boolean;
}

/** Why `/tasks/:id/access-urls` can never answer a URL for a task: it was not set up to
 *  publish to the user's machine, it has no booted app, or booting the app failed (which
 *  `/tasks/:id/db-access` answers too). */
export type TaskAccessUnavailable = 'not-published' | 'no-app' | 'boot-failed';

/** Result the worker returns for a runtime-ensure job. `mode='none'` means no
 *  runtime is recorded for the task (nothing to bring up). */
export interface RuntimeEnsureResult {
  ok: boolean;
  url: string | null;
  mode: 'ddev' | 'app-runner' | 'host' | 'none';
  /** Ways the user can reach the app from their own browser (the fast alternative
   *  to the VNC pixel stream), computed by the worker from the live runner's
   *  published ports. Empty/absent when direct access is disabled or no port is
   *  published. See `TaskAccessEndpoint`. */
  accessUrls?: TaskAccessEndpoint[];
  restoreRefusal?: {
    reason:
      | DdevRebuildRefusal['reason']
      | 'stale_restore'
      | 'runner_stopped'
      | 'rebuild_required'
      | 'database_omitted'
      | 'database_empty'
      | 'snapshot_failed'
      | 'restore_failed';
    message: string;
    retryable: boolean;
  };
  restoreOutcome?: 'restored' | 'keep_live' | 'discard_rename' | 'cleared';
  rebuildRefusal?: DdevRebuildRefusal;
  /** The boot threw, so unlike a wait whose outcome is unknown this is finished; `mode` is
   *  'none' then. */
  bootFailure?: { message: string };
  /** A finished rebuild failure, distinct from a wait whose outcome is unknown. */
  rebuildFailure?: { message: string };
  /** Successful rebuilds distinguish removal from recovery of an already absent runner. */
  removed?: boolean;
}

export const DDEV_CONTROL_JOB_NAMES = {
  RUN: 'ddev-control',
} as const;

/** Payload for `DDEV_CONTROL_JOB_NAMES.RUN`. The api enqueues this when a task's AI
 *  CLI calls the ddev-control MCP (status/logs/restart); the worker resolves the
 *  per-task DDEV runner handle and runs the matching `ddev` command via ddevExec
 *  (docker access is worker-only). `service` selects a ddev service for logs (e.g.
 *  'db'); `tail` bounds the returned log lines. */
export interface DdevControlPayload {
  taskId: string;
  action: 'status' | 'logs' | 'restart';
  service?: string;
  tail?: number;
}

/** Result the worker returns for a ddev-control job. `output` is the (bounded)
 *  combined stdout+stderr; `ok` is false with `error` set when the command failed or
 *  no runner could be resolved. */
export interface DdevControlResult {
  ok: boolean;
  output: string;
  error?: string;
}

export const MODULE_CONTROL_JOB_NAMES = {
  TEARDOWN: 'teardown',
} as const;

export const MODULE_SOURCE_JOB_NAMES = {
  FETCH: 'fetch-source',
} as const;

export interface ModuleSourcePayload {
  sourceId: string;
  moduleId: string;
  requestedAt: string;
}

export interface ModuleTeardownPayload {
  moduleId: string;
}

export interface ModuleTeardownResult {
  moduleId: string;
  /** Null when nothing was recorded because the module was activated again while its hook ran. */
  tornDownAt: string | null;
}

export const IDE_ENSURE_JOB_NAMES = {
  ENSURE: 'ensure-ide',
} as const;

/** Payload for `IDE_ENSURE_JOB_NAMES.ENSURE`. The api enqueues this when the user
 *  opens a task or repository Editor; the worker lazily launches its code-server
 *  container (spawning task containers is worker-only). */
export type IdeEnsurePayload = { userId: string } & (
  { taskId: string; repositoryId?: never } | { repositoryId: string; taskId?: never }
);

/** Result the worker returns for an ide-ensure job. `ok=false` with a `reason`
 *  when the IDE can't be started (e.g. the task has no editable volume-backed
 *  repo, or the global IDE kill-switch is off). */
export interface IdeEnsureResult {
  ok: boolean;
  reason?: string;
}

export const TASK_JOB_NAMES = {
  START: 'start-task',
  ADVANCE_STEP: 'advance-step',
  CANCEL: 'cancel-task',
  /** Drops the per-project internal RAG database after a repository is
   *  deleted. Skipped for project names that any surviving repo's tasks still
   *  reference with ragMode='internal'. External / ddev RAG modes are never
   *  touched — they live on infra Haive does not own. */
  CLEANUP_REPO_RAG: 'cleanup-repo-rag',
  /** Tears down the Docker resources + on-disk workspace a deleted repository
   *  left behind: DDEV/app runners (incl. failed tasks kept for recovery), env
   *  images no longer referenced by a surviving task, and haive_repos files. */
  CLEANUP_REPO_RESOURCES: 'cleanup-repo-resources',
  /** Aborts the merge a cancelled task left open in `dir`, on the person's confirmed click. */
  ABORT_LEFT_MERGE: 'abort-left-merge',
  /** Explicit undo of the local merge identified by a cancelled task's report. */
  UNDO_LEFT_MERGE: 'undo-left-merge',
  /** Releases what a task holds after an api Stop failed it with no pass running. The worker settles only while the task still reads failed at the Stop's failedAt. */
  SETTLE_STOPPED: 'settle-stopped-task',
} as const;

/** Durable Stop settlement signals shared by the api producer and worker recovery. */
export const STOP_SETTLE_EVENTS = {
  REQUESTED: 'task.stop_settle_requested',
  FINISHED: 'task.stop_settle_finished',
  REDRIVEN: 'task.stop_settle_redriven',
} as const;

export interface TaskJobPayload {
  taskId: string;
  userId: string;
  stepId?: string;
  /** Fix-loop round to materialize/advance the step at (default 0 = original pass). */
  round?: number;
  formValues?: Record<string, unknown>;
  /** Orchestration epoch this job was enqueued under. handleAdvanceStep skips the
   *  job when it is older than the task's current epoch (a retry/reset bumped it). */
  epoch?: number;
}

/** Payload for `TASK_JOB_NAMES.ABORT_LEFT_MERGE`. `dir` must name an unsettled `merge.left_open`
 *  event of the task; the worker re-checks it. */
export interface AbortLeftMergePayload extends TaskJobPayload {
  dir: string;
  mergeHead: string;
}

export interface UndoLeftMergePayload extends TaskJobPayload {
  dir: string;
  baseShaAfter: string;
}

/** Payload for TASK_JOB_NAMES.SETTLE_STOPPED. failedAt is the ISO instant the Stop stamped on tasks.completed_at. */
export interface StopSettlePayload extends TaskJobPayload {
  failedAt: string;
}

/** Payload for `TASK_JOB_NAMES.CLEANUP_REPO_RAG`. For each of `projectNames` the worker
 *  deletes `repositoryId`'s own rows from that per-project RAG store, then drops the
 *  database only when all three keepers are false: rows remain, a surviving repository
 *  resolves to the same database, or another backend is connected to it. `repositoryId`
 *  is what scopes the delete — it is not merely for logging. */
export interface RepoRagCleanupPayload {
  repositoryId: string;
  userId: string;
  projectNames: string[];
  /** The `repo_cleanups` row to delete once the job has run. */
  cleanupId?: string;
  /** The sweep claim (`last_enqueued_at`, ISO) this job was counted under; a refund consumes it. */
  claimStamp?: string;
}

/** Payload for `TASK_JOB_NAMES.CLEANUP_REPO_RESOURCES`. Tears down what a deleted
 *  repository leaves behind: each task's DDEV/app runners (incl. failed tasks
 *  whose runners were kept for recovery), env images no longer referenced by any
 *  task outside `taskIds` (ref-counted so shared/global images survive), and the
 *  repo's haive_repos files. Captured before the delete because `repository_id`
 *  cascades to NULL, so the worker could not trace these afterward. `storagePath`
 *  is only removed when it lives under the worker's repo-storage root (never a
 *  `/host-fs` local-path repo). `envImageTags` carries each template's image tag,
 *  since a template row goes with its user and can be gone when the job runs. */
export interface RepoResourceCleanupPayload {
  userId: string;
  repositoryId: string;
  taskIds: string[];
  envTemplateIds: string[];
  envImageTags?: Record<string, string>;
  storagePath: string | null;
  /** The `repo_cleanups` row to delete once the job has run. */
  cleanupId?: string;
  /** The sweep claim (`last_enqueued_at`, ISO) this job was counted under; a refund consumes it. */
  claimStamp?: string;
}

export const CLI_EXEC_JOB_NAMES = {
  INVOKE: 'cli-invoke',
  PROBE: 'cli-probe',
  BUILD_SANDBOX_IMAGE: 'cli-build-sandbox-image',
  /** Remove a deleted provider's sandbox image, unless another provider still uses its tag. */
  REMOVE_SANDBOX_IMAGE: 'cli-remove-sandbox-image',
  REFRESH_VERSIONS: 'cli-refresh-versions',
  LOGIN_CREATE: 'cli-login-create',
  SIGN_OUT: 'cli-sign-out',
  /** Pull (or build, when a Modelfile is set) a provider's in-stack Ollama model
   *  after a create/edit, so a new model is ready without a worker restart. */
  PROVISION_OLLAMA_MODEL: 'cli-provision-ollama-model',
} as const;

/** Stable scheduler key; BullMQ derives each refresh tick's job id from it. */
export const VERSION_REFRESH_JOB_ID = 'cli-refresh-versions-repeatable';
/** Durable latest-run key shared by the refresh writer and API readers. */
export const VERSION_REFRESH_KIND = 'versions';

/** Login banner refusals sent only after origin, authentication and ownership checks. */
export const CLI_LOGIN_CLOSE_CODES = {
  AUTH_BUSY: 4409,
  SETTINGS_CHANGED: 4410,
  UNSUPPORTED: 4411,
} as const;

/** Why a login could not start because its provider's sandbox image was unusable. The worker
 *  decides on the image state, never on message wording; the login dialog maps each code to the
 *  reason text the providers list shows for the same state. */
export const CLI_LOGIN_REFUSAL_CODES = {
  SANDBOX_IMAGE_BUILDING: 'sandbox_image_building',
  SANDBOX_IMAGE_FAILED: 'sandbox_image_failed',
} as const;
export type CliLoginRefusalCode =
  (typeof CLI_LOGIN_REFUSAL_CODES)[keyof typeof CLI_LOGIN_REFUSAL_CODES];

/** Terminal refusals sent only after origin, authentication and ownership checks. */
export const TERMINAL_CLOSE_CODES = {
  CONTAINER_NOT_RUNNING: 4420,
  CONTAINER_NOT_BOUND: 4421,
  TASK_TERMINAL_DISABLED: 4422,
  REPO_READ_ONLY: 4423,
  REPO_NOT_READY: 4424,
  PROVIDER_DISABLED: 4425,
  REPOSITORY_REBUILT: 4426,
} as const;

/** Browser VNC refusals sent only after origin, authentication and ownership checks. */
export const BROWSER_VNC_CLOSE_CODES = {
  BOOT_FAILED: 4430,
} as const;

/** Maximum time from enqueue before a sign-out must acquire its auth scope and start. */
export const CLI_SIGN_OUT_AUTH_WAIT_MS = 30 * 60_000;
export const CLI_SIGN_OUT_EXPIRED_MESSAGE =
  'Sign-out did not start within 30 minutes. Nothing was removed. Try signing out again.';

/** Finished CLI jobs stay readable for 15 minutes AFTER completion or failure
 *  (packages/web/src/lib/cli-jobs.ts), including refreshes started by the worker.
 *  Pending/active jobs do not age out: this bounds the time to retrieve a finished
 *  result, not the total time a browser may poll a delayed sign-out.
 *  BullMQ age/count pruning applies only to the finishing job's own state set. Every
 *  cli-exec producer that retains results must use at least this age, without a
 *  count cap; `true` is safe for jobs that remove only their own result.
 *  This also governs non-polled INVOKE records and the four build/provision/remove
 *  failure sites: their finishes can prune polled results in that same state's set.
 *  Age cleanup is lazy: older records are pruned on the next retained job's
 *  completion/failure, so an idle queue can still hold its last window. */
export const CLI_POLLABLE_JOB_OPTS = {
  removeOnComplete: { age: 900 },
  removeOnFail: { age: 900 },
} as const;

export interface CliSignOutJobPayload {
  providerId: string;
  userId: string;
  /** Absent on jobs queued before generation fencing was deployed. */
  authGeneration?: string;
  /** Worker bookkeeping for the reason of its most recent deferred retry. */
  signOutWaitReason?: 'auth_busy' | 'settings_changed';
  /** Set before the first removal; a redelivered job that has it resumes past the start deadline. */
  signOutStarted?: boolean;
  /** The auth scope the started sign-out removes; a resume on another scope stops. */
  signOutScope?: string;
}

export interface CliSignOutJobResult {
  ok: boolean;
  /** Missing and foreign providers have the same outcome. Older jobs omit the reason. */
  reason?: 'provider_not_found';
  /** A later completed login superseded this request; nothing was removed. */
  superseded?: boolean;
  /** The job deleted at least one saved token row. Absent on results stored by an older worker. */
  tokensDeleted?: boolean;
  removed: string[];
  failed: { name: string; stderr: string }[];
}

export type RefreshTrigger = 'manual' | 'scheduled' | 'boot' | 'unknown';
export const REFRESH_TRIGGER_LABELS = {
  manual: 'manual',
  scheduled: 'scheduled',
  boot: 'boot',
  unknown: '',
} as const satisfies Record<RefreshTrigger, string>;

export interface RefreshCliVersionsJobPayload {
  /** Absent on jobs queued before durable refresh results shipped. */
  trigger?: RefreshTrigger;
}

export type CliExecQueuePayload =
  | CliExecJobPayload
  | CliProbeJobPayload
  | SandboxImageBuildJobPayload
  | SandboxImageRemoveJobPayload
  | RefreshCliVersionsJobPayload
  | CliLoginCreateJobPayload
  | CliSignOutJobPayload
  | OllamaProvisionJobPayload;

export interface RefreshCliVersionsJobResult {
  /** Absent on results from jobs completed before run tracking shipped. */
  runId?: string;
  startedAt?: string;
  /** Sources intentionally skipped by configuration, rather than failed. */
  skipped?: string[];
  ok: boolean;
  refreshed: { name: string; count: number; latest: string | null }[];
  errors: { name: string; error: string }[];
  /** Known conditions that prevent pricing, without a feed failure. */
  unsupported?: { model: string; reason: 'time-window' | 'variable-price' }[];
}

export interface LatestRefreshRun {
  kind: string;
  runId: string;
  trigger: RefreshTrigger;
  startedAt: string;
  finishedAt: string | null;
  result: RefreshCliVersionsJobResult | null;
}

export type CliExecInvocationKind =
  'cli' | 'subagent_native' | 'subagent_sequential' | 'agent_mining';

export interface CliExecJobPayload {
  /** Only the two knowledge writers measure their changes at CLI pickup and completion. */
  knowledgeGeneration?: number;
  /** Pinned host-issued identities. Non-null currently refuses execution (no consumer yet). */
  snapshotRef?: CommittedSnapshotRef | null;
  baseSnapshotRef?: CommittedSnapshotRef | null;
  invocationId: string;
  taskId: string;
  taskStepId: string | null;
  userId: string;
  cliProviderId: string | null;
  /** Per-step effort/reasoning override resolved alongside cliProviderId. For
   *  kind='cli'/'agent_mining' it is already baked into spec; the sub-agent kinds
   *  rebuild the spec worker-side and read this to honor the step's effort. */
  effortLevel?: string;
  kind: CliExecInvocationKind;
  /** Step-declared MCP narrowing (LlmInvocationSpec.toolProfile, or
   *  AgentMiningSpec.toolProfile for a fan-out). `'rag_only'` cuts this invocation
   *  to rag_search; unset = the full surface. Honored identically by every kind —
   *  no kind narrows itself. */
  toolProfile?: 'rag_only' | 'none';
  /** The custom tools a prompt step's author defined, by name; set by that step's own dispatch only. */
  customTools?: string[];
  spec: unknown;
  /** The worktree this invocation is isolated to, as a path RELATIVE to the repo root
   *  (e.g. `.haive/worktrees/<dirName>`), or `''` for the repo root itself (a merge that
   *  runs at the parent checkout). The sandbox mounts ONLY this at the workdir root, so
   *  the agent cannot reach the repo root or sibling worktrees. Unset = the task's feature
   *  worktree (from tasks.worktreeBranch); set by DAG issue-coders (their issue worktree)
   *  and the 12-cleanup merge fix-agent (a `--base` worktree, or `''` for the repo root). */
  worktreeRel?: string;
  timeoutMs?: number;
  /** For kind='agent_mining': the task_step_agent_minings.id row to update with results. */
  agentMiningId?: string;
  /** Opt in to the soft timeout (CLI_SOFT_TIMEOUT_WIND_DOWN before the hard SIGKILL).
   *  Set only by steps whose PARTIAL output is worth more than a clean failure — a
   *  reviewer's verified findings. Never by a step that writes code or files: winding
   *  one down early turns a loud timeout into a silent partial success, which is the
   *  worse of the two. Honored only for a steerable invocation. */
  softTimeout?: boolean;
  /** Marks a best-effort per-step summarizer invocation: its completion writes
   *  task_steps.summary (for summaryForStepId) and does NOT resume the step machine. */
  purpose?: 'step_summary';
  /** Target task_steps.id for purpose='step_summary'. The invocation itself is
   *  unlinked (taskStepId=null) so it stays out of the step terminal and token totals. */
  summaryForStepId?: string;
  /** That row's `ended_at` when the recap was queued, as ISO. The summary lands only on that
   *  version: a Retry nulls it and a re-run writes a new one. */
  summaryForStepEndedAt?: string;
}

export type CliProbeTargetMode = 'cli';

export interface CliProbeJobPayload {
  providerId: string;
  userId: string;
  targetMode: CliProbeTargetMode;
  /** Login-only credential, envelope encrypted before entering Redis. Never an active secret. */
  oauthCandidate?: EnvelopeEncrypted;
}

export interface SandboxImageBuildJobPayload {
  providerId: string;
  userId: string;
  force?: boolean;
}

export interface SandboxImageRemoveJobPayload {
  providerId: string;
  imageTag: string;
}

export interface SandboxImageBuildResult {
  ok: boolean;
  providerId: string;
  imageTag?: string;
  durationMs?: number;
  error?: string;
}

export interface OllamaProvisionJobPayload {
  providerId: string;
  userId: string;
}

export interface OllamaProvisionResult {
  ok: boolean;
  providerId: string;
  model?: string;
  error?: string;
}

/** Provisioning lifecycle of a provider's in-stack Ollama model (pull, or build
 *  when a Modelfile is set), surfaced in the CLI provider form so a save shows
 *  progress without a worker restart. Cloud / remote / non-ollama providers
 *  stay 'idle' (nothing to provision locally). */
export type CliModelProvisionStatus = 'idle' | 'provisioning' | 'ready' | 'failed';

export type CliAuthStatus =
  | 'unknown'
  | 'ok'
  | 'auth_expired'
  | 'auth_denied'
  | 'rate_limited'
  | 'network_error'
  | 'timeout'
  | 'unknown_error';

export const CLI_AUTH_STATUS_VALUES: readonly CliAuthStatus[] = [
  'unknown',
  'ok',
  'auth_expired',
  'auth_denied',
  'rate_limited',
  'network_error',
  'timeout',
  'unknown_error',
] as const;

export interface CliProbePathResult {
  ok: boolean;
  detail?: string;
  error?: string;
  durationMs?: number;
  authStatus?: CliAuthStatus;
  authMessage?: string;
  // Non-blocking advisory: credentials are valid (authStatus stays `ok`) but the
  // provider will fail at run time for a reason the probe can foresee — e.g. an
  // amp account with $0 spendable balance, which can't run `amp -x` — or an endpoint
  // the probe could not verify.
  warning?: string;
}

export interface CliProbeResult {
  ok: boolean;
  providerId: string;
  targetMode: CliProbeTargetMode;
  cli?: CliProbePathResult;
}

export interface CliLoginCreateJobPayload {
  /** Backend of the API-held login lock; never supplied by a browser. */
  authLockPid?: number;
  /** Unique API-owned lease, written before this job is enqueued. Absent on older jobs. */
  leaseId?: string;
  providerId: string;
  userId: string;
}

export interface CliLoginCreateResult {
  ok: boolean;
  containerRowId?: string;
  dockerContainerId?: string;
  error?: string;
  /** Set only on a refusal that came from the provider's sandbox image state. */
  code?: CliLoginRefusalCode;
}

export const PUBSUB_CHANNELS = {
  TASK_PROGRESS: 'haive:task-progress',
  CLI_OUTPUT: 'haive:cli-output',
  TERMINAL: 'haive:terminal',
} as const;

/** Interactive terminal channels.
 *
 *  Architecture: API holds the WebSocket but no docker socket. Worker owns
 *  docker — it subscribes to TERMINAL_REQUEST_CHANNEL for open/close, spawns
 *  the per-(user,task,provider) container + PTY, and pipes bytes through
 *  per-session pub/sub channels. Keeps the project's "single docker-
 *  privileged service" property intact (see worker README).
 *
 *  Channels (sessionId = user_task_provider triple, sanitised):
 *    terminal:in:{sid}   — browser → shell stdin (raw bytes)
 *    terminal:out:{sid}  — shell stdout/stderr → browser (raw bytes)
 *    terminal:ctl:{sid}  — control frames (resize, signal) as JSON
 *
 *  Registry (Redis hash, one entry per session; key from terminalSessionKey):
 *    terminal:session:{userId}:{taskId | repo:{repositoryId}}:{providerId}
 *      { containerName, sessionId, shell, refcount, lastSeenAt, startedAt }, plus for a repo
 *      shell given a git credential token { scope, scopeId, userId, gitCredMintedAt }
 *
 *  Idle policy: refcount==0 && now-lastSeenAt > TERMINAL_IDLE_GRACE_MS
 *  → reaper kills container and deletes registry entry. */
export const TERMINAL_SESSION_PREFIX = 'terminal:session:';
export const TERMINAL_REQUEST_CHANNEL = 'terminal:request';
export const TERMINAL_REPOSITORY_REBUILT_MESSAGE =
  'Repository sessions stopped for a checkout rebuild. Reopen after the repository is ready.';

export const TERMINAL_PROVIDER_DISABLED_MESSAGE =
  'The CLI provider is disabled. Enable it before opening a terminal.';
export const TERMINAL_IN_CHANNEL_PREFIX = 'terminal:in:';
export const TERMINAL_OUT_CHANNEL_PREFIX = 'terminal:out:';
export const TERMINAL_CTL_CHANNEL_PREFIX = 'terminal:ctl:';
/** The exit frame of a session whose PTY ended, kept briefly so an api that subscribes to the out
 *  channel after the one-shot publish still learns it. */
export const TERMINAL_EXIT_KEY_PREFIX = 'terminal:exited:';
export const TERMINAL_EXIT_KEY_TTL_SECONDS = 600;
/** The worker's answers to a task shell's workdir probe, apart from the raw PTY bytes. */
export const TERMINAL_WORKDIR_CHANNEL_PREFIX = 'terminal:workdir:';
/** Pub/sub channel the api publishes a user's mid-run steering message to, keyed
 *  by cli invocation id. The worker's cli-exec forwarder subscribes for the life
 *  of a steerable invocation and writes each message to the running CLI's stdin
 *  as an NDJSON user-message (applied at the next tool-call boundary). Body is
 *  the raw steer text. */
export const STEER_IN_CHANNEL_PREFIX = 'steer:in:';
/** Wind-down the worker publishes to a steerable invocation's steer channel once it has
 *  burned CLI_SOFT_TIMEOUT_PERCENT of its timeout budget, for the invocations that opt
 *  in via CliExecJobPayload.softTimeout. The hard timeout is a zero-grace SIGKILL, so a
 *  reviewer that runs the full budget loses everything it found; this asks it to bank
 *  the verified findings while it still can.
 *
 *  Deliberately worded as an instruction to stop investigating rather than to hurry: a
 *  model told to hurry speculates, and a speculative blocking finding costs a fix round.
 *  Reaches the CLI as an ordinary steer, so it applies at the next tool-call boundary —
 *  the unspent remainder of the budget is the headroom for that boundary plus the write. */
export const CLI_SOFT_TIMEOUT_WIND_DOWN =
  'TIME BUDGET NEARLY SPENT. Stop investigating now and start no new tool calls. ' +
  'Emit your final JSON output immediately, containing ONLY the findings you have ' +
  'already verified against the code. Drop anything speculative or unconfirmed — an ' +
  'unverified finding is worse than a missing one. Do not summarise, do not explain, ' +
  'just emit the JSON.';
/** Floor for the hard timeout an invocation is dispatched with, in minutes. A step
 *  declaring less than this gets this instead; a step declaring more keeps its own
 *  number. Admin-tunable via CONFIG_KEYS.CLI_TIMEOUT_BASE_MINUTES. */
export const DEFAULT_CLI_TIMEOUT_BASE_MINUTES = 45;
/** Hard wall-clock cap, in ms, on a single chrome-devtools MCP tool call. Claude Code's
 *  own default (MCP_TOOL_TIMEOUT, unset) is ~28 hours and the stdio idle timeout only
 *  fires when the server goes fully silent — chrome-devtools-mcp emits progress, so a
 *  hung call (observed: close_page, 26 minutes) is bounded by nothing but the step budget.
 *  The server has no timeout flag of its own, so the cap has to come from the client
 *  config. 300000 sits above the longest observed SUCCESSFUL call (navigate_page 221s,
 *  take_screenshot 189s, click 180s); an expired call returns an error to the agent rather
 *  than failing the run. Admin-tunable via CONFIG_KEYS.CHROME_MCP_TOOL_TIMEOUT_MS; 0 = no cap. */
export const DEFAULT_CHROME_MCP_TOOL_TIMEOUT_MS = 300_000;
/** Multipliers on the base budget, one per attempt. Attempt 0 runs at the base; each
 *  consecutive TIMEOUT moves one rung up. Three rungs because the step runner
 *  re-dispatches a transient failure at most MAX_ORPHAN_REDISPATCH (3) times, so a
 *  fourth entry could never be reached. Admin-tunable via CONFIG_KEYS.CLI_TIMEOUT_LADDER. */
export const DEFAULT_CLI_TIMEOUT_LADDER: readonly number[] = [1, 1.33, 2];

/** Parse the admin-supplied ladder ("1,1.33,2") into multipliers.
 *
 *  Floats, not ints — the whole point of the middle rung is a fractional step, so this
 *  cannot use the parseInt-based configService.getNumber. Entries that are not finite
 *  positive numbers are dropped, and a string that leaves nothing usable falls back to
 *  the built-in ladder: a typo in an admin field must never produce a zero-length ladder
 *  (and through it a zero-length budget that SIGKILLs every CLI at spawn). */
export function parseTimeoutLadder(csv: string | null | undefined): number[] {
  const parsed = (csv ?? '')
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  return parsed.length > 0 ? parsed : [...DEFAULT_CLI_TIMEOUT_LADDER];
}

/** The hard-timeout budget an invocation should be dispatched with.
 *
 *  `attempt` is the number of CONSECUTIVE prior timeouts on this step — not retries in
 *  general. A worker-restart orphan never spent its budget, so it must not consume a
 *  rung; only a run we watched burn its whole allowance earns a bigger one. Attempts
 *  past the end of the ladder clamp to the last rung rather than wrapping or throwing.
 *
 *  The base is a FLOOR, not a replacement: a step that asked for 90 minutes knows
 *  something this default does not, so it keeps its number and escalates from there.
 *
 *  Rounded to whole MINUTES, not milliseconds: 1.33 is an approximation of 4/3, so a
 *  millisecond-exact product gives 59.85 min where everyone involved means 60 — and the
 *  number surfaces in logs and in the retry prompt, both of which are minute-denominated. */
export function escalatedTimeoutMs(
  declaredMs: number | undefined,
  attempt: number,
  opts: { baseMinutes: number; ladder: number[] },
): number {
  const ladder = opts.ladder.length > 0 ? opts.ladder : [...DEFAULT_CLI_TIMEOUT_LADDER];
  const base = Math.max(declaredMs ?? 0, opts.baseMinutes * 60_000);
  const rung = ladder[Math.min(Math.max(attempt, 0), ladder.length - 1)]!;
  return Math.max(1, Math.round((base * rung) / 60_000)) * 60_000;
}

/** Same ladder, but the caller's DECLARED budget is the base — the CLI_TIMEOUT_BASE_MINUTES
 *  floor is deliberately NOT applied.
 *
 *  For a step's own CLI the floor is right: 45 minutes is what a coding pass generally needs,
 *  and a step asking for less is usually just not thinking about it. For the FAN-OUT agents a
 *  step spawns it is wrong: those numbers are per-role calibrations (a reviewer is not a
 *  coder), so the floor would silently grow the first run of every mining step at once.
 *  Escalation still applies, so a run that genuinely burned its allowance earns a bigger one.
 *
 *  `declaredMs` is required, not optional: an agent with no declared budget has no base to
 *  escalate from, and inventing one here would hide the missing declaration from the step
 *  that forgot it. Callers resolve that before calling. */
export function escalatedFromDeclaredMs(
  declaredMs: number,
  attempt: number,
  ladder: number[],
): number {
  return escalatedTimeoutMs(declaredMs, attempt, {
    baseMinutes: Math.max(declaredMs, 0) / 60_000,
    ladder,
  });
}

/** Pub/sub channel the api publishes to when MAX_PARALLEL_AGENTS changes, so the
 *  worker live-retunes the cli-exec queue concurrency without a restart. Body is
 *  the new clamped integer as a string. */
export const CONFIG_CONCURRENCY_CHANNEL = 'config:concurrency:changed';
/** Pub/sub channel the api publishes to when the runtime resource-limit settings
 *  (RESOURCE_LIMITS_ENABLED / RUNTIME_MEMORY_MB / RUNTIME_CPUS / MAX_CONCURRENT_RUNTIMES /
 *  RUNTIME_IDLE_REAP_MINUTES) change, so the worker live-retunes the admission gate and
 *  per-container cap resolution without a restart. Body is the new maxConcurrentRuntimes
 *  as a string; subscribers treat any message as "re-read the runtime-limit config". */
export const CONFIG_RUNTIME_LIMITS_CHANNEL = 'config:runtimeLimits:changed';
/** Name of a task's per-task DDEV runner container (the nested-Docker DDEV
 *  environment the worker launches). Shared because the api dials the runner by
 *  this DNS name on the internal sandbox network (browser-VNC bridge) while the
 *  worker creates/destroys it. */
export function ddevRunnerName(taskId: string): string {
  return containerName(CONTAINER_FAMILY.ddev, taskId.slice(0, 8));
}
/** VNC (RFB) port of the headed-browser desktop inside the DDEV runner. */
export const DDEV_RUNNER_VNC_PORT = 5900;
/** Name of a task's per-task app-runner container — the non-DDEV runtime that
 *  runs the app AND hosts the headed-browser desktop, built from the repo's
 *  env-replicate image. Shared because the api dials it by this DNS name on the
 *  internal sandbox network (browser-VNC bridge) while the worker creates and
 *  destroys it. */
export function appRunnerName(taskId: string): string {
  return containerName(CONTAINER_FAMILY.app, taskId.slice(0, 8));
}
/** Docker label marking a container as a per-task app-runner, so task-end
 *  cleanup can find and remove it (mirrors the DDEV runner's haive.ddev label). */
export const APP_RUNNER_LABEL = 'haive.apprunner';

/** Docker label recording the repos-volume subpath a runtime runner MOUNTED at boot.
 *
 *  Both runners mount one subpath rather than the whole volume, so a reused container can no
 *  longer serve a different one — and the resolved subpath does change: a `run_app` task that
 *  skipped `01-worktree-setup`, a Retry that cleared that step's output, and the VNC
 *  runtime-ensure path firing before a worktree exists all reach a runner with a different
 *  answer than the one it booted with. Nothing compared them before, so the container quietly
 *  served the tree it happened to be created for. */
export const RUNNER_SUBPATH_LABEL = 'haive.repo.subpath';

/** Name of a task or repository browser-IDE (code-server) container. Shared because
 *  the api reverse-proxies the editor by this DNS name on the internal sandbox
 *  network (the /ide HTTP+WS proxy) while the worker creates and destroys it. */
export function ideRunnerName(sessionId: string): string {
  return sessionId.startsWith('repo-')
    ? containerName(CONTAINER_FAMILY.ide, 'repo', sessionId.slice(5))
    : containerName(CONTAINER_FAMILY.ide, sessionId.slice(0, 8));
}
/** Repository editors have their own lifecycle, separate from every task's worktree. */
export function repoIdeSessionId(repositoryId: string): string {
  return `repo-${repositoryId}`;
}
/** Docker label marking a container as a per-task browser-IDE, so task-end
 *  cleanup finds it and the worker-boot reaper spares it while a session is live
 *  (mirrors the app-runner's haive.apprunner label). */
export const IDE_RUNNER_LABEL = 'haive.ide';
/** Port code-server binds inside the IDE container (its default). Reached by the
 *  api proxy over the sandbox network by container name; never host-published. */
export const IDE_INTERNAL_PORT = 8080;
/** Pinned code-server image. Defaults to the Open VSX extension gallery (the
 *  Microsoft Marketplace is licensed to MS products only). Bump deliberately. */
export const CODE_SERVER_IMAGE = 'codercom/code-server:4.126.0';
/** Grace after the editor tab closes (the last proxied connection drops) before
 *  the IDE container is gracefully stopped + removed. Long, because an open editor
 *  must never be reaped and a brief nav-away should survive; the per-task
 *  user-data volume persists across the reap so unsaved (hot-exit) buffers live. */
export const IDE_IDLE_GRACE_MS = 30 * 60_000;
/** Volume families for the IDE. The install id in front of them comes from the naming module,
 *  so `isIdeVolume` cannot match another install's volumes. */
const IDE_EXT_FAMILY = 'ide_ext';
const IDE_UDATA_FAMILY = 'ide_udata';
/** Per-USER volume holding code-server extensions: install once, mounted into
 *  every task's IDE for that user. userSlug mirrors the cli-auth volume slug. */
export function ideExtensionsVolumeName(userId: string): string {
  const userSlug = userId.replace(/-/g, '').slice(0, 12);
  return volumeName(IDE_EXT_FAMILY, userSlug);
}
/** Per-session volume holding code-server user-data: the global settings.json seeded
 *  at launch, workbench state, and hot-exit backups. Persists across the idle-grace
 *  container reap so reopening restores unsaved work. Task teardown (completed or
 *  cancelled) removes owned task user data and keeps legacy volumes of uncertain
 *  ownership. Repository deletion applies the same cleanup to every captured
 *  task and removes the repository editor's data too. */
export function ideUserDataVolumeName(sessionId: string): string {
  const sessionSlug = sessionId.startsWith('repo-')
    ? `repo_${sessionId.slice(5).replace(/-/g, '')}`
    : sessionId.replace(/-/g, '');
  return volumeName(IDE_UDATA_FAMILY, sessionSlug);
}
/** Never create a short name. Verify ownership before reuse or task-end removal. */
export function legacyTaskIdeUserDataVolumeName(taskId: string): string {
  return volumeName(IDE_UDATA_FAMILY, taskId.replace(/-/g, '').slice(0, 12));
}
/** True for any IDE-owned Docker volume (extensions or user-data), so cleanup can
 *  target them precisely without touching unrelated volumes. */
export function isIdeVolume(name: string): boolean {
  return (
    name.startsWith(volumePrefix(IDE_EXT_FAMILY)) || name.startsWith(volumePrefix(IDE_UDATA_FAMILY))
  );
}
/** Redis hash key for a task or repository IDE session. The api owns refcount and writes lastSeenAt
 *  as proxied connections open/close; the worker also writes lastSeenAt, at every ensure, before
 *  every launch and, in the idle reaper's sweep, for a running editor that has no entry, and never
 *  refcount. The worker's idle reaper reads both to grace-stop the container. One per workspace
 *  session, identified by task id or repoIdeSessionId. */
export const IDE_SESSION_PREFIX = 'ide:session:';
export function ideSessionKey(sessionId: string): string {
  return `${IDE_SESSION_PREFIX}${sessionId}`;
}

/** A single way a user can reach a task's running web app from their OWN browser —
 *  the fast alternative to the VNC pixel stream. The worker emits these after it
 *  ensures the runtime (it alone can read the runner's live published ports); the
 *  web "Open in your browser" card renders them as links. `kind` discriminates the
 *  exposure mechanism:
 *   - `localhost`     a host-published loopback port, straight off the container with no
 *                     router in front: `http://localhost:<port>`. APP-RUNNER ONLY — DDEV
 *                     cannot use it, because its router matches the project hostname and
 *                     answers `Host: localhost` with a 404 (see `ddevAccessUrls`).
 *   - `ddev-http` / `ddev-https`  the project's `*.ddev.site` name on its published
 *                     port; the only form that routes correctly for DDEV apps that
 *                     hard-code their hostname.
 *   - `proxy-subdomain`  RESERVED for future REMOTE access via an authed api reverse
 *                     proxy (`<task>.apps.<haive-domain>`). No worker emits this yet
 *                     — it marks the seam so the remote build slots in without a
 *                     shape change.
 *   - `database`      a DDEV project's database on a published loopback port (opt-in
 *                     per task). `url` is a ready connection URI; engine/host/port/
 *                     user/password/database carry the parts a local DB client needs.
 *                     Remote DB access will ride the same `proxy-subdomain` seam.
 *   - `mailpit` / `mailpit-https`  the DDEV project's mail catcher, on the router's
 *                     Mailpit ports. Deliberately NO localhost twin: the router matches
 *                     `HostRegexp(^<project>\.ddev\.site$)` with no catch-all, so a
 *                     `Host: localhost` request 404s (MEASURED). */
export interface TaskAccessEndpoint {
  kind:
    | 'localhost'
    | 'ddev-http'
    | 'ddev-https'
    | 'proxy-subdomain'
    | 'database'
    | 'mailpit'
    | 'mailpit-https';
  /** Short link label, e.g. "Localhost" or "DDEV (HTTPS)". */
  label: string;
  /** Absolute URL the user opens in their browser. For `database` this is a ready
   *  connection URI (e.g. `mysql://db:db@127.0.0.1:<port>/db`), not a browser link. */
  url: string;
  /** True when the browser trusts the TLS cert without a warning (the stable baked
   *  CA covers `ddev-https` once the user installs it); omitted for plain http. */
  trusted?: boolean;
  /** Database-endpoint parts (kind `database` only), rendered as copyable fields.
   *  `engine` is the DDEV db type: `mysql` | `mariadb` | `postgres`. */
  engine?: string;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
}

/** Deterministic loopback host port for publishing a task's runtime to the user's
 *  browser (direct browser access). Keyed on the taskId so a task's URL stays
 *  stable across runner restarts, drawn from the ephemeral range 49152–65535.
 *  `slot` separates a DDEV runner's https (0), http (1), database (2) and Mailpit
 *  http (3) / https (4) ports; `attempt` shifts the candidate when a host-port bind
 *  collides (the worker retries with the next attempt). Pure (FNV-1a) so the worker
 *  and any caller derive the same value. */
export function taskHostPort(taskId: string, slot = 0, attempt = 0): number {
  const RANGE_START = 49152;
  const RANGE_SIZE = 65536 - RANGE_START; // 16384 ephemeral ports
  let h = 2166136261; // FNV-1a offset basis
  const key = `${taskId}:${slot}`;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const base = (h >>> 0) % RANGE_SIZE;
  return RANGE_START + ((base + attempt * 257) % RANGE_SIZE);
}

/** Two minutes of grace after the last WS disconnect before a session's
 *  container is reaped. Long enough to survive a tab nav-away-and-return,
 *  short enough that abandoned sessions don't pile up under WSL's container
 *  ceiling. */
export const TERMINAL_IDLE_GRACE_MS = 120_000;

/** Reply channel for an open request. API publishes to TERMINAL_REQUEST_CHANNEL
 *  with a correlationId, then BLPOPs / SUBSCRIBEs this channel for the worker's
 *  ack. We use a dedicated reply channel rather than reusing TERMINAL_OUT_*
 *  because the latter is per-session and the sessionId isn't known until the
 *  worker has minted it. */
export const TERMINAL_REPLY_CHANNEL_PREFIX = 'terminal:reply:';

/** Wire types for the request channel. The worker dispatches on `op`. */
export interface TerminalOpenRequest {
  op: 'open';
  correlationId: string;
  /** Older APIs treat the first reply as final, so progress requires explicit opt-in. */
  supportsBuildStatus?: boolean;
  userId: string;
  cliProviderId: string;
  /** Session scope. Omitted is treated as 'task' for backward compatibility. */
  scope?: 'task' | 'repo';
  /** Present for task scope (the per-task sandbox shell). */
  taskId?: string;
  /** Present for repo scope (the standalone per-repository shell). */
  repositoryId?: string;
}

/** Redis registry key for an interactive terminal session. Task scope keeps the
 *  original `{userId}:{id}:{providerId}` shape; repo scope inserts a `repo:`
 *  infix so the per-task reaper pattern (`*:{taskId}:*`) can never match a repo
 *  session. Shared so the API (refcount owner) and the worker (metadata writer)
 *  cannot drift on the key. */
export function terminalSessionKey(
  userId: string,
  scope: 'task' | 'repo',
  scopeId: string,
  providerId: string,
): string {
  const mid = scope === 'repo' ? `repo:${scopeId}` : scopeId;
  return `${TERMINAL_SESSION_PREFIX}${userId}:${mid}:${providerId}`;
}

export interface TerminalCloseRequest {
  op: 'close';
  sessionId: string;
}

/** Revoke all live task/repository shell attachments of this owner's provider. */
export interface TerminalCloseProviderRequest {
  op: 'close-provider';
  userId: string;
  cliProviderId: string;
}

export type TerminalRequest =
  TerminalOpenRequest | TerminalCloseRequest | TerminalCloseProviderRequest;

export interface TerminalOpenReply {
  ok: true;
  sessionId: string;
  containerName: string;
  shell: 'bash' | 'sh';
  /** Task scope only: the live tmux session started in `sessionPath`, not in `expected`. */
  workdirMismatch?: TerminalWorkdirMismatch;
}

export interface TerminalWorkdirMismatch {
  sessionPath: string;
  expected: string;
}

export interface TerminalOpenError {
  ok: false;
  error: string;
  /** WebSocket close code for a known refusal, such as a disabled provider (4425). */
  closeCode?: number;
}

export type TerminalOpenResult = TerminalOpenReply | TerminalOpenError;
export type TerminalOpenProgress = { status: 'building' };

/** Control frame published by API to terminal:ctl:{sid}. xterm fires resize
 *  on window resize; the worker forwards new dimensions to the PTY via
 *  TIOCSWINSZ-equivalent (we just stream the cols/rows to docker exec stdin
 *  via SIGWINCH on the child). */
export interface TerminalResizeFrame {
  type: 'resize';
  cols: number;
  rows: number;
}

/** Kills the task shell's tmux session so the next attach starts at the current workdir. */
export interface TerminalRestartShellFrame {
  type: 'restart_shell';
  userId: string;
}

/** Asks the worker whether the task shell's session still starts in the task's current workdir. */
export interface TerminalProbeWorkdirFrame {
  type: 'probe_workdir';
}

export type TerminalControlFrame =
  TerminalResizeFrame | TerminalRestartShellFrame | TerminalProbeWorkdirFrame;

export const FRAMEWORK_PATTERNS = {
  wordpress: {
    indicators: ['wp-content/', 'wp-admin/', 'wp-includes/'],
    // `wp-content/themes/` is deliberately NOT here: it is this framework's
    // `customPaths`, i.e. the place a WordPress project's own code lives. A directory
    // cannot be both where you work and a directory excluded from scope, and excluding
    // it hid the one thing most WP repos are. `uploads/` is the media library —
    // WordPress's analogue of Drupal's `sites/default/files/`.
    excludePaths: [
      'wp-admin/',
      'wp-includes/',
      'wp-content/plugins/',
      'wp-content/uploads/',
      'wp-content/upgrade/',
      'wp-content/cache/',
      'wp-content/languages/',
    ],
    customPaths: ['wp-content/themes/'],
  },
  drupal: {
    indicators: ['core/', 'modules/', 'themes/', 'sites/'],
    // Drupal 8+. The `web/` twin of each entry covers the composer template
    // (drupal/recommended-project), whose docroot is a subdirectory — without it a
    // composer-managed site excluded nothing, since none of the bare paths exist at
    // its repo root. Absent directories are dropped by the consumers, so carrying
    // both layouts costs nothing on either.
    excludePaths: [
      'core/',
      'modules/contrib/',
      'themes/contrib/',
      'profiles/contrib/',
      'libraries/',
      'sites/default/files/',
      'vendor/',
      'web/core/',
      'web/modules/contrib/',
      'web/themes/contrib/',
      'web/profiles/contrib/',
      'web/libraries/',
      'web/sites/default/files/',
    ],
    customPaths: ['modules/custom/', 'themes/custom/'],
  },
  drupal7: {
    indicators: ['sites/all/modules/', 'sites/all/themes/', 'includes/bootstrap.inc'],
    // On Drupal 7 the ROOT `modules/`, `themes/` and `profiles/` are CORE — contrib and
    // custom live under `sites/`, which is why excluding them here does not touch
    // `sites/all/modules`. Consumers anchor on a whole path segment, so `modules` never
    // matches `sites/all/modules`. MEASURED on a live repo: root `modules/` alone
    // carried 112 directories of core into the scope picker, and core
    // `modules/simpletest` is what made the tech scanner report a Drupal 8+ namespace.
    excludePaths: [
      'includes/',
      'misc/',
      'modules/',
      'profiles/',
      'scripts/',
      'themes/',
      'sites/all/libraries/',
      'sites/default/files/',
    ],
    customPaths: ['sites/all/modules/custom/', 'sites/all/themes/custom/'],
  },
  rails: {
    indicators: ['Gemfile', 'app/', 'config/', 'db/'],
    excludePaths: ['vendor/', 'tmp/', 'log/'],
    customPaths: ['app/', 'lib/', 'config/'],
  },
  laravel: {
    indicators: ['artisan', 'composer.json', 'app/', 'routes/'],
    excludePaths: ['vendor/', 'storage/', 'bootstrap/cache/'],
    customPaths: ['app/', 'routes/', 'resources/', 'config/', 'database/'],
  },
  nodejs: {
    indicators: ['package.json', 'node_modules/'],
    excludePaths: ['node_modules/', 'dist/', 'build/', '.next/', 'coverage/'],
    customPaths: ['src/', 'lib/', 'app/'],
  },
  nextjs: {
    indicators: ['next.config.js', 'next.config.mjs', 'next.config.ts', 'app/', 'pages/'],
    excludePaths: ['node_modules/', '.next/', 'out/', 'coverage/'],
    customPaths: ['src/', 'app/', 'pages/', 'components/'],
  },
  python: {
    indicators: ['requirements.txt', 'setup.py', 'pyproject.toml'],
    excludePaths: ['venv/', '.venv/', 'site-packages/', '__pycache__/', '.tox/'],
    customPaths: ['src/', 'app/', 'lib/'],
  },
  django: {
    indicators: ['manage.py', 'settings.py', 'wsgi.py'],
    excludePaths: ['venv/', '.venv/', 'static/', 'media/', 'migrations/'],
    customPaths: ['src/', 'apps/'],
  },
  go: {
    indicators: ['go.mod', 'go.sum'],
    excludePaths: ['vendor/', 'bin/'],
    customPaths: ['cmd/', 'internal/', 'pkg/'],
  },
  rust: {
    indicators: ['Cargo.toml', 'Cargo.lock', 'src/'],
    excludePaths: ['target/'],
    customPaths: ['src/', 'crates/'],
  },
  general: {
    indicators: [],
    excludePaths: ['.git/', '.svn/', '.hg/', '.DS_Store', 'Thumbs.db'],
    customPaths: [],
  },
} as const;

export type FrameworkName = keyof typeof FRAMEWORK_PATTERNS;

export const DEFAULT_EXCLUDED_PATTERNS = [
  '*.jpg',
  '*.jpeg',
  '*.png',
  '*.gif',
  '*.ico',
  '*.svg',
  '*.webp',
  '*.mp3',
  '*.mp4',
  '*.wav',
  '*.avi',
  '*.mov',
  '*.zip',
  '*.tar',
  '*.gz',
  '*.rar',
  '*.7z',
  '*.exe',
  '*.dll',
  '*.so',
  '*.dylib',
  '*.woff',
  '*.woff2',
  '*.ttf',
  '*.eot',
  '*.pdf',
  '*.doc',
  '*.docx',
  '*.xls',
  '*.xlsx',
  '*.min.js',
  '*.min.css',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
] as const;

/**
 * Filename/path globs for files that may carry secrets and must be hidden from
 * AI CLI agents. The worker masks each match with an empty read-only file inside
 * the cli-exec sandbox (CLI-agnostic read-block — see
 * packages/worker/src/queues/cli-exec/secret-mask.ts). Matched with
 * tinyglobby/picomatch semantics under `dot: true`, so both `**` and `*.ext`
 * work and leading-dot files are matched.
 *
 * Bare `*.sql` is intentionally NOT here: it would mask schema/migration SQL
 * the agent must read (e.g. this repo's database migrations). Users who treat
 * `.sql` as dumps add it per-repo via `secretMaskDenyExtend`.
 */
export const DEFAULT_SECRET_DENY_GLOBS = [
  // env files
  '**/.env',
  '**/.env.*',
  // private keys / certificates
  '**/*.pem',
  '**/*.key',
  '**/*.p12',
  '**/*.pfx',
  '**/*.p8',
  '**/*.jks',
  '**/*.keystore',
  '**/*.asc',
  // ssh keys
  '**/id_rsa',
  '**/id_dsa',
  '**/id_ecdsa',
  '**/id_ed25519',
  '**/*_rsa',
  '**/.ssh/**',
  // cloud / service-account credentials
  '**/.aws/credentials',
  '**/.aws/config',
  '**/service-account*.json',
  '**/gcp-*.json',
  '**/.azure/**',
  '**/kubeconfig',
  '**/.kube/config',
  '**/.docker/config.json',
  // package / registry auth
  '**/.npmrc',
  '**/.pypirc',
  '**/.netrc',
  '**/.git-credentials',
  // Browser authentication snapshots hold reusable cookies and bearer tokens.
  '**/.auth/**',
  '**/storage-state*.json',
  '**/storageState*.json',
  '**/storage_state*.json',
  '**/.cargo/credentials*',
  '**/.terraformrc',
  // framework config secrets (Drupal/PHP). settings.local.php holds real DB
  // creds + hash salt and is normally untracked; a tracked settings.php is
  // skipped by the untracked filter, so only a local creds-bearing one is
  // masked. The `default.settings.php` / `settings.example.php` scaffolding is
  // NOT matched (different basename), so it stays readable.
  '**/settings.local.php',
  '**/settings.php',
  // terraform state / vars
  '**/*.tfstate',
  '**/*.tfstate.*',
  '**/*.tfvars',
  '**/*.tfvars.json',
  // backups / editor leftovers
  '**/*.bak',
  '**/*.bckp',
  '**/*.bkp',
  '**/*.backup',
  '**/*.old',
  '**/*.orig',
  '**/*~',
  '**/*.swp',
  '**/*.swo',
  // database dumps
  '**/*.dump',
  '**/*.dmp',
  '**/*.bson',
  '**/*.rdb',
  '**/*.sql.gz',
  '**/*.sql.bz2',
  '**/*.sql.xz',
  '**/*.sql.zst',
  '**/dump.sql',
  '**/*-dump.sql',
  '**/*.dump.sql',
  '**/backup*.sql',
  '**/*-backup.sql',
  '**/db_backup*',
  // local databases
  '**/*.sqlite',
  '**/*.sqlite3',
  // misc secret stores
  '**/secrets.*',
  '**/*secret*.{yml,yaml}',
  '**/.vault-token',
  '**/*.gpg',
] as const;

/**
 * Globs that stay readable even when they also match a deny glob: example/sample
 * configs and public-key material. Applied as ignore patterns over the matches,
 * so e.g. `.env.example` survives the `.env.*` deny.
 */
export const DEFAULT_SECRET_CARVEOUTS = [
  '**/*.example',
  '**/*.sample',
  '**/*.template',
  '**/*.dist',
  '**/*.defaults',
  '**/example.*',
  '**/*.pub',
  '**/known_hosts',
  '**/*.tfvars.example',
] as const;

/**
 * Directories never scanned for secrets (performance + relevance). A secret
 * planted inside one of these is not a new leak: an agent would have had to read
 * the original to copy it there.
 */
export const SECRET_SCAN_IGNORE_DIRS = [
  '**/.git/**',
  '**/node_modules/**',
  '**/vendor/**',
  '**/dist/**',
  '**/build/**',
  '**/.next/**',
] as const;

/** Max masks emitted per invocation; excess is dropped with a warning. */
export const SECRET_MASK_LIMIT = 500;

export interface SecretMaskGlobs {
  /** Patterns to match — the files to mask. */
  deny: string[];
  /** Patterns to ignore — carve-outs, per-repo allow list, structural dirs. */
  ignore: string[];
}

/**
 * Effective deny/ignore glob sets for a repo's secret masking:
 *   deny   = DEFAULT_SECRET_DENY_GLOBS ∪ denyExtend
 *   ignore = DEFAULT_SECRET_CARVEOUTS ∪ allow ∪ SECRET_SCAN_IGNORE_DIRS
 * The matcher returns files matching `deny` minus those matching `ignore`, so
 * `allow` un-masks specific files and `denyExtend` adds globs.
 */
export function computeEffectiveSecretGlobs(opts: {
  allow?: string[] | null;
  denyExtend?: string[] | null;
}): SecretMaskGlobs {
  const deny = [...new Set([...DEFAULT_SECRET_DENY_GLOBS, ...(opts.denyExtend ?? [])])];
  const ignore = [
    ...new Set([...DEFAULT_SECRET_CARVEOUTS, ...(opts.allow ?? []), ...SECRET_SCAN_IGNORE_DIRS]),
  ];
  return { deny, ignore };
}

export { TASK_SCOPE_RULES } from './task-scope-rules.js';

/** Structural repository preparation failures; display copy is never a recovery gate. */
export const REPOSITORY_ERROR_CODES = {
  CHECKOUT_REPAIR_NEEDED: 'checkout_repair_needed',
  SOURCE_REPAIR_NEEDED: 'source_repair_needed',
} as const;

export type RepositoryErrorCode =
  (typeof REPOSITORY_ERROR_CODES)[keyof typeof REPOSITORY_ERROR_CODES];
