import {
  boundedAdd,
  addBestEffort,
  addOrRefuse,
  QueueAddTimeoutError,
  QueueOutcomeUnknownError,
} from '../lib/queue-bounded.js';
import { CLI_SIGN_OUT_AUTH_WAIT_MS, CLI_SIGN_OUT_EXPIRED_MESSAGE } from '@haive/shared/constants';
import { safeErrorDetails } from '@haive/shared/logger';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { schema, type Database } from '@haive/database';
import {
  canUseMuseCode,
  isVersionToken,
  VERSION_TOKEN_REQUIREMENT,
  CLI_EXEC_JOB_NAMES,
  TERMINAL_REQUEST_CHANNEL,
  type TerminalCloseProviderRequest,
  VERSION_REFRESH_KIND,
  CLI_POLLABLE_JOB_OPTS,
  CLI_INSTALL_METADATA,
  CLI_PROVIDER_CATALOG,
  CLI_PROVIDER_LIST,
  cliProviderNameSchema,
  CONFIG_KEYS,
  configService,
  createCliProviderRequestSchema,
  DEFAULT_AGENT_RULES,
  inheritsDefaultRules,
  isOllamaCloudModel,
  isInStackOllamaBaseUrl,
  parseModelfile,
  OLLAMA_MODEL_NOT_ALLOWED_MESSAGE,
  isRunnableCliVersion,
  lockLoginSet,
  isEmptyEnvelope,
  logger,
  normalizeCliArgsArray,
  resolveDefaultCliProvider,
  secretsService,
  setCliProviderSecretRequestSchema,
  splitSecretLikeEnv,
  envelopeDecrypt,
  isEndpointEnvName,
  providerKeyDestinations,
  hasMuseCodeDestinationOverride,
  sendsSecretElsewhere,
  updateCliProviderRequestSchema,
  upsertProviderSecret,
  type CliPackageVersionsEntry,
  type CliProbeJobPayload,
  type CliProbeResult,
  type CliProviderName,
  type CliSignOutJobPayload,
  type CliSignOutJobResult,
  type OllamaProvisionJobPayload,
  type RefreshCliVersionsJobResult,
  type SandboxImageBuildJobPayload,
  type SandboxImageRemoveJobPayload,
} from '@haive/shared';
import { mayPullOllamaModel } from '../lib/ollama-pull-policy.js';
import { HttpError, type AppEnv } from '../context.js';
import { z } from 'zod';
import {
  CLAUDE_USAGE_OAUTH_SECRET,
  buildClaudeAuthorizeUrl,
  claudeTokensHaveUsageScope,
  createClaudePkceChallenge,
  exchangeClaudeAuthCode,
  parseClaudeAuthCode,
} from '@haive/shared/claude-oauth';
import { getDb } from '../db.js';
import { insertAuditEvent, logAuditEvent, type AuditEvent } from '../lib/audit.js';
import { getRedis } from '../redis.js';
import { requireAuth } from '../middleware/auth.js';
import {
  admitNewWork,
  assertNewWorkAllowed,
  requireNewWorkAllowed,
} from '../middleware/maintenance.js';
import { getCliExecQueue, getUsagePollQueue } from '../queues.js';
import { enqueueCliVersionRefresh } from '../lib/cli-version-refresh.js';
import { loadPollableJob } from '../lib/cli-job-poll.js';
import {
  CLI_AUTH_JOIN_WAIT_MS,
  isSignOutSecret,
  withCliAuthLocks,
  withCliAuthWrite,
} from '../lib/cli-auth-write.js';
import {
  deleteLoginTokenFromSet,
  isSetLoginSecret,
  loginTokenExcluded,
  seedJoinerFromSet,
  writeLoginTokenToSet,
} from '../lib/cli-login-secret.js';
import {
  deleteUsageGrantFromSet,
  dropLeaverUsageGrant,
  leaverGrantCannotClash,
  isUsageGrantSecret,
  isUsageGrantValue,
  seedUsageGrantJoiner,
  writeUsageGrantToSet,
} from '../lib/usage-grant-set.js';
import { cliAuthScope, cliAuthSetWhere } from '@haive/shared/cli-auth-state';
import { providerDisableImpact } from '../lib/provider-disable-impact.js';
import { museCodeGateOpen } from '../lib/muse-code-gate.js';

function secretAuditMetadata(names: Iterable<string>): {
  secretCount: number;
  secretNames: string[];
} {
  const sorted = [...new Set(names)].sort();
  return { secretCount: sorted.length, secretNames: sorted.slice(0, 50) };
}

async function loadOwnedProvider(db: Database, userId: string, providerId: string) {
  const provider = await db.query.cliProviders.findFirst({
    where: and(eq(schema.cliProviders.id, providerId), eq(schema.cliProviders.userId, userId)),
    columns: {
      id: true,
      userId: true,
      name: true,
      authMode: true,
      isolateAuth: true,
      envVars: true,
    },
  });
  if (!provider) throw new HttpError(404, 'CLI provider not found');
  return provider;
}

/** Takes the provider-row lock every writer of a row's secrets holds, so a save's destination check
 *  never runs beside a key write, and returns the env vars the row has under it. */
async function lockProviderRow(
  tx: Parameters<Parameters<Database['transaction']>[0]>[0],
  providerId: string,
) {
  const [row] = await tx
    .select({
      envVars: schema.cliProviders.envVars,
      cliArgs: schema.cliProviders.cliArgs,
      networkPolicy: schema.cliProviders.networkPolicy,
      egressDomains: schema.cliProviders.egressDomains,
    })
    .from(schema.cliProviders)
    .where(eq(schema.cliProviders.id, providerId))
    .for('update');
  if (!row) throw new HttpError(404, 'CLI provider not found');
  return row;
}

/** The worker merges secrets over env vars, so an endpoint stored as a secret would send the key
 *  where no destination check looks. */
function assertNoEndpointSecrets(names: string[], providerName: CliProviderName): void {
  const endpoints = names.filter((name) => isEndpointEnvName(name, providerName));
  if (endpoints.length > 0) {
    throw new HttpError(
      400,
      `${endpoints.join(', ')} chooses where the CLI connects: set it as an environment variable, not as a secret`,
      'cli_provider_endpoint_secret',
    );
  }
}

/** The stored keys a move would send somewhere new: not typed again, not cleared. The usage grant
 *  does not count (no run receives it), and neither does an endpoint an older version stored as a
 *  secret: it is an address, and no request can type it again. */
function keptKeyNames(
  stored: (typeof schema.cliProviderSecrets.$inferSelect)[],
  typed: Record<string, string>,
  cleared: readonly string[],
  providerName: CliProviderName,
): string[] {
  return stored
    .filter(
      (secret) =>
        secret.secretName !== CLAUDE_USAGE_OAUTH_SECRET &&
        !isEndpointEnvName(secret.secretName, providerName) &&
        !Object.hasOwn(typed, secret.secretName) &&
        !cleared.includes(secret.secretName) &&
        !isEmptyEnvelope(secret.encryptedValue),
    )
    .map((secret) => secret.secretName)
    .sort();
}

/** Refuses a save that moves where a provider connects while a stored key is not typed again or
 *  cleared. */
async function assertStoredKeysTyped(
  tx: Parameters<Parameters<Database['transaction']>[0]>[0],
  providerId: string,
  typed: Record<string, string>,
  cleared: readonly string[],
  providerName: CliProviderName,
): Promise<void> {
  const stored = await tx.query.cliProviderSecrets.findMany({
    where: eq(schema.cliProviderSecrets.providerId, providerId),
  });
  const kept = keptKeyNames(stored, typed, cleared, providerName);
  if (kept.length > 0) {
    throw new HttpError(
      400,
      `This change sends the stored key to a new address: enter it again or clear it (${kept.join(', ')})`,
      'cli_provider_secret_origin',
    );
  }
}

/** Refuses deleting an endpoint an older version stored as a secret while that moves where the
 *  stored keys are sent: the worker merges secrets over env vars, so they follow it. One that cannot
 *  be read counts as a move. The caller holds `row` locked. */
async function assertEndpointDeleteMovesNoKey(
  tx: Parameters<Parameters<Database['transaction']>[0]>[0],
  row: Pick<typeof schema.cliProviders.$inferSelect, 'id' | 'name' | 'envVars'>,
  secretName: string,
): Promise<void> {
  const stored = await tx.query.cliProviderSecrets.findMany({
    where: eq(schema.cliProviderSecrets.providerId, row.id),
  });
  const endpoints = stored.filter((secret) => isEndpointEnvName(secret.secretName, row.name));
  // Nothing to delete is answered by the delete itself.
  if (!endpoints.some((secret) => secret.secretName === secretName)) return;
  const masterKek = await secretsService.getMasterKek();
  const before = { ...row.envVars };
  const after = { ...row.envVars };
  let unreadable = false;
  for (const secret of endpoints) {
    let value: string;
    try {
      value = envelopeDecrypt(secret, masterKek);
    } catch {
      unreadable = true;
      continue;
    }
    // The worker leaves a blank secret out.
    if (!value.trim()) continue;
    before[secret.secretName] = value;
    if (secret.secretName !== secretName) after[secret.secretName] = value;
  }
  const moves = sendsSecretElsewhere(
    providerKeyDestinations(row.name, before),
    providerKeyDestinations(row.name, after),
  );
  if (!moves && !unreadable) return;
  const kept = keptKeyNames(stored, {}, [], row.name);
  if (kept.length > 0) {
    throw new HttpError(
      400,
      `Deleting ${secretName} sends the stored key to a new address: delete the key first and enter it again afterwards (${kept.join(', ')})`,
      'cli_provider_secret_origin',
    );
  }
}

const CLI_PROVIDER_LABEL_MAX_LENGTH = 255;
const MAX_CLONE_ATTEMPTS = 1000;

export function makeCopyLabel(base: string, n: number): string {
  const suffix = n === 1 ? ' Copy' : ` Copy ${n}`;
  const room = CLI_PROVIDER_LABEL_MAX_LENGTH - suffix.length;
  const trimmedBase = room > 0 && base.length > room ? base.slice(0, room) : base;
  const combined = `${trimmedBase}${suffix}`;
  return combined.length > CLI_PROVIDER_LABEL_MAX_LENGTH
    ? combined.slice(0, CLI_PROVIDER_LABEL_MAX_LENGTH)
    : combined;
}

