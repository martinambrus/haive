import { projectToolingRoutes } from './project-tooling-consent.js';
import { claimHotspotsSchema } from '@haive/shared/task-claim-paths';
import { isDeepStrictEqual } from 'node:util';
import { UserPostgresDsnError } from '@haive/shared/egress';
import { Hono } from 'hono';
import { and, desc, eq, isNull, or, sql, inArray } from 'drizzle-orm';
import {
  canonicalUuid,
  isRootClaimLive,
  lockRepositoryTasksKey,
  schema,
  type DbTx,
} from '@haive/database';
import { z } from 'zod';
import {
  deriveRenderTargets,
  normalizeAgentRulesOverride,
  normalizeChromeDevtoolsMcpVersion,
  readRenderContextColumn,
  recordedCliTargets,
  sameValue,
  completeRecordedCliMembership,
  recoverCliMembership,
} from '@haive/shared/project-state';
import {
  isVersionToken,
  VERSION_TOKEN_REQUIREMENT,
  CHECKOUT_HOLDING_TASK_STATUSES,
  LSP_KEY_SET,
  LSP_SERVER_OPTIONS,
  ONBOARDING_ENVIRONMENT_SCHEMA_VERSION,
  ONBOARDING_TOOLING_SCHEMA_VERSION,
  TOOL_INSTALL_METADATA,
  appLoginDestinations,
  configService,
  logger,
  decideImportedMcpServers,
  pendingImportedMcpServers,
  sendsSecretElsewhere,
  userSecretsService,
  verifyCommandsSchema,
  type OnboardingEnvironmentMirror,
  type OnboardingToolingMirror,
  type ToolName,
} from '@haive/shared';
import { rtkEnabledUpdate, convergeRtkQuestion } from '@haive/shared/rtk-enabled';
import { markProjectStateDirty } from '@haive/shared/project-state-outbox';
import {
  RAG_TABLE,
  openExistingRagDatabase,
  ragDatabaseName,
  ragRowsAwaitReembed,
  resolveRagConnection,
  tryAcquireRagSyncLock,
  type RagConnection,
  type RagSyncLock,
  type RagMode,
} from '@haive/shared/rag';
import {
  ALL_REVIEW_DIMENSION_IDS,
  REVIEW_DIMENSIONS,
  normalizeReviewDimensionIds,
} from '@haive/shared/review';
import { getDb } from '../db.js';
import { boundedLockWait, REPOSITORY_BUSY } from '../lib/repository-busy.js';
import { readOptionalJsonObject, requireJsonObject } from '../lib/json-object.js';
import { insertAuditEvent, logAuditEvent, type AuditEvent } from '../lib/audit.js';
import { summarizeSecurityFields } from '@haive/shared/audit';
import { getRedis } from '../redis.js';
import { requireAuth } from '../middleware/auth.js';
import { HttpError, type AppEnv } from '../context.js';

export const toolingUpgradeRoutes = new Hono<AppEnv>();
toolingUpgradeRoutes.use('*', requireAuth);
toolingUpgradeRoutes.route('/', projectToolingRoutes);

/** Display and observed-set mutation share canonical recorded membership. The raw column still
 * controls admission: historical names alone never materialize a portable render context. */
async function loadRepositoryCliMembership(
  db: Pick<ReturnType<typeof getDb>, 'select'>,
  repositoryId: string,
  userId: string,
  context: unknown,
) {
  const read = readRenderContextColumn(context);
  const rows =
    read.kind !== 'column' || read.column.cliTargets === undefined
      ? await db
          .select({
            id: schema.onboardingArtifacts.id,
            generatedAt: schema.onboardingArtifacts.generatedAt,
            formValuesSnapshot: schema.onboardingArtifacts.formValuesSnapshot,
          })
          .from(schema.onboardingArtifacts)
          .where(
            and(
              eq(schema.onboardingArtifacts.repositoryId, repositoryId),
              eq(schema.onboardingArtifacts.userId, userId),
              isNull(schema.onboardingArtifacts.supersededAt),
            ),
          )
      : [];
  const recovered = recoverCliMembership(rows);
  const completed =
    read.kind === 'column' ? completeRecordedCliMembership(read.column, recovered) : undefined;
  const names = completed ? recordedCliTargets(completed) : recovered?.cliTargets;
  return { completed, names };
}

/** Per-repo tooling component (RTK, chrome-devtools-mcp, an LSP server). */
interface ToolingComponentStatus {
  /** Stable component id: 'rtk', 'chrome-devtools-mcp', or an lsp key (which may
   *  be 'intelephense-extended' even though its package/tool is 'intelephense'). */
  component: string;
  displayName: string;
  installed: string | null;
  latest: string | null;
  upgradeAvailable: boolean;
}

interface ToolingUpgradeStatusResponse {
  repositoryId: string;
  hasUpgradeAvailable: boolean;
  components: ToolingComponentStatus[];
}

// lsp key (as stored in declaredDeps.lspServers / repo.lspServerVersions) -> the
// tool name whose version cache + package it maps to. intelephense-extended is
// the same intelephense package.
const LSP_KEY_TO_TOOL: Record<string, ToolName> = {
  intelephense: 'intelephense',
  'intelephense-extended': 'intelephense',
  vtsls: 'vtsls',
  pyright: 'pyright',
  gopls: 'gopls',
  solargraph: 'solargraph',
  'rust-analyzer': 'rust-analyzer',
  jdtls: 'jdtls',
};

function parseSemver(v: string): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True when `candidate` is a strictly newer release than `current`. Unparseable
 *  versions never flag an upgrade (so we never prompt a churn/downgrade we can't
 *  reason about). */
function isNewer(candidate: string, current: string): boolean {
  const a = parseSemver(candidate);
  const b = parseSemver(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i]! > b[i]!;
  }
  return false;
}

async function loadToolVersions(
  db: ReturnType<typeof getDb>,
): Promise<Map<string, { versions: string[]; latest: string | null }>> {
  const rows = await db
    .select({
      name: schema.toolPackageVersions.name,
      versions: schema.toolPackageVersions.versions,
      latestVersion: schema.toolPackageVersions.latestVersion,
    })
    .from(schema.toolPackageVersions);
  const map = new Map<string, { versions: string[]; latest: string | null }>();
  for (const r of rows)
    map.set(r.name, { versions: r.versions ?? [], latest: r.latestVersion ?? null });
  return map;
}

/** Newest installable version for a tool: the head of the sorted-desc versions
 *  list (the highest published), falling back to the dist-tag latest. The list
 *  head is preferred because the dist-tag can lag behind the newest publish. */
