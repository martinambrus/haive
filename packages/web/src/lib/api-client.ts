export type { ImplementationChecksSettings, VerificationTrailerSettings } from '@haive/shared';
import { REDIS_UNAVAILABLE_CODE } from '@haive/shared/constants';
import type { LegacyStepRoleId as StepRoleId } from '@haive/shared/step-outputs';
import type {
  RepositoryErrorCode,
  TaskIntegrationChoice,
  TaskIntegrationPreview,
} from '@haive/shared';
import type { IntegrationConnection, IntegrationProvider } from './integrations';
import type { SidebarTree } from './sidebar-tree';
import type { TaskToneFilter } from './task-tone';
import type { FormSchema } from '@haive/shared';
import type {
  ComposableStepEntry,
  CompositionIssue,
  CustomTaskTypeCreate,
  DerivedChange,
  DerivedEvaluatedCandidate,
  DashboardSpec,
  ModuleDiff,
  ModuleIntentRow,
  PromptStepEntry,
  PromptStepIssue,
  PublicTaskType,
  TaskTypeAvailability,
  TaskTypeUpdate,
  TypeDraftTurn,
} from '@haive/shared/modularity';
import type { HostApi, HostApiError as ApiError } from '@haive/web-kit/host';

// A real runtime import, unlike the type-only ones above. `api-origin` has no imports of its own,
// so it introduces no cycle.
import { resolveApiTransport, type RuntimeApiConfig } from './api-origin';
// Runtime too, and for the same reason: `route-access` has no imports of its own.
import { decideSessionEnd } from './route-access';
import { recoverBrowserSession, withBrowserSessionLock } from './browser-session';

declare global {
  interface Window {
    /** Written by the root layout, per request, before this bundle runs. */
    __HAIVE_RUNTIME__?: RuntimeApiConfig;
  }
}

// Resolved ONCE at module load, which is why the layout injects its script into <head>: an inline
// classic script executes during parse, ahead of the deferred module scripts that evaluate this.
const API_TRANSPORT = resolveApiTransport({
  config: typeof window === 'undefined' ? undefined : window.__HAIVE_RUNTIME__,
  location: typeof window === 'undefined' ? undefined : window.location,
  buildTime: process.env.NEXT_PUBLIC_API_URL,
});

const API_BASE = API_TRANSPORT.base;
export const API_BASE_URL = API_BASE;
export const API_USES_WEB_PROXY = API_TRANSPORT.viaWebProxy;