export async function nextAvailableCloneLabel(
  db: Database,
  userId: string,
  originalLabel: string,
): Promise<string> {
  const rows = await db.query.cliProviders.findMany({
    where: eq(schema.cliProviders.userId, userId),
    columns: { label: true },
  });
  const existing = new Set(rows.map((r) => r.label));
  for (let n = 1; n <= MAX_CLONE_ATTEMPTS; n++) {
    const candidate = makeCopyLabel(originalLabel, n);
    if (!existing.has(candidate)) return candidate;
  }
  throw new HttpError(409, 'too many clones of this provider', 'clone_limit_reached');
}

// A pin below a CLI's minRunnableVersion fails every run it is ever given, so it is refused here
// rather than discovered at the first task.
function assertCliVersionToken(version: string): void {
  if (!isVersionToken(version))
    throw new HttpError(400, `Invalid CLI version token; ${VERSION_TOKEN_REQUIREMENT}`);
}

export function assertCliVersionRunnable(name: CliProviderName, version: string): void {
  assertCliVersionToken(version);
  if (isRunnableCliVersion(name, version)) return;
  throw new HttpError(
    400,
    `${CLI_PROVIDER_CATALOG[name].displayName} ${version} cannot run Haive's command line; pick ${CLI_INSTALL_METADATA[name].minRunnableVersion} or newer`,
    'cli_version_unsupported',
  );
}

// The picker offers only versions a run can use; the cached list stays raw, so a floor takes
// effect without waiting for the next refresh.
function runnableVersionsOf(name: string, versions: string[] | null): string[] {
  return (versions ?? []).filter(
    (v) => isVersionToken(v) && isRunnableCliVersion(name as CliProviderName, v),
  );
}

async function resolveCliVersionForSave(
  db: Database,
  name: CliProviderName,
  requested: string | null,
): Promise<string | null> {
  const meta = CLI_INSTALL_METADATA[name];
  if (!meta.versionPinnable) return null;
  if (requested) {
    assertCliVersionRunnable(name, requested);
    return requested;
  }
  const row = await db.query.cliPackageVersions.findFirst({
    where: eq(schema.cliPackageVersions.name, name),
  });
  const latest = row?.latestVersion ?? null;
  if (latest !== null) assertCliVersionToken(latest);
  return latest;
}

function assertOllamaHasModel(name: CliProviderName, model: string | null | undefined): void {
  if (name === 'ollama' && !model?.trim()) {
    throw new HttpError(
      400,
      'An ollama provider needs a model (set the model field).',
      'ollama_model_required',
    );
  }
}

// Drops any value the adapter does not declare. Adapters with no effort knob
// always store null so a stale UI cannot poison the column.
function resolveEffortLevelForSave(name: CliProviderName, requested: string | null): string | null {
  const scale = CLI_PROVIDER_CATALOG[name].effortScale;
  if (!scale) return null;
  if (requested === null) return null;
  return scale.values.includes(requested) ? requested : null;
}

function assertAutoCompactSupported(
  name: CliProviderName,
  window: number | null | undefined,
  percent: number | null | undefined,
): void {
  const kind = CLI_PROVIDER_CATALOG[name].autoCompactWindow?.kind;
  if (
    (window != null && kind !== 'env' && kind !== 'config-arg') ||
    (percent != null && kind !== 'env-percent')
  ) {
    throw new HttpError(
      400,
      'This CLI does not support the requested auto-compact unit',
      'auto_compact_unsupported',
    );
  }
}

// Reject auth modes the selected provider does not offer, mirroring the web
// form's option gating: the subscription option is shown only when
// defaultAuthMode !== 'api_key', and the api_key option only when apiKeyEnvName
// is set. This stops a stale or hand-crafted client from persisting an
// api-key-only provider (e.g. gemini, zai) back into subscription mode.
export function assertAuthModeSupported(
  name: CliProviderName,
  authMode: 'subscription' | 'api_key',
): void {
  const meta = CLI_PROVIDER_CATALOG[name];
  if (authMode === 'subscription' && meta.defaultAuthMode === 'api_key') {
    throw new HttpError(
      400,
      `${meta.displayName} does not support subscription (CLI login) authentication`,
      'auth_mode_unsupported',
    );
  }
  if (authMode === 'api_key' && meta.apiKeyEnvName === null) {
    throw new HttpError(
      400,
      `${meta.displayName} does not support API-key authentication`,
      'auth_mode_unsupported',
    );
  }
}

/** A lost enqueue has no periodic outbox here. Keep the saved provider, but release its
 * pending status so the form offers a retry. A late worker result can still settle it.
 * Each kind has its own attempt id: metadata edits and the other kind's enqueue
 * must not invalidate this compensation, and a newer attempt must not be failed. */
async function recordProviderEnqueueFailure(
  providerId: string,
  kind: 'image' | 'model',
  attemptId: string,
) {
  const columns = schema.cliProviders;
  await getDb()
    .update(columns)
    .set(
      kind === 'image'
        ? {
            sandboxImageBuildStatus: 'failed',
            sandboxImageBuildError:
              'Could not confirm the sandbox image build was queued. Retry the build.',
            updatedAt: new Date(),
          }
        : {
            modelProvisionStatus: 'failed',
            modelProvisionError:
              'Could not confirm model provisioning was queued. Save the provider to retry.',
            updatedAt: new Date(),
          },
    )
    .where(
      and(
        eq(columns.id, providerId),
        kind === 'image'
          ? eq(columns.sandboxImageEnqueueId, attemptId)
          : eq(columns.modelProvisionEnqueueId, attemptId),
        kind === 'image'
          ? eq(columns.sandboxImageBuildStatus, 'building')
          : eq(columns.modelProvisionStatus, 'provisioning'),
      ),
    );
}

/** Attempt both owed jobs, even if one enqueue fails. Neither pending status may be
 * stranded just because the other transport call rejected first. */
async function enqueueProviderSetup(
  providerId: string,
  userId: string,
  attempts: { image?: string; model?: string },
) {
  const outcomes = await Promise.allSettled([
    ...(attempts.image ? [enqueueBuildForProvider(providerId, userId, attempts.image)] : []),
    ...(attempts.model
      ? [enqueueOllamaProvisionForProvider(providerId, userId, attempts.model)]
      : []),
  ]);
  for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
}

/** The caller has already written `building`, in the transaction that admitted the build. */
async function enqueueBuildForProvider(
  providerId: string,
  userId: string,
  attemptId: string,
): Promise<void> {
  const payload: SandboxImageBuildJobPayload = { providerId, userId };
  const queue = getCliExecQueue();
  try {
    await boundedAdd(() =>
      queue.add(CLI_EXEC_JOB_NAMES.BUILD_SANDBOX_IMAGE, payload, {
        jobId: attemptId,
        removeOnComplete: true,
        removeOnFail: CLI_POLLABLE_JOB_OPTS.removeOnFail,
      }),
    );
  } catch (err) {
    await recordProviderEnqueueFailure(providerId, 'image', attemptId);
    throw err;
  }
}

/** Cloud models are never provisioned. External endpoints retain their queued
 * no-op: the worker recognizes them by hostname and settles their status to idle. */
function shouldProvisionOllamaModel(p: { name: string; model: string | null }): boolean {
  return p.name === 'ollama' && !!p.model && !isOllamaCloudModel(p.model);
}

async function assertOllamaSaveAllowed(
  role: string,
  provider: {
    name: string;
    model: string | null;
    modelfile?: string | null;
    envVars?: Record<string, string> | null;
  },
): Promise<void> {
  if (
    !shouldProvisionOllamaModel(provider) ||
    !isInStackOllamaBaseUrl(provider.envVars?.ANTHROPIC_BASE_URL)
  )
    return;
  // A custom model's name is an output, not a registry pull target.
  const pullModel = provider.modelfile ? parseModelfile(provider.modelfile).from : provider.model;
  if (pullModel && !(await mayPullOllamaModel(role, pullModel))) {
    throw new HttpError(403, OLLAMA_MODEL_NOT_ALLOWED_MESSAGE, 'ollama_model_not_allowed');
  }
}

/** Enqueue the worker job that pulls (or builds, when a Modelfile is set) a provider's
 *  model, so a new/edited Ollama model is ready without a worker restart. Mirrors
 *  enqueueBuildForProvider (sandbox image). */
async function enqueueOllamaProvisionForProvider(
  providerId: string,
  userId: string,
  attemptId: string,
): Promise<void> {
  const payload: OllamaProvisionJobPayload = { providerId, userId };
  const queue = getCliExecQueue();
  try {
    await boundedAdd(() =>
      queue.add(CLI_EXEC_JOB_NAMES.PROVISION_OLLAMA_MODEL, payload, {
        jobId: attemptId,
        removeOnComplete: true,
        removeOnFail: CLI_POLLABLE_JOB_OPTS.removeOnFail,
      }),
    );
  } catch (err) {
    await recordProviderEnqueueFailure(providerId, 'model', attemptId);
    throw err;
  }
}

export const cliProviderRoutes = new Hono<AppEnv>();
const log = logger.child({ module: 'cli-providers' });

export const PROVIDER_CLOSE_RETRY_MS = [250, 1000, 2000] as const;

/** State and audit have already committed; a transport outage must not undo their answer. */
export async function closeProviderShells(
  userId: string,
  providerId: string,
  retryDelays: readonly number[] = PROVIDER_CLOSE_RETRY_MS,
): Promise<void> {
  const request: TerminalCloseProviderRequest = {
    op: 'close-provider',
    userId,
    cliProviderId: providerId,
  };
  const payload = JSON.stringify(request);
  for (let attempt = 0; ; attempt++) {
    const delayMs = retryDelays[attempt];
    try {
      const receivers = await getRedis().publish(TERMINAL_REQUEST_CHANNEL, payload);
      if (receivers !== 0) return;
      log.warn(
        { userId, providerId, receivers, attempt: attempt + 1, delayMs },
        'provider shell closure had no subscribers',
      );
    } catch (err) {
      // A timeout may have landed, but the worker's close-provider is idempotent.
      log.warn(
        { ...safeErrorDetails(err), userId, providerId },
        'could not publish provider shell closure',
      );
    }
    if (delayMs === undefined) return;
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs));

    // A late close could detach shells opened after the owner re-enabled this provider.
    try {
      const current = await getDb().query.cliProviders.findFirst({
        where: and(eq(schema.cliProviders.id, providerId), eq(schema.cliProviders.userId, userId)),
        columns: { enabled: true },
      });
      if (current?.enabled) return;
    } catch (err) {
      log.warn(
        { ...safeErrorDetails(err), userId, providerId },
        'could not check whether the provider was re-enabled, stopping shell closure retries',
      );
      return;
    }
  }
}

