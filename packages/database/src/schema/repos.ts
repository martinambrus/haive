import {
  pgTable,
  primaryKey,
  uuid,
  text,
  varchar,
  boolean,
  integer,
  bigint,
  jsonb,
  timestamp,
  index,
  uniqueIndex,
  check,
  pgEnum,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import { users } from './auth.js';
import { tasks, type MergeResolveState } from './tasks.js';
import { envTemplates } from './env.js';
import { customBundles } from './bundles.js';

export const repoSourceEnum = pgEnum('repo_source', [
  'local_path',
  'git_https',
  'github_https',
  'github_oauth',
  'gitlab_https',
  'upload',
  // Greenfield: no remote and no local tree. The repo-queue INIT job creates the
  // storage dir, `git init`s it and lands one commit, so every downstream
  // resolver (worktrees, mounts, the .haive-data mirror) sees a normal repo.
  'blank',
]);
export const repoStatusEnum = pgEnum('repo_status', ['cloning', 'ready', 'error']);

// --- Repositories --------------------------------------------------------

export const repositories = pgTable(
  'repositories',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 255 }).notNull(),
    source: repoSourceEnum('source').notNull(),
    localPath: text('local_path'),
    remoteUrl: text('remote_url'),
    branch: varchar('branch', { length: 255 }).default('main'),
    status: repoStatusEnum('status').notNull().default('ready'),
    statusMessage: text('status_message'),
    detectedFramework: varchar('detected_framework', { length: 64 }),
    detectedLanguages: jsonb('detected_languages').$type<Record<string, number>>(),
    fileTree: jsonb('file_tree').$type<string[]>(),
    /** Repo-level RAG scope exclusion list: gitignore-style path globs excluded
     *  from RAG population (onboarding 10-rag-populate) and task-end reindex
     *  (02-pre-rag-sync / 11c-rag-reindex). DENYLIST semantics: a path NOT listed
     *  here is IN scope (including brand-new folders from later tasks), so new
     *  features are auto-indexed; only listed paths (built-in framework code —
     *  Drupal core/contrib, vendor, ...) are skipped. Chosen during onboarding at
     *  the 09_7-rag-source-selection step (seeded from the mining pick / framework
     *  patterns) and user-editable later via the repos-page tree editor. This is
     *  the RAG scope ONLY — the KB + skill mining scope (08/09-qa/09_5/09_5b) is
     *  task-local, kept in 06_7's step output, and is NOT stored here. NULL =
     *  onboarding has not produced a list yet (the repos-page editor stays hidden).
     *  Distinct from secretMask* which hides secret files. */
    scopeExcludeGlobs: jsonb('scope_exclude_globs').$type<string[]>(),
    /** Repo-level snapshot of the onboarding-derived ENVIRONMENT (raw 01-env-detect
     *  `.data` + 02-detection-confirmation confirmed values), so a workflow task can
     *  resolve the repo's stack WITHOUT looking up the onboarding task's step
     *  outputs — which don't exist after a fresh clone on another machine. Written
     *  by 02-detection-confirmation.apply, carried in the project state record
     *  (`project/environment.json`; the retired `.haive-data/environment.json` is still read on clone
     *  when the record holds none). Shape = @haive/shared OnboardingEnvironmentMirror
     *  (kept loose here to avoid a database->shared import cycle). NULL = not onboarded
     *  (consumers fall back to the onboarding-task lookup). */
    onboardingEnvironment: jsonb('onboarding_environment').$type<Record<string, unknown>>(),
    /** Repo-level snapshot of the onboarding-derived TOOLING prefs (the
     *  04-tooling-infrastructure `output.tooling`: ragMode, embeddingModel, etc. —
     *  incl. machine-specific infra like ollamaUrl for LOCAL use). Written by
     *  04-tooling-infrastructure.apply, carried in the project state record
     *  (`settings/onboarding-tooling.json`) MINUS the infra keys (those don't travel between
     *  machines); the retired `.haive-data/tooling.json` is still read on clone when the record
     *  holds none. Shape =
     *  @haive/shared OnboardingToolingMirror. NULL = fall back to the onboarding-task
     *  04-tooling output lookup. */
    onboardingTooling: jsonb('onboarding_tooling').$type<Record<string, unknown>>(),
    /** When an onboarding RUN finished for this repository, as opposed to when its
     *  artifacts appeared on disk. NULL = no onboarding run has completed here.
     *
     *  The four on-disk markers the API checks (.claude/agents, .claude/skills,
     *  workflow-config.json, the knowledge base) are all written by step 07 of 27, so
     *  they say "a run got a third of the way in", not "a run finished" — a cancelled
     *  run and a LIVE one both left them. Stamped by the worker's markTaskCompleted for
     *  an `onboarding` task (cancel and fail write through their own functions and never
     *  stamp), set by hand via POST /repos/:id/mark-onboarded when a run failed at a late
     *  step with everything already built, and cleared by the artifact reset.
     *
     *  Not sufficient on its own: the verdict still requires the markers to be present,
     *  so a hand-deleted `.claude/` reads as not onboarded however this column is set. */
    onboardedAt: timestamp('onboarded_at'),
    /** The last commit whose code has been folded into this repository's KNOWLEDGE BASE,
     *  and the same for its PLAN. NULL means the repository has never been tracked — the
     *  legacy state for every repository that existed before this column, and a state that
     *  stays legal forever (the first run stamps the branch point and reviews nothing, the
     *  same no-backfill stance as `onboarded_at`).
     *
     *  Code reaches a repository from outside Haive — a teammate pushes, the user commits
     *  from their own editor, a plan-mirror PULL merges origin into the checkout. The
     *  working tree sees it (00a-sync-base fetches and fast-forwards) and the RAG index
     *  sees it (02-pre-rag-sync re-collects every file and dedupes on chunk_hash, so it
     *  never asks what changed). Nothing else did: the KB prompt is built from the task's
     *  own `filesTouched` and the plan reconcile from the task's own merge-base diff.
     *
     *  TWO columns rather than one because the two catch-up steps are independently
     *  skippable, declinable and failable, and stamping both when only one reached a
     *  decision would silently swallow the other's gap.
     *
     *  Each holds the branch point the step actually REVIEWED THROUGH, never the base tip
     *  at completion: 12-worktree-cleanup can merge commits that landed after the step ran,
     *  and claiming those as reviewed is the one direction this must never fail in. The
     *  cost is that the task's OWN commits then fall inside the next task's range, which is
     *  why the range subtracts the shas Haive recorded (see `_external-drift.ts`). */
    kbSyncedCommit: varchar('kb_synced_commit', { length: 40 }),
    planSyncedCommit: varchar('plan_synced_commit', { length: 40 }),
    storagePath: text('storage_path'),
    sizeBytes: integer('size_bytes'),
    credentialsSecretId: uuid('credentials_secret_id').references(() => repoCredentials.id, {
      onDelete: 'set null',
    }),
    /** Snapshot of template_ids that the worker's template manifest expanded
     *  to non-empty renderings against this repo's render context (gating
     *  applied: e.g. drupal-php-lsp items only listed when the user opted into
     *  php-extended LSP). Populated on every onboarding/upgrade/rollback apply,
     *  and by a project-state sync that changes the render context of a repository with a claim.
     *  Null for repos onboarded before this column existed — API treats null
     *  as "use the live row set as the applicable domain". */
    applicableTemplateIds: text('applicable_template_ids').array(),
    /** Writable-local mode: when true, a `local_path` repo's working tree was
     *  copied into the haive_repos volume at import (storage_path points into
     *  the volume) so the workflow can write/commit against a snapshot instead
     *  of the read-only host bind mount. False (default) = reference the host
     *  directory in place, read-only end to end. */
    writable: boolean('writable').notNull().default(false),
    rtkEnabled: boolean('rtk_enabled').notNull().default(true),
    /** Per-repo RTK version pin (bare semver, e.g. "0.42.4"). NULL = use the
     *  Haive default version baked into the composed-image runtime-tools layer.
     *  A set value pins that rtk release for this repo's environment images;
     *  changing it changes the composed-image hash, forcing a rebuild. */
    rtkVersion: text('rtk_version'),
    /** Per-repo LSP server version pins, keyed by lsp key (intelephense, vtsls,
     *  pyright, gopls, solargraph). Missing entry / null value = latest/unpinned.
     *  Stored repo-level (not only in the env-template declaredDeps, which
     *  01-declare-deps rebuilds each task) so the pins survive env-replicate
     *  re-derivation; 01-declare-deps injects them into declaredDeps so the
     *  Dockerfile render picks them up. */
    lspServerVersions: jsonb('lsp_server_versions').$type<Record<string, string | null>>(),
    /** Per-repo chrome-devtools-mcp version pin (null = latest). Repo-level for
     *  the same survival reason; injected into declaredDeps for the env-image
     *  install line and the operative MCP launcher pin. */
    chromeDevtoolsMcpVersion: text('chrome_devtools_mcp_version'),
    /** Per-repo override of the active LSP server set (env keys, e.g.
     *  intelephense, vtsls, pyright). NULL = no override → 01-declare-deps uses
     *  the form/onboarding-derived set. Set by the tooling management page to
     *  enable/disable LSP servers after onboarding; injected into declaredDeps
     *  so it survives the per-task declare-deps rebuild. */
    lspServers: text('lsp_servers').array(),
    /** Secret-file masking (Tier 1, default on): when true the worker hides
     *  files matching the secret deny-list (DEFAULT_SECRET_DENY_GLOBS ∪
     *  secretMaskDenyExtend, minus carve-outs and secretMaskAllow) from AI CLI
     *  agents by mounting empty read-only files over them in the cli-exec
     *  sandbox. Untracked files only. The running app (ddev/app-runner) still
     *  sees the real files (separate mount, no masks). */
    secretMaskEnabled: boolean('secret_mask_enabled').notNull().default(true),
    /** Per-repo un-mask escape hatch: globs that stay readable to the agent even
     *  if they match a deny glob (e.g. a repo whose tooling genuinely needs the
     *  agent to read a specific env file). */
    secretMaskAllow: jsonb('secret_mask_allow').$type<string[]>().notNull().default([]),
    /** Extra globs to mask on top of the built-in deny-list, for repo-specific
     *  conventions (e.g. `*.sql` when a repo treats SQL files as dumps rather
     *  than schema/migrations). */
    secretMaskDenyExtend: jsonb('secret_mask_deny_extend').$type<string[]>().notNull().default([]),
    /** Per-repo enable for the pull-request close-out workflow: when true (and the
     *  global CONFIG_KEYS.PR_WORKFLOW_ENABLED is on), the 12-worktree-cleanup step
     *  offers the create_pr action for this repo. Default TRUE — the global switch is
     *  the real gate (staged rollout, default off), so per-repo is an opt-OUT: once an
     *  admin enables the feature globally, every eligible repo (origin remote + a
     *  credential with a forge provider) surfaces the option without the user having to
     *  find the tooling-page toggle. Turn it off per repo to suppress the option there. */
    prWorkflowEnabled: boolean('pr_workflow_enabled').notNull().default(true),
    /** Per-repo opt-OUT for learned step guidance. When true (and the global
     *  CONFIG_KEYS.STEP_GUIDANCE_ENABLED is on), approved guidance items for this
     *  repo are appended to the relevant step prompts, and 11e-prompt-guidance
     *  offers new candidates at the end of a run. Default TRUE for the same reason
     *  as prWorkflowEnabled above: the global switch is the real gate (staged
     *  rollout, default off), so per-repo exists to silence one noisy repo without
     *  turning the feature off everywhere. */
    stepGuidanceEnabled: boolean('step_guidance_enabled').notNull().default(true),
    /** Per-repo review-dimension policy: the ids (see REVIEW_DIMENSIONS in
     *  @haive/shared/review) the reviewing steps score a change against.
     *  NULL = no override, i.e. every dimension — which is what every row held
     *  before the setting existed and what the reviewers did. Nullable rather
     *  than notNull-with-a-default for that reason: `[]` (score nothing) and
     *  "never chosen" must stay distinguishable, same as lspServers above.
     *  A task may narrow this further via tasks.review_dimensions, but only for
     *  the REVIEW steps — discovery (03) and the spec writer (04) run before the
     *  run-config form and follow this repo-level value. */
    reviewDimensions: text('review_dimensions').array(),
    /** When an embedding call failed against a RAG index that already holds real
     *  vectors. NULL = healthy. This is the STRUCTURAL column every reader gates
     *  on — `ragEmbedDegradedReason` beside it is display copy that outlives the
     *  state it describes (see the message-column rule in AGENTS.md), so a banner
     *  keyed on the text alone would render a phantom failure after a repair.
     *  Set by the ingest steps via `_rag-embed-health.ts`, cleared by a retry. */
    ragEmbedDegradedAt: timestamp('rag_embed_degraded_at'),
    /** Why it degraded, in the words shown to the user. Nothing branches on it. */
    ragEmbedDegradedReason: text('rag_embed_degraded_reason'),
    /** The user's accepted verdict: run this repo's RAG on lexical search alone.
     *  Hash vectors are not a neutral fallback — they are noise in the dense half
     *  of the RRF fusion and can outrank a genuine lexical hit — so "accept the
     *  degradation" forces `ragHybridSearch`'s existing lexical-only branch rather
     *  than embedding a query into a space the stored rows do not share. */
    ragEmbedLexicalOnly: boolean('rag_embed_lexical_only').notNull().default(false),
    /** Deterministic form login for browser testing (default: absent = disabled).
     *
     *  Holds only the SHAPE of the login — where it is and how to recognise success.
     *  The username and password live in user_secrets under `app_auth:<repoId>:*`,
     *  because this row is read into prompts and step outputs all over the codebase
     *  and a credential in it would leak by a dozen routes.
     *
     *  Selector-based rather than natural language on purpose: the login runs in
     *  browser-login.js inside the runner, with no model involved, which is the only
     *  way the credentials never reach a CLI provider's context. */
    appAuth: jsonb('app_auth').$type<{
      enabled: boolean;
      loginUrl: string;
      usernameSelector: string;
      passwordSelector: string;
      submitSelector: string;
      successCondition: { type: 'url_contains' | 'element_present'; value: string };
    } | null>(),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
    /** When the onboarding artifacts were last reset. The reset supersedes artifact rows but
     *  cannot touch `task_steps`, so a pre-reset run's `wroteFiles` still names paths it wrote
     *  and the reset then deleted — provenance is read only from runs that started after this.
     *  NULL is every repo that has never been reset, and reads exactly as it always did.
     *  Declared LAST so `ALTER TABLE ADD COLUMN` and `drizzle-kit push` agree on column order. */
    onboardingResetAt: timestamp('onboarding_reset_at'),
    /** Held while something is rewriting this repository's ROOT exclusively — the
     *  onboarding-artifact reset, or a repo-queue job that `rm -rf`s and rebuilds the tree.
     *  RECIPROCAL: both take it, so whichever arrives second refuses. A one-directional check
     *  leaves the window where a rebuild has already passed it and the reset claims before
     *  `rm(dest)` runs. A claim, not a lock: one committed row write, no transaction spanning the
     *  filesystem work and no pooled connection pinned — the repo worker and the task worker share
     *  ONE `max: 10` pool, so holding a connection across `rm -rf` + `copyTree` deadlocks it.
     *  A writer killed mid-job leaves this set, which `ROOT_CLAIM_STALE_MS` bounds.
     *  Declared LAST so `ALTER TABLE ADD COLUMN` and `drizzle-kit push` agree on column order. */
    rootClaimedAt: timestamp('root_claimed_at'),
    /** Which kind of writer holds it, carried only so a refusal can name what it is waiting for.
     *  Nothing branches on it — the exclusion is mutual either way. */
    rootClaimKind: text('root_claim_kind'),
    /** WHO holds it, as an identity rather than a moment. `root_claimed_at` cannot answer that on
     *  its own: two callers can generate the same millisecond, so a caller whose claiming write
     *  threw before committing could read the winner's identical stamp and conclude the claim was
     *  its own — two writers, one tree. Compared only where ownership must be PROVEN (the
     *  reconciliation after an ambiguous write); renewal and release still match on the stamp,
     *  since the CAS already guarantees one holder. NULL means "claimed before this column
     *  existed", which the reconciliation treats as unprovable and refuses.
     *  Declared LAST so `ALTER TABLE ADD COLUMN` and `drizzle-kit push` agree on column order. */
    rootClaimOwner: text('root_claim_owner'),
    /** The context the templates were last written from, with the RTK choice flag beside it.
     *  NULL until onboarding, an upgrade or a rollback records one. */
    renderContext: jsonb('render_context'),
    /** `{ test?, lint?, typecheck? }`: a key absent is Auto, `null` is Off, a string is a custom command. */
    verifyCommands: jsonb('verify_commands'),
    /** The switch restricts, not the grant list: with it on, deleting the last listed account leaves none allowed. */
    integrationsRestricted: boolean('integrations_restricted').notNull().default(false),
    /** When a person last switched RTK here, on the Tooling page or in the RTK question. NULL: never.
     *  Declared LAST so `ALTER TABLE ADD COLUMN` and `drizzle-kit push` agree on column order. */
    rtkChoiceMadeAt: timestamp('rtk_choice_made_at'),
    /** The repository's own AGENTS.md rules block, synced as `settings/agent-rules.md`. NULL follows
     *  Haive's live default rules; any text, the empty string included, is an explicit override.
     *  Declared LAST so `ALTER TABLE ADD COLUMN` and `drizzle-kit push` agree on column order. */
    agentRulesOverride: text('agent_rules_override'),
    /** Structural recovery state; written with status and cleared outside error. */
    errorCode: text('error_code'),
    /** Actual symbolic HEAD last observed by the worker, not the configured branch above.
     *  NULL means detached, unreadable or never observed. Reset awaits a fresh observation;
     *  it ignores this stored value if that observation fails or times out.
     *  Declared LAST so ALTER TABLE and drizzle-kit push agree on column order. */
    checkoutBranch: text('checkout_branch'),
    /** Trusted repair intent, outside the repository sandbox. Declared LAST for migration parity. */
    remoteRelinkIntent: uuid('remote_relink_intent'),
    /** Queued/running refresh work, independent of checkout availability. LAST for migration parity. */
    refreshPending: boolean('refresh_pending').notNull().default(false),
    /** BullMQ job owning refreshPending; only that job may clear it. LAST for migration parity. */
    refreshJobId: text('refresh_job_id'),
    /** One-time legacy inode-alias repair. LAST for migration column-order parity. */
    worktreeAliasesSweptAt: timestamp('worktree_aliases_swept_at'),
    /** Bounded discovery cursor; its inode names live in worktree_alias_names. LAST for parity. */
    worktreeAliasScan: jsonb('worktree_alias_scan').$type<{
      cursor: string;
      examined: number;
      complete: boolean;
      pass?: number;
      detached?: number;
      skipped?: Record<string, number>;
      retry?: { attempts: number; retryAt: number };
      outcome?: 'done' | 'done-with-skips';
    }>(),
    /** Structural drain/defer/failure reason, independent of display copy. LAST for parity. */
    checkoutSessionReason: text('checkout_session_reason'),
    /** Preserved rebuild siblings, as basenames under the owner's storage directory. LAST for parity. */
    checkoutAsidePaths: jsonb('checkout_aside_paths').$type<string[]>().notNull().default([]),
    /** Preparation whose rebuild owes an aside notice, including redelivery. LAST for parity. */
    checkoutAsideJobId: text('checkout_aside_job_id'),
    /** Exact repository-relative paths exempt from cross-task file overlap. LAST for parity. */
    claimHotspots: jsonb('claim_hotspots').$type<string[]>().notNull().default([]),
    /** Installation-local tooling grants; never exported to a repository mirror. LAST for parity. */
    projectToolingConsent: jsonb('project_tooling_consent'),
    /** Opt-in checks in 07's non-DDEV integration workspace. LAST for migration parity. */
    checksInImplementation: boolean('checks_in_implementation').notNull().default(false),
    /** Opt-in `Haive-Verification` commit trailer. LAST for migration parity. */
    verificationTrailerEnabled: boolean('verification_trailer_enabled').notNull().default(false),
    /** Tracked files an onboarding reset removed, with their HEAD blob ids, for the next
     *  onboarding or upgrade commit to stage. LAST for migration parity. */
    onboardingResetRemovals: jsonb('onboarding_reset_removals').$type<
      { path: string; oid: string }[] | null
    >(),
  },
  (table) => [
    index('repositories_user_id_idx').on(table.userId),
    index('repositories_status_idx').on(table.status),
  ],
);