export function apiWebSocketUrl(path: string): string {
  const base = new URL(API_BASE);
  const url = API_USES_WEB_PROXY ? new URL(`${API_BASE}${path}`) : new URL(path, base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

export type { ApiError };

/** USD is exact decimal text. Null limits disable their dimension. */
export interface TaskBudgetLimits {
  tokenLimit: number | null;
  costLimitUsd: string | null;
}
export type TaskBudgetBand = 0 | 50 | 75 | 90 | 100;
export interface TaskBudget extends TaskBudgetLimits {
  totalTokens: number | null;
  realCostUsd: string;
  notionalCostUsd: string;
  costUsd: string;
  tokenBand: TaskBudgetBand | null;
  costBand: TaskBudgetBand | null;
  exceeded: boolean;
  partial: boolean;
  usageMissing: number;
  unpriced: number;
  inFlightCount: number;
  outputUnknownCount: number;
  unknownProviderCount: number;
  parkedAt: string | null;
}

let refreshing: Promise<boolean> | null = null;
// Set once this page has confirmed its session is over, so no later 401 asks the api again.
let sessionEnded = false;

const SESSION_RELOAD_STAMP_KEY = 'haive:session-reload-at';

async function tryRefresh(): Promise<boolean> {
  const result = await recoverBrowserSession(API_BASE, true);
  if (result === 'rejected') endSession();
  return result === 'authenticated';
}

function readReloadStamp(): number | null {
  try {
    const raw = window.sessionStorage.getItem(SESSION_RELOAD_STAMP_KEY);
    return raw === null ? null : Number(raw);
  } catch {
    return null;
  }
}

/** Stop this page's refresh loop and reload through the layout's browser recovery shell.
 * It rechecks the shared jar before deciding whether to show login. */
function endSession(): void {
  if (typeof window === 'undefined') return;
  const action = decideSessionEnd({
    path: window.location.pathname,
    lastReloadAt: readReloadStamp(),
    now: Date.now(),
  });
  if (action === 'none') return;
  sessionEnded = true;
  if (action !== 'reload') return;
  try {
    window.sessionStorage.setItem(SESSION_RELOAD_STAMP_KEY, String(Date.now()));
  } catch {
    // Without the stamp a second reload could not be refused, so hold instead of risking a loop.
    return;
  }
  window.location.reload();
}

/**
 * Rotate the access cookie via /auth/refresh, deduped so concurrent callers share
 * ONE in-flight request. The server rotates (and revokes) the refresh token on
 * each call. The shared promise deduplicates this tab's retry and keepalive;
 * recoverBrowserSession also coordinates with recovery shells and other tabs.
 */
export function refreshSession(): Promise<boolean> {
  if (sessionEnded) return Promise.resolve(false);
  if (!refreshing) {
    refreshing = tryRefresh().finally(() => {
      refreshing = null;
    });
  }
  return refreshing;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const fetchWithCurrentCookies = () =>
    fetch(`${API_BASE}${path}`, {
      ...init,
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
    });
  // Cookie selection happens when fetch starts, inside the same lock as refresh/keepalive.
  // Release on response headers, then do any 401 refresh outside the lock to avoid reentry.
  const method = init?.method ?? 'GET';
  const writesSession =
    (method === 'POST' &&
      ['/auth/login', '/auth/register', '/auth/logout', '/auth/reset-password'].includes(path)) ||
    (method === 'PUT' && path === '/user-settings/password');
  const doFetch = () =>
    writesSession ? withBrowserSessionLock(fetchWithCurrentCookies) : fetchWithCurrentCookies();

  let res = await doFetch();

  // On 401, attempt one silent refresh then retry the original request
  if (res.status === 401 && !path.startsWith('/auth/')) {
    const ok = await refreshSession();
    if (ok) {
      res = await doFetch();
    }
  }

  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      code?: string;
      issues?: { path?: string; message?: string }[];
    };
    const isOutage =
      res.status === 503 &&
      (body.code === 'config_unavailable' || body.code === REDIS_UNAVAILABLE_CODE);
    const outcomeUnknown = res.status === 503 && body.code === 'queue_outcome_unknown';
    const baseMsg = outcomeUnknown
      ? (body.error ?? 'The action may still complete. It is safe to retry.')
      : isOutage
        ? 'Temporary service outage. Please try again in a moment.'
        : (body.error ?? `HTTP ${res.status}`);
    const messaged = (body.issues ?? []).filter((i) => typeof i.message === 'string');
    const issuesMsg =
      messaged.length > 0
        ? `: ${messaged.map((i) => `${i.path || '(root)'} — ${i.message}`).join('; ')}`
        : '';
    const error = new Error(baseMsg + issuesMsg) as ApiError;
    error.status = res.status;
    if (body.code) error.code = body.code;
    if (body.issues) error.issues = body.issues;
    error.body = body;
    throw error;
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export const api = {
  get: <T>(path: string, signal?: AbortSignal) => request<T>(path, { signal }),
  post: <T>(path: string, body?: unknown, signal?: AbortSignal) =>
    request<T>(path, {
      method: 'POST',
      signal,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  put: <T>(path: string, body?: unknown) =>
    request<T>(path, {
      method: 'PUT',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  patch: <T>(path: string, body?: unknown) =>
    request<T>(path, {
      method: 'PATCH',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
  /** `body` is optional and rarely wanted — a DELETE says everything by its
   *  URL. It exists for the plan delete, which carries a typed confirmation the
   *  server re-checks; that belongs in a body rather than a query string, where
   *  it would land in every access log along the way. */
  delete: <T>(path: string, body?: unknown) =>
    request<T>(path, {
      method: 'DELETE',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
} satisfies HostApi;

/** Post an increment of a step's user-active time. Uses `keepalive` so the
 *  final flush survives a tab close / navigation, and bypasses the `request`
 *  wrapper (no 401-refresh/throw): this is best-effort telemetry, so failures
 *  are swallowed rather than surfaced. */
export function postUserActive(taskId: string, stepRowId: string, deltaMs: number): void {
  if (deltaMs <= 0) return;
  void fetch(`${API_BASE}/tasks/${taskId}/steps/${stepRowId}/user-active`, {
    method: 'POST',
    credentials: 'include',
    keepalive: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deltaMs }),
  }).catch(() => {});
}

/** Additive plan attention uses the same best-effort, no-retry delivery. */
export function postPlanUserActive(repositoryId: string, deltaMs: number): void {
  if (deltaMs <= 0) return;
  void fetch(`${API_BASE}/repositories/${repositoryId}/plan/user-active`, {
    method: 'POST',
    credentials: 'include',
    keepalive: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deltaMs }),
  }).catch(() => {});
}

/** Best-effort: ask the API to release the Global KB embedding model from the GPU
 *  (Ollama keep_alive:0) when the user leaves the Global KB settings page. Uses
 *  `keepalive` so it survives a tab close / navigation, and swallows errors — the
 *  server gates the eviction (resident + unused) and the worker-boot reconciler is
 *  the durable backstop, so a missed call is harmless. Mirrors `postUserActive`. */
export function releaseGlobalKbEmbedModel(): void {
  void fetch(`${API_BASE}/global-kb/release-embed-model`, {
    method: 'POST',
    credentials: 'include',
    keepalive: true,
    headers: { 'Content-Type': 'application/json' },
  }).catch(() => {});
}

/** A user-uploaded reference file attached to a task. Mirrors the shared
 *  TaskAttachment shape locally to keep the @haive/shared barrel out of the
 *  browser bundle. */
export interface CliProviderRestriction {
  code: 'no_provider' | 'multiple_providers' | 'unverified_provider' | 'disabled_provider';
  message: string;
}

export interface TaskAttachment {
  id: string;
  taskId: string;
  filename: string;
  sizeBytes: number;
  contentType: string | null;
  description: string | null;
  createdAt: string;
  /** When the worker expanded this archive. Optional: an api that predates it omits it. */
  expandedAt?: string | null;
  /** Why that expansion produced less than the archive holds. Display copy: read it only through
   *  `archiveExpansionBanner`, which gates it on `expandedAt`. */
  expansionNote?: string | null;
  /** The archive this file came out of; null for anything uploaded directly. Optional like the two
   *  above. */
  expandedFromId?: string | null;
}

/** The name an upload travels under: the path INSIDE the picked folder when the
 *  file came from a folder picker, its own name otherwise. The server keeps that
 *  structure, so `docs/api/spec.md` stays where the user put it. */
export function attachmentUploadName(file: File): string {
  return file.webkitRelativePath || file.name;
}

/** Upload one file as a task attachment. Posts the raw file body (streamed
 *  server-side, cap-enforced) with metadata in the query string, bypassing the
 *  JSON `request` wrapper. */
export async function uploadTaskAttachment(
  taskId: string,
  file: File,
  description?: string,
): Promise<TaskAttachment> {
  const params = new URLSearchParams({ filename: attachmentUploadName(file) });
  if (description) params.set('description', description);
  const res = await fetch(`${API_BASE}/tasks/${taskId}/attachments?${params.toString()}`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
  });
  if (!res.ok) {
    const b = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(
      b.error ?? `Failed to upload ${attachmentUploadName(file)} (HTTP ${res.status})`,
    );
  }
  const data = (await res.json()) as { attachment: TaskAttachment };
  return data.attachment;
}

export async function listTaskAttachments(taskId: string): Promise<TaskAttachment[]> {
  const data = await api.get<{ attachments: TaskAttachment[] }>(`/tasks/${taskId}/attachments`);
  return data.attachments;
}

export async function deleteTaskAttachment(taskId: string, attachmentId: string): Promise<void> {
  await api.delete(`/tasks/${taskId}/attachments/${attachmentId}`);
}

/** Remove every attachment under an uploaded folder, and the folder itself. */
export async function deleteTaskAttachmentFolder(taskId: string, prefix: string): Promise<void> {
  await api.delete(`/tasks/${taskId}/attachments?prefix=${encodeURIComponent(prefix)}`);
}

/** One completed task's AI-estimate-vs-actual-effort accuracy (estimation dashboard). */
export interface EstimationAccuracyRow {
  taskId: string;
  title: string;
  completedAt: string | null;
  /** RAW AI estimate (decimal hours). */
  aiEstimatedHours: number;
  /** Human-confirmed estimate (decimal hours), for reference. */
  confirmedHours: number | null;
  /** MEASURED actual effort (work + user-active, decimal hours). */
  actualHours: number;
  /** Signed % error of the AI estimate vs actual ((actual-ai)/actual*100); positive means
   *  the AI under-estimated (task took longer than predicted). */
  signedErrorPct: number;
  absErrorPct: number;
}

export interface EstimationAccuracySummary {
  taskCount: number;
  /** Median absolute percentage error of the AI estimate vs actual effort. null when there are
   *  no usable pairs. */
  medianAbsErrorPct: number | null;
  /** Median actual/ai ratio: > 1 => the estimator ran under across the repo. */
  medianBiasFactor: number | null;
  underestimateCount: number;
  overestimateCount: number;
}

export async function getEstimationAccuracy(
  repositoryId: string,
): Promise<{ rows: EstimationAccuracyRow[]; summary: EstimationAccuracySummary }> {
  return api.get<{ rows: EstimationAccuracyRow[]; summary: EstimationAccuracySummary }>(
    `/tasks/estimation-accuracy?repositoryId=${encodeURIComponent(repositoryId)}`,
  );
}

export interface User {
  id: string;
  email: string | null;
  emailReadable?: boolean;
  role: 'admin' | 'user';
  status: 'active' | 'deactivated';
  createdAt: string;
}

export interface Repository {
  id: string;
  name: string;
  source: string;
  writable: boolean;
  localPath: string | null;
  remoteUrl: string | null;
  credentialsSecretId: string | null;
  branch: string | null;
  status: 'cloning' | 'ready' | 'error';
  statusMessage: string | null;
  errorCode?: RepositoryErrorCode | null;
  checkoutSessionReason?: string | null;
  /** List-only retry capability. Absent means unknown; the API still checks admission. */
  canRetry?: boolean;
  /** List-only: recorded reason an errored repository cannot be retried. Absent means unknown. */
  retryUnavailableReason?: string | null;
  detectedFramework: string | null;
  detectedLanguages: Record<string, number> | null;
  /** Top-level dir/file names only (server-derived). The full fileTree is no
   *  longer shipped in the list payload. Absent on the single-repo detail
   *  endpoint, which has no consumer that renders it. */
  topLevelPaths?: string[];
  /** Onboarding/RAG scope deny list (repositories.scope_exclude_globs). NULL when
   *  onboarding has not produced a scope yet — the repos-page exclusions editor
   *  stays hidden until then. */
  scopeExcludeGlobs: string[] | null;
  /** True once an onboarding RUN has finished for this repo and its markers are on disk
   *  (.claude/agents, skills, workflow-config.json, .haive-data/knowledge_base). The markers
   *  alone are NOT enough — they are written at step 07 of 27, so a cancelled run and a live
   *  one leave the same files. Sent by the list endpoint only (undefined on the single-repo
   *  detail payload); false for non-ready repos. */
  onboarded?: boolean;
  /** The onboarding task running on this repo right now, or null. `onboarded` is false while
   *  this is set, and it is a different thing from never having been onboarded: the card
   *  links to the run instead of offering to start a second one. */
  onboardingTaskId?: string | null;
  /** The repo holds nothing an onboarding run could learn from — a project
   *  created empty, scaffolded but with no source yet. Distinct from
   *  `onboarded`: there is no knowledge base, and there is nothing to build one
   *  from either, so offering to onboard would offer an action that cannot
   *  accomplish anything. Flips back on its own once the repo has code. */
  nothingToOnboard?: boolean;
  sizeBytes: number | null;
  openTaskCount: number;
  activeTaskCount: number;
  createdAt: string;
}

/** A reusable, per-repository snapshot of an env-replicate step's form inputs
 *  (`stepId` = `01-declare-deps` deps or `02-generate-dockerfile` Dockerfile).
 *  `values` is the raw FormValues object the step's form produced; it re-seeds
 *  that step's form when applied. */
export interface EnvDepPreset {
  id: string;
  /** Null for a global preset (reusable across all the user's repos). */
  repositoryId: string | null;
  stepId: string;
  name: string;
  values: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface FilesystemEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  hasGit: boolean;
  hidden: boolean;
}

export interface FilesystemListing {
  path: string;
  parent: string | null;
  root: string;
  entries: FilesystemEntry[];
}

export type CliProviderName =
  | 'claude-code'
  | 'codex'
  | 'gemini'
  | 'amp'
  | 'zai'
  | 'antigravity'
  | 'ollama'
  | 'muse'
  | 'grok'
  | 'openrouter'
  | 'muse-code';

export type CliAuthMode = 'subscription' | 'api_key';
export type CliSandboxBuildStatus = 'idle' | 'building' | 'ready' | 'failed';
export type CliModelProvisionStatus = 'idle' | 'provisioning' | 'ready' | 'failed';

export type CliNetworkMode = 'none' | 'full' | 'allowlist';

export interface CliNetworkPolicy {
  mode: CliNetworkMode;
  domains: string[];
  ips: string[];
}

export const DEFAULT_CLI_NETWORK_POLICY: CliNetworkPolicy = {
  mode: 'full',
  domains: [],
  ips: [],
};

/** Display-only mirror of each adapter's BaseCliAdapter.defaultEgressDomains
 *  (the worker is authoritative and re-merges these server-side regardless).
 *  Shown in the provider form so users see which model/auth hosts are
 *  auto-allowed under network policy `none`/`allowlist`. Keep in sync with the
 *  worker cli-adapters when default domains change. */
export const CLI_DEFAULT_EGRESS_DOMAINS: Record<CliProviderName, string[]> = {
  'claude-code': ['api.anthropic.com'],
  codex: ['api.openai.com', 'chatgpt.com'],
  gemini: ['generativelanguage.googleapis.com', 'oauth2.googleapis.com'],
  amp: ['ampcode.com', '*.ampcode.com'],
  zai: ['api.z.ai'],
  antigravity: [
    'oauth2.googleapis.com',
    'www.googleapis.com',
    'cloudcode-pa.googleapis.com',
    'daily-cloudcode-pa.googleapis.com',
    '*.googleusercontent.com',
  ],
  ollama: ['ollama.com', '*.ollama.com'],
  muse: ['api.meta.ai'],
  'muse-code': [],
  grok: ['api.x.ai', 'accounts.x.ai', 'auth.x.ai', 'grok.com'],
  openrouter: ['openrouter.ai'],
};

/** One entry of the cached OpenRouter model catalog, as served by
 *  GET /cli-providers/openrouter/models. Local mirror of the shared
 *  `OpenRouterModelEntry` — web keeps its own copies of API response types rather
 *  than importing the @haive/shared barrel (which drags ioredis/dns into the
 *  bundle). Keep the two in sync. */
export interface OpenRouterModelEntry {
  id: string;
  name: string;
  contextLength: number | null;
  promptPrice: number | null;
  completionPrice: number | null;
  /** Drives whether the effort selector is worth offering. Display-only: OpenRouter
   *  validates the effort parameter globally, so a model without reasoning still
   *  accepts every level and normalizes it away. */
  supportsReasoning: boolean;
  /** Load-bearing: Claude Code cannot run a step without native tool use, so a
   *  model without this cannot be selected. */
  supportsTools: boolean;
  supportsImages: boolean;
}

export interface EffortScaleMetadata {
  values: readonly string[];
  max: string;
}

export interface CliProviderMetadata {
  name: CliProviderName;
  displayName: string;
  description: string;
  defaultExecutable: string;
  defaultCliArgs?: string[];
  supportsSubagents: boolean;
  supportsCliAuth: boolean;
  supportsMcp: boolean;
  supportsPlugins: boolean;
  supportsLsp: boolean;
  defaultAuthMode: CliAuthMode;
  apiKeyEnvName: string | null;
  defaultModel: string | null;
  /** Whether the adapter actually reads `model` and passes it to the CLI. When
   *  false the form must not offer the field — the value could never take effect. */
  supportsModelSelection: boolean;
  authConfigPaths: string[];
  docsUrl?: string;
  effortScale: EffortScaleMetadata | null;
  autoCompactWindow: import('@haive/shared/auto-compact').AutoCompactLever | null;
}

export interface CliPackageVersionsEntry {
  name: CliProviderName;
  versions: string[];
  latestVersion: string | null;
  fetchedAt: string | null;
  fetchError: string | null;
}

export interface CliProviderCatalogEntry extends CliProviderMetadata {
  createAvailable: boolean;
  versionPinnable: boolean;
  installSupported: boolean;
  artifactVersion: string | null;
  versionCache: CliPackageVersionsEntry | null;
}

export interface CliModelLimits {
  /** The `model` string these limits were learned for. */
  model: string;
  /** Present and false when the model rejects image input. */
  vision?: false;
  /** Output-token ceiling the worker settled on for this model. */
  maxOutputTokens?: number;
  /** The ceiling ladder is spent (or the provider rejected a raise). */
  maxOutputTokensExhausted?: true;
  learnedAt: string;
}

/** The server computes the default with the same Date-based rule as dispatch. */
export interface CliProvidersResponse {
  providers: CliProvider[];
  defaultProviderId: string | null;
}

export interface CliProvider {
  id: string;
  userId: string;
  name: CliProviderName;
  label: string;
  executablePath: string | null;
  wrapperPath: string | null;
  wrapperContent: string | null;
  envVars: Record<string, string> | null;
  cliArgs: string[] | null;
  rulesContent: string;
  /** True when the stored rules are empty or a copy of a shipped default, so the provider follows
   *  the live default. Absent on a response that does not compute it. */
  rulesInherited?: boolean;
  supportsSubagents: boolean;
  networkPolicy: CliNetworkPolicy;
  egressDomains: string[];
  authMode: CliAuthMode;
  cliVersion: string | null;
  effortLevel: string | null;
  autoCompactWindow: number | null;
  autoCompactPercent: number | null;
  /** The adapter's effort scale (reasoning levels), or null for CLIs with no effort
   *  knob. Attached by GET /cli-providers so the task UI can build the per-step
   *  effort dropdown and hide it for knob-less CLIs. */
  effortScale: EffortScaleMetadata | null;
  model: string | null;
  modelfile: string | null;
  modelProvisionStatus: CliModelProvisionStatus;
  modelProvisionError: string | null;
  /** Limitations the worker LEARNED from a failed invocation (the model rejects images,
   *  the output-token ceiling it needs). Applied automatically on the next dispatch.
   *  Keyed by the model string it was learned for, so it stops applying by itself when
   *  `model` changes. Null when nothing has been learned. */
  modelLimits: CliModelLimits | null;
  sandboxDockerfileExtra: string | null;
  sandboxImageTag: string | null;
  sandboxImageBuildStatus: CliSandboxBuildStatus;
  sandboxImageBuildError: string | null;
  sandboxImageBuiltAt: string | null;
  enabled: boolean;
  isolateAuth: boolean;
  disableThinking: boolean;
  authStatus: CliAuthStatus;
  authMessage: string | null;
  authLastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UsageWindow {
  usedPct: number;
  resetsAt: string | null;
}

/** A provider's latest subscription usage-window snapshot (worker-polled). `usedPct` is
 *  0-100 CONSUMED; the header chip shows remaining = 100 - usedPct (matching each
 *  vendor's own "% left" view). Absent window fields = that provider has no such window. */
export interface UsageWindowSnapshot {
  providerId: string;
  providerName: string;
  fiveHour?: UsageWindow;
  sevenDay?: UsageWindow;
  daily?: UsageWindow;
  fetchedAt: string;
  stale: boolean;
  /** 'needs_reconnect' = the usage token was rejected and only a re-auth fixes it;
   *  the header chip prompts a reconnect instead of hiding. 'pending' = that re-auth
   *  already happened and the poller has not caught up, so the chip says it is waiting
   *  instead of asking for a reconnect the user just performed. */
  status: 'ok' | 'error' | 'needs_reconnect' | 'pending';
}

export interface CliProviderSecret {
  id: string;
  secretName: string;
  fingerprint: string | null;
  createdAt: string;
  updatedAt: string;
}

export type CliProbeTargetMode = 'cli' | 'api' | 'both';

export type CliAuthStatus =
  | 'unknown'
  | 'ok'
  | 'auth_expired'
  | 'auth_denied'
  | 'rate_limited'
  | 'network_error'
  | 'timeout'
  | 'unknown_error';

export interface CliProbePathResult {
  ok: boolean;
  detail?: string;
  error?: string;
  durationMs?: number;
  authStatus?: CliAuthStatus;
  authMessage?: string;
  // Non-blocking advisory surfaced even when authStatus is `ok` (e.g. amp with
  // $0 balance — authenticated, but cannot run the non-interactive `amp -x`) or
  // when the probe could not verify an endpoint.
  warning?: string;
}

export interface CliProbeResult {
  ok: boolean;
  providerId: string;
  targetMode: CliProbeTargetMode;
  cli?: CliProbePathResult;
  api?: CliProbePathResult;
}

export type ContainerStatus = 'creating' | 'running' | 'stopped' | 'destroyed' | 'error';

export interface Container {
  id: string;
  taskId: string;
  runtime: 'clawker' | 'dockerode';
  dockerContainerId: string | null;
  name: string | null;
  status: ContainerStatus;
  attachedWsCount: number;
  createdAt: string;
  destroyedAt: string | null;
}

/** Task types the browser can encounter. A superset of the ones the create-task
 *  form offers: kb_author, advisory, type_draft and the plan types are spawned by
 *  their own endpoints (they need context the generic form has no field for) but
 *  still appear in the task list and detail views. */
export type WorkflowType =
  | 'onboarding'
  | 'workflow'
  | 'onboarding_upgrade'
  | 'run_app'
  | 'kb_author'
  | 'plan_build'
  | 'plan_chat'
  | 'advisory'
  | 'plan_sequence'
  | 'plan_merge'
  | 'type_draft'
  | (string & {});

/** Execution path chosen at the 00-triage step (workflow tasks). Mirrors
 *  ExecutionPath in @haive/shared; redefined here so the browser bundle never
 *  imports the server-only package barrel. */
export type ExecutionPath = 'quick_bugfix' | 'plan_tasklist' | 'full_workflow';

export interface OnboardingStatus {
  onboarded: boolean;
  /** See Repository.nothingToOnboard. */
  nothingToOnboard: boolean;
  present: string[];
  missing: string[];
  /** See Repository.onboardingTaskId. */
  onboardingTaskId: string | null;
  /** Every marker is on disk but no run ever finished here — the case
   *  POST /repos/:id/mark-onboarded exists for (a run that failed at a late step with all
   *  the work already done). */
  canMarkOnboarded: boolean;
}

export interface RepoFile {
  path: string;
  size: number;
  binary: boolean;
  /** True when the file was longer than the read cap; `content` holds the head. */
  truncated: boolean;
  content: string | null;
}

export function getRepoFile(repositoryId: string, path: string): Promise<RepoFile> {
  return api.get<RepoFile>(
    `/repos/${encodeURIComponent(repositoryId)}/file?path=${encodeURIComponent(path)}`,
  );
}

export function getRepoOnboardingStatus(repositoryId: string): Promise<OnboardingStatus> {
  return api.get<OnboardingStatus>(`/repos/${encodeURIComponent(repositoryId)}/onboarding-status`);
}

export type TaskStatus =
  | 'created'
  | 'queued'
  | 'running'
  | 'waiting_user'
  | 'waiting_pr'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type StepStatus =
  'pending' | 'running' | 'waiting_form' | 'waiting_cli' | 'done' | 'failed' | 'skipped';

/** What a running-but-parked task is waiting on: 'runtime' = the runtime admission gate (no
 *  free DDEV/app runner slot), 'agent' = its CLI job is enqueued but no parallel-agent slot
 *  has picked it up, 'module' = a module step waiting for its module's schema setup (no slot
 *  involved), 'integration' = unresolved required accounts or providers, and 'provider' = a
 *  fresh step held on its disabled explicit CLI. Local mirror of @haive/shared's SlotWait — the
 *  web package intentionally keeps
 *  its own copies of API types. */
export type SlotWaitKind = 'runtime' | 'agent' | 'module' | 'integration' | 'provider' | 'claim';

export interface SlotWait {
  kind: SlotWaitKind;
  /** ISO time the wait began. */
  since: string | null;
  stepId: string;
  /** The worker's own queue copy (position, pool size). Display only. */
  message: string | null;
  /** The park's heartbeat went cold — the task is wedged, not queued. */
  stale: boolean;
}

export interface NotificationSettings {
  soundEnabled: boolean;
  /** Per-user opt-out for subscription usage-depletion alerts. The global enable and
   *  the remaining-% threshold are admin config; this only removes the user from them. */
  usageAlertEnabled: boolean;
  hasCustomSound: boolean;
  soundFilename: string | null;
}

export interface ProjectDatabaseSnapshot {
  id: string;
  sourceTaskId: string | null;
  sourceTaskTitle: string;
  createdAt: string;
  engine: string;
  engineVersion: string | null;
  codeCommit: string | null;
  sizeBytes: number | null;
}

export interface Task {
  id: string;
  userId: string;
  /** Human name of the step the task sits on ("Phase 4: Implementation validation
   *  (fix loop 7)"), derived server-side from `currentStepId` + `currentRound` and served
   *  by BOTH the listing and the detail endpoint. Rendered verbatim on both surfaces so the
   *  list badge and the task header can never name the same step differently. Absent on an
   *  older api; callers fall back to the step id. */
  currentStepLabel?: string | null;
  repositoryId: string | null;
  /** The completed task this bug fix belongs to (one level; null otherwise). Set
   *  by the create form for workflow bug fixes; the API flattens so it never
   *  points at another linked bug fix. */
  parentTaskId?: string | null;
  cliProviderId: string | null;
  effectiveCliProviderId?: string | null;
  /** API verdicts for explicit picks this environment refuses. */
  cliProviderRestrictions?: Record<string, CliProviderRestriction>;
  /** Which CLI writes the per-step recap. NULL means INHERIT the step's own chain, which is
   *  a real choice and not "unset" — see `summaryCliChoiceRecorded` server-side. Optional so
   *  an older api renders as inherit. */
  summaryCliProviderId?: string | null;
  /** False skips the recap pass entirely: no prompt, no CLI, no ledger entry. Optional, and
   *  absent reads as ON, which is the behaviour before the column existed. */
  summaryLlmEnabled?: boolean;
  /** Every CLI provider the task's CURRENT step will actually spend, resolved server-side:
   *  an explicit per-step (or per-seat) preference wins, `cliProviderId` is only the
   *  fallback. The usage strip meters THESE — keying on the task column alone showed no
   *  meter for a task whose steps run on a different CLI. Listing endpoint only; absent on
   *  an older api, where callers fall back to `cliProviderId`. */
  currentStepCliProviderIds?: string[];
  type: WorkflowType;
  /** The step ids the task was created with; null on a task created before snapshots. */
  runListSnapshot?: string[] | null;
  typeLabel?: string | null;
  /** Execution path chosen at the 00-triage step (workflow tasks only). null until
   *  triage records it, and on non-workflow tasks. */
  executionPath?: ExecutionPath | null;
  title: string;
  description: string | null;
  /** Developer's estimated completion time in decimal hours (set on the new-task
   *  form; null when not given). Compared against actual effort in the task UI. */
  estimatedTimeHours?: number | null;
  /** The AI's current effort estimate (decimal hours) from the 00b-estimate step, possibly
   *  refined after planning, kept
   *  separate from the confirmed estimatedTimeHours so AI accuracy stays visible against
   *  actual effort. null on tasks that never ran the estimate step. */
  aiEstimatedTimeHours?: number | null;
  /** Low/high effort band (decimal hours) around the AI estimate, from the spread of the
   *  anchor tasks' actual effort. Both null until 00b-estimate has enough anchors. */
  aiEstimateLowHours?: number | null;
  aiEstimateHighHours?: number | null;
  status: TaskStatus;
  /** Auto-continue: the runner auto-submits info-only forms and gate-1
   *  pre-answers so the workflow runs hands-free between gates. Toggleable
   *  from the task header. */
  autoContinue: boolean;
  currentStepId: string | null;
  currentStepIndex: number;
  currentRound?: number;
  /** ISO time the current gate began waiting (the waiting_form step's
   *  waitingStartedAt), or null when the task is not parked at a gate. Tags the
   *  wait occurrence so the notifier re-fires when a task re-enters the same gate
   *  after a restart. List endpoint only. */
  currentWaitStartedAt?: string | null;
  /** Set while the task's status is `running` but its current step is parked waiting for
   *  capacity — the badge distinguishes "actually working" from "queued in line". Derived
   *  server-side on every request (both the listing and the detail endpoint), never stored. */
  slotWait?: SlotWait | null;
  /** ISO time the user paused this task, or null. NOT a status: the row keeps `running` /
   *  `waiting_user` / … so every server-side guard and reaper still sees it, and "paused" is
   *  derived here for the badge and the ?status=paused filter — same shape as slotWait, which
   *  is suppressed while this is set. */
  pausedAt?: string | null;
  /** Raw hold marker returned by the listing endpoint. */
  budgetParkedAt?: string | null;
  /** The pause in force is an administrator's, not the owner's own; absent on an older api. */
  pausedByAdmin?: boolean;
  /** The pause in force is an administrator's and the viewer is not one; absent on an older api. */
  pauseLocked?: boolean;
  /** ISO time the worker marked the task dead; null otherwise. Read it through isTaskDead. */
  deadAt?: string | null;
  /** List endpoint only: the stop that failed this task, or null. Read it through moduleStopBanner. */
  stop?: { reason: string; moduleId: string | null } | null;
  /** Up/down vote score in [-5, +5], 0 by default. Shifts this task's fair-scheduling band
   *  so its AI agents are picked up sooner (or later) when slots are scarce; it is not a
   *  priority class, so an unvoted task still makes progress. Also the listing's primary
   *  sort key. Optional so an older api that omits it renders as 0. */
  voteScore?: number;
  /** Which model actually ran this task, captured by the 00-model-health canary from its
   *  own CLI stream. `requested` is what we asked for, `served` is what answered, and they
   *  can disagree (measured: a provider configured for glm-5.2[1m] was served glm-5.3).
   *  `served` is null when the CLI names no answering model — amp, and codex unless it
   *  rerouted — which is what
   *  `match: 'unknown'` means. Detail endpoint only; optional so an older api renders as
   *  absent rather than throwing. */
  modelIdentity?: {
    requested: string | null;
    served: string | null;
    billed: string[];
    source:
      | 'stream-json'
      | 'gemini-stats'
      | 'antigravity-log'
      | 'codex-app-server'
      | 'provider-config'
      | null;
    match: 'exact' | 'differs' | 'unknown';
  } | null;
  /** ISO time the provider-outage watch was marked recovered (list endpoint only). Null
   *  until a task that failed on a provider rate-limit or 5xx has that provider come back;
   *  the notifier diffs its null->set flip to fire the "provider is back" notification. */
  allowanceReplenishedAt?: string | null;
  /** ISO time the poller AUTO-resumed this task after its provider returned (list endpoint
   *  only; set only in ALLOWANCE_WATCH_MODE 'auto'). The notifier diffs its null->set
   *  flip to fire the "auto-resumed" notification. */
  allowanceAutoResumedAt?: string | null;
  /** Name of the CLI provider the outage watch is/was on (list endpoint only), so the
   *  recovery notification can name it. Null when no watch is set. */
  allowanceProviderName?: string | null;
  /** Which fatal class armed the outage watch: 'rate_limit' or 'server_error' (list endpoint
   *  only). Null when no watch is set or the row predates the column. */
  allowanceWatchReason?: string | null;
  containerId: string | null;
  worktreePath: string | null;
  /** PR close-out (workflow tasks that chose create_pr at step 12). All null until a PR
   *  is opened; the poller keeps prState/prMergedAt/prPollError live while the task parks
   *  in waiting_pr. Spread straight off the task row by GET /tasks/:id. */
  prProvider?: string | null;
  prUrl?: string | null;
  prNumber?: string | null;
  prState?: 'open' | 'merged' | 'closed' | null;
  prMergedAt?: string | null;
  prFinalizeMode?: 'auto' | 'manual' | null;
  prPollError?: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Joined on the list and detail endpoints so the UI can show which repo a
   *  task belongs to. Null when the task has no repository (or it was deleted).
   *  Absent on the create response, which returns only the raw inserted row. */
  repository?: { id: string; name: string; source: string; writable: boolean } | null;
  /** Set on GET /tasks/:id when a CLI invocation is currently in flight
   *  (started, not ended, not superseded). Drives the Terminal tab and the
   *  live cli-stream WebSocket. Always null on the list endpoint. */
  activeCliInvocationId?: string | null;
  activeCliStepId?: string | null;
  /** Per-task time breakdown attached by the list endpoint (GET /tasks): wall
   *  clock, agent work, idle (time parked), and your active time at
   *  gates. A snapshot at request time; the listing's poll keeps running tasks
   *  current. Absent on the create response. The detail page ignores this and
   *  computes its own live figures from the steps it already holds. */
  timing?: {
    wallMs: number;
    workMs: number;
    idleMs: number;
    userActiveMs: number;
  } | null;
  /** Summed CLI token usage across the task's non-superseded invocations,
   *  attached by the list endpoint (GET /tasks). Matches the sum of the per-step
   *  token badges on the detail page. A snapshot at request time; the listing's
   *  3s poll keeps running tasks current. null when the task ran no token-bearing
   *  CLI. Absent on the create response. */
  tokenUsage?: {
    inputTokens: number;
    outputTokens: number | null;
    outputUnknownRuns?: number;
    totalTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    costUsd?: number;
  } | null;
}

/** GET /tasks response: one page of tasks plus the totals and repo facet that
 *  drive the listing's infinite scroll and repository dropdown. */
export interface TaskListResponse {
  tasks: Task[];
  total: number;
  page: number;
  pageSize: number;
  repositories: { id: string; name: string }[];
  /** The admin global pause switch is on: no task is being advanced and no queued CLI
   *  invocation is being picked up anywhere. Optional so an older api response still parses. */
  globalPause?: boolean;
}

/** GET /system/state — both system-wide holds in one read: the orchestrator pause and the
 *  maintenance state. Readable by any signed-in user, for the same reason `/system/pause` is. */
export interface SystemStateResponse {
  globalPause: boolean;
  maintenance: 'normal' | 'draining' | 'maintenance';
  /** The admin browser-access switch; absent from an api older than the panel. */
  browserDirectAccess?: boolean;
}

/** GET /system/pause — the global switch, readable by any signed-in user (the admin config
 *  route is admin-gated, and the app-wide banner has to render for everyone). */
export interface SystemPauseResponse {
  globalPause: boolean;
}

/** A CLI step the run has not reached yet: no `task_steps` row, so no card and no CLI
 *  picker on it. Served by GET /tasks/:id so the CLIs tab can set its provider before
 *  dispatch — the only window for a step that never pauses (its form auto-submits, or it
 *  has none and the task is on auto-continue). Carries the same preference fields a real
 *  step row does, so one picker component renders both. */
export interface UpcomingCliStep {
  stepId: string;
  /** StepMetadata.title, from the shared CLI dispatch catalog (the step has no row to
   *  read a title from yet). */
  title: string;
  preferredCliProviderId: string | null;
  effectiveCliProviderIds?: string[];
  effectivePreferredCliProviderId?: string | null;
  /** The active round choice cannot dispatch; it must not fall through to the task CLI. */
  roundCliUnavailable?: true;
  preferredEffortLevel: string | null;
  cliRoles?: { id: string; label: string }[];
  cliRoleProviders?: Record<string, string | null>;
  cliRoleEfforts?: Record<string, string | null>;
  miningSeats?: { id: string; label: string }[];
  miningSeatProviders?: Record<string, string | null>;
  miningSeatEfforts?: Record<string, string | null>;
}

/** Output tokens per second, both ways: over model time (`api`, claude family and gemini) and over
 *  wall clock (`wall`, tool runs and sandbox included). A side with no runs has a null rate. */
export interface StatsThroughput {
  wall: { tps: number | null; n: number; sufficient: boolean };
  api: { tps: number | null; medianTps: number | null; n: number; sufficient: boolean };
}

export interface TaskStep {
  claimWaitId?: string | null;
  claimParkState?: string | null;
  /** This row is the custom fix target selected by the immutable task pin. */
  isPinnedFixTarget?: true;
  /** Frozen output-role membership projected by the owner-scoped API. */
  outputRoles?: StepRoleId[];
  /** Returned by the step API; used for structural merge failure advice. */
  mergeResolveState?: { phase: string; baseBranch: string; pushed?: boolean } | null;
  id: string;
  taskId: string;
  stepId: string;
  stepIndex: number;
  /** buildRunList position — the TRUE run-order key. step_index is a static
   *  per-workflow-type offset and is NOT run-monotonic when step families interleave
   *  (env-replicate prelude spliced into a workflow). Null for legacy rows predating
   *  run_seq; the task-detail endpoint sorts by it. */
  runSeq: number | null;
  /** Fix-loop round (0 = original pass). The same stepId recurs once per round. */
  round: number;
  title: string;
  status: StepStatus;
  detectOutput: unknown;
  formSchema: unknown;
  formValues: Record<string, unknown> | null;
  output: unknown;
  statusMessage: string | null;
  /** Non-fatal advisory shown as a standalone amber banner (e.g. RAG embeddings
   *  running on CPU because the GPU is unavailable). Null = no warning. */
  warningMessage: string | null;
  /** Human-readable recap of what this step's LLM agent did — shown as the
   *  collapsible "What the agent did" panel. Null on deterministic-only steps
   *  or before the async summarizer fills it. */
  summary: string | null;
  /** Set when the step's LATEST recap pass ended in failure — the reason `summary` is
   *  still null on a step that ran an agent. Server-decided (exit code + end time), so the
   *  panel gates on this object's presence and renders `message` as its words. Null both
   *  when the recap succeeded and when none was ever asked for. */
  summaryError: { message: string; providerLabel: string | null } | null;
  errorMessage: string | null;
  errorHint: StepErrorHint | null;
  /** Non-fatal advisory: the step's LLM output could not be parsed and it fell back
   *  to a deterministic stub. Status stays 'done'; shown as an amber banner. */
  degradedNote: string | null;
  /** Surface B: context-window usage frozen at step completion (display-only audit
   *  trail). contextLeftPercent = 100 - round(peak prompt tokens / window * 100). Null
   *  on deterministic steps, on steps whose CLI reported no per-request figure, and on
   *  rows finished before this feature shipped. */
  contextLeftPercent: number | null;
  contextTokens: number | null;
  contextWindowSize: number | null;
  /** Observed pre-compaction prompt size on a run without a recorded configured window. */
  compactedAtTokens?: number | null;
  contextWindowEstimated?: boolean;
  /** Surface B audit trail: subscription-allowance USED% (0-100) frozen at step
   *  completion from the step provider's usage snapshot (UI shows remaining =
   *  100 - used). Null on deterministic steps / when usage tracking isn't connected. */
  usageFiveHourPct: number | null;
  usageSevenDayPct: number | null;
  usageDailyPct: number | null;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Per-(user, step) CLI preference. Set when the user picks a CLI for
   *  this step from the dropdown, or when the runner records the actually-
   *  used provider after dispatch. The dropdown defaults to this when
   *  present; falls back to the task-level cliProviderId otherwise. */
  preferredCliProviderId: string | null;
  effectiveCliProviderIds?: string[];
  effectivePreferredCliProviderId?: string | null;
  /** The active round choice cannot dispatch; it must not fall through to the task CLI. */
  roundCliUnavailable?: true;
  /** Per-(user, step) effort override (null = use the provider's configured
   *  effort); drives the per-step effort dropdown's selected value. */
  preferredEffortLevel: string | null;
  /** Multi-CLI steps (e.g. spec-quality) expose role descriptors and the
   *  currently-selected provider per role; the step card renders one dropdown
   *  per role instead of the single CLI dropdown. */
  cliRoles?: { id: string; label: string }[];
  cliRoleProviders?: Record<string, string | null>;
  /** Per-role effort override for multi-CLI steps; parallels cliRoleProviders. */
  cliRoleEfforts?: Record<string, string | null>;
  /** Fan-out steps (08c review, 08d adversarial QA) expose one seat per agent in the
   *  fan-out, so each reviewer/adversary/refuter-lens can run on a different model.
   *  Kept separate from cliRoles: that field's presence and length drive LOOP display
   *  (round badges, Resume), which a parallel fan-out must not inherit. */
  miningSeats?: { id: string; label: string }[];
  miningSeatProviders?: Record<string, string | null>;
  /** Per-seat effort override; parallels miningSeatProviders. */
  miningSeatEfforts?: Record<string, string | null>;
  /** True iff this step was skipped via the user-clicked "Skip" action.
   *  Auto-skipped steps (shouldRun → false, or detect setting skipReason)
   *  have this as false. Used to hide the retry button on auto-skips. */
  manuallySkipped: boolean;
  /** True when the step opts into the user-facing Skip action (server-enforced
   *  from step_catalog). Drives whether the Skip button is shown. */
  canSkip: boolean;
  /** The worker can handle an AI repair request for this step. */
  supportsAiFix: boolean;
  /** True for a skipped step that is the entry of a guarded span the guard skipped. It reads as
   *  auto-skipped, but Retry on it re-runs the span, so the card keeps Retry for it. */
  guardEntryRetryable: boolean;
  /** True when this step ever dispatches a CLI (llm | agentMining | dagExecute),
   *  from step_catalog. Deterministic steps (false) never consume a
   *  per-step provider, so the step card hides the CLI picker for them and shows
   *  a "runs without an AI CLI" note instead. */
  usesCli: boolean;
  /** Number of non-superseded CLI invocations attached to this step. Drives
   *  whether the inline terminal toggle is rendered — 0 means the step has
   *  no terminal output to show (deterministic-only or pending steps). */
  cliInvocationCount: number;
  /** Queries in the panel's inclusive step time window, computed with the steps response. */
  ragQueryCount: number;
  /** Non-superseded singleton CLI calls, including planned successful continuations.
   *  Excludes agent_mining and dag_parallel fan-outs; does not prove a retry. */
  attemptCount: number;
  /** Replies the host rejected and consumed for automatic redispatch. Absent on older APIs. */
  rejectedReplyCount?: number;
  /** Role id of the step's LIVE cli invocation (e.g. 'tester' | 'fixer' for the
   *  browser-test loop), reverse-looked-up from the invocation label; null when not
   *  waiting on a role-bearing CLI. Drives UI that reacts to the active pass — e.g.
   *  hiding the browser panel during 08a's fixer pass. */
  activeRole: string | null;
  /** Summed token usage across this step's non-superseded CLI invocations
   *  (provider-native semantics; same filter as cliInvocationCount, so it
   *  reconciles with the per-invocation terminal panel). null when the step
   *  ran no token-bearing CLI (deterministic-only / pending steps). */
  tokenUsage: {
    inputTokens: number;
    outputTokens: number | null;
    outputUnknownRuns?: number;
    totalTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    costUsd?: number;
  } | null;
  /** Output tokens per second over the same invocations as `tokenUsage`. */
  throughput: StatsThroughput;
  /** Number of completed loop passes for steps that declare a loop hook
   *  (e.g. spec-quality review). Always 0 for non-loop steps. The step
   *  card surfaces this as an "iteration N/M" badge while the step is
   *  active so the user sees progress through the loop budget. */
  iterationCount: number;
  /** How this step's CONCURRENT agent terminals ended — 08c runs a peer reviewer, a
   *  security reviewer and extra lenses side by side. All 0 for a step with no fan-out,
   *  so a sequential loop step simply reports nothing to re-run. Counted server-side from
   *  the mining rows' status column, never from their error text. `failed > 0` is what
   *  offers "re-run only the terminals that failed" — but only once `inFlight === 0`,
   *  because until then the fan-out is still in progress and `done + failed` is a subset
   *  of it rather than the whole. */
  agentCounts: { done: number; failed: number; inFlight: number };
  /** Accumulated idle time (ms) the step spent waiting for user input,
   *  excluded from the active-work timer. */
  idleMs: number;
  /** Start of the current open idle period while the step is waiting for
   *  input (waiting_form); null otherwise. */
  waitingStartedAt: string | null;
  integrationWait?: {
    causes: {
      requirementId: string;
      categoryId: string | null;
      providerId: string | null;
      connectionId: string | null;
      reason: string;
    }[];
  } | null;
  /** Focused-and-visible time (ms) the user actively spent on this step while
   *  it waited for input — the active-viewing subset of idleMs, measured in the
   *  browser and posted in increments. Pauses while the agent works. */
  userActiveMs: number;
  /** Work / idle / user-active (ms) carried over from PRIOR runs of this step
   *  (folded in by a retry/reset). Added on top of the current run so the per-step
   *  and task-level timers report the full step across restarts. 0 when never reset. */
  carriedWorkMs: number;
  carriedIdleMs: number;
  carriedUserActiveMs: number;
}

export type StepErrorHint =
  | { type: 'knowledge_overlap' }
  | {
      type: 'cli_login_required';
      providerId: string;
      providerName: string;
    }
  | {
      type: 'local_model_destructive';
      stepId: string;
      providerName: string;
    }
  | {
      type: 'provider_unavailable';
      /** Mirrors StepErrorHint in @haive/shared. `content_filter` is NOT an outage — the
       *  provider refused this prompt, so waiting changes nothing. */
      reason: 'rate_limit' | 'auth' | 'server_error' | 'content_filter';
      providerName?: string;
    }
  | {
      /** Mirrors StepErrorHint in @haive/shared — the step's CLI was SIGKILLed at its
       *  budget on every rung of the escalating timeout ladder. Drives the "Retry with
       *  longer timeout" button. */
      type: 'cli_timeout';
      stepId: string;
      lastBudgetMinutes: number;
      attempts: number;
    };

/** One rag_search call's telemetry, surfaced in the discovery step's RAG stats
 *  panel. `codeHits` is the headline signal — whether code (not just KB) is
 *  being retrieved. */
export interface RagQueryEntry {
  id: string;
  query: string;
  topK: number | null;
  hitCount: number;
  kbHits: number;
  codeHits: number;
  runbookHits: number;
  learningHits: number;
  maxRrf: number;
  maxDense: number;
  createdAt: string;
  usageAssessment?: RagUsageAssessment | null;
}

export interface RagUsageAssessment {
  status: 'used' | 'unused' | 'unknown';
  reason: string;
  evidence: Array<{ invocationId: string; quote: string }>;
  assessedAt: string;
}

// Local mirrors of GET /tasks/:id/tool-usage (packages/api/src/routes/tasks/steps.ts), which
// returns the shared `ToolUsageStepRow` per step — mirrored here rather than imported, per the
// barrel-avoidance rule above. Keep in sync.

/** One id with a count; what `n` counts is the list's business (runs a persona was assigned
 *  in, reads of a definition file, calls of a skill or sub-agent type). */
export interface TaskToolUsageCounted {
  id: string;
  n: number;
}

/** Calls a broker served or refused, by outcome; `error` is shown as "failed". */
export interface TaskCallOutcomeCounts {
  ok: number;
  refused: number;
  error: number;
  running: number;
}

/** An empty `tool` is a call to a name the step never declared. */
export interface TaskCustomToolCall extends TaskCallOutcomeCounts {
  tool: string;
  action: string;
}

export interface TaskIntegrationCall extends TaskCallOutcomeCounts {
  providerId: string;
  tool: string;
  access: 'read' | 'write';
}

/** What one step used, with the coverage counters a reader needs to judge the lists by: a step
 *  whose runs are all unobservable has empty lists that mean nothing. */
export interface TaskToolUsageStep {
  runs: number;
  observable: number;
  partial: number;
  unobservable: number;
  unrecorded: number;
  inFlight: number;
  personasAssigned: TaskToolUsageCounted[];
  personasRead: TaskToolUsageCounted[];
  skillsInvoked: TaskToolUsageCounted[];
  skillsRead: TaskToolUsageCounted[];
  mcp: Array<{ server: string; tool: string; calls: number }>;
  subagents: TaskToolUsageCounted[];
  /** Native tool calls, MCP calls excluded. */
  toolCalls: number;
}

export interface TaskToolUsage {
  taskId: string;
  steps: Array<{
    stepRowId: string;
    stepId: string;
    round: number;
    title: string;
    /** Null for a step with no attributed run — a dash, never a row of zeros. */
    usage: TaskToolUsageStep | null;
    /** From the call log, not from `usage`: a step with calls can have `usage: null`. */
    customTools: TaskCustomToolCall[];
    integrations: TaskIntegrationCall[];
  }>;
  totals: TaskToolUsageStep;
  coverage: {
    total: number;
    observable: number;
    partial: number;
    unobservable: number;
    unrecorded: number;
    inFlight: number;
  };
  /** Every call logged for the task, those no step owns included. */
  callTotals: { customTools: TaskCustomToolCall[]; integrations: TaskIntegrationCall[] };
}

export async function getTaskToolUsage(taskId: string): Promise<TaskToolUsage> {
  return api.get<TaskToolUsage>(`/tasks/${taskId}/tool-usage`);
}

/** The facet dimensions, in the order they are shown, with the label each gets.
 *
 *  One list, beside the type it describes: a form and an editor that disagree about the
 *  dimensions would let a user set a scope the other cannot show. The api validates the same
 *  set with `.strict()`, so anything missing here is a dimension the UI can neither send nor
 *  edit — which is how `database`/`dbMajor` went unnoticed. */
export const GLOBAL_KB_FACET_DIMENSIONS: ReadonlyArray<{
  key: keyof GlobalKbFacets;
  label: string;
  placeholder: string;
  /** The dimension that says WHICH technology this major versions. Set only where the field's
   *  own name does not — `phpMajor`/`nodeMajor` name theirs, `frameworkMajor`/`dbMajor` do not.
   *  Mirrors `FACET_MAJOR_PARENTS` in @haive/shared/global-kb, which web must not import; the
   *  api test pins the two together. */
  parent?: keyof GlobalKbFacets;
}> = [
  { key: 'framework', label: 'Framework', placeholder: 'drupal, laravel' },
  { key: 'frameworkMajor', label: 'Framework major', placeholder: '11', parent: 'framework' },
  { key: 'language', label: 'Language', placeholder: 'php' },
  { key: 'phpMajor', label: 'PHP major', placeholder: '8' },
  { key: 'nodeMajor', label: 'Node major', placeholder: '22' },
  { key: 'database', label: 'Database', placeholder: 'postgres, mariadb' },
  { key: 'dbMajor', label: 'Database major', placeholder: '17', parent: 'database' },
  { key: 'packages', label: 'Packages', placeholder: 'drupal/paragraphs@8' },
  { key: 'tags', label: 'Tags', placeholder: 'performance' },
];

/** The message for a major that names no technology, or null when the scope is well formed.
 *  A bare `frameworkMajor: 11` matches v11 of EVERY framework, because each dimension is
 *  filtered independently — so the api refuses it. Checked here too, to say so in the form
 *  rather than as a failed request. */
export function facetScopeError(facets: GlobalKbFacets): string | null {
  const named = (k: keyof GlobalKbFacets): boolean => (facets[k] ?? []).length > 0;
  for (const dim of GLOBAL_KB_FACET_DIMENSIONS) {
    if (dim.parent && named(dim.key) && !named(dim.parent)) {
      const parent = GLOBAL_KB_FACET_DIMENSIONS.find((d) => d.key === dim.parent);
      return `"${dim.label}" needs "${parent?.label ?? dim.parent}" — a major on its own applies to that version of every technology.`;
    }
  }
  return null;
}

/** Mirrors `GlobalKbFacets` in @haive/shared/global-kb, which web must not import. Keep every
 *  dimension: the api validates the same shape with `.strict()`, so a field missing here is one
 *  the UI can neither send nor edit. */
export interface GlobalKbFacets {
  framework?: string[];
  frameworkMajor?: string[];
  language?: string[];
  phpMajor?: string[];
  nodeMajor?: string[];
  database?: string[];
  dbMajor?: string[];
  packages?: string[];
  tags?: string[];
}

/** Mirrors `GLOBAL_KB_DESCRIPTION_MAX` in @haive/shared/global-kb, which web must not import; the
 *  api test pins the two together. */
export const GLOBAL_KB_DESCRIPTION_MAX = 300;

/**
 * A shared knowledge base entry. Changes and deletion follow the server's `canManage` flag:
 * admins may manage any entry; otherwise only the owner of an unapproved entry may manage it.
 * Tasks retrieve entries via rag_search, version-scoped by `facets`.
 */
export interface GlobalKbEntry {
  id: string;
  namespace: string;
  userId: string | null;
  isOwner: boolean;
  /** Server-authorized changes and deletion for the current actor. */
  canManage: boolean;
  title: string;
  seedText: string | null;
  body: string;
  description: string | null;
  category: 'general' | 'tech_pattern' | 'anti_pattern' | 'best_practice' | 'quick_reference';
  facets: GlobalKbFacets;
  status: 'skeleton' | 'enriching' | 'draft' | 'active' | 'archived' | 'failed';
  source: 'user' | 'promoted';
  sourceTaskId: string | null;
  /** Null unless both the entry and an existing source task belong to the viewer. */
  sourceTaskStatus: TaskStatus | null;
  sourceRepoId: string | null;
  contentHash: string | null;
  embedStatus: 'pending' | 'embedded' | 'failed' | 'stale';
  createdAt: string;
  updatedAt: string;
  /** When set, this draft proposes to update the entry with this id; on activation
   *  that entry is archived. Used to show an "updates existing" diff in review. */
  supersedesEntryId: string | null;
  supersededAt: string | null;
  /** House-rule fields. Optional because a row from an older api carries none of them. `enforce`
   *  is the last settings given and outlives a lapse; `enforcementState` is what is true now. */
  enforce?: GlobalKbEnforceSpec | null;
  enforcedHash?: string | null;
  enforcedAt?: string | null;
  enforcedBy?: string | null;
  /** Echoed back as `expectedHash` so an approval names exactly the text the admin read. */
  contentToken?: string;
  enforcementState?: GlobalKbEnforcementState;
}

export type GlobalKbEnforceSpec = { mode: 'always' } | { mode: 'files'; globs: string[] };

export interface GlobalKbEnforcementState {
  state:
    | 'none'
    | 'enforced'
    | 'edited'
    | 'not_active'
    | 'superseded'
    | 'cleared'
    | 'other_namespace'
    | 'switched_off';
  mode?: 'always' | 'files';
  globs?: string[];
}

export type CliInvocationMode =
  'cli' | 'agent_mining' | 'dag_parallel' | 'subagent_native' | 'subagent_sequential';

export interface CliInvocationSummary {
  id: string;
  mode: CliInvocationMode;
  exitCode: number | null;
  durationMs: number | null;
  /** Actual hard process budget resolved for this run. Null for a queued or legacy row. */
  timeoutMs: number | null;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  errorMessage: string | null;
  isActive: boolean;
  /** Label + name of the CLI provider that ran this invocation (null for legacy
   *  rows / deleted providers). Shown on the terminal badge. */
  providerLabel: string | null;
  providerName: string | null;
  /** Step run title, mining/work-item title or loop role (Validator / Fixer). */
  agentTitle: string | null;
  /** Persona names assigned at dispatch, including queued/running runs. Optional for
   *  older APIs; null means unrecorded. Distinct from the run's work-item/role title. */
  assignedAgentIds?: string[] | null;
  /** This terminal's own latest activity line (per-invocation), shown as its live
   *  status. Null until the first line / for non-streaming invocations. */
  statusMessage: string | null;
  /** Size of the dispatched prompt in characters — the size only, never the text, which is
   *  fetched on demand. Lets the terminal label its collapsed "initial prompt" turn without
   *  putting a median 95 KB body on a 2s poll. */
  promptChars?: number;
  /** Token usage extracted from the CLI's structured output. Null for plain
   *  CLIs (antigravity), failed extractions, and rows written before capture
   *  existed. Semantics are provider-native. */
  tokenUsage: {
    inputTokens: number;
    outputTokens: number | null;
    totalTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    costUsd?: number;
  } | null;
  /** Model time the CLI reported; null for CLIs that report none (codex, amp). */
  apiDurationMs: number | null;
  /** The reasoning-effort level this run actually got. `source` distinguishes a deliberate
   *  setting from an adapter default that happens to be the same level — the level alone
   *  cannot, which is the whole reason it is recorded. A null level is either 'none' (the CLI
   *  has no effort knob) or 'dropped' (a level was configured that the adapter does not have,
   *  so the CLI used its own default). Null on rows written before this was recorded. */
  effort: {
    level: string | null;
    source: 'step' | 'provider' | 'scale_max' | 'dropped' | 'none';
  } | null;
  /** Why a FAILED run failed, as a structural verdict (cli_invocations.provider_fatal_class):
   *  'auth' | 'rate_limit' | 'server_error' | 'content_filter'. Drives the persistent
   *  provider-verdict banner below the terminal (only 'content_filter' surfaces there; the
   *  others are shown at the step level). Null for a success, a running row, or a genuine code
   *  error. Optional so an older api renders absent. */
  providerFatalClass?: string | null;
  /** This invocation's own model identity (cli_invocations.model_identity) — requested vs
   *  served. `match: 'differs'` means the provider swapped the served model (measured: a Claude
   *  Code fable request served claude-opus-4-8 on a security prompt). Optional so an older api
   *  renders absent; distinct from the TASK-level modelIdentity, which is the canary's copy. */
  modelIdentity?: {
    requested: string | null;
    served: string | null;
    match: 'exact' | 'differs' | 'unknown';
  } | null;
  /** This run's 1-based position in the step's whole ordering, assigned by the api over
   *  every non-superseded row. Not derivable client-side: the loaded window is bounded and
   *  is not even a contiguous newest-suffix, since every ACTIVE run is returned whatever
   *  its age. Optional so an older api simply renders no run label. */
  runNumber?: number | null;
}

/** One page of a step's CLI invocations.
 *
 *  `invocations` always carries EVERY active run (a live terminal is never paged away)
 *  plus one bounded page of completed runs, walked oldest-ward with `historyCursor`.
 *  `historyTotal` is the step's full completed count, so the caller can size the
 *  "load older" affordance and number runs correctly without holding the whole list. */
export interface CliInvocationListResponse {
  invocations: CliInvocationSummary[];
  /** Total COMPLETED (ended) invocations on the step, ignoring the page limit.
   *  Optional so a web build talking to an older api degrades to "no older runs"
   *  rather than rendering a load button that fetches nothing. */
  historyTotal?: number;
  /** Every non-superseded invocation on the step, active ones included — the denominator
   *  for "Run 7 of 156" and the test for whether run labels are worth showing at all. */
  totalCount?: number;
}

/** The persisted Clean-tab transcript, as `cli_invocations.clean_transcript` stores it.
 *  Mirrors `CleanTranscript` in @haive/shared, which web must not import. */
export interface StoredCleanTranscript {
  segments: Array<{
    kind: 'model' | 'user';
    text: string;
    at: number;
    proseChunks?: Array<{ at: number; start: number; end: number }>;
    steerId?: string;
    consumed?: boolean;
  }>;
  /** Present only when the run exceeded the transcript budget; the gap sits directly after
   *  `afterIndex`. */
  elided?: { segments: number; chars: number; afterIndex: number };
}

export interface CliInvocationOutput {
  id: string;
  /** Raw live-stream transcript for the Raw tab (header + NDJSON + stderr). */
  streamLog: string;
  /** Parsed model prose for the Clean tab (assistant text / agent_message). */
  cleanOutput: string;
  /** The same prose split into ordered turns, with each mid-run steer at the position it was
   *  injected. Null on every row written before the column existed and on a run that produced
   *  no prose — the viewer then falls back to `cleanOutput`, which is exactly the rendering
   *  that shipped before this. Optional, so an older API simply omits it. */
  cleanTranscript?: StoredCleanTranscript | null;
  exitCode: number | null;
  errorMessage: string | null;
  durationMs: number | null;
  isActive: boolean;
}

export interface TaskEvent {
  id: string;
  taskId: string;
  taskStepId: string | null;
  eventType: string;
  payload: Record<string, unknown> | null;
  createdAt: string;
}

/** `pause` holds a task so its CLI subscription budget goes to the other tasks — the run in
 *  flight finishes, then the orchestrator stops handing it work. `resume` clears it. Neither
 *  is terminal and neither touches the environment.
 *
 *  `start` enqueues a task that was created and deliberately never started, so its
 *  attachments could be uploaded first. Idempotent server-side. */
export type TaskAction = 'cancel' | 'retry' | 'pause' | 'resume' | 'start';

export type StepAction = 'retry' | 'retry_ai' | 'resume' | 'skip' | 'abort';

export interface StepActionResponse extends Partial<StopActivityResult> {
  ok: boolean;
  status: string;
  nextStepId?: string | null;
}

export interface TaskFileEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  hidden: boolean;
  size: number | null;
}

export interface TaskFileListing {
  path: string;
  parent: string | null;
  root: string;
  entries: TaskFileEntry[];
}

export interface TaskFileContent {
  path: string;
  size: number;
  binary: boolean;
  truncated: boolean;
  content: string | null;
}

export interface AdminUser {
  id: string;
  email: string | null;
  emailReadable?: boolean;
  name?: string | null;
  gitName?: string | null;
  gitEmail?: string | null;
  role: 'admin' | 'user';
  status: 'active' | 'deactivated';
  tokenVersion: number;
  createdAt: string;
  updatedAt: string;
}

export type AdminUserAction = 'deactivate' | 'activate' | 'reset_password' | 'set_role';

export type AdminRelinkResponse =
  { ok: true; delivery: 'mailed' } | { ok: true; delivery: 'manual' | 'failed'; link: string };

export interface AdminUserActionRequest {
  action: AdminUserAction;
  role?: 'admin' | 'user';
}

export interface AdminUserActionResponse {
  ok: boolean;
  action: AdminUserAction;
  temporaryPassword?: string;
  role?: 'admin' | 'user';
}

export interface AdminCreateUserResponse {
  user: AdminUser;
  /** Shown once and never retrievable again — the row stores only its hash. */
  temporaryPassword: string;
}

export interface AdminHealthResponse {
  redis: 'up' | 'down';
  users: { total: number; active: number; deactivated: number; admins: number };
  tasks: Record<string, number>;
  containers: Record<string, number>;
  recentFailures: {
    id: string;
    title: string;
    status: string;
    updatedAt: string;
  }[];
  timestamp: string;
}

export interface AuditEvent {
  id: string;
  actorUserId: string;
  actorEmail: string | null;
  actorEmailReadable?: boolean | null;
  action: string;
  targetType: string;
  targetId: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface AuditListResponse {
  events: AuditEvent[];
  total: number;
  facets: { actions: string[]; targetTypes: string[] };
}

export interface AuditListParams {
  action?: string;
  targetType?: string;
  actorUserId?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

export function listAuditEvents(params: AuditListParams): Promise<AuditListResponse> {
  const qs = new URLSearchParams();
  if (params.action) qs.set('action', params.action);
  if (params.targetType) qs.set('targetType', params.targetType);
  if (params.actorUserId) qs.set('actorUserId', params.actorUserId);
  if (params.from) qs.set('from', params.from);
  if (params.to) qs.set('to', params.to);
  if (params.limit != null) qs.set('limit', String(params.limit));
  if (params.offset != null) qs.set('offset', String(params.offset));
  const query = qs.toString();
  return api.get<AuditListResponse>(`/admin/audit${query ? `?${query}` : ''}`);
}

export interface TerminalSessionSummary {
  id: string;
  containerId: string;
  startedAt: string;
  endedAt: string | null;
  byteCount: number;
  truncated: boolean;
}

export interface TerminalSessionDetail extends TerminalSessionSummary {
  fullLog: string;
}

/* ------------------------------------------------------------------ */
/* Plan canvas                                                         */
/* ------------------------------------------------------------------ */

/** Mirrors the plan enums in @haive/shared; redefined here so the browser bundle
 *  never imports the server-only package barrel. */
export type PlanNodeKind = 'component' | 'decision' | 'research' | 'external';
export type PlanNodeStatus = 'todo' | 'in_progress' | 'blocked_human' | 'done' | 'not_applicable';
export type PlanEdgeKind = 'depends_on' | 'affects' | 'implements';
export type PlanNodeOrigin = 'user' | 'llm' | 'import';

export interface PlanNode {
  id: string;
  parentId: string | null;
  path: string;
  ordinal: number;
  title: string;
  kind: PlanNodeKind;
  body: string | null;
  status: PlanNodeStatus;
  taskable: boolean;
  version: number;
  createdBy: PlanNodeOrigin;
  sourceTaskId: string | null;
  directChildren: number;
  totalDescendants: number;
  /** Status after roll-up against descendants — what the card actually renders.
   *  Server-derived; the client never has the subtree to compute it from. */
  rolledStatus: PlanNodeStatus;
  /** 1-based position in build order: every descendant is numbered before its
   *  container, so following the numbers builds the plan bottom-up. Derived
   *  server-side from the tree plus `ordinal`, never stored.
   *
   *  A POSITION, not an id. Inserting a node shifts every number after it, so
   *  never persist one and never use one to refer to a node across time. */
  sequence: number;
  /** This node's own unmet prerequisites, lowest number first — empty when it is
   *  ready to start. Direct only: a child of a blocked node is not itself
   *  blocked. Server-derived; `PlanEdge` carries no status, so the client could
   *  not work this out from the edges it is sent. */
  blockedBy: PlanBlocker[];
  /** Tasks that changed code under this node — itself or a descendant — since a
   *  plan agent last reviewed it. The canvas admitting it is behind. */
  driftedTasks: number;
  createdAt: string;
  updatedAt: string;
}

/** One unmet prerequisite of a node, named the way a person reads it. */
export interface PlanBlocker {
  nodeId: string;
  sequence: number;
  title: string;
}

/** A node named in a plan defect report. */
export interface PlanDefectNode {
  nodeId: string;
  sequence: number;
  title: string;
}

/** One `depends_on` edge on a defect, with the id needed to remove it. */
export interface PlanDefectEdge {
  edgeId: string | null;
  from: PlanDefectNode;
  to: PlanDefectNode;
}

/** Dependency knots that can NEVER resolve, as distinct from work that is
 *  merely waiting. A property of the plan rather than of any one node, so it
 *  arrives with the overview. Reported as the EDGES that form them, because an
 *  edge is the only thing a person can act on — removing any one hop breaks a
 *  loop, and the nodes it traps are usually fine. */
export interface PlanDefects {
  /** `depends_on` loops, each as the hops around it. */
  cycles: PlanDefectEdge[][];
  /** A node depending on its own ancestor — unsatisfiable in both directions. */
  ancestorDeps: PlanDefectEdge[];
}

export interface PlanCrumb {
  id: string;
  title: string;
}

export interface PlanEdge {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  kind: PlanEdgeKind;
  note: string | null;
  fromTitle?: string | null;
  toTitle?: string | null;
}

export interface PlanCodeLink {
  id: string;
  nodeId: string;
  repoPath: string;
  symbol: string | null;
  evidence: string | null;
  derivedAtCommit: string | null;
  confidence: number | null;
  stale: boolean;
  /** What the file does for the node: builds it, or tests it. Optional because a
   *  response from an API older than the column carries neither. */
  role?: 'implements' | 'covers';
}

export interface PlanNodeTask {
  taskId: string;
  title: string;
  status: TaskStatus;
  deadAt?: string | null;
  pausedAt?: string | null;
  budgetParkedAt?: string | null;
  type: WorkflowType;
  createdAt: string;
}

export interface PlanOverview {
  repositoryName: string;
  root: PlanNode | null;
  children: PlanNode[];
  nodeCount: number;
  defects: PlanDefects;
  /** How much of the plan still needs a reader to decide its build order. Absent
   *  on a response from an older API, so every consumer must tolerate undefined. */
  ordering?: PlanOrderingProgress;
  /** What to start next, and how many could be started alongside it. Absent on a
   *  response from an older API, exactly as `ordering` is. */
  nextUp?: PlanNextUp;
}

export interface PlanNextUp {
  /** The lowest-numbered startable node, or null when nothing is startable —
   *  either the plan is finished or everything left is waiting on something. */
  node: {
    id: string;
    title: string;
    kind: PlanNodeKind;
    /** Absent on an older API. False on a decision means a human choice to open. */
    taskable?: boolean;
    sequence: number;
  } | null;
  /** How many nodes are startable in total. Unclamped, unlike the list served by
   *  `getPlanReady`. */
  readyCount: number;
}

export interface PlanOrderingProgress {
  /** Sibling runs still needing a reader — the unit of work AND of the per-pass
   *  budget, which is why the badge counts these rather than nodes. */
  groupsRemaining: number;
  /** Nodes inside those runs: how much plan is still unordered. */
  nodesRemaining: number;
  passesRemaining: number;
  perPass: number;
  /** Groups too wide for one agent to order, which no pass asks about and neither count above
   *  includes. They keep their stored order until they are split into smaller ones. */
  groupsTooWide: number;
  /** An ordering pass already running. A second one would re-ask the same groups,
   *  because a row only counts as asked once it has answered. */
  activeTaskId: string | null;
  /** Structural state of the reservation. Absent on older API responses. */
  activeTask?: {
    type?: WorkflowType;
    status: TaskStatus | 'paused';
    pausedAt?: string | null;
    budgetParkedAt?: string | null;
    deadAt?: string | null;
  } | null;
}

export interface PlanSnapshotHealth {
  revision: number;
  writtenRevision: number;
  /** `missing`: the files are not in the checkout and no write is owed, so nothing will
   *  rewrite them until the plan changes or Save plan runs. */
  snapshotState: 'updating' | 'missing' | 'written';
  snapshotWritten: boolean;
  lastError: string | null;
  filesExist: boolean;
  /** null = the git read failed, so nothing is claimed. */
  gitAvailable: boolean | null;
  /** null = the git read failed, so nothing is claimed. */
  tracked: boolean | null;
  /** null = git status failed, so nothing is claimed: committed is false and pushed null. */
  uncommitted: boolean | null;
  committed: boolean;
  /** null = no/freshly unknown upstream; false = local commits are ahead. */
  pushed: boolean | null;
  /** null = detached HEAD or unread. */
  branch: string | null;
  /** Whether the checkout has an `origin` remote at all. Read from git, not from
   *  the repository row, because git is what push and pull obey. Push and pull
   *  are HIDDEN only when git says there is none (false); null = the read failed,
   *  nothing is claimed and nothing is hidden. */
  hasOrigin: boolean | null;
  originUrl: string | null;
}

export interface PlanSnapshotSaveResult {
  repositoryId: string;
  revision: number;
  writtenRevision: number;
  files: string[];
  committed: boolean;
  commitSha: string | null;
  pushed: boolean;
  upstreamError?: string;
  branch: string | null;
  /** Pull only. */
  pulled?: PlanPullOutcome;
  /** Set when the remote could not be integrated automatically. `pushed` is false
   *  whenever this is present; the checkout has not moved. */
  conflict?: PlanMergeConflict;
}

export interface PlanMergeConflict {
  /** Paths a person has to decide. The plan mirror's own two files never appear —
   *  the database reconcile is the real merge for those. */
  paths: string[];
  /** True when the two sides share no commit, which is why so much collides. */
  unrelated: boolean;
  autoResolved: string[];
}

export interface PlanMergeMessage {
  id: string;
  role: 'user' | 'assistant';
  body: string;
  createdAt: string;
}

/** An ended conversation kept discoverable until a later merge succeeds. */
export interface PlanMergeFailure {
  taskId: string;
  status: 'failed';
  createdAt: string;
  completedAt: string | null;
}

export interface PlanMergeResponse {
  scratch?:
    | { reason: 'plan_merge_shared' }
    | { reason: 'plan_merge_unowned'; scratchId: string }
    | { reason: 'plan_merge_cancelled'; taskId: string; finished: boolean }
    | { reason: 'plan_merge_failed' | 'plan_merge_open'; taskId: string }
    | { reason: 'plan_merge_unverified' }
    | null;
  merge: PlanMergeState | null;
  failedMerge: PlanMergeFailure | null;
}

export interface PlanMergeState {
  taskId: string;
  status: TaskStatus;
  cliProviderId: string | null;
  createdAt: string;
  messages: PlanMergeMessage[];
}

/** What a pulled snapshot did to the local plan. `keptLocal` is the one to read:
 *  nodes that exist here and not in the snapshot are KEPT, because "added
 *  locally" and "deleted over there" look identical from the file and only one
 *  of those is reversible. */
export interface PlanPullOutcome {
  previousCommit: string | null;
  fastForwarded: boolean;
  nodesCreated: number;
  nodesUpdated: number;
  keptLocal: string[];
  edgesAdded: number;
  codeLinksAdded: number;
  /** Local nodes the other side deleted and nobody here changed, by id. */
  nodesDeleted?: string[];
  /** Fields both sides changed differently: this install's value stays and the question is asked. */
  conflicts?: { nodeId: string; field: string }[];
  /** Decisions the merge made without asking. */
  reported?: {
    kind: string;
    subject: string;
    field?: string;
    deletedBy?: 'local' | 'incoming';
  }[];
  skipped: string | null;
}

export interface PlanTreeNode {
  id: string;
  parentId: string | null;
  title: string;
  kind: PlanNodeKind;
  status: PlanNodeStatus;
  rolledStatus: PlanNodeStatus;
  taskable: boolean;
  directChildren: number;
  totalDescendants: number;
  sequence: number;
  /** How many unmet prerequisites this node has — the COUNT, not the list. This
   *  payload is the whole plan (4106 nodes on the dev install); the names ride
   *  the detail read for the one node a person is looking at. */
  blockedCount: number;
  driftedTasks: number;
}

export interface PlanNodeDetail {
  advisoryTask?: PlanNodeTask | null;
  node: PlanNode;
  ancestry: PlanCrumb[];
  children: PlanNode[];
  edges: PlanEdge[];
  codeLinks: PlanCodeLink[];
  tasks: PlanNodeTask[];
  /** Containers above this node that are themselves waiting. `node.blockedBy` is
   *  direct-only, so this is the only thing that explains why a node with no
   *  blockers of its own is not being offered as next. Absent on a response from
   *  an older API. */
  ancestorBlockers?: PlanAncestorBlocker[];
}

export interface PlanAncestorBlocker {
  ancestor: PlanBlocker;
  blockers: PlanBlocker[];
}

export interface PlanSearchMatch extends PlanNode {
  ancestry: PlanCrumb[];
}

export interface PlanMessage {
  id: string;
  nodeId: string;
  taskId: string | null;
  role: 'user' | 'assistant';
  body: string;
  patch: unknown;
  /** The CLI that produced this turn, when it was recorded. Null on user turns
   *  and on turns written before the provider was stored — unknown, not
   *  guessed from whatever the conversation uses now. */
  cliLabel: string | null;
  createdAt: string;
}

export interface PlanImpactHop {
  nodeId: string;
  depth: number;
  viaNodeId: string;
  viaKind: PlanEdgeKind;
  reversed: boolean;
  title: string | null;
  status: PlanNodeStatus | null;
}

export interface PlanImpact {
  origin: { id: string; title: string | null };
  hops: PlanImpactHop[];
  /** Non-null when a cap stopped the walk. Must be SHOWN — a truncated impact
   *  list read as "nothing else is affected" is the failure this view exists to
   *  prevent. */
  truncated: null | { reason: 'depth' | 'nodes'; limit: number };
  mermaid: string;
  /** Nodes in `hops` the DIAGRAM does not draw. The diagram is bounded so it
   *  stays readable; this is what lets the panel say so instead of letting a
   *  partial picture read as the whole radius. */
  mermaidOmitted: number;
  codeLinks: PlanCodeLink[];
}

const planBase = (repositoryId: string) => `/repositories/${encodeURIComponent(repositoryId)}/plan`;

/** Page hint only. Reads remain useful while the queue is unavailable. */
export async function requestCheckoutSync(repositoryId: string): Promise<void> {
  await api.post(`/repos/${repositoryId}/sync-checkout`, {}).catch(() => undefined);
}

export function getPlanOverview(repositoryId: string): Promise<PlanOverview> {
  void requestCheckoutSync(repositoryId);
  return api.get<PlanOverview>(planBase(repositoryId));
}

export function getPlanSnapshot(repositoryId: string): Promise<PlanSnapshotHealth> {
  return api.get<PlanSnapshotHealth>(`${planBase(repositoryId)}/snapshot`);
}

export function savePlanSnapshot(
  repositoryId: string,
  body: { push?: boolean; commitMessage?: string } = {},
): Promise<PlanSnapshotSaveResult> {
  return api.post<PlanSnapshotSaveResult>(`${planBase(repositoryId)}/snapshot/save`, body);
}

/** Fast-forward the checkout from origin and reconcile the committed plan onto
 *  the local one. The only direction that reads the repository into the plan. */
export function pullPlanSnapshot(repositoryId: string): Promise<PlanSnapshotSaveResult> {
  return api.post<PlanSnapshotSaveResult>(`${planBase(repositoryId)}/snapshot/pull`, {});
}

/** Point a repository with no origin at one. Sets `origin` on the checkout and
 *  records it on the repository; pushes nothing. */
export function linkRepositoryRemote(
  repositoryId: string,
  body: { remoteUrl: string; credentialsId?: string | null; branch?: string },
): Promise<{ ok: true; remoteUrl: string; relinked: boolean }> {
  // `/repos`, not `/repositories`: the repository routes mount at the former and
  // only the plan routes use the latter.
  return api.post<{ ok: true; remoteUrl: string; relinked: boolean }>(
    `/repos/${repositoryId}/remote`,
    body,
  );
}

export function getPlanTree(repositoryId: string): Promise<{ nodes: PlanTreeNode[] }> {
  return api.get<{ nodes: PlanTreeNode[] }>(`${planBase(repositoryId)}/tree`);
}

export function getPlanNode(repositoryId: string, nodeId: string): Promise<PlanNodeDetail> {
  return api.get<PlanNodeDetail>(`${planBase(repositoryId)}/nodes/${nodeId}`);
}

export function searchPlan(
  repositoryId: string,
  q: string,
): Promise<{ matches: PlanSearchMatch[] }> {
  return api.get<{ matches: PlanSearchMatch[] }>(
    `${planBase(repositoryId)}/search?q=${encodeURIComponent(q)}`,
  );
}

/** Every startable node, in build order and in the same shape a search returns,
 *  so the page filters on it with the machinery it already has. */
export function getPlanReady(
  repositoryId: string,
): Promise<{ matches: PlanSearchMatch[]; total: number; capped: boolean }> {
  return api.get<{ matches: PlanSearchMatch[]; total: number; capped: boolean }>(
    `${planBase(repositoryId)}/ready`,
  );
}

export function createPlanNode(
  repositoryId: string,
  body: {
    parentId?: string | null;
    title: string;
    kind?: PlanNodeKind;
    body?: string;
    taskable?: boolean;
  },
): Promise<{ node: PlanNode }> {
  return api.post<{ node: PlanNode }>(`${planBase(repositoryId)}/nodes`, body);
}

/** `expectedVersion` is REQUIRED: a plan chat can patch any node at any time, so
 *  every UI write states which version it read. A 409 comes back when it lost. */
export function updatePlanNode(
  repositoryId: string,
  nodeId: string,
  body: {
    expectedVersion: number;
    title?: string;
    body?: string | null;
    kind?: PlanNodeKind;
    status?: PlanNodeStatus;
    taskable?: boolean;
    parentId?: string | null;
    ordinal?: number;
  },
): Promise<{ node: PlanNode }> {
  return api.patch<{ node: PlanNode }>(`${planBase(repositoryId)}/nodes/${nodeId}`, body);
}

export function resolvePlanNode(
  repositoryId: string,
  nodeId: string,
  body: {
    expectedVersion: number;
    answer: string;
    status: 'done' | 'blocked_human' | 'not_applicable';
  },
): Promise<{ node: PlanNode }> {
  return api.post<{ node: PlanNode }>(`${planBase(repositoryId)}/nodes/${nodeId}/resolution`, body);
}

/** Open plan task blocking a delete, as named by the 409. */
export interface OpenPlanTask {
  id: string;
  title: string;
  type: string;
}

/**
 * Delete a repository's whole plan.
 *
 * `confirm` must equal the repository name; the server re-checks it, so this is
 * not a client-side-only guard. Throws with `code: 'plan_tasks_open'` and a
 * `tasks` list when a plan task is still running.
 */
export function deletePlan(
  repositoryId: string,
  confirm: string,
): Promise<{ deletedNodes: number; mirrorRemoved: boolean }> {
  return api.delete<{ deletedNodes: number; mirrorRemoved: boolean }>(planBase(repositoryId), {
    confirm,
  });
}

export function deletePlanNode(
  repositoryId: string,
  nodeId: string,
): Promise<{ deleted: string[] }> {
  return api.delete<{ deleted: string[] }>(`${planBase(repositoryId)}/nodes/${nodeId}`);
}

export function createPlanEdge(
  repositoryId: string,
  body: { fromNodeId: string; toNodeId: string; kind: PlanEdgeKind; note?: string },
): Promise<{ edge: PlanEdge | null }> {
  return api.post<{ edge: PlanEdge | null }>(`${planBase(repositoryId)}/edges`, body);
}

export function deletePlanEdge(repositoryId: string, edgeId: string): Promise<{ deleted: string }> {
  return api.delete<{ deleted: string }>(`${planBase(repositoryId)}/edges/${edgeId}`);
}

export function getPlanImpact(
  repositoryId: string,
  nodeId: string,
  maxDepth?: number,
): Promise<PlanImpact> {
  const qs = maxDepth ? `?maxDepth=${maxDepth}` : '';
  return api.get<PlanImpact>(`${planBase(repositoryId)}/impact/${nodeId}${qs}`);
}

/** One plan_chat task's state, sent with the transcript so the chat panel can
 *  tell a live conversation from a finished or cancelled one without a request
 *  per group. */
export interface PlanConversation {
  taskId: string;
  status: TaskStatus;
  completedAt: string | null;
}

export function getPlanMessages(
  repositoryId: string,
  nodeId: string,
): Promise<{ messages: PlanMessage[]; conversations: PlanConversation[] }> {
  return api.get<{ messages: PlanMessage[]; conversations: PlanConversation[] }>(
    `${planBase(repositoryId)}/nodes/${nodeId}/messages`,
  );
}

/** The step id every plan_chat task cycles on. Its revise loop re-targets
 *  itself, so a conversation is ONE row at round 0 — submitting by step id is
 *  unambiguous. */
export const PLAN_CHAT_STEP_ID = '01-plan-chat';

/** Unread assistant turns per node, keyed by node id. Nodes with nothing unread
 *  are absent rather than zero, so the map is small on a plan nobody chats on. */
export function getPlanUnread(repositoryId: string): Promise<{ counts: Record<string, number> }> {
  return api.get<{ counts: Record<string, number> }>(`${planBase(repositoryId)}/unread`);
}

/** Mark one node's chat read up to now. */
export function markPlanNodeRead(
  repositoryId: string,
  nodeId: string,
): Promise<{ ok: boolean; lastReadAt: string }> {
  return api.put<{ ok: boolean; lastReadAt: string }>(
    `${planBase(repositoryId)}/nodes/${nodeId}/read`,
    {},
  );
}

/** Continue a conversation by submitting the turn the step is parked on. The
 *  STEP records the message, so this must not also post to the chat endpoint —
 *  that would insert the turn twice and spawn a second task. */
export function submitPlanChatTurn(taskId: string, message: string): Promise<unknown> {
  return api.post(`/tasks/${taskId}/steps/${PLAN_CHAT_STEP_ID}/submit`, {
    values: { message },
  });
}

/** End a conversation: the same form, submitted blank, which is what the step
 *  reads as "no further turn". */
export function endPlanChat(taskId: string): Promise<unknown> {
  return submitPlanChatTurn(taskId, '');
}

/** Point a live conversation at a different CLI. Refused by the API while the
 *  step is running or waiting on a CLI. */
export function setPlanChatProvider(
  taskId: string,
  cliProviderId: string,
): Promise<Partial<StopActivityResult>> {
  return api.patch(`/tasks/${taskId}/steps/${PLAN_CHAT_STEP_ID}/cli-provider`, { cliProviderId });
}

export function buildPlan(
  repositoryId: string,
  body: {
    mode: 'from_repo' | 'greenfield';
    cliProviderId?: string;
    title?: string;
    description?: string;
    /** Create the task WITHOUT starting it, so attachments can be uploaded
     *  first. Finalize with `startTask` once every file has landed — the worker
     *  picks a job up immediately, so uploading afterwards would race the first
     *  step's detect. */
    deferStart?: boolean;
    expectedAttachmentCount?: number;
    /** Ask clarifying questions about an outline before expanding it. Unset: on for a brief,
     *  off for a knowledge-base build. */
    clarify?: boolean;
    questionerCliProviderId?: string;
  },
): Promise<{ taskId: string; deferred: boolean }> {
  return api.post<{ taskId: string; deferred: boolean }>(`${planBase(repositoryId)}/build`, body);
}

/** The CLIs a new build would plan and ask questions on, for the starter to preselect. */
export function getPlanBuildClis(repositoryId: string): Promise<{
  plannerCliProviderId: string | null;
  questionerCliProviderId: string | null;
}> {
  return api.get(`${planBase(repositoryId)}/build/clis`);
}

/** Enqueue a task that was created but never started. Idempotent server-side, so
 *  a double-click cannot start it twice. A short recorded upload count returns
 *  409 task_attachments_missing with landed/expected; confirmMissingAttachments bypasses it. */
export function startTask(
  taskId: string,
  confirmMissingAttachments = false,
): Promise<{ ok: true; started: boolean; status: string }> {
  return api.post<{ ok: true; started: boolean; status: string }>(`/tasks/${taskId}/action`, {
    action: 'start',
    ...(confirmMissingAttachments ? { confirmMissingAttachments: true } : {}),
  });
}

/** Put an existing plan into build order: the declared dependencies first, then
 *  a model for every group of siblings they leave undecided. */
export function startPlanSequence(
  repositoryId: string,
  body: { cliProviderId?: string } = {},
): Promise<{ taskId: string }> {
  return api.post<{ taskId: string }>(`${planBase(repositoryId)}/sequence`, body);
}

export function startPlanChat(
  repositoryId: string,
  nodeId: string,
  body: { message: string; cliProviderId?: string },
): Promise<{ taskId: string }> {
  return api.post<{ taskId: string }>(`${planBase(repositoryId)}/nodes/${nodeId}/chat`, body);
}

/** The step every plan_merge task cycles on — one card, a self-targeting revise
 *  loop, so submitting by step id is unambiguous. */
export const PLAN_MERGE_STEP_ID = '01-plan-merge';

export function startPlanMerge(
  repositoryId: string,
  body: { cliProviderId?: string } = {},
): Promise<{ taskId: string }> {
  return api.post<{ taskId: string }>(`${planBase(repositoryId)}/merge`, body);
}

/** The open merge conversation, or `{ merge: null }`. Polled by the plan page, so
 *  it answers with state rather than a 404. */
export function getPlanMerge(repositoryId: string): Promise<PlanMergeResponse> {
  return api.get<PlanMergeResponse>(`${planBase(repositoryId)}/merge`);
}

export function discardUnownedPlanMerge(repositoryId: string, scratchId: string) {
  return api.delete<{ ok: true }>(
    `${planBase(repositoryId)}/merge/unowned?scratchId=${encodeURIComponent(scratchId)}`,
  );
}

export function discardPlanMerge(
  repositoryId: string,
  taskId?: string,
): Promise<{ ok: boolean; cancelled: boolean; taskId?: string }> {
  const query = taskId === undefined ? '' : `?taskId=${encodeURIComponent(taskId)}`;
  return api.delete<{ ok: boolean; cancelled: boolean; taskId?: string }>(
    `${planBase(repositoryId)}/merge${query}`,
  );
}

/** Answer the merge form: confirm lands and pushes, revise runs another pass. */
export function submitPlanMergeTurn(
  taskId: string,
  values: { decision: 'confirm' | 'revise'; message?: string },
): Promise<unknown> {
  return api.post(`/tasks/${taskId}/steps/${PLAN_MERGE_STEP_ID}/submit`, { values });
}

export function startPlanAdvisory(
  repositoryId: string,
  nodeId: string,
  body: { question?: string; cliProviderId?: string },
): Promise<{ taskId: string }> {
  return api.post<{ taskId: string }>(`${planBase(repositoryId)}/nodes/${nodeId}/advisory`, body);
}

/* ------------------------------------------------------------------ */
/* Per-user UI preferences                                             */
/* ------------------------------------------------------------------ */

/** Server-persisted UI prefs (plan-canvas view + pane split). Web-owned keys —
 *  the server stores the blob verbatim. Follows the account across browsers. */
export interface UiPrefs {
  /** 'tree' | 'tiles' — which plan-canvas view the user chose. */
  planView?: 'tree' | 'tiles';
  /** Left-pane width as a percentage for the plan canvas. Clamped 20-80 on
   *  both read and write by the page that owns it. */
  planSplitPct?: number;
  /** Which detail-panel tab the plan canvas opens on. Persisted like the other
   *  two: a person reading links across nodes is still doing that after a
   *  reload. Costs nothing on load — the panel only mounts once a node is
   *  selected, so no tab fetches anything until it is asked for. */
  planTab?: 'details' | 'links' | 'chat' | 'impact';
  /** Width in pixels of the left sidebar when expanded. Clamped by
   *  `clampSidebarWidth` on both read and write. */
  sidebarWidthPx?: number;
  /** Whether the left sidebar is collapsed to its icon rail. */
  sidebarCollapsed?: boolean;
  /** The user's own folder arrangement of the sidebar's active-task list. */
  sidebarTree?: SidebarTree;
  /** Which task states the sidebar list is narrowed to. Empty or absent = no filter. */
  sidebarFilters?: TaskToneFilter[];
}

export function getUiPrefs(): Promise<UiPrefs> {
  return api
    .get<{ settingsJson: string }>('/user-settings/ui-prefs')
    .then((res) => JSON.parse(res.settingsJson) as UiPrefs)
    .catch(() => ({}));
}

/** Write only the keys given, merged server-side into the stored blob.
 *
 *  The only writer. The blob has writers on more than one surface — the sidebar sits in the
 *  app shell and is therefore present on the plan and statistics pages while each holds its
 *  own copy — so a whole-blob PUT from any of them would drop whatever the others had
 *  written since it last read. The api still exposes that PUT; nothing here uses it. */
export function patchUiPrefs(partial: UiPrefs): Promise<void> {
  return api
    .patch('/user-settings/ui-prefs', { settingsJson: JSON.stringify(partial) })
    .then(() => undefined);
}

// --- Modules --------------------------------------------------------------
// Local mirrors of the /modules responses. Keep in sync with packages/api/src/modules/loader.ts.

export interface ModuleNavEntry {
  href: string;
  label: string;
  icon?: string;
  adminOnly?: boolean;
  order?: number;
}

export interface ModuleTaskTab {
  id: string;
  label: string;
  component: string;
  /** Stored, namespaced task type slugs, expanded by the API. */
  taskTypes: string[];
}

export interface ModuleSummary {
  id: string;
  name: string;
  version: string;
  nav: ModuleNavEntry[];
  pages: Record<string, DashboardSpec>;
  hasGlobalSettings: boolean;
  hasAdminSettings: boolean;
  compiledWeb: boolean;
  taskTabs?: ModuleTaskTab[];
}

export type ModuleSettingsKind = 'global' | 'admin';

export interface ModuleSettingsPayload {
  form: FormSchema;
  values: Record<string, unknown>;
}

export function getModules(): Promise<ModuleSummary[]> {
  return api.get<{ modules: ModuleSummary[] }>('/modules').then((res) => res.modules);
}

export function getModuleSettings(
  moduleId: string,
  kind: ModuleSettingsKind,
): Promise<ModuleSettingsPayload> {
  return api.get<ModuleSettingsPayload>(
    `/modules/${encodeURIComponent(moduleId)}/settings/${kind}`,
  );
}

export function putModuleSettings(
  moduleId: string,
  kind: ModuleSettingsKind,
  values: Record<string, unknown>,
): Promise<{ values: Record<string, unknown> }> {
  return api.put<{ values: Record<string, unknown> }>(
    `/modules/${encodeURIComponent(moduleId)}/settings/${kind}`,
    { values },
  );
}

/** GET /auth/registration-status — unauthenticated, because an install with no users has nobody
 *  who could authenticate, which is exactly the state it reports. */
export interface RegistrationStatus {
  setupNeeded: boolean;
  setupTokenRequired: boolean;
  /** Who may register AFTER the first account. The first run is exempt from it. */
  mode: 'open' | 'invite' | 'closed';
}

export interface AdminInvite {
  id: string;
  role: 'admin' | 'user';
  /** Whether it is bound to one address, never WHICH — the api reports the blind index as a
   *  boolean so a listing cannot be replayed against the users table. */
  bound: boolean;
  expiresAt: string;
  revokedAt: string | null;
  consumedAt: string | null;
  createdAt: string;
}

export interface AdminInviteCreated {
  id: string;
  /** Returned once, at creation, and stored only as a hash. */
  token: string;
  role: 'admin' | 'user';
  expiresAt: string;
}

/* ── Maintenance and upgrade (admin) ───────────────────────────────────────── */

export type MaintenanceState = 'normal' | 'draining' | 'maintenance';

export interface StopActivityResult {
  /** Absent from older APIs; false means Docker cleanup was not confirmed. */
  killConfirmed?: boolean;
  killError?: string;
  killed: number;
  cancelled: number;
  stopped: number;
}

/** A task still holding a maintenance window open. `hasLiveCli` is the distinction that decides
 *  whether an operator waits or acts: a task with a running CLI is doing work, a parked one is
 *  only holding its place. */
export interface BlockingTask {
  id: string;
  title: string | null;
  type: string;
  status: string;
  pausedAt: string | null;
  /** Absent from an api that predates it. */
  pausedByAdmin?: boolean;
  budgetParkedAt?: string | null;
  currentStepId: string | null;
  /** Current step at the task's round; absent from older APIs. */
  currentStepStatus?: string | null;
  updatedAt: string;
  ownerId: string | null;
  ownerName: string | null;
  ownerEmail: string | null;
  ownerEmailReadable?: boolean | null;
  hasLiveCli: boolean;
}

/** A background job a route queued, listed beside the tasks: it ends on its own and cannot be paused or stopped. */
export interface BlockingJob {
  kind: 'repository' | 'bundle' | 'cli_provider';
  id: string;
  name: string;
  status: string;
  updatedAt: string;
  ownerId: string | null;
  ownerName: string | null;
  ownerEmail: string | null;
  ownerEmailReadable?: boolean | null;
}

export interface BlockingResponse {
  tasks: BlockingTask[];
  /** Tasks the drain does not wait for but only an administrator can act on; never counted in
   *  `total`. Absent, with `parkedCapped`, from an api that predates them. */
  parked?: BlockingTask[];
  parkedCapped?: boolean;
  jobs: BlockingJob[];
  total: number;
  /** The listing is capped server-side. Rendered, because reading a truncated list as the whole
   *  picture is how a drain gets forced with work still behind it. */
  capped: boolean;
  /** Who is looking: a task links only for its owner, since GET /tasks/:id answers no one else. */
  viewerId: string;
}

export interface UpgradeRun {
  id: string;
  from_version: string;
  to_version: string;
  phase: string;
  status: string;
  error: string | null;
  started_at: string;
  ended_at: string | null;
}

export interface UpgradeAttempt {
  status: 'refused' | 'failed';
  refusal: string | null;
  error: string | null;
  startedAt: string;
  toVersion: string;
  channel: string;
}

export interface UpgradeStatusResponse {
  version: string;
  canUpgrade: boolean;
  devBuild: boolean;
  installDirConfigured: boolean;
  runs: UpgradeRun[];
  lastAttempt?: UpgradeAttempt | null;
}

export const maintenanceApi = {
  get: () => api.get<{ state: MaintenanceState }>('/admin/maintenance'),
  set: (state: MaintenanceState) =>
    api.put<{ state: MaintenanceState; previous: MaintenanceState }>('/admin/maintenance', {
      state,
    }),
  blocking: () => api.get<BlockingResponse>('/admin/maintenance/blocking'),
  taskAction: (taskId: string, action: 'pause' | 'resume' | 'stop') =>
    api.post<{ ok: boolean } & Partial<StopActivityResult>>(
      `/admin/maintenance/tasks/${taskId}/action`,
      { action },
    ),
  upgradeStatus: () => api.get<UpgradeStatusResponse>('/admin/maintenance/upgrade'),
  startUpgrade: (body: { version: string; force?: boolean; drainTimeoutSeconds?: number }) =>
    api.post<{ started: boolean; from: string; to: string; container: string; startedAt?: string }>(
      '/admin/maintenance/upgrade',
      body,
    ),
};

/** A prompt step as the api returns it: a row stored before tools existed has none. */
export type StoredPromptStep = Omit<PromptStepEntry, 'tools'> & {
  tools?: PromptStepEntry['tools'];
};

export interface AdminTaskType {
  executionContract: unknown;
  selectsOwnProviders: boolean;
  dataRoleBindings?: import('@haive/shared/step-ports').DataRoleBindingsDraft | null;
  slug: string;
  displayName: string;
  description: string | null;
  runListStrategy: 'static' | 'workflow_paths' | 'run_app_modes' | 'derived';
  baseSlug?: string | null;
  changes?: DerivedChange[] | null;
  stepIds: string[] | null;
  preAnswerDefaults: Record<string, Record<string, unknown>>;
  stepLoopLimitDefaults: Record<string, number>;
  promptSteps: Record<string, StoredPromptStep>;
  fixLoop: unknown;
  enabled: boolean;
  selectable: boolean;
  source: string;
  requiresRepository: boolean;
  sortOrder: number;
  contentHash: string | null;
  createdAt: string;
  updatedAt: string;
  editableFields: string[];
}

export type AdminTaskTypeListed = AdminTaskType & {
  builtin: boolean;
  diagnostics?: DerivedTaskTypeDiagnostics;
  availability: TaskTypeAvailability;
  taskCount: number;
};

export type DerivedTaskTypeCreate = Omit<CustomTaskTypeCreate, 'stepIds'> & {
  runListStrategy: 'derived';
  baseSlug: string;
  changes: DerivedChange[];
};
export interface DerivedTaskTypeDiagnostics {
  eligibility: { eligible: boolean; reason?: string; message?: string };
  revision: string | null;
  candidates: DerivedEvaluatedCandidate[];
  issues: { kind: string; [key: string]: unknown }[];
  defaultIssues: { kind: string; stepId: string; field?: string }[];
  warnings: NonNullable<PublicTaskType['warnings']>;
  catalogFingerprint: string;
}
export interface TaskTypeCatalog {
  bases?: {
    slug: string;
    eligibility: { eligible: true } | { eligible: false; reason: string; message: string };
    orderedBaseLists?: {
      executionPath: import('@haive/shared').ExecutionPath | null;
      stepIds: string[];
    }[];
    orderedSteps?: { stepId: string; workflowType: string; stepIndex: number | null }[];
  }[];
  /** Filtered declarations for existing rows' read-only overview; never selectable. */
  unavailableSteps?: {
    stepId: string;
    source: string;
    title: string;
    entry: ComposableStepEntry;
  }[];
  steps: { stepId: string; source: string; title: string; entry: ComposableStepEntry }[];
  groups: { id: string; label: string }[];
  synced: boolean;
  modules: { id: string; name: string; state: 'loaded' | 'missing' | 'deactivated' }[];
  registeredStepIds: string[];
}

export const listAdminTaskTypes = () =>
  api.get<{ taskTypes: AdminTaskTypeListed[] }>('/admin/task-types');

export const getAdminTaskType = (slug: string) =>
  api.get<{
    taskType: AdminTaskType;
    availability: TaskTypeAvailability;
    compositionIssues: CompositionIssue[];
    promptStepIssues?: PromptStepIssue[];
    diagnostics?: DerivedTaskTypeDiagnostics;
  }>(`/admin/task-types/${encodeURIComponent(slug)}`);

export const getTaskTypeCatalog = (signal?: AbortSignal) =>
  api.get<TaskTypeCatalog>('/admin/task-types/catalog', signal);

export const previewDerivedTaskType = (body: DerivedTaskTypeCreate, signal?: AbortSignal) =>
  api.post<DerivedTaskTypeDiagnostics>('/admin/task-types/preview', body, signal);

export const createTaskType = (body: CustomTaskTypeCreate | DerivedTaskTypeCreate) =>
  api.post<{ taskType: AdminTaskType }>('/admin/task-types', body);

/** `expectedUpdatedAt` is the row's `updatedAt` as the editor read it; the api refuses a stale edit. */
export const updateTaskType = (
  slug: string,
  body: TaskTypeUpdate & { expectedUpdatedAt?: string },
) => api.patch<{ taskType: AdminTaskType }>(`/admin/task-types/${encodeURIComponent(slug)}`, body);

/** The current row carried by the 409 `task_type_changed` that refuses a stale `updateTaskType`. */
export function changedTaskType(err: ApiError): AdminTaskType | null {
  const taskType = (err.body as { taskType?: unknown } | undefined)?.taskType;
  return err.code === 'task_type_changed' && taskType ? (taskType as AdminTaskType) : null;
}

export const deleteTaskType = (slug: string) =>
  api.delete<void>(`/admin/task-types/${encodeURIComponent(slug)}`);

export const getCustomToolsSwitch = () =>
  api.get<{ enabled: boolean }>('/admin/config/custom-tools');

export const setCustomToolsSwitch = (enabled: boolean) =>
  api.put<{ enabled: boolean }>('/admin/config/custom-tools', { enabled });

/** The step every type_draft task cycles on; its revise loop re-targets itself, so submitting by step id is unambiguous. */
export const TYPE_DRAFT_STEP_ID = '01-type-draft';

export interface TypeDraftConversation {
  status: TaskStatus;
  awaitingMessage: boolean;
  turns: TypeDraftTurn[];
  latestDraft: Record<string, unknown> | null;
}

export const startTypeDraft = (body: {
  message: string;
  current?: Record<string, unknown>;
  editingSlug?: string;
}) => api.post<{ taskId: string }>('/admin/task-type-drafts', body);

export const getTypeDraft = (taskId: string) =>
  api.get<TypeDraftConversation>(`/admin/task-type-drafts/${taskId}`);

/** A follow-up turn is the step form, as `submitPlanChatTurn` does it; `draft` is the editor state as JSON. */
export const submitTypeDraftTurn = (taskId: string, message: string, draft?: string) =>
  api.post(`/tasks/${taskId}/steps/${TYPE_DRAFT_STEP_ID}/submit`, {
    values: draft === undefined ? { message } : { message, draft },
  });

/** A blank message is what the step reads as "no further turn". */
export const endTypeDraft = (taskId: string) => submitTypeDraftTurn(taskId, '');

export interface ModulesLoadedResponse {
  intent: ModuleIntentRow[];
  modules: ModuleDiff;
}

export const getModulesLoaded = () => api.get<ModulesLoadedResponse>('/modules/loaded');

export interface ModuleActiveResponse {
  moduleId: string;
  active: boolean;
  deactivatedAt: string | null;
}

/** Throws with `code: 'module_tasks_open'` and a `tasks` list (see `moduleOpenTasks`) when a live
 *  task still uses the module being deactivated. */
export const patchModuleActive = (moduleId: string, active: boolean) =>
  api.patch<ModuleActiveResponse>(`/modules/${encodeURIComponent(moduleId)}`, { active });

export const getModuleDependents = (moduleId: string) =>
  api.get<{ moduleId: string; tasks: ModuleOpenTask[]; capped: boolean }>(
    `/modules/${encodeURIComponent(moduleId)}/dependents`,
  );
export const patchModuleGraceful = (moduleId: string) =>
  api.patch<{
    moduleId: string;
    drainingAt: string | null;
    deactivatedAt: string | null;
    warning?: string;
  }>(`/modules/${encodeURIComponent(moduleId)}`, { active: false, mode: 'graceful' });
export const cancelModuleDrain = (moduleId: string) =>
  api.delete(`/modules/${encodeURIComponent(moduleId)}/drain`);

export interface ModuleOpenTask {
  id: string;
  title: string;
  status: string;
  ownerId: string;
  currentStepId: string | null;
}

export function moduleOpenTasks(err: ApiError): ModuleOpenTask[] {
  const tasks = (err.body as { tasks?: unknown } | undefined)?.tasks;
  return err.code === 'module_tasks_open' && Array.isArray(tasks)
    ? (tasks as ModuleOpenTask[])
    : [];
}

/** True when the refusal's `tasks` list was cut at the api's cap. */
export function moduleOpenCapped(err: ApiError): boolean {
  const capped = (err.body as { capped?: unknown } | undefined)?.capped;
  return err.code === 'module_tasks_open' && capped === true;
}

export interface ModuleUrgentResponse extends ModuleActiveResponse {
  stopped: {
    id: string;
    title: string;
    killed: number;
    cancelled: number;
    stopped: number;
    failedAt?: string | null;
    eventError?: string;
    killError?: string;
  }[];
  left: { id: string; title: string; status: string; currentStepId: string | null }[];
  failed: { id: string; title: string; error: string }[];
  capped: boolean;
}

export const patchModuleUrgent = (moduleId: string) =>
  api.patch<ModuleUrgentResponse>(`/modules/${encodeURIComponent(moduleId)}`, {
    active: false,
    mode: 'urgent',
  });

export interface ModuleTeardownDone {
  moduleId: string;
  tornDownAt: string;
}

/** `{ status: 'running' }` is a 202: the worker was still at it when the api stopped waiting. */
export type ModuleTeardownResponse = ModuleTeardownDone | { status: 'running' };

export const postModuleTeardown = (moduleId: string) =>
  api.post<ModuleTeardownResponse>(`/modules/${encodeURIComponent(moduleId)}/teardown`);

export interface ModuleRetryResponse {
  moduleId: string;
}

export const retryModule = (moduleId: string) =>
  api.post<ModuleRetryResponse>(`/modules/${encodeURIComponent(moduleId)}/retry`);

export interface ModuleIntegrationCounts {
  providerConfigs: number;
  connections: number;
  userSettings: number;
  preferences: number;
  taskChoices: number;
  grants: number;
}

export interface ModulePurgePreview {
  moduleId: string;
  integrations: ModuleIntegrationCounts;
}

export const getModulePurgePreview = (moduleId: string, signal?: AbortSignal) =>
  api.get<ModulePurgePreview>(`/modules/${encodeURIComponent(moduleId)}/purge-preview`, signal);

export interface ModulePurgeResponse {
  integrationsDeleted: ModuleIntegrationCounts;
  moduleId: string;
  database: string;
  configKeysDeleted: number;
  taskTypesDeleted: string[];
  taskTypesKept: string[];
}

/** Throws with `code: 'module_tasks_open'` and a `tasks` list (see `moduleOpenTasks`) while a task still uses the module. */
export const postModulePurge = (moduleId: string, confirm: string) =>
  api.post<ModulePurgeResponse>(`/modules/${encodeURIComponent(moduleId)}/purge`, { confirm });

export const listTaskTypes = () => api.get<{ taskTypes: PublicTaskType[] }>('/task-types');

export const getSavedStepClis = (slug: string) =>
  api.get<{ steps: UpcomingCliStep[]; defaultProviderId: string | null }>(
    `/task-types/${encodeURIComponent(slug)}/saved-step-clis`,
  );

export interface IntegrationPreference {
  categoryId: string;
  providerId: string;
  connectionId: string | null;
}

export interface IntegrationDefault {
  categoryId: string;
  providerId: string;
}

export interface RepositoryIntegrationList {
  restricted: boolean;
  connectionIds: string[];
}

export const listIntegrationProviders = (signal?: AbortSignal) =>
  api.get<{ providers: IntegrationProvider[] }>('/integrations/providers', signal);

export const listIntegrationConnections = () =>
  api.get<{ connections: IntegrationConnection[] }>('/integrations/connections');

export const listIntegrationPreferences = () =>
  api.get<{ preferences: IntegrationPreference[] }>('/integrations/preferences');

export const saveIntegrationPreference = (
  categoryId: string,
  body: { providerId: string; connectionId: string | null },
) =>
  api.put<IntegrationPreference>(
    `/integrations/preferences/${encodeURIComponent(categoryId)}`,
    body,
  );

export const clearIntegrationPreference = (categoryId: string) =>
  api.delete<{ ok: boolean }>(`/integrations/preferences/${encodeURIComponent(categoryId)}`);

export const listIntegrationDefaults = () =>
  api.get<{ defaults: IntegrationDefault[] }>('/integrations/defaults');

export const listAdminIntegrationDefaults = () =>
  api.get<{ defaults: IntegrationDefault[] }>('/admin/integrations/defaults');

/** A null provider clears the category's default. */
export const saveAdminIntegrationDefault = (categoryId: string, providerId: string | null) =>
  api.put<{ categoryId: string; providerId: string | null }>(
    `/admin/integrations/defaults/${encodeURIComponent(categoryId)}`,
    { providerId },
  );

const repositoryIntegrationsPath = (repositoryId: string) =>
  `/repositories/${encodeURIComponent(repositoryId)}/integrations`;

export const getRepositoryIntegrations = (repositoryId: string) =>
  api.get<RepositoryIntegrationList>(repositoryIntegrationsPath(repositoryId));

export const saveRepositoryIntegrations = (repositoryId: string, body: RepositoryIntegrationList) =>
  api.put<RepositoryIntegrationList>(repositoryIntegrationsPath(repositoryId), body);

/** Public, token-free task account controls; reason/source strings tolerate newer servers. */
export interface TaskIntegrationResolution {
  categoryId: string;
  status: 'resolved' | 'unresolved';
  providerId: string | null;
  connectionId: string | null;
  source?: string;
  reason?: string;
  candidates: string[];
  skipped: { tier: string; providerId: string; why: string }[];
}
export interface TaskIntegrationOverride {
  categoryId: string;
  providerId: string | null;
  connectionId: string | null;
}
export interface TaskIntegrations {
  categories: TaskIntegrationResolution[];
  choices: TaskIntegrationOverride[];
  grants: { categoryId: string; connectionId: string | null }[];
}
const taskIntegrationsPath = (taskId: string) =>
  `/tasks/${encodeURIComponent(taskId)}/integrations`;
export const getTaskIntegrations = (taskId: string) =>
  api.get<TaskIntegrations>(taskIntegrationsPath(taskId));
export const saveTaskIntegration = (
  taskId: string,
  categoryId: string,
  body: {
    providerId: string;
    connectionId: string | null;
    remember?: boolean;
  },
) => api.put(`${taskIntegrationsPath(taskId)}/${encodeURIComponent(categoryId)}`, body);
export const resetTaskIntegration = (taskId: string, categoryId: string, remember = false) =>
  api.delete(
    `${taskIntegrationsPath(taskId)}/${encodeURIComponent(categoryId)}${remember ? '?remember=1' : ''}`,
  );

export function getTaskIntegrationPreview(input: {
  type: string;
  repositoryId?: string;
  choices: readonly TaskIntegrationChoice[];
}) {
  const query = new URLSearchParams({ type: input.type, choices: JSON.stringify(input.choices) });
  if (input.repositoryId) query.set('repositoryId', input.repositoryId);
  return api.get<TaskIntegrationPreview>(`/tasks/integration-preview?${query}`);
}

export const getIntegrationCategories = (signal?: AbortSignal) =>
  api.get<{
    categories: { id: string; label: string; moduleId: string | null; moduleName: string | null }[];
  }>('/integrations/categories', signal);

export interface ModuleInstallSource {
  id: string;
  kind: 'git' | 'registry';
  moduleId: string;
  url: string | null;
  ref: string | null;
  packageName: string | null;
  version: string | null;
  hasToken: boolean;
  tokenMissing?: boolean;
  tokenUnreadable?: boolean;
  resolvedSha: string | null;
  resolvedRef: string | null;
  fetchStatus: string | null;
  fetchedAt: string | null;
  lastError: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface ModuleSourceInput {
  kind: 'git';
  moduleId: string;
  url: string;
  ref: string;
  token?: string;
  clearToken?: boolean;
}
export interface ModuleSourcesResponse {
  writable: boolean;
  fetchConfigured: boolean;
  sources: ModuleInstallSource[];
}
export const getModuleSources = () => api.get<ModuleSourcesResponse>('/modules/sources');
export const fetchModuleSource = (id: string, refresh = false) =>
  api.post<ModuleInstallSource>('/modules/sources/' + encodeURIComponent(id) + '/fetch', {
    refresh,
  });
export const createModuleSource = (body: ModuleSourceInput) =>
  api.post<ModuleInstallSource>('/modules/sources', body);
export const updateModuleSource = (id: string, body: ModuleSourceInput) =>
  api.put<ModuleInstallSource>('/modules/sources/' + encodeURIComponent(id), body);
export const deleteModuleSource = (id: string) =>
  api.delete<{ deleted: boolean }>('/modules/sources/' + encodeURIComponent(id));