/** `rulesInherited` lets the provider form show the live default, which follows template edits,
 *  instead of the possibly stale copy of it stored on the row. */
export function withRulesState<T extends { rulesContent: string; authGeneration?: string }>(
  row: T,
): Omit<T, 'authGeneration'> & { rulesInherited: boolean } {
  const { authGeneration: _authGeneration, ...publicRow } = row;
  return { ...publicRow, rulesInherited: inheritsDefaultRules(row.rulesContent) };
}

async function assertMuseCodeAvailable(name: CliProviderName, ownerId: string): Promise<void> {
  if (
    name === 'muse-code' &&
    // Admission: a read failure propagates (503, retryable) instead of a denial.
    !(await canUseMuseCode(ownerId, (key) => configService.getFresh(key)))
  ) {
    throw new HttpError(
      403,
      'Muse Code is not available for this account',
      'muse_code_unavailable',
    );
  }
}

cliProviderRoutes.use('*', requireAuth);

cliProviderRoutes.get('/catalog', async (c) => {
  const db = getDb();
  const versionRows = await db.query.cliPackageVersions.findMany();
  const versionMap = new Map<string, CliPackageVersionsEntry>();
  for (const row of versionRows) {
    versionMap.set(row.name, {
      name: row.name,
      versions: runnableVersionsOf(row.name, row.versions),
      latestVersion: isVersionToken(row.latestVersion) ? row.latestVersion : null,
      fetchedAt: row.fetchedAt ? row.fetchedAt.toISOString() : null,
      fetchError: row.fetchError,
    });
  }
  const museCodeAvailable = await museCodeGateOpen(c.get('userId'));
  const providers = CLI_PROVIDER_LIST.map((p) => {
    const name = p.name as CliProviderName;
    const meta = CLI_INSTALL_METADATA[name];
    return {
      ...p,
      createAvailable: p.name !== 'muse-code' || museCodeAvailable,
      versionPinnable: meta.versionPinnable,
      installSupported: meta.install.kind !== 'unsupported',
      artifactVersion: meta.install.kind === 'versioned-artifact' ? meta.install.version : null,
      versionCache: versionMap.get(name) ?? null,
    };
  });
  return c.json({ providers });
});

// Like the completed-job poll, keep the global price/FX summary admin-only.
cliProviderRoutes.get('/catalog/:name/refresh-result', async (c) => {
  cliProviderNameSchema.parse(c.req.param('name'));
  if (c.get('userRole') !== 'admin') return c.json({ run: null });
  const run = await getDb().query.refreshRuns.findFirst({
    where: eq(schema.refreshRuns.kind, VERSION_REFRESH_KIND),
  });
  return c.json({ run: run ?? null });
});

cliProviderRoutes.post('/catalog/:name/refresh-versions', async (c) => {
  // Parsed for the 400 on an unknown CLI name; the job itself refreshes every catalog entry.
  cliProviderNameSchema.parse(c.req.param('name'));
  const job = await enqueueCliVersionRefresh();
  if (!job.id) throw new HttpError(500, 'refresh was not queued', 'refresh_enqueue_failed');

  return c.json({ jobId: job.id }, 202);
});

/** Poll target for a refresh queued by POST /catalog/:name/refresh-versions. */
cliProviderRoutes.get('/catalog/:name/refresh-versions/:jobId', async (c) => {
  const name = cliProviderNameSchema.parse(c.req.param('name'));
  const jobId = c.req.param('jobId');
  const job = await loadPollableJob(jobId, CLI_EXEC_JOB_NAMES.REFRESH_VERSIONS);

  const state = await job.getState();
  if (state === 'failed') {
    return c.json({ status: 'failed', error: job.failedReason || 'refresh failed' });
  }
  if (state !== 'completed') return c.json({ status: 'pending', state });

  // The job returns a summary across every CLI, while this route answers with one catalog
  // entry — so read the row the job just wrote, exactly as the blocking version did.
  const db = getDb();
  const row = await db.query.cliPackageVersions.findFirst({
    where: eq(schema.cliPackageVersions.name, name),
  });
  const entry: CliPackageVersionsEntry = row
    ? {
        name: row.name,
        versions: runnableVersionsOf(row.name, row.versions),
        latestVersion: isVersionToken(row.latestVersion) ? row.latestVersion : null,
        fetchedAt: row.fetchedAt ? row.fetchedAt.toISOString() : null,
        fetchError: row.fetchError,
      }
    : { name, versions: [], latestVersion: null, fetchedAt: null, fetchError: null };
  // Only an admin gets the summary: /cli-pricing keeps its price and FX errors admin-only.
  if (c.get('userRole') !== 'admin') return c.json({ status: 'done', entry });
  // The summary rides along: the entry alone cannot say which other sources failed.
  return c.json({ status: 'done', entry, result: job.returnvalue as RefreshCliVersionsJobResult });
});

/** The cached OpenRouter model catalog, for the provider form's model picker.
 *
 *  Deliberately NOT folded into GET /catalog: that route is fetched on every settings
 *  page load, so adding 400+ models with pricing to it would be a large payload on a
 *  request that does not need it.
 *
 *  Degrades rather than fails. A missing row (never refreshed) answers with an empty
 *  list and a null fetchedAt, and the form falls back to a free-text model field —
 *  the picker is an affordance, never a gate on creating a provider. `fetchError`
 *  and `fetchedAt` are returned so the UI can say the list is stale instead of
 *  silently showing an old one. */
cliProviderRoutes.get('/openrouter/models', async (c) => {
  const db = getDb();
  const row = await db.query.openrouterModelCache.findFirst({
    where: eq(schema.openrouterModelCache.name, 'openrouter'),
  });
  return c.json({
    models: row?.models ?? [],
    fetchedAt: row?.fetchedAt ? row.fetchedAt.toISOString() : null,
    fetchError: row?.fetchError ?? null,
  });
});

cliProviderRoutes.get('/', async (c) => {
  const userId = c.get('userId');
  const db = getDb();
  const rows = await db.query.cliProviders.findMany({
    where: eq(schema.cliProviders.userId, userId),
    orderBy: [desc(schema.cliProviders.createdAt), asc(schema.cliProviders.id)],
  });
  // Attach each provider's adapter effortScale (the per-CLI reasoning levels, or
  // null for knob-less CLIs) so the task UI can populate the per-step effort
  // dropdown and hide it for CLIs without an effort knob.
  const providers = rows.map((p) => ({
    ...withRulesState(p),
    // A row saved by a newer version must not prevent the owner from listing providers.
    effortScale: CLI_PROVIDER_CATALOG[p.name]?.effortScale ?? null,
  }));
  const museAllowed = await museCodeGateOpen(userId);
  return c.json({
    providers,
    defaultProviderId: resolveDefaultCliProvider(rows, museAllowed)?.id ?? null,
  });
});

// The providers list reads every claude-code row at once. Registered before `/:id`, which would
// capture the path.
cliProviderRoutes.get('/usage-auth', async (c) => {
  const userId = c.get('userId');
  const rows = await getDb()
    .select({
      providerId: schema.cliProviders.id,
      connectedAt: schema.cliProviderSecrets.updatedAt,
    })
    .from(schema.cliProviders)
    .leftJoin(
      schema.cliProviderSecrets,
      and(
        eq(schema.cliProviderSecrets.providerId, schema.cliProviders.id),
        eq(schema.cliProviderSecrets.secretName, CLAUDE_USAGE_OAUTH_SECRET),
      ),
    )
    .where(
      and(eq(schema.cliProviders.userId, userId), eq(schema.cliProviders.name, 'claude-code')),
    );
  return c.json({
    providers: rows.map((r) => ({ ...r, connected: r.connectedAt !== null })),
  });
});

cliProviderRoutes.get('/:id', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();
  const row = await db.query.cliProviders.findFirst({
    where: and(eq(schema.cliProviders.id, id), eq(schema.cliProviders.userId, userId)),
  });
  if (!row) throw new HttpError(404, 'CLI provider not found');
  return c.json({ provider: withRulesState(row) });
});

/** Empty optional settings have the same meaning whether stored as NULL or sent by a form. */
function emptyAuditValueAsNull(value: unknown): unknown {
  if (value == null || value === '') return null;
  if (typeof value === 'object' && Object.keys(value).length === 0) return null;
  return value;
}

const PROVIDER_SECURITY_FIELDS = [
  'networkPolicy',
  'egressDomains',
  'wrapperContent',
  'wrapperPath',
  'executablePath',
  'cliArgs',
  'sandboxDockerfileExtra',
  'authMode',
  'isolateAuth',
  'cliVersion',
  'autoCompactWindow',
  'autoCompactPercent',
  'rulesContent',
  'modelfile',
] as const;

/** Kick an immediate usage poll so a changed grant shows within seconds, not at the next tick. */
const requestUsagePollTick = () =>
  addBestEffort(
    () =>
      getUsagePollQueue().add('usage-poll-tick', {}, { removeOnComplete: true, removeOnFail: 10 }),
    'usage poll wake-up failed; repeatable poll will retry',
  );