/** The record `.haive-data/state/` was last written from. */
export const projectStateSync = pgTable('project_state_sync', {
  repositoryId: uuid('repository_id')
    .primaryKey()
    .references(() => repositories.id, { onDelete: 'cascade' }),
  baseSnapshot: jsonb('base_snapshot').notNull(),
  lastError: text('last_error'),
  updatedAt: timestamp('updated_at').notNull().defaultNow(),
  syncedHash: text('synced_hash'),
  syncedHead: text('synced_head'),
});

/** One unit of the project state record that this install and the checkout both changed, differently,
 *  since the base they shared. `base`, `local` and `incoming` hold `{ "v": <value> }`; NULL is a side
 *  that has no such unit. A row with no `resolved_at` is pending. */
export const projectStateConflicts = pgTable(
  'project_state_conflicts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    unit: text('unit').notNull(),
    base: jsonb('base'),
    local: jsonb('local'),
    incoming: jsonb('incoming'),
    detectedAt: timestamp('detected_at').notNull().defaultNow(),
    resolution: text('resolution'),
    resolvedAt: timestamp('resolved_at'),
    resolvedBy: uuid('resolved_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (table) => [
    uniqueIndex('project_state_conflicts_pending_idx')
      .on(table.repositoryId, table.unit)
      .where(sql`resolved_at IS NULL`),
  ],
);