function newestFor(
  tool: ToolName,
  versionMap: Map<string, { versions: string[]; latest: string | null }>,
): string | null {
  const entry = versionMap.get(tool);
  if (!entry) return null;
  return entry.versions[0] ?? entry.latest ?? null;
}

/** Build the candidate component list from the repo's pins. A component appears
 *  only when explicitly pinned: unpinned (null) means track-latest — RTK is
 *  resolved to the newest release by the composer, LSP/chrome install latest at
 *  build — so an unpinned component is never "behind" and never nags. */
function repoComponents(repo: {
  rtkVersion: string | null;
  lspServerVersions: Record<string, string | null> | null;
  chromeDevtoolsMcpVersion: string | null;
}): { component: string; tool: ToolName; installed: string }[] {
  const out: { component: string; tool: ToolName; installed: string }[] = [];
  if (repo.rtkVersion) out.push({ component: 'rtk', tool: 'rtk', installed: repo.rtkVersion });
  for (const [lspKey, version] of Object.entries(repo.lspServerVersions ?? {})) {
    const tool = LSP_KEY_TO_TOOL[lspKey];
    if (!tool || !version || !TOOL_INSTALL_METADATA[tool].versionPinnable) continue;
    out.push({ component: lspKey, tool, installed: version });
  }
  if (repo.chromeDevtoolsMcpVersion) {
    out.push({
      component: 'chrome-devtools-mcp',
      tool: 'chrome-devtools-mcp',
      installed: repo.chromeDevtoolsMcpVersion,
    });
  }
  return out;
}