cliProviderRoutes.post('/', requireNewWorkAllowed, async (c) => {
  const userId = c.get('userId');
  const body = createCliProviderRequestSchema.parse(await c.req.json());
  await assertMuseCodeAvailable(body.name, userId);
  const meta = CLI_PROVIDER_CATALOG[body.name];
  assertAuthModeSupported(body.name, body.authMode);
  assertAutoCompactSupported(body.name, body.autoCompactWindow, body.autoCompactPercent);
  assertOllamaHasModel(body.name, body.model);
  if (hasMuseCodeDestinationOverride(body)) {
    throw new HttpError(
      400,
      'Muse Code network policy or endpoint/config overrides are not verified',
      'muse_code_destination_override',
    );
  }

  const db = getDb();
  const resolvedVersion = await resolveCliVersionForSave(
    db,
    body.name,
    body.cliVersion?.trim() || null,
  );
  const split = body.envVars ? splitSecretLikeEnv(body.envVars, body.name) : null;
  const model = body.model?.trim() || null;
  const candidate = { name: body.name, model, modelfile: body.modelfile, envVars: split?.envVars };
  await assertOllamaSaveAllowed(c.get('userRole'), candidate);
  const provisioningModel = shouldProvisionOllamaModel(candidate);
  let secretEvent: AuditEvent | undefined;
  let setEvents: AuditEvent[] = [];
  const sharesLogin = body.name === 'claude-code' && !(body.isolateAuth ?? false);
  const spreadsToken = sharesLogin && !!split?.secrets.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  // Without a typed token a shared subscription row takes the login the set already has.
  const seedsFromSet = sharesLogin && !spreadsToken && body.authMode === 'subscription';
  const joinsSet = spreadsToken || seedsFromSet;
  const seedsUsageGrant = sharesLogin && body.authMode === 'subscription';
  let usageSeeded = false;
  const lockScopes = joinsSet
    ? [
        {
          id: randomUUID(),
          userId,
          name: body.name,
          authMode: body.authMode,
          isolateAuth: false,
        },
      ]
    : [];
  const inserted = await withCliAuthLocks(
    db,
    lockScopes,
    (assertHeld) =>
      db.transaction(async (tx) => {
        await admitNewWork(tx);
        const rows = await tx
          .insert(schema.cliProviders)
          .values({
            userId,
            name: body.name,
            label: body.label,
            executablePath: body.executablePath?.trim() || null,
            wrapperPath: body.wrapperPath?.trim() || null,
            wrapperContent: body.wrapperContent?.length ? body.wrapperContent : null,
            envVars: split?.envVars ?? null,
            cliArgs:
              body.cliArgs !== undefined
                ? normalizeCliArgsArray(body.cliArgs)
                : meta.defaultCliArgs
                  ? [...meta.defaultCliArgs]
                  : null,
            supportsSubagents: meta.supportsSubagents,
            networkPolicy: body.networkPolicy ?? {
              mode: body.name === 'muse-code' ? 'none' : 'full',
              domains: [],
              ips: [],
            },
            egressDomains: body.egressDomains ?? [],
            authMode: body.authMode,
            cliVersion: resolvedVersion,
            effortLevel: resolveEffortLevelForSave(body.name, body.effortLevel ?? null),
            autoCompactWindow: body.autoCompactWindow ?? null,
            autoCompactPercent: body.autoCompactPercent ?? null,
            model,
            modelfile: body.modelfile?.trim() || null,
            sandboxDockerfileExtra: body.sandboxDockerfileExtra?.length
              ? body.sandboxDockerfileExtra
              : null,
            enabled: body.enabled ?? true,
            isolateAuth: body.isolateAuth ?? false,
            disableThinking: body.disableThinking ?? false,
            rulesContent: body.rulesContent ?? DEFAULT_AGENT_RULES,
            sandboxImageBuildStatus: 'building',
            sandboxImageEnqueueId: randomUUID(),
            ...(provisioningModel
              ? { modelProvisionStatus: 'provisioning', modelProvisionEnqueueId: randomUUID() }
              : {}),
          })
          .returning();
        // First lock on an existing provider row; the new row is invisible until commit.
        // Order: advisory auth lock, this set lock, then secret writes.
        const members = joinsSet ? await lockLoginSet(tx, rows[0]!) : [];
        let loginSeeded: typeof schema.cliProviders.$inferSelect | undefined;
        const fields: string[] = PROVIDER_SECURITY_FIELDS.filter(
          (field) => body[field] !== undefined,
        );
        const envNames = Object.keys(split?.envVars ?? {}).sort();
        if (envNames.length) fields.push('envVars');
        const event: AuditEvent = {
          actorUserId: userId,
          action: 'cli_provider.create',
          targetType: 'cli_provider',
          targetId: rows[0]!.id,
          metadata: { fields, ...(envNames.length ? { envNames } : {}) },
        };
        await insertAuditEvent(tx, event);
        for (const [name, value] of Object.entries(split?.secrets ?? {})) {
          await upsertProviderSecret(tx, {
            providerId: rows[0]!.id,
            name,
            value,
            masterKek: await secretsService.getMasterKek(),
            onExisting: 'overwrite',
          });
        }
        if (Object.keys(split?.secrets ?? {}).length > 0) {
          secretEvent = {
            actorUserId: userId,
            action: 'cli_provider.secret.set',
            targetType: 'cli_provider',
            targetId: rows[0]!.id,
            metadata: {
              source: 'environment',
              ...secretAuditMetadata(Object.keys(split?.secrets ?? {})),
            },
          };
          await insertAuditEvent(tx, secretEvent);
        }
        if (spreadsToken) {
          setEvents = await writeLoginTokenToSet(tx, {
            userId,
            viaId: rows[0]!.id,
            members,
            source: 'environment',
            value: split!.secrets.CLAUDE_CODE_OAUTH_TOKEN!,
            masterKek: await secretsService.getMasterKek(),
            assertHeld,
          });
        } else if (seedsFromSet) {
          const seeded = await seedJoinerFromSet(tx, {
            userId,
            joinerId: rows[0]!.id,
            joinerEnv: split?.envVars,
            members,
            assertHeld,
          });
          setEvents = seeded.events;
          loginSeeded = seeded.row;
        }
        if (seedsUsageGrant) {
          const grant = await seedUsageGrantJoiner(tx, {
            userId,
            joinerId: rows[0]!.id,
            members,
            assertHeld,
          });
          setEvents = [...setEvents, ...grant];
          usageSeeded = grant.length > 0;
        }
        return { rows: loginSeeded ? [loginSeeded] : rows, event };
      }),
    { waitMs: CLI_AUTH_JOIN_WAIT_MS },
  );

  const created = inserted.rows[0]!;
  logAuditEvent(inserted.event);
  if (secretEvent) logAuditEvent(secretEvent);
  for (const e of setEvents) logAuditEvent(e);
  if (usageSeeded) await requestUsagePollTick();
  await enqueueProviderSetup(created.id, userId, {
    image: created.sandboxImageEnqueueId!,
    model: provisioningModel ? created.modelProvisionEnqueueId! : undefined,
  });
  return c.json(
    {
      provider: {
        ...withRulesState(created),
        sandboxImageBuildStatus: 'building' as const,
        ...(provisioningModel
          ? { modelProvisionStatus: 'provisioning' as const, modelProvisionError: null }
          : {}),
      },
    },
    201,
  );
});

// Informational snapshot only. PATCH remains authoritative and never requires this read.
cliProviderRoutes.get('/:id/disable-impact', async (c) => {
  const db = getDb();
  const userId = c.get('userId');
  const id = c.req.param('id');
  await loadOwnedProvider(db, userId, id);
  return c.json(await providerDisableImpact(db, userId, id));
});