/** Revisioned outbox for the project state record: a mutation of anything the record carries bumps
 *  `revision` in its own transaction, and a record write advances `written_revision` to the revision
 *  it read. `revision > written_revision` is the durable retry signal the worker's sweep reads. */
export const projectStateOutbox = pgTable(
  'project_state_outbox',
  {
    repositoryId: uuid('repository_id')
      .primaryKey()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull().default(0),
    writtenRevision: integer('written_revision').notNull().default(0),
    lastError: text('last_error'),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
    writeIntent: jsonb('write_intent'),
    rulesReconcileIntent: jsonb('rules_reconcile_intent').$type<
      | { phase: 'deferred'; taskId: string }
      | {
          phase: 'ready';
          taskId: string;
          before: string | null;
          after: string | null;
          resetAt: string | null;
        }
    >(),
    /** Captured projection metadata by checkout path, retained until a successful re-sync. */
    keptMetadata:
      jsonb('kept_metadata').$type<
        Record<string, NonNullable<MergeResolveState['keptMetadata']>>
      >(),
  },
  (table) => [
    check('project_state_outbox_revision_nonnegative', sql`${table.revision} >= 0`),
    check('project_state_outbox_written_nonnegative', sql`${table.writtenRevision} >= 0`),
    check(
      'project_state_outbox_written_not_ahead',
      sql`${table.writtenRevision} <= ${table.revision}`,
    ),
    index('project_state_outbox_dirty_idx')
      .on(table.repositoryId)
      .where(sql`${table.writtenRevision} < ${table.revision}`),
  ],
);