toolingUpgradeRoutes.get('/:id/tooling-upgrade-status', async (c) => {
  const userId = c.get('userId');
  const repositoryId = c.req.param('id');
  const db = getDb();

  const repo = await db.query.repositories.findFirst({
    where: and(eq(schema.repositories.id, repositoryId), eq(schema.repositories.userId, userId)),
    columns: {
      id: true,
      rtkVersion: true,
      lspServerVersions: true,
      chromeDevtoolsMcpVersion: true,
    },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');

  const versionMap = await loadToolVersions(db);
  const components: ToolingComponentStatus[] = repoComponents(repo).map(
    ({ component, tool, installed }) => {
      const latest = newestFor(tool, versionMap);
      return {
        component,
        displayName: TOOL_INSTALL_METADATA[tool].displayName,
        installed,
        latest,
        upgradeAvailable: !!latest && isNewer(latest, installed),
      };
    },
  );

  const body: ToolingUpgradeStatusResponse = {
    repositoryId,
    hasUpgradeAvailable: components.some((x) => x.upgradeAvailable),
    components,
  };
  return c.json(body);
});

toolingUpgradeRoutes.post('/:id/tooling-upgrade', async (c) => {
  const userId = c.get('userId');
  const repositoryId = c.req.param('id');
  const db = getDb();

  const repo = await db.query.repositories.findFirst({
    where: and(eq(schema.repositories.id, repositoryId), eq(schema.repositories.userId, userId)),
    columns: {
      id: true,
      rtkVersion: true,
      lspServerVersions: true,
      chromeDevtoolsMcpVersion: true,
    },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');

  // Optional { components: string[] } restricts which to upgrade; absent = all.
  const parsed = z
    .object({ components: z.array(z.string()).optional() })
    .parse(await readOptionalJsonObject(c.req));
  const requested = parsed.components ? new Set(parsed.components) : null;

  const versionMap = await loadToolVersions(db);
  const applied: { component: string; from: string; to: string }[] = [];
  let nextRtk = repo.rtkVersion;
  const nextLsp: Record<string, string | null> = { ...(repo.lspServerVersions ?? {}) };
  let nextChrome = repo.chromeDevtoolsMcpVersion;

  for (const { component, tool, installed } of repoComponents(repo)) {
    if (requested && !requested.has(component)) continue;
    const latest = newestFor(tool, versionMap);
    if (!latest || !isNewer(latest, installed)) continue;
    if (!isVersionToken(latest))
      throw new HttpError(400, `Invalid cached tool version token; ${VERSION_TOKEN_REQUIREMENT}`);
    applied.push({ component, from: installed, to: latest });
    if (component === 'rtk') nextRtk = latest;
    else if (component === 'chrome-devtools-mcp') nextChrome = latest;
    else nextLsp[component] = latest;
  }

  // Only the repo pins change here. The repo's next workflow task re-runs
  // 01-declare-deps, which injects the new pins into declaredDeps. For a legacy
  // environment the staleDockerfile check re-renders + rebuilds the env image; for a
  // contract 2 environment the pins reach the composed image only. The composed
  // image rebuilds on its hash change. No eager build is triggered.
  if (applied.length > 0) {
    assertToolingVersionPins({
      rtkVersion: nextRtk,
      chromeDevtoolsMcpVersion: nextChrome,
      lspServerVersions: nextLsp,
    });
    await db.transaction(async (tx) => {
      await tx
        .update(schema.repositories)
        .set({
          rtkVersion: nextRtk,
          lspServerVersions: nextLsp,
          chromeDevtoolsMcpVersion: nextChrome,
          updatedAt: new Date(),
        })
        .where(eq(schema.repositories.id, repositoryId));
      await markProjectStateDirty(tx, repositoryId);
    });
  }

  return c.json({ repositoryId, applied, rebuildOnNextTask: applied.length > 0 });
});

// The connect bound rag_search puts on a project store (routes/rag.ts).
const RAG_REEMBED_CONNECT_TIMEOUT_SECONDS = 3;
// Measured on 4,000 production-shape rows: 8 batches of 500, the longest statement 1.5 s, 9.7 s in all.
const RAG_REEMBED_BATCH_ROWS = 500;
const RAG_REEMBED_STATEMENT_TIMEOUT_MS = 3_000;
const RAG_REEMBED_DEADLINE_MS = 60_000;
const RAG_PROBE_DEADLINE_MS = 10_000;
const QUERY_CANCELED = '57014';
const UNDEFINED_TABLE = '42P01';

class ReembedDeadline extends Error {}

/** Opens the repository's RAG store from its own onboarding mirrors rather than a
 *  task's step outputs, since the callers run from a settings page with no task in hand.
 *  Null when the repo has no usable RAG config. */
async function openRagStore(
  db: ReturnType<typeof getDb>,
  repositoryId: string,
  opts: { existingOnly?: boolean } = {},
): Promise<RagConnection | null> {
  const repo = await db.query.repositories.findFirst({
    where: eq(schema.repositories.id, repositoryId),
    columns: { onboardingTooling: true, onboardingEnvironment: true },
  });
  const toolingMirror = repo?.onboardingTooling as OnboardingToolingMirror | null | undefined;
  const envMirror = repo?.onboardingEnvironment as OnboardingEnvironmentMirror | null | undefined;
  if (
    toolingMirror?.schemaVersion !== ONBOARDING_TOOLING_SCHEMA_VERSION ||
    !toolingMirror.tooling
  ) {
    return null;
  }
  const t = toolingMirror.tooling as {
    ragMode?: string;
    ragConnectionString?: string | null;
    ollamaUrl?: string | null;
    embeddingModel?: string | null;
    embeddingDimensions?: number;
  };
  if (!t.ragMode || t.ragMode === 'none') return null;
  const projectName =
    envMirror?.schemaVersion === ONBOARDING_ENVIRONMENT_SCHEMA_VERSION
      ? ((envMirror.envDetectData as { project?: { name?: string } } | undefined)?.project?.name ??
        'default')
      : 'default';

  const dims = typeof t.embeddingDimensions === 'number' ? t.embeddingDimensions : 2560;
  // A read must not create the internal database it is asking about.
  if (opts.existingOnly && t.ragMode === 'internal') {
    return openExistingRagDatabase(db, ragDatabaseName(projectName), dims);
  }
  return resolveRagConnection(
    {
      ragMode: t.ragMode as RagMode,
      ragConnectionString: t.ragConnectionString || null,
      ollamaUrl: t.ollamaUrl || null,
      embeddingModel: t.embeddingModel || null,
      embeddingDimensions: dims,
    },
    db,
    projectName,
    { connectTimeoutSeconds: RAG_REEMBED_CONNECT_TIMEOUT_SECONDS, fetchTypes: false },
  );
}

/** Whether the repository's store holds rows awaiting re-embed. A store that is
 *  configured but does not answer in time reads as true: the caller keeps its flag
 *  rather than clearing it blind. No store configured reads as false. */
async function ragStoreAwaitsReembedBounded(
  db: ReturnType<typeof getDb>,
  repositoryId: string,
): Promise<boolean> {
  const held: { conn: RagConnection | null } = { conn: null };
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReembedDeadline()), RAG_PROBE_DEADLINE_MS);
  });
  const probe = async () => {
    held.conn = await openRagStore(db, repositoryId, { existingOnly: true });
    if (!held.conn) return false;
    try {
      return await held.conn.pg.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL statement_timeout = '${RAG_REEMBED_STATEMENT_TIMEOUT_MS}ms'`);
        return ragRowsAwaitReembed(tx, repositoryId);
      });
    } catch (err) {
      // A store with no index table holds no rows to re-embed.
      if ((err as { code?: unknown } | null)?.code === UNDEFINED_TABLE) return false;
      throw err;
    }
  };
  try {
    return await Promise.race([probe(), deadline]);
  } catch (err) {
    void held.conn?.pg.end({ timeout: 0 }).catch(() => {});
    if (err instanceof UserPostgresDsnError) throw err;
    return true;
  } finally {
    clearTimeout(timer);
    await held.conn?.close().catch(() => {});
  }
}

/** Fences each write of a RAG embed action: once the lock is lost another sync may be writing. */
function assertRagLockHeld(lock: RagSyncLock | null): void {
  if (lock?.lost) {
    throw new HttpError(
      409,
      'The RAG sync lock of this repository was lost while this action ran (another sync may have started); run it again when no sync is running',
    );
  }
}

/** Force every chunk of a repository's RAG index to be re-embedded on the next
 *  sync, WITHOUT deleting anything: nulling `chunk_hash` makes the incremental
 *  differ (`_rag-index.ts`) see every chunk as changed, so the rows stay
 *  searchable in the meantime and are replaced one batch at a time.
 *
 *  Needed in exactly two cases, both of which leave hash vectors on disk that a
 *  content-hash comparison would otherwise keep forever: a repository leaving
 *  lexical-only mode, and one indexed before strict embedding existed (those carry
 *  no degradation record, so this is their only route back).
 *
 *  Returns false when the repo has no usable RAG config — nothing to re-embed.
 *  Resets in bounded batches, so a stopped run is not rolled back: running it again
 *  continues, since it only touches rows that still hold a hash. */
async function forceRagReembed(
  db: ReturnType<typeof getDb>,
  repositoryId: string,
  lock: RagSyncLock | null,
): Promise<boolean> {
  const conn = await openRagStore(db, repositoryId);
  if (!conn) return false;
  const progress = { reset: 0 };
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReembedDeadline()), RAG_REEMBED_DEADLINE_MS);
  });
  const resetBatches = async () => {
    for (;;) {
      assertRagLockHeld(lock);
      const res = await conn.pg.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL statement_timeout = '${RAG_REEMBED_STATEMENT_TIMEOUT_MS}ms'`);
        return tx.unsafe(
          `UPDATE ${RAG_TABLE} SET chunk_hash = NULL
            WHERE id IN (
              SELECT id FROM ${RAG_TABLE}
              WHERE repository_id = $1 AND chunk_hash IS NOT NULL
              ORDER BY id LIMIT ${RAG_REEMBED_BATCH_ROWS}
            )`,
          [repositoryId],
        );
      });
      if (res.count === 0) return;
      progress.reset += res.count;
    }
  };
  try {
    await Promise.race([resetBatches(), deadline]);
    return true;
  } catch (err) {
    void conn.pg.end({ timeout: 0 }).catch(() => {});
    if (!(err instanceof ReembedDeadline) && (err as { code?: string }).code !== QUERY_CANCELED) {
      throw err;
    }
    throw new HttpError(
      503,
      `The re-embed is not finished: the RAG store did not answer in time after ${progress.reset} chunks were marked. Run it again to continue where it stopped.`,
    );
  } finally {
    clearTimeout(timer);
    await conn.close().catch(() => {});
  }
}