cliProviderRoutes.patch('/:id', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const body = updateCliProviderRequestSchema.parse(await c.req.json());
  const db = getDb();

  const existing = await db.query.cliProviders.findFirst({
    where: and(eq(schema.cliProviders.id, id), eq(schema.cliProviders.userId, userId)),
  });
  if (!existing) throw new HttpError(404, 'CLI provider not found');

  if (body.name && body.name !== existing.name) {
    throw new HttpError(400, 'Provider name cannot be changed', 'name_immutable');
  }

  if (body.authMode !== undefined) {
    assertAuthModeSupported(existing.name, body.authMode);
  }

  if (body.model !== undefined) assertOllamaHasModel(existing.name, body.model);

  assertAutoCompactSupported(existing.name, body.autoCompactWindow, body.autoCompactPercent);
  const updates: Partial<typeof schema.cliProviders.$inferInsert> = { updatedAt: new Date() };
  if (body.autoCompactWindow !== undefined) updates.autoCompactWindow = body.autoCompactWindow;
  if (body.autoCompactPercent !== undefined) updates.autoCompactPercent = body.autoCompactPercent;
  if (body.label !== undefined) updates.label = body.label;
  if (body.executablePath !== undefined) {
    updates.executablePath = body.executablePath.trim() || null;
  }
  if (body.wrapperPath !== undefined) {
    updates.wrapperPath = body.wrapperPath.trim() || null;
  }
  if (body.wrapperContent !== undefined) {
    updates.wrapperContent = body.wrapperContent.length ? body.wrapperContent : null;
  }
  const split = body.envVars !== undefined ? splitSecretLikeEnv(body.envVars, existing.name) : null;
  if (split) updates.envVars = split.envVars;
  // Keys typed with this save, in the env field or beside it.
  const typed: Record<string, string> = { ...split?.secrets, ...body.secrets };
  const cleared = body.clearSecrets ?? [];
  assertNoEndpointSecrets([...Object.keys(typed), ...cleared], existing.name);
  if (body.cliArgs !== undefined) updates.cliArgs = normalizeCliArgsArray(body.cliArgs);
  if (body.authMode !== undefined) updates.authMode = body.authMode;
  if (body.networkPolicy !== undefined) updates.networkPolicy = body.networkPolicy;
  if (body.egressDomains !== undefined) updates.egressDomains = body.egressDomains;

  let imageInputsChanged = false;
  if (body.cliVersion !== undefined) {
    const resolved = await resolveCliVersionForSave(
      db,
      existing.name,
      body.cliVersion?.trim() || null,
    );
    if (resolved !== existing.cliVersion) imageInputsChanged = true;
    updates.cliVersion = resolved;
  }
  if (body.sandboxDockerfileExtra !== undefined) {
    const nextExtra = body.sandboxDockerfileExtra.length ? body.sandboxDockerfileExtra : null;
    if (nextExtra !== existing.sandboxDockerfileExtra) imageInputsChanged = true;
    updates.sandboxDockerfileExtra = nextExtra;
  }
  if (body.effortLevel !== undefined) {
    updates.effortLevel = resolveEffortLevelForSave(existing.name, body.effortLevel);
  }
  // Model is resolved at dispatch, not baked into the sandbox image — do not set
  // imageInputsChanged for it. But a changed model/Modelfile must be
  // (re)provisioned on the in-stack daemon (pull/build) without a restart.
  let modelInputsChanged = false;
  if (body.model !== undefined) {
    const nextModel = body.model?.trim() || null;
    if (nextModel !== existing.model) modelInputsChanged = true;
    updates.model = nextModel;
  }
  if (body.modelfile !== undefined) {
    const nextModelfile = body.modelfile?.trim() || null;
    if (nextModelfile !== existing.modelfile) modelInputsChanged = true;
    updates.modelfile = nextModelfile;
  }
  if (body.enabled !== undefined) updates.enabled = body.enabled;
  if (body.isolateAuth !== undefined) updates.isolateAuth = body.isolateAuth;
  if (body.disableThinking !== undefined) updates.disableThinking = body.disableThinking;
  if (body.rulesContent !== undefined) updates.rulesContent = body.rulesContent;
  // Discard the worker's learned model limitations. Only ever clears — the values
  // themselves are written by the worker from observed failures, never by the client.
  if (body.clearModelLimits) updates.modelLimits = null;

  const candidate = { ...existing, ...updates };
  // Moving an external endpoint back into the shared daemon also needs provisioning.
  if (
    updates.envVars !== undefined &&
    !isInStackOllamaBaseUrl(existing.envVars?.ANTHROPIC_BASE_URL) &&
    isInStackOllamaBaseUrl(candidate.envVars?.ANTHROPIC_BASE_URL)
  ) {
    modelInputsChanged = true;
  }
  // The form echoes model fields even for metadata edits. Only an otherwise
  // unchanged model save on an enabled provider retries a failed enqueue;
  // metadata edits and disabling must not require model policy or admission.
  const otherInputsChanged =
    Object.entries(updates).some(
      ([field, value]) =>
        !['updatedAt', 'model', 'modelfile', 'enabled'].includes(field) &&
        !isDeepStrictEqual(value, existing[field as keyof typeof existing]),
    ) ||
    Object.keys(typed).length > 0 ||
    cleared.length > 0;
  const retryModel =
    candidate.enabled &&
    (body.model !== undefined || body.modelfile !== undefined) &&
    !otherInputsChanged &&
    existing.modelProvisionStatus === 'failed' &&
    shouldProvisionOllamaModel(candidate);
  const from = (modelfile: string | null) =>
    modelfile ? parseModelfile(modelfile).from : undefined;
  const policyInputsChanged =
    candidate.model !== existing.model ||
    from(candidate.modelfile) !== from(existing.modelfile) ||
    !!candidate.modelfile !== !!existing.modelfile ||
    (!isInStackOllamaBaseUrl(existing.envVars?.ANTHROPIC_BASE_URL) &&
      isInStackOllamaBaseUrl(candidate.envVars?.ANTHROPIC_BASE_URL));
  if (policyInputsChanged || retryModel)
    await assertOllamaSaveAllowed(c.get('userRole'), candidate);
  const provisioningModel =
    (modelInputsChanged || retryModel) && shouldProvisionOllamaModel(candidate);
  if (imageInputsChanged) await assertMuseCodeAvailable(existing.name, userId);
  const startsJob = imageInputsChanged || provisioningModel;
  if (startsJob) {
    await assertNewWorkAllowed();
    if (imageInputsChanged) {
      updates.sandboxImageBuildStatus = 'building';
      updates.sandboxImageBuildError = null;
      updates.sandboxImageEnqueueId = randomUUID();
    }
    if (provisioningModel) {
      updates.modelProvisionStatus = 'provisioning';
      updates.modelProvisionError = null;
      updates.modelProvisionEnqueueId = randomUUID();
    }
  }

  const secretEvent: AuditEvent | undefined = Object.keys(typed).length
    ? {
        actorUserId: userId,
        action: 'cli_provider.secret.set',
        targetType: 'cli_provider',
        targetId: id,
        metadata: {
          source: body.secrets ? 'manual' : 'environment',
          ...secretAuditMetadata(Object.keys(typed)),
        },
      }
    : undefined;
  const authSecretNames = Object.keys(typed).filter((name) => isSignOutSecret(name, existing.name));
  const clearsAuthSecret = cleared.some((name) => isSignOutSecret(name, existing.name));
  // The edit form sends both fields on every save: lock only for a real change, so an unrelated
  // edit never waits on a login. A stale read of either field is refused below either way.
  const authSettingsRequested = body.authMode !== undefined || body.isolateAuth !== undefined;
  const authSettingsChanged =
    (body.authMode !== undefined && body.authMode !== existing.authMode) ||
    (body.isolateAuth !== undefined && body.isolateAuth !== existing.isolateAuth);
  const afterSave = {
    ...existing,
    authMode: body.authMode ?? existing.authMode,
    isolateAuth: body.isolateAuth ?? existing.isolateAuth,
  };
  const spreadsToken = existing.name === 'claude-code' && !!typed.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  // A row that moves into a shared subscription set without a typed token takes the set's login.
  const joinsSet =
    existing.name === 'claude-code' &&
    afterSave.authMode === 'subscription' &&
    !afterSave.isolateAuth &&
    cliAuthScope(afterSave) !== cliAuthScope(existing);
  // A row that moves to another login scope drops its own usage grant and snapshot, unless
  // nothing could clash and it keeps its own login.
  const leavesScope =
    existing.name === 'claude-code' && cliAuthScope(afterSave) !== cliAuthScope(existing);
  let usageSeeded = false;
  const authProviders = authSettingsChanged
    ? [existing, afterSave]
    : authSecretNames.length || clearsAuthSecret
      ? [existing]
      : [];
  let setEvents: AuditEvent[] = [];
  let clearEvents: AuditEvent[] = [];
  const updated = await withCliAuthLocks(db, authProviders, (assertHeld) =>
    db.transaction(async (tx) => {
      if (startsJob) await admitNewWork(tx);
      // First lock on any provider row. Order: advisory auth locks, this set lock, then secret writes.
      const members = spreadsToken || joinsSet ? await lockLoginSet(tx, afterSave, id) : [];
      const [current] = await tx
        .select()
        .from(schema.cliProviders)
        .where(and(eq(schema.cliProviders.id, id), eq(schema.cliProviders.userId, userId)))
        .for('update');
      if (!current) throw new HttpError(404, 'CLI provider not found');
      // Policy reads happen before the transaction (ConfigService uses Redis).
      // A concurrent save must not substitute unchecked model inputs afterward.
      if (
        existing.name === 'ollama' &&
        (current.model !== existing.model ||
          current.modelfile !== existing.modelfile ||
          !isDeepStrictEqual(current.envVars, existing.envVars))
      ) {
        throw new HttpError(
          409,
          'Ollama provider settings changed. Reload and try again.',
          'ollama_provider_changed',
        );
      }
      // A concurrent PATCH may have committed between our read and lock acquisition.
      // Refuse rather than write under a lock for settings the row no longer has.
      if (
        (authProviders.length || authSettingsRequested) &&
        (current.authMode !== existing.authMode || current.isolateAuth !== existing.isolateAuth)
      ) {
        throw new HttpError(
          409,
          'CLI authentication settings changed. Reload and try again.',
          'cli_auth_busy',
        );
      }
      // A typed key counts too: storing one on a row that already holds an override is refused,
      // as the secret POST refuses it. Disable and rename send neither.
      if (
        (Object.keys(typed).length > 0 ||
          (['envVars', 'cliArgs', 'networkPolicy', 'egressDomains'] as const).some(
            (field) =>
              updates[field] !== undefined &&
              !isDeepStrictEqual(
                emptyAuditValueAsNull(updates[field]),
                emptyAuditValueAsNull(current[field]),
              ),
          )) &&
        hasMuseCodeDestinationOverride({ ...current, ...updates })
      ) {
        throw new HttpError(
          400,
          'Muse Code network policy or endpoint/config overrides are not verified',
          'muse_code_destination_override',
        );
      }
      // A stored key is sent only where it was stored for: moving that needs it typed again,
      // or cleared first.
      if (split) {
        const before = providerKeyDestinations(current.name, current.envVars);
        if (sendsSecretElsewhere(before, providerKeyDestinations(current.name, split.envVars))) {
          await assertStoredKeysTyped(tx, id, typed, cleared, current.name);
        }
      }
      const fields: string[] = PROVIDER_SECURITY_FIELDS.filter(
        (field) =>
          updates[field] !== undefined &&
          !isDeepStrictEqual(
            emptyAuditValueAsNull(updates[field]),
            emptyAuditValueAsNull(current[field]),
          ),
      );
      const envNames = split
        ? [...new Set([...Object.keys(current.envVars ?? {}), ...Object.keys(split.envVars)])]
            .filter((name) => (current.envVars ?? {})[name] !== split.envVars[name])
            .sort()
        : [];
      if (envNames.length > 0) fields.push('envVars');
      const event: AuditEvent | undefined = fields.length
        ? {
            actorUserId: userId,
            action: 'cli_provider.update',
            targetType: 'cli_provider',
            targetId: id,
            metadata: { fields, ...(envNames.length ? { envNames } : {}) },
          }
        : undefined;
      if (event) await insertAuditEvent(tx, event);
      await assertHeld();
      const rows = await tx
        .update(schema.cliProviders)
        .set({ ...updates, ...(authSecretNames.length ? { authGeneration: randomUUID() } : {}) })
        .where(eq(schema.cliProviders.id, id))
        .returning();
      // Only this row's copy: a shared login token stays with the rest of its set.
      const deleted = cleared.length
        ? await tx
            .delete(schema.cliProviderSecrets)
            .where(
              and(
                eq(schema.cliProviderSecrets.providerId, id),
                inArray(schema.cliProviderSecrets.secretName, cleared),
              ),
            )
            .returning({ secretName: schema.cliProviderSecrets.secretName })
        : [];
      clearEvents = deleted.map(({ secretName }) => ({
        actorUserId: userId,
        action: 'cli_provider.secret.delete',
        targetType: 'cli_provider',
        targetId: id,
        metadata: { source: 'manual', secretName },
      }));
      for (const e of clearEvents) await insertAuditEvent(tx, e);
      for (const [name, value] of Object.entries(typed)) {
        const masterKek = await secretsService.getMasterKek();
        await assertHeld();
        await upsertProviderSecret(tx, {
          providerId: id,
          name,
          value,
          masterKek,
          onExisting: 'overwrite',
        });
      }
      if (secretEvent) await insertAuditEvent(tx, secretEvent);
      await assertHeld();
      let loginEvents: AuditEvent[] = [];
      let loginSeeded: typeof schema.cliProviders.$inferSelect | undefined;
      if (spreadsToken) {
        loginEvents = await writeLoginTokenToSet(tx, {
          userId,
          viaId: id,
          members,
          viaEnv: split ? split.envVars : current.envVars,
          source: body.secrets?.CLAUDE_CODE_OAUTH_TOKEN ? 'manual' : 'environment',
          value: typed.CLAUDE_CODE_OAUTH_TOKEN!,
          masterKek: await secretsService.getMasterKek(),
          assertHeld,
        });
      } else if (joinsSet && !cleared.includes('CLAUDE_CODE_OAUTH_TOKEN')) {
        const seeded = await seedJoinerFromSet(tx, {
          userId,
          joinerId: id,
          joinerEnv: split ? split.envVars : current.envVars,
          members,
          assertHeld,
        });
        loginEvents = seeded.events;
        loginSeeded = seeded.row;
      }
      // Decided after the login seed (a row that took another login drops its grant) and before the
      // grant seed: a row that moves into another set replaces its own grant.
      const dropsGrant =
        leavesScope &&
        (!!loginSeeded ||
          !(await leaverGrantCannotClash(tx, { leaverId: id, left: existing, joined: afterSave })));
      const leaveEvents = dropsGrant
        ? await dropLeaverUsageGrant(tx, { userId, leaverId: id, assertHeld })
        : [];
      setEvents = [...leaveEvents, ...loginEvents];
      if (joinsSet) {
        const grant = await seedUsageGrantJoiner(tx, { userId, joinerId: id, members, assertHeld });
        setEvents = [...setEvents, ...grant];
        usageSeeded = grant.length > 0;
      }
      return { rows: loginSeeded ? [loginSeeded] : rows, event };
    }),
  );
  const updatedRow = updated.rows[0]!;
  if (body.enabled === false) void closeProviderShells(userId, id);
  if (updated.event) logAuditEvent(updated.event);
  if (secretEvent) logAuditEvent(secretEvent);
  for (const e of clearEvents) logAuditEvent(e);
  for (const e of setEvents) logAuditEvent(e);
  if (usageSeeded) await requestUsagePollTick();

  await enqueueProviderSetup(id, userId, {
    image: imageInputsChanged ? updates.sandboxImageEnqueueId! : undefined,
    model: provisioningModel ? updates.modelProvisionEnqueueId! : undefined,
  });
  const modelStatusOverride = provisioningModel
    ? { modelProvisionStatus: 'provisioning' as const, modelProvisionError: null }
    : {};

  if (imageInputsChanged) {
    return c.json({
      provider: {
        ...withRulesState(updatedRow),
        sandboxImageBuildStatus: 'building' as const,
        sandboxImageBuildError: null,
        ...modelStatusOverride,
      },
    });
  }

  return c.json({ provider: { ...withRulesState(updatedRow), ...modelStatusOverride } });
});