export const repoUploads = pgTable(
  'repo_uploads',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name'),
    branch: varchar('branch', { length: 255 }).default('main'),
    filename: text('filename').notNull(),
    archiveFormat: varchar('archive_format', { length: 16 }).notNull(),
    totalSize: bigint('total_size', { mode: 'number' }).notNull(),
    bytesReceived: bigint('bytes_received', { mode: 'number' }).notNull().default(0),
    chunkSize: integer('chunk_size').notNull(),
    archivePath: text('archive_path').notNull(),
    status: varchar('status', { length: 16 }).notNull().default('uploading'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
  },
  (table) => [
    index('repo_uploads_user_id_idx').on(table.userId),
    index('repo_uploads_status_idx').on(table.status),
  ],
);

export const repoCredentials = pgTable(
  'repo_credentials',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    label: varchar('label', { length: 255 }).notNull(),
    host: varchar('host', { length: 255 }).notNull(),
    usernameEncrypted: text('username_encrypted').notNull(),
    secretEncrypted: text('secret_encrypted').notNull(),
    encryptedDek: text('encrypted_dek').notNull(),
    /** Optional commit identity for every repository bound to this credential.
     *  Overrides the user's global `users.git_name`/`users.git_email`. Set both or
     *  neither — a half-filled pair is rejected at the API and ignored by
     *  resolveGitEnv, so a commit can never be authored `Work Name <personal@email>`.
     *  Plaintext like the user-level columns: these are stamped into every commit
     *  object and pushed to the remote, so they are not secrets. */
    gitName: text('git_name'),
    gitEmail: text('git_email'),
    /** Which forge this credential authenticates against, selecting the PR/MR REST
     *  client used at task close (github | gitea | gitlab | bitbucket_cloud |
     *  bitbucket_server; see @haive/shared forgeProviderSchema). NULL = git-over-HTTPS
     *  only, no PR creation. Stored explicitly because a hostname cannot reveal the
     *  forge software for self-hosted installs. */
    provider: varchar('provider', { length: 32 }),
    /** Optional override for the forge REST API base URL, for self-hosted installs
     *  where the per-provider convention (<host>/api/v1, /api/v4, ...) does not hold
     *  (subpath / reverse-proxy deployments). NULL = derive from host + provider. */
    apiBaseUrl: text('api_base_url'),
    createdAt: timestamp('created_at').notNull().defaultNow(),
    updatedAt: timestamp('updated_at').notNull().defaultNow(),
    /** The provider's id for the account whose sign-in made this credential; NULL for one typed by
     *  hand, which a sign-in never rewrites. A later sign-in to that account on this host takes the
     *  credential back instead of adding a second one. */
    signInAccountId: text('sign_in_account_id'),
  },
  (table) => [
    index('repo_credentials_user_id_idx').on(table.userId),
    index('repo_credentials_host_idx').on(table.host),
  ],
);