/** Current per-repo tooling config + available versions, for the management page. */
toolingUpgradeRoutes.get('/:id/tooling-config', async (c) => {
  const userId = c.get('userId');
  const db = getDb();

  const repo = await db.query.repositories.findFirst({
    where: and(
      eq(schema.repositories.id, c.req.param('id')),
      eq(schema.repositories.userId, userId),
    ),
    columns: {
      id: true,
      renderContext: true,
      rtkEnabled: true,
      rtkVersion: true,
      lspServers: true,
      lspServerVersions: true,
      chromeDevtoolsMcpVersion: true,
      claimHotspots: true,
      secretMaskEnabled: true,
      secretMaskAllow: true,
      secretMaskDenyExtend: true,
      appAuth: true,
      prWorkflowEnabled: true,
      stepGuidanceEnabled: true,
      checksInImplementation: true,
      verificationTrailerEnabled: true,
      reviewDimensions: true,
      ragEmbedDegradedAt: true,
      ragEmbedDegradedReason: true,
      ragEmbedLexicalOnly: true,
      onboardingTooling: true,
      verifyCommands: true,
      agentRulesOverride: true,
    },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');
  // PostgreSQL reads a uuid in any spelling and a secret name is text: build from the row's id.
  const repositoryId = repo.id;

  // Effective active LSP set + browser-testing flag from the repo's latest
  // env-template when there is no explicit repo-level LSP override.
  const envTemplate = await db.query.envTemplates.findFirst({
    where: eq(schema.envTemplates.repositoryId, repositoryId),
    orderBy: [desc(schema.envTemplates.updatedAt)],
    columns: { declaredDeps: true },
  });
  const deps = (envTemplate?.declaredDeps ?? {}) as {
    lspServers?: string[];
    browserTesting?: boolean;
  };

  const versionMap = await loadToolVersions(db);
  const versionsFor = (tool: ToolName): string[] => versionMap.get(tool)?.versions ?? [];

  const storedKeys = new Set(
    (await userSecretsService.listForUser(userId)).map((secret) => secret.keyName),
  );
  const appAuthUsernameSet = storedKeys.has(`app_auth:${repositoryId}:username`);
  const appAuthPasswordSet = storedKeys.has(`app_auth:${repositoryId}:password`);

  const lspOptions = LSP_SERVER_OPTIONS.map((o) => {
    const tool = LSP_KEY_TO_TOOL[o.value]!;
    const meta = TOOL_INSTALL_METADATA[tool];
    return {
      value: o.value,
      label: o.label,
      pinnable: meta.versionPinnable,
      versions: meta.versionPinnable ? versionsFor(tool) : [],
    };
  });

  const membership = await loadRepositoryCliMembership(
    db,
    repositoryId,
    userId,
    repo.renderContext,
  );

  return c.json({
    repositoryId,
    cliTargets: membership.names ?? [],
    cliTargetsEditable: membership.completed !== undefined && membership.names !== undefined,
    rtkEnabled: repo.rtkEnabled,
    rtkVersion: repo.rtkVersion,
    rtkVersions: versionsFor('rtk'),
    chromeDevtoolsMcpVersion: repo.chromeDevtoolsMcpVersion,
    chromeVersions: versionsFor('chrome-devtools-mcp'),
    browserTesting: !!deps.browserTesting,
    lspServers: repo.lspServers ?? deps.lspServers ?? [],
    lspServerVersions: repo.lspServerVersions ?? {},
    claimHotspots: repo.claimHotspots ?? [],
    secretMaskEnabled: repo.secretMaskEnabled,
    secretMaskAllow: repo.secretMaskAllow ?? [],
    secretMaskDenyExtend: repo.secretMaskDenyExtend ?? [],
    appAuth: repo.appAuth ?? null,
    // Whether credentials exist, never what they are. The password is in the encrypted
    // secret store precisely so it never travels back out over an API.
    appAuthUsernameSet,
    appAuthPasswordSet,
    appAuthCredentialsSet: appAuthUsernameSet && appAuthPasswordSet,
    prWorkflowEnabled: repo.prWorkflowEnabled,
    stepGuidanceEnabled: repo.stepGuidanceEnabled,
    checksInImplementation: repo.checksInImplementation,
    verificationTrailerEnabled: repo.verificationTrailerEnabled,
    // RAG embedding health. `ragEmbedDegradedAt` is the structural flag the page
    // gates on; the reason beside it is display copy that outlives the state.
    ragEmbedDegradedAt: repo.ragEmbedDegradedAt?.toISOString() ?? null,
    ragEmbedDegradedReason: repo.ragEmbedDegradedReason,
    ragEmbedLexicalOnly: repo.ragEmbedLexicalOnly,
    pendingRepoMcpServers: pendingImportedMcpServers(repo.onboardingTooling),
    // null (never configured) is sent as the full set: that is what the reviewers
    // actually score, so the page shows the effective policy rather than an empty
    // list the user would read as "nothing is reviewed".
    verifyCommands: repo.verifyCommands ?? {},
    // null follows Haive's live default rules; '' is an explicit override that renders no block.
    agentRulesOverride: repo.agentRulesOverride ?? null,
    reviewDimensions: repo.reviewDimensions ?? [...ALL_REVIEW_DIMENSION_IDS],
    reviewDimensionOptions: REVIEW_DIMENSIONS.map((d) => ({
      value: d.id,
      label: d.label,
      hint: d.criteria.join(' '),
    })),
    // Guidance currently steering this repo's runs -- both its own items and the
    // stack-global ones, since a global item is just as invisible and just as
    // permanent. Rejected tombstones and archived items are NOT listed: a tombstone
    // records a decision already made and archived is already off, so showing either
    // would turn an off-switch into a browsable history nobody asked for.
    stepGuidance: (
      await db
        .select({
          id: schema.stepGuidance.id,
          stepId: schema.stepGuidance.stepId,
          scope: schema.stepGuidance.scope,
          cause: schema.stepGuidance.cause,
          guidance: schema.stepGuidance.guidance,
          providerFamily: schema.stepGuidance.providerFamily,
          occurrences: schema.stepGuidance.occurrences,
          injectedTasks: schema.stepGuidance.injectedTasks,
          reRaisedAfterInjection: schema.stepGuidance.reRaisedAfterInjection,
          updatedAt: schema.stepGuidance.updatedAt,
        })
        .from(schema.stepGuidance)
        .where(
          and(
            eq(schema.stepGuidance.status, 'active'),
            or(
              eq(schema.stepGuidance.repositoryId, repositoryId),
              isNull(schema.stepGuidance.repositoryId),
            ),
          ),
        )
        .orderBy(desc(schema.stepGuidance.occurrences), desc(schema.stepGuidance.updatedAt))
        .limit(100)
    ).map((g) => ({ ...g, updatedAt: g.updatedAt.toISOString() })),
    lspOptions,
  });
});

/** Turn one guidance item off (status -> 'archived'). The off-switch for an item that
 *  is already steering runs; kept out of the tooling PATCH because it is a different
 *  object and must work without saving the whole tooling form.
 *
 *  Archive, never delete: the row is what a later run's fingerprint matches against, so
 *  deleting it would let the same defect be re-offered as brand new. A GLOBAL item is
 *  archivable from here too -- it steers this repo's runs, so this is where its owner
 *  discovers it -- and archiving it turns it off everywhere, which is stated in the UI. */
toolingUpgradeRoutes.post('/:id/step-guidance/:guidanceId/archive', async (c) => {
  const userId = c.get('userId');
  const repositoryId = c.req.param('id');
  const guidanceId = c.req.param('guidanceId');
  const db = getDb();

  const repo = await db.query.repositories.findFirst({
    where: and(eq(schema.repositories.id, repositoryId), eq(schema.repositories.userId, userId)),
    columns: { id: true },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');

  const updated = await db
    .update(schema.stepGuidance)
    .set({ status: 'archived', updatedAt: new Date() })
    .where(
      and(
        eq(schema.stepGuidance.id, guidanceId),
        eq(schema.stepGuidance.status, 'active'),
        // Scoped exactly like the list above: this repo's own items plus the global
        // ones it is subject to. A row belonging to another repository is not this
        // caller's to switch off.
        or(
          eq(schema.stepGuidance.repositoryId, repositoryId),
          isNull(schema.stepGuidance.repositoryId),
        ),
      ),
    )
    .returning({ id: schema.stepGuidance.id });
  if (updated.length === 0) throw new HttpError(404, 'Guidance item not found');
  return c.json({ id: guidanceId, status: 'archived' });
});

/** Accept an app-login config only if it is complete, else store null.
 *
 *  A half-filled config is worse than none: browser-login.js would fail on a missing
 *  selector, which the user reads as "the login is broken" rather than "I have not
 *  finished configuring it". Mirrors isUsableAppAuth in the worker, which is its reader.
 *  Credentials are never part of this object — they live in user_secrets. */
function normalizeAppAuth(raw: unknown): typeof schema.repositories.$inferInsert.appAuth {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const cond = (c.successCondition ?? {}) as Record<string, unknown>;
  const type =
    cond.type === 'element_present' ? ('element_present' as const) : ('url_contains' as const);
  const config = {
    enabled: c.enabled === true,
    loginUrl: str(c.loginUrl),
    usernameSelector: str(c.usernameSelector),
    passwordSelector: str(c.passwordSelector),
    submitSelector: str(c.submitSelector),
    successCondition: { type, value: str(cond.value) },
  };
  return config.loginUrl &&
    config.usernameSelector &&
    config.passwordSelector &&
    config.submitSelector &&
    config.successCondition.value
    ? config
    : null;
}

function assertToolingVersionPins(pins: {
  rtkVersion?: string | null;
  chromeDevtoolsMcpVersion?: string | null;
  lspServerVersions?: Record<string, string | null>;
}): void {
  for (const [label, value] of [
    ['RTK', pins.rtkVersion],
    ['chrome-devtools-mcp', pins.chromeDevtoolsMcpVersion],
    ...Object.values(pins.lspServerVersions ?? {}).map((v) => ['LSP', v] as const),
  ] as const) {
    if (value !== undefined && value !== null && value !== '' && !isVersionToken(value)) {
      throw new HttpError(400, `Invalid ${label} version token; ${VERSION_TOKEN_REQUIREMENT}`);
    }
  }
}

const PORTABLE_SETTING_UPDATE_KEYS = [
  'rtkEnabled',
  'rtkVersion',
  'lspServers',
  'lspServerVersions',
  'chromeDevtoolsMcpVersion',
  'reviewDimensions',
  'agentRulesOverride',
] as const;

const TOOLING_SECURITY_FIELDS = [
  'secretMaskEnabled',
  'secretMaskAllow',
  'secretMaskDenyExtend',
  'agentRulesOverride',
  'appAuth',
  'verifyCommands',
  'prWorkflowEnabled',
  'checksInImplementation',
  'verificationTrailerEnabled',
] as const;

/** The PATCH body. A field of the wrong type is a 400 `Validation failed` naming it, before any
 *  lock or write. Loose on purpose: an unknown key survives the parse, because the MCP
 *  decision below must travel with no other key and counts them. */
const toolingPatchBodySchema = z.looseObject({
  rtkEnabled: z.boolean().optional(),
  rtkVersion: z.string().nullable().optional(),
  lspServers: z.array(z.string()).optional(),
  lspServerVersions: z.record(z.string(), z.string().nullable()).optional(),
  chromeDevtoolsMcpVersion: z.string().nullable().optional(),
  claimHotspots: claimHotspotsSchema.optional(),
  secretMaskEnabled: z.boolean().optional(),
  secretMaskAllow: z.array(z.string()).optional(),
  secretMaskDenyExtend: z.array(z.string()).optional(),
  prWorkflowEnabled: z.boolean().optional(),
  stepGuidanceEnabled: z.boolean().optional(),
  checksInImplementation: z.boolean().optional(),
  verificationTrailerEnabled: z.boolean().optional(),
  reviewDimensions: z.array(z.string()).optional(),
  verifyCommands: z.unknown().optional(),
  /** Absent: leave it. null: follow Haive's default rules again (column NULL). Text, '' included:
   *  the override. Typed unknown because anything else must be refused, not coerced. */
  agentRulesOverride: z.unknown().optional(),
  /** RAG embed-health action: a verb, not a settable field, since each is a decision with a side
   *  effect that three booleans could combine into a meaningless state. */
  ragEmbedAction: z.enum(['retry', 'accept_lexical_only', 'rebuild_index']).optional(),
  /** Decides the MCP servers held when this repository's mirror was imported. */
  repoMcpServersAction: z.enum(['accept', 'discard']).optional(),
  appAuth: z.unknown().optional(),
  /** Write-only. Stored in user_secrets, never on the repositories row and never returned by the
   *  GET above. */
  appAuthUsername: z.string().optional(),
  appAuthPassword: z.string().optional(),
});

/** Update per-repo tooling: enable/disable RTK + LSP servers and pin versions.
 *  Only writes repo columns; the env image rebuilds on the next task (via
 *  01-declare-deps re-injection). Disabling RTK flips rtk_enabled; the upgrade
 *  banner then offers an onboarding upgrade, which offers the RTK settings
 *  files for removal and takes the RTK block out of the rules files. */
toolingUpgradeRoutes.patch('/:id/tooling', async (c) => {
  const userId = c.get('userId');
  const db = getDb();

  const repo = await db.query.repositories.findFirst({
    where: and(
      eq(schema.repositories.id, c.req.param('id')),
      eq(schema.repositories.userId, userId),
    ),
    columns: { id: true },
  });
  if (!repo) throw new HttpError(404, 'Repository not found');
  // PostgreSQL reads a uuid in any spelling and a secret name is text: build from the row's id.
  const repositoryId = repo.id;

  // Not caught: a body that is not JSON is answered 400 by `jsonBodyErrors`, where `{}` would be a
  // save of nothing that reports success.
  const body = toolingPatchBodySchema.parse(requireJsonObject(await c.req.json()));

  assertToolingVersionPins(body);

  if (
    body.ragEmbedAction &&
    [...TOOLING_SECURITY_FIELDS, 'appAuthUsername', 'appAuthPassword'].some((field) =>
      Object.hasOwn(body, field),
    )
  ) {
    throw new HttpError(
      400,
      'Send a RAG embed action separately from security settings',
      'rag_action_security_conflict',
    );
  }

  if (body.repoMcpServersAction === 'accept' || body.repoMcpServersAction === 'discard') {
    if (Object.keys(body).length > 1) {
      throw new HttpError(400, 'Decide the imported MCP servers in a request of their own');
    }
    const current = await db.query.repositories.findFirst({
      where: eq(schema.repositories.id, repositoryId),
      columns: { onboardingTooling: true },
    });
    const read = current?.onboardingTooling;
    const decided = read
      ? decideImportedMcpServers(
          read,
          body.repoMcpServersAction,
          await configService.getEncryptionKey(),
        )
      : null;
    if (!read || !decided) {
      throw new HttpError(409, 'No imported MCP servers are waiting for a decision');
    }
    const event: AuditEvent = {
      actorUserId: userId,
      action: 'repository.mcp_servers.decide',
      targetType: 'repository',
      targetId: repositoryId,
      metadata: { decision: body.repoMcpServersAction },
    };
    const written = await db.transaction(async (tx) => {
      const rows = await tx
        .update(schema.repositories)
        .set({
          onboardingTooling: decided as unknown as Record<string, unknown>,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.repositories.id, repositoryId),
            eq(schema.repositories.onboardingTooling, read),
          ),
        )
        .returning({ id: schema.repositories.id });
      if (rows.length > 0) {
        await markProjectStateDirty(tx, repositoryId);
        await insertAuditEvent(tx, event);
      }
      return rows;
    });
    if (written.length === 0) {
      throw new HttpError(
        409,
        'The MCP server settings changed meanwhile; reload and decide again',
      );
    }
    logAuditEvent(event);
    return c.json({ repositoryId, ok: true, reembedQueued: false });
  }

  let lock: RagSyncLock | null = null;
  if (body.ragEmbedAction) {
    try {
      lock = await tryAcquireRagSyncLock(getRedis(), repositoryId);
    } catch (err) {
      logger.warn({ err, repositoryId }, 'could not check the RAG sync lock');
      throw new HttpError(
        503,
        'Could not check whether a RAG sync of this repository is running; try again',
      );
    }
    if (!lock) {
      throw new HttpError(
        409,
        'A RAG sync of this repository is running; try again when it finishes',
      );
    }
  }
  try {
    const updates: Partial<typeof schema.repositories.$inferInsert> = { updatedAt: new Date() };
    if (body.verifyCommands !== undefined) {
      const parsed = verifyCommandsSchema.safeParse(body.verifyCommands);
      if (!parsed.success) {
        throw new HttpError(400, `Invalid verify commands: ${parsed.error.issues[0]?.message}`);
      }
      updates.verifyCommands = Object.keys(parsed.data).length > 0 ? parsed.data : null;
    }
    if (body.agentRulesOverride !== undefined) {
      if (body.agentRulesOverride === null) {
        updates.agentRulesOverride = null;
      } else {
        const checked = normalizeAgentRulesOverride(body.agentRulesOverride);
        if (!checked.ok) throw new HttpError(400, `Invalid AGENTS.md rules: ${checked.reason}`);
        updates.agentRulesOverride = checked.value;
      }
    }
    if (typeof body.rtkEnabled === 'boolean')
      Object.assign(updates, rtkEnabledUpdate(body.rtkEnabled));
    if (body.rtkVersion !== undefined) updates.rtkVersion = body.rtkVersion || null;
    if (body.chromeDevtoolsMcpVersion !== undefined) {
      const version = body.chromeDevtoolsMcpVersion || null;
      if (version === null) {
        updates.chromeDevtoolsMcpVersion = null;
      } else {
        const checked = normalizeChromeDevtoolsMcpVersion(version);
        if (!checked.ok)
          throw new HttpError(400, `Invalid chrome-devtools-mcp version: ${checked.reason}`);
        updates.chromeDevtoolsMcpVersion = checked.value;
      }
    }
    if (Array.isArray(body.lspServers)) {
      updates.lspServers = [...new Set(body.lspServers.filter((s) => LSP_KEY_SET.has(s)))];
    }
    if (body.lspServerVersions && typeof body.lspServerVersions === 'object') {
      const clean: Record<string, string | null> = {};
      for (const [k, v] of Object.entries(body.lspServerVersions)) {
        if (!LSP_KEY_SET.has(k)) continue;
        const val = v ?? '';
        if (val) clean[k] = val;
      }
      updates.lspServerVersions = clean;
    }
    if (body.claimHotspots !== undefined) updates.claimHotspots = body.claimHotspots;
    if (typeof body.secretMaskEnabled === 'boolean') {
      updates.secretMaskEnabled = body.secretMaskEnabled;
    }
    if (Array.isArray(body.secretMaskAllow)) {
      updates.secretMaskAllow = [
        ...new Set(body.secretMaskAllow.map((s) => s.trim()).filter(Boolean)),
      ];
    }
    if (Array.isArray(body.secretMaskDenyExtend)) {
      updates.secretMaskDenyExtend = [
        ...new Set(body.secretMaskDenyExtend.map((s) => s.trim()).filter(Boolean)),
      ];
    }
    if (typeof body.prWorkflowEnabled === 'boolean') {
      updates.prWorkflowEnabled = body.prWorkflowEnabled;
    }
    if (Array.isArray(body.reviewDimensions)) {
      const ids = normalizeReviewDimensionIds(body.reviewDimensions);
      // An empty result is rejected rather than stored: it would mean "review nothing",
      // which is never what a user means by unticking the last box, and a caller that
      // sent only unknown ids has a bug worth surfacing.
      if (ids.length === 0) throw new HttpError(400, 'At least one review dimension is required');
      updates.reviewDimensions = ids;
    }
    if (typeof body.checksInImplementation === 'boolean') {
      updates.checksInImplementation = body.checksInImplementation;
    }
    if (typeof body.verificationTrailerEnabled === 'boolean') {
      updates.verificationTrailerEnabled = body.verificationTrailerEnabled;
    }
    if (typeof body.stepGuidanceEnabled === 'boolean') {
      updates.stepGuidanceEnabled = body.stepGuidanceEnabled;
    }
    if (body.appAuth !== undefined) {
      updates.appAuth = normalizeAppAuth(body.appAuth);
    }
    // Credentials go to the encrypted per-user store, keyed per repository. An empty
    // string is a deliberate clear; `undefined` leaves the stored value alone, so saving
    // the form without retyping the password does not wipe it.
    const appAuthWrites = (
      [
        ['appAuthUsername', 'username'],
        ['appAuthPassword', 'password'],
      ] as const
    ).flatMap(([field, suffix]) => {
      const value = body[field];
      return typeof value === 'string' ? [{ suffix, value }] : [];
    });

    // RAG embed-health actions. A re-embed is forced only where hash vectors can
    // actually be on disk: leaving lexical-only mode, or an explicit rebuild. A repo
    // that merely failed under strict mode has no hash rows — those chunks were left
    // unindexed — so its next incremental sync picks them up as ordinary inserts and
    // re-embedding the whole repository would be wasted work.
    let retryCleared: { ragEmbedDegradedAt: Date; ragEmbedDegradedReason: string | null } | null =
      null;
    let reembedQueued = false;
    let degradationKept = false;
    if (body.ragEmbedAction) {
      const current = await db.query.repositories.findFirst({
        where: eq(schema.repositories.id, repositoryId),
        columns: {
          ragEmbedLexicalOnly: true,
          ragEmbedDegradedAt: true,
          ragEmbedDegradedReason: true,
        },
      });
      if (!current) throw new HttpError(404, 'Repository not found');
      if (body.ragEmbedAction === 'accept_lexical_only') {
        updates.ragEmbedLexicalOnly = true;
        updates.ragEmbedDegradedAt = null;
        updates.ragEmbedDegradedReason = null;
      } else {
        updates.ragEmbedLexicalOnly = false;
        // A retry re-embeds nothing, so rows a degraded run left awaiting re-embed keep the dense half off.
        degradationKept =
          body.ragEmbedAction !== 'rebuild_index' &&
          !current.ragEmbedLexicalOnly &&
          !!current.ragEmbedDegradedAt &&
          (await ragStoreAwaitsReembedBounded(db, repositoryId));
        if (!degradationKept) {
          updates.ragEmbedDegradedAt = null;
          updates.ragEmbedDegradedReason = null;
          if (body.ragEmbedAction === 'retry' && current.ragEmbedDegradedAt) {
            retryCleared = {
              ragEmbedDegradedAt: current.ragEmbedDegradedAt,
              ragEmbedDegradedReason: current.ragEmbedDegradedReason,
            };
          }
        }
        if (body.ragEmbedAction === 'rebuild_index' || current.ragEmbedLexicalOnly) {
          const pending = {
            ragEmbedDegradedAt: new Date(),
            ragEmbedDegradedReason:
              'Index rebuild pending: chunks are re-embedded on the next sync.',
          };
          // Stored before the reset: a reset that fails part-way leaves NULL hashes over the old vectors.
          assertRagLockHeld(lock);
          // The pending flag is the first write too: bound its implicit row lock.
          await db.transaction((tx) =>
            boundedLockWait(tx, () =>
              tx
                .update(schema.repositories)
                .set(pending)
                .where(eq(schema.repositories.id, repositoryId)),
            ),
          );
          reembedQueued = await forceRagReembed(db, repositoryId, lock);
          if (reembedQueued) Object.assign(updates, pending);
        }
      }
    }

    const appAuthEvent: AuditEvent = {
      actorUserId: userId,
      action: 'repository.app_auth.update',
      targetType: 'repository',
      targetId: repositoryId,
      metadata: Object.fromEntries(
        appAuthWrites.map(({ suffix, value }) => [suffix, value ? 'set' : 'cleared']),
      ),
    };
    let changedFields: string[] = [];
    const securityEvent: AuditEvent = {
      actorUserId: userId,
      action: 'repository.security.update',
      targetType: 'repository',
      targetId: repositoryId,
      metadata: null,
    };
    // The test browser types the stored app login into the login page. A save that moves that page
    // to another origin types the login again or clears it (T937).
    const assertAppLoginStaysPut = async (
      tx: DbTx,
      from: typeof schema.repositories.$inferSelect.appAuth,
    ) => {
      if (
        body.appAuth === undefined ||
        !sendsSecretElsewhere(appLoginDestinations(from), appLoginDestinations(updates.appAuth))
      ) {
        return;
      }
      const kept = (['username', 'password'] as const)
        .filter((suffix) => !appAuthWrites.some((write) => write.suffix === suffix))
        .map((suffix) => `app_auth:${repositoryId}:${suffix}`);
      if (kept.length === 0) return;
      const [held] = await tx
        .select({ keyName: schema.userSecrets.keyName })
        .from(schema.userSecrets)
        .where(
          and(eq(schema.userSecrets.userId, userId), inArray(schema.userSecrets.keyName, kept)),
        )
        .limit(1);
      if (held) {
        throw new HttpError(
          400,
          'The stored app login was not entered for this login page: ' +
            'enter the username and password again, or clear them',
          'app_login_origin',
        );
      }
    };
    assertRagLockHeld(lock);
    await db.transaction(async (tx) => {
      // Serialize settings writers without conflicting with relink's KEY SHARE hold.
      const [stored] = await boundedLockWait(tx, () =>
        tx
          .select()
          .from(schema.repositories)
          .where(eq(schema.repositories.id, repositoryId))
          .for('no key update'),
      );
      if (!stored) throw new HttpError(404, 'Repository not found');
      await assertAppLoginStaysPut(tx, stored.appAuth);
      if (typeof body.rtkEnabled === 'boolean' && stored.rtkEnabled !== body.rtkEnabled)
        updates.rtkChoiceMadeAt = new Date();
      changedFields = TOOLING_SECURITY_FIELDS.filter(
        (field) => field in updates && !isDeepStrictEqual(stored[field], updates[field]),
      );
      securityEvent.metadata = {
        source: 'api',
        actorKind: 'authenticated_user',
        fields: changedFields,
        ...summarizeSecurityFields(changedFields, updates),
      };
      await tx
        .update(schema.repositories)
        .set(updates)
        .where(eq(schema.repositories.id, repositoryId));
      for (const { suffix, value } of appAuthWrites) {
        const key = `app_auth:${repositoryId}:${suffix}`;
        if (value) await userSecretsService.set(userId, key, value, `App login ${suffix}`, tx);
        else await userSecretsService.delete(userId, key, tx);
      }
      if (appAuthWrites.length > 0) await insertAuditEvent(tx, appAuthEvent);
      if (changedFields.length > 0) await insertAuditEvent(tx, securityEvent);
      if (updates.rtkEnabled === false) await convergeRtkQuestion(tx, repositoryId, userId);
      if (PORTABLE_SETTING_UPDATE_KEYS.some((key) => key in updates)) {
        await markProjectStateDirty(tx, repositoryId);
      }
    });
    // External RAG I/O needs its own pool connection: probe only after the save commits,
    // with no repository row lock held. Unfenced: expiry can leave no sync to restore the flag.
    if (retryCleared && (await ragStoreAwaitsReembedBounded(db, repositoryId))) {
      try {
        await db.transaction((tx) =>
          boundedLockWait(tx, () =>
            tx
              .update(schema.repositories)
              .set(retryCleared!)
              .where(eq(schema.repositories.id, repositoryId)),
          ),
        );
        degradationKept = true;
      } catch (err) {
        if (!(err instanceof HttpError && err.status === 409 && err.message === REPOSITORY_BUSY))
          throw err;
        // The save already committed: keep its answer. If a conflicting row writer holds the row,
        // the flag stays cleared until the next sync rather than waiting without a bound.
        logger.warn({ repositoryId }, 'retry degraded flag restore deferred by repository lock');
      }
    }
    if (appAuthWrites.length > 0) logAuditEvent(appAuthEvent);
    if (changedFields.length > 0) logAuditEvent(securityEvent);
    return c.json({
      repositoryId,
      ok: true,
      reembedQueued,
      degradationKept,
      ...(body.agentRulesOverride !== undefined
        ? { agentRulesOverride: updates.agentRulesOverride ?? null }
        : {}),
      ...(body.appAuth !== undefined ? { appAuth: updates.appAuth ?? null } : {}),
    });
  } finally {
    await lock?.release();
  }
});

/** A repository action, never inferred from a user's enabled providers or a partial tooling save.
 * Files remain in place; the next upgrade previews obsolete files and the usual Keep choices. */
toolingUpgradeRoutes.post('/:id/cli-targets/remove', async (c) => {
  const body = z
    .strictObject({
      providers: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]*$/)).min(1),
      expectedTargets: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]*$/)),
    })
    .safeParse(await c.req.json().catch(() => null));
  if (!body.success) throw new HttpError(400, 'Choose repository CLIs to remove.');
  const db = getDb();
  const repositoryId = c.req.param('id');
  const cliTargets = await db.transaction(async (tx) => {
    // Read before the keys are taken, so a caller who does not own the repository never queues on them.
    const [owned] = await tx
      .select({ id: schema.repositories.id })
      .from(schema.repositories)
      .where(
        and(
          eq(schema.repositories.id, repositoryId),
          eq(schema.repositories.userId, c.get('userId')),
        ),
      );
    if (!owned) throw new HttpError(404, 'Repository not found');
    const [repo] = await boundedLockWait(tx, async () => {
      await lockRepositoryTasksKey(tx, repositoryId);
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`project-state:${canonicalUuid(repositoryId)}`}, 0))`,
      );
      return tx
        .select({
          renderContext: schema.repositories.renderContext,
          claimedAt: schema.repositories.rootClaimedAt,
        })
        .from(schema.repositories)
        .where(
          and(
            eq(schema.repositories.id, repositoryId),
            eq(schema.repositories.userId, c.get('userId')),
          ),
        )
        .for('no key update');
    });
    if (!repo) throw new HttpError(404, 'Repository not found');
    if (isRootClaimLive(repo.claimedAt))
      throw new HttpError(409, 'Repository checkout is busy. Try again after it finishes.');
    const [holder] = await tx
      .select({ id: schema.tasks.id })
      .from(schema.tasks)
      .where(
        and(
          eq(schema.tasks.repositoryId, repositoryId),
          inArray(schema.tasks.type, ['onboarding', 'onboarding_upgrade']),
          inArray(schema.tasks.status, [...CHECKOUT_HOLDING_TASK_STATUSES]),
          isNull(schema.tasks.deadAt),
        ),
      )
      .limit(1);
    if (holder)
      throw new HttpError(
        409,
        'Finish the current onboarding or upgrade before removing a repository CLI.',
      );
    const read = readRenderContextColumn(repo.renderContext);
    if (read.kind !== 'column')
      throw new HttpError(409, 'Upgrade this repository before changing its maintained CLIs.');
    const membership = await loadRepositoryCliMembership(
      tx,
      repositoryId,
      c.get('userId'),
      repo.renderContext,
    );
    const before = membership.names;
    if (
      before === undefined ||
      !sameValue([...new Set(before)].sort(), [...new Set(body.data.expectedTargets)].sort())
    )
      throw new HttpError(409, 'Repository CLIs changed. Reload before removing one.');
    const [outbox] = await tx
      .select({ intent: schema.projectStateOutbox.writeIntent })
      .from(schema.projectStateOutbox)
      .where(eq(schema.projectStateOutbox.repositoryId, repositoryId));
    if (outbox?.intent)
      throw new HttpError(409, 'Repository state is being saved. Try again after it finishes.');
    const next = before.filter((name) => !body.data.providers.includes(name));
    if (next.length === before.length) return before;
    const targets = deriveRenderTargets(next, read.column.lspLanguages);
    await tx
      .update(schema.repositories)
      .set({
        renderContext: {
          ...membership.completed!,
          cliTargets: next,
          legacyAgentFallback: false,
          agentTargets: targets.agentTargets,
          enabledCliProviders: targets.enabledCliProviders,
        },
        updatedAt: new Date(),
      })
      .where(eq(schema.repositories.id, repositoryId));
    await markProjectStateDirty(tx, repositoryId);
    return next;
  });
  return c.json({ cliTargets });
});