cliProviderRoutes.delete('/:id', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();
  const event: AuditEvent = {
    actorUserId: userId,
    action: 'cli_provider.delete',
    targetType: 'cli_provider',
    targetId: id,
  };
  const result = await db.transaction(async (tx) => {
    const result = await tx
      .delete(schema.cliProviders)
      .where(and(eq(schema.cliProviders.id, id), eq(schema.cliProviders.userId, userId)))
      .returning({ id: schema.cliProviders.id, imageTag: schema.cliProviders.sandboxImageTag });
    if (result.length === 0) throw new HttpError(404, 'CLI provider not found');
    await insertAuditEvent(tx, event);
    return result;
  });
  logAuditEvent(event);
  void closeProviderShells(userId, id);
  const imageTag = result[0]!.imageTag;
  if (imageTag) {
    const payload: SandboxImageRemoveJobPayload = { providerId: id, imageTag };
    // The provider is gone either way, and a removal never queued only leaves its image behind.
    // Not awaited: removal is optional; its bounded wait must not hold the delete answer.
    void addBestEffort(
      () =>
        getCliExecQueue().add(CLI_EXEC_JOB_NAMES.REMOVE_SANDBOX_IMAGE, payload, {
          removeOnComplete: true,
          removeOnFail: CLI_POLLABLE_JOB_OPTS.removeOnFail,
        }),
      'could not queue the sandbox image removal',
      { providerId: id, imageTag },
    );
  }
  return c.json({ ok: true });
});

cliProviderRoutes.post('/:id/sandbox-image/build', requireNewWorkAllowed, async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();
  const provider = await db.query.cliProviders.findFirst({
    where: and(eq(schema.cliProviders.id, id), eq(schema.cliProviders.userId, userId)),
    columns: { id: true, name: true },
  });
  if (!provider) throw new HttpError(404, 'CLI provider not found');
  await assertMuseCodeAvailable(provider.name, userId);

  const attemptId = randomUUID();
  await db.transaction(async (tx) => {
    await admitNewWork(tx);
    await tx
      .update(schema.cliProviders)
      .set({
        sandboxImageBuildStatus: 'building',
        sandboxImageBuildError: null,
        sandboxImageEnqueueId: attemptId,
        updatedAt: new Date(),
      })
      .where(eq(schema.cliProviders.id, provider.id));
  });

  const payload: SandboxImageBuildJobPayload = {
    providerId: provider.id,
    userId,
    force: true,
  };

  const queue = getCliExecQueue();
  try {
    await boundedAdd(() =>
      queue.add(CLI_EXEC_JOB_NAMES.BUILD_SANDBOX_IMAGE, payload, {
        jobId: attemptId,
        removeOnComplete: true,
        removeOnFail: CLI_POLLABLE_JOB_OPTS.removeOnFail,
      }),
    );
  } catch (err) {
    await recordProviderEnqueueFailure(id, 'image', attemptId);
    throw err;
  }
  return c.json({ ok: true, status: 'building' }, 202);
});

cliProviderRoutes.post('/:id/test', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();
  const provider = await db.query.cliProviders.findFirst({
    where: and(eq(schema.cliProviders.id, id), eq(schema.cliProviders.userId, userId)),
  });
  if (!provider) throw new HttpError(404, 'CLI provider not found');

  const payload: CliProbeJobPayload = {
    providerId: provider.id,
    userId,
    targetMode: 'cli',
  };

  const queue = getCliExecQueue();
  const job = await addOrRefuse(
    () => queue.add(CLI_EXEC_JOB_NAMES.PROBE, payload, CLI_POLLABLE_JOB_OPTS),
    'CLI probe',
  );
  if (!job.id) throw new HttpError(500, 'probe was not queued', 'probe_enqueue_failed');

  return c.json({ jobId: job.id }, 202);
});

/** Poll target for a probe queued by POST /:id/test.
 *
 *  The probe shares `cli-exec-queue` with agent invocations and cannot preempt one, so it
 *  routinely sits queued for minutes behind multi-minute CLI runs. This used to be awaited
 *  inside the POST with a 30s deadline, which turned "the queue is busy" into a 504 that read
 *  as "this provider is broken" — observed against a provider that then probed OK 8s later. */
cliProviderRoutes.get('/:id/test/:jobId', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const jobId = c.req.param('jobId');
  const db = getDb();
  await loadOwnedProvider(db, userId, id);

  const job = await loadPollableJob(jobId, CLI_EXEC_JOB_NAMES.PROBE, {
    providerId: id,
    userId,
  });

  const state = await job.getState();
  if (state === 'completed') {
    return c.json({ status: 'done', result: job.returnvalue as CliProbeResult });
  }
  if (state === 'failed') {
    return c.json({ status: 'failed', error: job.failedReason || 'probe failed' });
  }
  return c.json({ status: 'pending', state });
});

cliProviderRoutes.post('/:id/sign-out', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();
  const provider = await db.query.cliProviders.findFirst({
    where: and(eq(schema.cliProviders.id, id), eq(schema.cliProviders.userId, userId)),
    columns: {
      id: true,
      authGeneration: true,
      userId: true,
      name: true,
      authMode: true,
      isolateAuth: true,
    },
  });
  if (!provider) throw new HttpError(404, 'CLI provider not found');
  const setIds = (
    await db
      .select({ id: schema.cliProviders.id })
      .from(schema.cliProviders)
      .where(cliAuthSetWhere(provider))
      .orderBy(schema.cliProviders.id)
  ).map((r) => r.id);

  const payload: CliSignOutJobPayload = {
    providerId: provider.id,
    userId,
    authGeneration: provider.authGeneration,
  };
  const queue = getCliExecQueue();
  const event: AuditEvent = {
    actorUserId: userId,
    action: 'cli_provider.sign_out',
    targetType: 'cli_provider',
    targetId: provider.id,
    metadata: { setSize: setIds.length, setIds: setIds.slice(0, 50) },
  };
  const auditId = randomUUID();
  await db.transaction((tx) => insertAuditEvent(tx, event, { id: auditId }));
  // Commit the launch audit before the bounded Redis wait, without holding a connection.
  let job: Awaited<ReturnType<typeof queue.add>>;
  try {
    job = await boundedAdd(() =>
      queue.add(CLI_EXEC_JOB_NAMES.SIGN_OUT, payload, CLI_POLLABLE_JOB_OPTS),
    );
    if (!job.id) throw new HttpError(500, 'sign-out was not queued', 'sign_out_enqueue_failed');
  } catch (err) {
    if (err instanceof QueueAddTimeoutError) {
      // The launch may still land. Its committed audit must remain available.
      logAuditEvent(event);
      throw new QueueOutcomeUnknownError();
    }
    try {
      await db.delete(schema.auditEvents).where(eq(schema.auditEvents.id, auditId));
    } catch (cleanupError) {
      logger.error(
        { err: cleanupError, auditId },
        'failed to remove the failed sign-out launch audit',
      );
    }
    throw err;
  }
  logAuditEvent(event);

  return c.json({ jobId: job.id }, 202);
});

/** Poll target for a sign-out queued by POST /:id/sign-out. Queued on the same shared
 *  cli-exec queue as the agent invocations, so the same minutes-long wait applies. */
cliProviderRoutes.get('/:id/sign-out/:jobId', async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const jobId = c.req.param('jobId');
  const db = getDb();
  await loadOwnedProvider(db, userId, id);

  const job = await loadPollableJob(jobId, CLI_EXEC_JOB_NAMES.SIGN_OUT, {
    providerId: id,
    userId,
  });

  const expiredBeforeRead = Date.now() >= job.timestamp + CLI_SIGN_OUT_AUTH_WAIT_MS;
  const state = await job.getState();
  if (state === 'completed') {
    return c.json({ status: 'done', result: job.returnvalue as CliSignOutJobResult });
  }
  if (state === 'failed') {
    return c.json({ status: 'failed', error: job.failedReason || 'sign-out failed' });
  }
  // A delayed retry can wait behind agent work past its deadline. The worker checks
  // this same enqueue timestamp before removing anything, so a pending job can be
  // reported as expired without waiting for a worker slot. Active work may have begun, and a
  // redelivered job that already started removing resumes past the deadline.
  const data = job.data as CliSignOutJobPayload;
  if (state !== 'active' && expiredBeforeRead && data.signOutStarted !== true)
    return c.json({ status: 'failed', error: CLI_SIGN_OUT_EXPIRED_MESSAGE });
  const waitReason = state === 'delayed' ? data.signOutWaitReason : undefined;
  return c.json({
    status: 'pending',
    state,
    ...(waitReason === 'auth_busy' || waitReason === 'settings_changed' ? { waitReason } : {}),
  });
});