/** Outbox for the cleanup a deleted repository leaves behind. The row is written in the delete's
 *  own transaction, so a lost enqueue still leaves the record; the worker deletes it once the job
 *  has run, and a sweep re-enqueues the ones that stay. No foreign key: the repository row is gone. */
export const repoCleanups = pgTable(
  'repo_cleanups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id').notNull(),
    repositoryId: uuid('repository_id').notNull(),
    kind: text('kind').notNull(),
    payload: jsonb('payload').notNull(),
    attempts: integer('attempts').notNull().default(0),
    lastEnqueuedAt: timestamp('last_enqueued_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('repo_cleanups_kind_check', sql`${table.kind} in ('rag', 'resources')`),
    index('repo_cleanups_created_at_idx').on(table.createdAt),
  ],
);

export const repositoriesRelations = relations(repositories, ({ one, many }) => ({
  user: one(users, { fields: [repositories.userId], references: [users.id] }),
  credentials: one(repoCredentials, {
    fields: [repositories.credentialsSecretId],
    references: [repoCredentials.id],
  }),
  tasks: many(tasks),
  envTemplates: many(envTemplates),
  customBundles: many(customBundles),
}));

export const repoCredentialsRelations = relations(repoCredentials, ({ one, many }) => ({
  user: one(users, { fields: [repoCredentials.userId], references: [users.id] }),
  repositories: many(repositories),
  customBundles: many(customBundles),
}));

export const repoUploadsRelations = relations(repoUploads, ({ one }) => ({
  user: one(users, { fields: [repoUploads.userId], references: [users.id] }),
}));

/** Sparse discovery journal: only multiply-linked names are recorded, at most the sweep's cap. */
export const worktreeAliasNames = pgTable(
  'worktree_alias_names',
  {
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    dev: text('dev').notNull(),
    ino: text('ino').notNull(),
  },
  (table) => [primaryKey({ columns: [table.repositoryId, table.path] })],
);