cliProviderRoutes.post('/:id/clone', requireNewWorkAllowed, async (c) => {
  const userId = c.get('userId');
  const id = c.req.param('id');
  const db = getDb();
  const source = await db.query.cliProviders.findFirst({
    where: and(eq(schema.cliProviders.id, id), eq(schema.cliProviders.userId, userId)),
  });
  if (!source) throw new HttpError(404, 'CLI provider not found');
  await assertMuseCodeAvailable(source.name, userId);
  if (source.cliVersion) assertCliVersionToken(source.cliVersion);
  assertOllamaHasModel(source.name, source.model);
  await assertOllamaSaveAllowed(c.get('userRole'), source);
  // A clone copies the stored key with these settings, so it is refused as create is.
  if (hasMuseCodeDestinationOverride(source)) {
    throw new HttpError(
      400,
      'Muse Code network policy or endpoint/config overrides are not verified',
      'muse_code_destination_override',
    );
  }

  const newLabel = await nextAvailableCloneLabel(db, userId, source.label);

  // A source saved before the split still holds secret-looking keys in envVars; the clone does not.
  const split = splitSecretLikeEnv(source.envVars ?? {}, source.name);
  const provisioningModel = shouldProvisionOllamaModel(source);
  let cloneEvent: AuditEvent;
  let setEvents: AuditEvent[] = [];
  // A clone of a subscription row never copies the login token: it takes the login of its set.
  const takesSetLogin = source.name === 'claude-code' && source.authMode === 'subscription';
  const joinsSet = takesSetLogin && !source.isolateAuth;
  // Usage grants only belong to subscription sets. Never copy a legacy grant from an API-key
  // source, especially into a new isolated scope where it could retire the original grant.
  const fromSet = (name: string) =>
    isUsageGrantSecret(source.name, name) || (takesSetLogin && isSetLoginSecret(source.name, name));
  const locksSource = joinsSet || (source.name === 'claude-code' && source.authMode === 'api_key');
  let usageSeeded = false;
  const created = await withCliAuthLocks(
    db,
    locksSource ? [source] : [],
    (assertHeld) =>
      db.transaction(async (tx) => {
        await admitNewWork(tx);
        const inserted = await tx
          .insert(schema.cliProviders)
          .values({
            userId: source.userId,
            name: source.name,
            label: newLabel,
            executablePath: source.executablePath,
            wrapperPath: source.wrapperPath,
            wrapperContent: source.wrapperContent,
            envVars: source.envVars ? split.envVars : null,
            cliArgs: source.cliArgs,
            supportsSubagents: source.supportsSubagents,
            networkPolicy: source.networkPolicy,
            egressDomains: source.egressDomains,
            authMode: source.authMode,
            cliVersion: source.cliVersion,
            effortLevel: source.effortLevel,
            autoCompactWindow: source.autoCompactWindow,
            autoCompactPercent: source.autoCompactPercent,
            model: source.model,
            modelfile: source.modelfile,
            sandboxDockerfileExtra: source.sandboxDockerfileExtra,
            enabled: source.enabled,
            isolateAuth: source.isolateAuth,
            disableThinking: source.disableThinking,
            rulesContent: source.rulesContent,
            sandboxImageBuildStatus: 'building',
            sandboxImageEnqueueId: randomUUID(),
            ...(provisioningModel
              ? { modelProvisionStatus: 'provisioning', modelProvisionEnqueueId: randomUUID() }
              : {}),
          })
          .returning();
        const row = inserted[0]!;
        // First lock on an existing provider row; the clone is invisible until commit.
        // Order: advisory auth lock, this set lock, then secret writes.
        await assertHeld();
        const members = locksSource ? await lockLoginSet(tx, joinsSet ? row : source) : [];
        if (locksSource && !members.some((m) => m.id === source.id))
          throw new HttpError(
            409,
            'CLI authentication settings changed. Reload and try again.',
            'cli_auth_busy',
          );

        const sourceSecrets = (
          await tx.query.cliProviderSecrets.findMany({
            where: eq(schema.cliProviderSecrets.providerId, source.id),
          })
        ).filter((s) => !fromSet(s.secretName) && !isEmptyEnvelope(s.encryptedValue));
        const legacySecrets = Object.entries(split.secrets).filter(
          ([name, value]) => !fromSet(name) && value.trim().length > 0,
        );
        if (sourceSecrets.length > 0) {
          await tx.insert(schema.cliProviderSecrets).values(
            sourceSecrets.map((s) => ({
              providerId: row.id,
              secretName: s.secretName,
              encryptedValue: s.encryptedValue,
              encryptedDek: s.encryptedDek,
              fingerprint: s.fingerprint,
            })),
          );
        }
        const copied = new Set(sourceSecrets.map((s) => s.secretName));
        for (const [name, value] of legacySecrets) {
          if (!copied.has(name)) {
            await upsertProviderSecret(tx, {
              providerId: row.id,
              name,
              value,
              masterKek: await secretsService.getMasterKek(),
              onExisting: 'overwrite',
            });
          }
        }
        cloneEvent = {
          actorUserId: userId,
          action: 'cli_provider.clone',
          targetType: 'cli_provider',
          targetId: row.id,
          metadata: {
            sourceProviderId: source.id,
            ...secretAuditMetadata([
              ...sourceSecrets.map((s) => s.secretName),
              ...legacySecrets.map(([name]) => name),
            ]),
          },
        };
        await insertAuditEvent(tx, cloneEvent);
        if (joinsSet) {
          const seeded = await seedJoinerFromSet(tx, {
            userId,
            joinerId: row.id,
            joinerEnv: split.envVars,
            members,
            assertHeld,
          });
          const grant = await seedUsageGrantJoiner(tx, {
            userId,
            joinerId: row.id,
            members,
            assertHeld,
          });
          setEvents = [...seeded.events, ...grant];
          usageSeeded = grant.length > 0;
          if (seeded.row) return seeded.row;
        }
        await assertHeld();
        return row;
      }),
    { waitMs: CLI_AUTH_JOIN_WAIT_MS },
  );

  logAuditEvent(cloneEvent!);
  for (const e of setEvents) logAuditEvent(e);
  if (usageSeeded) await requestUsagePollTick();
  await enqueueProviderSetup(created.id, userId, {
    image: created.sandboxImageEnqueueId!,
    model: provisioningModel ? created.modelProvisionEnqueueId! : undefined,
  });
  return c.json(
    {
      provider: {
        ...withRulesState(created),
        sandboxImageBuildStatus: 'building' as const,
        ...(provisioningModel
          ? { modelProvisionStatus: 'provisioning' as const, modelProvisionError: null }
          : {}),
      },
    },
    201,
  );
});

cliProviderRoutes.get('/:providerId/secrets', async (c) => {
  const userId = c.get('userId');
  const providerId = c.req.param('providerId');
  const db = getDb();
  const provider = await loadOwnedProvider(db, userId, providerId);

  const rows = await db.query.cliProviderSecrets.findMany({
    where: eq(schema.cliProviderSecrets.providerId, providerId),
    orderBy: [desc(schema.cliProviderSecrets.createdAt)],
    columns: {
      id: true,
      secretName: true,
      fingerprint: true,
      encryptedValue: true,
      createdAt: true,
      updatedAt: true,
    },
  });
  const secrets = rows
    .filter((row) => !isEmptyEnvelope(row.encryptedValue))
    .map(({ encryptedValue: _value, ...metadata }) => metadata);
  const excluded =
    !secrets.some((s) => isSetLoginSecret(provider.name, s.secretName)) &&
    (await loginTokenExcluded(db, provider));
  return c.json({ secrets, ...(excluded ? { loginTokenExcluded: true } : {}) });
});

cliProviderRoutes.post('/:providerId/secrets', async (c) => {
  const userId = c.get('userId');
  const providerId = c.req.param('providerId');
  const body = setCliProviderSecretRequestSchema.parse(await c.req.json());
  const db = getDb();
  const provider = await loadOwnedProvider(db, userId, providerId);
  assertNoEndpointSecrets([body.secretName], provider.name);
  const usageGrant = isUsageGrantSecret(provider.name, body.secretName);
  if (usageGrant && provider.authMode !== 'subscription') {
    throw new HttpError(
      400,
      'Usage tracking auth requires subscription authentication',
      'usage_auth_subscription_required',
    );
  }
  if (usageGrant && !isUsageGrantValue(body.value)) {
    throw new HttpError(
      400,
      'The usage connection must be a JSON object with accessToken, refreshToken, expiresAt and scopes.',
    );
  }

  const existing = await db.query.cliProviderSecrets.findFirst({
    where: and(
      eq(schema.cliProviderSecrets.providerId, providerId),
      eq(schema.cliProviderSecrets.secretName, body.secretName),
    ),
    columns: { id: true },
  });
  const event: AuditEvent = {
    actorUserId: userId,
    action: 'cli_provider.secret.set',
    targetType: 'cli_provider',
    targetId: providerId,
    metadata: { source: 'manual', secretName: body.secretName },
  };
  const masterKek = await secretsService.getMasterKek();
  const setWide = isSetLoginSecret(provider.name, body.secretName);
  let setEvents: AuditEvent[] = [];
  const secret = await withCliAuthWrite(db, provider, [body.secretName], (assertHeld) =>
    db.transaction(async (tx) => {
      if (usageGrant) {
        await assertHeld();
        // Order: advisory auth lock, this set lock first, then secret writes.
        const written = await writeUsageGrantToSet(tx, {
          userId,
          viaId: providerId,
          members: await lockLoginSet(tx, provider),
          source: 'manual',
          value: body.value,
          masterKek,
          assertHeld,
        });
        setEvents = written.events;
        return written.secret;
      }
      // First lock on any provider row.
      const members = setWide ? await lockLoginSet(tx, provider) : [];
      // A save that committed since this request read the row may have moved it: the value was
      // entered for where the row sent then.
      const locked = await lockProviderRow(tx, providerId);
      const { envVars } = locked;
      if (hasMuseCodeDestinationOverride({ name: provider.name, ...locked }))
        throw new HttpError(
          400,
          'Muse Code network policy or endpoint/config overrides are not verified',
          'muse_code_destination_override',
        );
      if (
        sendsSecretElsewhere(
          providerKeyDestinations(provider.name, provider.envVars),
          providerKeyDestinations(provider.name, envVars),
        )
      ) {
        throw new HttpError(
          409,
          'The provider now connects somewhere else. Reload, then enter the key again.',
          'cli_provider_secret_origin',
        );
      }
      await insertAuditEvent(tx, event);
      await assertHeld();
      const secret = await upsertProviderSecret(tx, {
        providerId,
        name: body.secretName,
        value: body.value,
        masterKek,
        onExisting: 'overwrite',
      });
      if (setWide) {
        setEvents = await writeLoginTokenToSet(tx, {
          userId,
          viaId: providerId,
          members,
          source: 'manual',
          value: body.value,
          masterKek,
          assertHeld,
        });
      } else if (isSignOutSecret(body.secretName, provider.name)) {
        await tx
          .update(schema.cliProviders)
          .set({ authGeneration: randomUUID() })
          .where(eq(schema.cliProviders.id, providerId));
      }
      await assertHeld();
      return secret;
    }),
  );
  if (!usageGrant) logAuditEvent(event);
  for (const e of setEvents) logAuditEvent(e);
  return existing ? c.json({ secret }) : c.json({ secret }, 201);
});

// ---- Claude usage-tracking OAuth (PKCE) ----
// Mints a user:profile-scoped token for GET /api/oauth/usage, stored as the
// CLAUDE_USAGE_OAUTH secret. Separate from CLAUDE_CODE_OAUTH_TOKEN (the setup-token
// used to RUN claude, which is user:inference-only and 403s on the usage endpoint).
// Pure server-side OAuth: the user authorizes in their own browser and pastes back the
// code#state the callback page shows — no container, no claude binary, no TUI driving.
const USAGE_AUTH_STATE_TTL_S = 600; // 10 min for the browser round-trip
const usageAuthCompleteSchema = z.object({ code: z.string().min(1) });

function usageAuthStateKey(userId: string, providerId: string): string {
  return `usage-auth:claude:${userId}:${providerId}`;
}

// Compare and delete in one script: two completes cannot both take it; a wrong state keeps it.
const TAKE_USAGE_AUTH_STASH_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then return false end
if cjson.decode(raw).state ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
return raw`;

cliProviderRoutes.post('/:providerId/usage-auth/start', async (c) => {
  const userId = c.get('userId');
  const providerId = c.req.param('providerId');
  const db = getDb();
  const provider = await db.query.cliProviders.findFirst({
    where: and(eq(schema.cliProviders.id, providerId), eq(schema.cliProviders.userId, userId)),
    columns: { id: true, name: true, authMode: true },
  });
  if (!provider) throw new HttpError(404, 'CLI provider not found');
  if (provider.name !== 'claude-code' || provider.authMode !== 'subscription') {
    throw new HttpError(
      400,
      'Usage tracking auth is only available for Claude Code subscription providers',
      'usage_auth_subscription_required',
    );
  }
  const usageScopeOnly = await configService.getBoolean(
    CONFIG_KEYS.CLAUDE_USAGE_PROFILE_SCOPE_ONLY,
    false,
  );
  const { verifier, challenge, state } = createClaudePkceChallenge();
  await getRedis().set(
    usageAuthStateKey(userId, providerId),
    JSON.stringify({ verifier, state }),
    'EX',
    USAGE_AUTH_STATE_TTL_S,
  );
  return c.json({ authorizeUrl: buildClaudeAuthorizeUrl(challenge, state, usageScopeOnly) });
});

cliProviderRoutes.post('/:providerId/usage-auth/complete', async (c) => {
  const userId = c.get('userId');
  const providerId = c.req.param('providerId');
  const body = usageAuthCompleteSchema.parse(await c.req.json());
  const db = getDb();
  const provider = await loadOwnedProvider(db, userId, providerId);
  if (provider.name !== 'claude-code' || provider.authMode !== 'subscription')
    throw new HttpError(
      400,
      'Usage tracking auth is only available for Claude Code subscription providers',
      'usage_auth_subscription_required',
    );

  const { code, state } = parseClaudeAuthCode(body.code);
  if (!state) {
    throw new HttpError(
      400,
      'The pasted code is missing its state part; copy the whole code, including the part after #.',
    );
  }
  let codeExchanged = false;
  const tokens = await withCliAuthWrite(
    db,
    provider,
    [CLAUDE_USAGE_OAUTH_SECRET],
    async (assertHeld) => {
      const taken = (await getRedis().eval(
        TAKE_USAGE_AUTH_STASH_SCRIPT,
        1,
        usageAuthStateKey(userId, providerId),
        state,
      )) as string | 0 | null;
      if (taken === null) {
        throw new HttpError(400, 'Authorization expired or not started; please restart.');
      }
      if (taken === 0) {
        throw new HttpError(
          400,
          'The pasted code belongs to a different authorization; paste the code from this one, or restart it.',
        );
      }
      const { verifier } = JSON.parse(taken) as { verifier: string };
      const masterKek = await secretsService.getMasterKek();
      let tokens;
      try {
        tokens = await exchangeClaudeAuthCode(code, verifier, state);
        codeExchanged = true;
      } catch (err) {
        throw new HttpError(400, err instanceof Error ? err.message : 'Token exchange failed');
      }
      if (!claudeTokensHaveUsageScope(tokens)) {
        throw new HttpError(
          400,
          'The granted token is missing the user:profile scope required for usage tracking.',
        );
      }
      let events: AuditEvent[] = [];
      await db.transaction(async (tx) => {
        await assertHeld();
        // Order: advisory auth lock, this set lock first, then secret writes.
        events = (
          await writeUsageGrantToSet(tx, {
            userId,
            viaId: providerId,
            members: await lockLoginSet(tx, provider),
            source: 'usage_oauth',
            value: JSON.stringify(tokens),
            masterKek,
            assertHeld,
          })
        ).events;
      });
      for (const e of events) logAuditEvent(e);
      return tokens;
    },
  ).catch((err: unknown) => {
    // Only a code already exchanged needs fresh authorization after a lock refusal.
    if (codeExchanged && err instanceof HttpError && err.code === 'cli_auth_busy') {
      throw new HttpError(
        409,
        'CLI authentication changed. Start a new usage connection and authorize again.',
        'cli_auth_busy',
      );
    }
    throw err;
  });
  // Kick an immediate usage poll so the header meter refreshes within seconds instead of
  // waiting for the ~5-min repeatable tick: the freshly rotated token clears the worker's
  // dead-token gate and this poll overwrites the needs_reconnect snapshot with a live one.
  await requestUsagePollTick();
  return c.json({ connected: true, scopes: tokens.scopes, expiresAt: tokens.expiresAt });
});

// Connection status for the UI. Presence of the secret = connected; we don't decrypt
// just to report it (a revoked token surfaces later as an error usage-snapshot).
cliProviderRoutes.get('/:providerId/usage-auth', async (c) => {
  const userId = c.get('userId');
  const providerId = c.req.param('providerId');
  const db = getDb();
  await loadOwnedProvider(db, userId, providerId);
  const row = await db.query.cliProviderSecrets.findFirst({
    where: and(
      eq(schema.cliProviderSecrets.providerId, providerId),
      eq(schema.cliProviderSecrets.secretName, CLAUDE_USAGE_OAUTH_SECRET),
    ),
    columns: { updatedAt: true },
  });
  return c.json({ connected: !!row, connectedAt: row?.updatedAt ?? null });
});

cliProviderRoutes.delete('/:providerId/usage-auth', async (c) => {
  const userId = c.get('userId');
  const providerId = c.req.param('providerId');
  const db = getDb();
  const provider = await loadOwnedProvider(db, userId, providerId);
  if (provider.name !== 'claude-code')
    throw new HttpError(400, 'Usage tracking auth is only available for Claude Code providers');
  const events = await withCliAuthWrite(db, provider, [CLAUDE_USAGE_OAUTH_SECRET], (assertHeld) =>
    db.transaction(async (tx) => {
      await assertHeld();
      // Order: advisory auth lock, this set lock first, then secret and snapshot deletes.
      return deleteUsageGrantFromSet(tx, {
        userId,
        viaId: providerId,
        members: await lockLoginSet(tx, provider),
        source: 'usage_oauth',
        assertHeld,
      });
    }),
  );
  for (const e of events) logAuditEvent(e);
  return c.json({ connected: false });
});

cliProviderRoutes.delete('/:providerId/secrets/:secretName', async (c) => {
  const userId = c.get('userId');
  const providerId = c.req.param('providerId');
  const secretName = c.req.param('secretName');
  const db = getDb();
  const provider = await loadOwnedProvider(db, userId, providerId);

  const event: AuditEvent = {
    actorUserId: userId,
    action: 'cli_provider.secret.delete',
    targetType: 'cli_provider',
    targetId: providerId,
    metadata: { source: 'manual', secretName },
  };
  const events = await withCliAuthWrite(db, provider, [secretName], (assertHeld) =>
    db.transaction(async (tx) => {
      await assertHeld();
      if (isUsageGrantSecret(provider.name, secretName)) {
        // Order: advisory auth lock, this set lock first, then secret and snapshot deletes.
        const gone = await deleteUsageGrantFromSet(tx, {
          userId,
          viaId: providerId,
          members: await lockLoginSet(tx, provider),
          source: 'manual',
          assertHeld,
        });
        if (gone.length === 0) throw new HttpError(404, 'Secret not found');
        return gone;
      }
      const out: AuditEvent[] = [];
      if (isSetLoginSecret(provider.name, secretName)) {
        const { deletedIds, setSize } = await deleteLoginTokenFromSet(tx, provider);
        if (deletedIds.length === 0) throw new HttpError(404, 'Secret not found');
        if (deletedIds.includes(providerId)) out.push(event);
        for (const targetId of deletedIds.filter((id) => id !== providerId)) {
          out.push({
            ...event,
            targetId,
            metadata: { source: 'manual', secretName, viaProviderId: providerId, setSize },
          });
        }
      } else {
        const { envVars } = await lockProviderRow(tx, providerId);
        if (isEndpointEnvName(secretName, provider.name)) {
          const locked = { id: providerId, name: provider.name, envVars };
          await assertEndpointDeleteMovesNoKey(tx, locked, secretName);
        }
        const result = await tx
          .delete(schema.cliProviderSecrets)
          .where(
            and(
              eq(schema.cliProviderSecrets.providerId, providerId),
              eq(schema.cliProviderSecrets.secretName, secretName),
            ),
          )
          .returning({ id: schema.cliProviderSecrets.id });
        if (result.length === 0) throw new HttpError(404, 'Secret not found');
        out.push(event);
      }
      for (const e of out) await insertAuditEvent(tx, e);
      await assertHeld();
      return out;
    }),
  );
  for (const e of events) logAuditEvent(e);
  return c.json({ ok: true });
});
